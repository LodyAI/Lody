/**
 * Live self-host E2EE journey for the compiled `lody-app-server` (`--features connected`) over
 * its real Unix socket: a `DesktopHost` connection owns KEK custody (AES-256-GCM under an
 * in-test 32-byte host key) and a minted `UiClient` connection drives an encrypted workspace
 * against `mobile-selfhost-server.mts --split-origins` (HTTPS loopback CA via `SSL_CERT_FILE`).
 *
 * Both modes must keep workspace canaries out of wire traffic and Riverrun storage.
 * Local SQLite is readable by default. Opting into R19 seals the namespace and its WAL.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { dirname, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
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

const TODAY_DATE = '2026-12-17';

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
  body?: unknown
): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = request(
      url,
      {
        method: payload ? 'POST' : 'GET',
        ca,
        headers: payload
          ? { 'content-type': 'application/json', 'content-length': payload.length }
          : {},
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
  shutdown: () => Promise<void>;
}

async function launchAppServer(args: {
  binary: string;
  sealAtRest: boolean;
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
        ...(args.sealAtRest && { LODY_E2EE_AT_REST: '1' }),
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

  return { pid: proc.pid!, host, ui, calls, exec, shutdown };
}

test('app-server syncs encrypted content with readable local SQLite by default', (t) =>
  runWorkspace(t, false)
);

test('app-server seals local SQLite when R19 is enabled', (t) => runWorkspace(t, true));

async function runWorkspace(t: TestContext, sealAtRest: boolean) {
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
        sealAtRest,
        dataDir,
        homeDir,
        caCertPath,
        hostKey: key,
        sessionToken,
        profile,
        own,
      });
    const todayPage = (s: Launch, workspaceId: string) =>
      s.exec({
        domain: 'extended',
        namespace: 'today',
        action: 'open_page',
        schema_version: 1,
        payload: { workspaceId, userId, date: TODAY_DATE },
      });

    const first = await launch(hostKey);
    const created = await first.exec({
      domain: 'extended',
      namespace: 'runtime',
      action: 'e2eeCreateWorkspace',
      schema_version: 1,
      payload: { name: 'App Server Vault' },
    });
    const ews: string = created.workspaceId;
    assert.match(ews, /\S/);
    await first.exec({ domain: 'e2ee', action: 'sync_ledger', workspace_id: ews, payload: {} });
    const status = await first.exec({ domain: 'e2ee', action: 'status', workspace_id: ews });
    t.diagnostic(
      `e2ee status: ${JSON.stringify({
        phase: status.phase,
        canSealWrites: status.canSealWrites,
        installedEpochs: status.installedEpochs,
      })}`
    );
    assert.equal(status.phase, 'unlocked');
    assert.equal(status.canSealWrites, true);
    assert.deepEqual(status.installedEpochs, [0]);
    assert.ok(first.calls.wrap > 0, 'custody must go through DesktopHost host/kek-wrap');

    const attached = await first.exec({ domain: 'workspace', action: 'attach', workspace_id: ews });
    assert.equal(attached.securityMode.mode, 'encrypted');
    await todayPage(first, ews);
    const written = await first.exec({
      domain: 'extended',
      namespace: 'today',
      action: 'command',
      schema_version: 1,
      payload: {
        workspaceId: ews,
        userId,
        date: TODAY_DATE,
        command: { type: 'insertFirst', text: canaries.today },
      },
    });
    assert.ok(JSON.stringify(written).includes(canaries.today));
    const sid = '2b1f0c6e-7a3d-4e59-9c41-0d8e6f5a3b72';
    await first.exec({
      domain: 'session',
      action: 'create',
      workspace_id: ews,
      session_id: sid,
      payload: { title: 'Encrypted chat' },
    });
    await first.exec({
      domain: 'session',
      action: 'send_message',
      workspace_id: ews,
      session_id: sid,
      turn_id: 'encrypted-turn',
      payload: { prompt: canaries.chat, userId },
    });
    const synced = await first.exec({ domain: 'workspace', action: 'sync', workspace_id: ews });
    assert.equal(synced.blockedRooms, 0, JSON.stringify(synced));
    const streamBytes = (bucket: string, id: string) =>
      waitFor(async () => {
        const res = await fetch(
          `${server.riverrunOrigin}/ds/${bucket}/${encodeURIComponent(id)}?offset=-1`
        );
        const size = res.ok ? (await res.arrayBuffer()).byteLength : 0;
        return size > 0 ? size : undefined;
      }, 30_000);
    const encryptedStreams = {
      session: await streamBytes('lody-ec', `${ews}:s:${sid}`),
      today: await streamBytes('lody-ec', `${ews}:td:${userId}:${TODAY_DATE}`),
    };
    t.diagnostic(`encrypted Riverrun stream bytes: ${JSON.stringify(encryptedStreams)}`);

    const pws = ready.workspaceId;
    await first.exec({
      domain: 'workspace',
      action: 'attach',
      workspace_id: pws,
      payload: { mode: 'plaintext' },
    });
    await todayPage(first, pws);
    await first.exec({
      domain: 'extended',
      namespace: 'today',
      action: 'command',
      schema_version: 1,
      payload: {
        workspaceId: pws,
        userId,
        date: TODAY_DATE,
        command: { type: 'insertFirst', text: control },
      },
    });
    const plainSync = await first.exec({ domain: 'workspace', action: 'sync', workspace_id: pws });
    assert.equal(plainSync.blockedRooms, 0, JSON.stringify(plainSync));
    await streamBytes('lody', `${pws}:td:${userId}:${TODAY_DATE}`);

    const liveCopy = join(root, 'loro-live');
    let liveWalBytes = 0;
    for (const file of await filesBelow(join(dataDir, 'loro'))) {
      const target = join(liveCopy, relative(join(dataDir, 'loro'), file));
      await mkdir(dirname(target), { recursive: true });
      await copyFile(file, target);
      if (file.endsWith('-wal')) liveWalBytes += (await stat(file)).size;
    }
    const liveHits = await countHits(liveCopy, canaries);
    t.diagnostic(`live loro scan: walBytes=${liveWalBytes} workspace hits=${liveHits.length}`);
    assert.ok(liveWalBytes > 0, 'live scan missed the WAL');
    if (sealAtRest) assert.deepEqual(liveHits, []);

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

    const loroDir = join(dataDir, 'loro');
    const loroFiles = await filesBelow(loroDir);
    const nsFile = (ws: string) =>
      loroFiles.find((f) => f.endsWith(`ns_${Buffer.from(ws).toString('hex')}.sqlite3`));
    const encryptedDb = nsFile(ews);
    const plainDb = nsFile(pws);
    assert.ok(encryptedDb && plainDb, `namespace files missing: ${loroFiles.join(', ')}`);
    const scratch = join(root, 'scratch');
    await mkdir(scratch);
    const schema = await namespaceSchemaVersion(encryptedDb, scratch);
    assert.equal(schema, sealAtRest ? 2 : 1);
    assert.equal(await namespaceSchemaVersion(plainDb, scratch), 1);
    const localHits = await countHits(loroDir, canaries);
    const localControl = await countHits(loroDir, { control });
    t.diagnostic(
      `loro schema=${schema} files=${loroFiles.length} workspace hits=${localHits.length} control hits=${localControl.length}`
    );
    if (sealAtRest) {
      assert.deepEqual(localHits, []);
    } else {
      const namespace = relative(loroDir, encryptedDb);
      const readable = localHits.filter((hit) => hit.path === namespace).map((hit) => hit.label);
      assert.deepEqual(new Set(readable), new Set(Object.keys(canaries)));
    }
    assert.ok(
      localControl.some((h) => h.path.includes(Buffer.from(pws).toString('hex'))),
      'plaintext control absent from its namespace: the scanner would be blind'
    );

    const second = await launch(hostKey);
    await second.exec({ domain: 'e2ee', action: 'unlock', workspace_id: ews, payload: {} });
    const reopened = await second.exec({ domain: 'e2ee', action: 'status', workspace_id: ews });
    assert.equal(reopened.canSealWrites, true);
    assert.ok(second.calls.unwrap > 0, 'unlock must unwrap through DesktopHost');
    await second.exec({ domain: 'workspace', action: 'attach', workspace_id: ews });
    const readBack = await todayPage(second, ews);
    assert.ok(JSON.stringify(readBack).includes(canaries.today), 'canary lost across restart');
    await second.shutdown();

    const third = await launch(randomBytes(32));
    await assert.rejects(
      third.exec({ domain: 'e2ee', action: 'unlock', workspace_id: ews, payload: {} })
    );
    const locked = await third.exec({ domain: 'e2ee', action: 'status', workspace_id: ews });
    t.diagnostic(`wrong-KEK status: ${JSON.stringify({ phase: locked.phase })}`);
    assert.equal(locked.canSealWrites, false);
    const denied = await todayPage(third, ews).then(
      (page) => JSON.stringify(page),
      (error: Error) => `rejected: ${error.message}`
    );
    assert.ok(!denied.includes(canaries.today), 'wrong KEK exposed the encrypted canary');
    await third.shutdown();

    await rm(join(dataDir, 'servers', serverId, 'credentials.json'));
    const live = await launch(hostKey);
    const fresh = await live.exec({
      domain: 'extended',
      namespace: 'runtime',
      action: 'e2eeCreateWorkspace',
      schema_version: 1,
      payload: { name: 'Desktop Host Vault' },
    });
    assert.ok(fresh.workspaceId && fresh.workspaceId !== ews);
    await live.exec({
      domain: 'e2ee',
      action: 'sync_ledger',
      workspace_id: fresh.workspaceId,
      payload: {},
    });
    const dynamic = await live.exec({
      domain: 'e2ee',
      action: 'status',
      workspace_id: fresh.workspaceId,
    });
    assert.equal(dynamic.phase, 'unlocked');
    assert.equal(dynamic.canSealWrites, true);
    assert.deepEqual(dynamic.installedEpochs, [0]);
    await live.shutdown();
  } finally {
    for (const fn of cleanups.reverse()) await fn().catch(() => {});
    await rm(root, { recursive: true, force: true });
    await server.close();
  }
}
