import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { PlatformKind } from '../platform-kind';
import { getInstallationProfile, getLodyDataDir } from './installation-profile';
import { ensureLocalDaemonRunDir, getLocalDaemonRunDir } from './local-ipc';
import { isPidAliveSyncLegacy } from './process';

const MAX_UNIX_SOCKET_PATH_BYTES = 103;
const WORKER_PROBE_TIMEOUT_MS = 800;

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

function isLockOwnerAlive(lockPath: string): boolean {
  try {
    const pid = Number.parseInt(fs.readFileSync(lockPath, 'utf8').trim(), 10);
    if (!Number.isInteger(pid) || pid <= 0) return false;
    return isPidAliveSyncLegacy(pid);
  } catch {
    return false;
  }
}

function acquireAcquireLock(lockPath: string): number | null {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeSync(fd, `${process.pid}\n`);
      return fd;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (attempt === 0 && !isLockOwnerAlive(lockPath)) {
        try {
          fs.unlinkSync(lockPath);
        } catch (unlinkError) {
          if ((unlinkError as NodeJS.ErrnoException).code !== 'ENOENT') throw unlinkError;
        }
        continue;
      }
      return null;
    }
  }
  return null;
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
      // Access denial or any non-refusal error on an existing endpoint conservatively
      // blocks launching a second worker over an unconfirmed process.
      finish('alive');
    });
  });
}

/**
 * OS-level check for whether a Worker process for this data directory is still
 * alive (including draining after IPC/probe endpoints were closed).
 */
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
  } = {}
): Promise<LocalCliWorkerLeaseResult> {
  const endpoint = options.endpoint ?? getLocalCliWorkerEndpoint(options.platform);
  const timeoutMs = options.timeoutMs ?? WORKER_PROBE_TIMEOUT_MS;

  let lockFd: number | null = null;
  const lockPath = endpoint.kind === 'unix' ? `${endpoint.path}.lock` : null;
  if (endpoint.kind === 'unix' && lockPath) {
    ensureLocalDaemonRunDir(path.dirname(endpoint.path));
    lockFd = acquireAcquireLock(lockPath);
    if (lockFd === null) {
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
            } catch {
              // Best-effort cleanup on shutdown; next acquirer handles ECONNREFUSED.
            }
          }
        },
      },
    };
  } finally {
    if (lockFd !== null && lockPath) {
      try {
        fs.closeSync(lockFd);
      } catch {
        // Ignore close error.
      }
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // Ignore unlink error.
      }
    }
  }
}
