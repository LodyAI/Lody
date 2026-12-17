import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { RepoRpcError, type RepoClient, type RoomKey } from '@loro-dev/loro-repo-client';
import { z } from 'zod';
import {
  isNativeShortcutDocId,
  isNativeShortcutFlockDocId,
  shortcutLedgerUserId,
} from '../native-workspace-meta-ipc';
import { MIGRATIONS_ROOM, nativeRepoDataDir, nativeRoomEncryption } from './native-repo';
import { createDocRoom } from './native-docs';

/**
 * Prompt Shortcuts on the native engine live in a renderer's store when the
 * switch is off, which the daemon cannot write. Write-back therefore leaves one
 * handoff file per member and workspace; that member's renderer merges it into
 * its store once, and main removes it. Format and lifecycle:
 * `.agents/docs/native-workspace-meta.md#prompt-shortcuts`.
 */

const REGISTRY = 'shortcut-room';
const PAGE = { maxRows: 4096, maxBytes: 1024 * 1024 };
const MAX_ROOMS = 4096;

const Base64 = z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/);
const Id = z.string().min(1).max(512);
export const NativeShortcutHandoffSchema = z
  .object({
    v: z.literal(1),
    workspaceId: Id,
    userId: Id,
    flocks: z.array(z.object({ id: Id, file: Base64 }).strict()).max(MAX_ROOMS),
    docs: z.array(z.object({ id: Id, snapshot: Base64 }).strict()).max(MAX_ROOMS),
  })
  .strict();
export type NativeShortcutHandoff = z.infer<typeof NativeShortcutHandoffSchema>;

/** Beside the engine's data directory; present only where the engine ran. */
export const nativeShortcutHandoffDir = (platform: 'local' | 'cloud') =>
  join(dirname(nativeRepoDataDir(platform)), 'shortcut-handoff');

const fileFor = (dir: string, workspaceId: string, userId: string) =>
  join(
    dir,
    `${createHash('sha256').update(`${workspaceId}\0${userId}`).digest('hex').slice(0, 40)}.json`
  );
const digestOf = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

const recorded = new WeakMap<RepoClient, Set<string>>();
/**
 * Creates a Shortcut room if needed and records it in the engine-local
 * migrations room, so a write-back can find every room a renderer touched: the
 * engine has no room listing. A first write (a replayed legacy store) may come
 * before any window opened the room.
 */
export async function recordNativeShortcutRoom(
  client: RepoClient,
  namespace: string,
  { kind, id }: RoomKey
) {
  const room: RoomKey = { kind, id };
  let seen = recorded.get(client);
  if (!seen) recorded.set(client, (seen = new Set()));
  const key = `${namespace}\0${room.kind}\0${room.id}`;
  if (seen.has(key)) return;
  if (room.kind === 'loro_doc') await createDocRoom(client, namespace, room.id);
  else await client.createRoom(namespace, room, nativeRoomEncryption(client, namespace));
  await client.createRoom(namespace, MIGRATIONS_ROOM, 'plaintext');
  await client.flockBatch(namespace, MIGRATIONS_ROOM, [
    { op: 'put', key: [REGISTRY, room.kind, room.id], value: true },
  ]);
  seen.add(key);
}

/** After `clearMigrationMarkers`, rooms must be recorded again on their next open. */
export function forgetRecordedShortcutRooms(client: RepoClient, namespace: string) {
  const seen = recorded.get(client);
  if (!seen) return;
  for (const key of [...seen]) if (key.startsWith(`${namespace}\0`)) seen.delete(key);
}

/** Shortcut rooms recorded in a namespace, bounded. */
export async function listNativeShortcutRooms(client: RepoClient, namespace: string) {
  await client.createRoom(namespace, MIGRATIONS_ROOM, 'plaintext');
  const rooms: RoomKey[] = [];
  let start: (string | number)[] | undefined;
  for (;;) {
    const page = await client.flockScanPage(
      namespace,
      MIGRATIONS_ROOM,
      { prefix: [REGISTRY], ...(start ? { start: { bound: 'exclusive', key: start } } : {}) },
      PAGE
    );
    for (const entry of page.entries) {
      const [, kind, id] = entry.key;
      if (entry.deleted || typeof id !== 'string') continue;
      if (kind === 'flock' && isNativeShortcutFlockDocId(namespace, id))
        rooms.push({ kind: 'flock', id });
      else if (kind === 'loro_doc' && isNativeShortcutDocId(id))
        rooms.push({ kind: 'loro_doc', id });
      if (rooms.length >= MAX_ROOMS) return rooms;
    }
    if (page.eof) return rooms;
    const last = page.entries.at(-1);
    if (!last) throw new Error('native_repo_page_without_progress');
    start = last.key as (string | number)[];
  }
}

/**
 * Writes one handoff per member that has an outbox ledger: the shared index and
 * bodies, every working copy, and that member's ledger. Returns the members.
 * Each file replaces the previous one atomically; owner-only permissions.
 */
export async function writeNativeShortcutHandoffs(
  client: RepoClient,
  namespace: string,
  dir: string
): Promise<string[]> {
  const rooms = await listNativeShortcutRooms(client, namespace);
  if (!rooms.length) return [];
  const missing = (error: unknown) => {
    if (error instanceof RepoRpcError && error.code === 'room_not_found') return undefined;
    throw error;
  };
  const shared: { id: string; file: string }[] = [];
  const ledgers = new Map<string, { id: string; file: string }>();
  const docs: { id: string; snapshot: string }[] = [];
  for (const room of rooms) {
    if (room.kind === 'flock') {
      const exported = await client.exportFlockRaw(namespace, room).catch(missing);
      if (!exported) continue;
      const entry = { id: room.id, file: Buffer.from(exported.bytes).toString('base64') };
      const user = shortcutLedgerUserId(namespace, room.id);
      if (user === undefined) shared.push(entry);
      else ledgers.set(user, entry);
    } else {
      const exported = await client.exportLoroRaw(namespace, room).catch(missing);
      if (exported)
        docs.push({ id: room.id, snapshot: Buffer.from(exported.bytes).toString('base64') });
    }
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  for (const [userId, ledger] of ledgers) {
    const handoff: NativeShortcutHandoff = {
      v: 1,
      workspaceId: namespace,
      userId,
      flocks: [...shared, ledger],
      docs,
    };
    const path = fileFor(dir, namespace, userId);
    const temporary = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(handoff), { mode: 0o600 });
    await rename(temporary, path);
  }
  return [...ledgers.keys()];
}

/** A member's handoff and the digest its acknowledgement must name; null when absent. */
export async function readNativeShortcutHandoff(dir: string, workspaceId: string, userId: string) {
  let bytes: Buffer;
  try {
    bytes = await readFile(fileFor(dir, workspaceId, userId));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const handoff = NativeShortcutHandoffSchema.parse(JSON.parse(bytes.toString('utf8')));
  if (handoff.workspaceId !== workspaceId || handoff.userId !== userId)
    throw new Error('native_shortcut_handoff_mismatch');
  return {
    digest: digestOf(bytes),
    flocks: handoff.flocks.map(({ id, file }) => ({ id, file: Buffer.from(file, 'base64') })),
    docs: handoff.docs.map(({ id, snapshot }) => ({ id, snapshot: Buffer.from(snapshot, 'base64') })),
  };
}

/** Removes the handoff only if it is still the one that was merged. */
export async function removeNativeShortcutHandoff(
  dir: string,
  workspaceId: string,
  userId: string,
  digest: string
): Promise<boolean> {
  const path = fileFor(dir, workspaceId, userId);
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  if (digestOf(bytes) !== digest) return false;
  await rm(path, { force: true });
  return true;
}
