import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ensureLodyDataDir } from '@lody/shared/node/installation-profile';
import { z } from 'zod';
import {
  acceptSharedAgentConfig,
  applyAgentConfigDraft,
  applyProviderSetupCancellationToFlock,
  clearProviderRateLimitsFromFlock,
  deleteAgentConfigFromFlock,
  getMachineFlockAgentConfigs,
  getMachineFlockBuiltinAgentOptOuts,
  getMachineFlockProviderSetups,
  EXECUTION_APPROVAL_KINDS,
  ExecutionApprovalItemSchema,
  hasBuiltinRuntimeOverrideValues,
  type ExecutionApprovalItem,
  MACHINE_AGENT_ROW_FAMILIES,
  machineFlockKeys,
  parseMachineFlockRow,
  projectMachineAgentRow,
  readMachineFlockRowsFromFlock,
  serializeMachineFlockKey,
  supportsBuiltinProviderSetup,
  toOwnerAgentConfigView,
  writeAgentConfigToFlock,
  writeMachineFlockRowToFlock,
  type AgentConfigControlOperation,
  type AgentConfigControlResult,
  type AgentConfigId,
  type AgentConfigMeta,
  type MachineFlockKey,
  type MachineFlockRow,
  type MachineFlockRowMap,
  type MachineFlockScanOptions,
  type MachineFlockScanRow,
  type MachineFlockWritableFlock,
  type MachineId,
  type ProviderSetupTask,
  type WorkspaceId,
} from '@lody/shared';
import { writePrivateCredentialFile } from './private-credential-file';

const MAX_REMEMBERED_OPERATIONS = 256;
/** Shared rows this machine alone decides; launch rows from older versions are only removed. */
const OWNED_SHARED_FAMILIES = [
  ...MACHINE_AGENT_ROW_FAMILIES,
  'agentConfigIndex',
  'sessionLaunchConfig',
] as const;

export const isMachineOwnedSharedFamily = (family: unknown): boolean =>
  (OWNED_SHARED_FAMILIES as readonly unknown[]).includes(family);

/** Where an ordinary workspace's Agents live; an encrypted one keeps them beside its replica. */
export function ordinaryAgentFile(dataDir: string, workspaceId: string, machineId: string): string {
  const name = createHash('sha256')
    .update(JSON.stringify([workspaceId, machineId]))
    .digest('hex');
  return path.join(dataDir, 'agent-configs', `${name}.json`);
}

export function ensureOrdinaryAgentFile(workspaceId: WorkspaceId, machineId: MachineId): string {
  const file = ordinaryAgentFile(ensureLodyDataDir(), workspaceId, machineId);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  return file;
}

const StoredRowSchema = z.object({ key: z.array(z.unknown()), value: z.unknown() });
const ApprovedSchema = z.object({
  kind: z.enum(EXECUTION_APPROVAL_KINDS),
  id: z.string(),
  approvedAt: z.number(),
});
const MAX_AWAITING = 64;
const StateSchema = z.object({
  version: z.literal(1),
  migrated: z.boolean(),
  sequence: z.number().int().nonnegative(),
  rows: z.array(StoredRowSchema),
  /** Configurations found in the shared document; kept apart so that nothing can launch them. */
  pendingReview: z.array(StoredRowSchema),
  revisions: z.record(z.string(), z.number().int().positive()),
  /** The revision a finished setup gave its Agent, until that Agent changes again. */
  setupRevisions: z.record(z.string(), z.number().int().positive()).default({}),
  deleted: z.array(z.string()),
  /** Commands and scripts the owner approved, and those waiting for that, by content hash. */
  approved: z.record(z.string(), ApprovedSchema).default({}),
  awaiting: z.record(z.string(), ExecutionApprovalItemSchema).default({}),
  operations: z.array(z.object({ id: z.string(), result: z.unknown() })),
});
type State = z.infer<typeof StateSchema>;
const EMPTY_STATE: State = {
  version: 1,
  migrated: false,
  sequence: 0,
  rows: [],
  pendingReview: [],
  revisions: {},
  setupRevisions: {},
  deleted: [],
  approved: {},
  awaiting: {},
  operations: [],
};

const failure = (
  code: Extract<AgentConfigControlResult, { ok: false }>['code'],
  error: string
): AgentConfigControlResult => ({ ok: false, code, error });

/** Flock reorders object keys, so equal rows need not serialize to equal text. */
const sameJson = (left: unknown, right: unknown): boolean =>
  isDeepStrictEqual(JSON.parse(JSON.stringify(left)), JSON.parse(JSON.stringify(right)));

const CAPABILITY_CACHE_FAMILIES = new Set([
  'acpCapability',
  'acpModelCapability',
  'acpModelConfigOptions',
  'acpModelConfigOptionsShape',
]);

const ACP_LAUNCH_IDENTITY_FIELDS = [
  'cliType',
  'agentType',
  'customAcp',
  'runtimeOverrides',
  'magpieGatewayUrl',
  'env',
  'codexAuth',
  'accountProfile',
  'profileSharedAssets',
  'sessionDefaults',
] as const;

const acpLaunchIdentity = (config: AgentConfigMeta | undefined): Record<string, unknown> | null => {
  if (!config) return null;
  return Object.fromEntries(ACP_LAUNCH_IDENTITY_FIELDS.map((field) => [field, config[field]]));
};

const sameAcpLaunchIdentity = (
  previous: AgentConfigMeta | undefined,
  next: AgentConfigMeta | undefined
): boolean => sameJson(acpLaunchIdentity(previous), acpLaunchIdentity(next));

export const acpLaunchIdentityChanged = (
  previous: AgentConfigMeta | undefined,
  next: AgentConfigMeta | undefined
): boolean => !sameAcpLaunchIdentity(previous, next);

const isPlainLocalAgent = (config: AgentConfigMeta, localAgentTypes: readonly string[]) =>
  config.cliType === 'builtin' &&
  localAgentTypes.includes(config.agentType) &&
  Object.keys(config.env).length === 0 &&
  !config.customAcp &&
  !config.runtimeOverrides &&
  !config.magpieGatewayUrl &&
  !config.codexAuth &&
  !config.accountProfile &&
  !config.prompt &&
  !config.sessionDefaults &&
  !config.titleGeneration;

/**
 * This machine's Agent configurations, setup queue and capability cache for one workspace.
 * `flock` has the Machine Flock row interface, so row logic is shared with the synchronized
 * document, but its rows exist only in an owner-only local file.
 */
export class MachineAgentStore {
  /** The file could not be read. Nothing launches and nothing is written over it. */
  readonly damaged: boolean = false;
  private state: State;
  private rows: Map<string, { key: unknown[]; value: unknown }>;
  private staged: Map<string, { key: unknown[]; value: unknown } | null> = new Map();
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly options: {
      readonly file: string;
      readonly machineId: MachineId;
      readonly now: () => number;
      /**
       * Ordinary workspaces: the previous version already ran every shared row, so the import
       * keeps them all. Until it happens, the shared document stays the source.
       */
      readonly importsSharedAgents?: boolean;
    }
  ) {
    let state: State | undefined;
    try {
      state = this.read();
    } catch {
      this.damaged = true;
    }
    this.state = state ?? EMPTY_STATE;
    this.rows = new Map(this.state.rows.map((row) => [JSON.stringify(row.key), row]));
  }

  get machineId(): MachineId {
    return this.options.machineId;
  }

  get migrated(): boolean {
    return this.state.migrated;
  }

  /** Whether this machine's Agents are read from here rather than from the shared document. */
  get ownsRows(): boolean {
    return !this.options.importsSharedAgents || this.state.migrated || this.damaged;
  }

  get importsSharedAgents(): boolean {
    return this.options.importsSharedAgents === true;
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  readonly flock: MachineFlockWritableFlock = {
    scan: (options?: MachineFlockScanOptions): Iterable<MachineFlockScanRow> => {
      const merged = new Map(this.rows);
      for (const [id, row] of this.staged) {
        if (row) merged.set(id, row);
        else merged.delete(id);
      }
      return [...merged.values()].filter(
        (row) => options?.prefix?.every((part, index) => row.key[index] === part) ?? true
      );
    },
    set: (key: MachineFlockKey, value: unknown) => {
      this.staged.set(JSON.stringify(key), { key: [...key], value: structuredClone(value) });
    },
    delete: (key: MachineFlockKey) => {
      this.staged.set(JSON.stringify(key), null);
    },
    commit: () => this.commit({}),
  };

  /** Private config snapshot for launch-change comparisons before/after a control operation. */
  getConfigForControl(id: AgentConfigId): AgentConfigMeta | undefined {
    return this.configs()[id];
  }

  /** Clears capability/model rows in the same private-store transaction as a Provider change. */
  private clearCapabilityRows(id: AgentConfigId, now: number): void {
    for (const row of [...this.staging.scan()]) {
      if (!CAPABILITY_CACHE_FAMILIES.has(String(row.key[0])) || row.key[1] !== id) continue;
      this.staging.delete(row.key as MachineFlockKey, now);
    }
  }

  /** True when `id` waits for the owner's review and therefore cannot run. */
  needsReview(id: string): boolean {
    return this.reviewConfigs().some((config) => config.id === id);
  }

  /** True when the owner approved exactly this content; otherwise it is kept for the owner to read. */
  isExecutionApproved(item: ExecutionApprovalItem): boolean {
    if (this.state.approved[item.hash]) return true;
    if (this.damaged || this.state.awaiting[item.hash]) return false;
    const awaiting = Object.entries(this.state.awaiting).slice(1 - MAX_AWAITING);
    try {
      this.commit({ awaiting: { ...Object.fromEntries(awaiting), [item.hash]: item } });
    } catch {
      this.staged.clear();
    }
    return false;
  }

  private decide(
    operation: Extract<AgentConfigControlOperation, { action: 'approve' | 'revoke' }>
  ): AgentConfigControlResult {
    const { hash } = operation;
    const { [hash]: item, ...awaiting } = this.state.awaiting;
    const { [hash]: approved, ...rest } = this.state.approved;
    if (operation.action === 'revoke') {
      if (!approved) return failure('not-found', 'This approval no longer exists.');
      this.commit({ approved: rest });
      return { ok: true };
    }
    if (!item) return failure('not-found', 'This content changed. Read it again before approving.');
    this.commit({
      awaiting,
      approved: {
        ...rest,
        [hash]: { kind: item.kind, id: item.id, approvedAt: this.options.now() },
      },
    });
    return { ok: true };
  }

  control(operation: AgentConfigControlOperation): AgentConfigControlResult {
    if (this.damaged)
      return failure(
        'unavailable',
        `The Agent file on this machine is damaged: ${this.options.file}`
      );
    if (!this.ownsRows)
      return failure('unavailable', 'Lody is still preparing the Agents on this machine.');
    if (operation.action === 'list')
      return {
        ok: true,
        configs: Object.values(this.configs()).map((config) => this.view(config)),
        pendingReview: this.reviewConfigs().map((config) => this.view(config)),
        preparing: Object.values(this.setups()).map(({ status, config }) => ({
          status,
          config: this.view(config),
        })),
      };
    if (operation.action === 'approvals')
      return {
        ok: true,
        approvals: {
          awaiting: Object.values(this.state.awaiting),
          approved: Object.entries(this.state.approved).map(([hash, entry]) => ({
            hash,
            ...entry,
          })),
        },
      };
    const earlier = this.state.operations.find((entry) => entry.id === operation.operationId);
    if (earlier) return earlier.result as AgentConfigControlResult;
    try {
      const result =
        operation.action === 'approve' || operation.action === 'revoke'
          ? this.decide(operation)
          : this.apply(operation);
      if (result.ok)
        this.commit({
          operations: [
            ...this.state.operations.slice(1 - MAX_REMEMBERED_OPERATIONS),
            { id: operation.operationId, result },
          ],
        });
      return result;
    } catch {
      this.staged.clear();
      return failure('unavailable', 'The machine could not store this change.');
    }
  }

  /**
   * One import of the rows that predate this store. A shared row does not prove who wrote
   * it, so only an Agent that adds nothing to a local sign-in is kept without review, unless
   * the workspace is an ordinary one.
   */
  completeMigration(
    shared: MachineFlockWritableFlock,
    options: {
      readonly localAgentTypes: readonly string[];
      readonly legacyConfigs: readonly AgentConfigMeta[];
    }
  ): void {
    if (this.state.migrated || this.damaged) return;
    const keepAll = this.importsSharedAgents;
    const rows = readMachineFlockRowsFromFlock(shared, {
      families: keepAll
        ? MACHINE_AGENT_ROW_FAMILIES
        : ['agentConfig', 'providerSetup', 'builtinAgentOptOut'],
    });
    if (keepAll) this.stageSharedWork(rows);
    const found = new Map<string, AgentConfigMeta>();
    for (const config of [
      ...options.legacyConfigs,
      ...(keepAll
        ? []
        : Object.values(getMachineFlockProviderSetups(rows)).map((setup) => setup.config)),
      ...Object.values(getMachineFlockAgentConfigs(rows)),
    ])
      if (config.machineId === this.options.machineId) found.set(config.id, config);
    const pendingReview = [...this.state.pendingReview];
    const revisions = { ...this.state.revisions };
    let sequence = this.state.sequence;
    for (const candidate of found.values()) {
      const config = acceptSharedAgentConfig(candidate);
      if (!config || revisions[config.id] || this.state.deleted.includes(config.id)) continue;
      const row = parseMachineFlockRow(machineFlockKeys.agentConfig(config.id), config);
      if (!row) continue;
      if (keepAll || isPlainLocalAgent(config, options.localAgentTypes))
        this.flock.set(row.key, row.value);
      else {
        pendingReview.push({ key: [...row.key], value: structuredClone(row.value) });
        revisions[config.id] = ++sequence;
      }
    }
    for (const agentType of getMachineFlockBuiltinAgentOptOuts(rows))
      this.flock.set(machineFlockKeys.builtinAgentOptOut(agentType), {
        v: 1,
        removedAt: this.options.now(),
      });
    this.commit({ migrated: true, pendingReview, revisions, sequence });
  }

  /** Unfinished setups continue and model lists stay filled; Agents themselves are imported apart. */
  private stageSharedWork(rows: MachineFlockRowMap): void {
    for (const row of Object.values(rows)) {
      if (row.key[0] === 'agentConfig' || row.key[0] === 'builtinAgentOptOut') continue;
      if (row.key[0] !== 'providerSetup') {
        this.flock.set(row.key, row.value);
        continue;
      }
      const setup = row.value as ProviderSetupTask;
      const config = acceptSharedAgentConfig(setup.config);
      if (config && setup.machineId === this.options.machineId)
        this.flock.set(row.key, { ...setup, config });
    }
  }

  /** Make the shared document match this store. Returns whether it had to change. */
  publish(shared: MachineFlockWritableFlock): boolean {
    if (!this.state.migrated) return false;
    const desired = new Map<string, MachineFlockRow>();
    for (const row of Object.values(readMachineFlockRowsFromFlock(this.flock))) {
      const published = projectMachineAgentRow(row);
      if (published) desired.set(serializeMachineFlockKey(published.key), published);
    }
    for (const config of this.reviewConfigs()) {
      const row = parseMachineFlockRow(machineFlockKeys.agentConfig(config.id), config);
      const published = row && projectMachineAgentRow(row);
      if (published?.key[0] !== 'agentConfig') continue;
      const value = { ...(published.value as AgentConfigMeta), needsReview: true as const };
      desired.set(serializeMachineFlockKey(published.key), { key: published.key, value });
    }
    const now = this.options.now();
    let changed = false;
    for (const family of OWNED_SHARED_FAMILIES)
      for (const row of [...shared.scan({ prefix: [family] })]) {
        if (row.value === undefined) continue;
        const id = JSON.stringify(row.key);
        const wanted = desired.get(id);
        if (wanted && sameJson(row.value, wanted.value)) desired.delete(id);
        else if (!wanted) {
          shared.delete(row.key as unknown as MachineFlockKey, now);
          changed = true;
        }
      }
    for (const row of desired.values()) {
      shared.set(row.key, row.value, now);
      changed = true;
    }
    if (changed) shared.commit();
    for (const id of this.state.deleted)
      changed = clearProviderRateLimitsFromFlock(shared, id as AgentConfigId, now) || changed;
    return changed;
  }

  private apply(
    operation: Exclude<
      AgentConfigControlOperation,
      { action: 'list' | 'approvals' | 'approve' | 'revoke' }
    >
  ): AgentConfigControlResult {
    const now = this.options.now();
    if (operation.action === 'save') {
      const id = operation.config.id as AgentConfigId;
      if (operation.config.machineId !== this.options.machineId)
        return failure('invalid', 'This configuration belongs to another machine.');
      const current = this.configs()[id];
      const setup = this.setups()[id];
      const isFree =
        operation.expectedRevision === null
          ? !this.needsReview(id) &&
            !this.state.deleted.includes(id) &&
            (!current || this.isCurrent(id, this.state.setupRevisions[id]))
          : current !== undefined;
      if (!isFree) return failure('conflict', 'This Agent was added or deleted on another device.');
      if (operation.expectedRevision !== null && !this.isCurrent(id, operation.expectedRevision))
        return failure('conflict', 'This Agent was changed on another device.');
      const config = applyAgentConfigDraft(operation.config, current);
      if (!config) return failure('invalid', 'The Agent configuration is not valid.');
      if (!operation.setup || current) {
        if (!sameAcpLaunchIdentity(current, config)) this.clearCapabilityRows(id, now);
        writeAgentConfigToFlock(this.staging, config, now);
        if (setup) this.staging.delete(machineFlockKeys.providerSetup(id), now);
        const revision = this.nextRevision(id, current, config);
        return { ok: true, id, revision };
      }
      if (
        config.cliType !== 'builtin' ||
        !supportsBuiltinProviderSetup(config.agentType) ||
        hasBuiltinRuntimeOverrideValues(config.runtimeOverrides)
      )
        return failure('invalid', 'This Agent cannot be prepared automatically.');
      this.clearCapabilityRows(id, now);
      writeMachineFlockRowToFlock(this.staging, {
        key: machineFlockKeys.providerSetup(id),
        value: {
          v: 1,
          id,
          machineId: this.options.machineId,
          config,
          status: 'queued',
          attempt: (setup?.attempt ?? 0) + 1,
          createdAt: setup?.createdAt ?? now,
          updatedAt: now,
        },
      });
      return { ok: true, id };
    }
    const id = operation.id as AgentConfigId;
    switch (operation.action) {
      case 'delete': {
        const current = this.configs()[id];
        if (!current) return failure('not-found', 'This Agent no longer exists.');
        if (!this.isCurrent(id, operation.expectedRevision))
          return failure('conflict', 'This Agent was changed on another device.');
        this.clearCapabilityRows(id, now);
        deleteAgentConfigFromFlock(this.staging, current, now);
        return { ok: true, id };
      }
      case 'setup-retry': {
        const setup = this.setups()[id];
        if (!setup) return failure('not-found', 'This Agent is no longer being set up.');
        const { failureCode: _failureCode, ...base } = setup;
        writeMachineFlockRowToFlock(this.staging, {
          key: machineFlockKeys.providerSetup(id),
          value: { ...base, status: 'queued', attempt: setup.attempt + 1, updatedAt: now },
        });
        return { ok: true, id };
      }
      case 'setup-cancel':
        applyProviderSetupCancellationToFlock(this.staging, {
          v: 1,
          id,
          machineId: this.options.machineId,
          cancelledAt: now,
        });
        return { ok: true, id };
      case 'review': {
        const config = this.reviewConfigs().find((entry) => entry.id === id);
        if (!config) return failure('not-found', 'This Agent no longer waits for review.');
        if (!this.isCurrent(id, operation.expectedRevision))
          return failure('conflict', 'This Agent was changed on another device.');
        this.reviewed = id;
        this.clearCapabilityRows(id, now);
        if (operation.decision === 'remove') return { ok: true, id };
        writeAgentConfigToFlock(this.staging, config, now);
        return { ok: true, id, revision: this.nextRevision(id, undefined, config) };
      }
    }
  }

  /** The id an in-flight review takes off the waiting list when its operation commits. */
  private reviewed: string | undefined;

  /** Row helpers commit per call; an operation commits once, together with its outcome. */
  private readonly staging: MachineFlockWritableFlock = { ...this.flock, commit: () => {} };

  private nextRevision(
    id: string,
    current: AgentConfigMeta | undefined,
    next: AgentConfigMeta
  ): number {
    return current && JSON.stringify(current) === JSON.stringify(next)
      ? (this.state.revisions[id] ?? 1)
      : this.state.sequence + 1;
  }

  private commit(change: Partial<State>): void {
    if (this.damaged) {
      this.staged.clear();
      throw new Error('The Agent file on this machine is damaged');
    }
    const rows = new Map(this.rows);
    const revisions = { ...(change.revisions ?? this.state.revisions) };
    const setupRevisions = { ...this.state.setupRevisions };
    const deleted = new Set(this.state.deleted);
    let sequence = change.sequence ?? this.state.sequence;
    for (const [id, row] of this.staged) {
      const [family, configId] = row?.key ?? (JSON.parse(id) as unknown[]);
      if (row) rows.set(id, row);
      else if (!rows.delete(id)) continue;
      if (typeof configId !== 'string') continue;
      if (family === 'agentConfig') {
        delete setupRevisions[configId];
        const setupKey = machineFlockKeys.providerSetup(configId as AgentConfigId);
        if (row) {
          revisions[configId] = ++sequence;
          if (this.staged.get(JSON.stringify(setupKey)) === null)
            setupRevisions[configId] = sequence;
        } else {
          delete revisions[configId];
          deleted.add(configId);
        }
      }
      if (family === 'providerSetupCancellation') deleted.add(configId);
    }
    let pendingReview = change.pendingReview ?? this.state.pendingReview;
    if (this.reviewed !== undefined) {
      const reviewed = this.reviewed;
      pendingReview = pendingReview.filter((row) => row.key[1] !== reviewed);
      if (!rows.has(JSON.stringify(machineFlockKeys.agentConfig(reviewed as AgentConfigId)))) {
        delete revisions[reviewed];
        deleted.add(reviewed);
      }
    }
    const next: State = {
      ...this.state,
      ...change,
      sequence,
      revisions,
      setupRevisions,
      pendingReview,
      deleted: [...deleted],
      rows: [...rows.values()],
    };
    try {
      writePrivateCredentialFile(this.options.file, JSON.stringify(next));
    } finally {
      this.staged = new Map();
      this.reviewed = undefined;
    }
    this.state = next;
    this.rows = rows;
    for (const listener of this.listeners) listener();
  }

  private read(): State {
    let text: string;
    try {
      text = fs.readFileSync(this.options.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return EMPTY_STATE;
    }
    return StateSchema.parse(JSON.parse(text));
  }

  private configs() {
    return getMachineFlockAgentConfigs(
      readMachineFlockRowsFromFlock(this.flock, { families: ['agentConfig'] })
    );
  }

  private setups() {
    return getMachineFlockProviderSetups(
      readMachineFlockRowsFromFlock(this.flock, { families: ['providerSetup'] })
    );
  }

  private reviewConfigs(): AgentConfigMeta[] {
    return this.state.pendingReview.flatMap((stored) => {
      const row = parseMachineFlockRow(stored.key, stored.value);
      return row?.key[0] === 'agentConfig' ? [row.value as AgentConfigMeta] : [];
    });
  }

  private isCurrent(id: string, revision: number | undefined): boolean {
    return this.state.revisions[id] === revision;
  }

  private view(config: AgentConfigMeta) {
    return toOwnerAgentConfigView(config, this.state.revisions[config.id] ?? 1);
  }
}
