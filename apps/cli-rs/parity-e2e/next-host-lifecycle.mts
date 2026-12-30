/**
 * Local DesktopHost and UiClient controls over a real UDS.
 * LODY_APP_SERVER_BIN=/abs/lody-app-server apps/electron/node_modules/.bin/tsx \
 *   apps/cli-rs/parity-e2e/next-host-lifecycle.mts
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  AppServerPipeConnection,
  AppServerRpcError,
  AppServerTransportError,
} from '../../../packages/shared/src/node/app-server-pipe.ts';
import { assertProcessGone, isolatedEnvironment, spawnOwned, waitFor } from './e2ee-e2e-lib.mts';

const CAP = 'desktop-next-host-v1';
const INVALID = -32602;
const FORBIDDEN = -32002;
const CONFLICT = -32004;
type Json = Record<string, unknown>;

async function denied(operation: Promise<unknown>, code: number, label: string) {
  await assert.rejects(operation, (error) => {
    assert.ok(error instanceof AppServerRpcError, label);
    assert.equal(error.rpcCode, code, label);
    return true;
  });
}

function checkUnlocked(lock: string) {
  if (process.platform === 'darwin') {
    execFileSync('perl', [
      '-MFcntl=:flock',
      '-e',
      'open(my $f, "+<", $ARGV[0]) or die $!; flock($f, LOCK_EX | LOCK_NB) or die $!',
      lock,
    ]);
  } else {
    execFileSync('flock', ['-n', lock, 'true']);
  }
}

async function assertReleased(dataDir: string) {
  assert.ok(!existsSync(join(dataDir, 'run', 'daemon.json')));
  assert.ok(!existsSync(join(dataDir, 'run', 'app-server.json')));
  const entries = await readdir(dataDir, { recursive: true, withFileTypes: true });
  const locks = entries
    .filter((e) => e.isFile() && e.name.endsWith('.lock'))
    .map((e) => join(e.parentPath, e.name));
  for (const expected of ['app-server.lock', 'storage.lock', join('loro', 'files.lock')]) {
    assert.ok(locks.some((file) => file.endsWith(expected)), 'missing lock: ' + expected);
  }
  for (const lock of locks) checkUnlocked(lock);
}

async function connect(socket: string, token: string, next: boolean) {
  const conn = await AppServerPipeConnection.connect({
    ipcPath: socket,
    role: 'desktop_host',
    token,
    clientInstanceId: 'host-' + randomBytes(8).toString('hex'),
    capabilities: ['wire_v1', 'host_control', ...(next ? [CAP] : [])],
    requestTimeoutMs: 30_000,
  });
  const { serverInstanceId, connectionEpoch, capabilities, assignedConnectionId } =
    conn.handshakeResult;
  assert.equal(conn.handshakeResult.role, 'desktop_host');
  assert.equal(capabilities.includes(CAP), next);
  assert.ok(Number.isSafeInteger(connectionEpoch) && connectionEpoch > 0);
  if (next) {
    assert.ok(serverInstanceId && serverInstanceId !== assignedConnectionId);
  } else {
    assert.equal(serverInstanceId, undefined);
  }
  const agent = { serverInstanceId, connectionEpoch };
  const runtime = { instanceId: serverInstanceId, connectionEpoch };
  const request = (method: string, params: Json = {}) => conn.request<Json>(method, params);
  const state = async (enabled: boolean, op = 'status', seq?: number) => {
    const value = await request('agent/' + op, { ...agent, seq });
    assert.equal(value.serverInstanceId, serverInstanceId);
    assert.equal(value.connectionEpoch, connectionEpoch);
    assert.equal(value.seq, seq);
    assert.equal(value.activeAgentTurns, 0);
    assert.equal(value.enabled, enabled);
    assert.equal(value.state, enabled ? 'running' : 'stopped');
    if (enabled) assert.ok(typeof value.machineId === 'string' && value.machineId.length > 0);
    for (const key of ['cloudSyncActive', 'sorbetMirrorActive', 'e2eeGatewayActive']) {
      assert.equal(typeof value[key], 'boolean');
    }
    assert.ok(Array.isArray(value.connectedWorkspaces));
    return value.machineId;
  };
  return { conn, request, agent, runtime, state };
}

type Host = Awaited<ReturnType<typeof connect>>;

async function verifyUi(host: Host, socket: string) {
  const minted = await host.request('ui/mint-token', { ttlMs: 60_000 });
  assert.ok(typeof minted.uiToken === 'string' && minted.role === 'ui_client');
  const ui = await AppServerPipeConnection.connect({
    ipcPath: socket,
    role: 'ui_client',
    token: minted.uiToken,
    clientInstanceId: 'ui-' + randomBytes(8).toString('hex'),
    capabilities: ['wire_v1', CAP],
    requestTimeoutMs: 30_000,
  });
  try {
    assert.equal(ui.handshakeResult.serverInstanceId, undefined);
    assert.ok(!ui.handshakeResult.capabilities.includes(CAP));
    const suspend = { ...host.runtime, seq: 2, budgetMs: 5_000 };
    await denied(ui.request('agent/status', host.agent), FORBIDDEN, 'UiClient status');
    await denied(ui.request('agent/start', { ...host.agent, seq: 1 }), FORBIDDEN, 'UiClient start');
    await denied(ui.request('runtime/suspend', suspend), FORBIDDEN, 'UiClient suspend');
    await denied(ui.request('server/shutdown', { reason: 'user_exit' }), FORBIDDEN, 'UiClient quit');
    await denied(host.request('runtime/suspend', suspend), CONFLICT, 'observer prevents suspend');
    assert.deepEqual(await host.request('runtime/resume', { ...host.runtime, seq: 3 }), {
      ...host.runtime, seq: 3, alreadyRunning: true,
    });
    assert.equal((await host.request('daemon/status')).running, true);
  } finally {
    await ui.close('h5_ui_closed');
  }
}

async function checkControls(host: Host, data: string) {
  const { state, request, agent, runtime } = host;
  const descriptor = join(data, 'run', 'daemon.json');
  await state(false);
  await denied(request('agent/start', { ...agent, seq: 1 }), CONFLICT, 'client not started');
  for (const method of ['agentSubsystem/enable', 'agentSubsystem/disable']) {
    await denied(request(method), FORBIDDEN, 'legacy ' + method);
  }
  await denied(request('agent/status', { ...agent, serverInstanceId: 'old' }), CONFLICT, 'instance');
  await denied(request('agent/start', { ...agent, seq: 2, workspaceId: 'other' }), INVALID, 'scope');
  await denied(request('agent/stop', { ...agent, seq: 2, drainTimeoutMs: 60_001 }), INVALID, 'drain');
  assert.equal((await request('daemon/start')).running, true);
  const machine = await state(true, 'start', 2);
  assert.ok(existsSync(descriptor));
  await denied(request('agent/start', { ...agent, seq: 2 }), CONFLICT, 'duplicate intent');
  assert.equal(await state(true, 'restart', 3), machine);
  const hint = { ...runtime, version: 1, online: false };
  assert.deepEqual(await request('runtime/networkChanged', hint), {
    ...runtime, version: 1, accepted: true,
  });
  await denied(request('runtime/networkChanged', hint), CONFLICT, 'duplicate hint');
  await denied(request('runtime/suspend', { ...runtime, seq: 1, budgetMs: 5000 }),
    CONFLICT, 'Agent prevents suspend');
  const trimmed = await request('runtime/trimMemory', { ...runtime, seq: 2, maxRooms: 1 });
  assert.equal(trimmed.instanceId, runtime.instanceId);
  assert.equal(trimmed.connectionEpoch, runtime.connectionEpoch);
  assert.equal(trimmed.seq, 2);
  assert.ok(Number.isSafeInteger(trimmed.trimmedRooms) && Number.isSafeInteger(trimmed.trimmedBytes));
  assert.equal(trimmed.pendingWritesPreserved, true);
  await state(false, 'stop', 4);
  assert.ok(!existsSync(descriptor));
  assert.equal((await request('daemon/status')).running, true);
  assert.deepEqual(await request('runtime/suspend', { ...runtime, seq: 3, budgetMs: 10_000 }), {
    ...runtime, seq: 3, suspended: true, documentLockReleased: true, encryptedLockReleased: true,
  });
  const files = join(data, 'loro', 'files.lock');
  assert.ok(existsSync(files));
  checkUnlocked(files);
  await denied(request('agent/start', { ...agent, seq: 5 }), CONFLICT, 'paused admission');
  await denied(request('runtime/resume', { ...runtime, seq: 3 }), CONFLICT, 'stale resume');
  return { machine, trimmedRooms: trimmed.trimmedRooms };
}

async function boot<T>(
  binary: string,
  home: string,
  data: string,
  next: boolean,
  run: (host: Host, socket: string, reconnect: () => Promise<Host>) => Promise<T>
) {
  const token = randomBytes(32).toString('hex');
  const proc = spawnOwned(binary, ['serve', '--data-dir', data, '--host-secret-stdin',
    '--defer-agent-subsystem'], {
    env: {
      ...isolatedEnvironment(home, data),
      LODY_PLATFORM: 'local',
      LODY_DISABLE_SHELL_ENV: '1',
      LODY_MCP_HTTP_DISABLED: '1',
      USER: 'test',
    },
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  let host: Host | undefined;
  try {
    const pid = proc.pid;
    assert.ok(pid, 'app-server did not spawn');
    proc.child.stdin!.on('error', () => { /* A failed boot is reported by the child exit. */ });
    proc.child.stdin!.end(token + '\n');
    const endpoint = await waitFor(async () => {
      assert.ok(proc.child.exitCode === null && proc.child.signalCode === null, 'app-server exited');
      const raw = await readFile(join(data, 'run', 'app-server.json'), 'utf8').catch(() => null);
      if (!raw) return;
      const metadata = JSON.parse(raw);
      if (metadata.pid !== pid) return;
      assert.equal(metadata.transport, 'raw-pipe-v1');
      assert.ok(metadata.endpoint.startsWith('unix://'));
      return String(metadata.endpoint).slice('unix://'.length);
    }, 30_000);
    const reconnect = async () => {
      await host?.conn.close('reconnect');
      host = await connect(endpoint, token, next);
      return host;
    };
    const owner = await reconnect();
    // A second connection with the *correct* token but the wrong desktop mode
    // must not preempt the live host, even when both speak the same protocol.
    await assert.rejects(connect(endpoint, token, !next),
      (error) => error instanceof AppServerTransportError && error.code === 'AUTH_FAILED');
    const result = await run(owner, endpoint, reconnect);
    assert.ok(host);
    const ack = await host.request('server/shutdown', { reason: 'user_exit' });
    assert.ok(ack.accepted === true && ack.shuttingDown === true);
    await host.conn.close('finished');
    const exited = await Promise.race([
      proc.exited,
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('app-server did not exit')), 15_000).unref();
      }),
    ]);
    assert.deepEqual(exited, { code: 0, signal: null });
    assertProcessGone(pid);
    await assertReleased(data);
    return result;
  } finally {
    try {
      await host?.conn.close('cleanup');
    } finally {
      await proc.stop();
    }
  }
}

export async function runNextHostLifecycleCheck(binary: string) {
  assert.ok(isAbsolute(binary) && existsSync(binary), 'LODY_APP_SERVER_BIN must be an absolute path');
  const root = await mkdtemp(join(tmpdir(), 'h5-'));
  const home = join(root, 'home');
  const data = join(root, 'data');
  try {
    await mkdir(home);
    await mkdir(data);
    await boot(binary, home, data, false, async ({ request }) => {
      await denied(request('agent/status'), FORBIDDEN, 'ordinary host');
      await denied(request('runtime/suspend'), FORBIDDEN, 'ordinary host pause');
      assert.equal((await request('daemon/start')).running, true);
      assert.equal((await request('agentSubsystem/enable')).enabled, true);
      await denied(request('agent/stop', { seq: 1 }), FORBIDDEN, 'ordinary host stop');
      assert.equal((await request('agentSubsystem/status')).enabled, true);
    });
    const previous = await boot(binary, home, data, true, async (host, socket, reconnect) => {
      const { machine, trimmedRooms } = await checkControls(host, data);
      const fresh = await reconnect();
      assert.equal(fresh.agent.serverInstanceId, host.agent.serverInstanceId);
      assert.ok(fresh.agent.connectionEpoch > host.agent.connectionEpoch);
      await denied(fresh.request('agent/status', host.agent), CONFLICT, 'stale host');
      await denied(fresh.request('runtime/resume', { ...host.runtime, seq: 4 }), CONFLICT, 'epoch');
      assert.deepEqual(await fresh.request('runtime/resume', { ...fresh.runtime, seq: 1 }), {
        ...fresh.runtime, seq: 1, resumed: true, identityVerified: true,
        permissionsVerified: true, observationsVerified: true,
      });
      await fresh.state(false);
      await verifyUi(fresh, socket);
      assert.equal(await fresh.state(true, 'start', 1), machine);
      return { machine, trimmedRooms, binding: fresh.agent };
    });
    await boot(binary, home, data, true, async (host) => {
      assert.notEqual(host.agent.serverInstanceId, previous.binding.serverInstanceId);
      await denied(host.request('agent/status', {
        ...previous.binding, connectionEpoch: host.agent.connectionEpoch,
      }), CONFLICT, 'previous process');
      await host.state(false);
      assert.equal((await host.request('daemon/start')).running, true);
      assert.equal(await host.state(true, 'start', 1), previous.machine);
    });
    return { ordinary: true, next: true, reconnect: true, reopen: true, trimmedRooms: previous.trimmedRooms };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runNextHostLifecycleCheck(process.env.LODY_APP_SERVER_BIN?.trim() ?? '')
    .then((report) => process.stdout.write(JSON.stringify(report) + '\n'))
    .catch((err) => {
      // No child stderr, environment, arguments or RPC payloads in diagnostics.
      const code = err instanceof AppServerRpcError ? err.rpcCode : err?.code;
      const line = err?.stack?.split('\n').find((s: string) => s.includes('next-host-lifecycle.mts'));
      process.stderr.write('H5 UDS failure ' + (code ?? 'unknown') + ' ' + (line?.trim() ?? '') + '\n');
      process.exitCode = 1;
    });
}
