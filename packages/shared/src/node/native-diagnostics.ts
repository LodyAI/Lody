import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RepoClient } from '@loro-dev/loro-repo-client';
import type { NativeEngineSwitch } from './native-engine-switch';

/**
 * Native engine diagnostics for bug reports. Everything here is a count, a time,
 * a state or an opaque ID (a workspace ID names a namespace). Never add key
 * material, plaintext, tokens, URLs, paths, room or writer IDs, or free-text
 * errors, which can carry any of those.
 */
export type NativeEventKind =
  | 'hostLaunch'
  | 'hostTakeover'
  | 'hostDisconnect'
  | 'hostReconnect'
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

export interface NativeEngineDiagnostics {
  readonly collectedAt: number;
  readonly switch: NativeEngineSwitch;
  readonly engine?: { version: string; build: string; protocolVersion: number };
  readonly connection?: string;
  readonly events: Record<string, { count: number; recent: number[] }>;
  readonly namespaces: Array<{
    namespace: string;
    liveTransport: string;
    remotes: Array<{
      health: string;
      pendingOutbox: number;
      unsealedOutbox: number;
      sealedOutbox: number;
      blockedRooms: number;
      blockedOpen: number;
      blockedSeal: number;
      openFailures: number;
    }>;
    error?: string;
  }>;
  readonly hostLog: Array<Record<string, unknown>>;
}

const HARDENING_FIELDS = ['coreDumpsDisabled', 'dumpableCleared', 'platform', 'limitations'];

/** The host's start records, reduced to the fields `runNativeRepoHost` documents as safe. */
async function readHostLog(dataDir: string) {
  const raw = await readFile(join(dataDir, 'host.log'), 'utf8').catch(() => '');
  return raw
    .split('\n')
    .filter(Boolean)
    .slice(-HOST_LOG_LINES)
    .flatMap((line) => {
      try {
        const entry = JSON.parse(line) as Record<string, unknown>;
        const hardening = entry.hardening as Record<string, unknown> | undefined;
        return [
          {
            at: typeof entry.at === 'string' || typeof entry.at === 'number' ? entry.at : null,
            event: typeof entry.event === 'string' ? entry.event : null,
            closedDescriptors:
              typeof entry.closedDescriptors === 'number' ? entry.closedDescriptors : null,
            ...(hardening && typeof hardening === 'object'
              ? {
                  hardening: Object.fromEntries(
                    HARDENING_FIELDS.filter((key) => key in hardening).map((key) => [
                      key,
                      hardening[key],
                    ])
                  ),
                }
              : {}),
          },
        ];
      } catch {
        return [];
      }
    });
}

export async function collectNativeEngineDiagnostics(input: {
  switch: NativeEngineSwitch;
  dataDir: string;
  /** The connection this process already holds; diagnostics never start a host. */
  client?: RepoClient;
  now?: number;
}): Promise<NativeEngineDiagnostics> {
  const { client } = input;
  const engine = client
    ? await client.engineInfo().then(
        (info) => ({
          version: info.version,
          build: info.build,
          protocolVersion: info.protocolVersion,
        }),
        () => undefined
      )
    : undefined;
  const opened = await Promise.all(
    [...namespaces].map(async ([namespace, { liveTransport }]) => {
      if (!client) return { namespace, liveTransport, remotes: [] };
      try {
        const statuses = await client.getRemoteStatus(namespace);
        return {
          namespace,
          liveTransport,
          remotes: statuses.map((status) => ({
            health: status.health,
            pendingOutbox: status.pendingOutbox,
            unsealedOutbox: status.unsealedOutbox,
            sealedOutbox: status.sealedOutbox,
            blockedRooms: status.blockedRooms.length,
            blockedOpen: status.blockedRooms.filter((room) => room.direction === 'open').length,
            blockedSeal: status.blockedRooms.filter((room) => room.direction === 'seal').length,
            openFailures: status.blockedRooms.reduce((sum, room) => sum + room.openFailures, 0),
          })),
        };
      } catch {
        return { namespace, liveTransport, remotes: [], error: 'status_unavailable' };
      }
    })
  );
  return {
    collectedAt: input.now ?? Date.now(),
    switch: input.switch,
    ...(engine ? { engine } : {}),
    ...(client ? { connection: client.connectionState } : {}),
    events: Object.fromEntries(
      [...events].map(([kind, entry]) => [kind, { count: entry.count, recent: [...entry.recent] }])
    ),
    namespaces: opened,
    hostLog: await readHostLog(input.dataDir),
  };
}

/** Test seam: forgets this process's recorded events and namespaces. */
export function resetNativeDiagnosticsForTest() {
  events.clear();
  namespaces.clear();
}
