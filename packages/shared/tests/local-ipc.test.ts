import {
  getLocalIpcServerCredentials,
  makeWindowsLocalPipePath,
  matchesLocalIpcToken,
  LOCAL_IPC_TOKEN_HEADER,
} from '../src/node/local-ipc-auth';
import http from 'node:http';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import type { LocalSessionControlRequest } from '../src/message';
import {
  LOCAL_IPC_MAX_RESPONSE_BODY_BYTES,
  IpcProtocolError,
  getLocalControlSocketPath,
  getLocalDaemonRunDir,
  getLocalDaemonRunFilePath,
  getLocalLoroDataPlaneSocketPath,
  getLocalProbeSocketPath,
  makeLocalControlClientAuto,
  makeLocalControlClientSocket,
  makeLocalProbeClientSocket,
  readLocalDaemonRunFile,
  tryReadLocalDaemonRunFile,
  writeLocalDaemonRunFile,
} from '../src/node/local-ipc';
import {
  getLocalTerminalSocketPath,
  resolveLocalTerminalSocketPath,
} from '../src/node/local-terminal';
import {
  MAX_UNIX_SOCKET_PATH_BYTES,
  ensurePrivateDirEntry,
  resolvePrivateShortSocketDir,
  resolveUnixSocketPath,
  shortDataDirHash,
} from '../src/node/local-socket-paths';

const servers: http.Server[] = [];
const tempDirs: string[] = [];

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function makeTempDir(prefix: string): string {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(tempDir);
  return tempDir;
}

function makeSocketPath(name: string): string {
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\lody-test-${process.pid}-${randomUUID()}-${name}`;
  }
  return path.join(makeTempDir('lody-ipc-'), `${name}.sock`);
}

function listenSocket(socketPath: string, handler: http.RequestListener): Promise<http.Server> {
  const server = http.createServer(handler);
  servers.push(server);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve(server);
    });
  });
}

const createSessionRequest = (): LocalSessionControlRequest => ({
  type: 'session/create',
  machineId: 'machine-1',
  workspaceId: 'workspace-1',
  sessionId: 'session-1',
  acpSessionConfig: {
    prompt: 'hello',
    cliType: 'builtin',
    agentType: 'codex',
  },
  userId: 'user-1',
  userName: 'User One',
  userEmail: 'user@example.com',
});

describe('local IPC socket client', () => {
  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
          })
      )
    );
    for (const tempDir of tempDirs.splice(0)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('rejects oversized responses with a typed protocol error instead of buffering them', async () => {
    const socketPath = makeSocketPath('control');
    await listenSocket(socketPath, (_req, res) => {
      // Swallow write errors: the client destroys the connection mid-body once
      // the cap trips, which is exactly what this test provokes.
      res.on('error', () => {});
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(Buffer.alloc(LOCAL_IPC_MAX_RESPONSE_BODY_BYTES + 1, 0x61));
    });

    const error = await Effect.runPromise(
      Effect.flip(
        makeLocalControlClientSocket({ socketPath }).sessionControl(createSessionRequest())
      )
    );
    expect(error).toBeInstanceOf(IpcProtocolError);
    expect(error.message).toContain(`exceeded ${LOCAL_IPC_MAX_RESPONSE_BODY_BYTES} bytes`);
  });

  it('auto control client is socket-only', async () => {
    await expect(
      Effect.runPromise(
        Effect.flip(
          makeLocalControlClientAuto({
            socketPath: makeSocketPath('missing-control'),
          }).sessionControl(createSessionRequest())
        )
      )
    ).resolves.toMatchObject({ _tag: 'IpcConnectError' });
  });

  it('derives Windows endpoints from a 256-bit random suffix, independently of the token', () => {
    const { pipeSuffix, token } = getLocalIpcServerCredentials();
    const endpoint = makeWindowsLocalPipePath('lody-control', pipeSuffix);
    expect(pipeSuffix).toMatch(/^[a-f0-9]{64}$/);
    expect(endpoint).toBe(`\\\\.\\pipe\\lody-control-${pipeSuffix}`);
    expect(endpoint).not.toContain(token);
    expect(makeWindowsLocalPipePath('lody-control', 'c'.repeat(64))).not.toBe(endpoint);
  });

  it('discovers the exact published Windows pipe names through daemon.json', () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    vi.stubEnv('LODY_DATA_DIR', makeTempDir('lody-win-ipc-'));
    try {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const { token, pipeSuffix } = getLocalIpcServerCredentials();
      const run = {
        pid: 123,
        version: 'test',
        startedAt: '2026-11-12T00:00:00Z',
        token,
        socketPath: getLocalProbeSocketPath(undefined, pipeSuffix),
        controlSocketPath: getLocalControlSocketPath(undefined, pipeSuffix),
        dataPlaneSocketPath: getLocalLoroDataPlaneSocketPath(undefined, pipeSuffix),
      };
      writeLocalDaemonRunFile(run, getLocalDaemonRunFilePath());
      expect(getLocalProbeSocketPath()).toBe(run.socketPath);
      expect(getLocalControlSocketPath()).toBe(run.controlSocketPath);
      expect(getLocalLoroDataPlaneSocketPath()).toBe(run.dataPlaneSocketPath);
      expect(readLocalDaemonRunFile()).toEqual(run);
      expect(tryReadLocalDaemonRunFile(getLocalDaemonRunFilePath())).toEqual(run);
      expect(tryReadLocalDaemonRunFile(undefined)).toBeNull();
      expect(
        tryReadLocalDaemonRunFile(path.join(makeTempDir('lody-missing-'), 'daemon.json'))
      ).toBeNull();
      const partialPath = path.join(makeTempDir('lody-partial-'), 'daemon.json');
      fs.writeFileSync(
        partialPath,
        JSON.stringify({ dataPlaneSocketPath: 'x', token: 'a'.repeat(64) })
      );
      expect(tryReadLocalDaemonRunFile(partialPath)).toBeNull();
    } finally {
      if (descriptor) Object.defineProperty(process, 'platform', descriptor);
      vi.unstubAllEnvs();
    }
  });

  it('refreshes address and token together after a cached token is rejected', async () => {
    const socketPath = makeSocketPath('rotate');
    let token = 'a'.repeat(64);
    const presented: unknown[] = [];
    await listenSocket(socketPath, (req, res) => {
      presented.push(req.headers[LOCAL_IPC_TOKEN_HEADER]);
      const authenticated = matchesLocalIpcToken(token, req.headers[LOCAL_IPC_TOKEN_HEADER]);
      res.writeHead(authenticated ? 200 : 401, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify(
          authenticated
            ? { ok: true, responses: [] }
            : { ok: false, error: 'local_ipc_unauthorized' }
        )
      );
    });
    const runFilePath = path.join(makeTempDir('lody-rotation-'), 'daemon.json');
    const publish = () =>
      writeLocalDaemonRunFile(
        {
          pid: 123,
          socketPath,
          controlSocketPath: socketPath,
          version: 'test',
          startedAt: 'test',
          token,
        },
        runFilePath
      );
    publish();
    const client = makeLocalControlClientSocket({ runFilePath });
    expect(await Effect.runPromise(client.sessionControl(createSessionRequest()))).toEqual([]);
    token = 'b'.repeat(64);
    publish();
    expect(await Effect.runPromise(client.sessionControl(createSessionRequest()))).toEqual([]);
    token = 'c'.repeat(64);
    expect(
      await Effect.runPromise(Effect.flip(client.sessionControl(createSessionRequest())))
    ).toMatchObject({ status: 401 });
    expect(presented).toEqual(['a'.repeat(64), 'a'.repeat(64), 'b'.repeat(64), 'b'.repeat(64)]);
  });

  it.each([true, false])(
    'handles JSON POST authentication after restart (metadata rotated=%s)',
    async (rotated) => {
      const socketPath = makeSocketPath('schedule-token');
      const runFilePath = path.join(makeTempDir('lody-schedule-token-'), 'daemon.json');
      let token = 'a'.repeat(64);
      const presented: unknown[] = [];
      const appliedQueries: string[] = [];
      await listenSocket(socketPath, async (req, res) => {
        const body = JSON.parse(await readBody(req));
        presented.push(req.headers[LOCAL_IPC_TOKEN_HEADER]);
        const authenticated = matchesLocalIpcToken(token, req.headers[LOCAL_IPC_TOKEN_HEADER]);
        if (authenticated) appliedQueries.push(body.command.query);
        res.writeHead(authenticated ? 200 : 401, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify(
            authenticated
              ? { ok: true, result: { schedules: [] } }
              : { ok: false, error: 'local_ipc_unauthorized' }
          )
        );
      });
      const publish = () =>
        writeLocalDaemonRunFile(
          {
            pid: 123,
            socketPath,
            controlSocketPath: socketPath,
            version: 'test',
            startedAt: 'test',
            token,
          },
          runFilePath
        );
      publish();
      const client = makeLocalControlClientSocket({ runFilePath });
      const request = (query: string) =>
        client.scheduleControl({
          machineId: 'synthetic-machine',
          workspaceId: 'synthetic-workspace',
          command: { action: 'list', query, limit: 30 },
        });
      const success = { ok: true, result: { schedules: [] } };
      expect(await Effect.runPromise(request('initial'))).toEqual(success);
      token = 'b'.repeat(64);
      if (rotated) publish();
      if (rotated) {
        expect(await Effect.runPromise(request('after-restart'))).toEqual(success);
        expect(presented).toEqual(['a'.repeat(64), 'a'.repeat(64), 'b'.repeat(64)]);
        expect(appliedQueries).toEqual(['initial', 'after-restart']);
      } else {
        const error = await Effect.runPromise(Effect.flip(request('after-restart')));
        expect(error).toBeInstanceOf(IpcProtocolError);
        expect(error).toMatchObject({ status: 401, errorCode: 'local_ipc_unauthorized' });
        expect(presented).toEqual(['a'.repeat(64), 'a'.repeat(64)]);
        expect(appliedQueries).toEqual(['initial']);
      }
    }
  );

  it('follows a new daemon address after an explicitly supplied discovered socket closes', async () => {
    const firstPath = makeSocketPath('first');
    const secondPath = makeSocketPath('second');
    const serve: http.RequestListener = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, responses: [] }));
    };
    const first = await listenSocket(firstPath, serve);
    await listenSocket(secondPath, serve);
    const runFilePath = path.join(makeTempDir('lody-address-rotation-'), 'daemon.json');
    const publish = (socketPath: string) =>
      writeLocalDaemonRunFile(
        {
          pid: 123,
          socketPath,
          controlSocketPath: socketPath,
          version: 'test',
          startedAt: 'test',
          token: 'a'.repeat(64),
        },
        runFilePath
      );
    publish(firstPath);
    const client = makeLocalControlClientSocket({ socketPath: firstPath, runFilePath });
    expect(await Effect.runPromise(client.sessionControl(createSessionRequest()))).toEqual([]);
    await new Promise<void>((resolve) => first.close(() => resolve()));
    publish(secondPath);
    expect(await Effect.runPromise(client.sessionControl(createSessionRequest()))).toEqual([]);
  });

  it('keeps a long-lived daemon health probe successful across token rotation', async () => {
    const socketPath = makeSocketPath('probe-rotation');
    const runFilePath = path.join(makeTempDir('lody-probe-rotation-'), 'daemon.json');
    let token = 'a'.repeat(64);
    await listenSocket(socketPath, (req, res) => {
      const authenticated = matchesLocalIpcToken(token, req.headers[LOCAL_IPC_TOKEN_HEADER]);
      res.writeHead(authenticated ? 200 : 401, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify(
          authenticated
            ? {
                ok: true,
                machineId: 'synthetic-machine',
                pid: 123,
                cliVersion: 'test',
                homeDir: '/synthetic',
              }
            : { error: 'local_ipc_unauthorized' }
        )
      );
    });
    const publish = () =>
      writeLocalDaemonRunFile(
        {
          pid: 123,
          socketPath,
          controlSocketPath: socketPath,
          version: 'test',
          startedAt: 'test',
          token,
        },
        runFilePath
      );
    publish();
    const client = makeLocalProbeClientSocket({ runFilePath });
    expect(await Effect.runPromise(client.health())).toMatchObject({ ok: true });
    token = 'b'.repeat(64);
    publish();
    expect(await Effect.runPromise(client.health())).toMatchObject({ ok: true });
  });

  it('preserves an explicit endpoint when optional default metadata is corrupt', async () => {
    const socketPath = makeSocketPath('explicit');
    await listenSocket(socketPath, (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          responses: req.headers[LOCAL_IPC_TOKEN_HEADER] ? ['unexpected-token'] : [],
        })
      );
    });
    vi.stubEnv('LODY_DATA_DIR', makeTempDir('lody-corrupt-default-'));
    try {
      const file = getLocalDaemonRunFilePath();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'not json');
      expect(
        await Effect.runPromise(
          makeLocalControlClientSocket({ socketPath }).sessionControl(createSessionRequest())
        )
      ).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('stops after one refresh when the newly published credential is also rejected', async () => {
    const socketPath = makeSocketPath('invalid-refresh');
    let published = 'a'.repeat(64);
    let reject = false;
    const accepted: string[] = [];
    const runFilePath = path.join(makeTempDir('lody-refresh-limit-'), 'daemon.json');
    const publish = () =>
      writeLocalDaemonRunFile(
        {
          pid: 123,
          socketPath,
          controlSocketPath: socketPath,
          version: 'test',
          startedAt: 'test',
          token: published,
        },
        runFilePath
      );
    await listenSocket(socketPath, async (req, res) => {
      await readBody(req);
      if (reject) {
        // Further rotation during the retry must not start another attempt.
        if (req.headers[LOCAL_IPC_TOKEN_HEADER] === published) {
          published = 'c'.repeat(64);
          publish();
        }
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'local_ipc_unauthorized' }));
      } else {
        accepted.push('created');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, responses: [] }));
      }
    });
    publish();
    const client = makeLocalControlClientSocket({ runFilePath });
    await Effect.runPromise(client.sessionControl(createSessionRequest()));
    published = 'b'.repeat(64);
    publish();
    reject = true;
    expect(
      await Effect.runPromise(Effect.flip(client.sessionControl(createSessionRequest())))
    ).toMatchObject({ status: 401 });
    expect(accepted).toEqual(['created']);
  });

  it.each(['disconnect', 'timeout', 'business-401'] as const)(
    'does not replay a dispatched request after %s even if metadata rotates',
    async (failure) => {
      const socketPath = makeSocketPath('no-replay');
      const runFilePath = path.join(makeTempDir('lody-no-replay-'), 'daemon.json');
      const publish = (token: string) =>
        writeLocalDaemonRunFile(
          {
            pid: 123,
            socketPath,
            controlSocketPath: socketPath,
            version: 'test',
            startedAt: 'test',
            token,
          },
          runFilePath
        );
      const applied: string[] = [];
      let handled!: () => void;
      const dispatched = new Promise<void>((resolve) => {
        handled = resolve;
      });
      await listenSocket(socketPath, async (req, res) => {
        await readBody(req);
        applied.push(applied.length === 0 ? 'initial' : 'write');
        if (applied.length === 1) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, responses: [] }));
          return;
        }
        publish('b'.repeat(64));
        handled();
        if (failure === 'disconnect') req.socket.destroy();
        if (failure === 'business-401') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'business_unauthorized' }));
        }
      });
      publish('a'.repeat(64));
      const client = makeLocalControlClientSocket({ runFilePath });
      await Effect.runPromise(client.sessionControl(createSessionRequest()));
      const originalRequest = http.request;
      let outgoing: http.ClientRequest | undefined;
      const requestSpy = vi.spyOn(http, 'request').mockImplementation((...args) => {
        outgoing = Reflect.apply(originalRequest, http, args) as http.ClientRequest;
        return outgoing;
      });
      const result = Effect.runPromise(Effect.flip(client.sessionControl(createSessionRequest())));
      await dispatched;
      if (failure === 'timeout') outgoing?.emit('timeout');
      requestSpy.mockRestore();
      expect(await result).toMatchObject({
        _tag:
          failure === 'business-401'
            ? 'IpcProtocolError'
            : failure === 'timeout'
              ? 'IpcTimeoutError'
              : 'IpcConnectError',
      });
      expect(applied).toEqual(['initial', 'write']);
    }
  );

  it('writes and reads the daemon run-file atomically with private permissions', () => {
    const runFilePath = path.join(makeTempDir('lody-run-parent-'), 'run', 'daemon.json');
    const runFile = {
      token: getLocalIpcServerCredentials().token,
      dataPlaneSocketPath: makeWindowsLocalPipePath(
        'data',
        getLocalIpcServerCredentials().pipeSuffix
      ),
      pid: 123,
      socketPath: '/tmp/lody-probe-test.sock',
      controlSocketPath: '/tmp/lody-control-test.sock',
      version: '0.0.0-test',
      startedAt: '2026-06-29T00:00:00.000Z',
    };

    writeLocalDaemonRunFile(runFile, runFilePath);

    expect(readLocalDaemonRunFile(runFilePath)).toEqual(runFile);
    if (process.platform !== 'win32') {
      expect(fs.statSync(path.dirname(runFilePath)).mode & 0o777).toBe(0o700);
      expect(fs.statSync(runFilePath).mode & 0o777).toBe(0o600);
    }
  });

  it.skipIf(process.platform === 'win32')(
    'places default socket paths inside the private daemon run dir, not tmpdir',
    () => {
      const runDir = getLocalDaemonRunDir();
      expect(path.dirname(getLocalControlSocketPath())).toBe(runDir);
      expect(path.dirname(getLocalProbeSocketPath())).toBe(runDir);
      expect(path.dirname(getLocalTerminalSocketPath())).toBe(runDir);
      expect(runDir.startsWith(os.tmpdir())).toBe(false);
    }
  );

  it('keeps the CommonJS terminal socket path in sync with the TypeScript module', () => {
    const require = createRequire(import.meta.url);
    const cjs = require('../src/node/local-terminal.cjs') as {
      getLocalTerminalSocketPath: () => string;
      resolveLocalTerminalSocketPath: (platform?: string, runFilePath?: string) => string;
    };
    expect(cjs.getLocalTerminalSocketPath()).toBe(getLocalTerminalSocketPath());

    const tmpDir = makeTempDir('lody-terminal-run-file-');
    const runFilePath = path.join(tmpDir, 'run', 'daemon.json');
    const publishedTerminalSocket = path.join(tmpDir, 'priv', 't.sock');
    writeLocalDaemonRunFile(
      {
        pid: 456,
        socketPath: '/tmp/lody-probe-test.sock',
        controlSocketPath: '/tmp/lody-control-test.sock',
        version: '0.0.0-test',
        startedAt: '2026-06-29T00:00:00.000Z',
        terminalSocketPath: publishedTerminalSocket,
      },
      runFilePath
    );

    expect(resolveLocalTerminalSocketPath(undefined, runFilePath)).toBe(publishedTerminalSocket);
    expect(cjs.resolveLocalTerminalSocketPath(undefined, runFilePath)).toBe(
      publishedTerminalSocket
    );

    const legacyRunFilePath = path.join(tmpDir, 'legacy-run', 'daemon.json');
    writeLocalDaemonRunFile(
      {
        pid: 789,
        socketPath: '/tmp/lody-probe-legacy.sock',
        controlSocketPath: '/tmp/lody-control-legacy.sock',
        version: '0.0.0-test',
        startedAt: '2026-06-29T00:00:00.000Z',
      },
      legacyRunFilePath
    );
    expect(resolveLocalTerminalSocketPath(undefined, legacyRunFilePath)).toBe(
      getLocalTerminalSocketPath()
    );
    expect(cjs.resolveLocalTerminalSocketPath(undefined, legacyRunFilePath)).toBe(
      getLocalTerminalSocketPath()
    );
  });

  it.skipIf(process.platform === 'win32')(
    'discovers long-path terminal sockets via daemon.json even when no private short root fits',
    () => {
      const deepRoot = makeTempDir('lody-long-data-dir-');
      const sharedTmp = path.join(deepRoot, 'shared-tmp');
      fs.mkdirSync(sharedTmp, { recursive: true });
      fs.chmodSync(sharedTmp, 0o777);
      const deepDataDir = path.join(
        deepRoot,
        'segment-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        'segment-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
      );
      vi.stubEnv('LODY_DATA_DIR', deepDataDir);
      vi.stubEnv('XDG_RUNTIME_DIR', '');
      vi.stubEnv('TMPDIR', sharedTmp);
      vi.stubEnv('HOME', '');
      vi.stubEnv('USERPROFILE', '');
      try {
        expect(() => getLocalTerminalSocketPath()).toThrow(/local_ipc_socket_path_too_long/);
        const runFilePath = getLocalDaemonRunFilePath();
        const publishedSocket = path.join(deepRoot, 'priv-rt', 't.sock');
        writeLocalDaemonRunFile(
          {
            pid: 999,
            socketPath: path.join(deepRoot, 'priv-rt', 'p.sock'),
            controlSocketPath: path.join(deepRoot, 'priv-rt', 'c.sock'),
            version: '0.0.0-test',
            startedAt: '2026-06-29T00:00:00.000Z',
            terminalSocketPath: publishedSocket,
          },
          runFilePath
        );
        expect(resolveLocalTerminalSocketPath(undefined, runFilePath)).toBe(publishedSocket);

        const require = createRequire(import.meta.url);
        const cjs = require('../src/node/local-terminal.cjs') as {
          resolveLocalTerminalSocketPath: (platform?: string, runFilePath?: string) => string;
        };
        expect(cjs.resolveLocalTerminalSocketPath(undefined, runFilePath)).toBe(publishedSocket);
      } finally {
        vi.unstubAllEnvs();
      }
    }
  );

  it.skipIf(process.platform === 'win32')(
    'resolves deep LODY_DATA_DIR sockets via S1 private short dir in exact parity with CJS and Rust',
    async () => {
      const require = createRequire(import.meta.url);
      const socketPathsCjs =
        require('../src/node/local-socket-paths.cjs') as typeof import('../src/node/local-socket-paths');
      const terminalCjs =
        require('../src/node/local-terminal.cjs') as typeof import('../src/node/local-terminal');

      // Shared parity vector asserted identically in Rust `socket_paths.rs`.
      const parityDataDir =
        '/opt/lody-parity-fixture/worktrees/deep-segment-aaaaaaaaaaaaaaaaaaaaaaaaaaaa/nested-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
      const expectedHash = '10b4b713704e';
      expect(shortDataDirHash(parityDataDir)).toBe(expectedHash);
      expect(shortDataDirHash(`${parityDataDir}/`)).toBe(expectedHash);
      expect(socketPathsCjs.shortDataDirHash(parityDataDir)).toBe(expectedHash);
      expect(socketPathsCjs.shortDataDirHash(`${parityDataDir}/`)).toBe(expectedHash);

      const sandbox = fs.mkdtempSync('/tmp/ld-s1-');
      tempDirs.push(sandbox);

      const sharedTmp = path.join(sandbox, 'shared');
      fs.mkdirSync(sharedTmp, { recursive: true });
      fs.chmodSync(sharedTmp, 0o777);

      const privateRt = path.join(sandbox, 'rt');
      fs.mkdirSync(privateRt, { recursive: true });
      fs.chmodSync(privateRt, 0o700);

      const privateTmp = path.join(sandbox, 'pt');
      fs.mkdirSync(privateTmp, { recursive: true });
      fs.chmodSync(privateTmp, 0o700);

      const privateHome = path.join(sandbox, 'hm');
      fs.mkdirSync(privateHome, { recursive: true });
      fs.chmodSync(privateHome, 0o755);

      const deepDataDir = path.join(
        sandbox,
        'worktree-segment-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        'nested-segment-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
      );
      fs.mkdirSync(deepDataDir, { recursive: true });
      const expectedDeepHash = shortDataDirHash(deepDataDir);
      expect(Buffer.byteLength(path.join(deepDataDir, 'run', 'c.sock'), 'utf8')).toBeGreaterThan(
        MAX_UNIX_SOCKET_PATH_BYTES
      );

      // 1. Private 0700 XDG_RUNTIME_DIR wins over shared 0777 TMPDIR and HOME.
      vi.stubEnv('LODY_DATA_DIR', deepDataDir);
      vi.stubEnv('XDG_RUNTIME_DIR', `${privateRt}/`);
      vi.stubEnv('TMPDIR', sharedTmp);
      vi.stubEnv('HOME', privateHome);
      try {
        const expectedDir = path.join(privateRt, `ld-${expectedDeepHash}`);
        const controlSock = getLocalControlSocketPath('local');
        const probeSock = getLocalProbeSocketPath('local');
        const dpSock = getLocalLoroDataPlaneSocketPath('local');
        const termSock = getLocalTerminalSocketPath('local');
        expect(controlSock).toBe(path.join(expectedDir, 'c.sock'));
        expect(probeSock).toBe(path.join(expectedDir, 'p.sock'));
        expect(dpSock).toBe(path.join(expectedDir, 'dp.sock'));
        expect(termSock).toBe(path.join(expectedDir, 't.sock'));
        expect(terminalCjs.getLocalTerminalSocketPath('local')).toBe(termSock);
        for (const sock of [controlSock, probeSock, dpSock, termSock]) {
          expect(Buffer.byteLength(sock, 'utf8')).toBeLessThanOrEqual(MAX_UNIX_SOCKET_PATH_BYTES);
        }
        expect(fs.lstatSync(expectedDir).mode & 0o777).toBe(0o700);
        expect(fs.readdirSync(sharedTmp)).toEqual([]);

        // Verify a real HTTP server binds and serves on the resolved fallback socket.
        await listenSocket(controlSock, (_req, res) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, responses: [] }));
        });
        expect(
          await Effect.runPromise(
            makeLocalControlClientSocket({ socketPath: controlSock }).sessionControl(
              createSessionRequest()
            )
          )
        ).toEqual([]);
      } finally {
        vi.unstubAllEnvs();
      }

      // 2. Without XDG_RUNTIME_DIR, private 0700 TMPDIR (e.g. macOS /var/folders/.../T) is used.
      const dirViaPrivTmp = resolvePrivateShortSocketDir(deepDataDir, 'c.sock', {
        runtimeDir: null,
        tempDir: `${privateTmp}/`,
        homeDir: privateHome,
      });
      expect(dirViaPrivTmp).toBe(path.join(privateTmp, `ld-${expectedDeepHash}`));
      expect(
        socketPathsCjs.resolvePrivateShortSocketDir(deepDataDir, 'c.sock', {
          runtimeDir: null,
          tempDir: `${privateTmp}/`,
          homeDir: privateHome,
        })
      ).toBe(dirViaPrivTmp);
      expect(fs.lstatSync(dirViaPrivTmp).mode & 0o777).toBe(0o700);

      // 3. Without XDG_RUNTIME_DIR and with shared 0777 TMPDIR, falls back to $HOME/.lody-run (0700).
      const dirViaHome = resolvePrivateShortSocketDir(deepDataDir, 'dp.sock', {
        runtimeDir: null,
        tempDir: sharedTmp,
        homeDir: privateHome,
      });
      expect(dirViaHome).toBe(path.join(privateHome, '.lody-run', `ld-${expectedDeepHash}`));
      expect(fs.lstatSync(path.join(privateHome, '.lody-run')).mode & 0o777).toBe(0o700);
      expect(fs.lstatSync(dirViaHome).mode & 0o777).toBe(0o700);
      expect(fs.readdirSync(sharedTmp)).toEqual([]);

      // 4. Intermediate length: primary > 103 bytes, run/<short>.sock <= 103 stays inside dataDir/run.
      const padLen = Math.max(
        1,
        95 - Buffer.byteLength(sandbox, 'utf8') - 1 - Buffer.byteLength('/run/t.sock', 'utf8')
      );
      const midDataDir = path.join(sandbox, 'x'.repeat(padLen));
      fs.mkdirSync(midDataDir, { recursive: true });
      expect(
        resolveUnixSocketPath(midDataDir, 'lody-oss-terminal.sock', 't.sock', {
          runtimeDir: null,
          tempDir: sharedTmp,
          homeDir: null,
        })
      ).toBe(path.join(midDataDir, 'run', 't.sock'));
      expect(
        socketPathsCjs.resolveUnixSocketPath(midDataDir, 'lody-oss-terminal.sock', 't.sock', {
          runtimeDir: null,
          tempDir: sharedTmp,
          homeDir: null,
        })
      ).toBe(path.join(midDataDir, 'run', 't.sock'));

      // 5. Security fail-closed checks: symlinked root (with trailing slash), symlinked leaf,
      // `..` traversal, group-writable 0755 strict root, world-writable HOME, and impossible length.
      const symRt = path.join(sandbox, 'sym-rt');
      fs.symlinkSync(privateRt, symRt);
      expect(() =>
        resolvePrivateShortSocketDir(deepDataDir, 'c.sock', {
          runtimeDir: `${symRt}/`,
          tempDir: sharedTmp,
          homeDir: null,
        })
      ).toThrow(/local_ipc_socket_path_too_long/);

      const poisonedRt = path.join(sandbox, 'poisoned-rt');
      fs.mkdirSync(poisonedRt, { recursive: true });
      fs.chmodSync(poisonedRt, 0o700);
      const decoyTarget = path.join(sandbox, 'decoy');
      fs.mkdirSync(decoyTarget, { recursive: true });
      fs.symlinkSync(decoyTarget, path.join(poisonedRt, `ld-${expectedDeepHash}`));
      expect(() => ensurePrivateDirEntry(path.join(poisonedRt, `ld-${expectedDeepHash}`))).toThrow(
        /not a regular directory/
      );
      expect(() =>
        resolvePrivateShortSocketDir(deepDataDir, 'c.sock', {
          runtimeDir: poisonedRt,
          tempDir: sharedTmp,
          homeDir: null,
        })
      ).toThrow(/local_ipc_socket_path_too_long/);

      const subRt = path.join(privateRt, 'sub');
      fs.mkdirSync(subRt, { recursive: true });
      expect(() =>
        resolvePrivateShortSocketDir(deepDataDir, 'c.sock', {
          runtimeDir: `${subRt}/..`,
          tempDir: sharedTmp,
          homeDir: null,
        })
      ).toThrow(/local_ipc_socket_path_too_long/);

      const looseTmp = path.join(sandbox, 'loose-tmp');
      fs.mkdirSync(looseTmp, { recursive: true });
      fs.chmodSync(looseTmp, 0o755);
      const writableHome = path.join(sandbox, 'writable-home');
      fs.mkdirSync(writableHome, { recursive: true });
      fs.chmodSync(writableHome, 0o777);
      expect(() =>
        resolvePrivateShortSocketDir(deepDataDir, 'c.sock', {
          runtimeDir: null,
          tempDir: looseTmp,
          homeDir: writableHome,
        })
      ).toThrow(/local_ipc_socket_path_too_long/);

      const tooLongRt = path.join(sandbox, 'r'.repeat(85));
      fs.mkdirSync(tooLongRt, { recursive: true });
      fs.chmodSync(tooLongRt, 0o700);
      expect(() =>
        resolvePrivateShortSocketDir(deepDataDir, 'c.sock', {
          runtimeDir: tooLongRt,
          tempDir: sharedTmp,
          homeDir: null,
        })
      ).toThrow(/local_ipc_socket_path_too_long/);
      expect(fs.readdirSync(sharedTmp)).toEqual([]);
    }
  );

  it('enforces the 262,144-byte serialized request and raw response limit on local v3 machine RPC', async () => {
    const socketPath = makeSocketPath('v3-limit');
    let serverRequests = 0;
    let nextResponsePayload = '';

    await listenSocket(socketPath, async (req, res) => {
      serverRequests += 1;
      await readBody(req);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(nextResponsePayload);
    });

    const client = makeLocalControlClientSocket({ socketPath, token: 'tok-v3' });
    const hostInstance = '0123456789abcdef0123456789abcdef';

    const okResponseBase = {
      ok: true,
      result: {
        status: 'ok',
        revision: 'rev-1',
        entries: Array.from({ length: 128 }, (_, i) => ({
          name: `f${String(i).padStart(3, '0')}-${'a'.repeat(2010)}`,
          kind: 'file',
        })),
        nextCursor: null,
        coverage: 'complete',
        consistency: 'live',
      },
    };
    const okBaseBytes = Buffer.byteLength(JSON.stringify(okResponseBase), 'utf8');
    const missingResBytes = 262_144 - okBaseBytes;
    expect(missingResBytes).toBeGreaterThanOrEqual(0);
    expect(missingResBytes).toBeLessThan(1500);
    nextResponsePayload = JSON.stringify({
      ...okResponseBase,
      result: {
        ...okResponseBase.result,
        entries: okResponseBase.result.entries.map((entry, idx) =>
          idx === 0 ? { ...entry, name: `${entry.name}${'b'.repeat(missingResBytes)}` } : entry
        ),
      },
    });
    expect(Buffer.byteLength(nextResponsePayload, 'utf8')).toBe(262_144);

    const checkBase = {
      machineId: 'machine-1',
      workspaceId: 'workspace-1',
      ownerSessionId: 'owner-1',
      method: 'code-collab/v3-query' as const,
      params: {
        sessionId: 'session-1',
        rootId: 'main',
        hostInstance,
        capabilityGeneration: 1,
        kind: 'check' as const,
        paths: Array.from(
          { length: 128 },
          (_, i) => `p${String(i).padStart(3, '0')}-${'a'.repeat(2030)}`
        ),
      },
    };
    const checkBaseBytes = Buffer.byteLength(JSON.stringify(checkBase), 'utf8');
    const missingReqBytes = 262_144 - checkBaseBytes;
    expect(missingReqBytes).toBeGreaterThanOrEqual(0);
    expect(missingReqBytes).toBeLessThan(1500);
    const checkExact = {
      ...checkBase,
      params: {
        ...checkBase.params,
        paths: checkBase.params.paths.map((p, idx) =>
          idx === 0 ? p + 'b'.repeat(missingReqBytes) : p
        ),
      },
    };
    expect(Buffer.byteLength(JSON.stringify(checkExact), 'utf8')).toBe(262_144);
    const okRes = await Effect.runPromise(client.machineRpc(checkExact));
    expect(okRes.ok).toBe(true);
    expect(serverRequests).toBe(1);

    const checkOver = {
      ...checkExact,
      params: {
        ...checkExact.params,
        paths: checkExact.params.paths.map((p, idx) => (idx === 0 ? `${p}x` : p)),
      },
    };
    expect(Buffer.byteLength(JSON.stringify(checkOver), 'utf8')).toBe(262_145);
    const overReqErr = await Effect.runPromise(Effect.flip(client.machineRpc(checkOver)));
    expect(overReqErr).toBeInstanceOf(IpcProtocolError);
    expect(serverRequests).toBe(1);

    nextResponsePayload = ' '.repeat(262_145);
    expect(Buffer.byteLength(nextResponsePayload, 'utf8')).toBe(262_145);
    const overResErr = await Effect.runPromise(
      Effect.flip(
        client.machineRpc({
          machineId: 'machine-1',
          workspaceId: 'workspace-1',
          method: 'code-collab/v3-context',
          params: { sessionId: 'session-1' },
        })
      )
    );
    expect(overResErr).toBeInstanceOf(IpcProtocolError);
    expect(overResErr.message).toContain('262144');
  });

  it('classifies legacy TS and Rust unsupported HTTP 400 replies on v3 without masking corrupt 400 payloads', async () => {
    const socketPath = makeSocketPath('v3-legacy-400');
    let nextBody = '';

    await listenSocket(socketPath, async (req, res) => {
      await readBody(req);
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(nextBody);
    });

    const client = makeLocalControlClientSocket({ socketPath, token: 'tok-v3-400' });
    const contextReq = {
      machineId: 'machine-1',
      workspaceId: 'workspace-1',
      method: 'code-collab/v3-context' as const,
      params: { sessionId: 'session-1' },
    };

    nextBody = JSON.stringify({
      ok: false,
      error: 'invalid_request',
      details: {
        formErrors: [],
        fieldErrors: {
          method: ["Invalid discriminator value. Expected 'machine/status'"],
        },
      },
    });
    await expect(Effect.runPromise(client.machineRpc(contextReq))).resolves.toEqual({
      ok: false,
      code: 'method_unavailable',
      error: 'invalid_request',
    });

    nextBody = JSON.stringify({
      ok: false,
      error: "unsupported machine-rpc method 'code-collab/v3-context'",
      code: 'invalid_input',
    });
    await expect(Effect.runPromise(client.machineRpc(contextReq))).resolves.toEqual({
      ok: false,
      error: "unsupported machine-rpc method 'code-collab/v3-context'",
      code: 'invalid_input',
    });

    for (const field of ['ownerSessionId', 'params']) {
      nextBody = JSON.stringify({
        ok: false,
        error: 'invalid_request',
        details: { formErrors: [], fieldErrors: { [field]: ['Invalid input'] } },
      });
      const error = await Effect.runPromise(Effect.flip(client.machineRpc(contextReq)));
      expect(error.message).toBe('invalid_response:http_400');
    }
    nextBody = JSON.stringify({ garbage: true });
    const corruptErr = await Effect.runPromise(Effect.flip(client.machineRpc(contextReq)));
    expect(corruptErr).toBeInstanceOf(IpcProtocolError);
    expect(corruptErr.message).toBe('invalid_response:http_400');
  });

  it('refuses remote proxy forwarding for Code Collab v3 methods before opening the socket', async () => {
    const client = makeLocalControlClientSocket({
      socketPath: '/nonexistent-proxy-test.sock',
      token: 'a'.repeat(64),
    });
    const proxyErr = await Effect.runPromise(
      Effect.flip(
        client.machineRpcProxy({
          requesterUserId: 'user-1',
          requesterMachineId: 'machine-1',
          request: {
            machineId: 'machine-2',
            workspaceId: 'workspace-1',
            method: 'code-collab/v3-read',
            params: {
              sessionId: 'session-1',
              rootId: 'main',
              hostInstance: 'a'.repeat(32),
              capabilityGeneration: 1,
              handle: 'h-1',
              offset: 0,
              length: 64,
            },
          },
        })
      )
    );
    expect(proxyErr).toBeInstanceOf(IpcProtocolError);
    expect(proxyErr.status).toBe(501);
    expect(proxyErr.errorCode).toBe('method_unavailable');
  });

  it('classifies pre-dispatch HTTP 400 invalid_request from /machine-rpc-proxy as IpcProtocolError', async () => {
    const socketPath = makeSocketPath('proxy-400');
    let nextStatus = 400;
    let nextBody = JSON.stringify({ ok: false, error: 'invalid_request' });
    await listenSocket(socketPath, async (req, res) => {
      await readBody(req);
      res.writeHead(nextStatus, { 'content-type': 'application/json' });
      res.end(nextBody);
    });
    const client = makeLocalControlClientSocket({ socketPath, token: 'tok-proxy-400' });
    const req = {
      requesterUserId: 'user-1',
      requesterMachineId: 'machine-1',
      request: {
        machineId: 'machine-2',
        workspaceId: 'workspace-1',
        method: 'session/live-status' as const,
        params: { sessionId: 'session-1', includeActiveTurnId: true as const },
      },
    };
    const err = await Effect.runPromise(Effect.flip(client.machineRpcProxy(req)));
    expect(err).toBeInstanceOf(IpcProtocolError);
    expect(err.status).toBe(400);
    expect(err.errorCode).toBe('invalid_request');
    nextStatus = 200;
    nextBody = JSON.stringify({ ok: false, code: 'invalid_request', error: 'remote_rejected' });
    await expect(Effect.runPromise(client.machineRpcProxy(req))).resolves.toEqual({
      ok: false,
      code: 'invalid_request',
      error: 'remote_rejected',
    });
  });
});
