import type { ElectronCliState, MachineId } from '@lody/shared';

/** Structured code the desktop returns while **Run local agent** is off. */
export const LOCAL_AGENT_DISABLED_ERROR_CODE = 'local_agent_disabled';

/** How long a freshly enabled local agent may take to sign in and start its workspaces. */
export const LOCAL_AGENT_READY_TIMEOUT_MS = 90_000;

export type LocalAgentControlPort = {
  /** The same switch as Settings → Preferences → Run local agent. */
  setEnabled: (enabled: true) => Promise<{ ok: boolean; enabled?: boolean }>;
  getState: () => Promise<ElectronCliState>;
  subscribe: (listener: (state: ElectronCliState) => void) => () => void;
  setTimer: (callback: () => void, delayMs: number) => () => void;
};

export type EnableLocalAgentResult =
  | { ok: true; machineId: MachineId }
  | { ok: false; reason: 'toggle_failed' | 'failed' | 'timeout'; message?: string };

type Readiness =
  | { kind: 'ready'; machineId: MachineId }
  | { kind: 'failed'; message?: string }
  | { kind: 'pending' };

/**
 * Ready means the same thing the rest of the desktop waits for: workspaces are
 * started (`startupStage === 'ready'`) and the runtime has reported its machine.
 * Only terminal states fail early; an `offline` phase that is scheduling a retry
 * is still on its way up.
 */
export function readLocalAgentReadiness(state: ElectronCliState): Readiness {
  if (!state.localAgentEnabled) return { kind: 'pending' };
  if (state.hostAccessDenied || state.phase === 'fatal') {
    return { kind: 'failed', message: state.message };
  }
  if (state.phase === 'offline' && state.retryInMs === undefined) {
    return { kind: 'failed', message: state.message };
  }
  const machineId = state.runtime?.machineId?.trim();
  if (state.startupStage === 'ready' && machineId) {
    return { kind: 'ready', machineId: machineId as MachineId };
  }
  return { kind: 'pending' };
}

/**
 * Turns the local agent on and resolves once it is ready, has failed, or the
 * bounded wait ran out. Never resolves to success on a stale snapshot taken
 * before the switch was applied: readiness also requires `localAgentEnabled`.
 */
export function enableLocalAgentAndWaitForReady(
  port: LocalAgentControlPort,
  options: { timeoutMs?: number } = {}
): Promise<EnableLocalAgentResult> {
  return new Promise((resolve) => {
    let settled = false;
    let unsubscribe: () => void = () => undefined;
    let cancelTimer: () => void = () => undefined;
    const settle = (result: EnableLocalAgentResult) => {
      if (settled) return;
      settled = true;
      unsubscribe();
      cancelTimer();
      resolve(result);
    };
    const observe = (state: ElectronCliState) => {
      const readiness = readLocalAgentReadiness(state);
      if (readiness.kind === 'ready') settle({ ok: true, machineId: readiness.machineId });
      else if (readiness.kind === 'failed') {
        settle({ ok: false, reason: 'failed', message: readiness.message });
      }
    };

    // Subscribe before switching so a fast start cannot slip between the two.
    unsubscribe = port.subscribe(observe);
    if (settled) unsubscribe();
    cancelTimer = port.setTimer(
      () => settle({ ok: false, reason: 'timeout' }),
      options.timeoutMs ?? LOCAL_AGENT_READY_TIMEOUT_MS
    );

    void port
      .setEnabled(true)
      .then((result) => {
        if (!result.ok || result.enabled === false) {
          settle({ ok: false, reason: 'toggle_failed' });
          return;
        }
        // A failed snapshot read is not a failed start; the pushed state still arrives.
        return port
          .getState()
          .then(observe)
          .catch(() => undefined);
      })
      .catch((error: unknown) => {
        settle({
          ok: false,
          reason: 'toggle_failed',
          message: error instanceof Error ? error.message : undefined,
        });
      });
  });
}
