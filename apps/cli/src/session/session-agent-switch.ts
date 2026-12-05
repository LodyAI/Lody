import {
  areConcreteAgentIdentitiesEqual,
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
import { isTurnSwitchingSessionAgent } from './session-dispatch-logic';
import { classifyTurnSubmissionFailure } from './turn-prompt-lifecycle';
import type { SessionConfig } from './types';

export const CONTEXT_FREE_RESTORE_MESSAGE =
  'The agent session could not be resumed, and this machine has not synced the earlier ' +
  'conversation yet, so there was nothing to restore the context from. The turn was not ' +
  'started — retry once the session finishes syncing so the agent keeps its history.';

const HANDOVER_NOTICE_ROLLBACK_TIMEOUT = '5 seconds' as const;
const HANDOVER_PERSIST_TIMEOUT = '10 seconds' as const;

export class AgentSwitchValidationError extends Data.TaggedError('AgentSwitchValidationError')<{
  readonly sessionId: SessionId;
  readonly message: string;
}> {}

export class AgentSwitchHistorySyncError extends Data.TaggedError('AgentSwitchHistorySyncError')<{
  readonly sessionId: SessionId;
  readonly message: string;
}> {}

export class AgentSwitchCommitError extends Data.TaggedError('AgentSwitchCommitError')<{
  readonly sessionId: SessionId;
  readonly message: string;
  readonly cause?: unknown;
}> {}

export type SwitchLaunchOverlay = {
  readonly agentConfigId?: AgentConfigId;
  readonly codexAuth?: SessionConfig['codexAuth'];
  readonly env?: Record<string, string>;
  readonly customAcp?: SessionConfig['customAcp'];
  readonly runtimeOverrides?: SessionConfig['runtimeOverrides'];
  readonly magpieGatewayUrl?: SessionConfig['magpieGatewayUrl'];
};

export type ValidatedSwitchTarget = {
  readonly targetAgentConfigId: AgentConfigId;
  readonly snapshot: MachineSessionLaunchSnapshot;
  readonly fromAgentName?: string;
  readonly toAgentName?: string;
  readonly launchOverlay: SwitchLaunchOverlay;
};

export type TurnHandoverPlan =
  | {
      readonly kind: 'none';
      readonly clearStaleHandoverMarker?: boolean;
    }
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

export type TurnHandoverCommitPorts = {
  readonly sessionId: SessionId;
  readonly now: () => number;
  readonly writeNotice: (
    entry: SessionHistoryInput,
    beforeTurnId: string,
    signal?: AbortSignal
  ) => Promise<void>;
  readonly removeNotice: (turnId: string, signal?: AbortSignal) => Promise<void>;
  readonly commitSwitchedAgentMeta: (
    args: {
      agentConfigId?: AgentConfigId;
      cliType: AgentConfigCliType;
      agentType: AgentType;
      acpSessionId: ACPSessionId;
      pendingAgentSwitchHandover: SessionPendingAgentSwitchHandover;
      onCommitted?: () => void;
    },
    signal?: AbortSignal
  ) => Promise<void>;
  readonly clearRuntimeConfig?: (signal?: AbortSignal) => Promise<void>;
  readonly persistPendingChanges: (signal?: AbortSignal) => Promise<void>;
  readonly logWarn: (message: string) => void;
};

/**
 * Determine whether a mounted ACP session must be retired before handling a turn.
 * Mounted-vs-committed meta comparison is symmetric so a legacy session never
 * reuses an uncommitted switched agent process.
 */
export function shouldRetireMountedSessionForAgentIdentity(
  mountedIdentity: SessionAgentIdentity | null | undefined,
  currentMeta:
    | Pick<
        SessionMeta,
        'agentConfigId' | 'cliType' | 'agentType' | 'acpSessionId' | 'pendingAgentSwitchHandover'
      >
    | undefined,
  incomingConfig: PartialSessionAgentIdentity
): boolean {
  if (currentMeta !== undefined) {
    if (resolvePendingAgentSwitchHandover(currentMeta)) {
      return true;
    }
    if (mountedIdentity && !areConcreteAgentIdentitiesEqual(mountedIdentity, currentMeta)) {
      return true;
    }
  }
  if (!mountedIdentity) return false;
  return isAgentIdentityDifferent(mountedIdentity, incomingConfig);
}

/** Merge validated target agent launch fields onto a SessionConfig without mutating fallback defaults. */
export function applySwitchLaunchOverlay(
  target: Pick<
    SessionConfig,
    'agentConfigId' | 'codexAuth' | 'env' | 'customAcp' | 'runtimeOverrides' | 'magpieGatewayUrl'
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

export function hasPriorSwitchHistoryExpectation(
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

/**
 * Validate resolved target agent config identity fail-closed. Missing machineId,
 * cliType, or agentType is rejected rather than silently accepted.
 */
export function validateSwitchTargetConfig(args: {
  sessionId: SessionId;
  machineId: MachineId;
  meta: SessionMeta | undefined;
  acpSessionConfig: Pick<ACPTurnConfig, 'agentConfigId' | 'cliType' | 'agentType'>;
  snapshot: MachineSessionLaunchSnapshot;
  fromAgentName?: string;
}): Effect.Effect<ValidatedSwitchTarget, AgentSwitchValidationError> {
  const { sessionId, machineId, meta, acpSessionConfig, snapshot, fromAgentName } = args;
  const targetAgentConfigId = acpSessionConfig.agentConfigId ?? meta?.agentConfigId;
  if (!targetAgentConfigId) {
    return Effect.fail(
      new AgentSwitchValidationError({
        sessionId,
        message: `Session was created with ${meta?.cliType ?? 'unknown'}/${meta?.agentType ?? 'unknown'} and cannot switch to ${acpSessionConfig.cliType}/${acpSessionConfig.agentType} without a target agent configuration`,
      })
    );
  }
  const targetConfig = snapshot.agentConfig;
  if (!targetConfig) {
    return Effect.fail(
      new AgentSwitchValidationError({
        sessionId,
        message: `Target agent configuration ${targetAgentConfigId} was not found on this machine`,
      })
    );
  }
  if (!targetConfig.machineId) {
    return Effect.fail(
      new AgentSwitchValidationError({
        sessionId,
        message: `Target agent configuration ${targetAgentConfigId} is missing a machine binding`,
      })
    );
  }
  if (targetConfig.machineId !== machineId) {
    return Effect.fail(
      new AgentSwitchValidationError({
        sessionId,
        message: `Target agent configuration ${targetAgentConfigId} belongs to another machine`,
      })
    );
  }
  if (!targetConfig.cliType || !targetConfig.agentType) {
    return Effect.fail(
      new AgentSwitchValidationError({
        sessionId,
        message: `Target agent configuration ${targetAgentConfigId} has incomplete provider identity`,
      })
    );
  }
  if (
    targetConfig.cliType !== acpSessionConfig.cliType ||
    targetConfig.agentType !== acpSessionConfig.agentType
  ) {
    return Effect.fail(
      new AgentSwitchValidationError({
        sessionId,
        message: `Target agent configuration ${targetAgentConfigId} (${targetConfig.cliType}/${targetConfig.agentType}) does not match requested ${acpSessionConfig.cliType}/${acpSessionConfig.agentType}`,
      })
    );
  }

  const resolvedLaunch = snapshot.resolution.config;
  const toAgentName = typeof targetConfig.name === 'string' ? targetConfig.name : undefined;
  return Effect.succeed({
    targetAgentConfigId,
    snapshot,
    ...(fromAgentName ? { fromAgentName } : {}),
    ...(toAgentName ? { toAgentName } : {}),
    launchOverlay: {
      agentConfigId: targetAgentConfigId,
      codexAuth: resolvedLaunch?.codexAuth,
      env: resolvedLaunch?.env,
      customAcp: resolvedLaunch?.customAcp,
      runtimeOverrides: resolvedLaunch?.runtimeOverrides,
      magpieGatewayUrl: resolvedLaunch?.magpieGatewayUrl,
    },
  });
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

  const expectedPriorHistory =
    args.pendingHandover.expectedPriorHistory === true ||
    (fullNoticeMeta?.messagesIncluded ?? 0) > 0;

  return {
    status: 'needs_replay',
    needsNotice: !noticeRow,
    expectedPriorHistory,
  };
}

export function buildAgentSwitchedNoticeMeta(args: {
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

export function buildAgentSwitchedHistoryEntry(
  meta: AgentSwitchedMeta,
  nowMs: number,
  beforeTurnId: string
): SessionHistoryInput {
  return {
    id: formatAgentSwitchedTurnId(beforeTurnId),
    role: 'system',
    timestamp: new Date(nowMs).toISOString(),
    read: undefined,
    userId: undefined,
    fileDiff: [],
    items: [
      {
        type: 'system_notice',
        text: undefined,
        name: 'agent_switched',
        meta,
      },
    ],
  };
}

/**
 * Record an `acpSessionId` in `agent_switched.meta.notSubmittedAcpSessionIds` so
 * restart recovery retains durable proof even if `pendingAgentSwitchHandover`
 * on session metadata kept `stage: 'prompt_submitted'` across a crash.
 */
export function appendNotSubmittedAcpSessionIdToNoticeTurn(
  turn: SessionHistoryInput,
  acpSessionId: ACPSessionId
): SessionHistoryInput | null {
  if (turn.role !== 'system' || !Array.isArray(turn.items)) return null;
  let updated = false;
  const items = turn.items.map((item) => {
    if (
      updated ||
      !item ||
      typeof item !== 'object' ||
      item.type !== 'system_notice' ||
      item.name !== 'agent_switched' ||
      !item.meta ||
      typeof item.meta !== 'object'
    ) {
      return item;
    }
    const meta = item.meta as AgentSwitchedMeta;
    const existing = Array.isArray(meta.notSubmittedAcpSessionIds)
      ? meta.notSubmittedAcpSessionIds
      : [];
    const nextIds = existing.includes(acpSessionId)
      ? existing
      : [...existing, acpSessionId].slice(-32);
    updated = true;
    return {
      ...item,
      meta: {
        ...meta,
        notSubmittedAcpSessionIds: nextIds,
      },
    };
  });
  return updated ? { ...turn, items } : null;
}

/**
 * Plan explicit cross-agent handover or crash recovery for the current turn.
 * Validates target configs fail-closed and blocks context-free handovers when
 * prior history is expected but not yet synced on this machine.
 */
export const prepareTurnHandover = (args: {
  meta: SessionMeta | undefined;
  acpSessionConfig: Pick<ACPTurnConfig, 'agentConfigId' | 'cliType' | 'agentType'>;
  executionUserTurnId?: string;
  messageUserTurnId?: string;
  ports: TurnHandoverPreparePorts;
}): Effect.Effect<
  TurnHandoverPlan,
  AgentSwitchValidationError | AgentSwitchHistorySyncError | unknown
> =>
  Effect.gen(function* () {
    const { meta, acpSessionConfig, ports } = args;
    if (isTurnSwitchingSessionAgent(meta, acpSessionConfig)) {
      const triggerUserTurnId = args.executionUserTurnId ?? args.messageUserTurnId;
      if (!triggerUserTurnId) {
        return yield* Effect.fail(
          new AgentSwitchValidationError({
            sessionId: ports.sessionId,
            message: 'Cannot switch agent without a concrete user turn id',
          })
        );
      }

      const targetAgentConfigId = acpSessionConfig.agentConfigId ?? meta?.agentConfigId;
      const [snapshot, fromConfig] = yield* Effect.tryPromise({
        try: () =>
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
          ]),
        catch: (error) => error,
      });

      const fromAgentName =
        fromConfig && 'name' in fromConfig && typeof fromConfig.name === 'string'
          ? fromConfig.name
          : undefined;

      const validated = yield* validateSwitchTargetConfig({
        sessionId: ports.sessionId,
        machineId: ports.machineId,
        meta,
        acpSessionConfig,
        snapshot,
        fromAgentName,
      });

      const preBoundaryHistory = yield* Effect.tryPromise({
        try: () => ports.waitForReplayableHistory(triggerUserTurnId),
        catch: (error) => error,
      });
      const hasPriorHistory = hasPriorReplayableEntryBefore(
        preBoundaryHistory,
        triggerUserTurnId,
        true
      );
      if (hasPriorSwitchHistoryExpectation(meta, triggerUserTurnId) && !hasPriorHistory) {
        return yield* Effect.fail(
          new AgentSwitchHistorySyncError({
            sessionId: ports.sessionId,
            message: CONTEXT_FREE_RESTORE_MESSAGE,
          })
        );
      }

      const replay = hasPriorHistory
        ? yield* Effect.tryPromise({
            try: () => ports.buildAgentSwitchReplay(triggerUserTurnId),
            catch: (error) => error,
          })
        : null;
      const includedReplay = replay && replay.stats.messagesIncluded > 0 ? replay : null;

      return {
        kind: 'switch',
        triggerUserTurnId,
        targetAgentConfigId: validated.targetAgentConfigId,
        cliType: acpSessionConfig.cliType,
        agentType: acpSessionConfig.agentType,
        fromMeta: meta,
        ...(validated.fromAgentName ? { fromAgentName: validated.fromAgentName } : {}),
        ...(validated.toAgentName ? { toAgentName: validated.toAgentName } : {}),
        launchOverlay: validated.launchOverlay,
        replay: includedReplay,
        expectedPriorHistory: hasPriorHistory || includedReplay !== null,
      } satisfies TurnHandoverPlan;
    }

    const pendingHandover = resolvePendingAgentSwitchHandover(meta);
    if (!pendingHandover) {
      return { kind: 'none' } satisfies TurnHandoverPlan;
    }

    const handoverHistory = yield* Effect.tryPromise({
      try: () => ports.getSessionHistoryQuery(),
      catch: (error) => error,
    });
    const noticeTurnId = formatAgentSwitchedTurnId(pendingHandover.triggerUserTurnId);
    const hasNoticeRow = handoverHistory.some((entry) => entry.id === noticeTurnId);
    const fullNoticeTurn = hasNoticeRow
      ? yield* Effect.tryPromise({
          try: () => ports.readTurn(noticeTurnId),
          catch: (error) => error,
        })
      : undefined;

    const classification = classifyPendingHandoverRecovery({
      pendingHandover,
      history: handoverHistory,
      fullNoticeTurn,
    });
    if (classification.status === 'consumed_or_unknown') {
      return {
        kind: 'none',
        clearStaleHandoverMarker: true,
      } satisfies TurnHandoverPlan;
    }

    const recoveryBoundaryTurnId = args.executionUserTurnId ?? pendingHandover.triggerUserTurnId;
    const recoveryPreBoundary = yield* Effect.tryPromise({
      try: () => ports.waitForReplayableHistory(recoveryBoundaryTurnId),
      catch: (error) => error,
    });
    const hasPriorHistory = hasPriorReplayableEntryBefore(
      recoveryPreBoundary,
      recoveryBoundaryTurnId,
      true
    );
    if (classification.expectedPriorHistory && !hasPriorHistory) {
      return yield* Effect.fail(
        new AgentSwitchHistorySyncError({
          sessionId: ports.sessionId,
          message: CONTEXT_FREE_RESTORE_MESSAGE,
        })
      );
    }

    const replay = hasPriorHistory
      ? yield* Effect.tryPromise({
          try: () => ports.buildAgentSwitchReplay(recoveryBoundaryTurnId),
          catch: (error) => error,
        })
      : null;
    const includedReplay = replay && replay.stats.messagesIncluded > 0 ? replay : null;

    return {
      kind: 'recover',
      triggerUserTurnId: pendingHandover.triggerUserTurnId,
      ...(meta?.agentConfigId ? { targetAgentConfigId: meta.agentConfigId } : {}),
      cliType: acpSessionConfig.cliType,
      agentType: acpSessionConfig.agentType,
      needsNotice: classification.needsNotice,
      replay: includedReplay,
      expectedPriorHistory: classification.expectedPriorHistory || includedReplay !== null,
    } satisfies TurnHandoverPlan;
  });

/**
 * Commit handover notice and target agent metadata with interruption-safe
 * compensation: any failure or fiber interruption before `commitSwitchedAgentMeta`
 * succeeds rolls back only a newly written notice within a bounded timeout.
 */
export const commitTurnHandover = (args: {
  plan: Extract<TurnHandoverPlan, { readonly kind: 'switch' | 'recover' }>;
  acpSessionId: ACPSessionId;
  ports: TurnHandoverCommitPorts;
}): Effect.Effect<SessionPendingAgentSwitchHandover, AgentSwitchCommitError> => {
  const { plan, acpSessionId, ports } = args;
  const shouldWriteNotice = plan.kind === 'switch' || plan.needsNotice;
  const noticeTurnId = formatAgentSwitchedTurnId(plan.triggerUserTurnId);
  const committedHandover: SessionPendingAgentSwitchHandover = {
    triggerUserTurnId: plan.triggerUserTurnId,
    acpSessionId,
    ...(plan.expectedPriorHistory ? { expectedPriorHistory: true } : {}),
    stage: 'committed',
  };

  return Effect.uninterruptibleMask((restore) => {
    let noticeWriteStarted = false;
    let metaCommitted = false;

    return Effect.gen(function* () {
      yield* restore(Effect.void);

      if (shouldWriteNotice) {
        const noticeMeta = buildAgentSwitchedNoticeMeta({
          fromMeta: plan.kind === 'switch' ? plan.fromMeta : undefined,
          fromAgentName: plan.kind === 'switch' ? plan.fromAgentName : undefined,
          toAgentConfigId: plan.targetAgentConfigId,
          toCliType: plan.cliType,
          toAgentType: plan.agentType,
          toAgentName: plan.kind === 'switch' ? plan.toAgentName : undefined,
          replay: plan.replay,
        });
        const entry = buildAgentSwitchedHistoryEntry(
          noticeMeta,
          ports.now(),
          plan.triggerUserTurnId
        );
        noticeWriteStarted = true;
        const wroteNotice = yield* restore(
          Effect.tryPromise({
            try: (signal) => ports.writeNotice(entry, plan.triggerUserTurnId, signal),
            catch: (cause) =>
              new AgentSwitchCommitError({
                sessionId: ports.sessionId,
                message: `Failed to write agent-switched notice: ${formatErrorMessage(cause)}`,
                cause,
              }),
          }).pipe(Effect.timeoutOption(HANDOVER_PERSIST_TIMEOUT))
        );
        if (Option.isNone(wroteNotice)) {
          return yield* Effect.fail(
            new AgentSwitchCommitError({
              sessionId: ports.sessionId,
              message: 'Timed out writing agent-switched notice',
            })
          );
        }
      }

      yield* restore(Effect.void);

      const committedMeta = yield* restore(
        Effect.tryPromise({
          try: (signal) =>
            ports.commitSwitchedAgentMeta(
              {
                ...(plan.targetAgentConfigId !== undefined
                  ? { agentConfigId: plan.targetAgentConfigId }
                  : {}),
                cliType: plan.cliType,
                agentType: plan.agentType,
                acpSessionId,
                pendingAgentSwitchHandover: committedHandover,
                onCommitted: () => {
                  metaCommitted = true;
                },
              },
              signal
            ),
          catch: (cause) =>
            new AgentSwitchCommitError({
              sessionId: ports.sessionId,
              message: `Failed to commit switched agent metadata: ${formatErrorMessage(cause)}`,
              cause,
            }),
        }).pipe(Effect.timeoutOption(HANDOVER_PERSIST_TIMEOUT))
      );
      if (Option.isNone(committedMeta)) {
        return yield* Effect.fail(
          new AgentSwitchCommitError({
            sessionId: ports.sessionId,
            message: 'Timed out committing switched agent metadata',
          })
        );
      }
      metaCommitted = true;

      if (ports.clearRuntimeConfig) {
        const clearRuntimeConfig = ports.clearRuntimeConfig;
        yield* restore(
          Effect.tryPromise({
            try: (signal) => clearRuntimeConfig(signal),
            catch: (error) => error,
          }).pipe(
            Effect.timeoutOption(HANDOVER_NOTICE_ROLLBACK_TIMEOUT),
            Effect.flatMap((result) =>
              Option.isNone(result)
                ? Effect.sync(() => {
                    ports.logWarn(
                      `[${ports.sessionId}] Timed out clearing runtime config during agent switch`
                    );
                  })
                : Effect.void
            ),
            Effect.catch((error) =>
              Effect.sync(() => {
                ports.logWarn(
                  `[${ports.sessionId}] Failed to clear runtime config during agent switch: ${formatErrorMessage(error)}`
                );
              })
            )
          )
        );
      }

      yield* restore(Effect.void);

      const persisted = yield* restore(
        Effect.tryPromise({
          try: (signal) => ports.persistPendingChanges(signal),
          catch: (cause) =>
            new AgentSwitchCommitError({
              sessionId: ports.sessionId,
              message: `Failed to persist pending agent switch changes: ${formatErrorMessage(cause)}`,
              cause,
            }),
        }).pipe(Effect.timeoutOption(HANDOVER_PERSIST_TIMEOUT))
      );
      if (Option.isNone(persisted)) {
        return yield* Effect.fail(
          new AgentSwitchCommitError({
            sessionId: ports.sessionId,
            message: 'Timed out persisting pending agent switch changes',
          })
        );
      }

      return committedHandover;
    }).pipe(
      Effect.onExit((exit) => {
        if (!Exit.isFailure(exit) || !noticeWriteStarted || metaCommitted) {
          return Effect.void;
        }
        return Effect.tryPromise({
          try: (signal) => ports.removeNotice(noticeTurnId, signal),
          catch: (error) => error,
        }).pipe(
          Effect.timeoutOption(HANDOVER_NOTICE_ROLLBACK_TIMEOUT),
          Effect.flatMap((result) =>
            Option.isNone(result)
              ? Effect.sync(() => {
                  ports.logWarn(
                    `[${ports.sessionId}] Timed out rolling back agent-switched notice ${noticeTurnId}`
                  );
                })
              : Effect.void
          ),
          Effect.catch((error) =>
            Effect.sync(() => {
              ports.logWarn(
                `[${ports.sessionId}] Failed to roll back agent-switched notice ${noticeTurnId}: ${formatErrorMessage(error)}`
              );
            })
          )
        );
      })
    );
  });
};

/**
 * Clear `pendingAgentSwitchHandover` once a turn finishes. Clearing failures and
 * timeouts are logged and swallowed so an already-completed turn still settles
 * normally while the surviving `prompt_submitted` fence prevents duplicate replay.
 */
export const completeTurnHandover = (args: {
  readonly sessionId: SessionId;
  readonly shouldClear: boolean;
  readonly clearPendingHandover: (signal?: AbortSignal) => Promise<void>;
  readonly logWarn: (message: string) => void;
}): Effect.Effect<void, never> => {
  if (!args.shouldClear) return Effect.void;
  return Effect.tryPromise({
    try: (signal) => args.clearPendingHandover(signal),
    catch: (error) => error,
  }).pipe(
    Effect.timeoutOption(HANDOVER_NOTICE_ROLLBACK_TIMEOUT),
    Effect.flatMap((result) =>
      Option.isNone(result)
        ? Effect.sync(() => {
            args.logWarn(
              `[${args.sessionId}] Timed out clearing pending agent switch handover after completed turn`
            );
          })
        : Effect.void
    ),
    Effect.catch((error) =>
      Effect.sync(() => {
        args.logWarn(
          `[${args.sessionId}] Failed to clear pending agent switch handover after completed turn: ${formatErrorMessage(error)}`
        );
      })
    )
  );
};

/**
 * Mark `pendingAgentSwitchHandover.stage = 'prompt_submitted'` right before a
 * switched prompt executes, reverting to `'committed'` only if the prompt fails
 * before starting or fails on its initial attempt with an authoritative
 * `rejected_before_insert` verdict.
 */
export const withPromptSubmittedHandoverFence = <A, E, R>(args: {
  readonly sessionId: SessionId;
  readonly handover: SessionPendingAgentSwitchHandover | null;
  readonly hasPromptStarted: () => boolean;
  readonly getSubmissionOutcome?: () => SubmissionOutcome | undefined;
  readonly hasPriorPromptAttempt?: () => boolean;
  readonly updatePendingHandover: (
    handover: SessionPendingAgentSwitchHandover,
    signal?: AbortSignal
  ) => Promise<void>;
  readonly recordNotSubmittedProof?: (
    handover: SessionPendingAgentSwitchHandover,
    signal?: AbortSignal
  ) => Promise<void>;
  readonly persistPendingChanges: (signal?: AbortSignal) => Promise<void>;
  readonly logWarn: (message: string) => void;
  readonly runPrompt: Effect.Effect<A, E, R>;
}): Effect.Effect<A, E | AgentSwitchCommitError, R> => {
  const { handover } = args;
  if (!handover) {
    return args.runPrompt;
  }
  const submittedHandover: SessionPendingAgentSwitchHandover = {
    ...handover,
    stage: 'prompt_submitted',
  };
  const committedHandover: SessionPendingAgentSwitchHandover = {
    ...handover,
    stage: 'committed',
  };

  return Effect.uninterruptibleMask((restore) => {
    let markAttempted = false;
    let markedSubmitted = false;
    let persistPending = false;

    return Effect.gen(function* () {
      yield* restore(Effect.void);

      markAttempted = true;
      const marked = yield* restore(
        Effect.tryPromise({
          try: (signal) => args.updatePendingHandover(submittedHandover, signal),
          catch: (cause) =>
            new AgentSwitchCommitError({
              sessionId: args.sessionId,
              message: `Failed to mark prompt_submitted handover stage: ${formatErrorMessage(cause)}`,
              cause,
            }),
        }).pipe(Effect.timeoutOption(HANDOVER_PERSIST_TIMEOUT))
      );
      if (Option.isNone(marked)) {
        return yield* Effect.fail(
          new AgentSwitchCommitError({
            sessionId: args.sessionId,
            message: 'Timed out marking prompt_submitted handover stage',
          })
        );
      }
      markedSubmitted = true;

      persistPending = true;
      const persisted = yield* restore(
        Effect.tryPromise({
          try: (signal) => args.persistPendingChanges(signal),
          catch: (cause) =>
            new AgentSwitchCommitError({
              sessionId: args.sessionId,
              message: `Failed to persist prompt_submitted handover stage: ${formatErrorMessage(cause)}`,
              cause,
            }),
        }).pipe(Effect.timeoutOption(HANDOVER_PERSIST_TIMEOUT))
      );
      if (Option.isNone(persisted)) {
        return yield* Effect.fail(
          new AgentSwitchCommitError({
            sessionId: args.sessionId,
            message: 'Timed out persisting prompt_submitted handover stage',
          })
        );
      }
      persistPending = false;

      return yield* restore(args.runPrompt);
    }).pipe(
      Effect.onExit((exit) => {
        if (!Exit.isFailure(exit) || !markAttempted) {
          return Effect.void;
        }
        const provablyNotSubmitted =
          !args.hasPromptStarted() ||
          (!(args.hasPriorPromptAttempt?.() === true) &&
            classifyTurnSubmissionFailure(Cause.squash(exit.cause), args.getSubmissionOutcome?.())
              .provablyNotInserted);
        if (!provablyNotSubmitted) {
          return Effect.void;
        }
        const shouldPersistRevert = markedSubmitted && !persistPending;
        return Effect.tryPromise({
          try: async (signal) => {
            try {
              await args.updatePendingHandover(committedHandover, signal);
            } catch (error) {
              args.logWarn(
                `[${args.sessionId}] Failed to revert prompt_submitted handover stage: ${formatErrorMessage(error)}`
              );
            }
            if (args.recordNotSubmittedProof && !signal.aborted) {
              try {
                await args.recordNotSubmittedProof(committedHandover, signal);
              } catch (error) {
                args.logWarn(
                  `[${args.sessionId}] Failed to record durable non-submission proof: ${formatErrorMessage(error)}`
                );
              }
            }
            if (shouldPersistRevert && !signal.aborted) {
              await args.persistPendingChanges(signal);
            }
          },
          catch: (error) => error,
        }).pipe(
          Effect.timeoutOption(HANDOVER_NOTICE_ROLLBACK_TIMEOUT),
          Effect.flatMap((result) =>
            Option.isNone(result)
              ? Effect.sync(() => {
                  args.logWarn(
                    `[${args.sessionId}] Timed out reverting prompt_submitted handover stage`
                  );
                })
              : Effect.void
          ),
          Effect.catch((error) =>
            Effect.sync(() => {
              args.logWarn(
                `[${args.sessionId}] Failed to revert prompt_submitted handover stage: ${formatErrorMessage(error)}`
              );
            })
          )
        );
      })
    );
  });
};
