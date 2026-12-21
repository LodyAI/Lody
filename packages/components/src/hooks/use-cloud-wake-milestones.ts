import { useEffect } from 'react';
import { useStore } from 'jotai';
import { isFreshLodyPresenceState, type MachineId, type SessionHistory } from '@lody/shared';
import type { CloudWakeMilestoneInput } from '@lody/cloud-api';
import { userAtom } from '@/atoms';
import { lodyPresenceNowMsAtom, lodyPresenceStatesAtom } from '@/atoms/presence';
import { currentWorkspaceIdAtom } from '@/atoms/workspace-context';

export type CloudWakeTurn = Readonly<{ sessionId: string; userTurnId: string }>;
type Store = ReturnType<typeof useStore>;
type Milestone = CloudWakeMilestoneInput['milestone'];
type Report = (args: CloudWakeMilestoneInput) => Promise<unknown>;
type Trace = {
  turn?: CloudWakeTurn;
  note: (milestone: Milestone) => void;
  stop: () => void;
};

const REPORT_WINDOW_MS = 5 * 60_000;
const wakeHosts = new WeakMap<Store, { report: Report; traces: Set<Trace>; dispose: () => void }>();

export function registerCloudWakeReporter(store: Store, report: Report) {
  wakeHosts.get(store)?.dispose();
  const traces = new Set<Trace>();
  const host = {
    report,
    traces,
    dispose: () => {
      if (wakeHosts.get(store) !== host) return;
      wakeHosts.delete(store);
      for (const trace of traces) trace.stop();
    },
  };
  wakeHosts.set(store, host);
  return host.dispose;
}

export function observeCloudWake(args: {
  store: Store;
  workspaceId: string;
  machineId: MachineId;
  turn?: CloudWakeTurn;
}) {
  const { store, workspaceId, machineId, turn } = args;
  const userId = store.get(userAtom)?.id;
  const host = wakeHosts.get(store);
  if (!userId || !host || host.traces.size >= 32) return;

  const startedAt = performance.now();
  const seenAtStart = new Map(
    Object.entries(store.get(lodyPresenceStatesAtom)).flatMap<[string, number]>(([key, state]) =>
      state.kind === 'machine' && state.machineId === machineId ? [[key, state.updatedAt]] : []
    )
  );
  const observed = new Map<Milestone, number>();
  const unsubscribers: Array<() => void> = [];
  let receipt: string | undefined;
  let stopped = false;

  const agreesWithScope = () =>
    store.get(currentWorkspaceIdAtom) === workspaceId && store.get(userAtom)?.id === userId;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timeout);
    for (const unsubscribe of unsubscribers) unsubscribe();
    host.traces.delete(trace);
  };
  const emit = (milestone: Milestone, elapsedMs: number) => {
    const token = receipt;
    if (!token) return;
    // Never include the receipt or any transcript in client logs.
    void Promise.resolve()
      .then(
        () =>
          agreesWithScope() &&
          wakeHosts.get(store) === host &&
          host.report({ receipt: token, milestone, elapsedMs })
      )
      .catch(() => {});
  };
  const finishIfComplete = () => {
    if (
      receipt &&
      observed.has('daemon_online') &&
      (!turn || (observed.has('turn_processing') && observed.has('first_assistant_content')))
    )
      stop();
  };
  const note = (milestone: Milestone) => {
    if (stopped || observed.has(milestone)) return;
    const elapsedMs = Math.round(performance.now() - startedAt);
    if (!agreesWithScope() || elapsedMs >= REPORT_WINDOW_MS) return stop();
    observed.set(milestone, elapsedMs);
    emit(milestone, elapsedMs);
    finishIfComplete();
  };

  const trace: Trace = { turn, note, stop };
  const timeout = setTimeout(stop, REPORT_WINDOW_MS);
  host.traces.add(trace);
  const observeScope = () => {
    if (!agreesWithScope()) stop();
  };
  const presence = () => {
    const now = store.get(lodyPresenceNowMsAtom);
    for (const [key, state] of Object.entries(store.get(lodyPresenceStatesAtom))) {
      if (
        state.kind === 'machine' &&
        state.machineId === machineId &&
        state.updatedAt > (seenAtStart.get(key) ?? -Infinity) &&
        isFreshLodyPresenceState(state, now)
      ) {
        note('daemon_online');
        break;
      }
    }
  };
  unsubscribers.push(
    store.sub(lodyPresenceStatesAtom, presence),
    store.sub(currentWorkspaceIdAtom, observeScope),
    store.sub(userAtom, observeScope)
  );

  return {
    stop,
    received(ticket: string | undefined) {
      if (stopped) return;
      if (!ticket || !agreesWithScope()) return stop();
      // Online or history may have arrived while ensureAwake was still pending.
      receipt = ticket;
      for (const [milestone, elapsedMs] of observed) emit(milestone, elapsedMs);
      note('ensure_awake_returned');
    },
  };
}

export function observeWakeTurn(
  store: Store,
  sessionId: string,
  history: readonly SessionHistory[]
) {
  for (const trace of wakeHosts.get(store)?.traces ?? []) {
    const turn = trace.turn;
    if (!turn || turn.sessionId !== sessionId) continue;
    const input = history.find((entry) => entry.role === 'user' && entry.id === turn.userTurnId);
    const hasFirstText = history.some(
      (entry) =>
        entry.role === 'assistant' &&
        entry.userTurnId === turn.userTurnId &&
        entry.items?.some((item) => item.type === 'text' && item.text.trim())
    );
    if (input?.status === 'processing' || input?.status === 'handled' || hasFirstText) {
      trace.note('turn_processing');
    }
    if (hasFirstText) trace.note('first_assistant_content');
  }
}

export function useObserveWakeTurn(sessionId: string, history: readonly SessionHistory[]) {
  const store = useStore();
  useEffect(() => observeWakeTurn(store, sessionId, history), [store, sessionId, history]);
}
