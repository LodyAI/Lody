import { Flock } from '@loro-dev/flock-wasm';
import { LoroDoc } from 'loro-crdt';
import {
  EXTERNAL_DOCS_CAPABILITY,
  EXTERNAL_FLOCK_DOCS_CAPABILITY,
  type ExternalDocsAdapter,
  ExternalMetadataNotCommittedError,
  INCREMENTAL_EXTERNAL_METADATA_CAPABILITY,
  type ExternalFlockDocsAdapter,
  type IncrementalExternalMetadataAdapter,
  type JsonObject,
  type StorageAdapter,
} from 'loro-repo';
import { StoreError } from '@loro-dev/roost';
import {
  IncrementalSha256,
  RoostCloudHistoryTransportError,
  SESSION_HISTORY_READ_MAX_PAGE,
  type PermissionOutcome,
  type RoostHistorySyncState,
  type SessionId,
} from '@lody/shared';
import {
  NATIVE_DOC_PATHS_CHANNEL,
  NATIVE_DOC_CHANNEL,
  NATIVE_FLOCK_CHANNEL,
  NATIVE_ROOST_CHANNEL,
  isNativeDocId,
  NATIVE_META_CHANNEL,
  isNativeFlockDocId,
  isNativeReplicaDocId,
  isNativeSessionDocId,
  ownedLegacyFlockDocIds,
} from '@lody/shared/native-workspace-meta-ipc';
import { registersToBundle } from '@lody/shared/native-flock-bundle';
import {
  legacyConfirmedVersions,
  replayLegacyBacklog,
  replayLegacyBacklogUntilDone,
  type LegacyBacklogReplay,
  type LegacyBacklogScope,
} from '@lody/shared/native-legacy-backlog';
import { getIpcServices, onIpcEvent } from '@/lib/electron-ipc-client';
import {
  RemoteWriteConflictError,
  RemoteWriteIndeterminateError,
  type RemoteSessionDocPort,
  type SessionDataChange,
  type SessionEntry,
  type SessionHistoryDirectoryPage,
  type SessionHistoryMetadata,
  type SessionTurn,
  type SessionTurnRead,
} from '@lody/shared/session-data';

/** A receipt's revision normally arrives before the IPC reply; bound the gap. */
const RECEIPT_VISIBILITY_MS = 10_000;
const MAX_RENDERER_SOURCE_BODY = 128;
const RENDERER_SOURCE_HASH_PREFIX = 60;

function sha256Text(value: string): string {
  const hasher = new IncrementalSha256();
  hasher.update(new TextEncoder().encode(value));
  return hasher.digestHex();
}

/**
 * Formats a renderer replica identifier into a valid `RendererSource`
 * (`/^renderer:[\w.-]{1,128}$/`). Names within 128 characters keep their legacy
 * sanitized form; longer names (such as encrypted `repoDbName`s carrying a
 * signing key and window id) keep a 60-character prefix plus a full SHA-256
 * digest of the raw `replicaName` so truncation cannot collide across windows.
 */
export function formatRendererSource(replicaName: string): string {
  const safe = replicaName.replace(/[^\w.-]/g, '_');
  if (safe.length <= MAX_RENDERER_SOURCE_BODY) return `renderer:${safe}`;
  return `renderer:${safe.slice(0, RENDERER_SOURCE_HASH_PREFIX)}.${sha256Text(replicaName)}`;
}

/**
 * Native Workspace Meta for an Electron local renderer, through main's domain
 * IPC. Returns null unless main reports the mode enabled for this workspace.
 * This window's frozen legacy replica is offered once for an LWW merge.
 */
export async function openRendererNativeWorkspaceMeta(
  workspaceId: string,
  legacyStorage: StorageAdapter,
  replicaName: string,
  /** Encrypted: main refuses a renderer replica; the daemon imports its own. */
  encrypted = false
): Promise<IncrementalExternalMetadataAdapter<JsonObject> | null> {
  if (typeof window === 'undefined' || !window.ipc?.nativeWorkspaceMeta) return null;
  const api = getIpcServices()?.nativeWorkspaceMeta;
  if (!api || !(await api.available({ workspaceId }))) return null;

  const source = formatRendererSource(replicaName);
  if (!encrypted && (await api.needsLegacy({ workspaceId, source }))) {
    const empty = { version: 0, entries: {} };
    const stored = (await legacyStorage.inventory?.())?.flockDocIds ?? [];
    for (const flockDocId of ownedLegacyFlockDocIds(workspaceId, stored)) {
      const body = await legacyStorage.loadFlockDoc?.(flockDocId);
      await api.importLegacy({
        workspaceId,
        flockDocId,
        source,
        bundle: body ? body.exportJson() : empty,
      });
    }
    const legacy = await legacyStorage.loadMeta();
    await api.importLegacy({ workspaceId, source, bundle: legacy ? legacy.exportJson() : empty });
  }

  let delivered = -1;
  const waiters = new Set<{ revision: number; resolve: () => void }>();
  return {
    capability: INCREMENTAL_EXTERNAL_METADATA_CAPABILITY,
    async open(listener) {
      const observationId = crypto.randomUUID();
      const stop = onIpcEvent(NATIVE_META_CHANNEL, (event) => {
        if (event.observationId !== observationId) return;
        const update = event.update;
        delivered = update.kind === 'snapshot' ? update.snapshot.revision : update.changes.revision;
        listener(update);
        for (const waiter of waiters)
          if (waiter.revision <= delivered) {
            waiters.delete(waiter);
            waiter.resolve();
          }
      });
      try {
        const snapshot = await api.open({ workspaceId, observationId });
        delivered = Math.max(delivered, snapshot.revision);
        return {
          snapshot,
          unsubscribe: () => {
            stop();
            void api.release({ observationId }).catch(() => {});
          },
        };
      } catch (error) {
        stop();
        throw error;
      }
    },
    async commit(command) {
      const receipt = await api.commit({ workspaceId, command });
      if (receipt.outcome === 'not-committed')
        throw new ExternalMetadataNotCommittedError(receipt.reason);
      if (receipt.revision > delivered)
        await new Promise<void>((resolve, reject) => {
          const waiter = { revision: receipt.revision, resolve };
          waiters.add(waiter);
          setTimeout(() => {
            if (waiters.delete(waiter)) reject(new Error('native_meta_receipt_not_visible'));
          }, RECEIPT_VISIBILITY_MS);
        });
      return receipt;
    },
    flush: async () => ({ outcome: 'committed', revision: delivered }),
  };
}

/** Owned named Flock documents for this renderer, loaded from and committed through main. */
export function createRendererNativeFlockDocs(workspaceId: string): ExternalFlockDocsAdapter {
  const api = getIpcServices()?.nativeWorkspaceMeta;
  if (!api) throw new Error('native_meta_ipc_unavailable');
  return {
    capability: EXTERNAL_FLOCK_DOCS_CAPABILITY,
    owns: (id) => isNativeFlockDocId(workspaceId, id),
    async open(flockDocId, onChange) {
      const observationId = crypto.randomUUID();
      let snapshot: Uint8Array | undefined;
      let loaded!: () => void;
      const firstSnapshot = new Promise<void>((resolve) => (loaded = resolve));
      const stop = onIpcEvent(NATIVE_FLOCK_CHANNEL, ({ observationId: id, event }) => {
        if (id !== observationId) return;
        if (event.kind === 'snapshot') {
          if (snapshot === undefined) {
            snapshot = event.file;
            loaded();
          } else onChange(Flock.fromFile(event.file).exportJson());
        } else if (event.kind === 'changes' && event.registers.length) {
          onChange(registersToBundle(event.registers));
        }
      });
      try {
        await api.openFlockDoc({ workspaceId, flockDocId, observationId });
        await firstSnapshot;
      } catch (error) {
        stop();
        throw error;
      }
      return {
        snapshot,
        close: async () => {
          stop();
          await api.release({ observationId });
        },
      };
    },
    commit: (flockDocId, payloads) =>
      api.commitFlockDoc({ workspaceId, flockDocId, payloads: [...payloads] }),
  };
}

/**
 * Imports this window's own IndexedDB replica of one replica document (Schedule or
 * Preview comment), once. The legacy replica is read only for this and never kept.
 */
export async function migrateRendererLegacyDoc(
  workspaceId: string,
  legacyStorage: StorageAdapter,
  replicaName: string,
  docId: string
) {
  const api = getIpcServices()?.nativeWorkspaceMeta;
  if (!api) throw new Error('native_meta_ipc_unavailable');
  const source = formatRendererSource(replicaName);
  if (!(await api.needsLegacyDoc({ workspaceId, docId, source }))) return;
  const legacy = (await legacyStorage.loadDoc(docId)) ?? new LoroDoc();
  await api.importLegacyDoc({
    workspaceId,
    docId,
    source,
    snapshot: legacy.export({ mode: 'snapshot' }),
    version: Object.fromEntries(legacy.oplogVersion().toJSON()),
  });
}

/**
 * Owned Loro documents for this renderer, through main. Sessions are owned too, so
 * they never fall back to legacy storage, but main serves them only as remote
 * documents: opening one here is refused.
 */
export function createRendererNativeDocs(
  workspaceId: string,
  legacyStorage: StorageAdapter,
  replicaName: string,
  owns: (docId: string) => boolean = isNativeDocId
): ExternalDocsAdapter {
  return rendererNativeDocs(workspaceId, owns, (docId) =>
    migrateRendererLegacyDoc(workspaceId, legacyStorage, replicaName, docId)
  );
}

/**
 * Owned replica documents of one kind, through main, with no per-document
 * migration: their legacy store is replayed as a whole (Prompt Shortcuts).
 */
export function createRendererNativeReplicaDocs(
  workspaceId: string,
  owns: (docId: string) => boolean
): ExternalDocsAdapter {
  return rendererNativeDocs(workspaceId, owns, async () => {});
}

function rendererNativeDocs(
  workspaceId: string,
  owns: (docId: string) => boolean,
  migrate: (docId: string) => Promise<void>
): ExternalDocsAdapter {
  const api = getIpcServices()?.nativeWorkspaceMeta;
  if (!api) throw new Error('native_meta_ipc_unavailable');
  // Once a document's legacy migration check succeeds in this runtime, skip
  // repeating the `needsLegacyDoc` IPC on subsequent opens / date switches.
  const migratedDocs = new Set<string>();
  return {
    capability: EXTERNAL_DOCS_CAPABILITY,
    owns,
    async open(docId, onUpdate, known) {
      if (!migratedDocs.has(docId)) {
        await migrate(docId);
        migratedDocs.add(docId);
      }
      const observationId = crypto.randomUUID();
      let first: Uint8Array | undefined;
      let loaded!: () => void;
      const firstSnapshot = new Promise<void>((resolve) => (loaded = resolve));
      const stop = onIpcEvent(NATIVE_DOC_CHANNEL, ({ observationId: id, event }) => {
        if (id !== observationId) return;
        if (event.kind === 'snapshot') {
          if (first === undefined) {
            first = event.file;
            loaded();
          } else onUpdate(event.file);
        } else if (event.kind === 'changes') {
          for (const update of event.updates) onUpdate(update);
        }
      });
      try {
        await api.openDoc({
          workspaceId,
          docId,
          observationId,
          ...(known ? { since: { ...known.version } } : {}),
        });
        await firstSnapshot;
      } catch (error) {
        stop();
        throw error;
      }
      const close = async () => {
        stop();
        await api.release({ observationId });
      };
      if (!first?.byteLength) return { close };
      return known ? { update: first, close } : { snapshot: first, close };
    },
    commit: (docId, updates) => api.commitDoc({ workspaceId, docId, updates: [...updates] }),
  };
}

/**
 * A remote Session document for this renderer, through main: bounded reads,
 * one changed-path view per call, and checked patch commits. No replica.
 */
export function createRendererRemoteSessionPort(
  workspaceId: string,
  docId: string
): RemoteSessionDocPort {
  const api = getIpcServices()?.nativeWorkspaceMeta;
  if (!api) throw new Error('native_meta_ipc_unavailable');
  const readPathAt = (path: readonly (string | number)[]) =>
    api.readDocPath({ workspaceId, docId, path: [...path] });
  return {
    readListFields: (start, end, fields) =>
      api.readDocListFields({
        workspaceId,
        docId,
        start,
        ...(end !== undefined ? { end } : {}),
        fields: fields.map((field) => ({
          path: [...field.path],
          ...(field.shape ? { shape: true } : {}),
          ...(field.where
            ? {
                where: {
                  key: field.where.key,
                  ...(field.where.in ? { in: [...field.where.in] } : {}),
                  ...(field.where.notIn ? { notIn: [...field.where.notIn] } : {}),
                },
              }
            : {}),
          ...(field.omit?.length ? { omit: field.omit.map((path) => [...path]) } : {}),
        })),
      }),
    readPathAt,
    readPath: async (path) => (await readPathAt(path)).value,
    async applyPatch(ops, precondition) {
      try {
        return await api.applyDocPatch({
          workspaceId,
          docId,
          ops: ops as never,
          precondition,
        });
      } catch (error) {
        const message = String((error as Error | undefined)?.message ?? error);
        if (message.includes('native_doc_write_conflict')) throw new RemoteWriteConflictError();
        if (message.includes('native_doc_write_indeterminate'))
          throw new RemoteWriteIndeterminateError(error);
        if (/ipc|disconnected|destroyed|timed? ?out/i.test(message))
          throw new RemoteWriteIndeterminateError(error);
        throw error;
      }
    },
    observePaths(listener) {
      const observationId = crypto.randomUUID();
      const stop = onIpcEvent(NATIVE_DOC_PATHS_CHANNEL, ({ observationId: id, event }) => {
        if (id === observationId) listener(event);
      });
      const ready = api.observeDocPaths({ workspaceId, docId, observationId }).catch((error) => {
        stop();
        throw error;
      });
      return {
        ready,
        close() {
          stop();
          void api.release({ observationId }).catch(() => {});
        },
      };
    },
  };
}

export interface RendererNativeRoostPort {
  readPage(input: {
    readonly direction: 'latest' | 'older' | 'oldest' | 'newer';
    readonly cursor?: string;
    readonly limit: number;
  }): Promise<SessionHistoryDirectoryPage>;
  readTurns(turnIds: readonly string[]): Promise<readonly SessionTurnRead[]>;
  readSnapshot(): Promise<SessionEntry[]>;
  readMetadata(): Promise<readonly SessionHistoryMetadata[]>;
  count(): Promise<number>;
  compareTurnOrder(leftTurnId: string, rightTurnId: string): Promise<-1 | 0 | 1 | null>;
  readTurnOutput(userTurnId: string): Promise<SessionEntry[]>;
  acceptUserTurn(
    entry: SessionTurn
  ): Promise<{ readonly turnId: string; readonly active: boolean }>;
  lookupUserTurn(
    entry: SessionTurn
  ): Promise<
    | { readonly status: 'accepted'; readonly turnId: string; readonly active: boolean }
    | { readonly status: 'unobserved' }
  >;
  replaceTurn(turnId: string, turn: SessionTurn): Promise<void>;
  respondPermission(
    requestId: string,
    outcome: PermissionOutcome,
    options?: { readonly turnId?: string }
  ): Promise<boolean>;
  sync(options?: { readonly pullOnly?: boolean; readonly timeoutMs?: number }): Promise<boolean>;
  syncState(): Promise<RoostHistorySyncState>;
  observe(
    listener: (change: SessionDataChange) => void,
    onInvalidated?: () => void
  ): {
    readonly ready: Promise<void>;
    close(): void;
  };
}

/** Whether main's native engine host supports Roost streams for this workspace. */
export async function isRendererNativeRoostSupported(workspaceId: string): Promise<boolean> {
  if (typeof window === 'undefined' || !window.ipc?.nativeWorkspaceMeta) return false;
  const api = getIpcServices()?.nativeWorkspaceMeta;
  if (!api) return false;
  return await api.roostSupported({ workspaceId });
}

function rethrowRendererRoostError(error: unknown): never {
  const message = String((error as Error | undefined)?.message ?? error);
  if (message.includes('native_roost_conflict')) {
    throw new StoreError('conflict', message);
  }
  if (message.includes('native_roost_transport_unavailable')) {
    throw new RoostCloudHistoryTransportError({ cause: error });
  }
  throw error;
}

const ROOST_READ_TURNS_CHUNK = 256;

/**
 * A remote Roost Session history port for this renderer, backed by Electron Main's
 * local `loro-repo-rs` host process. No browser IndexedDB replica or JS crypto.
 */
export function createRendererNativeRoostPort(
  workspaceId: string,
  sessionId: SessionId
): RendererNativeRoostPort {
  const api = getIpcServices()?.nativeWorkspaceMeta;
  if (!api) throw new Error('native_meta_ipc_unavailable');
  return {
    readPage: async (input) => {
      const limit = Number.isFinite(input.limit)
        ? Math.max(1, Math.min(Math.trunc(input.limit), SESSION_HISTORY_READ_MAX_PAGE))
        : SESSION_HISTORY_READ_MAX_PAGE;
      try {
        return await api.roostReadPage({
          workspaceId,
          sessionId,
          direction: input.direction,
          ...(input.cursor ? { cursor: input.cursor } : {}),
          limit,
        });
      } catch (error) {
        rethrowRendererRoostError(error);
      }
    },
    readTurns: async (turnIds) => {
      if (turnIds.length === 0) return [];
      try {
        if (turnIds.length <= ROOST_READ_TURNS_CHUNK) {
          return await api.roostReadTurns({ workspaceId, sessionId, turnIds: [...turnIds] });
        }
        const out: SessionTurnRead[] = [];
        for (let offset = 0; offset < turnIds.length; offset += ROOST_READ_TURNS_CHUNK) {
          const chunk = await api.roostReadTurns({
            workspaceId,
            sessionId,
            turnIds: turnIds.slice(offset, offset + ROOST_READ_TURNS_CHUNK),
          });
          out.push(...chunk);
        }
        return out;
      } catch (error) {
        rethrowRendererRoostError(error);
      }
    },
    readSnapshot: async () => {
      try {
        return await api.roostReadSnapshot({ workspaceId, sessionId });
      } catch (error) {
        rethrowRendererRoostError(error);
      }
    },
    readMetadata: async () => {
      try {
        return await api.roostReadMetadata({ workspaceId, sessionId });
      } catch (error) {
        rethrowRendererRoostError(error);
      }
    },
    count: async () => {
      try {
        return await api.roostCount({ workspaceId, sessionId });
      } catch (error) {
        rethrowRendererRoostError(error);
      }
    },
    compareTurnOrder: async (leftTurnId, rightTurnId) => {
      try {
        return await api.roostCompareTurnOrder({ workspaceId, sessionId, leftTurnId, rightTurnId });
      } catch (error) {
        rethrowRendererRoostError(error);
      }
    },
    readTurnOutput: async (userTurnId) => {
      try {
        return await api.roostReadTurnOutput({ workspaceId, sessionId, userTurnId });
      } catch (error) {
        rethrowRendererRoostError(error);
      }
    },
    acceptUserTurn: async (entry) => {
      try {
        return await api.roostAcceptUserTurn({
          workspaceId,
          sessionId,
          entry: entry as unknown as Record<string, unknown>,
        });
      } catch (error) {
        rethrowRendererRoostError(error);
      }
    },
    lookupUserTurn: async (entry) => {
      try {
        return await api.roostLookupUserTurn({
          workspaceId,
          sessionId,
          entry: entry as unknown as Record<string, unknown>,
        });
      } catch (error) {
        rethrowRendererRoostError(error);
      }
    },
    replaceTurn: async (turnId, turn) => {
      try {
        await api.roostReplaceTurn({
          workspaceId,
          sessionId,
          turnId,
          turn: turn as unknown as Record<string, unknown>,
        });
      } catch (error) {
        rethrowRendererRoostError(error);
      }
    },
    respondPermission: async (requestId, outcome, options) => {
      try {
        return await api.roostRespondPermission({
          workspaceId,
          sessionId,
          requestId,
          outcome: outcome as unknown as Record<string, unknown>,
          ...(options?.turnId ? { turnId: options.turnId } : {}),
        });
      } catch (error) {
        rethrowRendererRoostError(error);
      }
    },
    sync: async (options) => {
      try {
        return await api.roostSync({
          workspaceId,
          sessionId,
          ...(options?.pullOnly !== undefined ? { pullOnly: options.pullOnly } : {}),
          ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        });
      } catch (error) {
        rethrowRendererRoostError(error);
      }
    },
    syncState: async () => {
      try {
        return await api.roostSyncState({ workspaceId, sessionId });
      } catch (error) {
        rethrowRendererRoostError(error);
      }
    },
    observe(listener, onInvalidated) {
      const observationId = crypto.randomUUID();
      let closed = false;
      let established = false;
      let invalidatedBeforeReady = false;
      let readySettled = false;
      let resolveReady!: () => void;
      let rejectReady!: (error: unknown) => void;
      const ready = new Promise<void>((resolve, reject) => {
        resolveReady = () => {
          if (readySettled) return;
          readySettled = true;
          resolve();
        };
        rejectReady = (error) => {
          if (readySettled) return;
          readySettled = true;
          reject(error);
        };
      });
      const stop = onIpcEvent(NATIVE_ROOST_CHANNEL, (event) => {
        if (closed || event.observationId !== observationId) return;
        if (event.invalidated) {
          closed = true;
          stop();
          if (established) onInvalidated?.();
          else invalidatedBeforeReady = true;
          return;
        }
        listener(event.change);
      });
      void api.roostObserve({ workspaceId, sessionId, observationId }).then(
        () => {
          if (invalidatedBeforeReady) {
            invalidatedBeforeReady = false;
            if (!readySettled) {
              void ready.catch(() => {});
              rejectReady(new Error('native_roost_observation_invalidated'));
            }
            onInvalidated?.();
            return;
          }
          if (closed) {
            void api.release({ observationId }).catch(() => {});
            if (!readySettled) {
              void ready.catch(() => {});
              rejectReady(new Error('native_roost_observation_closed'));
            }
            return;
          }
          established = true;
          resolveReady();
        },
        (error) => {
          closed = true;
          invalidatedBeforeReady = false;
          stop();
          rejectReady(error);
        }
      );
      return {
        ready,
        close() {
          invalidatedBeforeReady = false;
          if (!readySettled) {
            void ready.catch(() => {});
            rejectReady(new Error('native_roost_observation_closed'));
          }
          if (closed) return;
          closed = true;
          stop();
          void api.release({ observationId }).catch(() => {});
        },
      };
    },
  };
}

/**
 * An encrypted workspace's legacy replica on the native engine: what it holds
 * beyond what its remote confirmed (written offline, or refused) is replayed
 * through main as this window's ordinary writes, checked by main's Session write
 * rules and signed by the desktop's writer, so other devices receive it once the
 * engine uploads. Main never imports the replica itself. Progress lives in the
 * engine's migrations room, so a write-back resets it; one window replays a
 * replica at a time. While items are deferred and the window is open, it runs
 * again once the content remote replicates, or after a bounded backoff.
 */
const legacyUseKey = (replicaName: string) => `lody.native-backlog.legacy-used.${replicaName}`;

/**
 * Records that this window runs `replicaName` on the legacy path, before it can
 * write. The next replay on the engine reads the whole replica again instead of
 * trusting a "done" from before those writes.
 */
export function markLegacyReplicaUse(replicaName: string) {
  try {
    globalThis.localStorage?.setItem(legacyUseKey(replicaName), String(Date.now()));
  } catch {
    // Storage unavailable: nothing to record, and nothing will read it.
  }
}

const readLegacyUse = (replicaName: string) => {
  try {
    return globalThis.localStorage?.getItem(legacyUseKey(replicaName)) ?? null;
  } catch {
    return null;
  }
};

export async function replayRendererLegacyBacklog(input: {
  workspaceId: string;
  replicaName: string;
  bucketId: () => string | undefined;
  gatewayOrigins: readonly string[];
  storage: StorageAdapter;
  docCursors: Parameters<typeof legacyConfirmedVersions>[0]['docCursors'];
  meta: IncrementalExternalMetadataAdapter<JsonObject>;
  /** Replica documents the engine owns here (Today pages only once it routes them). */
  isReplicaDoc?: (docId: string) => boolean;
  signal: AbortSignal;
  onRound?: (replay: LegacyBacklogReplay) => void;
}) {
  const api = getIpcServices()?.nativeWorkspaceMeta;
  if (!api) throw new Error('native_meta_ipc_unavailable');
  const { workspaceId, storage, signal } = input;
  const source = formatRendererSource(input.replicaName);
  const legacyUse = readLegacyUse(input.replicaName);
  let restart = legacyUse !== null;
  const once = async (scope?: LegacyBacklogScope) => {
    const settled = await api.beginLegacyBacklog({
      workspaceId,
      source,
      ...(restart ? { restart: true } : {}),
    });
    if (!settled) return undefined;
    restart = false;
    try {
      return await replayLegacyBacklog({
        storage,
        confirmed: legacyConfirmedVersions({
          workspaceId,
          bucketId: input.bucketId,
          storage,
          docCursors: input.docCursors,
          docStreamUrls: async (docId) => (await storage.docCursorIndex?.load(docId)) ?? [],
          gatewayOrigins: () => input.gatewayOrigins,
        }),
        progress: {
          settled: new Set(settled),
          settle: (key, outcome) => api.settleLegacyBacklog({ workspaceId, source, key, outcome }),
        },
        ownsFlock: (id) => isNativeFlockDocId(workspaceId, id),
        isSessionDoc: isNativeSessionDocId,
        isReplicaDoc: input.isReplicaDoc ?? isNativeReplicaDocId,
        ...(scope ? { scope } : {}),
        ports: {
          commitMeta: (command) => input.meta.commit(command),
          commitFlock: (flockDocId, bundle) =>
            api.commitFlockDoc({ workspaceId, flockDocId, payloads: [bundle] }),
          commitReplicaDoc: (docId, update) =>
            api.commitDoc({ workspaceId, docId, updates: [update] }),
          sessionPort: (docId) => createRendererRemoteSessionPort(workspaceId, docId),
          sessionVersion: (docId) => api.sessionVersion({ workspaceId, docId }),
        },
      });
    } finally {
      await api.endLegacyBacklog({ workspaceId, source }).catch(() => {});
    }
  };
  const done = await replayLegacyBacklogUntilDone({
    round: once,
    waitForRemote: (timeoutMs) => api.waitForContentRemote({ workspaceId, timeoutMs }),
    signal,
    ...(input.onRound ? { onRound: input.onRound } : {}),
  });
  // Cleared only if no window used the replica on the legacy path meanwhile.
  if (done && !done.deferred.length && !restart && readLegacyUse(input.replicaName) === legacyUse)
    globalThis.localStorage?.removeItem(legacyUseKey(input.replicaName));
  return done;
}
