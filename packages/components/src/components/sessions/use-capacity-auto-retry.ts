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

export type CapacityRetryControl = {
  noticeId: string;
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

function findLatestCapacityFailureNotice(
  history: readonly (CapacityRetryHistoryEntry | null | undefined)[] | null | undefined
): { readonly id: string; readonly index: number } | null {
  if (!history) return null;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const entry = history[index];
    if (!entry) continue;
    // Any newer user input supersedes an older failure. Retrying after it would
    // inject an out-of-order continuation into a different round.
    if (entry.role === 'user') return null;
    for (const item of entry.items ?? []) {
      if (item?.type !== 'system_notice' || item.name !== 'chat_failed') continue;
      const reason = (item.meta as { reason?: unknown } | undefined)?.reason;
      return reason === 'acp_provider_overloaded' ? { id: entry.id, index } : null;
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
  const frozen = matchingTurns.length > 0 ? resolveSessionConversationConfig(matchingTurns, []) : {};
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
  const noticeId = useMemo(() => findLatestCapacityFailureNoticeId(history), [history]);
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

    const delayMs = FIRST_RETRY_DELAY_MS * 2 ** automaticAttemptsRef.current;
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
    hostRecoveryEnabled,
    noticeId,
    pending,
    performRetry,
  ]);

  if (!noticeId) return null;
  return {
    noticeId,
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
