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

module.exports = {
  getLocalCliWorkerEndpoint,
  isLocalCliWorkerAlive,
};
