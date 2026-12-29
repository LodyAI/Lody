// One process-wide gate across every workspace. Reserve synchronously before
// any turn initialization await so an idle update cannot race a starting turn.
let reservations = 0;
let paused = false;
// A restart drain is final for this process: nothing resumes it.
let drainingForRestart = false;
// Set while a forced update drains this process, so cancelled turns record why.
let interruption: 'machine_update' | undefined;
const idleWaiters = new Set<() => void>();

const notifyIfIdle = (): void => {
  if (reservations !== 0) return;
  for (const resolve of [...idleWaiters]) resolve();
  idleWaiters.clear();
};

export function reserveMachineTurn(): (() => void) | null {
  if (paused || drainingForRestart) return null;
  reservations++;
  let released = false;
  return () => {
    if (!released) {
      released = true;
      reservations--;
      notifyIfIdle();
    }
  };
}
/**
 * `hasNativeWork` reports work an agent keeps running after its turn ended, such
 * as background subagents, which holds no reservation.
 */
export function pauseMachineTurnsIfIdle(hasNativeWork: () => boolean = () => false): boolean {
  if (reservations !== 0 || hasNativeWork()) return false;
  paused = true;
  return true;
}
export function resumeMachineTurns(): void {
  paused = false;
  interruption = undefined;
}

export function pauseMachineTurnsForUpdate(): void {
  paused = true;
  interruption = 'machine_update';
}

/**
 * Stop admitting turns for the rest of this process's life, ahead of a restart.
 * Refused turns stay pending (`execution-deferred`) for the next process.
 * `resumeMachineTurns` does not undo this.
 */
export function stopMachineTurnsForRestart(): void {
  drainingForRestart = true;
}

export function activeMachineTurnCount(): number {
  return reservations;
}

/** Resolves once no admitted turn remains; the caller bounds the wait. */
export function waitForMachineTurnsIdle(): Promise<void> {
  if (reservations === 0) return Promise.resolve();
  return new Promise((resolve) => idleWaiters.add(resolve));
}

/**
 * Stop admitting turns and wait up to `timeoutMs` for admitted ones to finish.
 * The caller shuts down either way; shutdown force-stops whatever is still running.
 */
export async function drainMachineTurnsForRestart(timeoutMs: number): Promise<'idle' | 'timeout'> {
  stopMachineTurnsForRestart();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      waitForMachineTurnsIdle().then(() => 'idle' as const),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function machineTurnInterruptionReason(): 'machine_update' | undefined {
  return interruption;
}

/** Test-only: forget gate state so each case starts open. */
export function resetMachineTurnAdmissionForTests(): void {
  reservations = 0;
  paused = false;
  drainingForRestart = false;
  interruption = undefined;
  for (const resolve of idleWaiters) resolve();
  idleWaiters.clear();
}
