import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  isAgentIdentityDifferent,
  isAgentSwitchedEntry,
  normalizeSessionTurnInputConfig,
  resolveSessionConversationConfig,
  type AcpConfigOptionValue,
  type McpServerId,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import type { SessionTurnAgentRoleSelection } from '@/lib/composer-agent-roles';
import type { SessionTurnAgentOverride } from '@/lib/session-agent-switch';

export const CAPACITY_RETRY_CONTINUATION_PROMPT =
  'Continue working from where you left off. The previous turn stopped because the selected model was at capacity.';

const FIRST_RETRY_DELAY_MS = 5_000;
const MAX_AUTOMATIC_RETRIES = 3;
/** Margin after the quota reset so the provider's window has actually rolled over. */
const RESET_RETRY_MARGIN_MS = 30_000;
/** Past this horizon a scheduled retry outlives any reasonable UI session; the user retries manually. */
const MAX_AUTO_RETRY_HORIZON_MS = 24 * 60 * 60 * 1000;

export type CapacityRetryControl = {
  noticeId: string;
  /** Which capacity failure drives this control: overload retries briskly, quota waits for its window. */
  failureKind: 'provider_overloaded' | 'quota_exhausted';
  /** Quota reset instant carried by the notice, when the provider named one. */
  resetAtMs: number | null;
  /** The quota window expires too far out for a UI-scheduled retry. */
  autoRetryDeferred: boolean;
  retryInSeconds: number | null;
  retryRemainingRatio: number | null;
  pending: boolean;
  canRetry: boolean;
  autoRetryEnabled: boolean;
  autoRetryExhausted: boolean;
  retry: () => void;
  stopAutoRetry: () => void;
};

type CapacityRetryHistoryEntry = {
  id: string;
  role: string;
  inputConfig?: unknown;
  items?: readonly ({ type: string; name?: unknown; meta?: unknown } | null | undefined)[];
};

const readCapacityFailureResetAtMs = (meta: unknown): number | null => {
  if (!meta || typeof meta !== 'object') return null;
  const record = meta as { resetAt?: unknown; resetAtEpochSeconds?: unknown };
  if (typeof record.resetAt === 'string') {
    const parsed = Date.parse(record.resetAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (
    typeof record.resetAtEpochSeconds === 'number' &&
    Number.isFinite(record.resetAtEpochSeconds) &&
    record.resetAtEpochSeconds > 0
  ) {
    return record.resetAtEpochSeconds * 1000;
  }
  return null;
};

type CapacityFailureNotice = {
  readonly id: string;
  readonly index: number;
  readonly failureKind: 'provider_overloaded' | 'quota_exhausted';
  readonly resetAtMs: number | null;
};

function findLatestCapacityFailureNotice(
  history: readonly (CapacityRetryHistoryEntry | null | undefined)[] | null | undefined
): CapacityFailureNotice | null {
  if (!history) return null;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const entry = history[index];
    if (!entry) continue;
    // Any newer user input supersedes an older failure. Retrying after it would
    // inject an out-of-order continuation into a different round.
    if (entry.role === 'user') return null;
    for (const item of entry.items ?? []) {
      if (item?.type !== 'system_notice' || item.name !== 'chat_failed') continue;
      const meta = item.meta as { reason?: unknown } | undefined;
      if (meta?.reason === 'acp_provider_overloaded') {
        return { id: entry.id, index, failureKind: 'provider_overloaded', resetAtMs: null };
      }
      if (meta?.reason === 'acp_quota_exhausted') {
        return {
          id: entry.id,
          index,
          failureKind: 'quota_exhausted',
          resetAtMs: readCapacityFailureResetAtMs(meta),
        };
      }
      return null;
    }
  }
  return null;
}

export function findLatestCapacityFailureNoticeId(
  history: readonly CapacityRetryHistoryEntry[] | null | undefined
): string | null {
  return findLatestCapacityFailureNotice(history)?.id ?? null;
}

/**
 * Freeze committed-agent execution and run config for capacity auto-retry directly from
 * the triggering failed turn lineage before `agent_switched`, ignoring paused queue rows
 * and staged composer switches.
 */
export function resolveCapacityRetryRunConfig(args: {
  session: Pick<SessionMeta, 'agentConfigId' | 'cliType' | 'agentType' | 'acpSessionId'>;
  history: readonly (CapacityRetryHistoryEntry | null | undefined)[] | null | undefined;
}): {
  agentConfigOverride: SessionTurnAgentOverride;
  modeIdOverride: string | null;
  modelIdOverride: string | null;
  configOptionValuesOverride: Record<string, AcpConfigOptionValue>;
  agentRole: SessionTurnAgentRoleSelection;
  mcpServerIds: readonly McpServerId[];
} {
  const { session, history } = args;
  const noticeIndex = findLatestCapacityFailureNotice(history)?.index ?? -1;
  const matchingReversed: { id: string; role: string; inputConfig?: unknown }[] = [];
  if (noticeIndex > 0 && history) {
    for (let index = noticeIndex - 1; index >= 0; index -= 1) {
      const entry = history[index];
      if (!entry) continue;
      if (isAgentSwitchedEntry(entry)) break;
      if (entry.role !== 'user') continue;
      const candidate = normalizeSessionTurnInputConfig(entry.inputConfig);
      if (isAgentIdentityDifferent({ base: session, candidate: candidate ?? {} })) continue;
      matchingReversed.push(entry);
    }
  }
  const matchingTurns = matchingReversed.reverse();
  const frozen =
    matchingTurns.length > 0 ? resolveSessionConversationConfig(matchingTurns, []) : {};
  const agentRole: SessionTurnAgentRoleSelection =
    frozen.agentRoleId && typeof frozen.agentRoleRevision === 'number'
      ? {
          agentRoleId: frozen.agentRoleId,
          agentRoleRevision: frozen.agentRoleRevision,
          ...(frozen.memory !== undefined ? { memory: frozen.memory } : {}),
          ...(frozen.agentRoleSnapshot !== undefined
            ? { agentRoleSnapshot: frozen.agentRoleSnapshot }
            : {}),
        }
      : null;

  return {
    agentConfigOverride: {
      agentConfigId: session.agentConfigId,
      cliType: session.cliType,
      agentType: session.agentType,
      resume: session.acpSessionId ?? undefined,
    },
    modeIdOverride: frozen.modeId ?? null,
    modelIdOverride: frozen.modelId ?? null,
    configOptionValuesOverride: frozen.configOptionValues ? { ...frozen.configOptionValues } : {},
    agentRole,
    mcpServerIds: frozen.mcpServerIds !== undefined ? [...frozen.mcpServerIds] : [],
  };
}

export function useCapacityAutoRetry(options: {
  sessionId: SessionId;
  history: readonly CapacityRetryHistoryEntry[] | null | undefined;
  canRetry: boolean;
  /** The Host owns automatic recovery when the Session tweak is enabled. */
  hostRecoveryEnabled?: boolean;
  onRetry: () => Promise<boolean>;
  /** Analytics hook: fires once per retry dispatch the user or countdown starts. */
  onRetryAttempt?: (event: { trigger: 'manual' | 'auto'; attempt: number }) => void;
  /** Analytics hook: fires when the user cancels a running auto-retry countdown. */
  onAutoRetryCancelled?: (event: { pendingAttempt: number }) => void;
}): CapacityRetryControl | null {
  const { sessionId, history, canRetry, onRetry, hostRecoveryEnabled = false } = options;
  const onRetryAttemptRef = useRef(options.onRetryAttempt);
  const onAutoRetryCancelledRef = useRef(options.onAutoRetryCancelled);
  const capacityNotice = useMemo(() => findLatestCapacityFailureNotice(history), [history]);
  const noticeId = capacityNotice?.id ?? null;
  const failureKind = capacityNotice?.failureKind ?? 'provider_overloaded';
  const resetAtMs = capacityNotice?.resetAtMs ?? null;
  const handledNoticeIdsRef = useRef(new Set<string>());
  const automaticAttemptsRef = useRef(0);
  const retryInFlightRef = useRef(false);
  const onRetryRef = useRef(onRetry);
  const [autoRetryEnabled, setAutoRetryEnabled] = useState(false);
  const [pending, setPending] = useState(false);
  const [retryInSeconds, setRetryInSeconds] = useState<number | null>(null);
  const [retryRemainingRatio, setRetryRemainingRatio] = useState<number | null>(null);

  useEffect(() => {
    onRetryRef.current = onRetry;
    onRetryAttemptRef.current = options.onRetryAttempt;
    onAutoRetryCancelledRef.current = options.onAutoRetryCancelled;
  }, [onRetry, options.onRetryAttempt, options.onAutoRetryCancelled]);

  useEffect(() => {
    handledNoticeIdsRef.current.clear();
    automaticAttemptsRef.current = 0;
    retryInFlightRef.current = false;
    setAutoRetryEnabled(false);
    setPending(false);
    setRetryInSeconds(null);
    setRetryRemainingRatio(null);
  }, [sessionId]);

  useEffect(() => {
    if (hostRecoveryEnabled) setAutoRetryEnabled(false);
  }, [hostRecoveryEnabled]);

  const performRetry = useCallback(async (targetNoticeId: string, automatic: boolean) => {
    if (retryInFlightRef.current || handledNoticeIdsRef.current.has(targetNoticeId)) {
      return;
    }
    retryInFlightRef.current = true;
    onRetryAttemptRef.current?.({
      trigger: automatic ? 'auto' : 'manual',
      // Auto: 1-based index within the bounded budget. Manual: always 1 because
      // a manual click renews the automatic budget.
      attempt: automatic ? automaticAttemptsRef.current + 1 : 1,
    });
    setPending(true);
    setRetryInSeconds(null);
    setRetryRemainingRatio(null);
    try {
      const accepted = await onRetryRef.current();
      if (accepted) {
        handledNoticeIdsRef.current.add(targetNoticeId);
        if (automatic) automaticAttemptsRef.current += 1;
      } else {
        // A transport or lifecycle race did not accept the continuation. Do not
        // loop on the UI failure; return control to the user.
        setAutoRetryEnabled(false);
      }
    } catch {
      // Dispatch already owns user-visible transport diagnostics. The retry
      // control only needs to stop automatic attempts and become clickable.
      setAutoRetryEnabled(false);
    } finally {
      retryInFlightRef.current = false;
      setPending(false);
    }
  }, []);

  const retry = useCallback(() => {
    if (!noticeId || !canRetry) return;
    // The first click is explicit consent for bounded automatic retries in this
    // mounted Session. A later manual click also renews an exhausted budget.
    automaticAttemptsRef.current = 0;
    setAutoRetryEnabled(!hostRecoveryEnabled);
    void performRetry(noticeId, false);
  }, [canRetry, hostRecoveryEnabled, noticeId, performRetry]);

  const stopAutoRetry = useCallback(() => {
    if (retryInSeconds !== null) {
      onAutoRetryCancelledRef.current?.({ pendingAttempt: automaticAttemptsRef.current + 1 });
    }
    setAutoRetryEnabled(false);
    setRetryInSeconds(null);
    setRetryRemainingRatio(null);
  }, [retryInSeconds]);

  const autoRetryExhausted = automaticAttemptsRef.current >= MAX_AUTOMATIC_RETRIES;

  useEffect(() => {
    if (
      !noticeId ||
      !canRetry ||
      hostRecoveryEnabled ||
      !autoRetryEnabled ||
      autoRetryExhausted ||
      pending ||
      retryInFlightRef.current ||
      handledNoticeIdsRef.current.has(noticeId)
    ) {
      setRetryInSeconds(null);
      setRetryRemainingRatio(null);
      return undefined;
    }

    // A quota failure with a named reset aligns its first automatic attempt
    // with the window rollover instead of the overloaded-model backoff, which
    // is meaningless against an hours-long quota window. Once that first
    // aligned attempt still fails, later attempts fall back to the ordinary
    // backoff — the reset copy may have been stale.
    const quotaAlignedDelayMs =
      failureKind === 'quota_exhausted' && resetAtMs !== null && automaticAttemptsRef.current === 0
        ? Math.max(RESET_RETRY_MARGIN_MS, resetAtMs + RESET_RETRY_MARGIN_MS - Date.now())
        : null;
    const delayMs = quotaAlignedDelayMs ?? FIRST_RETRY_DELAY_MS * 2 ** automaticAttemptsRef.current;
    const retryAt = Date.now() + delayMs;
    const updateCountdown = () => {
      const remainingMs = Math.max(0, retryAt - Date.now());
      setRetryInSeconds(Math.ceil(remainingMs / 1_000));
      setRetryRemainingRatio(remainingMs / delayMs);
    };
    updateCountdown();
    const interval = window.setInterval(updateCountdown, 250);
    const timeout = window.setTimeout(() => {
      window.clearInterval(interval);
      setRetryInSeconds(null);
      setRetryRemainingRatio(null);
      void performRetry(noticeId, true);
    }, delayMs);
    return () => {
      window.clearInterval(interval);
      window.clearTimeout(timeout);
    };
  }, [
    autoRetryEnabled,
    autoRetryExhausted,
    canRetry,
    failureKind,
    hostRecoveryEnabled,
    noticeId,
    pending,
    performRetry,
    resetAtMs,
  ]);

  if (!noticeId) return null;
  // A quota reset beyond a day outlives any UI session that could usefully
  // host the timer; the banner still offers the manual retry. A quota failure
  // without a reset never starts the blind 5/10/20s cadence on its own — it
  // only retries once the user explicitly asks, which is what the autoRetry
  // gate already encodes (autoRetryEnabled stays false until the first click).
  const autoRetryDeferred =
    failureKind === 'quota_exhausted' &&
    resetAtMs !== null &&
    resetAtMs - Date.now() > MAX_AUTO_RETRY_HORIZON_MS;
  return {
    noticeId,
    failureKind,
    resetAtMs,
    autoRetryDeferred,
    retryInSeconds,
    retryRemainingRatio,
    pending,
    canRetry,
    autoRetryEnabled,
    autoRetryExhausted,
    retry,
    stopAutoRetry,
  };
}
