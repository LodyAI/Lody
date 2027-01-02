import { registerTestExtension } from './internal-extension-fixture';
import { Registry } from '../src/plugins/workflow/plugin-registry';
import {
  getLocalIpcServerCredentials,
  LOCAL_IPC_TOKEN_HEADER,
} from '@lody/shared/node/local-ipc-auth';
import {
  type LocalE2eePrepareReplyV2 as LocalE2eePrepareReply,
  type LocalE2eePrepareResponseV2 as LocalE2eePrepareResponse,
} from '@lody/shared/e2ee-local-pairing';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import { acquireLocalCliHostLease } from '@lody/shared/node/local-cli-host-lease';
import { CliRuntimeStateReporter } from '../src/lib/cli-runtime-state';
import {
  LOCAL_MACHINE_RPC_PATH,
  type MachineId,
  type SessionId,
  type WorkspaceId,
  type LocalSessionControlRequest,
  type LocalSessionControlResponse,
} from '@lody/shared';
import {
  LOCAL_CONTROL_HEADER,
  LOCAL_SESSION_CONTROL_PATH,
  makeLocalControlClientSocket,
  requestLocalPluginControl,
  makeLocalProbeClientSocket,
  readLocalDaemonRunFile,
} from '@lody/shared/node/local-ipc';
import {
  type LocalIpcSocketServerConfig,
  getLocalIpcSocketServersForTest,
  startLocalIpcSocketServers,
  stopLocalIpcSocketServers,
} from '../src/lib/local-ipc-socket-server';
import { MAX_REQUEST_BODY_BYTES } from '../src/lib/local-session-control';
import { createLogger } from '../src/utils/logger';

const tempDirs: string[] = [];
const machineId = 'machine-1' as MachineId;
const sessionId = 'session-1' as SessionId;
const workspaceId = 'workspace-1' as WorkspaceId;

const logger = createLogger({ level: 'silent' });
afterAll(() => logger.close());

function makeTempDir(): string {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-ipc-server-'));
  tempDirs.push(tempDir);
  return tempDir;
}

function makePaths() {
  const tempDir = makeTempDir();
  if (process.platform === 'win32') {
    const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    return {
      probeSocketPath: `\\\\.\\pipe\\lody-probe-test-${suffix}`,
      controlSocketPath: `\\\\.\\pipe\\lody-control-test-${suffix}`,
      runFilePath: path.join(tempDir, 'run', 'daemon.json'),
      lockFilePath: path.join(tempDir, 'run', 'daemon.lock'),
    };
  }
  return {
    probeSocketPath: path.join(tempDir, 'probe.sock'),
    controlSocketPath: path.join(tempDir, 'control.sock'),
    runFilePath: path.join(tempDir, 'run', 'daemon.json'),
    lockFilePath: path.join(tempDir, 'run', 'daemon.lock'),
  };
}

const createSessionRequest = (): LocalSessionControlRequest => ({
  type: 'session/create',
  machineId,
  workspaceId,
  sessionId,
  acpSessionConfig: {
    prompt: 'hello',
    cliType: 'builtin',
    agentType: 'codex',
  },
  userId: 'user-1',
  userName: 'User One',
  userEmail: 'user@example.com',
});

function makeServerConfig(paths: ReturnType<typeof makePaths>): LocalIpcSocketServerConfig {
  const dispatchResponse: LocalSessionControlResponse = {
    type: 'session/create_response',
    sessionId,
    success: true,
  };

  return {
    probe: {
      machineId,
      cliVersion: '0.0.0-test',
      logger,
      getRuntimeState: () => ({
        schemaVersion: 1 as const,
        phase: 'running' as const,
        startupStage: 'ready' as const,
        machineId,
        pid: process.pid,
        updatedAtMs: 1,
        issues: [],
      }),
    },
    control: {
      machineId,
      logger,
      async dispatchSession(_message, options) {
        options?.onResponse?.(dispatchResponse);
        return [dispatchResponse];
      },
      async dispatchProject() {
        throw new Error('Unexpected project request');
      },
    },
    version: '0.0.0-test',
    paths,
  };
}

function postOversizedControlBody(
  socketPath: string
): Promise<{ status: number; payload: unknown }> {
  return new Promise((resolve, reject) => {
    let responseStarted = false;
    const request = http.request(
      {
        socketPath,
        path: LOCAL_SESSION_CONTROL_PATH,
        method: 'POST',
        headers: {
          [LOCAL_CONTROL_HEADER]: '1',
          [LOCAL_IPC_TOKEN_HEADER]: getLocalIpcServerCredentials().token,
          'Content-Type': 'application/json',
        },
      },
      (response) => {
        responseStarted = true;
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer | string) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        response.on('end', () => {
          resolve({
            status: response.statusCode ?? 0,
            payload: JSON.parse(Buffer.concat(chunks).toString('utf8')),
          });
        });
      }
    );
    request.on('error', (error) => {
      if (!responseStarted) {
        reject(error);
      }
    });
    request.write(Buffer.alloc(MAX_REQUEST_BODY_BYTES, 'x'));
    request.end('x');
  });
}

describe('local IPC socket server', () => {
  it('dispatches owner plugin control with credentials discovered from the daemon run file', async () => {
    const paths = makePaths();
    const config = makeServerConfig(paths);
    await startLocalIpcSocketServers({
      ...config,
      control: { ...config.control, dispatchPlugin: async (raw) => ({ received: raw }) },
    });
    const command = { action: 'logs', pluginId: 'demo' };
    const reply = await Effect.runPromise(
      requestLocalPluginControl({ command }, { runFilePath: paths.runFilePath })
    );
    expect(reply.payload).toEqual({ ok: true, received: { command } });
  });
  it('authenticates builtin controls and retains extension data across reload and disable', async () => {
    registerTestExtension();
    const { makePluginRuntime } = await import('../src/plugins/plugin-runtime');
    const root = makeTempDir(),
      paths = makePaths(),
      config = makeServerConfig(paths);
    const daemon = makePluginRuntime(root, 'workspace', 'machine', () => {});
    try {
      await daemon.runPromise(
        Effect.flatMap(Registry, (r) =>
          r.dispatch({
            action: 'enable',
            pluginId: 'test-extension',
            changes: { featureEnabled: false },
          })
        )
      );
      await startLocalIpcSocketServers({
        ...config,
        control: {
          ...config.control,
          approvePluginAction: async () => true,
          dispatchPlugin: (raw) =>
            daemon.runPromise(Effect.flatMap(Registry, (r) => r.dispatch(raw.command))),
        },
      });
      const denied = await Effect.runPromise(
        requestLocalPluginControl(
          { command: { action: 'reload', pluginId: 'test-extension' } },
          { socketPath: paths.controlSocketPath, token: '0'.repeat(64) }
        ).pipe(Effect.flip)
      );
      expect(denied).toMatchObject({ status: 401 });
      const journal = path.join(root, 'data', 'test-extension', 'journal');
      await fs.promises.writeFile(journal, 'keep');
      for (const action of ['reload', 'disable'] as const) {
        const response = await Effect.runPromise(
          requestLocalPluginControl(
            { command: { action, pluginId: 'test-extension' } },
            { runFilePath: paths.runFilePath }
          )
        );
        expect(response.response.status).toBe(200);
      }
      const inspection = await daemon.runPromise(
        Effect.flatMap(Registry, (r) =>
          r.dispatch({ action: 'inspect', pluginId: 'test-extension' })
        )
      );
      expect(inspection).toMatchObject({
        lifecycle: 'Disabled',
        preferences: { featureEnabled: false },
      });
      expect(await fs.promises.readFile(journal, 'utf8')).toBe('keep');
    } finally {
      await daemon.dispose();
    }
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await stopLocalIpcSocketServers();
    for (const tempDir of tempDirs.splice(0)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('refuses missing and incorrect tokens before dispatch, and accepts the published token', async () => {
    const paths = makePaths();
    const config = makeServerConfig(paths);
    const run = await startLocalIpcSocketServers(config);
    for (const token of ['', 'b'.repeat(64)]) {
      const result = await Effect.runPromise(
        Effect.flip(
          makeLocalControlClientSocket({
            socketPath: paths.controlSocketPath,
            token,
          }).sessionControl(createSessionRequest())
        )
      );
      expect(result).toMatchObject({ _tag: 'IpcProtocolError', status: 401 });
    }
    const responses = await Effect.runPromise(
      makeLocalControlClientSocket({ runFilePath: paths.runFilePath }).sessionControl(
        createSessionRequest()
      )
    );
    expect(responses.at(-1)).toMatchObject({ type: 'session/create_response', success: true });
    expect(run.token).toMatch(/^[a-f0-9]{64}$/);
  });

  it('aborts an in-flight machine RPC when the local socket disconnects', async () => {
    const paths = makePaths();
    const config = makeServerConfig(paths);
    let markStarted: (() => void) | undefined;
    let markAborted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const aborted = new Promise<void>((resolve) => {
      markAborted = resolve;
    });
    await startLocalIpcSocketServers({
      ...config,
      control: {
        ...config.control,
        dispatchMachineRpc: async (_message, signal) => {
          markStarted?.();
          if (signal?.aborted) markAborted?.();
          else signal?.addEventListener('abort', () => markAborted?.(), { once: true });
          await aborted;
          return { ok: false, error: 'cancelled' };
        },
      },
    });
    const request = http.request({
      socketPath: paths.controlSocketPath,
      path: LOCAL_MACHINE_RPC_PATH,
      method: 'POST',
      headers: {
        [LOCAL_CONTROL_HEADER]: '1',
        [LOCAL_IPC_TOKEN_HEADER]: getLocalIpcServerCredentials().token,
        'Content-Type': 'application/json',
      },
    });
    request.on('error', () => {});
    request.end(
      JSON.stringify({
        machineId: 'machine-1',
        workspaceId: 'workspace-1',
        method: 'sorbet/credentials-logout',
        params: { configId: 'provider', providerId: 'example' },
      })
    );
    await started;
    request.destroy();
    await aborted;
  });

  it('reports only the leased daemon worker and recovers after a stalled status probe', async () => {
    const paths = makePaths();
    const dataDir = path.dirname(path.dirname(paths.runFilePath));
    vi.stubEnv('LODY_DATA_DIR', dataDir);
    vi.stubEnv('LODY_E2E', '1');
    vi.stubEnv('LODY_E2E_LOCAL_CLI_HOST_PORT', '');
    vi.stubEnv('LODY_E2E_LOCAL_CLI_HOST_PIPE', `\\\\.\\pipe\\lody-e2e-${process.pid}-status`);
    const previousExitCode = process.exitCode;
    const owner = await acquireLocalCliHostLease({ instanceId: 'current', mode: 'daemon' });
    if (owner.status !== 'acquired') throw new Error('Test Host is occupied');
    try {
      const { daemonCommand } = await import('../src/commands/daemon');
      const supervisor = {
        instanceId: 'current',
        pid: owner.lease.record.pid,
        launchMode: 'daemon' as const,
      };
      const reporter = new CliRuntimeStateReporter({
        supervisor,
        machineId,
        pid: supervisor.pid + 1,
      });
      const config = makeServerConfig(paths);
      config.probe.getRuntimeState = () => reporter.snapshot();
      await startLocalIpcSocketServers(config);
      const server = getLocalIpcSocketServersForTest()?.probeServer;
      if (!server) throw new Error('Missing test probe');
      const status = async () => {
        const done = new Error('command exit');
        using log = vi.spyOn(console, 'log').mockImplementation(() => {});
        using exit = vi.spyOn(process, 'exit').mockImplementation(() => {
          throw done;
        });
        await expect(daemonCommand.parseAsync(['status'], { from: 'user' })).rejects.toBe(done);
        expect(exit.mock.calls[0]?.[0]).toBe(0);
        return log.mock.calls.flat().join('\n');
      };

      expect(await status()).toMatch(/Phase:\s+starting\s+Stage:\s+bootstrap/);
      reporter.setStartupStage('ready');
      supervisor.instanceId = 'previous';
      const mismatch = await status();
      expect(mismatch).toMatch(/Phase:\s+unknown\s+Probe:\s+instance mismatch/);
      expect(mismatch).not.toMatch(/Stage:|Machine ID:|Sessions:|Backend Auth:/);

      supervisor.instanceId = 'current';
      // A peer that resets mid-body must not look like a probe timeout.
      server.removeAllListeners('request');
      server.once('request', (_, res) => res.write('{"phase":', () => res.destroy()));
      expect(await status()).toMatch(/Phase:\s+unknown\s+Probe:\s+disconnected/);

      // Keep the socket active past the status budget. Accepting the late
      // ready response or leaving the request open would both be misleading.
      const finished = new Promise<boolean>((resolve) => {
        server.once('request', (_, res) => {
          const pulse = setInterval(() => res.write(' '), 100);
          const late = setTimeout(() => res.end(JSON.stringify(reporter.snapshot())), 1_600);
          res.once('close', () => {
            clearInterval(pulse);
            clearTimeout(late);
            resolve(res.writableFinished);
          });
        });
      });
      expect(await status()).toMatch(/Phase:\s+unknown\s+Probe:\s+timeout/);
      expect(await finished).toBe(false);

      await stopLocalIpcSocketServers();
      await startLocalIpcSocketServers(config);
      const ready = await status();
      expect(ready).toMatch(/Phase:\s+running\s+Stage:\s+ready/);
      expect(ready).toContain(machineId);
    } finally {
      process.exitCode = previousExitCode;
      await owner.lease.close();
    }
  });

  it('serves probe and control requests over sockets and cleans the run-file', async () => {
    const paths = makePaths();
    await startLocalIpcSocketServers(makeServerConfig(paths));

    expect(readLocalDaemonRunFile(paths.runFilePath)).toMatchObject({
      pid: process.pid,
      socketPath: paths.probeSocketPath,
      controlSocketPath: paths.controlSocketPath,
      version: '0.0.0-test',
    });

    await expect(
      Effect.runPromise(makeLocalProbeClientSocket({ runFilePath: paths.runFilePath }).health())
    ).resolves.toMatchObject({
      ok: true,
      machineId: 'machine-1',
      pid: process.pid,
      cliVersion: '0.0.0-test',
    });

    await expect(
      Effect.runPromise(
        makeLocalControlClientSocket({
          runFilePath: paths.runFilePath,
        }).sessionControl(createSessionRequest())
      )
    ).resolves.toEqual([
      { type: 'session/create_ack', sessionId: 'session-1' },
      { type: 'session/create_response', sessionId: 'session-1', success: true },
    ]);

    await stopLocalIpcSocketServers();

    expect(fs.existsSync(paths.runFilePath)).toBe(false);
    if (process.platform !== 'win32') {
      expect(fs.existsSync(paths.probeSocketPath)).toBe(false);
      expect(fs.existsSync(paths.controlSocketPath)).toBe(false);
    }
  });

  it('deduplicates concurrent startup attempts in one process', async () => {
    const paths = makePaths();
    const config = makeServerConfig(paths);

    const [first, second] = await Promise.all([
      startLocalIpcSocketServers(config),
      startLocalIpcSocketServers(config),
    ]);

    expect(second).toMatchObject({
      socketPath: first.socketPath,
      controlSocketPath: first.controlSocketPath,
      version: first.version,
    });
    await expect(
      Effect.runPromise(makeLocalProbeClientSocket({ runFilePath: paths.runFilePath }).health())
    ).resolves.toMatchObject({ machineId: 'machine-1' });
  });

  it.skipIf(process.platform === 'win32')(
    'removes stale Unix socket files before listening',
    async () => {
      const paths = makePaths();
      // Simulate a crash leftover: bind elsewhere, rename the live socket file
      // to the target path, then close — the file survives with no listener.
      const stalePath = `${paths.probeSocketPath}.orig`;
      const staleServer = net.createServer();
      await new Promise<void>((resolve, reject) => {
        staleServer.once('error', reject);
        staleServer.listen(stalePath, resolve);
      });
      fs.renameSync(stalePath, paths.probeSocketPath);
      await new Promise<void>((resolve) => staleServer.close(() => resolve()));
      expect(fs.lstatSync(paths.probeSocketPath).isSocket()).toBe(true);

      await startLocalIpcSocketServers(makeServerConfig(paths));

      await expect(
        Effect.runPromise(makeLocalProbeClientSocket({ runFilePath: paths.runFilePath }).health())
      ).resolves.toMatchObject({ machineId: 'machine-1' });
    }
  );

  it.skipIf(process.platform === 'win32')(
    'refuses to start when a regular file occupies the socket path and does not delete it',
    async () => {
      const paths = makePaths();
      fs.writeFileSync(paths.probeSocketPath, 'planted');

      await expect(startLocalIpcSocketServers(makeServerConfig(paths))).rejects.toThrow(
        /local_ipc_socket_path_not_socket/
      );
      expect(fs.readFileSync(paths.probeSocketPath, 'utf8')).toBe('planted');
    }
  );

  it.skipIf(process.platform === 'win32')(
    'refuses to start when a symlink occupies the socket path and does not delete it',
    async () => {
      const paths = makePaths();
      const targetPath = path.join(path.dirname(paths.controlSocketPath), 'symlink-target');
      fs.writeFileSync(targetPath, 'target');
      fs.symlinkSync(targetPath, paths.controlSocketPath);

      await expect(startLocalIpcSocketServers(makeServerConfig(paths))).rejects.toThrow(
        /local_ipc_socket_path_not_socket/
      );
      expect(fs.lstatSync(paths.controlSocketPath).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(targetPath, 'utf8')).toBe('target');
    }
  );

  it('fails fast when the startup lock is already held', async () => {
    const paths = makePaths();
    fs.mkdirSync(path.dirname(paths.lockFilePath), { recursive: true });
    fs.writeFileSync(paths.lockFilePath, `${process.pid}\n`, { flag: 'wx', mode: 0o600 });
    try {
      await expect(startLocalIpcSocketServers(makeServerConfig(paths))).rejects.toThrow(
        /local_ipc_lock_in_use/
      );
    } finally {
      fs.unlinkSync(paths.lockFilePath);
    }
  });

  it('recovers a startup lock whose owner process is gone', async () => {
    const paths = makePaths();
    fs.mkdirSync(path.dirname(paths.lockFilePath), { recursive: true });
    fs.writeFileSync(paths.lockFilePath, '99999999\n', { mode: 0o600 });

    await startLocalIpcSocketServers(makeServerConfig(paths));

    await expect(
      Effect.runPromise(makeLocalProbeClientSocket({ runFilePath: paths.runFilePath }).health())
    ).resolves.toMatchObject({ machineId: 'machine-1' });
  });

  it('destroys live client connections on stop instead of waiting for them to end', async () => {
    const paths = makePaths();
    await startLocalIpcSocketServers(makeServerConfig(paths));

    // A raw connection that never sends a request: `server.close()` alone
    // would wait for it to end on its own and hang shutdown.
    const client = net.createConnection(paths.controlSocketPath);
    await new Promise<void>((resolve, reject) => {
      client.once('connect', resolve);
      client.once('error', reject);
    });
    const clientClosed = new Promise<void>((resolve) => {
      client.once('close', () => resolve());
    });
    client.on('error', () => {});

    await stopLocalIpcSocketServers();
    await clientClosed;
    expect(fs.existsSync(paths.runFilePath)).toBe(false);
  });

  it('clears the running state after a post-listen server error so a later start restarts', async () => {
    const paths = makePaths();
    await startLocalIpcSocketServers(makeServerConfig(paths));

    const servers = getLocalIpcSocketServersForTest();
    expect(servers).not.toBeNull();
    servers?.probeServer.emit('error', new Error('boom'));

    expect(getLocalIpcSocketServersForTest()).toBeNull();
    // Cleanup is async; the run-file removal is its last step.
    await vi.waitFor(() => {
      expect(fs.existsSync(paths.runFilePath)).toBe(false);
    });

    await startLocalIpcSocketServers(makeServerConfig(paths));
    await expect(
      Effect.runPromise(makeLocalProbeClientSocket({ runFilePath: paths.runFilePath }).health())
    ).resolves.toMatchObject({ machineId: 'machine-1', pid: process.pid });
  });

  it('enforces the control request body limit over sockets', async () => {
    const paths = makePaths();
    const config = makeServerConfig(paths);
    const bytes = Buffer.alloc(20 * 1024 * 1024, 42);
    config.control.dispatchSession = async (message, options) => {
      if (message.type !== 'session/image-prepare-local' || !('base64' in message.source)) {
        throw new Error('Expected an inline image upload');
      }
      expect(Buffer.from(message.source.base64, 'base64').equals(bytes)).toBe(true);
      const response: LocalSessionControlResponse = {
        type: 'session/image-prepare-local_response',
        sessionId,
        success: true,
      };
      options?.onResponse?.(response);
      return [response];
    };
    await startLocalIpcSocketServers(config);
    await expect(
      Effect.runPromise(
        makeLocalControlClientSocket({ runFilePath: paths.runFilePath }).sessionControl({
          type: 'session/image-prepare-local',
          machineId,
          workspaceId,
          sessionId,
          imageId: '11111111-1111-4111-8111-111111111111',
          fileName: 'image.png',
          mimeType: 'image/png',
          source: { base64: bytes.toString('base64') },
        })
      )
    ).resolves.toContainEqual({
      type: 'session/image-prepare-local_response',
      sessionId: 'session-1',
      success: true,
    });

    await expect(postOversizedControlBody(paths.controlSocketPath)).resolves.toEqual({
      status: 413,
      payload: { ok: false, error: 'payload_too_large' },
    });
  });
});

describe('local E2EE pairing transport', () => {
  afterEach(async () => {
    await stopLocalIpcSocketServers();
    for (const directory of tempDirs.splice(0))
      fs.rmSync(directory, { recursive: true, force: true });
  });
  it('carries only the explicit superseded receipt over the real local prepare route', async () => {
    const paths = makePaths();
    const config = makeServerConfig(paths);
    const receipt = {
      ok: true as const,
      type: 'prepare-superseded' as const,
      machineId: 'machine-1',
      pairingSessionId: '12'.repeat(16),
    };
    let reply: LocalE2eePrepareReply = receipt;
    let calls = 0;
    await startLocalIpcSocketServers({
      ...config,
      control: {
        ...config.control,
        dispatchE2eePairing: async (message) => {
          expect(message.type).toBe('prepare');
          calls++;
          return reply;
        },
      },
    });
    const client = makeLocalControlClientSocket({ runFilePath: paths.runFilePath });
    const request = {
      version: 2 as const,
      type: 'prepare' as const,
      machineId: 'machine-1',
      accountId: 'account',
      workspaceId: 'workspace',
      genesisHash: '78'.repeat(32),
      approverDeviceId: 'ab'.repeat(32),
      approverSigningPublicKey: '04' + 'ab'.repeat(96),
      checkpointPosition: 0,
      checkpointHash: '78'.repeat(32),
      membershipId: '89'.repeat(16),
      pairingSessionId: receipt.pairingSessionId,
    };
    expect(await Effect.runPromise(client.e2eePrepare(request))).toEqual(receipt);
    expect(calls).toBe(1);

    // A material-shaped or malformed response cannot become a retirement receipt.
    reply = Object.assign({}, receipt, { credentialHash: '67'.repeat(32) });
    expect((await Effect.runPromise(Effect.result(client.e2eePrepare(request))))._tag).toBe(
      'Failure'
    );
    reply = { ...receipt, pairingSessionId: 'not-a-session' };
    expect((await Effect.runPromise(Effect.result(client.e2eePrepare(request))))._tag).toBe(
      'Failure'
    );
    expect(calls).toBe(3);
  });
  it('exchanges public pairing evidence and activation only over the same-user socket', async () => {
    const paths = makePaths();
    const config = makeServerConfig(paths);
    const material: LocalE2eePrepareResponse = {
      ok: true,
      version: 2,
      type: 'prepare',
      machineId: 'machine-1',
      pairingSessionId: '12'.repeat(16),
      deviceId: '89'.repeat(32),
      possessionEvidenceHex: '45'.repeat(7200),
      bindingSignature: '56'.repeat(96),
      credentialHash: '67'.repeat(32),
      protection: 'file',
    };
    let activated = false;
    await startLocalIpcSocketServers({
      ...config,
      control: {
        ...config.control,
        dispatchE2eePairing: async (message) => {
          if (message.type === 'prepare') return material;
          activated = true;
          return { ok: true, type: 'activate' };
        },
      },
    });
    const client = makeLocalControlClientSocket({ runFilePath: paths.runFilePath });
    const request = {
      version: 2 as const,
      type: 'prepare' as const,
      machineId: 'machine-1',
      accountId: 'account',
      workspaceId: 'workspace',
      genesisHash: '78'.repeat(32),
      approverDeviceId: 'ab'.repeat(32),
      approverSigningPublicKey: '04' + 'ab'.repeat(96),
      checkpointPosition: 0,
      checkpointHash: '78'.repeat(32),
      membershipId: '89'.repeat(16),
      pairingSessionId: material.pairingSessionId,
    };
    expect(await Effect.runPromise(client.e2eePrepare(request))).toEqual(material);
    expect(activated).toBe(false);
    const { membershipId: _member, ...activation } = request;
    expect(
      await Effect.runPromise(
        client.e2eeActivate({
          ...activation,
          type: 'activate',
          machineDeviceId: material.deviceId,
        })
      )
    ).toEqual({ ok: true, type: 'activate' });
    expect(activated).toBe(true);
    const mismatch = await Effect.runPromise(
      Effect.result(client.e2eePrepare({ ...request, machineId: 'different-machine' }))
    );
    expect(mismatch._tag).toBe('Failure');
  });
});
