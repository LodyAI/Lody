import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { NamespaceDiagnostics, RepoClient } from '@loro-dev/loro-repo-client';
import type { NativeEngineSwitch } from './native-engine-switch';

/**
 * Native engine diagnostics for bug reports, including encrypted workspaces'.
 * Everything here is a count, whole minutes ago, an enumerated state or a short
 * code, for the reported workspace only. Never add IDs, absolute times, key
 * material, plaintext, tokens, URLs, paths or free-text errors.
 */
export type NativeEventKind =
  | 'hostLaunch'
  | 'hostTakeover'
  | 'hostDisconnect'
  | 'hostReconnect'
  | 'hostStall'
  | 'migrationFailure'
  | 'writeBackFailure';

const RECENT = 5;
const HOST_LOG_LINES = 20;
const events = new Map<NativeEventKind, { count: number; recent: number[] }>();
const namespaces = new Map<string, { liveTransport: 'sse' | 'engine-default' | 'none' }>();

/** Counts an engine lifecycle event of this process, keeping its latest times. */
export function recordNativeEvent(kind: NativeEventKind, at = Date.now()) {
  const entry = events.get(kind) ?? { count: 0, recent: [] };
  entry.count += 1;
  entry.recent = [...entry.recent, at].slice(-RECENT);
  events.set(kind, entry);
}

/** A namespace this process opened, with the live transport it asked the engine for. */
export function recordNativeNamespace(
  namespace: string,
  liveTransport: 'sse' | 'engine-default' | 'none'
) {
  namespaces.set(namespace, { liveTransport });
}

/** Whole minutes from `then` to `now`; absolute times never leave the device. */
const minutesAgo = (now: number, then: number) => Math.max(0, Math.round((now - then) / 60_000));
const CODE = /^[a-z0-9_.:-]+$/i;
const code = (value: unknown, max: number) =>
  typeof value === 'string' && value.length <= max && CODE.test(value) ? value : undefined;

/** `@lody/cloud-api`'s `NativeEngineDiagnostics` v1, which the server validates strictly. */
/** `NATIVE_REMOTE_ERROR_CLASSES` in `@lody/cloud-api/native-engine-diagnostics`. */
export type NativeRemoteErrorClass = 'tls_untrusted' | 'network' | 'auth' | 'server' | 'other';

/**
 * The class of a remote's last error, from the engine's text. Only the class
 * leaves the device; the text can carry URLs. A TLS cause is checked first: a
 * send failure names it after "error sending request".
 */
export function classifyRemoteError(lastError: string): NativeRemoteErrorClass {
  const text = lastError.toLowerCase();
  if (/certificate|unknownissuer|unknown issuer|self[- ]signed|tls handshake|ssl/.test(text))
    return 'tls_untrusted';
  if (/unauthori[sz]ed|forbidden|\b40[13]\b|auth_required|credential|token/.test(text))
    return 'auth';
  if (/\b5\d\d\b|server error|insufficient storage|rate limited|\b429\b/.test(text))
    return 'server';
  if (
    /network error|error sending request|connect|timed? ?out|dns|reset|refused|unreachable|broken pipe|offline/.test(
      text
    )
  )
    return 'network';
  return 'other';
}

export interface NativeEngineDiagnostics {
  readonly version: 1;
  readonly switch: NativeEngineSwitch;
  readonly engine?: { version: string; build: string; protocolVersion: number };
  readonly connection?: 'connected' | 'reconnecting' | 'closed';
  readonly events: Partial<Record<NativeEventKind, { count: number; minutesAgo: number[] }>>;
  /** The reported workspace only, without its ID. */
  readonly workspace: {
    attached: boolean;
    liveTransport?: 'sse' | 'engine-default' | 'none';
    remotes: Array<{
      health: string;
      pendingOutbox: number;
      unsealedOutbox: number;
      sealedOutbox: number;
      blockedRooms: number;
      blockedOpen: number;
      blockedSeal: number;
      openFailures: number;
      lastErrorClass?: NativeRemoteErrorClass;
      /** From the engine's `getDiagnostics`; absent when it lacks the capability. */
      liveRooms?: { websocket: number; sse: number; longPoll: number };
      websocketFallbacks?: number;
      websocketReconnects?: number;
      lastPullMinutesAgo?: number | null;
      lastPushMinutesAgo?: number | null;
    }>;
    statusUnavailable?: true;
    /** Failed opens of pulled encrypted content since the engine started, by reason. */
    openFailures?: {
      decryptFailed: number;
      badSignature: number;
      unadmittedWriter: number;
      missingKey: number;
      noProvider: number;
    };
  };
  readonly hostLog: Array<{
    minutesAgo: number | null;
    event: string | null;
    /** Logged only by hosts that closed inherited descriptors themselves; current ones log none. */
    closedDescriptors: number | null;
    hardening?: {
      coreDumpsDisabled?: boolean;
      dumpableCleared?: boolean;
      platform?: string;
      limitations?: string[];
    };
  }>;
}

/** The engine serves `getDiagnostics` (0.2.0-next.2 and later). */
const DIAGNOSTICS_CAPABILITY = 'diagnostics';

/** Only the five counts; a field the engine adds later stays on the device. */
const openFailureCounts = (counts: NamespaceDiagnostics['openFailures']) => ({
  decryptFailed: counts.decryptFailed,
  badSignature: counts.badSignature,
  unadmittedWriter: counts.unadmittedWriter,
  missingKey: counts.missingKey,
  noProvider: counts.noProvider,
});

/** The host's start records, reduced to short codes, counts and minutes ago. */
async function readHostLog(dataDir: string, now: number) {
  const raw = await readFile(join(dataDir, 'host.log'), 'utf8').catch(() => '');
  return raw
    .split('\n')
    .filter(Boolean)
    .slice(-HOST_LOG_LINES)
    .flatMap((line): NativeEngineDiagnostics['hostLog'] => {
      let entry: Record<string, unknown>;
      try {
        entry = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return [];
      }
      const at = typeof entry.at === 'string' ? Date.parse(entry.at) : NaN;
      const hardening = entry.hardening as Record<string, unknown> | undefined;
      const platform = hardening && code(hardening.platform, 16);
      return [
        {
          minutesAgo: Number.isFinite(at) ? minutesAgo(now, at) : null,
          event: code(entry.event, 32) ?? null,
          closedDescriptors:
            Number.isSafeInteger(entry.closedDescriptors) &&
            (entry.closedDescriptors as number) >= 0
              ? (entry.closedDescriptors as number)
              : null,
          ...(hardening && typeof hardening === 'object'
            ? {
                hardening: {
                  ...(typeof hardening.coreDumpsDisabled === 'boolean'
                    ? { coreDumpsDisabled: hardening.coreDumpsDisabled }
                    : {}),
                  ...(typeof hardening.dumpableCleared === 'boolean'
                    ? { dumpableCleared: hardening.dumpableCleared }
                    : {}),
                  ...(platform ? { platform } : {}),
                  ...(Array.isArray(hardening.limitations)
                    ? {
                        limitations: hardening.limitations
                          .flatMap((item) => code(item, 64) ?? [])
                          .slice(0, 8),
                      }
                    : {}),
                },
              }
            : {}),
        },
      ];
    });
}

export async function collectNativeEngineDiagnostics(input: {
  switch: NativeEngineSwitch;
  dataDir: string;
  /** The reported workspace; other namespaces on this device are left out. */
  workspaceId: string;
  /** The connection this process already holds; diagnostics never start a host. */
  client?: RepoClient;
  now?: number;
}): Promise<NativeEngineDiagnostics> {
  const { client, workspaceId } = input;
  const now = input.now ?? Date.now();
  const info = client ? await client.engineInfo().catch(() => undefined) : undefined;
  const engineVersion = info && code(info.version, 64);
  const engineBuild = info && code(info.build, 64);
  const opened = namespaces.get(workspaceId);
  let workspace: NativeEngineDiagnostics['workspace'] = {
    attached: !!opened,
    ...(opened ? { liveTransport: opened.liveTransport } : {}),
    remotes: [],
  };
  if (opened && client) {
    const sync = info?.capabilities.includes(DIAGNOSTICS_CAPABILITY)
      ? await client.getDiagnostics(workspaceId).catch(() => undefined)
      : undefined;
    const ago = (at: number | null) => (at === null ? null : minutesAgo(now, at));
    try {
      const statuses = await client.getRemoteStatus(workspaceId);
      const activity = (remoteId: string) => {
        const remote = sync?.remotes.find((entry) => entry.remoteId === remoteId);
        return remote
          ? {
              liveRooms: {
                websocket: remote.liveRooms.websocket,
                sse: remote.liveRooms.sse,
                longPoll: remote.liveRooms.longPoll,
              },
              websocketFallbacks: remote.websocketFallbacks,
              websocketReconnects: remote.websocketReconnects,
              lastPullMinutesAgo: ago(remote.lastPullAtMs),
              lastPushMinutesAgo: ago(remote.lastPushAtMs),
            }
          : {};
      };
      workspace = {
        ...workspace,
        remotes: statuses.slice(0, 8).map((status) => ({
          health: status.health,
          pendingOutbox: status.pendingOutbox,
          unsealedOutbox: status.unsealedOutbox,
          sealedOutbox: status.sealedOutbox,
          blockedRooms: status.blockedRooms.length,
          blockedOpen: status.blockedRooms.filter((room) => room.direction === 'open').length,
          blockedSeal: status.blockedRooms.filter((room) => room.direction === 'seal').length,
          openFailures: status.blockedRooms.reduce((sum, room) => sum + room.openFailures, 0),
          ...(status.lastError ? { lastErrorClass: classifyRemoteError(status.lastError) } : {}),
          ...activity(status.remoteId),
        })),
      };
    } catch {
      workspace = { ...workspace, statusUnavailable: true };
    }
    if (sync) workspace = { ...workspace, openFailures: openFailureCounts(sync.openFailures) };
  }
  return {
    version: 1,
    switch: {
      workspaceMeta: input.switch.workspaceMeta,
      encrypted: input.switch.encrypted,
      source: input.switch.source,
    },
    ...(engineVersion && engineBuild && info
      ? {
          engine: {
            version: engineVersion,
            build: engineBuild,
            protocolVersion: info.protocolVersion,
          },
        }
      : {}),
    ...(client ? { connection: client.connectionState } : {}),
    events: Object.fromEntries(
      [...events].map(([kind, entry]) => [
        kind,
        { count: entry.count, minutesAgo: entry.recent.map((at) => minutesAgo(now, at)) },
      ])
    ),
    workspace,
    hostLog: await readHostLog(input.dataDir, now),
  };
}

/** Test seam: forgets this process's recorded events and namespaces. */
export function resetNativeDiagnosticsForTest() {
  events.clear();
  namespaces.clear();
}
