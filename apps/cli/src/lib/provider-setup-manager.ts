import { openSorbetControl } from '@sorbetai/control';
import '@/agent/sorbet-oauth-flows';
import {
  applyProviderSetupCancellationToFlock,
  encodeAgentAccountProfileConfig,
  deleteMachineFlockRowFromFlock,
  getMachineFlockAgentConfigs,
  getMachineFlockProviderSetups,
  findBuiltinAgentOptOutToRetract,
  getMachineFlockProviderSetupCancellations,
  getServerNow,
  hasBuiltinRuntimeOverrideValues,
  hasEmptyModelSelectOption,
  hasManagedAccountProfile,
  isManagedBuiltinAgentType,
  machineFlockKeys,
  readMachineFlockRowsFromFlock,
  sanitizeProviderSetupFailureDetail,
  supportsBuiltinProviderSetup,
  writeMachineFlockRowToFlock,
  type AgentConfigId,
  type MachineId,
  type MachineFlockWritableFlock,
  type ProviderSetupFailureCode,
  type ProviderSetupStatus,
  type ProviderSetupTask,
  type WorkspaceId,
} from '@lody/shared';
import type { LoroRepo } from 'loro-repo';
import { openMachineAgentRows } from '@/lib/machine-agent-rows';

import type { SessionExecutionService } from '@/session/session-execution-service';
import { formatErrorMessage } from '@/utils/format-error';
import type { Logger } from '@/utils/logger';
import { reconcileWorkspaceProfiles, resolveProfileForProvider } from '@/agent/managed-profile';

type ProviderSetupExecution = Pick<
  SessionExecutionService,
  'getMachineAcpBinaryStatus' | 'refreshMachineAcpCapabilities'
>;

type ProviderSetupSyncScheduler = {
  markMachineFlockDocDirty: (machineId: MachineId, options?: { reason?: string }) => void;
};

export type ProviderSetupManagerOptions = {
  repo: LoroRepo;
  workspaceId: WorkspaceId;
  machineId: MachineId;
  execution: ProviderSetupExecution;
  sync: ProviderSetupSyncScheduler;
  logger: Logger;
  hasSorbetAvailableModels?: () => Promise<boolean>;
};

async function defaultHasSorbetAvailableModels(): Promise<boolean> {
  const control = await openSorbetControl();
  try {
    const models = await control.providers.availableModels();
    return models.length > 0;
  } finally {
    await control.close();
  }
}

const RESUMABLE_STATUSES = new Set<ProviderSetupStatus>([
  'queued',
  'preparing-runtime',
  'verifying',
]);

const isMissingBubRuntimeError = (error: string | undefined): boolean => {
  if (!error) return false;
  const normalized = error.toLowerCase();
  return (
    normalized.includes('spawn bub enoent') ||
    normalized.includes('command not found') ||
    normalized.includes("no such command 'acp'") ||
    normalized.includes("failed to load plugin 'acp-server'") ||
    normalized.includes("no module named 'bub_acp_server'")
  );
};

const isMissingDimcodeRuntimeError = (error: string | undefined): boolean => {
  const normalized = error?.toLowerCase() ?? '';
  return (
    normalized.includes('spawn dimcode enoent') ||
    normalized.includes('command not found') ||
    normalized.includes('dimcode is not recognized') ||
    normalized.includes("'dimcode' is not recognized") ||
    normalized.includes("no such command 'acp'") ||
    normalized.includes("unknown command 'acp'") ||
    normalized.includes("unrecognized subcommand 'acp'")
  );
};

const isMissingMiniMaxRuntimeError = (error: string | undefined): boolean => {
  const normalized = error?.toLowerCase() ?? '';
  return (
    normalized.includes('minimax code cli (`mcode`) was not found') ||
    normalized.includes('spawn mcode enoent') ||
    normalized.includes('command not found') ||
    normalized.includes('mcode is not recognized') ||
    normalized.includes("'mcode' is not recognized")
  );
};

/**
 * System tools an agent may spawn while starting (sandbox/runtime deps).
 * Missing from PATH deterministically, so retrying on the same machine
 * cannot succeed: classify as runtime-unavailable, not verification-failed.
 * Sorbet is not asked: it starts without a sandbox when these are missing and
 * reports that on stderr, so their names in its error never explain the failure.
 */
// Bare 'rg' is excluded: it appears inside unrelated words ('target'); the spawn-ENOENT check above still catches `spawn rg ENOENT`.
const SYSTEM_RUNTIME_DEPENDENCIES = ['bubblewrap', 'bwrap', 'socat', 'ripgrep'] as const;
const isMissingSystemDependencyError = (error: string | undefined): boolean => {
  const normalized = error?.toLowerCase() ?? '';
  if (!normalized) return false;
  if (/spawn [^\s]+ enoent/.test(normalized)) return true;
  return SYSTEM_RUNTIME_DEPENDENCIES.some(
    (tool) =>
      normalized.includes(tool) &&
      (normalized.includes('command not found') ||
        normalized.includes('no such file or directory') ||
        normalized.includes('not recognized as an internal') ||
        normalized.includes('not found'))
  );
};
/**
 * Owns the non-interactive half of built-in provider creation on the target
 * machine. Flock rows are the durable queue: syncing a row or restarting the
 * CLI calls {@link kick}, while auth/failure states stay dormant until the UI
 * explicitly resumes them.
 */
export class ProviderSetupManager {
  private readonly repo: LoroRepo;
  private readonly workspaceId: WorkspaceId;
  private readonly machineId: MachineId;
  private readonly execution: ProviderSetupExecution;
  private readonly sync: ProviderSetupSyncScheduler;
  private readonly logger: Logger;
  private readonly hasSorbetAvailableModels: () => Promise<boolean>;
  private drainPromise: Promise<void> | null = null;
  private drainRequested = false;
  private stopped = false;
  private cleanupRetry: ReturnType<typeof setTimeout> | undefined;

  constructor(options: ProviderSetupManagerOptions) {
    this.repo = options.repo;
    this.workspaceId = options.workspaceId;
    this.machineId = options.machineId;
    this.execution = options.execution;
    this.sync = options.sync;
    this.logger = options.logger;
    this.hasSorbetAvailableModels =
      options.hasSorbetAvailableModels ?? defaultHasSorbetAvailableModels;
  }

  kick(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.drainRequested = true;
    if (!this.drainPromise) {
      this.drainPromise = this.drain()
        .catch((error) => {
          this.logger.debug(`[provider-setup] Queue scan failed: ${formatErrorMessage(error)}`);
        })
        .finally(() => {
          this.drainPromise = null;
          if (this.drainRequested && !this.stopped) {
            void this.kick();
          }
        });
    }
    return this.waitUntilIdle();
  }

  stop(): void {
    this.stopped = true;
    this.drainRequested = false;
    clearTimeout(this.cleanupRetry);
    this.cleanupRetry = undefined;
  }

  async resumeAfterAuthentication(setupId: AgentConfigId): Promise<void> {
    if (this.stopped) return;
    const setup = await this.readSetup(setupId);
    if (!setup || setup.status !== 'awaiting-auth') return;
    const { failureCode: _failureCode, failureDetail: _failureDetail, ...base } = setup;
    await this.writeSetup({
      ...base,
      status: 'queued',
      attempt: setup.attempt + 1,
      updatedAt: getServerNow(),
    });
    void this.kick();
  }

  private async waitUntilIdle(): Promise<void> {
    while (this.drainPromise) {
      await this.drainPromise;
    }
  }

  private async drain(): Promise<void> {
    while (!this.stopped) {
      this.drainRequested = false;
      await this.reconcileCancellations();
      try {
        await this.reconcileProfiles();
      } catch {
        this.logger.warn('[provider-setup] Profile reconciliation failed; continuing setup queue');
      }
      const setups = (await this.readSetups())
        .filter((setup) => RESUMABLE_STATUSES.has(setup.status))
        .sort((left, right) => left.createdAt - right.createdAt);
      for (const setup of setups) {
        if (this.stopped) return;
        await this.processOne(setup);
      }
      if (!this.drainRequested) return;
    }
  }

  private async processOne(snapshot: ProviderSetupTask): Promise<void> {
    const setup = await this.readSetup(snapshot.id);
    if (!setup || setup.attempt !== snapshot.attempt || !RESUMABLE_STATUSES.has(setup.status)) {
      return;
    }

    const existingConfig = await this.readAgentConfig(setup.id);
    if (existingConfig) {
      await this.deleteSetup(setup.id);
      return;
    }

    const attempt = setup.attempt;
    let unexpectedFailureCode: ProviderSetupFailureCode = 'runtime-unavailable';
    try {
      if (
        setup.config.cliType !== 'builtin' ||
        !supportsBuiltinProviderSetup(setup.config.agentType) ||
        hasBuiltinRuntimeOverrideValues(setup.config.runtimeOverrides)
      ) {
        await this.fail(
          setup.id,
          attempt,
          'runtime-unavailable',
          'This Agent configuration cannot be set up on this machine.'
        );
        return;
      }

      // Adding an agent never downloads its runtime: the first real run does. A runtime
      // that is not here yet cannot be probed, so the config is published unverified.
      // Account-bound configs still verify, because an unfinished sign-in is reported
      // before anything launches.
      let publishUnverified = false;
      if (isManagedBuiltinAgentType(setup.config.agentType)) {
        const binaryStatus = await this.execution.getMachineAcpBinaryStatus({
          type: 'machine/acp-binary-status',
          machineId: this.machineId,
          workspaceId: this.workspaceId,
          agentType: setup.config.agentType,
        });
        if (
          !binaryStatus.success ||
          binaryStatus.status === 'unsupported-platform' ||
          binaryStatus.status === 'incompatible-host' ||
          binaryStatus.status === 'error'
        ) {
          await this.fail(
            setup.id,
            attempt,
            'runtime-unavailable',
            binaryStatus.error ?? `Runtime status: ${binaryStatus.status}`
          );
          return;
        }
        publishUnverified =
          binaryStatus.status === 'not-installed' && !hasManagedAccountProfile(setup.config);
      }

      if (
        setup.config.agentType === 'sorbet' &&
        !setup.config.magpieGatewayUrl &&
        Object.keys(setup.config.env).length === 0
      ) {
        let hasModels: boolean | undefined;
        try {
          hasModels = await this.hasSorbetAvailableModels();
        } catch (error) {
          this.logger.debug(
            `[provider-setup] Sorbet preflight model check failed for ${setup.id}, falling back to ACP probe: ${formatErrorMessage(error)}`
          );
        }
        if (hasModels === false) {
          await this.updateStatus(setup.id, attempt, 'awaiting-auth');
          return;
        }
      }

      unexpectedFailureCode = 'verification-failed';
      const verifying = await this.updateStatus(setup.id, attempt, 'verifying');
      if (!verifying || this.stopped) return;
      if (publishUnverified) {
        await this.publishConfig(verifying.id, attempt);
        return;
      }
      const response = await this.execution.refreshMachineAcpCapabilities({
        type: 'machine/acp-capabilities-refresh',
        machineId: this.machineId,
        workspaceId: this.workspaceId,
        configId: verifying.config.id,
        // Verification means the installed runtime answered session/new just now,
        // so it never accepts a cached entry from an earlier install.
        force: true,
      });
      if (response.success) {
        if (hasEmptyModelSelectOption(response.capability?.configOptions)) {
          // The agent answered but its model catalog is empty: the provider is
          // degraded, not verified. Do not publish it as a working config — a
          // later setup attempt can verify again once the catalog heals.
          await this.fail(
            verifying.id,
            attempt,
            'verification-failed',
            'The agent started but returned an empty model catalog.'
          );
          return;
        }
        await this.publishConfig(verifying.id, attempt);
        return;
      }
      if (response.authRequired) {
        await this.updateStatus(verifying.id, attempt, 'awaiting-auth');
        return;
      }
      await this.fail(
        verifying.id,
        attempt,
        (verifying.config.agentType === 'bub' && isMissingBubRuntimeError(response.error)) ||
          (verifying.config.agentType === 'dimcode' &&
            isMissingDimcodeRuntimeError(response.error)) ||
          (verifying.config.agentType === 'minimax' &&
            isMissingMiniMaxRuntimeError(response.error)) ||
          (verifying.config.agentType !== 'sorbet' &&
            isMissingSystemDependencyError(response.error))
          ? 'runtime-unavailable'
          : 'verification-failed',
        response.error
      );
    } catch (error) {
      const detail = formatErrorMessage(error);
      this.logger.debug(`[provider-setup] Failed setup ${setup.id}: ${detail}`);
      await this.fail(setup.id, attempt, unexpectedFailureCode, detail).catch(() => undefined);
    }
  }

  private async readSetups(): Promise<ProviderSetupTask[]> {
    const handle = await openMachineAgentRows(this.repo, this.workspaceId, this.machineId);
    return Object.values(
      getMachineFlockProviderSetups(
        readMachineFlockRowsFromFlock(handle.flock, { families: ['providerSetup'] })
      )
    );
  }

  private async reconcileCancellations(): Promise<void> {
    const handle = await openMachineAgentRows(this.repo, this.workspaceId, this.machineId);
    const cancellations = Object.values(
      getMachineFlockProviderSetupCancellations(
        readMachineFlockRowsFromFlock(handle.flock, {
          families: ['providerSetupCancellation'],
        })
      )
    ).filter((cancellation) => cancellation.machineId === this.machineId);
    let changed = false;
    for (const cancellation of cancellations) {
      changed =
        applyProviderSetupCancellationToFlock(
          handle.flock,
          cancellation,
          Math.max(getServerNow(), cancellation.cancelledAt)
        ) || changed;
    }
    if (!changed) return;
    await this.repo.flush();
    this.sync.markMachineFlockDocDirty(this.machineId, { reason: 'provider-setup-cancel' });
  }

  private async reconcileProfiles(): Promise<void> {
    const { needsRetry } = await reconcileWorkspaceProfiles({
      workspaceId: this.workspaceId,
      machineId: this.machineId,
      logger: this.logger,
      loadFlockSnapshot: async () => {
        const handle = await openMachineAgentRows(this.repo, this.workspaceId, this.machineId);
        const rows = readMachineFlockRowsFromFlock(handle.flock, {
          families: ['agentConfig', 'providerSetup'],
        });
        return {
          configs: getMachineFlockAgentConfigs(rows),
          setups: getMachineFlockProviderSetups(rows),
        };
      },
    });
    if (needsRetry) {
      this.scheduleCleanupRetry();
    }
  }

  private scheduleCleanupRetry(): void {
    if (this.stopped || this.cleanupRetry) return;
    this.cleanupRetry = setTimeout(() => {
      this.cleanupRetry = undefined;
      void this.kick();
    }, 30_000);
    this.cleanupRetry.unref?.();
  }

  private async readSetup(setupId: AgentConfigId): Promise<ProviderSetupTask | undefined> {
    const handle = await openMachineAgentRows(this.repo, this.workspaceId, this.machineId);
    const rows = readMachineFlockRowsFromFlock(handle.flock, {
      prefixes: [
        machineFlockKeys.providerSetup(setupId),
        machineFlockKeys.providerSetupCancellation(setupId),
      ],
    });
    if (getMachineFlockProviderSetupCancellations(rows)[setupId]) {
      return undefined;
    }
    return getMachineFlockProviderSetups(rows)[setupId];
  }

  private async readAgentConfig(setupId: AgentConfigId) {
    const handle = await openMachineAgentRows(this.repo, this.workspaceId, this.machineId);
    return getMachineFlockAgentConfigs(
      readMachineFlockRowsFromFlock(handle.flock, {
        prefixes: [machineFlockKeys.agentConfig(setupId)],
      })
    )[setupId];
  }

  private async updateStatus(
    setupId: AgentConfigId,
    attempt: number,
    status: ProviderSetupStatus
  ): Promise<ProviderSetupTask | undefined> {
    const current = await this.readSetup(setupId);
    if (!current || current.attempt !== attempt) return undefined;
    const { failureCode: _failureCode, failureDetail: _failureDetail, ...base } = current;
    const next: ProviderSetupTask = {
      ...base,
      status,
      updatedAt: getServerNow(),
    };
    await this.writeSetup(next);
    return next;
  }

  private async fail(
    setupId: AgentConfigId,
    attempt: number,
    failureCode: ProviderSetupFailureCode,
    rawDetail?: string
  ): Promise<void> {
    const current = await this.readSetup(setupId);
    if (!current || current.attempt !== attempt) return;
    const failureDetail = sanitizeProviderSetupFailureDetail(rawDetail);
    const { failureDetail: _oldDetail, ...base } = current;
    await this.writeSetup({
      ...base,
      status: 'failed',
      failureCode,
      ...(failureDetail ? { failureDetail } : {}),
      updatedAt: getServerNow(),
    });
  }

  private async writeSetup(setup: ProviderSetupTask): Promise<void> {
    const handle = await openMachineAgentRows(this.repo, this.workspaceId, this.machineId);
    const changed = writeMachineFlockRowToFlock(
      handle.flock,
      {
        key: machineFlockKeys.providerSetup(setup.id),
        value: setup,
      },
      setup.updatedAt
    );
    if (!changed) return;
    await this.repo.flush();
    this.sync.markMachineFlockDocDirty(this.machineId, { reason: 'provider-setup-update' });
  }

  private async deleteSetup(setupId: AgentConfigId): Promise<void> {
    const handle = await openMachineAgentRows(this.repo, this.workspaceId, this.machineId);
    const changed = deleteMachineFlockRowFromFlock(
      handle.flock,
      machineFlockKeys.providerSetup(setupId),
      getServerNow()
    );
    if (!changed) return;
    await this.repo.flush();
    this.sync.markMachineFlockDocDirty(this.machineId, { reason: 'provider-setup-delete' });
  }

  private async publishConfig(setupId: AgentConfigId, attempt: number): Promise<void> {
    const handle = await openMachineAgentRows(this.repo, this.workspaceId, this.machineId);
    const rows = readMachineFlockRowsFromFlock(handle.flock, {
      prefixes: [
        machineFlockKeys.providerSetup(setupId),
        machineFlockKeys.providerSetupCancellation(setupId),
        machineFlockKeys.agentConfig(setupId),
      ],
      families: ['builtinAgentOptOut'],
    });
    const cancellation = getMachineFlockProviderSetupCancellations(rows)[setupId];
    if (cancellation) {
      const changed = applyProviderSetupCancellationToFlock(
        handle.flock,
        cancellation,
        Math.max(getServerNow(), cancellation.cancelledAt)
      );
      if (changed) {
        await this.repo.flush();
        this.sync.markMachineFlockDocDirty(this.machineId, { reason: 'provider-setup-cancel' });
      }
      return;
    }
    const setup = getMachineFlockProviderSetups(rows)[setupId];
    if (!setup || setup.attempt !== attempt || setup.status !== 'verifying' || this.stopped) {
      return;
    }
    if (getMachineFlockAgentConfigs(rows)[setupId]) {
      await this.deleteSetup(setupId);
      return;
    }
    await resolveProfileForProvider(
      { workspaceId: this.workspaceId, machineId: this.machineId },
      setup.config,
      { checkBoundWithoutProfile: false }
    );

    const now = getServerNow();
    const flock = handle.flock as unknown as MachineFlockWritableFlock;
    flock.set(
      machineFlockKeys.agentConfig(setupId),
      encodeAgentAccountProfileConfig(setup.config),
      now
    );
    // Publishing is the user adding the provider explicitly, so the earlier same-type
    // removal intent has to be retracted too, or the list holds it while startup still
    // treats it as removed.
    const optOutKey = findBuiltinAgentOptOutToRetract(rows, setup.config);
    if (optOutKey) {
      flock.delete(optOutKey, now);
    }
    flock.delete(machineFlockKeys.providerSetup(setupId), now);
    flock.commit();
    await this.repo.flush();
    this.sync.markMachineFlockDocDirty(this.machineId, { reason: 'provider-setup-publish' });
  }
}
