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
 * origin the replica's document cursors name (a replica that never synced a
 * document has none, and its Meta and Flocks count as never confirmed).
 */
export function legacyConfirmedVersions(input: {
  workspaceId: string;
  bucketId: string;
  storage: StorageAdapter;
  docCursors: RemoteCursorStore;
  /** Stream URLs this replica recorded for a document (any gateway or alias). */
  docStreamUrls(docId: string): Promise<readonly string[]>;
}) {
  const ws = input.workspaceId as WorkspaceId;
  let origins: Promise<string[]> | undefined;
  const knownOrigins = () =>
    (origins ??= (async () => {
      // One gateway origin is enough: cursor lookups resolve its shard aliases.
      for (const docId of (await input.storage.inventory?.())?.docIds ?? [])
        for (const url of await input.docStreamUrls(docId)) {
          try {
            return [new URL(url).origin];
          } catch {}
        }
      return [];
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
    const loaded = await load();
    const urls = (await knownOrigins()).map((baseUrl) =>
      createLoroStreamUrl({ bucketId: input.bucketId, baseUrl, streamId })
    );
    return { flock: loaded.flock, confirmed: await latest(loaded.checkpointStore, urls) };
  };
  return {
    doc: async (docId: string) => latest(input.docCursors, await input.docStreamUrls(docId)),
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

/** Whether `confirmed` already covers every operation `version` holds. */
const covers = (version: Map<string, number>, confirmed: ConfirmedVersion | undefined) =>
  !!confirmed &&
  [...version].every(([peer, counter]) => {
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
}

export interface LegacyBacklogReplay {
  metaCommands: number;
  flocks: number;
  replicaDocs: number;
  turns: number;
  receipts: number;
  queued: number;
}

type HistoryItem = { id?: unknown };
const ids = (list: unknown) =>
  new Set(
    (Array.isArray(list) ? (list as HistoryItem[]) : [])
      .map((item) => item?.id)
      .filter((id): id is string => typeof id === 'string')
  );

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

/**
 * Replays what a legacy replica holds beyond what its remote confirmed as
 * ordinary writes, so another device receives it once the engine uploads: Meta
 * rows as metadata commands, named Flocks and replica documents as their usual
 * commits, and a Session's new or changed turns, receipts and queued inputs as
 * checked patches. Each write is checked and signed exactly as a live write of
 * the same process. Turns and queued inputs are matched by id, so a replay
 * that runs again adds nothing.
 */
export async function replayLegacyBacklog(input: {
  storage: StorageAdapter;
  confirmed: ReturnType<typeof legacyConfirmedVersions>;
  ports: LegacyBacklogPorts;
  ownsFlock(flockDocId: string): boolean;
  isSessionDoc(docId: string): boolean;
  isReplicaDoc(docId: string): boolean;
}): Promise<LegacyBacklogReplay> {
  const { storage, confirmed, ports } = input;
  const result: LegacyBacklogReplay = {
    metaCommands: 0,
    flocks: 0,
    replicaDocs: 0,
    turns: 0,
    receipts: 0,
    queued: 0,
  };
  const commit = async (command: ExternalMetadataCommand<JsonObject>) => {
    await ports.commitMeta(command);
    result.metaCommands += 1;
  };

  const meta = await confirmed.meta();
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
    for (const [docId, doc] of docs) {
      if (doc.exists === false) {
        await commit({ kind: 'delete-doc', docId });
        continue;
      }
      if (doc.exists) await commit({ kind: 'ensure-doc', docId });
      if (Object.keys(doc.patch).length)
        await commit({ kind: 'upsert-doc', docId, patch: doc.patch });
    }
    for (const [flockDocId, exists] of flocks)
      await commit({ kind: exists ? 'ensure-flock' : 'delete-flock', flockDocId });
  }

  const inventory = await storage.inventory?.();
  for (const flockDocId of inventory?.flockDocIds ?? []) {
    if (!input.ownsFlock(flockDocId)) continue;
    const replica = await confirmed.flock(flockDocId);
    if (!replica) continue;
    const bundle = unconfirmedFlock(replica.flock, replica.confirmed);
    if (Object.keys(bundle.entries).length === 0) continue;
    await ports.commitFlock(flockDocId, new TextEncoder().encode(JSON.stringify(bundle)));
    result.flocks += 1;
  }

  for (const docId of inventory?.docIds ?? []) {
    const session = input.isSessionDoc(docId);
    if (!session && !input.isReplicaDoc(docId)) continue;
    const doc = await storage.loadDoc(docId);
    if (!doc) continue;
    const known = await confirmed.doc(docId);
    if (covers(new Map(doc.oplogVersion().toJSON()), known)) continue;
    if (!session) {
      await ports.commitReplicaDoc(docId, unconfirmedDoc(doc, known));
      result.replicaDocs += 1;
      continue;
    }
    const base = confirmedDoc(doc, known).toJSON() as Record<string, unknown>;
    const local = doc.toJSON() as Record<string, unknown>;
    const port = input.ports.sessionPort(docId);
    const commands = createRemoteHistoryCommands(port);
    const baseTurns = new Map(
      (Array.isArray(base.history) ? (base.history as HistoryItem[]) : []).map((turn) => [
        turn.id,
        turn,
      ])
    );
    const present = await engineTurnIds(port);
    for (const turn of Array.isArray(local.history) ? (local.history as HistoryItem[]) : []) {
      if (typeof turn.id !== 'string') continue;
      const before = baseTurns.get(turn.id);
      if (!before && !present.has(turn.id)) {
        await commands.appendTurn(turn as never);
        result.turns += 1;
      } else if (before && JSON.stringify(before) !== JSON.stringify(turn)) {
        await commands.replaceTurn(turn.id, turn as never);
        result.turns += 1;
      }
    }
    const baseReceipts = (base.humanInputReceipts ?? {}) as Record<string, unknown>;
    for (const [key, value] of Object.entries(
      (local.humanInputReceipts ?? {}) as Record<string, unknown>
    )) {
      if (JSON.stringify(baseReceipts[key]) === JSON.stringify(value)) continue;
      const { roomTxId } = await port.readPathAt(['humanInputReceipts']);
      await port.applyPatch([{ op: 'set', path: ['humanInputReceipts', key], value }], {
        mode: 'rebase',
        base_room_tx_id: roomTxId,
      });
      result.receipts += 1;
    }
    const baseQueue = ids(base.mq);
    for (const item of Array.isArray(local.mq) ? (local.mq as HistoryItem[]) : []) {
      if (typeof item?.id !== 'string' || baseQueue.has(item.id)) continue;
      const current = await port.readPathAt(['mq']);
      if (ids(current.value).has(item.id)) continue;
      const length = Array.isArray(current.value) ? current.value.length : 0;
      await port.applyPatch(
        [{ op: 'arr_splice', path: ['mq'], at: length, del: 0, items: [item] }],
        { mode: 'rebase', base_room_tx_id: current.roomTxId }
      );
      result.queued += 1;
    }
  }
  return result;
}
