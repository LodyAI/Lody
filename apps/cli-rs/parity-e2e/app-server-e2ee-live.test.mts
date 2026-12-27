/**
 * Live self-host E2EE journey for the compiled `lody-app-server` (`--features connected`) over
 * its real Unix socket: a `DesktopHost` connection owns KEK custody (AES-256-GCM under an
 * in-test 32-byte host key) and a minted `UiClient` connection drives an encrypted workspace
 * against `mobile-selfhost-server.mts --split-origins` (HTTPS loopback CA via `SSL_CERT_FILE`).
 *
 * Proves: `phase`/`canSealWrites`/`installedEpochs` after creation, encrypted Today sync with
 * zero canary hits on the wire and in Riverrun, standard local SQLite, clean shutdown,
 * cold-restart readback and wrong-KEK rejection.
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
  runCommand,
  scanDirectoryForCanaries,
  spawnOwned,
  waitFor,
} from './e2ee-e2e-lib.mts';
import { startMobileSelfhostServer } from './mobile-selfhost-server.mts';

type Json = Record<string, any>;

const cliReq = createRequire(new URL('../../cli/package.json', import.meta.url));
const { LoroDoc } = cliReq('loro-crdt');

const TODAY_DATE = '2026-12-17';
const E2EE_ACCOUNT_WORKSPACE = '__account__';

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
      'connected',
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
  calls: { wrap: number; unwrap: number }
) {
  const aad = (p: Json) => Buffer.from(`${p.namespace}\0${p.keyId}`);
  return {
    'host/auth-token': () => ({ token: sessionToken }),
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
  profile: Json;
  own: (cleanup: () => Promise<unknown>) => void;
}): Promise<Launch> {
  const secret = randomBytes(32).toString('hex');
  const socket = join(args.dataDir, 'run', 'app-server.sock');
  const proc = spawnOwned(
    args.binary,
    ['serve', '--data-dir', args.dataDir, '--host-secret-stdin'],
    {
      env: {
        ...isolatedEnvironment(args.homeDir, args.dataDir),
        NO_PROXY: 'localhost,127.0.0.1,::1',
        SSL_CERT_FILE: args.caCertPath,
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
  const handlers = hostHandlers(args.hostKey, args.sessionToken, calls);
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

  const switched = await host.request<Json>('profile/switch', args.profile);
  assert.equal(switched.serverId, args.profile.serverId);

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
  assert.equal(createRes.json.status, 'success', JSON.stringify(createRes.json));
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
    const profile = { serverId, serverOrigin: origin, discoveryJson: JSON.stringify(discovery) };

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
    const launch = (key: Buffer) =>
      launchAppServer({
        binary,
        dataDir,
        homeDir,
        caCertPath,
        hostKey: key,
        sessionToken,
        profile,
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
    assert.deepEqual(serverHits, []);
    assert.ok(serverControl.length > 0, 'Riverrun scan found no plaintext control');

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
  } finally {
    for (const fn of cleanups.reverse()) await fn().catch(() => {});
    await rm(root, { recursive: true, force: true });
    await server.close();
  }
});
