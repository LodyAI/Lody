import { lstat, mkdir, mkdtemp, opendir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { z } from 'zod';
import {
  getMachineFlockDocId,
  getMachineRoomId,
  type MachineId,
  type WorkspaceId,
} from '@lody/shared';
import {
  getLodyDataDir,
  getLoroRepoStorageBaseDir,
  isNativeWorkspaceMetaEnabled,
} from '@lody/shared/node/installation-profile';
import { getLocalWorkspaceCatalogPath } from '@lody/shared/node/local-workspace-catalog';
import { getCliPlatformKind, getLocalIdentityPath, LOCAL_WORKSPACE_SLUG } from '@/lib/cli-platform';
import { atomicJson } from '@/lib/fs-atomic';
import { defaultRoostDatabasePath } from '@/session/roost-node-session';

const DEFAULT_HANDOFF_TIMEOUT_MS = 60_000;
const SQLITE_BUSY_TIMEOUT_MS = 1_000;
const BACKUP_PAGES_PER_STEP = 100;
const NATIVE_WRITE_BACK_MARKER = 'native-meta-published';

const ownerSchema = z.object({
  workspaceId: z.string().regex(/^lw_[a-f0-9]{32}$/),
  userId: z.string().regex(/^local:[a-f0-9]{32}$/),
  machineId: z
    .string()
    .min(1)
    .refine((value) => value.trim() === value),
});
const identity = z.object({ userId: z.string() });
const machine = z.object({ machineId: z.string() });
const workspace = z.object({ workspaceId: z.string() });
const workspaceList = z.object({ version: z.literal(1), workspaces: z.array(workspace) });
const workspaceMoveSchema = z.object({ state: z.enum(['copying', 'moved']) });
const ownerAccess = z.object({ ownerUserId: z.string(), verifiedAt: z.string().min(1) });
const catalogRow = workspace.extend({
  slug: z.string().nullable(),
  role: z.string(),
  state: z.string(),
  remoteMissingAt: z.unknown().optional(),
  accessSnapshot: z.unknown().optional(),
  memberAccessSnapshots: z.unknown().optional(),
  contentMode: z.string().optional(),
  genesisHash: z.string().optional(),
  machine: machine.optional(),
});
const catalog = z.object({
  version: z.literal(1),
  identity,
  machine,
  workspaces: z.array(catalogRow),
});
const version = z.object({
  schema: z.literal(1),
  epoch: z.number().int().positive(),
  tx: z.number().int().nonnegative(),
});
const receipt = ownerSchema.extend({
  version: z.literal(1),
  source: version,
  sourceFile: z.string().min(1).optional(),
  repo: z.string(),
  roost: z.string().nullable(),
});
export const rustSnapshot = ownerSchema.extend({
  directory: z.string().min(1),
  since: z.number().int().nonnegative(),
  source: version,
});

export class RustLocalHandoffTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RustLocalHandoffTimeoutError';
  }
}

export interface RustLocalHandoffMergeContext {
  readonly remainingMs: number;
  readonly signal?: AbortSignal;
}

export interface RustLocalHandoffOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
}

const missing = (error: unknown) =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';

async function readOptionalRegularJson(
  file: string
): Promise<{ readonly ok: true; readonly value: unknown } | { readonly ok: false }> {
  try {
    if (!(await lstat(file)).isFile()) return { ok: false };
    return { ok: true, value: JSON.parse(await readFile(file, 'utf8')) as unknown };
  } catch (error) {
    return missing(error) ? { ok: true, value: undefined } : { ok: false };
  }
}

// Mirror the Rust selector's workspace-specific binding check. A machine-wide
// .e2ee-invalid marker alone says nothing about this plaintext local workspace.
async function excludesEncryptedBinding(dataDir: string, workspaceId: string): Promise<boolean> {
  const root = path.join(dataDir, 'e2ee');
  try {
    if (!(await lstat(root)).isDirectory()) return false;
    for await (const account of await opendir(root)) {
      if (account.isFile()) continue;
      if (!account.isDirectory()) return false;
      try {
        await lstat(path.join(root, account.name, workspaceId, 'binding.json'));
        return false;
      } catch (error) {
        if (!missing(error)) return false;
      }
    }
    return true;
  } catch (error) {
    return missing(error);
  }
}

async function readWorkspaceIds(file: string): Promise<Set<string> | null> {
  const raw = await readOptionalRegularJson(file);
  if (!raw.ok) return null;
  if (raw.value === undefined) return new Set();
  const parsed = workspaceList.safeParse(raw.value);
  return parsed.success ? new Set(parsed.data.workspaces.map((entry) => entry.workspaceId)) : null;
}

function isDefaultLocalRow(
  row: z.infer<typeof catalogRow>,
  owner: z.infer<typeof ownerSchema>,
  folderIds: ReadonlySet<string>
): boolean {
  // Node caches a successful check even for the owner of a local workspace.
  // That cache can disqualify a row, but can never establish ownership by itself.
  const access = ownerAccess.safeParse(row.accessSnapshot);
  return (
    ownerSchema.shape.workspaceId.safeParse(row.workspaceId).success &&
    row.slug === LOCAL_WORKSPACE_SLUG &&
    row.state === 'active' &&
    row.role === 'owner' &&
    row.remoteMissingAt == null &&
    (row.accessSnapshot == null || (access.success && access.data.ownerUserId === owner.userId)) &&
    row.memberAccessSnapshots == null &&
    (row.contentMode === undefined || row.contentMode === 'plaintext') &&
    row.genesisHash === undefined &&
    (row.machine === undefined || row.machine.machineId === owner.machineId) &&
    !folderIds.has(row.workspaceId)
  );
}

// The Rust daemon also manages cloud namespaces and external workspace folders.
// Only the implicit local workspace belongs to this installation's legacy repo.
export async function ownsRustLocalWorkspace(owner: z.infer<typeof ownerSchema>): Promise<boolean> {
  if (!ownerSchema.safeParse(owner).success) return false;
  if (getCliPlatformKind() !== 'local' || isNativeWorkspaceMetaEnabled()) return false;
  const dataDir = getLodyDataDir('local');
  const catalogPath = getLocalWorkspaceCatalogPath('local');
  const [localRaw, snapshotRaw, folderIds, encryptedIds] = await Promise.all([
    readOptionalRegularJson(getLocalIdentityPath()),
    readOptionalRegularJson(catalogPath),
    readWorkspaceIds(path.join(dataDir, 'local-workspaces.json')),
    readWorkspaceIds(`${catalogPath}.e2ee`),
  ]);
  if (
    !localRaw.ok ||
    !snapshotRaw.ok ||
    !folderIds ||
    !encryptedIds ||
    encryptedIds.has(owner.workspaceId)
  )
    return false;
  const local = identity.safeParse(localRaw.value);
  const snapshot = catalog.safeParse(snapshotRaw.value);
  if (!local.success || local.data.userId !== owner.userId || !snapshot.success) return false;
  const { identity: account, machine: host, workspaces } = snapshot.data;
  if (account.userId !== owner.userId || host.machineId !== owner.machineId) return false;
  const matches = workspaces.filter((entry) => entry.workspaceId === owner.workspaceId);
  if (matches.length !== 1 || !isDefaultLocalRow(matches[0]!, owner, folderIds)) {
    return false;
  }
  if (!(await excludesEncryptedBinding(dataDir, owner.workspaceId))) return false;
  const defaultCandidates = workspaces.filter(
    (entry) => !encryptedIds.has(entry.workspaceId) && isDefaultLocalRow(entry, owner, folderIds)
  );
  for (const candidate of defaultCandidates) {
    const moveRaw = await readOptionalRegularJson(
      path.join(dataDir, 'workspace-moves', `${candidate.workspaceId}.json`)
    );
    if (!moveRaw.ok) return false;
    if (moveRaw.value !== undefined) {
      const move = workspaceMoveSchema.safeParse(moveRaw.value);
      if (!move.success) return false;
      if (move.data.state === 'moved') {
        if (candidate.workspaceId === owner.workspaceId) return false;
        continue;
      }
    }
    if (candidate.workspaceId !== owner.workspaceId) return false;
  }
  return true;
}

export const rustNamespaceFile = (directory: string, workspaceId: string) =>
  path.join(directory, 'namespaces', `ns_${Buffer.from(workspaceId).toString('hex')}.sqlite3`);

export function rustNamespaceHead(db: Database.Database) {
  return version.parse(
    db
      .prepare(
        `
    SELECT (SELECT v FROM v2_meta WHERE k='schema_version') AS schema,
           (SELECT v FROM v2_meta WHERE k='db_epoch') AS epoch,
           (SELECT v FROM v2_meta WHERE k='tx_id') AS tx`
      )
      .get()
  );
}

function readNamespaceGate(
  db: Database.Database,
  workspaceId: WorkspaceId,
  machineId: MachineId
): z.infer<typeof version> | null {
  const head = rustNamespaceHead(db);
  if (db.prepare('SELECT 1 FROM v2_rooms WHERE encryption IS NOT 0 LIMIT 1').get()) {
    throw new Error('Rust local workspace contains encrypted rooms');
  }
  const machineRoom = db
    .prepare(
      'SELECT 1 FROM v2_rooms WHERE (room_kind=1 AND room_id=?) OR (room_kind=2 AND room_id=?) LIMIT 1'
    )
    .get(getMachineRoomId(machineId), getMachineFlockDocId(workspaceId, machineId));
  return machineRoom ? head : null;
}

function computeSince(
  last: z.infer<typeof receipt> | undefined,
  owner: z.infer<typeof ownerSchema>,
  sourceFile: string,
  repo: string | null,
  roost: string | null,
  head: z.infer<typeof version>
): number {
  return last &&
    last.workspaceId === owner.workspaceId &&
    last.userId === owner.userId &&
    last.machineId === owner.machineId &&
    last.sourceFile === sourceFile &&
    last.repo === repo &&
    last.roost === roost &&
    last.source.epoch === head.epoch &&
    last.source.tx <= head.tx
    ? last.source.tx
    : 0;
}

async function isDirectory(directory: string, allowMissing = false): Promise<boolean> {
  try {
    return (await lstat(directory)).isDirectory();
  } catch (error) {
    if (missing(error)) return allowMissing;
    throw error;
  }
}

async function areSidecarsRegular(file: string): Promise<boolean> {
  for (const suffix of ['-wal', '-shm']) {
    try {
      if (!(await lstat(`${file}${suffix}`)).isFile()) return false;
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
  return true;
}

async function fileId(file: string): Promise<string | null> {
  try {
    const stats = await lstat(file, { bigint: true });
    if (!stats.isFile()) throw new Error('Expected a regular local workspace database');
    return `${stats.dev}:${stats.ino}:${stats.birthtimeNs}`;
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

function closeQuietly(db: Database.Database | undefined): void {
  if (!db) return;
  try {
    db.close();
  } catch {
    // Closing during unwind must never hide the primary error or block snapshot cleanup.
  }
}

/** Runs once on daemon admission, before any legacy readers have opened their replicas.
 * The optional receipt is a cache, never an authority to drop data. A fresh DB on
 * either side, a replaced source, or a lost/corrupt receipt replays the merge from 0. */
export async function handoffRustLocalWorkspace(
  owner: { workspaceId: WorkspaceId; userId: string; machineId: string },
  merge: (
    snapshot: z.infer<typeof rustSnapshot>,
    context: RustLocalHandoffMergeContext
  ) => Promise<void>,
  options?: RustLocalHandoffOptions
): Promise<boolean> {
  if (!ownerSchema.safeParse(owner).success) return false;
  if (getCliPlatformKind() !== 'local' || isNativeWorkspaceMetaEnabled()) return false;
  const now = options?.now ?? Date.now;
  const timeoutMs =
    options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_HANDOFF_TIMEOUT_MS;
  const deadline = now() + timeoutMs;
  const { workspaceId } = owner;
  const root = path.join(getLodyDataDir('local'), 'loro');
  const source = rustNamespaceFile(root, workspaceId);
  // An external or opt-in native store must never be claimed through a link.
  if (!(await isDirectory(root)) || !(await isDirectory(path.dirname(source)))) return false;
  if (!(await areSidecarsRegular(source))) return false;
  const sourceFile = await fileId(source);
  if (!sourceFile || !(await ownsRustLocalWorkspace(owner))) return false;
  const base = getLoroRepoStorageBaseDir(workspaceId, 'local');
  if (!(await isDirectory(base, true))) return false;
  const nativeMarker = await lstat(path.join(base, NATIVE_WRITE_BACK_MARKER)).then(
    () => true,
    (error: unknown) => {
      if (missing(error)) return false;
      throw error;
    }
  );
  if (nativeMarker) return false;
  const marker = path.join(base, 'rust-local-handoff.json');
  const destination = () =>
    Promise.all([fileId(path.join(base, 'repo.sqlite3')), fileId(defaultRoostDatabasePath())]);
  const rawReceipt = await readOptionalRegularJson(marker);
  const previous = rawReceipt.ok
    ? receipt.safeParse(rawReceipt.value)
    : { success: false as const };
  const last = previous.success ? previous.data : undefined;
  const machineId = owner.machineId as MachineId;

  let sourceDb: Database.Database | undefined;
  let backupDb: Database.Database | undefined;
  let directory: string | undefined;
  try {
    options?.signal?.throwIfAborted();
    sourceDb = new Database(source, {
      readonly: true,
      fileMustExist: true,
      timeout: SQLITE_BUSY_TIMEOUT_MS,
    });
    // Read the engine's version key only. Never start an engine on the original
    // directory, join another daemon, or use the opt-in native-repo/v1 host.
    const head = readNamespaceGate(sourceDb, workspaceId, machineId);
    if (!head) return false;
    const [repo, roost] = await destination();
    if (head.tx === computeSince(last, owner, sourceFile, repo, roost, head)) return false;

    options?.signal?.throwIfAborted();
    if (now() >= deadline) {
      throw new RustLocalHandoffTimeoutError(
        `Timed out preparing local Rust workspace handoff for ${workspaceId} after ${timeoutMs}ms`
      );
    }
    directory = await mkdtemp(path.join(tmpdir(), 'lody-rust-local-'));
    await mkdir(path.join(directory, 'namespaces'), { mode: 0o700 });
    const backupPath = rustNamespaceFile(directory, workspaceId);
    // SQLite backup includes committed WAL frames and excludes uncommitted data.
    await sourceDb.backup(backupPath, {
      progress() {
        options?.signal?.throwIfAborted();
        if (now() >= deadline) {
          throw new RustLocalHandoffTimeoutError(
            `Timed out backing up local Rust workspace ${workspaceId} after ${timeoutMs}ms`
          );
        }
        return BACKUP_PAGES_PER_STEP;
      },
    });
    closeQuietly(sourceDb);
    sourceDb = undefined;

    backupDb = new Database(backupPath, {
      readonly: true,
      fileMustExist: true,
      timeout: SQLITE_BUSY_TIMEOUT_MS,
    });
    const snapshotHead = readNamespaceGate(backupDb, workspaceId, machineId);
    closeQuietly(backupDb);
    backupDb = undefined;
    if (!snapshotHead) return false;
    const snapshotSince = computeSince(last, owner, sourceFile, repo, roost, snapshotHead);
    if (snapshotHead.tx === snapshotSince) return false;

    options?.signal?.throwIfAborted();
    const remainingMs = deadline - now();
    if (remainingMs <= 0) {
      throw new RustLocalHandoffTimeoutError(
        `Timed out preparing local Rust workspace handoff for ${workspaceId} after ${timeoutMs}ms`
      );
    }
    await merge(
      { ...owner, directory, since: snapshotSince, source: snapshotHead },
      { remainingMs, signal: options?.signal }
    );
    const [savedRepo, savedRoost] = await destination();
    if (!savedRepo) throw new Error('Rust workspace handoff did not persist the legacy repo');
    if ((await fileId(source)) === sourceFile && (await ownsRustLocalWorkspace(owner))) {
      await atomicJson(marker, {
        version: 1,
        ...owner,
        source: snapshotHead,
        sourceFile,
        repo: savedRepo,
        roost: savedRoost,
      });
    }
    return true;
  } finally {
    closeQuietly(backupDb);
    closeQuietly(sourceDb);
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}
