import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { PlatformKind } from '../platform-kind';
import { getInstallationProfile, getLodyDataDir } from './installation-profile';
import { ensureLocalDaemonRunDir, getLocalDaemonRunDir } from './local-ipc';
import { isPidAliveSyncLegacy, readProcessStartIdentityLegacy } from './process';

const MAX_UNIX_SOCKET_PATH_BYTES = 103;
const WORKER_PROBE_TIMEOUT_MS = 800;
const STALE_LOCK_MTIME_MS = 30_000;

export type LocalCliWorkerEndpoint =
  | { kind: 'unix'; path: string }
  | { kind: 'pipe'; path: string };

export type LocalCliWorkerLease = {
  endpoint: LocalCliWorkerEndpoint;
  close: () => Promise<void>;
};

export type LocalCliWorkerLeaseResult =
  | { status: 'acquired'; lease: LocalCliWorkerLease }
  | { status: 'occupied' };

export type LocalCliWorkerLeaseDeps = {
  isPidAlive?: (pid: number) => boolean;
  readProcessStartIdentity?: (pid: number) => Promise<string | null>;
  now?: () => number;
};

function getUserPipeSuffix(): string {
  if (typeof process.getuid === 'function') return String(process.getuid());
  const userInfo = os.userInfo();
  return crypto
    .createHash('sha256')
    .update(`${userInfo.uid}:${userInfo.username}:${os.homedir()}`)
    .digest('hex')
    .slice(0, 16);
}

export function getLocalCliWorkerEndpoint(platform?: PlatformKind): LocalCliWorkerEndpoint {
  const profile = getInstallationProfile(platform);
  if (process.platform === 'win32') {
    const dataDir = path.resolve(getLodyDataDir(platform));
    const suffix = crypto
      .createHash('sha256')
      .update(`${getUserPipeSuffix()}:${dataDir}`)
      .digest('hex')
      .slice(0, 16);
    return {
      kind: 'pipe',
      path: `\\\\.\\pipe\\${profile.namespace}-worker-${suffix}`,
    };
  }
  const socketPath = path.join(getLocalDaemonRunDir(platform), `${profile.namespace}-worker.sock`);
  if (Buffer.byteLength(socketPath, 'utf8') > MAX_UNIX_SOCKET_PATH_BYTES) {
    throw new Error(`local_ipc_socket_path_too_long:${socketPath}`);
  }
  return { kind: 'unix', path: socketPath };
}

function unixSocketExists(socketPath: string): boolean {
  let stats: fs.Stats;
  try {
    stats = fs.lstatSync(socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw error;
  }
  if (!stats.isSocket()) {
    throw new Error(`local_ipc_socket_path_not_socket:${socketPath}`);
  }
  return true;
}

function unlinkSocketIfPresent(socketPath: string): void {
  if (!unixSocketExists(socketPath)) return;
  try {
    fs.unlinkSync(socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
}

type WorkerLockRecord = {
  pid: number;
  start: string | null;
};

type LockOwnership = {
  dev: number;
  ino: number;
  content: Buffer;
};

type ResolvedLockDeps = {
  isPidAlive: (pid: number) => boolean;
  readProcessStartIdentity: (pid: number) => Promise<string | null>;
  now: () => number;
};

function parseLockPayload(raw: string): WorkerLockRecord | null {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    return null;
  }
  const record = decoded as { pid?: unknown; start?: unknown };
  if (typeof record.pid !== 'number' || !Number.isSafeInteger(record.pid) || record.pid <= 0) {
    return null;
  }
  if (record.start !== null && (typeof record.start !== 'string' || record.start.length === 0)) {
    return null;
  }
  return { pid: record.pid, start: record.start };
}

function tryPublishLockFile(
  lockPath: string,
  content: Buffer
): { status: 'published'; ownership: LockOwnership } | { status: 'eexist' } {
  const tmpPath = `${lockPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(tmpPath, 'wx', 0o600);
  let dev: number;
  let ino: number;
  try {
    try {
      let offset = 0;
      while (offset < content.length) {
        offset += fs.writeSync(fd, content, offset, content.length - offset);
      }
      const stat = fs.fstatSync(fd);
      dev = stat.dev;
      ino = stat.ino;
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.linkSync(tmpPath, lockPath);
      return { status: 'published', ownership: { dev, ino, content } };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        return { status: 'eexist' };
      }
      throw error;
    }
  } finally {
    try {
      fs.unlinkSync(tmpPath);
    } catch (unlinkError) {
      if ((unlinkError as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw unlinkError;
      }
    }
  }
}

function readLockSnapshot(lockPath: string): { bytes: Buffer; mtimeMs: number } | null {
  let fd: number;
  try {
    fd = fs.openSync(lockPath, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    const bytes = fs.readFileSync(fd);
    return { bytes, mtimeMs: stat.mtimeMs };
  } finally {
    fs.closeSync(fd);
  }
}

async function isLockStale(
  observedBytes: Buffer,
  mtimeMs: number,
  deps: ResolvedLockDeps
): Promise<boolean> {
  const record = parseLockPayload(observedBytes.toString('utf8'));
  if (record) {
    if (!deps.isPidAlive(record.pid)) {
      return true;
    }
    if (record.start !== null) {
      const currentStart = await deps.readProcessStartIdentity(record.pid);
      if (currentStart !== null) {
        return currentStart !== record.start;
      }
    }
  }
  return deps.now() - mtimeMs > STALE_LOCK_MTIME_MS;
}

function breakStaleLock(lockPath: string, observedBytes: Buffer): 'broken' | 'raced' {
  const gravePath = `${lockPath}.${process.pid}.${crypto.randomUUID()}.grave`;
  try {
    fs.renameSync(lockPath, gravePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return 'raced';
    }
    throw error;
  }

  let unlinkGrave = true;
  try {
    const graveBytes = fs.readFileSync(gravePath);
    if (graveBytes.equals(observedBytes)) {
      fs.unlinkSync(gravePath);
      unlinkGrave = false;
      return 'broken';
    }
    try {
      fs.linkSync(gravePath, lockPath);
    } catch (linkError) {
      if ((linkError as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw linkError;
      }
    }
    return 'raced';
  } finally {
    if (unlinkGrave) {
      try {
        fs.unlinkSync(gravePath);
      } catch (unlinkError) {
        if ((unlinkError as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw unlinkError;
        }
      }
    }
  }
}

async function acquireAcquireLock(
  lockPath: string,
  deps: ResolvedLockDeps
): Promise<LockOwnership | null> {
  const start = await deps.readProcessStartIdentity(process.pid);
  const content = Buffer.from(`${JSON.stringify({ pid: process.pid, start })}\n`, 'utf8');

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const published = tryPublishLockFile(lockPath, content);
    if (published.status === 'published') {
      return published.ownership;
    }
    if (attempt > 0) {
      return null;
    }
    const observed = readLockSnapshot(lockPath);
    if (observed === null) {
      continue;
    }
    if (!(await isLockStale(observed.bytes, observed.mtimeMs, deps))) {
      return null;
    }
    if (breakStaleLock(lockPath, observed.bytes) === 'broken') {
      continue;
    }
    return null;
  }
  return null;
}

function releaseAcquireLock(lockPath: string, ownership: LockOwnership): void {
  try {
    const stat = fs.lstatSync(lockPath);
    if (stat.dev !== ownership.dev || stat.ino !== ownership.ino) {
      return;
    }
    const current = fs.readFileSync(lockPath);
    if (!current.equals(ownership.content)) {
      return;
    }
    fs.unlinkSync(lockPath);
  } catch {}
}

async function probeWorkerEndpoint(
  endpoint: LocalCliWorkerEndpoint,
  timeoutMs: number
): Promise<'alive' | 'gone'> {
  if (endpoint.kind === 'unix' && !unixSocketExists(endpoint.path)) {
    return 'gone';
  }
  return await new Promise<'alive' | 'gone'>((resolve) => {
    const socket = net.createConnection(endpoint.path);
    let settled = false;
    const finish = (status: 'alive' | 'gone') => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(status);
    };
    socket.setTimeout(timeoutMs, () => finish('alive'));
    socket.once('connect', () => finish('alive'));
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNREFUSED' || error.code === 'ENOENT') {
        finish('gone');
        return;
      }
      finish('alive');
    });
  });
}

export async function isLocalCliWorkerAlive(
  options: {
    endpoint?: LocalCliWorkerEndpoint;
    platform?: PlatformKind;
    timeoutMs?: number;
  } = {}
): Promise<boolean> {
  const endpoint = options.endpoint ?? getLocalCliWorkerEndpoint(options.platform);
  const timeoutMs = options.timeoutMs ?? WORKER_PROBE_TIMEOUT_MS;
  return (await probeWorkerEndpoint(endpoint, timeoutMs)) === 'alive';
}

/**
 * Acquires the OS-level Worker exclusivity socket/pipe for the active data
 * directory. Hold the returned lease until final process exit so draining
 * Workers remain visible to successors even after IPC/probe servers close.
 */
export async function acquireLocalCliWorkerLease(
  options: {
    endpoint?: LocalCliWorkerEndpoint;
    platform?: PlatformKind;
    timeoutMs?: number;
  } = {},
  deps: LocalCliWorkerLeaseDeps = {}
): Promise<LocalCliWorkerLeaseResult> {
  const endpoint = options.endpoint ?? getLocalCliWorkerEndpoint(options.platform);
  const timeoutMs = options.timeoutMs ?? WORKER_PROBE_TIMEOUT_MS;
  const resolvedDeps: ResolvedLockDeps = {
    isPidAlive: deps.isPidAlive ?? ((pid) => isPidAliveSyncLegacy(pid)),
    readProcessStartIdentity:
      deps.readProcessStartIdentity ?? ((pid) => readProcessStartIdentityLegacy(pid)),
    now: deps.now ?? (() => Date.now()),
  };

  let lockOwnership: LockOwnership | null = null;
  const lockPath = endpoint.kind === 'unix' ? `${endpoint.path}.lock` : null;
  if (endpoint.kind === 'unix' && lockPath) {
    ensureLocalDaemonRunDir(path.dirname(endpoint.path));
    lockOwnership = await acquireAcquireLock(lockPath, resolvedDeps);
    if (lockOwnership === null) {
      return { status: 'occupied' };
    }
  }

  try {
    const probe = await probeWorkerEndpoint(endpoint, timeoutMs);
    if (probe === 'alive') {
      return { status: 'occupied' };
    }
    if (endpoint.kind === 'unix') {
      unlinkSocketIfPresent(endpoint.path);
    }

    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.on('error', () => socket.destroy());
      socket.destroy();
    });

    const listening = await new Promise<boolean>((resolve, reject) => {
      const onError = (error: NodeJS.ErrnoException) => {
        if (error.code === 'EADDRINUSE') {
          resolve(false);
          return;
        }
        reject(error);
      };
      server.once('error', onError);
      server.once('listening', () => {
        server.off('error', onError);
        resolve(true);
      });
      server.listen(endpoint.path);
    });

    if (!listening) {
      return { status: 'occupied' };
    }

    if (endpoint.kind === 'unix') {
      fs.chmodSync(endpoint.path, 0o600);
    }
    server.unref();

    let closed = false;
    return {
      status: 'acquired',
      lease: {
        endpoint,
        close: async () => {
          if (closed) return;
          closed = true;
          await new Promise<void>((resolve) => {
            server.close(() => resolve());
            for (const socket of sockets) socket.destroy();
          });
          if (endpoint.kind === 'unix') {
            try {
              unlinkSocketIfPresent(endpoint.path);
            } catch {}
          }
        },
      },
    };
  } finally {
    if (lockOwnership !== null && lockPath) {
      releaseAcquireLock(lockPath, lockOwnership);
    }
  }
}
