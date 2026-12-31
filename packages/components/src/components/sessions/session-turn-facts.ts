import { useEffect, useMemo, useRef, useState } from 'react';
import {
  isAskUserQuestionPermissionMeta,
  resolveLatestSessionGoalFromHistory,
  type MessageContent,
  type SessionGoalMessage,
  type SessionHistory,
  type ToolKind,
} from '@lody/shared';
import type { SessionTurnFactsSnapshot } from '@lody/shared/session-data';
import {
  useConversationDerivation,
  useConversationIndexRows,
  useConversationVersion,
} from '@/hooks/use-conversation-view';
import {
  findLatestCompletedCodexProposedPlan,
  type CompletedCodexProposedPlan,
} from '@/lib/codex-plan-decision';
import type { ConversationView, DeriveTurnFact, TurnIndexRow } from '@/lib/conversation-view';
import { jsonValueEqual } from '@/lib/json-value-equal';
import { useDocumentVisible } from '@/hooks/use-document-visible';

type ToolCallMessage = Extract<MessageContent, { type: 'tool_call' }>;

export type PermissionScanEntry = {
  requestId: string;
  requestKind: 'ask_user_question' | 'tool_permission';
  toolKind: ToolKind | null;
  hasOutcome: boolean;
  decision: 'allow' | 'deny' | 'cancelled' | 'other';
};

/**
 * Flatten every tool-call permission request in these turns so the permission
 * funnel (shown → responded) can be derived from CRDT state by diffing
 * snapshots rather than instrumenting the response handler.
 */
export const scanPermissionRequests = (
  history: readonly SessionHistory[] | undefined
): PermissionScanEntry[] => {
  if (!history?.length) return [];
  const entries: PermissionScanEntry[] = [];
  for (const historyEntry of history) {
    if (historyEntry.role !== 'assistant') continue;
    const rawItems: unknown = historyEntry.items;
    if (!Array.isArray(rawItems)) continue;
    for (const rawItem of rawItems) {
      const item = rawItem as MessageContent;
      if (!item || item.type !== 'tool_call') continue;
      const permission = (item as ToolCallMessage).permissionRequest;
      if (!permission?.requestId) continue;
      const outcome = permission.outcome;
      let decision: PermissionScanEntry['decision'] = 'other';
      if (outcome) {
        if (outcome.outcome === 'cancelled') {
          decision = 'cancelled';
        } else if (outcome.outcome === 'selected') {
          const selected = permission.options.find((opt) => opt.optionId === outcome.optionId);
          const kind = selected?.kind ?? '';
          decision = kind.startsWith('allow')
            ? 'allow'
            : kind.startsWith('deny') || kind.startsWith('reject')
              ? 'deny'
              : 'other';
        }
      }
      entries.push({
        requestId: permission.requestId,
        requestKind: isAskUserQuestionPermissionMeta(permission._meta)
          ? 'ask_user_question'
          : 'tool_permission',
        toolKind: (item as ToolCallMessage).kind ?? null,
        hasOutcome: Boolean(outcome),
        decision,
      });
    }
  }
  return entries;
};

/** Completed scheduling tool calls, kept with the timestamps the collector anchors on. */
export type ScheduledTaskTurnEntry = {
  timestamp?: string;
  startedAt?: number;
  endedAt?: number;
  items: MessageContent[];
};

const isSchedulingToolCall = (item: MessageContent): boolean => {
  if (item.type !== 'tool_call' || item.status !== 'completed') return false;
  const call = item as ToolCallMessage & { toolName?: unknown };
  const name = typeof call.toolName === 'string' ? call.toolName : (call.title ?? '');
  return name === 'ScheduleWakeup' || name.startsWith('Cron');
};

/**
 * Everything the session surfaces need from turns outside the hydrated tail.
 * Derived once per turn object by `useSessionTurnFacts`.
 */
export type SessionTurnFacts = {
  id: string;
  role: SessionHistory['role'];
  /** The turn's last goal item, for the goal banner. */
  goal: SessionGoalMessage | null;
  /** Scheduling tool calls with their anchor timestamps; null when none. */
  scheduling: ScheduledTaskTurnEntry | null;
  /** The turn's latest completed Codex proposed plan. */
  proposedPlan: CompletedCodexProposedPlan | null;
  permissionRequests: PermissionScanEntry[];
  fileDiff?: SessionHistory['fileDiff'];
};

export const deriveSessionTurnFacts: DeriveTurnFact<SessionTurnFacts> = Object.assign(
  (turn: SessionHistory, _row: TurnIndexRow, _index: number, previous?: SessionTurnFacts) => {
    const items = Array.isArray(turn.items) ? (turn.items as unknown as MessageContent[]) : [];
    const scheduling = items.filter(isSchedulingToolCall);
    const next: SessionTurnFacts = {
      id: turn.id,
      role: turn.role,
      goal: resolveLatestSessionGoalFromHistory([turn]),
      scheduling:
        scheduling.length > 0
          ? {
              timestamp: turn.timestamp,
              startedAt: turn.startedAt,
              endedAt: turn.endedAt,
              items: scheduling,
            }
          : null,
      proposedPlan: findLatestCompletedCodexProposedPlan([turn] as never),
      permissionRequests: scanPermissionRequests([turn]),
      fileDiff: turn.fileDiff,
    };
    return previous && jsonValueEqual(previous, next) ? previous : next;
  },
  { itemTypes: ['goal', 'tool_call', 'proposed_plan'] as const }
);

export type SessionTurnFactsResult = {
  /** Facts in conversation order; turns not yet derived are absent. */
  ordered: readonly SessionTurnFacts[];
  /** Whether the background pass has covered the whole conversation. */
  complete: boolean;
};

const EMPTY_ORDERED: readonly SessionTurnFacts[] = [];

const factsFromSnapshot = (
  snapshot: SessionTurnFactsSnapshot | null
): readonly SessionTurnFacts[] => {
  if (!snapshot) return EMPTY_ORDERED;
  const list: SessionTurnFacts[] = [];
  if (snapshot.scheduledTaskRefs?.length) {
    for (let i = 0; i < snapshot.scheduledTaskRefs.length; i += 1) {
      const ref = snapshot.scheduledTaskRefs[i]!;
      list.push({
        id: ref.turnId ?? `__facts_scheduled__:${i}`,
        role: 'assistant',
        goal: null,
        scheduling: {
          timestamp: ref.timestamp,
          startedAt: ref.startedAt,
          endedAt: ref.endedAt,
          items: [...ref.items],
        },
        proposedPlan: null,
        permissionRequests: [],
      });
    }
  }
  const pendingPermissions: PermissionScanEntry[] = (snapshot.pendingPermissionIds ?? []).map(
    (requestId) => ({
      requestId,
      requestKind: 'tool_permission',
      toolKind: null,
      hasOutcome: false,
      decision: 'other',
    })
  );
  if (snapshot.latestGoal || snapshot.latestProposedPlan || pendingPermissions.length > 0) {
    list.push({
      id: snapshot.latestProposedPlan?.entryId ?? '__facts_latest__',
      role: 'assistant',
      goal: snapshot.latestGoal ?? null,
      scheduling: null,
      proposedPlan: snapshot.latestProposedPlan ? { ...snapshot.latestProposedPlan } : null,
      permissionRequests: pendingPermissions,
    });
  }
  return list.length > 0 ? list : EMPTY_ORDERED;
};

/**
 * One fact table per session, shared by every "latest X anywhere in history"
 * reader. When the view supports `readSessionFacts()`, reads bounded
 * server-indexed facts directly (coalesced on view version changes) without
 * calling `acquireDirectory()` or walking history. Otherwise falls back to the
 * legacy directory + derivation pass from the tail outward.
 */
export function useSessionTurnFacts(
  view: ConversationView | null | undefined,
  enabled = true
): SessionTurnFactsResult {
  const documentVisible = useDocumentVisible();
  const active = enabled && documentVisible;
  const hasServerFacts = typeof view?.readSessionFacts === 'function';
  const serverFactsVersion = useConversationVersion(hasServerFacts && active ? view : null);
  const [serverState, setServerState] = useState<{
    view: ConversationView | null;
    ordered: readonly SessionTurnFacts[];
    complete: boolean;
  }>({ view: null, ordered: EMPTY_ORDERED, complete: false });
  const triggerServerFetchRef = useRef<(() => void) | null>(null);
  const serverFactsVersionRef = useRef(serverFactsVersion);
  serverFactsVersionRef.current = serverFactsVersion;
  const lastFetchedVersionRef = useRef<number | null>(null);

  useEffect(() => {
    if (!hasServerFacts || !view || !active) {
      triggerServerFetchRef.current = null;
      lastFetchedVersionRef.current = null;
      return undefined;
    }
    let cancelled = false;
    let inFlight = false;
    let rerunPending = false;
    const runFetch = () => {
      if (cancelled) return;
      if (inFlight) {
        rerunPending = true;
        return;
      }
      inFlight = true;
      rerunPending = false;
      void Promise.resolve(view.readSessionFacts!())
        .then(
          (snapshot) => {
            if (cancelled) return;
            const nextOrdered = factsFromSnapshot(snapshot);
            setServerState((previous) => {
              if (
                previous.view === view &&
                previous.complete &&
                jsonValueEqual(previous.ordered, nextOrdered)
              ) {
                return previous;
              }
              return { view, ordered: nextOrdered, complete: true };
            });
          },
          () => {
            if (cancelled) return;
            setServerState((previous) =>
              previous.view === view
                ? previous.complete
                  ? { ...previous, complete: false }
                  : previous
                : { view, ordered: EMPTY_ORDERED, complete: false }
            );
          }
        )
        .finally(() => {
          inFlight = false;
          if (!cancelled && rerunPending) {
            rerunPending = false;
            runFetch();
          }
        });
    };
    triggerServerFetchRef.current = runFetch;
    lastFetchedVersionRef.current = serverFactsVersionRef.current;
    runFetch();
    return () => {
      cancelled = true;
      rerunPending = false;
      if (triggerServerFetchRef.current === runFetch) {
        triggerServerFetchRef.current = null;
      }
    };
  }, [view, hasServerFacts, active]);

  useEffect(() => {
    if (!hasServerFacts || !active) return;
    if (lastFetchedVersionRef.current === serverFactsVersion) return;
    lastFetchedVersionRef.current = serverFactsVersion;
    triggerServerFetchRef.current?.();
  }, [hasServerFacts, active, serverFactsVersion]);

  const rows = useConversationIndexRows(view, {
    includeSummary: false,
    enabled: active && !hasServerFacts,
  });
  const { facts, complete, version } = useConversationDerivation(
    view,
    deriveSessionTurnFacts,
    active && !hasServerFacts
  );
  const previousOrderedRef = useRef<readonly SessionTurnFacts[]>(EMPTY_ORDERED);
  const ordered = useMemo(() => {
    if (hasServerFacts) return EMPTY_ORDERED;
    if (facts.size === 0) {
      previousOrderedRef.current = EMPTY_ORDERED;
      return EMPTY_ORDERED;
    }
    const list: SessionTurnFacts[] = [];
    for (const row of rows as readonly TurnIndexRow[]) {
      const fact = facts.get(row.id);
      if (fact) list.push(fact);
    }
    // A fact is replaced only when its turn changed, so a table version that
    // moved for an unrelated reason — a chunk of the background pass landing,
    // a turn re-derived to the same value — must not hand every reader below
    // a new array to scan.
    const previous = previousOrderedRef.current;
    const reusable =
      previous.length === list.length && previous.every((fact, index) => fact === list[index]);
    const result = reusable ? previous : list;
    previousOrderedRef.current = result;
    return result;
    // `version` is the change signal for the fact table.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasServerFacts, facts, rows, version]);
  const serverOrdered = view && serverState.view === view ? serverState.ordered : EMPTY_ORDERED;
  const serverComplete = view && serverState.view === view ? serverState.complete : false;
  return useMemo(
    () =>
      hasServerFacts ? { ordered: serverOrdered, complete: serverComplete } : { ordered, complete },
    [hasServerFacts, serverOrdered, serverComplete, ordered, complete]
  );
}

/** The newest goal item anywhere in the conversation. */
export const latestGoalFromFacts = (
  ordered: readonly SessionTurnFacts[]
): SessionGoalMessage | null => {
  for (let i = ordered.length - 1; i >= 0; i -= 1) {
    const goal = ordered[i]?.goal;
    if (goal) return goal;
  }
  return null;
};

/** The newest completed proposed plan anywhere in the conversation. */
export const latestProposedPlanFromFacts = (
  ordered: readonly SessionTurnFacts[]
): CompletedCodexProposedPlan | null => {
  for (let i = ordered.length - 1; i >= 0; i -= 1) {
    const plan = ordered[i]?.proposedPlan;
    if (plan) return plan;
  }
  return null;
};

export const schedulingEntriesFromFacts = (
  ordered: readonly SessionTurnFacts[]
): ScheduledTaskTurnEntry[] => {
  const entries: ScheduledTaskTurnEntry[] = [];
  for (const fact of ordered) if (fact.scheduling) entries.push(fact.scheduling);
  return entries;
};

export const permissionRequestsFromFacts = (
  ordered: readonly SessionTurnFacts[]
): PermissionScanEntry[] => {
  const entries: PermissionScanEntry[] = [];
  for (const fact of ordered) for (const entry of fact.permissionRequests) entries.push(entry);
  return entries;
};
