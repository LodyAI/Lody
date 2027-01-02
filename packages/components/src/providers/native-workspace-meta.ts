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
  SESSION_DOC_PREFIX,
  SESSION_HISTORY_READ_MAX_PAGE,
  type PermissionOutcome,
  type RoostHistorySyncState,
  type SessionId,
  type WorkspaceId,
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
  LEGACY_BACKLOG_DONE,
  legacyConfirmedVersions,
  replayLegacyBacklog,
  replayLegacyBacklogUntilDone,
  type LegacyBacklogPorts,
  type LegacyBacklogProgress,
  type LegacyBacklogReplay,
  type LegacyBacklogScope,
} from '@lody/shared/native-legacy-backlog';
import { replayLegacyRoostBacklog } from './native-roost-legacy-backlog';
import {
  getIpcServices,
  hasNativeWorkspaceMetaBridge,
  onIpcEvent,
} from '@/lib/electron-ipc-client';
import {
  RemoteWriteConflictError,
  RemoteWriteIndeterminateError,
  type HistoryAction,
  type RemoteSessionDocPort,
  type SessionActionResult,
  type SessionDataChange,
  type SessionEntry,
  type SessionHistoryDirectoryPage,
  type SessionHistoryMetadata,
  type SessionTurn,
  type SessionTurnRead,
} from '@lody/shared/session-data';

/** A receipt's revision normally arrives before the IPC reply; bound the gap. */
const RECEIPT_VISIBILITY_MS = 10_000;
const REOPEN_RETRY_BASE_MS = 250;
const REOPEN_RETRY_MAX_MS = 8_000;
const PERMANENT_REOPEN_ERROR_RE =
  /(?:^|[^a-z0-9])(?:forbidden|denied|revoked|wiped|not_member|account_mismatch)(?:$|[^a-z0-9])/i;
const MAX_RENDERER_SOURCE_BODY = 128;
const RENDERER_SOURCE_HASH_PREFIX = 60;

function isPermanentReopenError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return PERMANENT_REOPEN_ERROR_RE.test(message);
}

type ObservationId = ReturnType<typeof crypto.randomUUID>;

interface ObservationReopener {
  invalidate(): void;
  dispose(): void;
}

function createObservationReopener(options: {
  getObservationId: () => ObservationId;
  setObservationId: (observationId: ObservationId) => void;
  isClosed: () => boolean;
  stopPermanent: () => void;
  release: (observationId: ObservationId) => Promise<unknown>;
  reopen: (observationId: ObservationId) => Promise<unknown>;
}): ObservationReopener {
  let reopening = false;
  let reopenEpoch = 0;
  let retryAttempt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const runAttempt = (expectedEpoch: number, staleObservationId: ObservationId | null) => {
    if (options.isClosed() || expectedEpoch !== reopenEpoch) {
      reopening = false;
      return;
    }
    const nextObservationId = crypto.randomUUID();
    options.setObservationId(nextObservationId);
    const releaseStale =
      staleObservationId === null
        ? Promise.resolve()
        : Promise.resolve()
            .then(() => options.release(staleObservationId))
            .catch(() => {});
    void releaseStale
      .then(() => {
        if (options.isClosed()) {
          reopening = false;
          return;
        }
        if (expectedEpoch !== reopenEpoch) {
          runAttempt(reopenEpoch, null);
          return;
        }
        return Promise.resolve()
          .then(() => options.reopen(nextObservationId))
          .then(
            () => {
              if (options.isClosed()) {
                reopening = false;
                void Promise.resolve()
                  .then(() => options.release(nextObservationId))
                  .catch(() => {});
                return;
              }
              if (expectedEpoch !== reopenEpoch) {
                runAttempt(reopenEpoch, nextObservationId);
                return;
              }
              retryAttempt = 0;
              reopening = false;
            },
            (error: unknown) => {
              if (options.isClosed()) {
                reopening = false;
                return;
              }
              if (expectedEpoch !== reopenEpoch) {
                runAttempt(reopenEpoch, nextObservationId);
                return;
              }
              if (isPermanentReopenError(error)) {
                reopening = false;
                options.stopPermanent();
                return;
              }
              const delayMs = Math.min(
                REOPEN_RETRY_MAX_MS,
                REOPEN_RETRY_BASE_MS * 2 ** Math.min(retryAttempt, 5)
              );
              retryAttempt += 1;
              clearRetryTimer();
              retryTimer = setTimeout(() => {
                retryTimer = null;
                if (options.isClosed()) {
                  reopening = false;
                  return;
                }
                runAttempt(reopenEpoch, nextObservationId);
              }, delayMs);
            }
          );
      })
      .catch(() => {
        if (options.isClosed()) {
          reopening = false;
          return;
        }
        if (expectedEpoch !== reopenEpoch) {
          runAttempt(reopenEpoch, nextObservationId);
          return;
        }
        reopening = false;
      });
  };

  return {
    invalidate() {
      if (options.isClosed()) return;
      reopenEpoch += 1;
      if (reopening) {
        if (retryTimer !== null) {
          clearRetryTimer();
          runAttempt(reopenEpoch, options.getObservationId());
        }
        return;
      }
      reopening = true;
      runAttempt(reopenEpoch, options.getObservationId());
    },
    dispose() {
      reopenEpoch += 1;
      clearRetryTimer();
    },
  };
}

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
 * Formats a workspace-shared browser Roost IndexedDB name into a fixed-length
 * `RendererSource` (`/^renderer:[\w.-]{1,128}$/`), independent of per-window
 * Loro replica names so concurrent windows serialize on one claim key.
 */
export function formatRendererRoostSource(roostDbName: string): string {
  return `renderer:roost.${sha256Text(roostDbName)}`;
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
  if (!hasNativeWorkspaceMetaBridge()) return null;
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
      let currentObservationId = crypto.randomUUID();
      let snapshot: Uint8Array | undefined;
      let closed = false;
      let established = false;
      let invalidatedBeforeReady = false;
      let settled = false;
      let loaded!: () => void;
      let failed!: (error: unknown) => void;
      const firstSnapshot = new Promise<void>((resolve, reject) => {
        loaded = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        failed = (error) => {
          if (settled) return;
          settled = true;
          reject(error);
        };
      });
      const failFirstSnapshot = (error: unknown) => {
        if (!settled) {
          void firstSnapshot.catch(() => {});
          failed(error);
        }
      };
      let stop = () => {};
      const reopener = createObservationReopener({
        getObservationId: () => currentObservationId,
        setObservationId: (observationId) => {
          currentObservationId = observationId;
        },
        isClosed: () => closed,
        stopPermanent: () => {
          if (closed) return;
          closed = true;
          reopener.dispose();
          stop();
        },
        release: (observationId) => api.release({ observationId }),
        reopen: (observationId) => api.openFlockDoc({ workspaceId, flockDocId, observationId }),
      });
      stop = onIpcEvent(NATIVE_FLOCK_CHANNEL, ({ observationId: id, event }) => {
        if (closed || id !== currentObservationId) return;
        if (event.kind === 'invalidated') {
          if (!established) {
            closed = true;
            invalidatedBeforeReady = true;
            reopener.dispose();
            stop();
            failFirstSnapshot(new Error('native_flock_observation_invalidated'));
            return;
          }
          reopener.invalidate();
          return;
        }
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
        await api.openFlockDoc({ workspaceId, flockDocId, observationId: currentObservationId });
        if (invalidatedBeforeReady) {
          throw new Error('native_flock_observation_invalidated');
        }
        await firstSnapshot;
        if (invalidatedBeforeReady) {
          throw new Error('native_flock_observation_invalidated');
        }
        established = true;
      } catch (error) {
        closed = true;
        reopener.dispose();
        stop();
        throw error;
      }
      return {
        snapshot,
        close: async () => {
          if (closed) return;
          closed = true;
          reopener.dispose();
          stop();
          await api.release({ observationId: currentObservationId });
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
      let currentObservationId = crypto.randomUUID();
      let first: Uint8Array | undefined;
      let closed = false;
      let established = false;
      let invalidatedBeforeReady = false;
      let settled = false;
      let loaded!: () => void;
      let failed!: (error: unknown) => void;
      const firstSnapshot = new Promise<void>((resolve, reject) => {
        loaded = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        failed = (error) => {
          if (settled) return;
          settled = true;
          reject(error);
        };
      });
      const failFirstSnapshot = (error: unknown) => {
        if (!settled) {
          void firstSnapshot.catch(() => {});
          failed(error);
        }
      };
      let stop = () => {};
      const reopener = createObservationReopener({
        getObservationId: () => currentObservationId,
        setObservationId: (observationId) => {
          currentObservationId = observationId;
        },
        isClosed: () => closed,
        stopPermanent: () => {
          if (closed) return;
          closed = true;
          reopener.dispose();
          stop();
        },
        release: (observationId) => api.release({ observationId }),
        reopen: (observationId) => api.openDoc({ workspaceId, docId, observationId }),
      });
      stop = onIpcEvent(NATIVE_DOC_CHANNEL, ({ observationId: id, event }) => {
        if (closed || id !== currentObservationId) return;
        if (event.kind === 'invalidated') {
          if (!established) {
            closed = true;
            invalidatedBeforeReady = true;
            reopener.dispose();
            stop();
            failFirstSnapshot(new Error('native_doc_observation_invalidated'));
            return;
          }
          reopener.invalidate();
          return;
        }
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
          observationId: currentObservationId,
          ...(known ? { since: { ...known.version } } : {}),
        });
        if (invalidatedBeforeReady) {
          throw new Error('native_doc_observation_invalidated');
        }
        await firstSnapshot;
        if (invalidatedBeforeReady) {
          throw new Error('native_doc_observation_invalidated');
        }
        established = true;
      } catch (error) {
        closed = true;
        reopener.dispose();
        stop();
        throw error;
      }
      const close = async () => {
        if (closed) return;
        closed = true;
        reopener.dispose();
        stop();
        await api.release({ observationId: currentObservationId });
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
    readonly appendTurnId?: string;
  }): Promise<SessionHistoryDirectoryPage & { readonly appendTurn?: SessionTurn }>;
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
  applyHistoryAction?(action: HistoryAction): Promise<SessionActionResult>;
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
  if (!hasNativeWorkspaceMetaBridge()) return false;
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
          ...(input.appendTurnId ? { appendTurnId: input.appendTurnId } : {}),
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
    applyHistoryAction: async (action) => {
      try {
        return await api.roostApplyHistoryAction({
          workspaceId,
          sessionId,
          action: action as unknown as Record<string, unknown>,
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
const legacyRoostUseKey = (roostDbName: string) =>
  `lody.native-backlog.legacy-roost-used.${roostDbName}`;
let legacyRoostUseSeq = 0;
const legacyRoostUseInstance =
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10);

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

/**
 * Records that a window opened `roostDbName` on the legacy browser Roost path.
 * Shared across all windows of the workspace so a toggle-back from any window
 * restarts Roost replay when native mode is re-enabled.
 */
export function markLegacyRoostUse(roostDbName: string): void {
  try {
    legacyRoostUseSeq += 1;
    globalThis.localStorage?.setItem(
      legacyRoostUseKey(roostDbName),
      `${Date.now()}:${legacyRoostUseInstance}:${legacyRoostUseSeq}`
    );
  } catch {}
}

/** Reads the recorded legacy Roost usage token for `roostDbName`, if any. */
export function readLegacyRoostUse(roostDbName: string): string | null {
  try {
    return globalThis.localStorage?.getItem(legacyRoostUseKey(roostDbName)) ?? null;
  } catch {
    return null;
  }
}

/** Clears the legacy Roost usage token for `roostDbName`, optionally guarding against concurrent updates. */
export function clearLegacyRoostUse(roostDbName: string, expected?: string): void {
  try {
    if (expected !== undefined && readLegacyRoostUse(roostDbName) !== expected) return;
    globalThis.localStorage?.removeItem(legacyRoostUseKey(roostDbName));
  } catch {}
}

export async function replayRendererLegacyBacklog(input: {
  workspaceId: string;
  replicaName: string;
  roostDbName?: string;
  bucketId: () => string | undefined;
  gatewayOrigins: readonly string[];
  storage: StorageAdapter;
  docCursors: Parameters<typeof legacyConfirmedVersions>[0]['docCursors'];
  meta: IncrementalExternalMetadataAdapter<JsonObject>;
  /** Replica documents the engine owns here (Today pages only once it routes them). */
  isSessionDoc?: (docId: string) => boolean;
  isReplicaDoc?: (docId: string) => boolean;
  signal: AbortSignal;
  onRound?: (replay: LegacyBacklogReplay) => void;
  roostDatabaseExists?: (name: string) => Promise<boolean | undefined>;
}) {
  const api = getIpcServices()?.nativeWorkspaceMeta;
  if (!api) throw new Error('native_meta_ipc_unavailable');
  const { workspaceId, storage, signal } = input;
  const source = formatRendererSource(input.replicaName);
  const roostSource = input.roostDbName ? formatRendererRoostSource(input.roostDbName) : undefined;
  const legacyUse = readLegacyUse(input.replicaName);
  let restart = legacyUse !== null;

  const once = async (scope?: LegacyBacklogScope): Promise<LegacyBacklogReplay | undefined> => {
    if (signal.aborted) return undefined;
    const settled = await api.beginLegacyBacklog({
      workspaceId,
      source,
      ...(restart ? { restart: true } : {}),
    });
    if (!settled) return undefined;
    restart = false;
    const loroSettled = new Set(settled);
    const loroWasDone = loroSettled.has(LEGACY_BACKLOG_DONE);
    const loroProgress: LegacyBacklogProgress = {
      settled: loroSettled,
      settle: async (key, outcome) => {
        await api.settleLegacyBacklog({ workspaceId, source, key, outcome });
        loroSettled.add(key);
      },
    };
    const confirmed = legacyConfirmedVersions({
      workspaceId,
      bucketId: input.bucketId,
      storage,
      docCursors: input.docCursors,
      docStreamUrls: async (docId) => (await storage.docCursorIndex?.load(docId)) ?? [],
      gatewayOrigins: () => input.gatewayOrigins,
    });
    const roostPulledDocs = new Map<string, 'pulled' | 'non-roost'>();
    let roostSupportedPromise: Promise<boolean> | undefined;
    const checkRoostSupported = (): Promise<boolean> => {
      if (typeof api.roostSupported !== 'function') return Promise.resolve(false);
      if (!roostSupportedPromise) {
        const pending = api.roostSupported({ workspaceId }).catch((error) => {
          if (roostSupportedPromise === pending) roostSupportedPromise = undefined;
          throw error;
        });
        roostSupportedPromise = pending;
      }
      return roostSupportedPromise;
    };
    const ports: LegacyBacklogPorts = {
      commitMeta: (command) => input.meta.commit(command),
      commitFlock: (flockDocId, bundle) =>
        api.commitFlockDoc({ workspaceId, flockDocId, payloads: [bundle] }),
      commitReplicaDoc: (docId, update) => api.commitDoc({ workspaceId, docId, updates: [update] }),
      sessionPort: (docId) => createRendererRemoteSessionPort(workspaceId, docId),
      sessionVersion: (docId) => api.sessionVersion({ workspaceId, docId }),
      ...(typeof api.roostSync === 'function' && typeof api.roostReadTurns === 'function'
        ? {
            hasTurn: async (docId: string, turnId: string) => {
              if (signal.aborted || !isNativeSessionDocId(docId)) return undefined;
              let supported = false;
              try {
                supported = await checkRoostSupported();
              } catch {
                if (signal.aborted) return undefined;
                throw new Error('native_roost_pull_incomplete');
              }
              if (signal.aborted || !supported) return undefined;
              const cached = roostPulledDocs.get(docId);
              if (cached === 'non-roost') return undefined;
              const sessionId = docId.slice(SESSION_DOC_PREFIX.length) as SessionId;
              const port = createRendererNativeRoostPort(workspaceId, sessionId);
              if (cached !== 'pulled') {
                let pulled = false;
                try {
                  pulled = await port.sync({ pullOnly: true });
                } catch (error) {
                  if (signal.aborted) return undefined;
                  const message = String((error as Error | undefined)?.message ?? error);
                  if (message.includes('native_roost_session_mismatch')) {
                    roostPulledDocs.set(docId, 'non-roost');
                    return undefined;
                  }
                  throw new Error('native_roost_pull_incomplete');
                }
                if (signal.aborted) return undefined;
                if (!pulled) throw new Error('native_roost_pull_incomplete');
                roostPulledDocs.set(docId, 'pulled');
              }
              if (signal.aborted) return undefined;
              try {
                const [read] = await port.readTurns([turnId]);
                if (signal.aborted) return undefined;
                if (read?.state === 'unavailable') {
                  roostPulledDocs.delete(docId);
                  throw new Error('native_roost_pull_incomplete');
                }
                return read?.state === 'ready';
              } catch (error) {
                if (signal.aborted) return undefined;
                const message = String((error as Error | undefined)?.message ?? error);
                if (message.includes('native_roost_session_mismatch')) {
                  roostPulledDocs.set(docId, 'non-roost');
                  return undefined;
                }
                roostPulledDocs.delete(docId);
                throw new Error('native_roost_pull_incomplete');
              }
            },
          }
        : {}),
    };

    try {
      if (signal.aborted) return undefined;
      const phase1 = await replayLegacyBacklog({
        storage,
        confirmed,
        progress: loroProgress,
        ownsFlock: (id) => isNativeFlockDocId(workspaceId, id),
        isSessionDoc: input.isSessionDoc ?? isNativeSessionDocId,
        isReplicaDoc: input.isReplicaDoc ?? isNativeReplicaDocId,
        ...(scope ? { scope } : {}),
        phase: 'non-session',
        settleDone: false,
        signal,
        ports,
      });
      if (signal.aborted) return undefined;

      const deferredMetaDocs = new Set<string>();
      for (const key of phase1.deferred) {
        if (key.startsWith('meta:')) {
          deferredMetaDocs.add(key.slice('meta:'.length));
        }
      }

      let phase2: LegacyBacklogReplay = {
        written: 0,
        refused: [],
        deferred: [],
        unrecognized: [],
      };
      let roostLockDeferred = false;
      let roostGloballyDeferred = false;
      const deferredSessionDocIds = new Set<string>();
      for (const docId of deferredMetaDocs) {
        if (isNativeSessionDocId(docId)) deferredSessionDocIds.add(docId);
      }
      const currentRoostUse = input.roostDbName ? readLegacyRoostUse(input.roostDbName) : null;
      const shouldRestartRoost = currentRoostUse !== null;
      const shouldRunRoost =
        Boolean(input.roostDbName && roostSource) &&
        (shouldRestartRoost ||
          !scope ||
          Boolean(scope.roostAll) ||
          Boolean(scope.roostSessions?.size));

      if (shouldRunRoost && input.roostDbName && roostSource) {
        const roostDbName = input.roostDbName;
        const roostSettledList = await api.beginLegacyBacklog({
          workspaceId,
          source: roostSource,
          ...(shouldRestartRoost ? { restart: true } : {}),
        });
        if (roostSettledList === null) {
          if (signal.aborted) return undefined;
          roostLockDeferred = true;
          roostGloballyDeferred = true;
          phase2.deferred.push('roost-lock');
        } else {
          if (currentRoostUse !== null) {
            clearLegacyRoostUse(roostDbName, currentRoostUse);
          }
          const roostSettled = new Set(roostSettledList);
          const roostProgress: LegacyBacklogProgress = {
            settled: roostSettled,
            settle: async (key, outcome) => {
              await api.settleLegacyBacklog({ workspaceId, source: roostSource, key, outcome });
              roostSettled.add(key);
            },
          };
          try {
            if (signal.aborted) return undefined;
            phase2 = await replayLegacyRoostBacklog({
              workspaceId: workspaceId as WorkspaceId,
              dbName: roostDbName,
              bucketId: input.bucketId,
              progress: roostProgress,
              roostSupported: () => checkRoostSupported(),
              isSessionDoc: input.isSessionDoc ?? isNativeSessionDocId,
              roostPort: (sessionId) => createRendererNativeRoostPort(workspaceId, sessionId),
              sessionVersion: (docId) => api.sessionVersion({ workspaceId, docId }),
              ...(deferredMetaDocs.size ? { deferredMetaDocs } : {}),
              ...(input.roostDatabaseExists ? { databaseExists: input.roostDatabaseExists } : {}),
              signal,
              canSettleDone: () => !signal.aborted && readLegacyRoostUse(roostDbName) === null,
            });
          } finally {
            await api.endLegacyBacklog({ workspaceId, source: roostSource }).catch(() => {});
          }
          if (signal.aborted) return undefined;
          for (const key of phase2.deferred) {
            if (
              key === 'roost-lock' ||
              key === 'roost-restart' ||
              key.startsWith('roost-bucket:') ||
              key.startsWith('roost-unsupported:')
            ) {
              roostGloballyDeferred = true;
            } else if (key.startsWith('roost-session:')) {
              deferredSessionDocIds.add(
                `${SESSION_DOC_PREFIX}${key.slice('roost-session:'.length)}`
              );
            } else if (key.startsWith('roost-turn:')) {
              const rest = key.slice('roost-turn:'.length);
              const sep = rest.indexOf(':');
              const sessionId = sep >= 0 ? rest.slice(0, sep) : rest;
              if (sessionId) deferredSessionDocIds.add(`${SESSION_DOC_PREFIX}${sessionId}`);
            }
          }
        }
      }

      if (signal.aborted) return undefined;
      const phase3 = await replayLegacyBacklog({
        storage,
        confirmed,
        progress: loroProgress,
        ownsFlock: (id) => isNativeFlockDocId(workspaceId, id),
        isSessionDoc: input.isSessionDoc ?? isNativeSessionDocId,
        isReplicaDoc: input.isReplicaDoc ?? isNativeReplicaDocId,
        ...(scope ? { scope } : {}),
        phase: 'sessions',
        settleDone: false,
        ...(roostLockDeferred || roostGloballyDeferred ? { deferAllSessions: true } : {}),
        ...(deferredSessionDocIds.size ? { deferSessionDocIds: deferredSessionDocIds } : {}),
        signal,
        ports,
      });
      if (signal.aborted) return undefined;

      const loroDeferredCount = phase1.deferred.length + phase3.deferred.length;
      if (loroDeferredCount === 0 && !loroWasDone && !loroSettled.has(LEGACY_BACKLOG_DONE)) {
        await loroProgress.settle(LEGACY_BACKLOG_DONE, 'written');
      }
      if (
        !signal.aborted &&
        loroDeferredCount === 0 &&
        !restart &&
        legacyUse !== null &&
        readLegacyUse(input.replicaName) === legacyUse
      ) {
        globalThis.localStorage?.removeItem(legacyUseKey(input.replicaName));
      }

      return {
        written: phase1.written + phase2.written + phase3.written,
        refused: [...phase1.refused, ...phase2.refused, ...phase3.refused],
        deferred: [...phase1.deferred, ...phase2.deferred, ...phase3.deferred],
        unrecognized: [...phase1.unrecognized, ...phase2.unrecognized, ...phase3.unrecognized],
      };
    } finally {
      await api.endLegacyBacklog({ workspaceId, source }).catch(() => {});
    }
  };
  return await replayLegacyBacklogUntilDone({
    round: once,
    waitForRemote: (timeoutMs) => api.waitForContentRemote({ workspaceId, timeoutMs }),
    signal,
    ...(input.onRound ? { onRound: input.onRound } : {}),
  });
}
