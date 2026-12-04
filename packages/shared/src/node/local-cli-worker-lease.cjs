const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { getInstallationProfile, getLodyDataDir } = require('./installation-profile.cjs');

const MAX_UNIX_SOCKET_PATH_BYTES = 103;
const WORKER_PROBE_TIMEOUT_MS = 800;

function getUserPipeSuffix() {
  if (typeof process.getuid === 'function') return String(process.getuid());
  const userInfo = os.userInfo();
  return crypto
    .createHash('sha256')
    .update(`${userInfo.uid}:${userInfo.username}:${os.homedir()}`)
    .digest('hex')
    .slice(0, 16);
}

function getLocalDaemonRunDir(platform) {
  return path.join(getLodyDataDir(platform), 'run');
}

function ensureLocalDaemonRunDir(runDir = getLocalDaemonRunDir()) {
  const existed = fs.existsSync(runDir);
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32' && (!existed || runDir === getLocalDaemonRunDir())) {
    fs.chmodSync(runDir, 0o700);
    if (typeof process.getuid === 'function') {
      const stat = fs.statSync(runDir);
      const uid = process.getuid();
      if (stat.uid !== uid) {
        throw new Error(`local_ipc_run_dir_not_owned:${runDir}:uid=${stat.uid}:expected=${uid}`);
      }
    }
  }
}

function getLocalCliWorkerEndpoint(platform) {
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

function unixSocketExists(socketPath) {
  let stats;
  try {
    stats = fs.lstatSync(socketPath);
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    throw error;
  }
  if (!stats.isSocket()) {
    throw new Error(`local_ipc_socket_path_not_socket:${socketPath}`);
  }
  return true;
}

function unlinkSocketIfPresent(socketPath) {
  if (!unixSocketExists(socketPath)) return;
  try {
    fs.unlinkSync(socketPath);
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
  }
}

function isLockOwnerStale(lockPath) {
  try {
    return Date.now() - fs.statSync(lockPath).mtimeMs > 5_000;
  } catch {
    return false;
  }
}

function acquireAcquireLock(lockPath) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeSync(fd, `${process.pid}\n`);
      return fd;
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error;
      if (attempt === 0 && isLockOwnerStale(lockPath)) {
        try {
          fs.unlinkSync(lockPath);
        } catch (unlinkError) {
          if (!unlinkError || unlinkError.code !== 'ENOENT') throw unlinkError;
        }
        continue;
      }
      return null;
    }
  }
  return null;
}

async function probeWorkerEndpoint(endpoint, timeoutMs) {
  if (endpoint.kind === 'unix' && !unixSocketExists(endpoint.path)) {
    return 'gone';
  }
  return await new Promise((resolve) => {
    const socket = net.createConnection(endpoint.path);
    let settled = false;
    const finish = (status) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(status);
    };
    socket.setTimeout(timeoutMs, () => finish('alive'));
    socket.once('connect', () => finish('alive'));
    socket.once('error', (error) => {
      if (error && (error.code === 'ECONNREFUSED' || error.code === 'ENOENT')) {
        finish('gone');
        return;
      }
      finish('alive');
    });
  });
}

async function isLocalCliWorkerAlive(options = {}) {
  const endpoint = options.endpoint ?? getLocalCliWorkerEndpoint(options.platform);
  const timeoutMs = options.timeoutMs ?? WORKER_PROBE_TIMEOUT_MS;
  return (await probeWorkerEndpoint(endpoint, timeoutMs)) === 'alive';
}

async function acquireLocalCliWorkerLease(options = {}) {
  const endpoint = options.endpoint ?? getLocalCliWorkerEndpoint(options.platform);
  const timeoutMs = options.timeoutMs ?? WORKER_PROBE_TIMEOUT_MS;

  let lockFd = null;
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

    const sockets = new Set();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.on('error', () => socket.destroy());
      socket.destroy();
    });

    const listening = await new Promise((resolve, reject) => {
      const onError = (error) => {
        if (error && error.code === 'EADDRINUSE') {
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
          await new Promise((resolve) => {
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

module.exports = {
  getLocalCliWorkerEndpoint,
  isLocalCliWorkerAlive,
  acquireLocalCliWorkerLease,
};
