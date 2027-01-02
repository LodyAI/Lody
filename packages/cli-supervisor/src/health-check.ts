import { Effect } from 'effect';
import type { CliRuntimeState } from '@lody/shared/electron-ipc';
import { makeLocalProbeClientAuto } from '@lody/shared/node/local-ipc';
import type { SupervisorHostIdentity } from './types.js';

export const DEFAULT_PROBE_TIMEOUT_MS = 800;

export type HostRuntimeProbe =
  | { status: 'matched'; runtime: CliRuntimeState }
  | { status: 'timeout'; timeoutMs: number; runtime?: never }
  | {
      status:
        | 'unreachable'
        | 'disconnected'
        | 'unavailable'
        | 'invalid_response'
        | 'unauthorized'
        | 'instance_mismatch';
      runtime?: never;
    };

export function runtimeMatchesHost(
  runtime: CliRuntimeState,
  host: SupervisorHostIdentity
): boolean {
  if (host.mode === 'foreground') {
    return runtime.pid === host.pid && runtime.supervisor === undefined;
  }
  return (
    runtime.supervisor?.instanceId === host.instanceId &&
    runtime.supervisor.pid === host.pid &&
    runtime.supervisor.launchMode === host.mode
  );
}

export type FetchCliRuntimeStateOptions = {
  timeoutMs?: number;
};

// Constructed once: the client caches the per-run-file discovery, so a fresh
// client per poll would re-read and re-validate the run file every time.
const probeClient = makeLocalProbeClientAuto();

const readState = (timeoutMs = DEFAULT_PROBE_TIMEOUT_MS) => probeClient.state({ timeoutMs });

/** Only a matching lease can disclose worker state. Never carry a foreign
 * snapshot, an IPC error body or a run-file path into status or telemetry. */
export function probeHostRuntime(host: SupervisorHostIdentity): Effect.Effect<HostRuntimeProbe> {
  // Socket inactivity alone cannot bound a queued connection or a trickling
  // response. Interrupt the read at the same budget, including discovery.
  return Effect.match(Effect.timeout(readState(), DEFAULT_PROBE_TIMEOUT_MS), {
    onSuccess: (runtime): HostRuntimeProbe =>
      runtimeMatchesHost(runtime, host)
        ? { status: 'matched', runtime }
        : { status: 'instance_mismatch' },
    onFailure: (error): HostRuntimeProbe => {
      switch (error._tag) {
        case 'TimeoutError':
        case 'IpcTimeoutError':
          return { status: 'timeout', timeoutMs: DEFAULT_PROBE_TIMEOUT_MS };
        case 'IpcConnectError':
          return { status: error.beforeConnect === false ? 'disconnected' : 'unreachable' };
        case 'IpcProtocolError':
          if (error.status === 401) return { status: 'unauthorized' };
          if (error.status !== undefined && error.status >= 500) return { status: 'unavailable' };
          return { status: 'invalid_response' };
      }
    },
  });
}

/** Startup, polling and orphan detection need the original nullable observation. */
export async function fetchCliRuntimeState(
  options?: FetchCliRuntimeStateOptions
): Promise<CliRuntimeState | null> {
  try {
    return await Effect.runPromise(readState(options?.timeoutMs));
  } catch {
    return null;
  }
}
