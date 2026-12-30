/**
 * Live self-host E2EE journey for the compiled `lody-app-server` (`--features connected`) over
 * its real Unix socket: a `DesktopHost` connection owns KEK custody (AES-256-GCM under an
 * in-test 32-byte host key) and a minted `UiClient` connection drives an encrypted workspace
 * against `mobile-selfhost-server.mts --split-origins` (HTTPS loopback CA via `SSL_CERT_FILE`).
 *
 * Proves: `phase`/`canSealWrites`/`installedEpochs` after creation, encrypted Today sync with
 * zero canary hits on the wire and in Riverrun, standard local SQLite, clean shutdown,
 * cold-restart readback and wrong-KEK rejection.
 * LODY_PARITY_NEXT_E2EE=1 also opens that custody from a managed Desktop Next
 * process, using the signed-in test session and the real UiClient protocol.
 * Set it to roost to additionally admit and revoke the isolated test machine
 * and read its signed conversation across a cold restart.
 * Set it to receive to pair another personal device and collect a rotated
 * key on that device after a cold restart.
 * Set it to send to also run the real scripted ACP on the peer's machine,
 * submit two encrypted turns, look up their receipts and stop the second.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  AppServerPipeConnection,
  AppServerRpcError,
} from '../../../packages/shared/src/node/app-server-pipe.ts';
import {
  assertProcessGone,
  isolatedEnvironment,
  repoRoot,
  resolveScriptedAcpBinary,
  runCommand,
  scanDirectoryForCanaries,
  spawnOwned,
  waitFor,
} from './e2ee-e2e-lib.mts';
import { registerEncryptedExecutor } from './next-cloud-encrypted.mts';
import {
  startMobileSelfhostServer,
  type MobileSelfhostReadyInfo,
} from './mobile-selfhost-server.mts';

type Json = Record<string, any>;

const cliReq = createRequire(new URL('../../cli/package.json', import.meta.url));
const { LoroDoc } = cliReq('loro-crdt');

const TODAY_DATE = '2026-12-17';
const E2EE_ACCOUNT_WORKSPACE = '__account__';
const journey = process.env.LODY_PARITY_NEXT_E2EE;
const nextSend = journey === 'send';
const nextReceive = nextSend || journey === 'receive';
const nextRoost = nextReceive || journey === 'roost';
const desktopNext = nextRoost || journey === '1';

async function resolveAppServerBinary() {
  const override = process.env.LODY_APP_SERVER_BIN?.trim();
  if (override) return override;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CARGO_PROFILE_DEV_DEBUG: '0',
    CARGO_INCREMENTAL: '0',
  };
  await runCommand(
    'cargo',
    [
      'build',
      '--locked',
      '--manifest-path',
      'apps/cli-rs/Cargo.toml',
      '-p',
      'lody-app-server',
      '--features',
      desktopNext ? 'connected,desktop-next' : 'connected',
    ],
    env
  );
  return join(repoRoot, 'apps/cli-rs/target/debug/lody-app-server');
}

/**
 * `DesktopHost` reverse RPC: KEK custody as AES-256-GCM bound to `(namespace, keyId)` under
 * `hostKey`, and the signed-in Better Auth session for `host/auth-token`.
 */
function hostHandlers(
  hostKey: Buffer,
  sessionToken: string,
  calls: { wrap: number; unwrap: number },
  managed?: ManagedHost
) {
  const aad = (p: Json) => Buffer.from(`${p.namespace}\0${p.keyId}`);
  return {
    'host/auth-token': (p: Json) =>
      managed ? managed.auth(p) : { token: sessionToken },
    'host/kek-wrap': (p: Json) => {
      calls.wrap += 1;
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', hostKey, iv).setAAD(aad(p));
      const body = Buffer.concat([
        cipher.update(Buffer.from(p.plaintextKekB64, 'base64')),
        cipher.final(),
      ]);
      const wrapped = Buffer.concat([iv, cipher.getAuthTag(), body]);
      return { keyId: p.keyId, wrappedKekB64: wrapped.toString('base64') };
    },
    'host/kek-unwrap': (p: Json) => {
      calls.unwrap += 1;
      if (typeof p.wrappedKekB64 !== 'string')
        throw new AppServerRpcError({ rpcCode: -32004, message: 'kek not stored by this host' });
      const wrapped = Buffer.from(p.wrappedKekB64, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', hostKey, wrapped.subarray(0, 12))
        .setAAD(aad(p))
        .setAuthTag(wrapped.subarray(12, 28));
      let plain: Buffer;
      try {
        plain = Buffer.concat([decipher.update(wrapped.subarray(28)), decipher.final()]);
      } catch {
        throw new AppServerRpcError({ rpcCode: -32003, message: 'host kek unwrap rejected' });
      }
      return { plaintextKekB64: plain.toString('base64') };
    },
  } as const;
}

function httpsJson(
  url: string,
  ca: Buffer,
  body?: unknown,
  extraHeaders?: Record<string, string>
): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = request(
      url,
      {
        method: payload ? 'POST' : 'GET',
        ca,
        headers: {
          ...extraHeaders,
          ...(payload
            ? { 'content-type': 'application/json', 'content-length': payload.length }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : null });
        });
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    req.end(payload);
  });
}

/** Counts content canaries in every file below `dir` (UTF-8, hex, Base64 encodings). */
async function countHits(dir: string, canaries: Record<string, string>) {
  return scanDirectoryForCanaries(dir, canaries);
}

async function filesBelow(dir: string): Promise<string[]> {
  return (await readdir(dir, { recursive: true, withFileTypes: true }))
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name));
}

/** `v2_meta.schema_version` of a namespace database, read from a private copy. */
async function namespaceSchemaVersion(dbPath: string, scratch: string) {
  const copy = join(scratch, `schema-${randomBytes(4).toString('hex')}.sqlite3`);
  await copyFile(dbPath, copy);
  for (const suffix of ['-wal', '-shm'])
    if (existsSync(dbPath + suffix)) await copyFile(dbPath + suffix, copy + suffix);
  const db = new DatabaseSync(copy);
  try {
    const row = db.prepare("SELECT v FROM v2_meta WHERE k = 'schema_version'").get() as
      | { v: unknown }
      | undefined;
    return row ? Number(row.v) : null;
  } finally {
    db.close();
  }
}

interface ManagedHost {
  env: NodeJS.ProcessEnv;
  auth: (params: Json) => Promise<Json>;
}

function nextHost(
  ready: MobileSelfhostReadyInfo,
  serverId: string,
  ca: Buffer,
  sessionToken: string,
  executorKey?: string
): ManagedHost {
  const site = new URL(ready.siteUrl).origin;
  return {
    env: {
      LODY_AUTH_URL: ready.convexUrl,
      LODY_AUTH_SITE_URL: ready.siteUrl,
      LODY_SERVER_URL: ready.workerUrl,
      LODY_LORO_STREAMS_BASE_URL: ready.streamsUrl ?? ready.workerUrl,
      LODY_DESKTOP_SELFHOST_ORIGIN: ready.convexUrl,
    },
    async auth(params) {
      if (params.serverId !== serverId || params.targetOrigin !== site) {
        return {};
      }
      // Only the isolated execution machine may obtain the self-host's
      // synthetic CLI key, through the ordinary authenticated host request.
      const token =
        params.credentialKind === 'cli_api_key'
          ? executorKey
          : params.credentialKind === undefined
            ? sessionToken
            : undefined;
      if (!token) return {};
      // Revalidate at the issuer for every reverse request. The test must
      // fail closed even if the app server still has a cached Convex JWT.
      const current = await httpsJson(site + '/api/auth/get-session', ca, undefined, {
        authorization: `Bearer ${sessionToken}`,
      });
      const userId = current.json?.user?.id;
      if (
        current.status !== 200 ||
        typeof userId !== 'string' ||
        userId !== ready.testAccount.userId ||
        current.json?.session?.userId !== userId
      ) {
        return {};
      }
      return { token, userId };
    },
  };
}

interface Launch {
  pid: number;
  host: AppServerPipeConnection;
  ui: AppServerPipeConnection;
  calls: { wrap: number; unwrap: number };
  exec: (command: Json) => Promise<any>;
  dw: (action: string, payload: Json) => Promise<any>;
  shutdown: () => Promise<void>;
}

async function launchAppServer(args: {
  binary: string;
  dataDir: string;
  homeDir: string;
  caCertPath: string;
  hostKey: Buffer;
  sessionToken: string;
  serverId: string;
  managed?: ManagedHost;
  own: (cleanup: () => Promise<unknown>) => void;
}): Promise<Launch> {
  const secret = randomBytes(32).toString('hex');
  const socket = join(args.dataDir, 'run', 'app-server.sock');
  const proc = spawnOwned(
    args.binary,
    [
      'serve',
      '--data-dir',
      args.dataDir,
      '--host-secret-stdin',
      ...(args.managed ? ['--defer-agent-subsystem'] : []),
    ],
    {
      env: {
        ...isolatedEnvironment(args.homeDir, args.dataDir),
        ...args.managed?.env,
        NO_PROXY: 'localhost,127.0.0.1,::1',
        SSL_CERT_FILE: args.caCertPath,
        LODY_CA_BUNDLE: args.caCertPath,
        LODY_LOG: process.env.LODY_LOG ?? 'warn',
      },
      stdio: ['pipe', 'ignore', 'inherit'],
    }
  );
  args.own(() => proc.stop());
  proc.child.stdin!.end(secret + '\n');
  await waitFor(
    async () => (await stat(socket).catch(() => null))?.isSocket() || undefined,
    30_000
  );

  const calls = { wrap: 0, unwrap: 0 };
  const handlers = hostHandlers(args.hostKey, args.sessionToken, calls, args.managed);
  const host = await AppServerPipeConnection.connect({
    ipcPath: socket,
    role: 'desktop_host',
    token: secret,
    clientInstanceId: `live-host-${randomBytes(4).toString('hex')}`,
    capabilities: ['wire_v1', 'host_control'],
    requestTimeoutMs: 60_000,
  });
  host.onRequest(async (req) => {
    const handler = handlers[req.method as keyof typeof handlers];
    if (!handler)
      throw new AppServerRpcError({ rpcCode: -32601, message: `no host handler ${req.method}` });
    return handler(req.params as Json);
  });
  assert.equal(host.handshakeResult.role, 'desktop_host');

  const minted = await host.request<{ uiToken: string; role: string }>('ui/mint-token', {
    ttlMs: 120_000,
  });
  assert.equal(minted.role, 'ui_client');
  const ui = await AppServerPipeConnection.connect({
    ipcPath: socket,
    role: 'ui_client',
    token: minted.uiToken,
    clientInstanceId: `live-ui-${randomBytes(4).toString('hex')}`,
    capabilities: ['wire_v1'],
    requestTimeoutMs: 60_000,
  });
  assert.equal(ui.handshakeResult.role, 'ui_client');
  await assert.rejects(ui.request('server/shutdown', { reason: 'user_exit' }), AppServerRpcError);

  const started = await host.request<Json>('daemon/start', {});
  assert.equal(started.activeServerId, args.serverId);

  const exec = async (command: Json) => {
    const out = await ui.request<{ reply: Json }>('client/execute', { command });
    return out.reply.kind === 'json' ? out.reply.data : out.reply;
  };
  const dw = (action: string, payload: Json) =>
    exec({
      domain: 'extended',
      namespace: 'desktopWorkspace',
      action,
      schema_version: 1,
      payload,
    });

  const shutdown = async () => {
    await ui.close('test_done').catch(() => {});
    const result = await host.request<Json>('server/shutdown', { reason: 'user_exit' });
    assert.equal(result.accepted, true);
    await host.close('test_done').catch(() => {});
    assert.deepEqual(await proc.exited, { code: 0, signal: null });
    assertProcessGone(proc.pid!);
    const locks = (await filesBelow(args.dataDir)).filter((f) => f.endsWith('.lock'));
    assert.ok(
      locks.some((f) => f.endsWith('app-server.lock')) &&
        locks.some((f) => f.endsWith('storage.lock')) &&
        locks.some((f) => f.endsWith(join('loro', 'files.lock'))),
      `expected app-server/storage/files locks, saw ${locks.map((f) => relative(args.dataDir, f))}`
    );
    for (const lock of locks) {
      if (process.platform === 'darwin') {
        execFileSync('perl', [
          '-MFcntl=:flock',
          '-e',
          'open(my $f, "+<", $ARGV[0]) or die $!; flock($f, LOCK_EX | LOCK_NB) or die $!',
          lock,
        ]);
      } else execFileSync('flock', ['-n', lock, 'true']);
    }
  };

  return { pid: proc.pid!, host, ui, calls, exec, dw, shutdown };
}

async function openDocSnapshot(s: Launch, workspaceId: string, docId: string): Promise<Buffer> {
  const observationId = randomUUID();
  let resolveSnap!: (buf: Buffer) => void;
  let rejectSnap!: (err: Error) => void;
  const snapPromise = new Promise<Buffer>((resolve, reject) => {
    resolveSnap = resolve;
    rejectSnap = reject;
  });
  const timer = setTimeout(() => {
    rejectSnap(new Error(`timed out waiting for openDoc snapshot on ${docId}`));
  }, 30_000);
  const stop = s.ui.onNotification((note) => {
    if (note.method !== 'desktop-workspace/event') return;
    const p = note.params as Json | undefined;
    if (p?.channel !== 'doc') return;
    if (p.payload?.observationId !== observationId) return;
    const ev = p.payload?.event;
    if (ev?.kind === 'snapshot' && typeof ev.file?.$bytes === 'string') {
      clearTimeout(timer);
      resolveSnap(Buffer.from(ev.file.$bytes, 'base64'));
    }
  });
  try {
    await s.dw('openDoc', { workspaceId, docId, observationId });
    return await snapPromise;
  } finally {
    clearTimeout(timer);
    stop();
    await s.dw('release', { observationId }).catch(() => {});
  }
}

async function createEncryptedWorkspace(
  s: Launch,
  ready: { convexUrl: string; siteUrl: string },
  ca: Buffer,
  userId: string,
  sessionToken: string,
  name: string,
  slug: string
): Promise<string> {
  const requestId = randomUUID();
  const { genesisHashHex, ...intent } = await s.exec({
    domain: 'e2ee',
    action: 'desktop_prepare_creation',
    workspace_id: E2EE_ACCOUNT_WORKSPACE,
    payload: { accountId: userId, requestId, name, slug },
  });
  const tokRes = await httpsJson(ready.siteUrl + '/api/auth/convex/token', ca, undefined, {
    authorization: `Bearer ${sessionToken}`,
  });
  assert.equal(tokRes.status, 200);
  const convexToken: string = tokRes.json.token;
  const createRes = await httpsJson(
    ready.convexUrl + '/api/action',
    ca,
    {
      path: 'e2eeWorkspaces:create',
      args: [{ ...intent, developerMode: true }],
      format: 'json',
    },
    { authorization: `Bearer ${convexToken}` }
  );
  assert.equal(createRes.status, 200);
  assert.equal(createRes.json.status, 'success', 'encrypted workspace creation failed');
  const workspaceId: string = createRes.json.value.workspaceId;
  assert.match(workspaceId, /\S/);
  await s.exec({
    domain: 'e2ee',
    action: 'desktop_record_created',
    workspace_id: workspaceId,
    payload: { requestId, genesisHash: genesisHashHex },
  });
  await s.exec({
    domain: 'e2ee',
    action: 'desktop_open',
    workspace_id: workspaceId,
    payload: {},
  });
  return workspaceId;
}

/** Establish the second device exclusively via the existing account pairing
 * protocol. No keys, account files or storage are copied between devices. */
async function pairPersonalDevice(owner: Launch, peer: Launch, status: Json, userId: string) {
  const { workspaceId, genesisHash } = status;
  assert.ok(typeof genesisHash === 'string' && genesisHash.length > 0);
  const hints = [{ workspaceId, genesisHash, name: 'App Server Vault' }];
  const pairing = (s: Launch, action: string, payload: Json = {}) =>
    s.exec({ domain: 'e2ee', action, workspace_id: E2EE_ACCOUNT_WORKSPACE, payload: { hints, ...payload } });
  await nextValue(peer, { op: 'list' });
  await nextDenied(peer, { op: 'encryptedReceive', workspaceId }, 'unauthorized');
  assert.equal(peer.calls.unwrap, 0);
  const request = await pairing(peer, 'desktop_request_account_pairing');
  assert.equal(request.status, 'waiting');
  assert.equal(request.direction, 'requester-shows');
  const { pairingString } = request;
  assert.ok(typeof pairingString === 'string' && pairingString.length > 0);
  const { requestId } = await pairing(owner, 'desktop_inspect_account_pairing', { pairingString });
  assert.ok(typeof requestId === 'string' && requestId.length > 0);
  const approved = await pairing(owner, 'desktop_approve_account_pairing', {
    pairingString,
    requestId,
    workspaceIds: [workspaceId],
  });
  assert.equal(approved.workspaces.length, 1);
  assert.equal(approved.workspaces[0].outcome, 'admitted');
  const joined = await pairing(peer, 'desktop_account_pairing_request');
  assert.equal(joined.status, 'joined');
  assert.equal(joined.workspaces[0].state, 'joined');
  assert.equal(joined.workspaces[0].approval, 'approved');
  const opened = await peer.exec({
    domain: 'e2ee',
    action: 'desktop_open',
    workspace_id: workspaceId,
    payload: { expectedAccountId: userId },
  });
  assert.ok(opened.genesisHash === genesisHash && opened.workspaceId === workspaceId);
  assert.equal(opened.hasCurrentKey, true);
  assert.equal(opened.epoch, 0);
  assert.ok(peer.calls.wrap > 0, 'pairing must provision independent host custody');
}

interface RoostFixture {
  machineId: string;
  deviceId: string;
  sessionId: string;
  title: string;
  turns: Array<{ id: string; body: string }>;
  executor?: Executor;
}

interface Executor {
  dataDir: string;
  projectDir: string;
  eventLog: string;
  barrier: string;
  report: (message: string) => void;
  shutdown: () => Promise<void>;
}

/** The existing desktop writer creates the two initial signed messages.
 * Only the send journey keeps the admitted machine online for later input. */
async function seedSignedRoost(
  s: Launch,
  workspaceId: string,
  userId: string,
  canary: string,
  executor?: Executor
): Promise<RoostFixture> {
  const agent = await s.host.request<Json>(executor ? 'agentSubsystem/enable' : 'agentSubsystem/status', {});
  assert.ok(agent.enabled && agent.machineId, 'fixture needs the embedded test machine');
  const machineId: string = agent.machineId;
  if (executor && !agent.cloudSyncActive) {
    await waitFor(async () => {
      const state = await s.host.request<Json>('agentSubsystem/status', {});
      assert.ok(state.enabled && state.machineId === machineId, 'executor changed during startup');
      return state.cloudSyncActive ? true : undefined;
    }, 15_000);
  }
  const command = (action: string, payload: Json) =>
    s.exec({ domain: 'e2ee', action, workspace_id: workspaceId, payload });
  const prepared = await command('desktop_prepare_local_agent', {});
  assert.equal(prepared.admitted, false);
  const admitted = await command('desktop_admit_local_agent', {
    pairingSessionId: prepared.pairingSessionId,
  });
  assert.equal(admitted.admitted, true);
  assert.equal(admitted.ready, true);
  const config = executor ? await registerEncryptedExecutor({
    dataDir: executor.dataDir, pid: s.pid, projectDir: executor.projectDir, eventLog: executor.eventLog,
    machineId, workspaceId, command: await resolveScriptedAcpBinary(),
  }) : undefined;
  if (!executor) {
    const stopped = await s.host.request<Json>('agentSubsystem/disable', {});
    assert.equal(stopped.enabled, false);
  }
  const sessionId = randomUUID();
  const title = 'Signed history';
  const turns = ['older', 'newer'].map((label) => ({ id: randomUUID(), body: `${canary}-${label}` }));
  const commit = await s.dw('commit', {
    workspaceId,
    command: {
      kind: 'upsert-doc',
      docId: `session-${sessionId}`,
      patch: {
        id: sessionId,
        userId,
        machineId,
        title,
        historyBackend: 'roost',
        status: { type: 'idle' },
        ...(config && {
          ...config.agent,
          project: config.project,
          titleSource: 'user',
          isArchived: false,
          createdAt: '2026-12-22T00:00:00.000Z',
          updatedAt: '2026-12-22T00:00:01.000Z',
          latestUserMsgId: turns[1]!.id,
          lastHandledUserMsgId: turns[1]!.id,
        }),
      },
    },
  });
  assert.equal(commit.outcome, 'committed');
  for (const [index, { id, body }] of turns.entries()) {
    const timestamp = `2026-12-22T00:00:0${index}.000Z`;
    const inputConfig = { prompt: body, ...(config?.agent ?? { cliType: 'builtin', agentType: 'claude-code' }) };
    const { e2eeIntent } = await command('desktop_prepare_dispatch', {
      targetMachineId: machineId,
      input: { sessionId, userTurnId: id, userId, timestamp, inputConfig },
    });
    assert.ok(typeof e2eeIntent === 'string' && e2eeIntent.length > 0);
    const result = await s.dw('roostAcceptUserTurn', {
      workspaceId,
      sessionId,
      entry: {
        id,
        userId,
        role: 'user',
        timestamp,
        ...(config && { status: 'handled', finished: true }),
        inputConfig,
        items: [{ type: 'text', text: body }],
        e2eeIntent,
      },
    });
    assert.equal(result.turnId, id);
    assert.equal(result.active, true);
  }
  assert.equal(await s.dw('roostSync', { workspaceId, sessionId, timeoutMs: 30_000 }), true);
  return { machineId, deviceId: prepared.deviceId, sessionId, title, turns, executor };
}

/** Keep all diagnostics structural. Never print auth or custody responses. */
async function nextValue(s: Launch, payload: Json): Promise<Json> {
  const reply = await s.dw('nextCloud', payload);
  assert.deepEqual(Object.keys(reply), ['value'], `${payload.op} failed (${reply.error})`);
  assert.ok(reply.value && typeof reply.value === 'object');
  return reply.value;
}

async function nextDenied(s: Launch, payload: Json, ...codes: string[]) {
  const reply = await s.dw('nextCloud', payload);
  assert.deepEqual(Object.keys(reply), ['error'], `${payload.op} must return no content`);
  assert.ok(codes.includes(reply.error), `${payload.op} unexpected error (${reply.error})`);
}

async function checkColdDevice(s: Launch, workspaceId: string) {
  const directory = await nextValue(s, { op: 'list' });
  assert.ok(
    directory.items.some((item: Json) => item.workspaceId === workspaceId && item.mode === 'encrypted'),
    'encrypted membership missing from the authenticated directory'
  );
  const status = { op: 'encryptedStatus', workspaceId };
  assert.deepEqual(await nextValue(s, status), { workspaceId, readOnly: true, state: 'locked' });
  await nextDenied(s, { op: 'open', workspaceId }, 'unauthorized');
  await nextDenied(s, { op: 'encryptedOpen', workspaceId, readerOwner: 'forged' }, 'invalidRequest');
  assert.equal(s.calls.unwrap, 0, 'status and rejected operations must leave custody locked');
}

/** The peer was offline during rotation. Neither a read nor a forged
 * receipt may collect the new epoch. The genuine receipt must persist. */
async function checkReceipt(launchPeer: () => Promise<Launch>, workspaceId: string) {
  const receive = { op: 'encryptedReceive', workspaceId };
  const open = { op: 'encryptedOpen', workspaceId };
  const peer = await launchPeer();
  await checkColdDevice(peer, workspaceId);
  await nextDenied(peer, { ...receive, epoch: 1 }, 'invalidRequest');
  await nextDenied(peer, open, 'unauthorized');
  assert.ok(peer.calls.unwrap > 0, 'the stale personal device must reach its own custody');
  const accepted = await nextValue(peer, receive);
  assert.deepEqual(Object.keys(accepted).sort(), ['readOnly', 'state', 'workspaceId']);
  assert.equal(accepted.workspaceId, workspaceId);
  assert.equal(accepted.readOnly, true);
  assert.equal(accepted.state, 'ready');
  await nextValue(peer, { op: 'list', refresh: true });
  const verify = async (device: Launch) => {
    const scope = await nextValue(device, open);
    assert.ok(scope.encrypted && scope.readOnly && scope.items.length === 0);
    const status = await device.exec({
      domain: 'e2ee',
      action: 'desktop_status',
      workspace_id: workspaceId,
      payload: {},
    });
    assert.equal(status.epoch, 1);
    assert.equal(status.hasCurrentKey, true);
    await nextDenied(device, receive, 'busy');
    await nextValue(device, { op: 'close', scopeId: scope.scopeId });
    await device.shutdown();
  };
  await verify(peer);
  const restarted = await launchPeer();
  await checkColdDevice(restarted, workspaceId);
  await verify(restarted);
}

/** Inspect completed JSON lines from the isolated scripted binary. A receipt
 * proves the signed input was recorded, not that a remote machine ran it. */
async function checkExecutions(executor: Executor, first: string, held?: string) {
  await waitFor(async () => {
    if (!existsSync(executor.eventLog)) return;
    const log = await readFile(executor.eventLog, 'utf8');
    const events = log.split('\n').slice(0, -1).map((line) => JSON.parse(line) as Json);
    for (const marker of held ? [first, held] : [first]) {
      const matching = events.filter((event) => event.marker === marker);
      const starts = matching.filter((event) => event.event === 'prompt-start');
      const ends = matching.filter((event) => event.event === 'prompt-end');
      assert.ok(starts.length <= 1 && ends.length <= 1, 'duplicate ACP execution');
      const [start] = starts;
      const [end] = ends;
      if (!start || !end) return;
      assert.ok(start.session_id && start.session_id === end.session_id && start.pid === end.pid);
      assert.equal(end.stop_reason, marker === first ? 'end_turn' : 'cancelled');
      if (marker === held) {
        const cancelled = events.slice(events.indexOf(start) + 1).some((event) =>
          event.event === 'session-cancel' && event.session_id === start.session_id && event.pid === start.pid
        );
        if (!cancelled) return;
        assert.ok(!existsSync(join(executor.barrier, 'release')));
      }
    }
    return true;
  }, 30_000);
}

/** Re-read the tail and its ticket as one observation when a seal or Meta
 * delivery invalidates either half. Only these reads are retried. */
async function observeInput(
  reader: Launch,
  target: { workspaceId: string; scopeId: string; sessionId: string },
  count: number,
  active?: string
) {
  return waitFor(async () => {
    const tail = await reader.dw('nextCloud', { op: 'history', ...target, limit: 10 });
    if (tail.error === 'stale') return;
    assert.ok(tail.value?.historyId, `history unavailable (${tail.error})`);
    const rows: Json[] = tail.value.page.items;
    assert.ok(rows.length <= count, 'unexpected duplicate or extra history rows');
    if (rows.length < count && !active) return;
    const scope = { ...target, historyId: tail.value.historyId };
    const result = await reader.dw('nextCloud', { op: 'inputState', ...scope });
    if (result.error === 'stale') return;
    const state = result.value;
    assert.ok(state && typeof state.targetId === 'string', `input unavailable (${result.error})`);
    if (active) {
      if (!state.canStop) return;
      assert.equal(state.activeTurnId, active);
      assert.equal(state.canSend, false);
      assert.equal(state.inputId, null);
    } else {
      if (!state.canSend) return;
      assert.equal(state.canStop, false);
      assert.equal(state.activeTurnId, null);
      assert.ok(typeof state.inputId === 'string' && state.inputId.length > 0);
    }
    return { scope: { ...scope, targetId: state.targetId }, inputId: state.inputId, rows };
  }, 30_000);
}

async function checkEncryptedTurns(
  reader: Launch,
  target: { workspaceId: string; scopeId: string; sessionId: string },
  fixture: RoostFixture,
  executor: Executor
) {
  const assertReaderOnly = async () => {
    const status = await reader.host.request<Json>('agentSubsystem/status', {});
    assert.equal(status.enabled, false, 'remote input must not enable a local execution machine');
  };
  await assertReaderOnly();
  const { sessionId, workspaceId } = target;
  const sent = 'sent-' + sessionId;
  const held = 'held-' + sessionId;
  const canary = fixture.turns[0]!.body;
  const reply = canary + '-answer';
  const prompt = `${canary}-ask [MARK:${sent}] [SCRIPTED:REPLY:${reply}]`;
  const hold = `${canary}-stop [MARK:${held}] [SCRIPTED:HOLD:${executor.barrier}]`;
  const initial = await observeInput(reader, target, 2);
  const submit = async (ticket: typeof initial, text: string) => {
    const { scope, inputId } = ticket;
    const request = { op: 'inputSubmit', ...scope, inputId, text };
    const result = await nextValue(reader, request);
    assert.equal(result.inputId, inputId);
    assert.equal(result.targetId, scope.targetId);
    assert.ok(result.state === 'accepted' || result.state === 'unknown', 'submission conflicted');
    await nextDenied(reader, request, 'stale');
  };
  const receipt = async (ticket: typeof initial, id: string, expected: 'accepted' | 'unknown') => {
    const request = { op: 'inputReceipt', ...ticket.scope, inputId: id };
    const result = await nextValue(reader, request);
    assert.equal(result.inputId, id);
    assert.equal(result.targetId, initial.scope.targetId);
    assert.equal(result.state, expected);
    return request;
  };
  await receipt(initial, initial.inputId, 'unknown');
  await submit(initial, prompt);
  await checkExecutions(executor, sent);

  // Discard all read handles. Recovery uses the original
  // input identity on a fresh observation and cannot replay the write.
  await nextValue(reader, { op: 'close', scopeId: target.scopeId });
  await nextValue(reader, { op: 'list', refresh: true });
  const opened = await nextValue(reader, { op: 'encryptedOpen', workspaceId });
  assert.notEqual(opened.scopeId, target.scopeId);
  assert.ok(opened.items.some((item: Json) => item.sessionId === sessionId));
  const current = { ...target, scopeId: opened.scopeId };
  const next = await observeInput(reader, current, 4);
  assert.notEqual(next.scope.historyId, initial.scope.historyId);
  assert.notEqual(next.inputId, initial.inputId);
  await receipt(next, initial.inputId, 'accepted');
  await receipt(next, randomUUID(), 'unknown');
  assert.ok(next.rows[2]!.id === initial.inputId && next.rows[2]!.body === prompt);
  assert.ok(next.rows[3]!.detail.role === 'assistant' && next.rows[3]!.body === reply);
  executor.report('Next verified the scripted reply and the original receipt on a new scope');
  await nextDenied(reader, { op: 'inputSubmit', ...next.scope, inputId: initial.inputId, text: prompt }, 'stale');
  await submit(next, hold);
  await waitFor(() => existsSync(join(executor.barrier, 'entered')) || undefined, 30_000);

  const running = await observeInput(reader, current, 6, next.inputId);
  const stop = { op: 'turnStop', ...running.scope, expectedTurnId: next.inputId };
  await nextDenied(reader, { ...stop, expectedTurnId: initial.inputId }, 'stale');
  assert.equal((await nextValue(reader, stop)).state, 'acknowledged');
  await checkExecutions(executor, sent, held);

  const final = await observeInput(reader, current, 6);
  const lastReceipt = await receipt(final, next.inputId, 'accepted');
  await receipt(final, initial.inputId, 'accepted');
  await nextDenied(reader, { ...stop, ...final.scope }, 'stale');
  const bodies = [...fixture.turns.map((t) => t.body), prompt, reply, hold, 'Hold started.'];
  const ids = [...fixture.turns.map((t) => t.id), initial.inputId, null, next.inputId, null];
  assert.equal(new Set(final.rows.map((row) => row.id)).size, bodies.length);
  for (const [index, row] of final.rows.entries()) {
    assert.ok(row.body === bodies[index], 'missing, substituted or duplicated turn');
    assert.equal(row.detail.role, ids[index] ? 'user' : 'assistant');
    if (ids[index]) assert.equal(row.id, ids[index]);
  }
  await assertReaderOnly();
  await executor.shutdown();
  // No late duplicate or normal release may have raced the observed reply.
  await checkExecutions(executor, sent, held);
  return {
    scopeId: current.scopeId,
    requests: [
      lastReceipt,
      { op: 'inputSubmit', ...final.scope, inputId: final.inputId, text: prompt },
      { ...stop, ...final.scope },
    ],
  };
}

async function checkHistoryAndRevoke(
  reader: Launch,
  workspaceId: string,
  scopeId: string,
  fixture: RoostFixture
) {
  const { sessionId, turns } = fixture;
  const request = { op: 'history', workspaceId, scopeId, sessionId, limit: 1, bytes: 4096 };
  const tail = await nextValue(reader, request);
  const check = (reply: Json, turn: { id: string; body: string }) => {
    assert.deepEqual(Object.keys(reply).sort(), ['historyId', 'page', 'scopeId', 'sessionId', 'workspaceId']);
    assert.equal(reply.historyId, tail.historyId);
    assert.equal(reply.scopeId, scopeId);
    assert.equal(reply.sessionId, sessionId);
    assert.equal(reply.page.revision, tail.page.revision);
    assert.equal(reply.page.items.length, 1);
    const row = reply.page.items[0];
    assert.deepEqual(Object.keys(row).sort(), ['body', 'detail', 'id', 'version']);
    assert.equal(row.detail.kind, 'message');
    assert.equal(row.id, turn.id);
    assert.ok(row.body === turn.body, 'history lost or substituted a signed message');
    assert.equal(row.detail.role, 'user');
  };
  check(tail, turns[1]!);
  assert.equal(typeof tail.page.before, 'string');
  const older = await nextValue(reader, { ...request, at: { before: tail.page.before } });
  check(older, turns[0]!);
  assert.equal(typeof older.page.after, 'string');
  const newer = { ...request, at: { after: older.page.after } };
  check(await nextValue(reader, newer), turns[1]!);
  const sent = fixture.executor
    ? await checkEncryptedTurns(reader, { workspaceId, scopeId, sessionId }, fixture, fixture.executor)
    : undefined;

  // Use the existing management workflow on this isolated test account.
  // The Next API does not accept device IDs or public keys.
  const management = (action: string, payload: Json = {}) =>
    reader.exec({ domain: 'e2ee', action, workspace_id: workspaceId, payload });
  const state = await management('desktop_management_state');
  const device = state.devices.find(
    (d: Json) => d.machineId === fixture.machineId && d.deviceId === fixture.deviceId
  );
  assert.ok(device?.kind === 'machine' && device.mayRevoke && !device.self);
  if (nextReceive) assert.equal(device.mayRevokeAndRotate, true);
  const revoke = nextReceive ? 'desktop_revoke_device_and_rotate' : 'desktop_revoke_device';
  const revoked = await management(revoke, { signingPublicKey: device.key });
  assert.equal(revoked.ok, true);
  const after = await management('desktop_management_state');
  assert.ok(!after.devices.some((d: Json) => d.deviceId === fixture.deviceId));
  if (nextReceive) {
    assert.equal(state.epoch, 0);
    assert.equal(after.epoch, 1);
  }
  for (const input of sent?.requests ?? []) {
    await nextDenied(reader, input, 'closed', 'stale', 'unauthorized');
  }
  const current = sent?.scopeId ?? scopeId;
  await nextDenied(reader, { ...request, scopeId: current }, 'closed', 'stale', 'unauthorized');
  await nextDenied(reader, { op: 'sessions', workspaceId, scopeId: current }, 'closed', 'stale', 'unauthorized');
}

async function checkManagedNext(
  launch: (key: Buffer) => Promise<Launch>,
  hostKey: Buffer,
  workspaceId: string,
  signOut: () => Promise<void>,
  fixture?: RoostFixture,
  launchPeer?: () => Promise<Launch>
) {
  const open = { op: 'encryptedOpen', workspaceId, limit: 1 };
  const wrong = await launch(randomBytes(32));
  await checkColdDevice(wrong, workspaceId);
  await nextDenied(wrong, open, 'unauthorized', 'unconfirmed', 'busy');
  assert.ok(wrong.calls.unwrap > 0, 'rejection must exercise the host key');
  assert.equal((await nextValue(wrong, { op: 'encryptedStatus', workspaceId })).state, 'locked');
  await wrong.shutdown();

  let reader = await launch(hostKey);
  await checkColdDevice(reader, workspaceId);
  const first = await nextValue(reader, open);
  assert.ok(reader.calls.unwrap > 0, 'the trusted host must unlock the retained device');
  assert.equal(first.workspaceId, workspaceId);
  assert.equal(first.encrypted, true);
  assert.equal(first.readOnly, true);
  assert.equal(first.historyAvailable, true);
  assert.equal(typeof first.scopeId, 'string');
  assert.deepEqual(Object.keys(first).sort(), [
    'encrypted', 'historyAvailable', 'items', 'nextCursor', 'previousCursor', 'readOnly', 'scopeId', 'workspaceId',
  ]);
  // The existing title-only Meta row has neither author nor admitted machine.
  assert.deepEqual(first.items, fixture ? [{ sessionId: fixture.sessionId, title: fixture.title }] : []);
  assert.equal(first.nextCursor, null);
  assert.equal(first.previousCursor, null);
  assert.equal((await nextValue(reader, { op: 'encryptedStatus', workspaceId })).state, 'ready');
  assert.deepEqual(await nextValue(reader, { op: 'close', scopeId: first.scopeId }), { closed: true });
  let reopened = await nextValue(reader, open);
  assert.notEqual(reopened.scopeId, first.scopeId);
  await nextDenied(reader, { op: 'encryptedWait', workspaceId, scopeId: first.scopeId }, 'stale');
  if (fixture) {
    assert.deepEqual(reopened.items, first.items);
    await checkHistoryAndRevoke(reader, workspaceId, reopened.scopeId, fixture);
    await reader.shutdown();
    reader = await launch(hostKey);
    await checkColdDevice(reader, workspaceId);
    reopened = await nextValue(reader, open);
    assert.deepEqual(reopened.items, [], 'a revoked machine must stay absent after a cold restart');
    await nextDenied(
      reader,
      { op: 'history', workspaceId, scopeId: reopened.scopeId, sessionId: fixture.sessionId },
      'unauthorized'
    );
  }
  const sessions = { op: 'sessions', workspaceId, scopeId: reopened.scopeId };
  await nextDenied(reader, { ...sessions, scopeId: first.scopeId }, 'stale');
  assert.deepEqual((await nextValue(reader, sessions)).items, reopened.items);

  if (launchPeer) await checkReceipt(launchPeer, workspaceId);
  await signOut();
  await nextDenied(reader, sessions, 'unconfirmed');
  await nextDenied(reader, open, 'unconfirmed');
  assert.deepEqual(await nextValue(reader, { op: 'close', scopeId: reopened.scopeId }), { closed: true });
  await reader.shutdown();
}

test('lody-app-server runs a live encrypted workspace over UDS with standard local SQLite', async (t) => {
  const binary = await resolveAppServerBinary();
  const server = await startMobileSelfhostServer({
    splitOrigins: true,
    port: 0,
    startDaemon: false,
    seedE2ee: false,
    certDir: join(repoRoot, 'apps/cli-rs/target/selfhost-e2e-certs'),
  });
  const root = await mkdtemp(join(dirname(server.dataDir), 'app-server-'));
  const cleanups: Array<() => Promise<unknown>> = [];
  const own = (fn: () => Promise<unknown>) => cleanups.push(fn);
  try {
    const ready = server.readyInfo;
    const caCertPath = ready.caCertPath!;
    const ca = await readFile(caCertPath);
    const userId = ready.testAccount.userId;
    const dataDir = join(root, 'data');
    const homeDir = join(root, 'home');
    await mkdir(homeDir, { recursive: true });

    const origin = ready.convexUrl;
    const discovery = (await httpsJson(origin + '/.well-known/lody-configuration', ca)).json;
    const serverId =
      new URL(origin).host.replace(/[^a-z0-9]+/g, '-') +
      '-' +
      createHash('sha256').update(origin).digest('hex').slice(0, 12);
    await mkdir(join(dataDir, 'servers', serverId), { recursive: true });
    await writeFile(
      join(dataDir, 'server-profile.json'),
      JSON.stringify({
        serverId,
        serverOrigin: origin,
        discovery,
        network: { no_proxy: [], custom_ca_bundle_path: caCertPath },
      }),
      { mode: 0o600 }
    );
    await writeFile(
      join(dataDir, 'servers', serverId, 'credentials.json'),
      JSON.stringify({ token: server.cliToken }),
      { mode: 0o600 }
    );
    const run = randomBytes(12).toString('hex');
    const canaries = { today: `CANARY_TODAY_${run}`, chat: `CANARY_CHAT_${run}` };
    const control = `PLAINTEXT_CONTROL_${run}`;
    for (const [label, text] of [...Object.entries(canaries), ['plaintext-control', control]]) {
      const res = await httpsJson(origin + '/__audit/canaries', ca, { label, text });
      assert.equal(res.status, 201);
    }

    const signIn = await httpsJson(ready.siteUrl + '/api/auth/sign-in/email', ca, {
      email: ready.testAccount.email,
      password: ready.testAccount.password,
    });
    assert.equal(signIn.status, 200);
    const sessionToken: string = signIn.json.token;

    const hostKey = randomBytes(32);
    const managed = nextHost(ready, serverId, ca, sessionToken);
    const peerKey = randomBytes(32);
    const peerDir = join(root, 'p');
    const peerHome = join(root, 'h2');
    const launchPeer = (executor = false) =>
      launchAppServer({
        binary,
        dataDir: peerDir,
        homeDir: peerHome,
        caCertPath,
        hostKey: peerKey,
        sessionToken,
        serverId,
        managed: executor ? nextHost(ready, serverId, ca, sessionToken, server.cliToken) : managed,
        own,
      });
    const launch = (key: Buffer, managed?: ManagedHost) =>
      launchAppServer({
        binary,
        dataDir,
        homeDir,
        caCertPath,
        hostKey: key,
        sessionToken,
        serverId,
        managed,
        own,
      });
    const todayDocId = `today-${encodeURIComponent(userId)}-${TODAY_DATE}`;
    const readTodayText = async (s: Launch, workspaceId: string) => {
      const snap = await openDocSnapshot(s, workspaceId, todayDocId);
      const doc = new LoroDoc();
      if (snap.byteLength > 0) doc.import(snap);
      return doc.getText('body').toString() as string;
    };
    const appendTodayText = async (s: Launch, workspaceId: string, text: string) => {
      const snap = await openDocSnapshot(s, workspaceId, todayDocId);
      const doc = new LoroDoc();
      if (snap.byteLength > 0) doc.import(snap);
      doc.getText('body').insert(0, text);
      const update: Uint8Array = doc.export({ mode: 'update' });
      await s.dw('commitDoc', {
        workspaceId,
        docId: todayDocId,
        updates: [{ $bytes: Buffer.from(update).toString('base64') }],
      });
      return doc.getText('body').toString() as string;
    };

    const first = await launch(hostKey);
    const ews = await createEncryptedWorkspace(
      first,
      ready,
      ca,
      userId,
      sessionToken,
      'App Server Vault',
      `app-server-vault-${run.slice(0, 8)}`
    );
    const status = await first.exec({
      domain: 'e2ee',
      action: 'desktop_status',
      workspace_id: ews,
      payload: {},
    });
    t.diagnostic(
      `e2ee status: ${JSON.stringify({
        epoch: status.epoch,
        hasCurrentKey: status.hasCurrentKey,
        writeEpoch: status.writeEpoch,
      })}`
    );
    assert.equal(status.workspaceId, ews);
    assert.equal(status.hasCurrentKey, true);
    assert.equal(status.writeEpoch, 0);
    assert.equal(status.epoch, 0);
    assert.ok(first.calls.wrap > 0, 'custody must go through DesktopHost host/kek-wrap');

    await assert.rejects(
      first.exec({ domain: 'workspace', action: 'attach', workspace_id: ews }),
      AppServerRpcError
    );
    await assert.rejects(
      first.exec({ domain: 'auth', action: 'current_token_status' }),
      AppServerRpcError
    );
    await assert.rejects(
      first.exec({ domain: 'e2ee', action: 'unlock', workspace_id: ews, payload: {} }),
      AppServerRpcError
    );

    assert.equal(await first.dw('available', { workspaceId: ews }), true);
    assert.equal(await first.dw('ownsTodayPages', { workspaceId: ews }), true);
    const written = await appendTodayText(first, ews, canaries.today);
    assert.ok(written.includes(canaries.today));
    const sid = '2b1f0c6e-7a3d-4e59-9c41-0d8e6f5a3b72';
    await first.dw('commit', {
      workspaceId: ews,
      command: {
        kind: 'upsert-doc',
        docId: `session-${sid}`,
        patch: { title: canaries.chat },
      },
    });
    let fixture: RoostFixture | undefined;
    if (nextReceive) {
      await mkdir(join(peerDir, 'servers', serverId), { recursive: true });
      await mkdir(peerHome);
      await copyFile(join(dataDir, 'server-profile.json'), join(peerDir, 'server-profile.json'));
      const peer = await launchPeer(nextSend);
      await pairPersonalDevice(first, peer, status, userId);
      t.diagnostic('Paired a separate personal device at epoch zero');
      if (nextSend) {
        assert.equal(await peer.dw('available', { workspaceId: ews }), true);
        fixture = await seedSignedRoost(peer, ews, userId, canaries.chat, {
          dataDir: peerDir,
          projectDir: server.projectDir,
          eventLog: server.acpEventLogPath,
          barrier: join(peerHome, 'hold'),
          report: (message) => t.diagnostic(message),
          shutdown: peer.shutdown,
        });
        await peer.dw('waitForContentRemote', { workspaceId: ews, timeoutMs: 30_000 });
      } else {
        await peer.shutdown();
      }
    }
    if (nextRoost && !fixture) {
      fixture = await seedSignedRoost(first, ews, userId, canaries.chat);
    }
    await first.dw('waitForContentRemote', { workspaceId: ews, timeoutMs: 30_000 });
    const streamBytes = (bucket: string, id: string) =>
      waitFor(async () => {
        const res = await fetch(
          `${server.riverrunOrigin}/ds/${bucket}/${encodeURIComponent(id)}?offset=-1`
        );
        const size = res.ok ? (await res.arrayBuffer()).byteLength : 0;
        return size > 0 ? size : undefined;
      }, 30_000);
    const encryptedStreams = {
      meta: await streamBytes('lody-ec', `${ews}:meta`),
      today: await streamBytes('lody-ec', `${ews}:td:${userId}:${TODAY_DATE}`),
      ...(fixture ? { roost: await streamBytes('lody-ec', `${ews}:sh:${fixture.sessionId}`) } : {}),
    };
    t.diagnostic(`encrypted Riverrun stream bytes: ${JSON.stringify(encryptedStreams)}`);

    const pws = ready.workspaceId;
    assert.equal(await first.dw('available', { workspaceId: pws }), true);
    assert.ok((await appendTodayText(first, pws, control)).includes(control));
    await first.dw('waitForContentRemote', { workspaceId: pws, timeoutMs: 30_000 });
    await streamBytes('lody', `${pws}:td:${userId}:${TODAY_DATE}`);

    const loroDir = join(dataDir, 'loro');
    const nsFile = (ws: string) =>
      join(loroDir, 'namespaces', `ns_${Buffer.from(ws).toString('hex')}.sqlite3`);
    const encryptedDb = nsFile(ews);
    const scratch = join(root, 'scratch');
    await mkdir(scratch);
    assert.ok((await stat(encryptedDb + '-wal')).size > 0, 'missing live namespace WAL');
    assert.equal(await namespaceSchemaVersion(encryptedDb, scratch), 1);

    await first.shutdown();

    assert.equal(await namespaceSchemaVersion(encryptedDb, scratch), 1);
    assert.equal(await namespaceSchemaVersion(nsFile(pws), scratch), 1);

    const second = await launch(hostKey);
    await second.exec({ domain: 'e2ee', action: 'desktop_open', workspace_id: ews, payload: {} });
    const reopened = await second.exec({
      domain: 'e2ee',
      action: 'desktop_status',
      workspace_id: ews,
      payload: {},
    });
    assert.equal(reopened.hasCurrentKey, true);
    assert.equal(reopened.writeEpoch, 0);
    assert.ok(second.calls.unwrap > 0, 'unlock must unwrap through DesktopHost');
    assert.equal(await second.dw('available', { workspaceId: ews }), true);
    const readBack = await readTodayText(second, ews);
    assert.equal(readBack, canaries.today);
    await second.shutdown();
    assert.equal(await namespaceSchemaVersion(encryptedDb, scratch), 1);

    const third = await launch(randomBytes(32));
    await assert.rejects(
      third.exec({ domain: 'e2ee', action: 'desktop_open', workspace_id: ews, payload: {} })
    );
    await assert.rejects(
      third.exec({
        domain: 'e2ee',
        action: 'desktop_status',
        workspace_id: ews,
        payload: {},
      }),
      AppServerRpcError
    );
    const denied = await readTodayText(third, ews).then(
      (text) => text,
      (error: Error) => `rejected: ${error.message}`
    );
    assert.ok(!denied.includes(canaries.today), 'wrong KEK exposed the encrypted canary');
    await third.shutdown();

    await rm(join(dataDir, 'servers', serverId, 'credentials.json'));
    const live = await launch(hostKey);
    const freshWorkspaceId = await createEncryptedWorkspace(
      live,
      ready,
      ca,
      userId,
      sessionToken,
      'Desktop Host Vault',
      `desktop-host-vault-${run.slice(0, 8)}`
    );
    assert.ok(freshWorkspaceId && freshWorkspaceId !== ews);
    const dynamic = await live.exec({
      domain: 'e2ee',
      action: 'desktop_status',
      workspace_id: freshWorkspaceId,
      payload: {},
    });
    assert.equal(dynamic.workspaceId, freshWorkspaceId);
    assert.equal(dynamic.hasCurrentKey, true);
    assert.equal(dynamic.writeEpoch, 0);
    assert.equal(dynamic.epoch, 0);
    await live.shutdown();

    if (desktopNext) {
      await checkManagedNext(
        (key) => launch(key, managed),
        hostKey,
        ews,
        async () => {
          const headers = { authorization: `Bearer ${sessionToken}` };
          const signedOut = await httpsJson(ready.siteUrl + '/api/auth/sign-out', ca, {}, headers);
          assert.equal(signedOut.status, 200);
          const session = await httpsJson(ready.siteUrl + '/api/auth/get-session', ca, undefined, headers);
          assert.ok(session.status === 200 && session.json === null, 'session was not revoked');
        },
        fixture,
        nextReceive ? launchPeer : undefined
      );
      t.diagnostic('Next verified cold status, wrong key, personal unlock, reconnect and sign-out');
      if (fixture) t.diagnostic('Next verified signed encrypted history in both directions and machine revocation');
      if (nextReceive) t.diagnostic('Next verified rotated key receipt on a paired device, including restart');
      if (nextSend) t.diagnostic('Next verified one encrypted ACP reply, receipt recovery and targeted cancellation');
    }

    // Include the actual cross-machine RPCs and their results in both audits.
    const violations = (await httpsJson(origin + '/__audit/violations', ca)).json as Json[];
    const labels = violations.map((v) => v.label);
    t.diagnostic(`wire violations by label: ${JSON.stringify(labels)}`);
    assert.ok(labels.includes('plaintext-control'), 'wire audit saw no app-server traffic');
    assert.deepEqual(
      labels.filter((l) => l !== 'plaintext-control'),
      [],
      'encrypted canary crossed the wire'
    );
    const serverRoot = dirname(server.dataDir);
    const riverrun = (await filesBelow(serverRoot)).filter(
      (f) => !f.startsWith(root) && /riverrun/.test(relative(serverRoot, f))
    );
    assert.ok(riverrun.length > 0, 'no Riverrun files to audit');
    const riverrunCopy = join(root, 'riverrun-audit');
    for (const file of riverrun) {
      const target = join(riverrunCopy, relative(serverRoot, file));
      await mkdir(dirname(target), { recursive: true });
      await copyFile(file, target);
    }
    const serverHits = await countHits(riverrunCopy, canaries);
    const serverControl = await countHits(riverrunCopy, { control });
    t.diagnostic(
      `riverrun files=${riverrun.length} encrypted hits=${serverHits.length} control hits=${serverControl.length}`
    );
    assert.equal(serverHits.length, 0, 'an encrypted canary reached Riverrun');
    assert.ok(serverControl.length > 0, 'Riverrun scan found no plaintext control');
  } finally {
    for (const fn of cleanups.reverse()) await fn().catch(() => {});
    await rm(root, { recursive: true, force: true });
    await server.close();
  }
});
