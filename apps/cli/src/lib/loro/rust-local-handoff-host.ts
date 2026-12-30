import Database from 'better-sqlite3';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import { acquireLocalWriterSharedLock } from '../local-writer-lock';
import { z } from 'zod';
import { META_ROOM } from '@loro-dev/loro-repo-client';
import { ensureEngineHost } from '@loro-dev/loro-repo-client/node';
import { LoroDoc } from 'loro-crdt';
import { Flock } from '@loro-dev/flock-wasm';
import {
  getMachineFlockDocId,
  type MachineId,
  getSessionRoomId,
  parseLoroSessionHistoryStreamId,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import {
  isNativeDocId,
  isNativeFlockDocId,
  isNativeShortcutDocId,
  isNativeShortcutFlockDocId,
} from '@lody/shared/native-workspace-meta-ipc';
import { mergeRustRoostIntoLegacy } from '@/session/roost-native-migration';
import { defaultRoostDatabasePath } from '@/session/roost-node-session';
import {
  ownsRustLocalWorkspace,
  rustNamespaceFile,
  rustNamespaceHead,
  rustSnapshot,
} from './rust-local-handoff';
import { createCliSqliteRepoStore, type CliSqliteRepoStore } from './sqlite-repo-store';

// The source index is read only. The matching SDK decodes the room payloads,
// and the legacy storage adapter owns every write to repo.sqlite3.
const roomKind = { doc: 1, flock: 2, meta: 3, roost: 4 };

// Keep the good sessions available without claiming that the snapshot is fully applied.
// The common path merges the binary Flock directly. Only a failed room requires filtering.
function visibleMeta(bytes: Uint8Array, blocked: ReadonlySet<string>): Flock {
  const meta = Flock.strictFromFile(bytes);
  if (!blocked.size) return meta;
  const bundle = meta.exportJson();
  for (const key of Object.keys(bundle.entries)) {
    const parts: unknown = JSON.parse(key);
    if (!Array.isArray(parts)) throw new Error('Malformed workspace Meta key');
    const [kind, room] = parts;
    if (typeof room !== 'string' || !blocked.has(room)) continue;
    // Even a damaged local body must never suppress its deletion.
    if ((kind === 'e' || kind === 'ef') && bundle.entries[key]?.d !== true) continue;
    delete bundle.entries[key];
  }
  const filtered = new Flock();
  filtered.importJson(bundle);
  return filtered;
}

async function mergeDoc(
  storage: CliSqliteRepoStore['storageAdapter'],
  docId: string,
  bytes: Uint8Array
) {
  const previous = await storage.loadDoc(docId);
  const doc = previous ?? new LoroDoc();
  try {
    const result = doc.import(bytes);
    if (result.pending?.size) throw new Error('Incomplete Rust document');
    if (!previous || result.success.size) {
      await storage.save({
        type: 'doc-snapshot',
        docId,
        snapshot: previous ? doc.export({ mode: 'snapshot' }) : bytes,
      });
    }
  } finally {
    doc.free();
  }
}

async function mergeFlock(
  storage: CliSqliteRepoStore['storageAdapter'],
  flockDocId: string,
  bytes: Uint8Array
) {
  const incoming = Flock.strictFromFile(bytes);
  const previous = await storage.loadFlockDoc?.(flockDocId);
  // The pinned adapter appends snapshots to existing Flocks as updates.
  // A partial handoff must not append the same healthy file on every retry.
  if (previous && !Object.keys(incoming.exportJson(previous.version()).entries).length) return;
  await storage.save({ type: 'flock-doc-snapshot', flockDocId, snapshot: bytes });
}

/** Dedicated one-shot host. Never open the live Rust engine or native-repo/v1. */
export async function mergeRustSnapshot(
  input: unknown,
  addon: Parameters<typeof ensureEngineHost>[0]['addon']
): Promise<void> {
  const snapshot = rustSnapshot.parse(input);
  if (!(await ownsRustLocalWorkspace(snapshot))) throw new Error('Local workspace owner changed');
  // A killed daemon must not release the writer guard under a still-running child.
  const guard = acquireLocalWriterSharedLock(getLodyDataDir('local'));
  try {
    await mergeOwnedSnapshot(snapshot, addon);
  } finally {
    guard.close();
  }
}

async function mergeOwnedSnapshot(
  snapshot: z.infer<typeof rustSnapshot>,
  addon: Parameters<typeof ensureEngineHost>[0]['addon']
) {
  const { directory, since } = snapshot;
  const workspaceId = snapshot.workspaceId as WorkspaceId;
  const index = new Database(rustNamespaceFile(directory, workspaceId), {
    readonly: true,
    fileMustExist: true,
  });
  try {
    const head = rustNamespaceHead(index);
    if (head.epoch !== snapshot.source.epoch || head.tx !== snapshot.source.tx) {
      throw new Error('Rust local workspace changed during handoff');
    }
    if (index.prepare('SELECT 1 FROM v2_rooms WHERE encryption <> 0 LIMIT 1').get()) {
      throw new Error('Rust local workspace contains encrypted rooms');
    }
    // Never load the full catalog into memory or open placeholder rooms.
    function* changed(kind: keyof typeof roomKind): Iterable<string> {
      const rooms = index
        .prepare(
          'SELECT room_id FROM v2_rooms WHERE room_kind = ? AND head_tx_id > ? ORDER BY room_id'
        )
        .pluck();
      for (const id of rooms.iterate(roomKind[kind], since)) yield z.string().parse(id);
    }
    const blocked = new Set<string>();
    const samples: string[] = [];
    let failures = 0;
    function failed(room: string, cause: unknown) {
      blocked.add(room);
      failures++;
      if (samples.length < 5) {
        samples.push(room + ' (' + (cause instanceof Error ? cause.name : 'unknown') + ')');
      }
    }
    function* histories(): Iterable<string> {
      for (const id of changed('roost')) {
        if (id.startsWith(workspaceId + ':sh:')) yield id;
      }
    }
    const host = await ensureEngineHost({
      addon,
      dataDir: directory,
      takeover: false,
      exitOnStall: true,
      clientOptions: { autoReconnect: false },
    });
    try {
      if (host.role !== 'host') throw new Error('Rust snapshot is already in use');
      const { client } = host;
      const store = await createCliSqliteRepoStore(workspaceId);
      try {
        const storage = store.storageAdapter;
        for (const docId of changed('doc')) {
          if (!isNativeDocId(docId) || isNativeShortcutDocId(docId)) continue;
          try {
            const { bytes } = await client.exportLoroRaw(workspaceId, {
              kind: 'loro_doc',
              id: docId,
            });
            await mergeDoc(storage, docId, bytes);
          } catch (error) {
            failed(docId, error);
          }
        }
        const confirmedHistory = new Set<SessionId>();
        await mergeRustRoostIntoLegacy({
          client,
          workspaceId,
          roostDbPath: defaultRoostDatabasePath(),
          streamIds: histories(),
          onStreamError(id, error) {
            const sessionId = id.slice(workspaceId.length + 4).split(':', 1)[0];
            if (!sessionId) throw error;
            failed(getSessionRoomId(sessionId as SessionId), error);
          },
          onHistory(id) {
            const stream = parseLoroSessionHistoryStreamId(id);
            if (stream?.workspaceId === workspaceId) confirmedHistory.add(stream.sessionId);
          },
        });
        for (const flockDocId of changed('flock')) {
          if (
            !isNativeFlockDocId(workspaceId, flockDocId) ||
            isNativeShortcutFlockDocId(workspaceId, flockDocId)
          )
            continue;
          try {
            const { bytes } = await client.exportFlockRaw(workspaceId, {
              kind: 'flock',
              id: flockDocId,
            });
            await mergeFlock(storage, flockDocId, bytes);
          } catch (error) {
            // No new sessions can safely refer to an unmerged machine/project catalogue.
            if (flockDocId === getMachineFlockDocId(workspaceId, snapshot.machineId as MachineId))
              throw error;
            failed(flockDocId, error);
          }
        }
        // A newly visible Session must already have its history and project.
        for (const id of changed('meta')) {
          if (id !== META_ROOM.id) throw new Error('Unexpected Rust workspace Meta room');
          const { bytes } = await client.exportFlockRaw(workspaceId, META_ROOM);
          const meta = visibleMeta(bytes, blocked);
          const previous = await storage.loadMeta();
          if (previous) meta.strictImportFile(previous.exportFile());
          // Rust's SQLite inbox can own a Roost history without an explicit
          // backend. Node's history reader needs that field to admit a read.
          // Never infer it from an empty placeholder, a tombstone or a foreign stream.
          for (const sessionId of confirmedHistory) {
            const room = getSessionRoomId(sessionId);
            if (blocked.has(room)) continue;
            const key = ['m', room, 'historyBackend'];
            if (
              meta.get(['e', room]) === true &&
              meta.get(['m', room, 'id']) === sessionId &&
              meta.get(['m', room, 'machineId']) === snapshot.machineId &&
              meta.get(['m', room, 'userId']) === snapshot.userId &&
              !meta.getEntry(key)
            ) {
              // Flock's existing per-entry metadata lets the owner distinguish
              // this read hint from an intentional backend selection.
              await meta.putWithMeta(key, 'roost', { metadata: { lodyLocalHistoryHint: true } });
            }
          }
          await storage.save({ type: 'meta-snapshot', snapshot: meta.strictExportFile() });
        }
        if (failures)
          throw new Error(
            'Rust workspace handoff incomplete (' + failures + '): ' + samples.join(', ')
          );
      } finally {
        store.sqliteStore.close();
      }
    } finally {
      await host.close();
    }
  } finally {
    index.close();
  }
}
