import {
  appendNotSubmittedAcpSessionIdToNoticeTurn,
  areConcreteAgentIdentitiesEqual,
  buildAgentSwitchedHistoryEntry,
  findAgentSwitchedNoticeMeta,
  formatAgentSwitchedTurnId,
  isAgentIdentityDifferent,
  isReplayEntryExcluded,
  resolvePendingAgentSwitchHandover,
  type ACPSessionId,
  type ACPTurnConfig,
  type AgentConfigCliType,
  type AgentConfigId,
  type AgentSwitchedMeta,
  type AgentType,
  type MachineId,
  type PartialSessionAgentIdentity,
  type ReplayPromptResult,
  type SessionAgentIdentity,
  type SessionHistoryInput,
  type SessionId,
  type SessionMeta,
  type SessionPendingAgentSwitchHandover,
} from '@lody/shared';
import type { SubmissionOutcome } from '@lody/shared/agent-domain';
import type { HistoryQueryRow, SessionTurnRead } from '@lody/shared/session-data';
import { Cause, Data, Effect, Exit, Option } from 'effect';
import { formatErrorMessage } from '@/utils/format-error';
import {
  resolveSessionLaunchSnapshot,
  type AgentConfigLaunchFields,
  type MachineSessionLaunchSnapshot,
} from './session-launch-config-resolver';
import { classifyTurnSubmissionFailure } from './turn-prompt-lifecycle';
import type { SessionConfig } from './types';

export const CONTEXT_FREE_RESTORE_MESSAGE =
  'The agent session could not be resumed, and this machine has not synced the earlier ' +
  'conversation yet, so there was nothing to restore the context from. The turn was not ' +
  'started — retry once the session finishes syncing so the agent keeps its history.';

const HANDOVER_BEST_EFFORT_TIMEOUT = '5 seconds' as const;
const HANDOVER_REVERT_STEP_TIMEOUT = '2 seconds' as const;
const HANDOVER_PERSIST_TIMEOUT = '10 seconds' as const;

export class AgentSwitchValidationError extends Data.TaggedError('AgentSwitchValidationError')<{
  readonly sessionId: SessionId;
  readonly message: string;
}> {}

export class AgentSwitchHistorySyncError extends Data.TaggedError('AgentSwitchHistorySyncError')<{
  readonly sessionId: SessionId;
  readonly message: string;
}> {}

export class AgentSwitchPrepareIoError extends Data.TaggedError('AgentSwitchPrepareIoError')<{
  readonly sessionId: SessionId;
  readonly cause: unknown;
}> {}

export class AgentSwitchCommitError extends Data.TaggedError('AgentSwitchCommitError')<{
  readonly sessionId: SessionId;
  readonly message: string;
  readonly cause?: unknown;
}> {}

export type SwitchLaunchOverlay = {
  readonly agentConfigId?: AgentConfigId;
  readonly codexAuth?: SessionConfig['codexAuth'];
  readonly accountProfile?: SessionConfig['accountProfile'];
  readonly profileSharedAssets?: SessionConfig['profileSharedAssets'];
  readonly env?: Record<string, string>;
  readonly customAcp?: SessionConfig['customAcp'];
  readonly runtimeOverrides?: SessionConfig['runtimeOverrides'];
  readonly magpieGatewayUrl?: SessionConfig['magpieGatewayUrl'];
};

export type ActiveHandoverPlan =
  | {
      readonly kind: 'switch';
      readonly triggerUserTurnId: string;
      readonly targetAgentConfigId: AgentConfigId;
      readonly cliType: AgentConfigCliType;
      readonly agentType: AgentType;
      readonly fromMeta: SessionMeta | undefined;
      readonly fromAgentName?: string;
      readonly toAgentName?: string;
      readonly launchOverlay: SwitchLaunchOverlay;
      readonly replay: ReplayPromptResult | null;
      readonly expectedPriorHistory: boolean;
    }
  | {
      readonly kind: 'recover';
      readonly triggerUserTurnId: string;
      readonly targetAgentConfigId?: AgentConfigId;
      readonly cliType: AgentConfigCliType;
      readonly agentType: AgentType;
      readonly needsNotice: boolean;
      readonly replay: ReplayPromptResult | null;
      readonly expectedPriorHistory: boolean;
    };

export type TurnHandoverPlan =
  | { readonly kind: 'none' }
  | { readonly kind: 'clear_stale_marker' }
  | ActiveHandoverPlan;

export function isActiveHandoverPlan(plan: TurnHandoverPlan): plan is ActiveHandoverPlan {
  return plan.kind === 'switch' || plan.kind === 'recover';
}

export type TurnHandoverPreparePorts = {
  readonly sessionId: SessionId;
  readonly machineId: MachineId;
  readonly workspaceId: SessionConfig['workspaceId'];
  readonly workspaceDocument: Parameters<
    typeof resolveSessionLaunchSnapshot
  >[0]['workspaceDocument'] & {
    getAgentConfigById(
      agentConfigId: AgentConfigId,
      machineId?: MachineId
    ): Promise<AgentConfigLaunchFields | null>;
  };
  readonly logger: Parameters<typeof resolveSessionLaunchSnapshot>[0]['logger'];
  readonly getSessionHistoryQuery: () => Promise<readonly HistoryQueryRow[]>;
  readonly readTurn: (turnId: string) => Promise<SessionTurnRead>;
  readonly waitForReplayableHistory: (
    excludeTurnId?: string
  ) => Promise<readonly HistoryQueryRow[]>;
  readonly buildAgentSwitchReplay: (excludeTurnId?: string) => Promise<ReplayPromptResult>;
};

export type HandoverPersistScope = 'meta' | 'doc' | 'all';

export type TurnHandoverCommitPorts = {
  readonly sessionId: SessionId;
  readonly now: () => number;
  readonly readTurn?: (turnId: string, signal?: AbortSignal) => Promise<SessionTurnRead>;
  readonly upsertNoticeTurn: (
    entry: SessionHistoryInput,
    beforeTurnId: string | undefined,
    signal?: AbortSignal
  ) => Promise<void>;
  readonly commitSwitchedAgentMeta: (
    args: {
      agentConfigId?: AgentConfigId;
      cliType: AgentConfigCliType;
      agentType: AgentType;
      acpSessionId: ACPSessionId;
      pendingAgentSwitchHandover: SessionPendingAgentSwitchHandover;
    },
    signal?: AbortSignal
  ) => Promise<void>;
  readonly updatePendingHandover: (
    handover: SessionPendingAgentSwitchHandover,
    signal?: AbortSignal
  ) => Promise<void>;
  readonly clearPendingHandover: (signal?: AbortSignal) => Promise<void>;
  readonly clearRuntimeConfig?: (
    preserveAcpSessionId: ACPSessionId,
    signal?: AbortSignal
  ) => Promise<void>;
  readonly persistPendingChanges: (
    signal?: AbortSignal,
    scope?: HandoverPersistScope
  ) => Promise<void>;
  readonly logWarn: (message: string) => void;
};

export interface HandoverWriteFence {
  readonly withSessionLease: <A, E, R>(
    sessionId: SessionId,
    body: (leaseSignal: AbortSignal) => Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E, R>;
}

/**
 * Per-session lease fence that aborts any prior lingering lease on acquire and
 * aborts the active lease on exit, fencing out late uncooperative writes.
 */
export const makeHandoverWriteFence = (): HandoverWriteFence => {
  const activeControllers = new Map<SessionId, AbortController>();
  return {
    withSessionLease: (sessionId, body) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          activeControllers.get(sessionId)?.abort();
          const controller = new AbortController();
          activeControllers.set(sessionId, controller);
          return controller;
        }),
        (controller) => body(controller.signal),
        (controller) =>
          Effect.sync(() => {
            controller.abort();
            if (activeControllers.get(sessionId) === controller) {
              activeControllers.delete(sessionId);
            }
          })
      ),
  };
};

/**
 * Determine whether a mounted ACP session must be retired before handling a turn.
 * Mounted-vs-committed identity comparison is symmetric so a legacy session never
 * reuses an uncommitted switched agent process.
 */
export function shouldRetireMountedSessionForAgentIdentity(args: {
  readonly mountedIdentity: SessionAgentIdentity | null | undefined;
  readonly mountedAcpSessionId?: ACPSessionId | null;
  readonly currentMeta:
    | Pick<
        SessionMeta,
        'agentConfigId' | 'cliType' | 'agentType' | 'acpSessionId' | 'pendingAgentSwitchHandover'
      >
    | undefined;
  readonly incomingConfig: PartialSessionAgentIdentity;
}): boolean {
  const { mountedIdentity, mountedAcpSessionId, currentMeta, incomingConfig } = args;
  if (currentMeta !== undefined) {
    const pendingHandover = resolvePendingAgentSwitchHandover(currentMeta);
    const hasPendingHandover = Boolean(currentMeta.pendingAgentSwitchHandover || pendingHandover);
    const expectedHandoverAcpId = currentMeta.acpSessionId ?? pendingHandover?.acpSessionId;
    if (
      hasPendingHandover &&
      mountedAcpSessionId &&
      expectedHandoverAcpId &&
      mountedAcpSessionId !== expectedHandoverAcpId
    ) {
      return true;
    }
    if (mountedIdentity && !areConcreteAgentIdentitiesEqual(mountedIdentity, currentMeta)) {
      return true;
    }
  }
  if (!mountedIdentity) return false;
  return isAgentIdentityDifferent({ base: mountedIdentity, candidate: incomingConfig });
}

/** Merge validated target agent launch fields onto a SessionConfig without mutating fallback defaults. */
export function applySwitchLaunchOverlay(
  target: Pick<
    SessionConfig,
    | 'agentConfigId'
    | 'codexAuth'
    | 'accountProfile'
    | 'profileSharedAssets'
    | 'env'
    | 'customAcp'
    | 'runtimeOverrides'
    | 'magpieGatewayUrl'
  >,
  overlay: SwitchLaunchOverlay,
  fallback?: Pick<
    ACPTurnConfig & {
      customAcp?: SessionConfig['customAcp'];
      runtimeOverrides?: SessionConfig['runtimeOverrides'];
      magpieGatewayUrl?: SessionConfig['magpieGatewayUrl'];
    },
    'customAcp' | 'runtimeOverrides' | 'magpieGatewayUrl'
  >
): void {
  if (overlay.agentConfigId !== undefined) {
    target.agentConfigId = overlay.agentConfigId;
  }
  target.codexAuth = overlay.codexAuth;
  target.accountProfile = overlay.accountProfile;
  target.profileSharedAssets = overlay.profileSharedAssets;
  target.env = overlay.env;
  target.customAcp = overlay.customAcp ?? fallback?.customAcp ?? undefined;
  target.runtimeOverrides = overlay.runtimeOverrides ?? fallback?.runtimeOverrides ?? undefined;
  target.magpieGatewayUrl = overlay.magpieGatewayUrl ?? fallback?.magpieGatewayUrl ?? undefined;
}

export function hasPriorReplayableEntryBefore(
  history: readonly { readonly id?: unknown; readonly role?: unknown }[],
  excludeTurnId?: string,
  stopAtExcludeTurnId = false
): boolean {
  for (const entry of history) {
    if (isReplayEntryExcluded(entry, excludeTurnId)) {
      if (stopAtExcludeTurnId) break;
      continue;
    }
    if (entry.role === 'user' || entry.role === 'assistant') {
      return true;
    }
  }
  return false;
}

export function classifyPendingHandoverRecovery(args: {
  pendingHandover: SessionPendingAgentSwitchHandover;
  history: readonly Pick<HistoryQueryRow, 'id' | 'role' | 'status' | 'finished' | 'items'>[];
  fullNoticeTurn?: SessionTurnRead;
}):
  | { readonly status: 'consumed_or_unknown' }
  | {
      readonly status: 'needs_replay';
      readonly needsNotice: boolean;
      readonly expectedPriorHistory: boolean;
    } {
  const handoverTurnId = args.pendingHandover.triggerUserTurnId;
  const noticeTurnId = formatAgentSwitchedTurnId(handoverTurnId);
  const noticeRow = args.history.find((entry) => entry.id === noticeTurnId);
  const fullNoticeMeta =
    args.fullNoticeTurn?.state === 'ready'
      ? findAgentSwitchedNoticeMeta(args.fullNoticeTurn.turn)
      : noticeRow
        ? findAgentSwitchedNoticeMeta(noticeRow)
        : undefined;
  const provablyNotSubmitted =
    Array.isArray(fullNoticeMeta?.notSubmittedAcpSessionIds) &&
    fullNoticeMeta.notSubmittedAcpSessionIds.includes(args.pendingHandover.acpSessionId);
  if (args.pendingHandover.stage === 'prompt_submitted' && !provablyNotSubmitted) {
    return { status: 'consumed_or_unknown' };
  }
  const userRow = args.history.find(
    (entry) => entry.id === handoverTurnId && entry.role === 'user'
  );
  const assistantRow = args.history.find(
    (entry) => entry.id === `assistant:${handoverTurnId}` && entry.role === 'assistant'
  );
  const positiveDeliveryEvidence =
    userRow?.status === 'delivery_unknown' ||
    userRow?.status === 'handled' ||
    (assistantRow?.items.length ?? 0) > 0;
  const consumedOrUnknown =
    args.pendingHandover.stage === 'committed' || provablyNotSubmitted
      ? positiveDeliveryEvidence
      : positiveDeliveryEvidence || assistantRow?.finished === true;
  if (consumedOrUnknown) {
    return { status: 'consumed_or_unknown' };
  }

  return {
    status: 'needs_replay',
    needsNotice: !noticeRow,
    expectedPriorHistory:
      args.pendingHandover.expectedPriorHistory === true ||
      (fullNoticeMeta?.messagesIncluded ?? 0) > 0,
  };
}

type ValidatedSwitchTarget = {
  readonly targetAgentConfigId: AgentConfigId;
  readonly toAgentName?: string;
  readonly launchOverlay: SwitchLaunchOverlay;
};

type CommittedHandoverRecord = SessionPendingAgentSwitchHandover & {
  readonly stage: 'committed';
};

function hasPriorSwitchHistoryExpectation(
  meta:
    | Pick<
        SessionMeta,
        | 'acpSessionId'
        | 'externalHistory'
        | 'lastHandledUserMsgId'
        | 'processingUserMsgId'
        | 'latestUserMsgId'
      >
    | undefined,
  userTurnId: string | undefined
): boolean {
  if (!meta) return false;
  if (meta.acpSessionId?.trim()) return true;
  if ((meta.externalHistory?.importedTurnCount ?? 0) > 0) return true;
  return [meta.lastHandledUserMsgId, meta.processingUserMsgId, meta.latestUserMsgId].some(
    (turnId) => !!turnId && turnId !== userTurnId
  );
}

function failValidation(
  sessionId: SessionId,
  message: string
): Effect.Effect<never, AgentSwitchValidationError> {
  return Effect.fail(new AgentSwitchValidationError({ sessionId, message }));
}

function validateSwitchTargetConfig(args: {
  sessionId: SessionId;
  machineId: MachineId;
  meta: SessionMeta | undefined;
  acpSessionConfig: Pick<ACPTurnConfig, 'agentConfigId' | 'cliType' | 'agentType'>;
  snapshot: MachineSessionLaunchSnapshot;
}): Effect.Effect<ValidatedSwitchTarget, AgentSwitchValidationError> {
  const { sessionId, machineId, meta, acpSessionConfig, snapshot } = args;
  const targetAgentConfigId = acpSessionConfig.agentConfigId ?? meta?.agentConfigId;
  if (!targetAgentConfigId) {
    return failValidation(
      sessionId,
      `Session was created with ${meta?.cliType ?? 'unknown'}/${meta?.agentType ?? 'unknown'} and cannot switch to ${acpSessionConfig.cliType}/${acpSessionConfig.agentType} without a target agent configuration`
    );
  }
  const targetConfig = snapshot.agentConfig;
  if (!targetConfig) {
    return failValidation(
      sessionId,
      `Target agent configuration ${targetAgentConfigId} was not found on this machine`
    );
  }
  if (!targetConfig.machineId) {
    return failValidation(
      sessionId,
      `Target agent configuration ${targetAgentConfigId} is missing a machine binding`
    );
  }
  if (targetConfig.machineId !== machineId) {
    return failValidation(
      sessionId,
      `Target agent configuration ${targetAgentConfigId} belongs to another machine`
    );
  }
  if (!targetConfig.cliType || !targetConfig.agentType) {
    return failValidation(
      sessionId,
      `Target agent configuration ${targetAgentConfigId} has incomplete provider identity`
    );
  }
  if (
    targetConfig.cliType !== acpSessionConfig.cliType ||
    targetConfig.agentType !== acpSessionConfig.agentType
  ) {
    return failValidation(
      sessionId,
      `Target agent configuration ${targetAgentConfigId} (${targetConfig.cliType}/${targetConfig.agentType}) does not match requested ${acpSessionConfig.cliType}/${acpSessionConfig.agentType}`
    );
  }

  const resolvedLaunch = snapshot.resolution.config;
  const toAgentName = typeof targetConfig.name === 'string' ? targetConfig.name : undefined;
  return Effect.succeed({
    targetAgentConfigId,
    ...(toAgentName ? { toAgentName } : {}),
    launchOverlay: {
      agentConfigId: targetAgentConfigId,
      codexAuth: resolvedLaunch?.codexAuth,
      accountProfile: resolvedLaunch?.accountProfile,
      profileSharedAssets: resolvedLaunch?.profileSharedAssets,
      env: resolvedLaunch?.env,
      customAcp: resolvedLaunch?.customAcp,
      runtimeOverrides: resolvedLaunch?.runtimeOverrides,
      magpieGatewayUrl: resolvedLaunch?.magpieGatewayUrl,
    },
  });
}

function buildAgentSwitchedNoticeMeta(args: {
  fromMeta: SessionMeta | undefined;
  fromAgentName?: string;
  toAgentConfigId?: AgentConfigId;
  toCliType: AgentConfigCliType;
  toAgentType: AgentType;
  toAgentName?: string;
  replay?: ReplayPromptResult | null;
}): AgentSwitchedMeta {
  return {
    ...(args.fromMeta?.agentConfigId ? { fromAgentConfigId: args.fromMeta.agentConfigId } : {}),
    ...(args.fromMeta?.cliType ? { fromCliType: args.fromMeta.cliType } : {}),
    ...(args.fromMeta?.agentType ? { fromAgentType: args.fromMeta.agentType } : {}),
    ...(args.fromAgentName ? { fromAgentName: args.fromAgentName } : {}),
    ...(args.toAgentConfigId ? { toAgentConfigId: args.toAgentConfigId } : {}),
    toCliType: args.toCliType,
    toAgentType: args.toAgentType,
    ...(args.toAgentName ? { toAgentName: args.toAgentName } : {}),
    ...(args.replay?.stats.truncated ? { truncated: true } : {}),
    ...(args.replay ? { messagesIncluded: args.replay.stats.messagesIncluded } : {}),
    ...(args.replay?.stats.messagesOmitted !== undefined
      ? { messagesOmitted: args.replay.stats.messagesOmitted }
      : {}),
  };
}

const tryPrepareIo = <A>(
  sessionId: SessionId,
  tryFn: () => Promise<A>
): Effect.Effect<A, AgentSwitchPrepareIoError> =>
  Effect.tryPromise({
    try: tryFn,
    catch: (cause) => new AgentSwitchPrepareIoError({ sessionId, cause }),
  });

const prepareBoundedReplay = Effect.fnUntraced(function* (
  boundaryTurnId: string,
  expectedPriorHistory: boolean,
  ports: TurnHandoverPreparePorts
): Effect.fn.Return<
  { readonly replay: ReplayPromptResult | null; readonly expectedPriorHistory: boolean },
  AgentSwitchHistorySyncError | AgentSwitchPrepareIoError
> {
  const preBoundaryHistory = yield* tryPrepareIo(ports.sessionId, () =>
    ports.waitForReplayableHistory(boundaryTurnId)
  );
  const hasPriorHistory = hasPriorReplayableEntryBefore(preBoundaryHistory, boundaryTurnId, true);
  if (expectedPriorHistory && !hasPriorHistory) {
    return yield* Effect.fail(
      new AgentSwitchHistorySyncError({
        sessionId: ports.sessionId,
        message: CONTEXT_FREE_RESTORE_MESSAGE,
      })
    );
  }
  const replay = hasPriorHistory
    ? yield* tryPrepareIo(ports.sessionId, () => ports.buildAgentSwitchReplay(boundaryTurnId))
    : null;
  const includedReplay = replay && replay.stats.messagesIncluded > 0 ? replay : null;
  return {
    replay: includedReplay,
    expectedPriorHistory: expectedPriorHistory || includedReplay !== null,
  };
});

/**
 * Plan explicit cross-agent handover or crash recovery for the current turn.
 * Validates target configs fail-closed and blocks context-free handovers when
 * prior history is expected but not yet synced on this machine.
 */
export const prepareTurnHandover = Effect.fnUntraced(function* (args: {
  meta: SessionMeta | undefined;
  acpSessionConfig: Pick<ACPTurnConfig, 'agentConfigId' | 'cliType' | 'agentType'>;
  executionUserTurnId?: string;
  messageUserTurnId?: string;
  ports: TurnHandoverPreparePorts;
}): Effect.fn.Return<
  TurnHandoverPlan,
  AgentSwitchValidationError | AgentSwitchHistorySyncError | AgentSwitchPrepareIoError
> {
  const { meta, acpSessionConfig, ports } = args;
  if (isAgentIdentityDifferent({ base: meta, candidate: acpSessionConfig })) {
    const triggerUserTurnId = args.executionUserTurnId ?? args.messageUserTurnId;
    if (!triggerUserTurnId) {
      return yield* failValidation(
        ports.sessionId,
        'Cannot switch agent without a concrete user turn id'
      );
    }

    const targetAgentConfigId = acpSessionConfig.agentConfigId ?? meta?.agentConfigId;
    const [snapshot, fromConfig] = yield* tryPrepareIo(ports.sessionId, () =>
      Promise.all([
        resolveSessionLaunchSnapshot({
          workspaceDocument: ports.workspaceDocument,
          workspaceId: ports.workspaceId,
          machineId: ports.machineId,
          sessionId: ports.sessionId,
          sessionMeta: meta,
          agentConfigIdOverride: targetAgentConfigId,
          logger: ports.logger,
        }),
        meta?.agentConfigId && targetAgentConfigId && meta.agentConfigId !== targetAgentConfigId
          ? ports.workspaceDocument
              .getAgentConfigById(meta.agentConfigId, ports.machineId)
              .catch(() => null)
          : Promise.resolve(null),
      ])
    );

    const validated = yield* validateSwitchTargetConfig({
      sessionId: ports.sessionId,
      machineId: ports.machineId,
      meta,
      acpSessionConfig,
      snapshot,
    });

    const fromAgentName =
      fromConfig && 'name' in fromConfig && typeof fromConfig.name === 'string'
        ? fromConfig.name
        : undefined;

    const { replay, expectedPriorHistory } = yield* prepareBoundedReplay(
      triggerUserTurnId,
      hasPriorSwitchHistoryExpectation(meta, triggerUserTurnId),
      ports
    );

    return {
      kind: 'switch',
      triggerUserTurnId,
      targetAgentConfigId: validated.targetAgentConfigId,
      cliType: acpSessionConfig.cliType,
      agentType: acpSessionConfig.agentType,
      fromMeta: meta,
      ...(fromAgentName ? { fromAgentName } : {}),
      ...(validated.toAgentName ? { toAgentName: validated.toAgentName } : {}),
      launchOverlay: validated.launchOverlay,
      replay,
      expectedPriorHistory,
    };
  }

  const pendingHandover = resolvePendingAgentSwitchHandover(meta);
  if (!pendingHandover) {
    return { kind: 'none' };
  }

  const handoverHistory = yield* tryPrepareIo(ports.sessionId, () =>
    ports.getSessionHistoryQuery()
  );
  const noticeTurnId = formatAgentSwitchedTurnId(pendingHandover.triggerUserTurnId);
  const fullNoticeTurn = handoverHistory.some((entry) => entry.id === noticeTurnId)
    ? yield* tryPrepareIo(ports.sessionId, () => ports.readTurn(noticeTurnId))
    : undefined;

  const classification = classifyPendingHandoverRecovery({
    pendingHandover,
    history: handoverHistory,
    fullNoticeTurn,
  });
  if (classification.status === 'consumed_or_unknown') {
    return { kind: 'clear_stale_marker' };
  }

  const recoveryBoundaryTurnId = args.executionUserTurnId ?? pendingHandover.triggerUserTurnId;
  const { replay, expectedPriorHistory } = yield* prepareBoundedReplay(
    recoveryBoundaryTurnId,
    classification.expectedPriorHistory,
    ports
  );

  return {
    kind: 'recover',
    triggerUserTurnId: pendingHandover.triggerUserTurnId,
    ...(meta?.agentConfigId ? { targetAgentConfigId: meta.agentConfigId } : {}),
    cliType: acpSessionConfig.cliType,
    agentType: acpSessionConfig.agentType,
    needsNotice: classification.needsNotice,
    replay,
    expectedPriorHistory,
  };
});

const tryFenced = <A, E>(
  leaseSignal: AbortSignal,
  run: (signal: AbortSignal) => Promise<A>,
  onError: (cause: unknown) => E
): Effect.Effect<A, E> =>
  Effect.tryPromise({
    try: (stepSignal) => {
      const signal = AbortSignal.any([leaseSignal, stepSignal]);
      if (signal.aborted) {
        return Promise.reject(signal.reason ?? new Error('Handover write fenced'));
      }
      return run(signal);
    },
    catch: onError,
  });

const runBoundedCommitStep = <A>(
  sessionId: SessionId,
  leaseSignal: AbortSignal,
  label: string,
  run: (signal: AbortSignal) => Promise<A>
): Effect.Effect<A, AgentSwitchCommitError> =>
  tryFenced(
    leaseSignal,
    run,
    (cause) =>
      new AgentSwitchCommitError({
        sessionId,
        message: `Failed ${label}: ${formatErrorMessage(cause)}`,
        cause,
      })
  ).pipe(
    Effect.timeoutOption(HANDOVER_PERSIST_TIMEOUT),
    Effect.flatMap(
      Option.match({
        onNone: () =>
          Effect.fail(
            new AgentSwitchCommitError({
              sessionId,
              message: `Timed out ${label}`,
            })
          ),
        onSome: Effect.succeed,
      })
    )
  );

const runBestEffortBounded = (
  sessionId: SessionId,
  leaseSignal: AbortSignal,
  label: string,
  logWarn: (message: string) => void,
  run: (signal: AbortSignal) => Promise<void>,
  timeout: '2 seconds' | '5 seconds' = HANDOVER_BEST_EFFORT_TIMEOUT
): Effect.Effect<void, never> =>
  Effect.suspend(() => {
    if (leaseSignal.aborted) return Effect.void;
    return tryFenced(leaseSignal, run, (error) => error).pipe(
      Effect.timeoutOption(timeout),
      Effect.flatMap((result) =>
        Option.isNone(result)
          ? Effect.sync(() => {
              logWarn(`[${sessionId}] Timed out ${label}`);
            })
          : Effect.void
      ),
      Effect.catch((error) =>
        Effect.sync(() => {
          logWarn(`[${sessionId}] Failed ${label}: ${formatErrorMessage(error)}`);
        })
      )
    );
  });

const commitHandoverInternal = (args: {
  readonly plan: ActiveHandoverPlan;
  readonly acpSessionId: ACPSessionId;
  readonly leaseSignal: AbortSignal;
  readonly ports: TurnHandoverCommitPorts;
}): Effect.Effect<CommittedHandoverRecord, AgentSwitchCommitError> => {
  const { plan, acpSessionId, leaseSignal, ports } = args;
  const shouldWriteNotice = plan.kind === 'switch' || plan.needsNotice;
  const committedHandover: CommittedHandoverRecord = {
    triggerUserTurnId: plan.triggerUserTurnId,
    acpSessionId,
    ...(plan.expectedPriorHistory ? { expectedPriorHistory: true } : {}),
    stage: 'committed',
  };

  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      yield* restore(Effect.void);

      yield* restore(
        runBoundedCommitStep(
          ports.sessionId,
          leaseSignal,
          'committing switched agent metadata',
          (s) =>
            ports.commitSwitchedAgentMeta(
              {
                ...(plan.targetAgentConfigId !== undefined
                  ? { agentConfigId: plan.targetAgentConfigId }
                  : {}),
                cliType: plan.cliType,
                agentType: plan.agentType,
                acpSessionId,
                pendingAgentSwitchHandover: committedHandover,
              },
              s
            )
        )
      );

      yield* restore(Effect.void);

      yield* restore(
        runBoundedCommitStep(
          ports.sessionId,
          leaseSignal,
          'persisting committed agent switch metadata',
          (s) => ports.persistPendingChanges(s, 'meta')
        )
      );

      if (ports.clearRuntimeConfig) {
        const clearRuntimeConfig = ports.clearRuntimeConfig;
        yield* restore(
          runBestEffortBounded(
            ports.sessionId,
            leaseSignal,
            'clearing runtime config during agent switch',
            ports.logWarn,
            (s) => clearRuntimeConfig(acpSessionId, s)
          )
        );
      }

      if (shouldWriteNotice) {
        const entry = buildAgentSwitchedHistoryEntry(
          buildAgentSwitchedNoticeMeta({
            fromMeta: plan.kind === 'switch' ? plan.fromMeta : undefined,
            fromAgentName: plan.kind === 'switch' ? plan.fromAgentName : undefined,
            toAgentConfigId: plan.targetAgentConfigId,
            toCliType: plan.cliType,
            toAgentType: plan.agentType,
            toAgentName: plan.kind === 'switch' ? plan.toAgentName : undefined,
            replay: plan.replay,
          }),
          ports.now(),
          plan.triggerUserTurnId
        );
        yield* restore(Effect.void);
        yield* restore(
          runBoundedCommitStep(ports.sessionId, leaseSignal, 'writing agent-switched notice', (s) =>
            ports.upsertNoticeTurn(entry, plan.triggerUserTurnId, s)
          )
        );
      }

      if (shouldWriteNotice || ports.clearRuntimeConfig) {
        yield* restore(Effect.void);
        yield* restore(
          runBoundedCommitStep(
            ports.sessionId,
            leaseSignal,
            'persisting pending agent switch changes',
            (s) => ports.persistPendingChanges(s, 'doc')
          )
        );
      }

      return committedHandover;
    })
  );
};

const withPromptSubmittedFenceInternal = <A, E, R>(args: {
  readonly committed: CommittedHandoverRecord;
  readonly leaseSignal: AbortSignal;
  readonly promptState: {
    readonly hasPromptStarted: () => boolean;
    readonly getSubmissionOutcome?: () => SubmissionOutcome | undefined;
    readonly hasPriorPromptAttempt?: () => boolean;
  };
  readonly ports: TurnHandoverCommitPorts;
  readonly runPrompt: Effect.Effect<A, E, R>;
}): Effect.Effect<A, E | AgentSwitchCommitError, R> => {
  const { committed, leaseSignal, promptState, ports } = args;
  const submittedHandover: SessionPendingAgentSwitchHandover = {
    ...committed,
    stage: 'prompt_submitted',
  };

  return Effect.uninterruptibleMask((restore) => {
    let markAttempted = false;

    return Effect.gen(function* () {
      yield* restore(Effect.void);
      markAttempted = true;

      yield* restore(
        runBoundedCommitStep(
          ports.sessionId,
          leaseSignal,
          'marking prompt_submitted handover stage',
          (s) => ports.updatePendingHandover(submittedHandover, s)
        )
      );

      yield* restore(
        runBoundedCommitStep(
          ports.sessionId,
          leaseSignal,
          'persisting prompt_submitted handover stage',
          (s) => ports.persistPendingChanges(s, 'meta')
        )
      );

      return yield* restore(args.runPrompt);
    }).pipe(
      Effect.onExit((exit) => {
        if (!Exit.isFailure(exit) || !markAttempted) {
          return Effect.void;
        }
        const provablyNotSubmitted =
          !promptState.hasPromptStarted() ||
          (!(promptState.hasPriorPromptAttempt?.() === true) &&
            classifyTurnSubmissionFailure(
              Cause.squash(exit.cause),
              promptState.getSubmissionOutcome?.()
            ).provablyNotInserted);
        if (!provablyNotSubmitted) {
          return Effect.void;
        }
        return Effect.gen(function* () {
          yield* runBestEffortBounded(
            ports.sessionId,
            leaseSignal,
            'reverting prompt_submitted handover stage',
            ports.logWarn,
            (s) => ports.updatePendingHandover(committed, s),
            HANDOVER_REVERT_STEP_TIMEOUT
          );
          let noticeWriteAttempted = false;
          if (ports.readTurn) {
            const readTurn = ports.readTurn;
            const noticeTurnId = formatAgentSwitchedTurnId(committed.triggerUserTurnId);
            yield* runBestEffortBounded(
              ports.sessionId,
              leaseSignal,
              'recording durable non-submission proof',
              ports.logWarn,
              async (s) => {
                const read = await readTurn(noticeTurnId, s);
                if (s.aborted || read.state !== 'ready') return;
                const updated = appendNotSubmittedAcpSessionIdToNoticeTurn(
                  read.turn as SessionHistoryInput,
                  committed.acpSessionId
                );
                if (!updated || s.aborted) return;
                noticeWriteAttempted = true;
                await ports.upsertNoticeTurn(updated, undefined, s);
              },
              HANDOVER_REVERT_STEP_TIMEOUT
            );
          }
          yield* runBestEffortBounded(
            ports.sessionId,
            leaseSignal,
            'persisting reverted handover stage',
            ports.logWarn,
            (s) => ports.persistPendingChanges(s, noticeWriteAttempted ? 'all' : 'meta'),
            HANDOVER_REVERT_STEP_TIMEOUT
          );
        });
      })
    );
  });
};

/**
 * Execute a turn with full mid-session handover lifecycle protection:
 * commits and persists switched agent metadata before writing the
 * `agent_switched` notice, fences `stage = 'prompt_submitted'` around `runPrompt`
 * (reverting with durable `notSubmittedAcpSessionIds` proof on provable
 * non-submission), and performs bounded non-fatal completion cleanup on success.
 */
export const runPromptWithHandover = <A, E, R>(args: {
  readonly plan: TurnHandoverPlan;
  readonly acpSessionId: ACPSessionId | null | undefined;
  readonly promptState: {
    readonly hasPromptStarted: () => boolean;
    readonly getSubmissionOutcome?: () => SubmissionOutcome | undefined;
    readonly hasPriorPromptAttempt?: () => boolean;
  };
  readonly ports: TurnHandoverCommitPorts;
  readonly fence?: HandoverWriteFence;
  readonly runPrompt: Effect.Effect<A, E, R>;
}): Effect.Effect<A, E | AgentSwitchCommitError, R> => {
  if (args.plan.kind === 'none') {
    return args.runPrompt;
  }

  const withLease = args.fence
    ? <X, XE, XR>(body: (leaseSignal: AbortSignal) => Effect.Effect<X, XE, XR>) =>
        args.fence!.withSessionLease(args.ports.sessionId, body)
    : <X, XE, XR>(body: (leaseSignal: AbortSignal) => Effect.Effect<X, XE, XR>) =>
        body(new AbortController().signal);

  if (args.plan.kind === 'clear_stale_marker') {
    return withLease((leaseSignal) =>
      Effect.gen(function* () {
        const result = yield* args.runPrompt;
        yield* runBestEffortBounded(
          args.ports.sessionId,
          leaseSignal,
          'clearing pending agent switch handover after completed turn',
          args.ports.logWarn,
          (s) => args.ports.clearPendingHandover(s)
        );
        return result;
      })
    );
  }

  const activePlan: ActiveHandoverPlan = args.plan;
  return withLease((leaseSignal) =>
    Effect.gen(function* () {
      const committed = args.acpSessionId
        ? yield* commitHandoverInternal({
            plan: activePlan,
            acpSessionId: args.acpSessionId,
            leaseSignal,
            ports: args.ports,
          })
        : null;

      const result = committed
        ? yield* withPromptSubmittedFenceInternal({
            committed,
            leaseSignal,
            promptState: args.promptState,
            ports: args.ports,
            runPrompt: args.runPrompt,
          })
        : yield* args.runPrompt;

      if (committed !== null || activePlan.kind === 'recover') {
        yield* runBestEffortBounded(
          args.ports.sessionId,
          leaseSignal,
          'clearing pending agent switch handover after completed turn',
          args.ports.logWarn,
          (s) => args.ports.clearPendingHandover(s)
        );
      }

      return result;
    })
  );
};
