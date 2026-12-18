const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { getInstallationProfile, getLodyDataDir } = require('./installation-profile.cjs');

const HOST_TCP_ADDRESS = '127.0.0.1';
const HOST_REQUEST_TIMEOUT_MS = 800;
const MAX_UNIX_SOCKET_PATH_BYTES = 103;
const HOST_SOCKET_LOCK_STALE_MS = 30_000;
const E2E_HOST_PORT_ENV = 'LODY_E2E_LOCAL_CLI_HOST_PORT';
const E2E_HOST_PIPE_ENV = 'LODY_E2E_LOCAL_CLI_HOST_PIPE';
const E2E_HOST_PIPE_PATTERN = /^\\\\\.\\pipe\\lody-e2e-[A-Za-z0-9-]{1,80}$/u;

function getUserPipeSuffix() {
  if (typeof process.getuid === 'function') return String(process.getuid());
  const userInfo = os.userInfo();
  return crypto
    .createHash('sha256')
    .update(`${userInfo.uid}:${userInfo.username}:${os.homedir()}`)
    .digest('hex')
    .slice(0, 16);
}

function getE2eHostPort() {
  if (process.env.LODY_E2E !== '1') return null;
  const rawPort = process.env[E2E_HOST_PORT_ENV]?.trim();
  if (!rawPort) return null;
  if (!/^\d+$/u.test(rawPort)) {
    throw new Error(`${E2E_HOST_PORT_ENV} must be an integer between 1024 and 65535`);
  }
  const port = Number(rawPort);
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65_535) {
    throw new Error(`${E2E_HOST_PORT_ENV} must be an integer between 1024 and 65535`);
  }
  return port;
}

function getE2eHostPipe(nodePlatform = process.platform) {
  if (nodePlatform !== 'win32' || process.env.LODY_E2E !== '1') return null;
  const pipe = process.env[E2E_HOST_PIPE_ENV]?.trim();
  if (!pipe) return null;
  if (!E2E_HOST_PIPE_PATTERN.test(pipe)) {
    throw new Error(`${E2E_HOST_PIPE_ENV} must use the \\\\.\\pipe\\lody-e2e-<id> namespace`);
  }
  return pipe;
}

function getLocalDaemonRunDir(platform) {
  return path.join(getLodyDataDir(platform), 'run');
}

function ensureHostRunDir(runDir) {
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

function getLocalCliHostEndpoint(platform) {
  if (process.platform === 'win32') {
    const profile = getInstallationProfile(platform);
    return {
      kind: 'pipe',
      path:
        getE2eHostPipe() ?? `\\\\.\\pipe\\${profile.namespace}-agent-host-${getUserPipeSuffix()}`,
    };
  }
  const e2ePort = getE2eHostPort();
  if (e2ePort !== null) {
    return { kind: 'tcp', host: HOST_TCP_ADDRESS, port: e2ePort };
  }
  const profile = getInstallationProfile(platform);
  const socketPath = path.join(
    getLocalDaemonRunDir(platform),
    `${profile.namespace}-agent-host.sock`
  );
  if (Buffer.byteLength(socketPath, 'utf8') > MAX_UNIX_SOCKET_PATH_BYTES) {
    throw new Error(`local_ipc_socket_path_too_long:${socketPath}`);
  }
  return { kind: 'unix', path: socketPath };
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw new DOMException('Local CLI host acquisition canceled', 'AbortError');
}

function parseRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (
    value.version !== 1 ||
    typeof value.instanceId !== 'string' ||
    !value.instanceId ||
    typeof value.pid !== 'number' ||
    !Number.isInteger(value.pid) ||
    value.pid <= 0 ||
    (value.mode !== 'daemon' && value.mode !== 'electron' && value.mode !== 'foreground') ||
    typeof value.startedAtMs !== 'number' ||
    !Number.isFinite(value.startedAtMs)
  ) {
    return null;
  }
  return value;
}

function isPathEndpoint(endpoint) {
  return endpoint.kind !== 'tcp';
}

function isPosixSocketPathEndpoint(endpoint) {
  return endpoint.kind === 'unix' || (endpoint.kind === 'pipe' && process.platform !== 'win32');
}

function connect(endpoint) {
  return isPathEndpoint(endpoint)
    ? net.createConnection(endpoint.path)
    : net.createConnection({ host: endpoint.host, port: endpoint.port });
}

function listen(server, endpoint) {
  if (isPathEndpoint(endpoint)) server.listen(endpoint.path);
  else server.listen(endpoint.port, endpoint.host);
}

function isAccessDenied(error) {
  // libuv reports Win32 ERROR_ACCESS_DENIED on a pipe connect as EPERM; a Unix
  // socket the caller may not open fails with EACCES.
  return error?.code === 'EPERM' || error?.code === 'EACCES';
}

async function inspectLocalCliHost(
  endpoint = getLocalCliHostEndpoint(),
  timeoutMs = HOST_REQUEST_TIMEOUT_MS
) {
  return (await probeLocalCliHost(endpoint, timeoutMs)).record;
}

async function probeLocalCliHost(endpoint, timeoutMs = HOST_REQUEST_TIMEOUT_MS) {
  return await new Promise((resolve) => {
    const socket = connect(endpoint);
    let buffer = '';
    let settled = false;
    let connected = false;
    let errorCode;
    const finish = (record, accessDenied = false) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({
        record,
        accessDenied,
        socketDead: !connected && (errorCode === 'ENOENT' || errorCode === 'ECONNREFUSED'),
      });
    };
    socket.once('connect', () => {
      connected = true;
    });
    socket.setTimeout(timeoutMs, () => finish(null));
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (buffer.length > 8 * 1024) return finish(null);
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      try {
        finish(parseRecord(JSON.parse(buffer.slice(0, newline))));
      } catch {
        finish(null);
      }
    });
    socket.once('error', (error) => {
      errorCode = error && error.code;
      finish(null, isAccessDenied(error));
    });
    socket.once('end', () => finish(null));
  });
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

function removeStaleUnixSocket(socketPath) {
  const gravePath = `${socketPath}.${process.pid}.${crypto.randomUUID()}.stale`;
  try {
    fs.renameSync(socketPath, gravePath);
  } catch (error) {
    if (error && error.code === 'ENOENT') return;
    throw error;
  }
  try {
    fs.unlinkSync(gravePath);
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
  }
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === 'EPERM');
  }
}

function hostSocketLockIsStale(lockPath) {
  try {
    const stats = fs.lstatSync(lockPath);
    if (Date.now() - stats.mtimeMs > HOST_SOCKET_LOCK_STALE_MS) return true;
    const pid = Number(fs.readFileSync(lockPath, 'utf8').trim());
    return Number.isSafeInteger(pid) && pid > 0 && !isProcessAlive(pid);
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    throw error;
  }
}

function acquireHostSocketLock(lockPath) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, `${process.pid}\n`);
      } finally {
        fs.closeSync(fd);
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try {
          fs.unlinkSync(lockPath);
        } catch (error) {
          if (!error || error.code !== 'ENOENT') throw error;
        }
      };
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error;
      if (!hostSocketLockIsStale(lockPath)) return null;
      try {
        fs.unlinkSync(lockPath);
      } catch (unlinkError) {
        if (!unlinkError || unlinkError.code !== 'ENOENT') throw unlinkError;
      }
    }
  }
  return null;
}

function occupiedBy(probe) {
  return probe.accessDenied
    ? { status: 'occupied', record: probe.record, accessDenied: true }
    : { status: 'occupied', record: probe.record };
}

function isShutdownRequest(value) {
  return (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    value.type === 'lody/host-shutdown' &&
    typeof value.instanceId === 'string' &&
    typeof value.token === 'string'
  );
}

function tokensEqual(actual, expected) {
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(expected);
  return (
    actualBytes.length === expectedBytes.length &&
    crypto.timingSafeEqual(actualBytes, expectedBytes)
  );
}

async function createListeningHost(endpoint, record, shutdownControl) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    // A timed-out health probe may reset this accepted socket before the host
    // record is written. Treat that peer disconnect as connection-local.
    socket.on('error', () => socket.destroy());
    socket.write(`${JSON.stringify(record)}\n`);
    let buffer = '';
    let handled = false;
    socket.on('data', (chunk) => {
      if (handled) return;
      buffer += chunk.toString('utf8');
      if (buffer.length > 8 * 1024) {
        handled = true;
        socket.end(`${JSON.stringify({ ok: false, error: 'invalid_request' })}\n`);
        return;
      }
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      handled = true;
      let value;
      try {
        value = JSON.parse(buffer.slice(0, newline));
      } catch {
        socket.end(`${JSON.stringify({ ok: false, error: 'invalid_request' })}\n`);
        return;
      }
      if (
        !shutdownControl ||
        !isShutdownRequest(value) ||
        value.instanceId !== record.instanceId ||
        !tokensEqual(value.token, shutdownControl.token)
      ) {
        socket.end(`${JSON.stringify({ ok: false, error: 'unauthorized' })}\n`);
        return;
      }
      socket.end(`${JSON.stringify({ ok: true })}\n`, () => {
        queueMicrotask(() => {
          try {
            shutdownControl.onRequest();
          } catch {
            // The shutdown owner is responsible for logging its own failures.
          }
        });
      });
    });
  });
  return await new Promise((resolve, reject) => {
    const onError = (error) => {
      if (error.code === 'EADDRINUSE') resolve(null);
      else reject(error);
    };
    server.once('error', onError);
    server.once('listening', () => {
      server.off('error', onError);
      resolve({ server, sockets });
    });
    listen(server, endpoint);
  });
}

async function closeListeningHost(host) {
  await new Promise((resolve, reject) => {
    host.server.close((error) => (error ? reject(error) : resolve()));
    for (const socket of host.sockets) socket.destroy();
  });
}

async function acquireLocalCliHostLease(options) {
  const endpoint = options.endpoint ?? getLocalCliHostEndpoint();
  throwIfAborted(options.signal);
  const socketPath = isPosixSocketPathEndpoint(endpoint) ? endpoint.path : undefined;
  let releaseSocketLock;
  try {
    if (socketPath !== undefined) {
      ensureHostRunDir(path.dirname(socketPath));
      releaseSocketLock = acquireHostSocketLock(`${socketPath}.lock`);
      if (!releaseSocketLock) {
        return occupiedBy(await probeLocalCliHost(endpoint));
      }
    }
    const observed = await probeLocalCliHost(endpoint);
    throwIfAborted(options.signal);
    if (observed.record || observed.accessDenied) return occupiedBy(observed);
    if (socketPath !== undefined && unixSocketExists(socketPath)) {
      if (!observed.socketDead) return occupiedBy(observed);
      removeStaleUnixSocket(socketPath);
    }
    const record = {
      version: 1,
      instanceId: options.instanceId,
      pid: process.pid,
      mode: options.mode,
      startedAtMs: Date.now(),
    };
    const listening = await createListeningHost(endpoint, record, options.shutdownControl);
    if (!listening) {
      return occupiedBy(await probeLocalCliHost(endpoint));
    }
    if (options.signal?.aborted) {
      await closeListeningHost(listening);
      throwIfAborted(options.signal);
    }
    let closed = false;
    return {
      status: 'acquired',
      lease: {
        record,
        close: async () => {
          if (closed) return;
          closed = true;
          await closeListeningHost(listening);
        },
      },
    };
  } finally {
    if (releaseSocketLock) releaseSocketLock();
  }
}

async function requestLocalCliHostShutdown(options) {
  const endpoint = options.endpoint ?? getLocalCliHostEndpoint();
  const timeoutMs = options.timeoutMs ?? HOST_REQUEST_TIMEOUT_MS;
  return await new Promise((resolve) => {
    const socket = connect(endpoint);
    let buffer = '';
    let hostRecord = null;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs, () => finish({ ok: false, error: 'timeout' }));
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (buffer.length > 8 * 1024) return finish({ ok: false, error: 'invalid_response' });
      while (true) {
        const newline = buffer.indexOf('\n');
        if (newline < 0) return;
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let value;
        try {
          value = JSON.parse(line);
        } catch {
          return finish({ ok: false, error: 'invalid_response' });
        }
        if (!hostRecord) {
          hostRecord = parseRecord(value);
          if (
            !hostRecord ||
            hostRecord.instanceId !== options.instanceId ||
            (options.expectedPid !== undefined && hostRecord.pid !== options.expectedPid) ||
            (options.expectedMode !== undefined && hostRecord.mode !== options.expectedMode)
          ) {
            return finish({ ok: false, error: 'owner_mismatch' });
          }
          socket.write(
            `${JSON.stringify({
              type: 'lody/host-shutdown',
              instanceId: options.instanceId,
              token: options.token,
            })}\n`
          );
          continue;
        }
        if (value?.ok === true) return finish({ ok: true, record: hostRecord });
        return finish({
          ok: false,
          error: typeof value?.error === 'string' ? value.error : 'rejected',
        });
      }
    });
    socket.once('error', (error) => finish({ ok: false, error: error.message }));
    socket.once('end', () => finish({ ok: false, error: 'connection_closed' }));
  });
}

module.exports = {
  acquireLocalCliHostLease,
  getE2eHostPipe,
  getLocalCliHostEndpoint,
  inspectLocalCliHost,
  requestLocalCliHostShutdown,
};
