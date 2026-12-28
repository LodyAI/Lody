import {
  Flock as FlockClass,
  type Flock,
  type VersionVector as FlockVersionVector,
} from '@loro-dev/flock-wasm';
import { LoroDoc, VersionVector } from 'loro-crdt';
import type { ExternalMetadataCommand, JsonObject, StorageAdapter } from 'loro-repo';
import {
  createRemoteHistoryCommands,
  type RemoteSessionDocPort,
} from './session-data/remote-document';
import type { WorkspaceId } from './ids';
import { createLoroStreamUrl, getLoroMetaStreamId } from './loro-streams-routing';
import { isNativeShortcutDocId, isNativeShortcutFlockDocId } from './native-workspace-meta-ipc';

/** A Streams cursor store, as loro-repo's replica loads hand one out. */
type RemoteCursorStore = Awaited<
  ReturnType<NonNullable<StorageAdapter['loadMetaReplica']>>
>['checkpointStore'];

/** A remote's confirmed version of one stream: Loro or Flock clocks by peer. */
export type ConfirmedVersion = Record<string, unknown>;

/**
 * What a legacy replica's remote confirmed, room by room, read from the replica's
 * own cursors (each stream's `serverLowerBoundVersion`). Undefined means the
 * replica never synced that stream, so all of it is unconfirmed.
 *
 * Document cursors are device-wide and found by `docStreamUrls`. Meta and named
 * Flock cursors are bound to the replica's bytes (`loadMetaReplica` /
 * `loadFlockDocReplica`) and looked up by full stream URL, under every gateway
 * origin configured (`gatewayOrigins`) or named by the replica's document cursors.
 */
export class LegacyConfirmationUnavailableError extends Error {
  override readonly name = 'LegacyConfirmationUnavailableError';
  constructor() {
    super('legacy_confirmation_unavailable');
  }
}

/** The replica's remote is not known yet, so nothing can be confirmed: try again later. */
export const isLegacyConfirmationUnavailable = (error: unknown) =>
  (error as { name?: unknown } | null)?.name === 'LegacyConfirmationUnavailableError';

/**
 * A replica that cannot be imported on this start: its writer's keys are not
 * installed yet or the writer is not bound for sealing (`read-only` / `retired`),
 * and the engine refuses an unbound local write.
 */
export class NativeMigrationDeferredError extends Error {
  override readonly name = 'NativeMigrationDeferredError';
  constructor(readonly reason: 'keys_not_installed' | 'writer_not_bound') {
    super(`native_migration_deferred: ${reason}`);
  }
}

/** This start stays on the legacy path and the next one migrates, for either cause. */
export const isNativeMigrationDeferred = (error: unknown) =>
  isLegacyConfirmationUnavailable(error) ||
  (error as { name?: unknown } | null)?.name === 'NativeMigrationDeferredError';

export function legacyConfirmedVersions(input: {
  workspaceId: string;
  /**
   * The content bucket the replica synced with, read at each lookup: it is often
   * unknown when the workspace opens. Undefined throws
   * `LegacyConfirmationUnavailableError` rather than treating the replica as unsynced.
   */
  bucketId: () => string | undefined;
  storage: StorageAdapter;
  docCursors: RemoteCursorStore;
  /** Stream URLs this replica recorded for a document (any gateway or alias). */
  docStreamUrls(docId: string): Promise<readonly string[]>;
  /** Gateway base URLs the replica may have synced with, read at the first lookup. */
  gatewayOrigins?: () => readonly string[];
}) {
  const ws = input.workspaceId as WorkspaceId;
  const bucket = () => {
    const id = input.bucketId();
    if (!id) throw new LegacyConfirmationUnavailableError();
    return id;
  };
  let origins: Promise<string[]> | undefined;
  const knownOrigins = () =>
    (origins ??= (async () => {
      const found = new Set<string>();
      for (const base of input.gatewayOrigins?.() ?? [])
        try {
          found.add(new URL(base).origin);
        } catch {}
      search: for (const docId of (await input.storage.inventory?.())?.docIds ?? [])
        for (const url of await input.docStreamUrls(docId)) {
          try {
            found.add(new URL(url).origin);
            break search;
          } catch {}
        }
      return [...found];
    })());
  const latest = async (store: RemoteCursorStore, urls: readonly string[]) => {
    let best: { updatedAtMs: number; version: ConfirmedVersion } | undefined;
    for (const url of urls) {
      const cursor = await store.load(url);
      if (cursor && (!best || cursor.updatedAtMs > best.updatedAtMs))
        best = { updatedAtMs: cursor.updatedAtMs, version: cursor.serverLowerBoundVersion };
    }
    return best?.version;
  };
  const replica = async (
    load: (() => Promise<{ flock: Flock; checkpointStore: RemoteCursorStore }>) | undefined,
    /** A store without replica checkpoints holds no progress: all of it is unconfirmed. */
    plain: () => Promise<Flock | undefined>,
    streamId: string
  ) => {
    if (!load) {
      const flock = await plain();
      return flock ? { flock, confirmed: undefined } : undefined;
    }
    const bucketId = bucket();
    const loaded = await load();
    const urls = (await knownOrigins()).map((baseUrl) =>
      createLoroStreamUrl({ bucketId, baseUrl, streamId })
    );
    return { flock: loaded.flock, confirmed: await latest(loaded.checkpointStore, urls) };
  };
  return {
    /** Whether the bucket is known now, so every lookup can answer. */
    known: () => !!input.bucketId(),
    doc: async (docId: string) => {
      bucket();
      return latest(input.docCursors, await input.docStreamUrls(docId));
    },
    meta: () =>
      replica(
        input.storage.loadMetaReplica?.bind(input.storage),
        () => input.storage.loadMeta(),
        getLoroMetaStreamId(ws)
      ),
    flock: (flockDocId: string) => {
      const load = input.storage.loadFlockDocReplica?.bind(input.storage);
      return replica(
        load && (() => load(flockDocId)),
        async () => input.storage.loadFlockDoc?.(flockDocId),
        flockDocId
      );
    },
  };
}

/** Flock state beyond `confirmed`, as an export bundle; all of it when never confirmed. */
export const unconfirmedFlock = (flock: Flock, confirmed: ConfirmedVersion | undefined) =>
  confirmed ? flock.exportJson(confirmed as FlockVersionVector) : flock.exportJson();

/** Loro operations beyond `confirmed`, as one update; all of them when never confirmed. */
export const unconfirmedDoc = (doc: LoroDoc, confirmed: ConfirmedVersion | undefined) =>
  doc.export({
    mode: 'update',
    ...(confirmed
      ? {
          from: VersionVector.parseJSON(
            new Map(Object.entries(confirmed) as [`${number}`, number][])
          ),
        }
      : {}),
  });

/** The document as the remote confirmed it: `doc` checked out at `confirmed`. */
export const confirmedDoc = (doc: LoroDoc, confirmed: ConfirmedVersion | undefined) => {
  if (!confirmed) return new LoroDoc();
  const vv = VersionVector.parseJSON(new Map(Object.entries(confirmed) as [`${number}`, number][]));
  return doc.forkAt(doc.vvToFrontiers(vv));
};

/** Whether `confirmed` covers every operation `version` holds (both peer → counter). */
const covers = (
  version: ReadonlyMap<string, number> | Readonly<Record<string, number>>,
  confirmed: ConfirmedVersion | undefined
) =>
  !!confirmed &&
  [...(version instanceof Map ? version : Object.entries(version))].every(([peer, counter]) => {
    const known = confirmed[peer];
    return typeof known === 'number' && known >= counter;
  });

/** Where a replayed write goes: the same paths, checks and writer as a live write. */
export interface LegacyBacklogPorts {
  commitMeta(command: ExternalMetadataCommand<JsonObject>): Promise<unknown>;
  commitFlock(flockDocId: string, bundle: Uint8Array): Promise<void>;
  /** A replica document (Schedule, Preview comment): raw Loro updates. */
  commitReplicaDoc(docId: string, update: Uint8Array): Promise<void>;
  /** A Session document: checked patches only. */
  sessionPort(docId: string): RemoteSessionDocPort;
  /** A bounded pull of a Session from its remote: whether it completed, and the engine's version. */
  sessionVersion(docId: string): Promise<{
    pulled: boolean;
    version: Readonly<Record<string, number>>;
    /** Workspace Meta marks the Session deleted. */
    deleted?: boolean;
  }>;
  /** Checks whether an external session history backend (such as native Roost) holds `turnId`. */
  hasTurn?(docId: string, turnId: string): Promise<boolean | undefined>;
}

/** Items already replayed or refused for good, keyed per item; kept by the engine. */
export interface LegacyBacklogProgress {
  readonly settled: ReadonlySet<string>;
  settle(key: string, outcome: 'written' | 'refused' | 'skipped'): Promise<void>;
}

export interface LegacyBacklogReplay {
  written: number;
  /** Refused for good (main's checks, a deleted Session): recorded, never retried. */
  refused: { key: string; reason: string }[];
  /** Not yet possible (offline, the engine behind the confirmed version): retried later. */
  deferred: string[];
  /** Changes to existing turns other than a permission answer: left as they are. */
  unrecognized: string[];
}

/**
 * A refusal no later attempt can change: main's Session or patch rules, an
 * invalid write, a refused metadata command, or a Session deleted meanwhile.
 * Anything else (host handoff, a host still starting or stopping, a writer
 * lock, a closed connection, an error never seen before) is retried.
 */
export const isPermanentReplayRefusal = (error: unknown) => {
  const name = (error as { name?: unknown } | null)?.name;
  if (name === 'HistoryWriteError') return true;
  const message = String((error as { message?: unknown } | null)?.message ?? error);
  if (
    /ENGINE_STARTING|ENGINE_STOPPING|native_roost_pull_incomplete|native_roost_meta_unpulled|e2ee_upgrade_required|native_access_lost/.test(
      message
    )
  )
    return false;
  if (name === 'ExternalMetadataNotCommittedError')
    return !/disconnected|conflict|handoff|busy|timed? ?out/i.test(message);
  return /native_doc_patch_denied|native_doc_write_denied|native_doc_read_denied|native_meta_scope_denied|native_doc_deleted|session_deleted|session_delete_denied|room_deleted/.test(
    message
  );
};

type Item = { id?: unknown; userTurnId?: unknown; items?: unknown };
const list = (value: unknown) => (Array.isArray(value) ? (value as Item[]) : []);
const idOf = (item: Item | undefined) => (typeof item?.id === 'string' ? item.id : undefined);

/** Every turn id the engine holds, read by pages of ids only. */
async function engineTurnIds(port: RemoteSessionDocPort) {
  const found = new Set<string>();
  for (let end: number | undefined; ;) {
    const page = await port.readListFields(
      end === undefined ? -1024 : Math.max(0, end - 1024),
      end,
      [{ path: ['id'] }]
    );
    for (const row of page.rows) if (typeof row?.[0] === 'string') found.add(row[0]);
    if (page.start === 0) return found;
    end = page.start;
  }
}

/** Permission answers set in `local` and still open in `base`, by request id. */
function newPermissionAnswers(base: Item, local: Item) {
  const outcomes = (turn: Item) => {
    const found = new Map<string, unknown>();
    for (const item of list(turn.items) as Record<string, unknown>[]) {
      const request = item?.permissionRequest as Record<string, unknown> | undefined;
      if (item?.type === 'tool_call' && typeof request?.requestId === 'string')
        found.set(request.requestId, request.outcome);
    }
    return found;
  };
  const before = outcomes(base);
  return [...outcomes(local)].filter(
    ([requestId, outcome]) => outcome !== undefined && before.get(requestId) === undefined
  );
}

/** Settled once a run defers nothing: later runs read no document until a write-back resets it. */
export const LEGACY_BACKLOG_DONE = 'replica-done';

/** The part of a replica a run covers: all of it, or what an earlier run deferred. */
export interface LegacyBacklogScope {
  readonly meta: boolean;
  readonly flocks: ReadonlySet<string>;
  readonly docs: ReadonlySet<string>;
  readonly roostAll?: boolean;
  readonly roostSessions?: ReadonlySet<string>;
}

/** Which slice of the Loro replica a `replayLegacyBacklog` call executes. */
export type LegacyBacklogPhase = 'all' | 'non-session' | 'sessions';

/** The scope of a retry: the rooms behind `deferred` keys (`kind:id[:item]`). */
export function deferredScope(deferred: readonly string[]): LegacyBacklogScope {
  const flocks = new Set<string>();
  const docs = new Set<string>();
  const roostSessions = new Set<string>();
  let meta = false;
  let roostAll = false;
  for (const key of deferred) {
    if (key === 'roost-lock' || key === 'roost-restart') {
      roostAll = true;
      continue;
    }
    const at = key.indexOf(':');
    if (at < 0) continue;
    const kind = key.slice(0, at);
    const rest = key.slice(at + 1);
    if (kind === 'meta' || kind === 'meta-flock') meta = true;
    else if (kind === 'flock') flocks.add(rest);
    else if (kind === 'doc' || kind === 'session') docs.add(rest);
    else if (
      kind === 'roost-lock' ||
      kind === 'roost-restart' ||
      kind === 'roost-bucket' ||
      kind === 'roost-unsupported'
    )
      roostAll = true;
    else if (kind === 'roost-session') roostSessions.add(rest);
    else if (kind === 'roost-turn')
      roostSessions.add(rest.includes(':') ? rest.slice(0, rest.indexOf(':')) : rest);
    else docs.add(rest.includes(':') ? rest.slice(0, rest.indexOf(':')) : rest);
  }
  return {
    meta,
    flocks,
    docs,
    ...(roostAll ? { roostAll: true } : {}),
    ...(roostSessions.size ? { roostSessions } : {}),
  };
}

/**
 * Replays what a legacy replica holds beyond what its remote confirmed as
 * ordinary writes, so another device receives it once the engine uploads:
 *
 * - Meta rows as metadata commands, named Flocks and replica documents as their
 *   usual commits.
 * - A Session only once the engine holds at least what the legacy remote
 *   confirmed, so a turn lands after the history it followed: new turns, new
 *   permission answers on existing turns, receipts, and queued inputs that have
 *   not become turns. Other changes to existing turns are left alone and counted.
 *
 * Each item is replayed, refused for good, or deferred on its own; `progress`
 * records the first two, so a later run sends nothing twice.
 */
export async function replayLegacyBacklog(input: {
  storage: StorageAdapter;
  confirmed: ReturnType<typeof legacyConfirmedVersions>;
  ports: LegacyBacklogPorts;
  progress: LegacyBacklogProgress;
  ownsFlock(flockDocId: string): boolean;
  isSessionDoc(docId: string): boolean;
  isReplicaDoc(docId: string): boolean;
  /** Absent: the whole replica. */
  scope?: LegacyBacklogScope;
  /** Absent or `'all'`: replays Meta, Flocks, non-Session docs, and Session docs. */
  phase?: LegacyBacklogPhase;
  /** Whether to settle `LEGACY_BACKLOG_DONE` when nothing deferred. Defaults to `phase === 'all'`. */
  settleDone?: boolean;
  /** Session document ids to defer immediately without querying version or writing. */
  deferSessionDocIds?: ReadonlySet<string>;
  /** Defers every unconfirmed Session document in this pass. */
  deferAllSessions?: boolean;
  /** Stops remaining work without settling `LEGACY_BACKLOG_DONE` once aborted. */
  signal?: AbortSignal;
}): Promise<LegacyBacklogReplay> {
  const { storage, confirmed, ports, progress, scope, signal } = input;
  const phase = input.phase ?? 'all';
  const runNonSession = phase === 'all' || phase === 'non-session';
  const runSessions = phase === 'all' || phase === 'sessions';
  const settleDone = input.settleDone ?? phase === 'all';
  const result: LegacyBacklogReplay = { written: 0, refused: [], deferred: [], unrecognized: [] };
  if (signal?.aborted || progress.settled.has(LEGACY_BACKLOG_DONE)) return result;
  /** Runs one item unless settled; a transient failure defers it, any other refuses it. */
  const item = async (key: string, write: () => Promise<'written' | 'skipped'>) => {
    if (signal?.aborted || progress.settled.has(key)) return;
    try {
      const outcome = await write();
      if (signal?.aborted) return;
      if (outcome === 'written') result.written += 1;
      await progress.settle(key, outcome);
    } catch (error) {
      if (signal?.aborted) return;
      if (!isPermanentReplayRefusal(error)) {
        result.deferred.push(key);
        return;
      }
      result.refused.push({
        key,
        reason: String((error as Error)?.message ?? error).slice(0, 200),
      });
      await progress.settle(key, 'refused').catch(() => {});
    }
  };

  const meta = runNonSession && (!scope || scope.meta) ? await confirmed.meta() : undefined;
  if (signal?.aborted) return result;
  if (meta) {
    const delta = new FlockClass();
    delta.importJson(unconfirmedFlock(meta.flock, meta.confirmed));
    const docs = new Map<string, { exists?: boolean; patch: JsonObject }>();
    const flocks = new Map<string, boolean>();
    const docOf = (id: string) => {
      let doc = docs.get(id);
      if (!doc) docs.set(id, (doc = { patch: {} }));
      return doc;
    };
    for (const row of delta.scan()) {
      const [family, id, field] = row.key;
      if (typeof id !== 'string') continue;
      if (family === 'e' && row.key.length === 2 && typeof row.value === 'boolean')
        docOf(id).exists = row.value;
      else if (family === 'm' && typeof field === 'string' && row.value !== undefined)
        docOf(id).patch[field] = row.value as JsonObject[string];
      else if (family === 'ef' && row.key.length === 2 && typeof row.value === 'boolean')
        flocks.set(id, row.value);
    }
    for (const [docId, doc] of docs)
      await item(`meta:${docId}`, async () => {
        if (doc.exists === false) await ports.commitMeta({ kind: 'delete-doc', docId });
        else {
          if (doc.exists) await ports.commitMeta({ kind: 'ensure-doc', docId });
          if (signal?.aborted) return 'skipped';
          if (Object.keys(doc.patch).length)
            await ports.commitMeta({ kind: 'upsert-doc', docId, patch: doc.patch });
        }
        return 'written';
      });
    for (const [flockDocId, exists] of flocks)
      await item(`meta-flock:${flockDocId}`, async () => {
        await ports.commitMeta({ kind: exists ? 'ensure-flock' : 'delete-flock', flockDocId });
        return 'written';
      });
  }

  if (signal?.aborted) return result;
  const inventory = await storage.inventory?.();
  if (signal?.aborted) return result;
  if (runNonSession) {
    for (const flockDocId of inventory?.flockDocIds ?? []) {
      if (signal?.aborted) return result;
      if (!input.ownsFlock(flockDocId) || (scope && !scope.flocks.has(flockDocId))) continue;
      await item(`flock:${flockDocId}`, async () => {
        const replica = await confirmed.flock(flockDocId);
        if (signal?.aborted || !replica) return 'skipped';
        const bundle = unconfirmedFlock(replica.flock, replica.confirmed);
        if (Object.keys(bundle.entries).length === 0) return 'skipped';
        await ports.commitFlock(flockDocId, new TextEncoder().encode(JSON.stringify(bundle)));
        return 'written';
      });
    }
  }

  for (const docId of inventory?.docIds ?? []) {
    if (signal?.aborted) return result;
    const session = input.isSessionDoc(docId);
    if (session && !runSessions) continue;
    if (!session && (!runNonSession || !input.isReplicaDoc(docId))) continue;
    if ((scope && !scope.docs.has(docId)) || progress.settled.has(`session:${docId}`)) continue;
    const doc = await storage.loadDoc(docId);
    if (signal?.aborted) return result;
    if (!doc) continue;
    const known = await confirmed.doc(docId);
    if (signal?.aborted) return result;
    if (covers(new Map(doc.oplogVersion().toJSON()), known)) continue;
    if (!session) {
      await item(`doc:${docId}`, async () => {
        await ports.commitReplicaDoc(docId, unconfirmedDoc(doc, known));
        return 'written';
      });
      continue;
    }
    if (input.deferAllSessions || input.deferSessionDocIds?.has(docId)) {
      result.deferred.push(`session:${docId}`);
      continue;
    }
    let engine: Awaited<ReturnType<LegacyBacklogPorts['sessionVersion']>> | undefined;
    try {
      engine = await ports.sessionVersion(docId);
    } catch {}
    if (signal?.aborted) return result;
    const confirmedPeers = new Map(
      Object.entries(known ?? {}).filter(
        (entry): entry is [string, number] => typeof entry[1] === 'number'
      )
    );
    if (engine?.pulled && (engine.deleted || (known && !Object.keys(engine.version).length))) {
      result.refused.push({ key: `session:${docId}`, reason: 'session_deleted' });
      await progress.settle(`session:${docId}`, 'refused').catch(() => {});
      continue;
    }
    if (!engine?.pulled || (known && !covers(confirmedPeers, engine.version as ConfirmedVersion))) {
      result.deferred.push(`session:${docId}`);
      continue;
    }
    const base = confirmedDoc(doc, known).toJSON() as Record<string, unknown>;
    const local = doc.toJSON() as Record<string, unknown>;
    const port = ports.sessionPort(docId);
    const commands = createRemoteHistoryCommands(port);
    const baseTurns = new Map(list(base.history).map((turn) => [idOf(turn), turn]));
    let present: Set<string> | undefined;
    const engineHas = async (turnId: string) => {
      if (ports.hasTurn) {
        const found = await ports.hasTurn(docId, turnId);
        if (found || signal?.aborted) return true;
      }
      return (present ??= await engineTurnIds(port)).has(turnId);
    };
    for (const turn of list(local.history)) {
      if (signal?.aborted) return result;
      const turnId = idOf(turn);
      if (!turnId) continue;
      const before = baseTurns.get(turnId);
      if (!before) {
        await item(`turn:${docId}:${turnId}`, async () => {
          if ((await engineHas(turnId)) || signal?.aborted) return 'skipped';
          await commands.appendTurn(turn as never);
          return 'written';
        });
        continue;
      }
      const answers = newPermissionAnswers(before, turn);
      for (const [requestId, outcome] of answers) {
        if (signal?.aborted) return result;
        await item(`permission:${docId}:${requestId}`, async () =>
          (await commands.respondPermission(requestId, outcome as never, { turnId }))
            ? 'written'
            : 'skipped'
        );
      }
      if (!answers.length && JSON.stringify(before) !== JSON.stringify(turn))
        result.unrecognized.push(`turn:${docId}:${turnId}`);
    }
    const baseReceipts = (base.humanInputReceipts ?? {}) as Record<string, unknown>;
    for (const [key, value] of Object.entries(
      (local.humanInputReceipts ?? {}) as Record<string, unknown>
    )) {
      if (signal?.aborted) return result;
      if (JSON.stringify(baseReceipts[key]) === JSON.stringify(value)) continue;
      await item(`receipt:${docId}:${key}`, async () => {
        const { roomTxId } = await port.readPathAt(['humanInputReceipts']);
        if (signal?.aborted) return 'skipped';
        await port.applyPatch([{ op: 'set', path: ['humanInputReceipts', key], value }], {
          mode: 'rebase',
          base_room_tx_id: roomTxId,
        });
        return 'written';
      });
    }
    const baseQueue = new Set(list(base.mq).map(idOf));
    for (const queued of list(local.mq)) {
      if (signal?.aborted) return result;
      const queuedId = idOf(queued);
      if (!queuedId || baseQueue.has(queuedId)) continue;
      await item(`queued:${docId}:${queuedId}`, async () => {
        const turnId = typeof queued.userTurnId === 'string' ? queued.userTurnId : queuedId;
        if ((await engineHas(turnId)) || (queuedId !== turnId && (await engineHas(queuedId))))
          return 'skipped';
        if (signal?.aborted) return 'skipped';
        const current = await port.readPathAt(['mq']);
        if (signal?.aborted) return 'skipped';
        if (list(current.value).some((entry) => idOf(entry) === queuedId)) return 'skipped';
        await port.applyPatch(
          [
            {
              op: 'arr_splice',
              path: ['mq'],
              at: list(current.value).length,
              del: 0,
              items: [queued],
            },
          ],
          { mode: 'rebase', base_room_tx_id: current.roomTxId }
        );
        return 'written';
      });
    }
  }
  if (settleDone && !signal?.aborted && !result.deferred.length)
    await progress.settle(LEGACY_BACKLOG_DONE, 'written');
  return result;
}

/**
 * Runs `round` until nothing is deferred or `signal` aborts. Between rounds it
 * waits for the content remote when it is not replicating yet (so a window opened
 * offline replays as soon as it is online), and otherwise backs off, bounded.
 */
export async function replayLegacyBacklogUntilDone(input: {
  /** The first round covers the whole replica; later ones what the previous round deferred. */
  round(scope?: LegacyBacklogScope): Promise<LegacyBacklogReplay | undefined>;
  /** Resolves true once the content remote replicates, false after `timeoutMs`. */
  waitForRemote(timeoutMs: number): Promise<boolean>;
  signal: AbortSignal;
  onRound?(replay: LegacyBacklogReplay): void;
  firstDelayMs?: number;
  maxDelayMs?: number;
}) {
  const { signal } = input;
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true });
    });
  const wait = (ms: number) => input.waitForRemote(ms).catch(() => false);
  let scope: LegacyBacklogScope | undefined;
  for (let delay = input.firstDelayMs ?? 2_000; !signal.aborted;) {
    const replay = await input.round(scope).catch((error: unknown) => {
      if (isLegacyConfirmationUnavailable(error)) return 'unavailable' as const;
      throw error;
    });
    if (replay !== 'unavailable') {
      if (replay) input.onRound?.(replay);
      if (!replay?.deferred.length || signal.aborted) return replay;
      scope = deferredScope(replay.deferred);
    }
    if (await wait(1)) await pause(delay);
    else await Promise.race([wait(delay), pause(delay)]);
    delay = Math.min(delay * 2, input.maxDelayMs ?? 5 * 60_000);
  }
  return undefined;
}

/**
 * Replays one member's legacy Prompt Shortcut store into the engine as ordinary
 * writes (specs/native-engine-cloud-e2ee.md, section 9): Flock rooms as bundles,
 * documents as their whole history. The store keeps no confirmed version the
 * engine could trust, and an operation the engine already holds merges as a
 * no-op, so all of it is replayed. Progress is the engine's, through `backlog`;
 * a write-back resets it, so edits made while the switch was off come along when
 * it is on again. The first round is awaited; what it defers keeps retrying in
 * the background until `signal` aborts.
 */
export async function replayLegacyShortcutStore(input: {
  workspaceId: string;
  storage: StorageAdapter;
  signal: AbortSignal;
  backlog: {
    /** The settled item keys, or null while another window replays this store. */
    begin(): Promise<readonly string[] | null>;
    settle(key: string, outcome: 'written' | 'refused' | 'skipped'): Promise<void>;
    end(): Promise<void>;
  };
  commitFlock(flockDocId: string, bundle: Uint8Array): Promise<void>;
  commitDoc(docId: string, update: Uint8Array): Promise<void>;
  waitForRemote(timeoutMs: number): Promise<boolean>;
}) {
  const { workspaceId, storage, backlog } = input;
  const confirmed: ReturnType<typeof legacyConfirmedVersions> = {
    known: () => true,
    doc: async () => undefined,
    meta: async () => undefined,
    flock: async (flockDocId: string) => {
      const flock = await storage.loadFlockDoc?.(flockDocId);
      return flock ? { flock, confirmed: undefined } : undefined;
    },
  };
  const unsupported = (): never => {
    throw new Error('native_meta_scope_denied');
  };
  const round = async (scope?: LegacyBacklogScope) => {
    const settled = await backlog.begin();
    if (!settled) return undefined;
    try {
      return await replayLegacyBacklog({
        storage,
        confirmed,
        progress: { settled: new Set(settled), settle: backlog.settle },
        ownsFlock: (id) => isNativeShortcutFlockDocId(workspaceId, id),
        isSessionDoc: () => false,
        isReplicaDoc: isNativeShortcutDocId,
        ...(scope ? { scope } : {}),
        ports: {
          commitMeta: unsupported,
          commitFlock: input.commitFlock,
          commitReplicaDoc: input.commitDoc,
          sessionPort: unsupported,
          sessionVersion: unsupported,
        },
      });
    } finally {
      await backlog.end().catch(() => {});
    }
  };
  const first = await round();
  if (first?.deferred.length)
    void replayLegacyBacklogUntilDone({
      round,
      waitForRemote: input.waitForRemote,
      signal: input.signal,
    }).catch(() => {});
  return first;
}
