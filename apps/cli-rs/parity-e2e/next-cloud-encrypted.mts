/**
 * The fixture child owns the execution machine on the disposable self-host.
 * An existing reader pairs via its own Rust app server and exits before
 * Electron takes the storage lease. A new reader pairs from Electron itself.
 * Only projected synthetic messages and acknowledgements cross fixture IPC.
 */
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, readFile, readdir, stat } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { Effect, Result } from '../../cli/node_modules/effect/dist/index.js';
import { AppServerPipeConnection } from '../../../packages/shared/src/node/app-server-pipe.ts';
import {
  assertLoopback, assertProcessGone, createIsolatedE2eeSandbox, isolatedEnvironment,
  readDaemonInfo, scanDirectoryForCanaries, spawnOwned, waitFor, type E2eeSandbox,
} from './e2ee-e2e-lib.mts';
import { DataPlaneTestClient, localIpc } from './harness.mts';
import type { MobileSelfhostServer as Server } from './mobile-selfhost-server.mts';
import type { NextCloudHistorySeed as Seed } from './next-cloud-seed.mts';

type Json = Record<string, any>;
type Profile = Pick<E2eeSandbox, 'homeDir' | 'dataDir'>;
type Device = Awaited<ReturnType<typeof openDevice>>;

async function access(server: Server, signal: AbortSignal) {
  const { convexUrl, siteUrl, testAccount, workspaceId } = server.readyInfo;
  const { origin, port } = assertLoopback(convexUrl);
  assert.ok(port && origin === convexUrl && origin === siteUrl);
  assert.match(workspaceId, /^ws-selfhost-[0-9a-f]{8}$/);
  assert.ok(testAccount.email === 'e2e@lody.local' && !server.readyInfo.daemonControl);
  async function request(path: string, body?: object, token?: string): Promise<Json> {
    const res = await fetch(origin + path, {
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      method: body ? 'POST' : 'GET',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: 'Bearer ' + token } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    assert.ok(res.ok, 'loopback request failed: ' + path);
    return await res.json() as Json;
  }
  const { email, password, userId } = testAccount;
  const session = await request('/api/auth/sign-in/email', { email, password });
  assert.ok(session.user?.id === userId && session.token, 'self-host sign-in failed');
  const verify = async () => {
    const current = await request('/api/auth/get-session', undefined, session.token);
    assert.ok(current?.user?.id === userId && current.session?.userId === userId);
    return { token: session.token as string, userId };
  };
  await verify();
  return {
    origin,
    request,
    authService: {
      getCachedSessionIdentity: () => ({ userId, generation: 1 }),
      getBootstrapSession: verify,
    },
    async create(intent: Json) {
      const { token } = await request('/api/auth/convex/token', undefined, (await verify()).token);
      assert.ok(typeof token === 'string' && token.length > 0);
      const result = await request('/api/action', {
        path: 'e2eeWorkspaces:create', args: [{ ...intent, developerMode: true }], format: 'json',
      }, token);
      assert.ok(result.status === 'success' && result.value?.workspaceId);
      return result.value.workspaceId as string;
    },
  };
}

async function openDevice(
  owner: E2eeSandbox,
  profile: Profile,
  account: Awaited<ReturnType<typeof access>>,
  signal: AbortSignal
) {
  const { AppServerHostControl } = await import('../../electron/src/main/services/app-server-host-control.ts');
  const { createHostRequestHandlers } = await import('../../electron/src/main/services/app-server-host-handlers.ts');
  const binary = process.env.LODY_APP_SERVER_BIN;
  assert.ok(binary && isAbsolute(binary));
  const { dataDir, homeDir } = profile;
  const { origin, authService } = account;
  const endpoint = join(dataDir, 'run', 'app-server.sock');
  const secret = randomBytes(32).toString('hex');
  signal.throwIfAborted();
  const proc = spawnOwned(binary, [
    'serve', '--data-dir', dataDir, '--host-secret-stdin', '--defer-agent-subsystem',
  ], {
    env: isolatedEnvironment(homeDir, dataDir, {
      LODY_AUTH_URL: origin, LODY_AUTH_SITE_URL: origin, LODY_SERVER_URL: origin,
      LODY_LORO_STREAMS_BASE_URL: origin, LODY_DESKTOP_SELFHOST_ORIGIN: origin,
      LODY_E2EE_DEV_CUSTODY: '1', LODY_LOG: 'warn', LODY_DISABLE_SHELL_ENV: '1',
    }),
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  owner.own(() => proc.stop());
  proc.child.stdin!.end(secret + '\n');
  await waitFor(async () => (await stat(endpoint).catch(() => null))?.isSocket() || undefined, 20000, signal);
  const host = new AppServerHostControl({
    endpoint, hostSecret: secret, requestTimeoutMs: 30000,
    requestHandlers: createHostRequestHandlers({
      dataDir, packaged: false, devCustody: true, authService, selfhostOrigin: origin,
      authSiteOrigin: origin, controlApiOrigin: origin, fetchFn: fetch,
      // Exercise the same unpackaged E2E custody as Electron. Any attempt
      // to touch the workstation's actual keychain must fail.
      get safeStorage(): never { throw new Error('unexpected OS keychain access'); },
    }),
  });
  await host.connect();
  const minted = await host.mintUiToken({ ttlMs: 60000 });
  const ui = await AppServerPipeConnection.connect({
    ipcPath: endpoint, role: 'ui_client', token: minted.uiToken,
    clientInstanceId: 'selfhost-' + randomUUID(), capabilities: ['wire_v1'], requestTimeoutMs: 45000,
  });
  await host.startDaemon();
  const execute = async (command: Json) => {
    const { reply } = await ui.request<{ reply: Json }>('client/execute', { command });
    return reply.kind === 'json' ? reply.data : reply;
  };
  return {
    host, dataDir, pid: proc.pid!,
    secure: (workspace_id: string, action: string, payload: Json = {}) =>
      execute({ domain: 'e2ee', action, workspace_id, payload }),
    dw: (action: string, payload: Json) =>
      execute({ domain: 'extended', namespace: 'desktopWorkspace', schema_version: 1, action, payload }),
    async close() {
      await ui.close('test_done');
      const result = await host.shutdownServer({ reason: 'user_exit' });
      assert.equal(result.accepted, true);
      host.close();
      assert.deepEqual(await proc.exited, { code: 0, signal: null });
      assertProcessGone(proc.pid!);
    },
  };
}

type Vault = { workspaceId: string; name: string; genesisHash: string };

async function approveDesktop(owner: Device, vault: Vault, pairingString: string) {
  const { workspaceId } = vault;
  const request = { hints: [vault], pairingString };
  const preview = await owner.secure('__account__', 'desktop_inspect_account_pairing', request);
  const { workspaces, requestId } = preview;
  assert.ok(typeof requestId === 'string' && requestId.length > 0 && !preview.unavailable.length);
  assert.ok(workspaces.length === 1 && workspaces[0].workspaceId === workspaceId &&
    !workspaces[0].admitted && typeof workspaces[0].deviceId === 'string');
  const approved = await owner.secure('__account__', 'desktop_approve_account_pairing', {
    ...request, requestId, workspaceIds: [workspaceId],
  });
  assert.ok(approved.workspaces.length === 1 && approved.workspaces[0].workspaceId === workspaceId &&
    approved.workspaces[0].outcome === 'admitted');
  return workspaces[0].deviceId as string;
}

async function pairDesktop(owner: Device, desktop: Device, vault: Vault) {
  const { workspaceId, genesisHash } = vault;
  const pairing = (device: Device, action: string) =>
    device.secure('__account__', action, { hints: [vault] });
  const pending = await pairing(desktop, 'desktop_request_account_pairing');
  assert.ok(pending.status === 'waiting' && pending.direction === 'requester-shows');
  const { pairingString } = pending;
  assert.ok(typeof pairingString === 'string' && pairingString.length > 0);
  const approved = await approveDesktop(owner, vault, pairingString);
  const joined = await pairing(desktop, 'desktop_account_pairing_request');
  assert.ok(joined.status === 'joined' && joined.workspaces[0].approval === 'approved');
  const opened = await desktop.secure(workspaceId, 'desktop_open');
  assert.ok(opened.hasCurrentKey && opened.genesisHash === genesisHash && opened.deviceId === approved);
  await desktop.close();
  return opened.deviceId as string;
}

/** A single native display can deliver one synthetic request directly to
 * this signed-in peer. Neither the renderer nor Playwright sees the code. */
async function receiveDisplay(
  box: E2eeSandbox, signal: AbortSignal, approve: (pairingString: string) => Promise<void>
) {
  const protocol = await import('../../../packages/e2ee-core/src/protocol/index.ts');
  const endpoint = join(box.root, 'scan-' + randomUUID() + '.sock');
  signal.throwIfAborted();
  const root = await stat(box.root);
  assert.ok((root.mode & 0o077) === 0);
  signal.throwIfAborted();
  let active: Socket | undefined;
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    if (active || signal.aborted) return socket.destroy();
    active = socket;
    server.close();
    socket.setTimeout(25_000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    let frame = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      if (frame.length + chunk.length > 1024) return socket.destroy();
      frame += chunk;
    });
    socket.once('end', () => {
      const inspect = async () => {
        const { code, verification } = JSON.parse(frame);
        frame = '';
        assert.ok(typeof code === 'string' && code.length <= 256);
        assert.ok(typeof verification === 'string' && /^(?:[0-9A-F]{4} ){7}[0-9A-F]{4}$/.test(verification));
        const secret = Result.getOrThrow(protocol.parsePairingString(code));
        try {
          const keys = Result.getOrThrow(protocol.derivePairingKeys(secret));
          try {
            const lookup = Buffer.from(keys.lookupId).toString('hex').toUpperCase();
            assert.ok(lookup === verification.replaceAll(' ', ''));
          } finally {
            protocol.disposePairingKeys(keys);
          }
        } finally {
          secret.fill(0);
        }
        signal.throwIfAborted();
        await approve(code);
      };
      void inspect().then(() => socket.end('ok'), () => socket.destroy());
    });
  });
  box.own(async () => {
    active?.destroy();
    if (server.listening) await new Promise<void>((done) => server.close(() => done()));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', () => reject(new Error('pairing_display_unavailable')));
    server.listen({ path: endpoint, signal }, resolve);
  });
  await chmod(endpoint, 0o600);
  return endpoint;
}

/** The peer is a distinct authenticated machine. Only the local control
 * socket of this owned process can install the scripted ACP and its project. */
async function admitMachine(owner: Device, server: Server, workspaceId: string, signal: AbortSignal) {
  const command = process.env.LODY_SCRIPTED_ACP_BIN;
  assert.ok(command && isAbsolute(command));
  const initial = await owner.host.agentSubsystem.enable();
  const machineId = initial.machineId;
  assert.ok(machineId);
  if (!initial.cloudSyncActive) {
    await waitFor(async () => {
      const state = await owner.host.agentSubsystem.status();
      assert.ok(state.machineId === machineId);
      return state.cloudSyncActive ? true : undefined;
    }, 15000, signal);
  }
  const prepared = await owner.secure(workspaceId, 'desktop_prepare_local_agent');
  assert.equal(prepared.admitted, false);
  const admitted = await owner.secure(workspaceId, 'desktop_admit_local_agent', {
    pairingSessionId: prepared.pairingSessionId,
  });
  assert.ok(admitted.admitted && admitted.ready);
  return registerEncryptedExecutor({
    dataDir: owner.dataDir, pid: owner.pid, projectDir: server.projectDir,
    eventLog: server.acpEventLogPath, machineId, workspaceId, command, signal,
  });
}

function errorCode(value: unknown) {
  return typeof value === 'string' && /^[A-Z_a-z-]{1,60}$/.test(value) ? value : 'unknown';
}

/** An accepted activation does not establish that this workspace is mounted.
 * Observe the same machine's unlocked state, then join its real encrypted
 * Meta room as in the daemon pairing journeys before registering the project. */
export async function registerEncryptedExecutor(input: {
  dataDir: string;
  pid: number;
  projectDir: string;
  eventLog: string;
  command: string;
  machineId: string;
  workspaceId: string;
  signal?: AbortSignal;
}) {
  const { dataDir, pid, projectDir, eventLog, command, machineId, workspaceId, signal } = input;
  const run = await readDaemonInfo(dataDir);
  assert.equal(run.pid, pid, 'executor daemon was replaced');
  const probe = localIpc.makeLocalProbeClientSocket({ socketPath: run.socketPath, token: run.token });
  let stage = 'missing';
  await waitFor(async () => {
    const state: Json = await Effect.runPromise(probe.state());
    assert.ok(state.pid === pid && state.machineId === machineId, 'executor identity changed');
    const workspace = state.e2ee?.workspaces?.find((w: Json) => w.workspaceId === workspaceId);
    stage = workspace ? errorCode(workspace.state) : 'missing';
    return workspace?.state === 'unlocked' && workspace.allowsWrites ? true : undefined;
  }, 20_000, signal).catch(() => {
    throw new Error('executor could not unlock encrypted workspace: ' + stage);
  });
  assert.ok('dataPlaneSocketPath' in run && typeof run.dataPlaneSocketPath === 'string');
  const reader = new DataPlaneTestClient(run.dataPlaneSocketPath, run.token);
  try {
    await reader.connect();
    await reader.join(workspaceId, 'unlock-probe-' + randomUUID(), { scope: 'meta' });
  } finally {
    reader.close();
  }
  const ipc = localIpc.makeLocalControlClientSocket({
    socketPath: run.controlSocketPath, token: run.token,
  });
  // The Rust daemon accepts the same workspace selector for list and add.
  const request = { type: 'local-project/list', machineId, workspace: workspaceId } as const;
  let mount = 'unavailable';
  await waitFor(async () => {
    mount = 'unavailable';
    const listing: Json = await Effect.runPromise(ipc.projectControl(request));
    mount = errorCode(listing.error);
    if (!listing.ok && listing.error === 'local_project_not_found') return undefined;
    assert.ok(listing.ok && listing.result.workspaces.some((w: Json) => w.workspaceId === workspaceId),
      'executor could not list test workspace: ' + errorCode(listing.error));
    return true;
  }, 15_000, signal).catch(() => {
    throw new Error('executor could not mount the test workspace: ' + mount);
  });
  const added: Json = await Effect.runPromise(ipc.projectControl({
    type: 'local-project/add', machineId, rootPath: projectDir, workspace: workspaceId,
  }));
  assert.ok(added.ok && added.type === 'local-project/add' && added.result.localProjectId,
    'executor could not register the test project: ' + errorCode(added.error));
  const { localProjectId, rootPath, name } = added.result;
  const agent = { cliType: 'custom', agentType: 'scripted-acp', agentConfigId: randomUUID() };
  const saved: Json = await Effect.runPromise(ipc.machineRpc({
    machineId, workspaceId, method: 'machine/agent-config',
    params: {
      action: 'save', expectedRevision: null, operationId: randomUUID(),
      config: {
        id: agent.agentConfigId, machineId, cliType: agent.cliType, agentType: agent.agentType,
        name: 'Scripted ACP', description: 'Isolated encrypted turn fixture', env: {},
        customAcp: { command, args: ['--event-log', eventLog] },
      },
    },
  }));
  assert.ok(saved.ok && saved.result?.outcome?.ok, 'executor could not save its private Agent: ' +
    errorCode(saved.error ?? saved.result?.outcome?.error?.code));
  return { machineId, agent, project: { kind: 'local', localProjectId, rootPath, name } };
}

async function seedHistory(
  device: Device,
  seed: Seed,
  userId: string,
  target: Awaited<ReturnType<typeof admitMachine>>
) {
  const { workspaceId, sessionId, messages, title } = seed;
  const { machineId, project, agent } = target;
  const latest = messages.at(-1)!.id;
  const meta = await device.dw('commit', {
    workspaceId,
    command: {
      kind: 'upsert-doc', docId: 'session-' + sessionId,
      patch: {
        id: sessionId, title, titleSource: 'user', machineId, project, userId, ...agent,
        isArchived: false, historyBackend: 'roost', status: { type: 'idle' },
        latestUserMsgId: latest, lastHandledUserMsgId: latest,
        createdAt: '2026-12-22T00:00:00.000Z', updatedAt: '2026-12-22T00:00:01.000Z',
      },
    },
  });
  assert.equal(meta.outcome, 'committed');
  for (const [i, { id, text, role }] of messages.entries()) {
    const timestamp = '2026-12-22T00:00:0' + i + '.000Z';
    const inputConfig = { prompt: text, ...agent };
    const { e2eeIntent } = await device.secure(workspaceId, 'desktop_prepare_dispatch', {
      targetMachineId: machineId, input: { sessionId, userTurnId: id, userId, timestamp, inputConfig },
    });
    assert.ok(typeof e2eeIntent === 'string' && e2eeIntent.length > 0);
    const result = await device.dw('roostAcceptUserTurn', {
      workspaceId, sessionId,
      entry: {
        id, userId, role, timestamp, inputConfig, e2eeIntent, status: 'handled',
        finished: true, items: [{ type: 'text', text }],
      },
    });
    assert.ok(result.turnId === id && result.active);
  }
  assert.equal(await device.dw('roostSync', { workspaceId, sessionId, timeoutMs: 30000 }), true);
  await device.dw('waitForContentRemote', { workspaceId, timeoutMs: 30000 });
}

async function observe(
  owner: Device, server: Server, seed: Seed, phase: 'sent' | 'stopped', signal: AbortSignal
): Promise<Seed> {
  const { workspaceId, sessionId } = seed;
  const stages = phase === 'sent' ? ['sent'] : ['sent', 'stopped'];
  const expected = seed.messages.length + stages.length * 2;
  return waitFor(async () => {
    if (!existsSync(server.acpEventLogPath)) return;
    const log = await readFile(server.acpEventLogPath, 'utf8');
    const events = log.split('\n').slice(0, -1).map((line) => JSON.parse(line) as Json);
    for (const stage of stages) {
      const marked = events.filter((event) => event.marker === 'cloud-' + stage + '-' + sessionId);
      const started = marked.filter((event) => event.event === 'prompt-start');
      const ended = marked.filter((event) => event.event === 'prompt-end');
      assert.ok(started.length <= 1 && ended.length <= 1, 'duplicate encrypted execution');
      const start = started[0];
      const end = ended[0];
      if (!start || !end) return;
      assert.ok(start.session_id && start.session_id === end.session_id && start.pid === end.pid);
      assert.equal(end.stop_reason, stage === 'sent' ? 'end_turn' : 'cancelled');
      if (stage === 'stopped' && !events.slice(events.indexOf(start) + 1).some((event) =>
        event.event === 'session-cancel' && event.pid === start.pid && event.session_id === start.session_id
      )) return;
    }
    // Read on the execution machine, independently of the Electron projection.
    const rows: Json[] = await owner.dw('roostReadSnapshot', { workspaceId, sessionId });
    assert.ok(rows.length <= expected);
    if (rows.length < expected) return;
    const user = rows.at(-2)!;
    const assistant = rows.at(-1)!;
    if (!assistant.finished || user.status !== (phase === 'sent' ? 'handled' : 'canceled')) return;
    assert.ok(assistant.role === 'assistant' && assistant.userTurnId === user.id && user.role === 'user');
    const messages = rows.map(({ id, role, items }) => {
      assert.ok(typeof id === 'string' && (role === 'user' || role === 'assistant'));
      const text = items.filter((item: Json) => item.type === 'text').map((item: Json) => item.text).join('');
      return { id, role, text };
    });
    assert.equal(new Set(messages.map((item) => item.id)).size, expected);
    return { ...seed, messages };
  }, 30000, signal);
}

async function prepare(server: Server, box: E2eeSandbox, signal: AbortSignal, fresh: boolean) {
  const homeDir = process.env.HOME;
  const dataDir = process.env.LODY_DATA_DIR;
  assert.ok(homeDir && dataDir && process.env.LODY_E2E === '1');
  const root = dirname(dataDir);
  assert.ok(/^le2-[a-z0-9]+$/i.test(basename(root)) && dataDir === join(root, 'd') && homeDir === join(root, 'h'));
  assert.equal((await readdir(dataDir)).length, 0, 'expected a new isolated desktop directory');
  const account = await access(server, signal);
  const owner = await openDevice(box, box, account, signal);
  const userId = server.readyInfo.testAccount.userId;
  const requestId = randomUUID();
  const name = 'Paired desktop vault';
  const { genesisHashHex, ...intent } = await owner.secure('__account__', 'desktop_prepare_creation', {
    accountId: userId, name, requestId, slug: 'desktop-' + requestId.slice(0, 8),
  });
  const workspaceId = await account.create(intent);
  await owner.secure(workspaceId, 'desktop_record_created', { requestId, genesisHash: genesisHashHex });
  const status = await owner.secure(workspaceId, 'desktop_open', { expectedAccountId: userId });
  assert.ok(status.genesisHash === genesisHashHex && status.hasCurrentKey);
  assert.equal(await owner.dw('available', { workspaceId }), true);
  const vault = { workspaceId, name, genesisHash: genesisHashHex };
  let desktopId: string | undefined;
  if (!fresh) {
    const reader = await openDevice(box, { homeDir, dataDir }, await access(server, signal), signal);
    desktopId = await pairDesktop(owner, reader, vault);
    assert.ok(desktopId !== status.deviceId);
  }
  const machine = await admitMachine(owner, server, workspaceId, signal);

  const sessionId = randomUUID();
  const canaries = {
    title: 'Encrypted thread ' + randomUUID(),
    history: 'Private history ' + randomUUID(),
    sent: 'cloud-sent-' + sessionId,
    stopped: 'cloud-stopped-' + sessionId,
    answer: 'Delivered once ' + sessionId.slice(0, 8),
    control: 'Plaintext audit ' + randomUUID(),
  };
  for (const [label, text] of Object.entries(canaries)) {
    assert.ok((await account.request('/__audit/canaries', { label, text })).ok);
  }
  const seed: Seed = {
    workspaceId, sessionId, title: canaries.title,
    messages: ['first', 'second'].map((suffix) => ({
      id: randomUUID(), role: 'user', text: canaries.history + ' ' + suffix,
    })),
  };
  await seedHistory(owner, seed, userId, machine);
  // A real plain workspace write is the positive control for both audits.
  const plain = { workspaceId: server.readyInfo.workspaceId };
  assert.equal(await owner.dw('available', plain), true);
  const written = await owner.dw('commit', {
    ...plain,
    command: { kind: 'upsert-doc', docId: 'session-' + randomUUID(), patch: { title: canaries.control } },
  });
  assert.equal(written.outcome, 'committed');
  await owner.dw('waitForContentRemote', { ...plain, timeoutMs: 30000 });
  return { owner, seed, vault, desktopId, canaries, account };
}

export function createEncryptedJourney(server: Server, signal: AbortSignal, fresh: boolean) {
  const box = createIsolatedE2eeSandbox();
  const prepared = prepare(server, box, signal, fresh);
  let listening = false;
  let stopped = false;
  let revoked = false;
  return {
    seed: async () => (await prepared).seed,
    async pairingSocket() {
      const current = await prepared;
      assert.ok(fresh && !listening && !current.desktopId && !revoked);
      listening = true;
      return receiveDisplay(box, signal, async (code) => {
        current.desktopId = await approveDesktop(current.owner, current.vault, code);
      });
    },
    async observe(phase: 'sent' | 'stopped') {
      assert.ok(!revoked);
      const { owner, seed } = await prepared;
      const result = await observe(owner, server, seed, phase, signal);
      if (phase === 'stopped') stopped = true;
      return result;
    },
    async revoke() {
      const { owner, desktopId, seed: { workspaceId } } = await prepared;
      assert.ok(desktopId && !revoked && (fresh ? listening : stopped));
      const state = await owner.secure(workspaceId, 'desktop_management_state');
      const target = state.devices.find((device: Json) => device.deviceId === desktopId);
      assert.ok(target?.kind === 'personal' && !target.self && target.mayRevokeAndRotate);
      const result = await owner.secure(workspaceId, 'desktop_revoke_device_and_rotate', {
        signingPublicKey: target.key,
      });
      assert.ok(result.ok);
      const after = await owner.secure(workspaceId, 'desktop_management_state');
      assert.equal(after.epoch, state.epoch + 1);
      assert.ok(!after.devices.some((device: Json) => device.deviceId === desktopId));
      revoked = true;
      return true;
    },
    async audit() {
      assert.ok(revoked);
      const { owner, account, canaries } = await prepared;
      await owner.close();
      const findings = await account.request('/__audit/violations');
      assert.ok(Array.isArray(findings) && findings.length > 0, 'missing wire control');
      assert.ok(findings.every((hit: Json) => hit.label === 'control'), 'plaintext on encrypted wire');
      const hits = (await scanDirectoryForCanaries(dirname(server.dataDir), canaries))
        .filter((hit) => hit.path.includes('riverrun'));
      assert.ok(hits.length > 0, 'missing Riverrun control');
      assert.ok(hits.every((hit) => hit.label === 'control'), 'plaintext in encrypted storage');
      return true;
    },
    close: () => box.close(),
  };
}
