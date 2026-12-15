import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { register } from '../../cli/node_modules/tsx/dist/esm/api/index.mjs';
register({ tsconfig: fileURLToPath(new URL('../../cli/tsconfig.json', import.meta.url)) });

const [
  { createCloudE2eePort },
  { getLogger },
  { makeDesktopLocalPairing },
  { makeStreamsUpdateBinding },
  { encodeStreamsRoomAdditionalData },
] = await Promise.all([
  import('../../cli/src/lib/cloud-cli-port.ts'),
  import('../../cli/src/utils/logger.ts'),
  import('../../electron/src/main/services/e2ee-local-pairing.mts'),
  import('../../../packages/e2ee-core/src/adapters/loro-streams/index.ts'),
  import('../../cli/node_modules/loro-repo/dist/transport/streams.js'),
]);

import {
  StreamsCrdt,
  createLoroDocAdapter,
} from '../../cli/node_modules/@loro-dev/streams-crdt/dist/loro.js';
import { startDevServer } from '../../cli/node_modules/@loro-dev/sqlite-riverrun/dist/index.mjs';
import { Effect, Exit, Result, Scope } from '../../cli/node_modules/effect/dist/index.js';
import { makeNodeE2eeCustody } from '../../../packages/e2ee-core/src/adapters/node-custody/index.ts';
import {
  Bytes,
  accountUserId,
  commitEpochKey,
  hashRecordBytes,
  machineSharingContentScope,
  prepareEpochEnvelope,
  prepareLedgerCommand,
  prepareLedgerRecord,
  prepareMemberJoin,
  scopedDocumentKey,
  sealHistoryPacket,
  sealMachineSharingPolicy,
  sealRpcRequestContent,
  signExecutionIntent,
  signGenesisRecord,
  signLedgerRecord,
  verifyLedger,
  verifyMachineSharingGeneration,
  type LedgerView,
} from '../../../packages/e2ee-core/src/protocol/index.ts';
import { encodeCbor } from '../../../packages/e2ee-core/src/internal/foundation/cbor.ts';
import { ENCRYPTED_ATTACHMENT_CHUNK_BYTES } from '../../../packages/shared/src/encrypted-attachment.ts';
import {
  E2EE_INTENT_KIND,
  canonicalIntentJson,
  encodeE2eeIntentRecord,
} from '../../../packages/shared/src/e2ee-execution-intent.ts';
import {
  encodeRemoteMachineCommandPayload,
  signRemoteMachineOfferV2,
} from '../../../packages/shared/src/e2ee-remote-pairing.ts';
import { encodeE2eeRpcRequestBody } from '../../../packages/loro-streams-rpc/src/e2ee-wire.ts';
import {
  e2eeRpcRequestStream,
  e2eeRpcResource,
  e2eeRpcResponseStream,
} from '../../../packages/loro-streams-rpc/src/e2ee-resource.ts';
import {
  createLoroStreamUrl,
  getLoroStreamIdForDocId,
} from '../../../packages/shared/src/loro-streams-routing.ts';
import {
  DataPlaneTestClient,
  Flock,
  LoroDoc,
  appendSessionUserTurn,
  createGitFixtureRepo,
} from './harness.mts';
import {
  E2eeArtifactBundle,
  type CanaryMap,
  type DaemonRunInfo,
  createCanaries,
  createIsolatedE2eeSandbox,
  isolatedEnvironment,
  readDaemonHealth,
  readDaemonInfo,
  repoRoot,
  resolveRustDevBinary,
  resolveScriptedAcpBinary,
  runCommand,
  scanDirectoryForCanaries,
  seedCliAccount,
  spawnRustDaemon,
  spawnTsDaemon,
} from './e2ee-e2e-lib.mts';
import { startFakeE2eeCloud } from './fake-e2ee-cloud.mts';
import { type JourneyDeps, runJ7, runJ8 } from './e2ee-e2e-j7-j8.mts';

type JourneyId = 'J1' | 'J2' | 'J3' | 'J4' | 'J5' | 'J6' | 'J7' | 'J8';
const ALL_JOURNEYS: readonly JourneyId[] = ['J1', 'J2', 'J3', 'J4', 'J5', 'J6', 'J7', 'J8'];

const PROXY_KEYS = [
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
] as const;

for (const key of PROXY_KEYS) {
  delete process.env[key];
}

const ok = <A, E>(r: Result.Result<A, E>): A => {
  if (Result.isFailure(r)) {
    throw new Error(`E2EE Result failed: ${JSON.stringify(r.failure)}`);
  }
  return r.success;
};
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const unhex = (s: string) => new Uint8Array(Buffer.from(s, 'hex'));
const sha256Hex = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');

function makeRng(seed: string) {
  let state = createHash('sha256').update(seed).digest().readUInt32BE(0) || 0x9e3779b9;
  return {
    nextU32() {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return (t ^ (t >>> 14)) >>> 0;
    },
    hex(bytes: number) {
      const out = Buffer.alloc(bytes);
      for (let i = 0; i < bytes; i++) out[i] = this.nextU32() & 0xff;
      return out.toString('hex');
    },
  };
}

function makeMemoryKeyring() {
  const keys = new Map<string, Map<number, string>>();
  const active = new Map<string, number>();
  return {
    install(workspaceId: string, epoch: number, keyHex: string) {
      const m = keys.get(workspaceId) ?? new Map<number, string>();
      m.set(epoch, keyHex);
      keys.set(workspaceId, m);
      active.set(workspaceId, Math.max(active.get(workspaceId) ?? epoch, epoch));
    },
    get(workspaceId: string, epoch: number) {
      return keys.get(workspaceId)?.get(epoch);
    },
    getActiveEpoch(workspaceId: string) {
      return active.get(workspaceId);
    },
    listEpochs(workspaceId: string) {
      return [...(keys.get(workspaceId)?.keys() ?? [])].sort((a, b) => a - b);
    },
    clear(workspaceId: string) {
      keys.delete(workspaceId);
      active.delete(workspaceId);
    },
  };
}

function makeDeviceKeyringBridge(keyring: ReturnType<typeof makeMemoryKeyring>) {
  return {
    installKey: async (workspaceId: string, epoch: number, key: Uint8Array) => {
      keyring.install(workspaceId, epoch, hex(key));
    },
    setActiveEpoch: async (workspaceId: string, epoch: number) => {
      const k = keyring.get(workspaceId, epoch);
      if (k) keyring.install(workspaceId, epoch, k);
    },
    getKey: async (workspaceId: string, epoch: number) => {
      const k = keyring.get(workspaceId, epoch);
      return k ? unhex(k) : null;
    },
    getCurrentEpoch: async (workspaceId: string) => keyring.getActiveEpoch(workspaceId) ?? null,
    clearWorkspace: async (workspaceId: string) => keyring.clear(workspaceId),
  };
}

function makeDaemonEnv(
  dataDir: string,
  cloudUrl: string,
  homeDir: string,
  extra: Record<string, string | undefined> = {}
): Record<string, string> {
  return isolatedEnvironment(homeDir, dataDir, {
    LODY_PLATFORM: 'cloud',
    LODY_SERVER_URL: cloudUrl,
    LODY_AUTH_URL: cloudUrl,
    LODY_AUTH_SITE_URL: cloudUrl,
    LODY_LORO_STREAMS_BASE_URL: cloudUrl,
    LODY_E2EE_DEV_CUSTODY: '1',
    LODY_LORO_STREAMS_WS_ENABLED: '1',
    ...extra,
  });
}

async function waitFor<T>(
  probe: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 15_000,
  intervalMs = 100,
  label = 'condition'
): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  let lastError: unknown;
  while (true) {
    try {
      const value = await probe();
      if (value !== null && value !== undefined && value !== false) {
        return value;
      }
      lastError = undefined;
    } catch (error) {
      lastError = error;
    }
    if (performance.now() >= deadline) {
      const suffix = lastError ? `; last error: ${String(lastError)}` : '';
      throw new Error(`Timed out waiting for ${label} (${timeoutMs} ms)${suffix}`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

async function waitForDaemonReady(
  dataDir: string,
  timeoutMs = 20_000
): Promise<{ run: DaemonRunInfo; state: any }> {
  return await waitFor(
    async () => {
      try {
        const run = await readDaemonInfo(dataDir);
        const h = await readDaemonHealth(run);
        if (!h.ok) return null;
        const st = await udsRequest(run, '/state', { method: 'GET' });
        if (st.status !== 200) return null;
        return { run, state: st.data };
      } catch {
        return null;
      }
    },
    timeoutMs,
    80,
    `daemon ready in ${dataDir}`
  );
}

async function runDoctorJson(binaryPath: string, env: Record<string, string>): Promise<any> {
  const stdout = await runCommand(binaryPath, ['doctor', '--daemon', '--json'], env);
  return JSON.parse(stdout);
}

async function udsRequest<T = any>(
  run: DaemonRunInfo,
  path: string,
  options: { method?: 'GET' | 'POST'; body?: unknown; control?: boolean } = {}
): Promise<{ status: number; data: T; raw: string }> {
  const method = options.method ?? (options.body !== undefined ? 'POST' : 'GET');
  const socketPath =
    path === '/healthz' || path === '/state' ? run.socketPath : run.controlSocketPath;
  const payload = options.body !== undefined ? JSON.stringify(options.body) : '';
  const headers: Record<string, string> = {
    ...(options.control !== false ? { 'x-lody-local-control': '1' } : {}),
    ...(run.token ? { 'x-lody-local-token': run.token } : {}),
    ...(options.body !== undefined
      ? {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(payload)),
        }
      : {}),
  };
  return await new Promise((resolve, reject) => {
    const req = http.request({ socketPath, agent: false, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(Buffer.from(c)));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed: any = raw;
        try {
          parsed = raw ? JSON.parse(raw) : null;
        } catch {}
        const unwrapped =
          path === '/session-control' && Array.isArray(parsed?.responses)
            ? (parsed.responses.at(-1) ?? parsed)
            : parsed;
        resolve({ status: res.statusCode ?? 0, data: unwrapped, raw });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function makeConvexCaller(cloudUrl: string, cliToken: string) {
  return async (kind: 'action' | 'mutation' | 'query', path: string, args: unknown) => {
    const res = await fetch(`${cloudUrl}/api/${kind}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${cliToken}`,
      },
      body: JSON.stringify({ path, args: [args], format: 'convex_encoded_json' }),
    });
    const text = await res.text();
    let parsed: any;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`Non-JSON response from convex ${path} (${res.status}): ${text}`);
    }
    if (!res.ok || parsed?.status === 'error') {
      throw new Error(`convex ${path} failed (${res.status}): ${JSON.stringify(parsed)}`);
    }
    return parsed?.value !== undefined ? parsed.value : parsed;
  };
}

type Rig = {
  sandbox: ReturnType<typeof createIsolatedE2eeSandbox>;
  artifacts: E2eeArtifactBundle;
  canaries: CanaryMap;
  rng: ReturnType<typeof makeRng>;
  workspaceId: string;
  workspaceSlug: string;
  accountId: string;
  cliToken: string;
  ownerMachineId: string;
  rustBin: string;
  acpBin: string;
  riverrun: Awaited<ReturnType<typeof startDevServer>>;
  cloud: Awaited<ReturnType<typeof startFakeE2eeCloud>>;
  convex: ReturnType<typeof makeConvexCaller>;
  cloudPort: ReturnType<typeof createCloudE2eePort>;
  custody: any;
  owner: any;
  ownerCredential: string;
  genesis: Bytes.GenesisHash;
  genesisHash: string;
  membershipId: Bytes.MembershipId;
  records: Uint8Array[];
  epochs: Map<number, Uint8Array>;
  db: DatabaseSync;
  currentView: () => LedgerView;
  appendLedger: (req: { recordHex: string; requestId: string }) => Promise<void>;
};

async function openNodeCustody(
  directory: string,
  sandbox: ReturnType<typeof createIsolatedE2eeSandbox>
) {
  const wrappingKey = randomBytes(32);
  const scope = Scope.makeUnsafe();
  sandbox.own(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  return await Effect.runPromise(
    makeNodeE2eeCustody({
      directory,
      wrapper: {
        protection: 'os-keystore',
        wrap: async (value: string) => {
          const nonce = randomBytes(12);
          const cipher = createCipheriv('aes-256-gcm', wrappingKey, nonce);
          return Buffer.concat([
            nonce,
            cipher.update(Buffer.from(value, 'utf8')),
            cipher.final(),
            cipher.getAuthTag(),
          ]);
        },
        unwrap: async (value: Uint8Array) => {
          const decipher = createDecipheriv('aes-256-gcm', wrappingKey, value.subarray(0, 12));
          decipher.setAuthTag(value.subarray(-16));
          return {
            result: Buffer.concat([
              decipher.update(value.subarray(12, -16)),
              decipher.final(),
            ]).toString('utf8'),
            shouldReEncrypt: false,
          };
        },
      },
    }).pipe(Scope.provide(scope))
  );
}

async function createRig(journey: JourneyId, seed: string): Promise<Rig> {
  const rng = makeRng(`${seed}:${journey}`);
  const sandbox = createIsolatedE2eeSandbox();
  const artifacts = new E2eeArtifactBundle(join(sandbox.artifactDir, journey), journey, seed, [
    'e2e:e2ee-track-a',
  ]);
  const canaries = createCanaries();
  const rustBin = await resolveRustDevBinary('lody', process.env.LODY_RUST_CLI_BIN);
  const acpBin = await resolveRustDevBinary('lody-scripted-acp', process.env.LODY_SCRIPTED_ACP_BIN);

  const workspaceId = `ws_${journey.toLowerCase()}_${rng.hex(6)}`;
  const workspaceSlug = `slug-${journey.toLowerCase()}-${rng.hex(4)}`;
  const accountId = `acct${rng.hex(6)}`;
  const cliToken = `tok_${rng.hex(16)}`;
  const ownerMachineId = `m-owner-${rng.hex(4)}`;

  const ownerCustody = await openNodeCustody(join(sandbox.root, 'owner-custody'), sandbox);
  const preparedOwner = await Effect.runPromise(ownerCustody.prepareDevice());
  const membershipId = ok(Bytes.membershipId(randomBytes(16)));
  const userId = ok(accountUserId(accountId));
  const epoch0Bytes = randomBytes(32);
  const epoch0Key = ok(Bytes.epochKey(epoch0Bytes));
  const { genesis, record: genesisRecord } = await Effect.runPromise(
    signGenesisRecord({
      signer: preparedOwner.ledgerSigner,
      initialKey: epoch0Key,
      membershipId,
      userId,
    })
  );
  const owner = await Effect.runPromise(ownerCustody.retainDevice(genesis, preparedOwner));
  const ownerDeviceId = ok(Bytes.deviceId(owner.deviceId));
  const { credential: ownerCredential, credentialHash: ownerCredentialHash } =
    await Effect.runPromise(ownerCustody.prepareDeviceCredential(genesis, owner.deviceId));
  const genesisHash = hex(genesis.toBytes());

  const records: Uint8Array[] = [genesisRecord];
  const epochs = new Map<number, Uint8Array>([[0, epoch0Bytes]]);
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE records(position INTEGER PRIMARY KEY, record BLOB NOT NULL)');
  db.prepare('INSERT INTO records VALUES(?,?)').run(0, genesisRecord);

  const currentView = (): LedgerView =>
    ok(
      verifyLedger({
        anchor: genesis,
        records,
        checkpoint: { head: hashRecordBytes(records.at(-1)!), length: records.length },
      })
    );

  const riverrun = await startDevServer({
    host: '127.0.0.1',
    port: 0,
    dbPath: sandbox.riverrunSqlitePath,
    dataDir: join(sandbox.root, 'riverrun'),
  });
  sandbox.own(riverrun.close);
  const bucketRes = await fetch(`${riverrun.baseUrl}/ds/lody-ec`, { method: 'PUT' });
  assert.ok(bucketRes.ok, `Riverrun bucket init failed: ${bucketRes.status}`);

  const fakeCloudDir = join(sandbox.root, 'fake-cloud');
  mkdirSync(fakeCloudDir, { recursive: true });
  const cloud = await startFakeE2eeCloud({
    directory: fakeCloudDir,
    workspaceId,
    userId: accountId,
    cliToken,
    durableStreamsUpstreamUrl: riverrun.baseUrl,
    enableStreamsWebSocket: true,
    upgradeRecordForVersion: async ({ requiredVersion, previousHash }) => {
      assert.equal(hex(hashRecordBytes(records.at(-1)!).toBytes()), previousHash);
      const body = [
        hashRecordBytes(records.at(-1)!).toBytes(),
        ownerDeviceId.toBytes(),
        [9, [1, 2, requiredVersion]],
      ];
      const signature = await Effect.runPromise(
        owner.ledgerSigner.signControl(
          new TextEncoder().encode('lody-e2ee/sig/v2\0'),
          ok(encodeCbor(body))
        )
      );
      return ok(encodeCbor([body, signature]));
    },
    revocationRecordForMachine: async ({ deviceId, previousHash }) => {
      const view = currentView();
      assert.equal(hex(hashRecordBytes(records.at(-1)!).toBytes()), previousHash);
      const nextEpochNum = Math.max(...epochs.keys()) + 1;
      const prevEpochNum = Math.max(...epochs.keys());
      const nextKeyBytes = randomBytes(32);
      const nextKey = ok(Bytes.epochKey(nextKeyBytes));
      const prevKey = ok(Bytes.epochKey(epochs.get(prevEpochNum)!));
      epochs.set(nextEpochNum, nextKeyBytes);
      const commitment = ok(commitEpochKey(genesis, nextEpochNum, nextKey));
      const packet = ok(
        sealHistoryPacket({
          genesis,
          epoch: nextEpochNum,
          currentKey: nextKey,
          previousKey: prevKey,
        })
      );
      const tag = view.inspectState().cloudMachines.has(deviceId) ? 16 : 12;
      const cborBody = ok(
        encodeCbor([
          view.head.toBytes(),
          ownerDeviceId.toBytes(),
          [
            tag,
            ok(Bytes.deviceId(unhex(deviceId))).toBytes(),
            nextEpochNum,
            commitment.toBytes(),
            packet,
          ],
        ])
      );
      const proposal = ok(prepareLedgerRecord(view, cborBody));
      const signed = await Effect.runPromise(signLedgerRecord(proposal, owner.ledgerSigner));
      records.push(signed);
      db.prepare('INSERT INTO records VALUES(?,?)').run(records.length - 1, signed);
      return signed;
    },
  });
  sandbox.own(cloud.close);

  for (const [label, value] of Object.entries(canaries)) {
    const res = await fetch(`${cloud.baseUrl}/__audit/canaries`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(
        typeof value === 'string'
          ? { label, text: value }
          : { label, bytesBase64: Buffer.from(value).toString('base64') }
      ),
    });
    assert.ok(res.ok, `canary registration failed for ${label}`);
  }

  const convex = makeConvexCaller(cloud.baseUrl, cliToken);
  const created = await convex('action', 'e2eeWorkspaces:create', {
    accountId,
    name: `Track A ${journey}`,
    slug: workspaceSlug,
    requestId: `create-${rng.hex(6)}`,
    developerMode: true,
    genesisRecordHex: hex(genesisRecord),
    deviceCredentialHash: ownerCredentialHash,
  });
  assert.equal(created.genesisHash, genesisHash);

  const appendLedger = async (request: { recordHex: string; requestId: string }) => {
    const rec = Buffer.from(request.recordHex, 'hex');
    const committed = await convex('action', 'e2eeWorkspaces:appendRecord', {
      workspaceId,
      ...request,
    });
    assert.equal(
      committed.status,
      'committed',
      `appendRecord rejected: ${JSON.stringify(committed)}`
    );
    records.push(rec);
    db.prepare('INSERT INTO records VALUES(?,?)').run(records.length - 1, rec);
  };

  // Declare baseline client capability so machine joins succeed
  const declare = await Effect.runPromise(
    signLedgerRecord(
      ok(
        prepareLedgerCommand(currentView(), ownerDeviceId, {
          _tag: 'DeclareCapabilities',
          capabilities: [1, 2],
        })
      ),
      owner.ledgerSigner
    )
  );
  await appendLedger({ requestId: `cap-${rng.hex(6)}`, recordHex: hex(declare) });

  const cloudPort = createCloudE2eePort({
    authBaseUrl: cloud.baseUrl,
    authSiteUrl: cloud.baseUrl,
    token: cliToken,
    logger: getLogger(`track-a-${journey}`),
  });

  return {
    sandbox,
    artifacts,
    canaries,
    rng,
    workspaceId,
    workspaceSlug,
    accountId,
    cliToken,
    ownerMachineId,
    rustBin,
    acpBin,
    riverrun,
    cloud,
    convex,
    cloudPort,
    custody: ownerCustody,
    owner,
    ownerCredential,
    genesis,
    genesisHash,
    membershipId,
    records,
    epochs,
    db,
    currentView,
    appendLedger,
  };
}

/**
 * Real Electron Main `makeDesktopLocalPairing` orchestrator pairing a live local daemon
 * (Rust OR TS CLI) via UDS `POST /e2ee/pairing` + epoch envelope delivery.
 */
async function pairDaemonWithElectronMain(input: {
  rig: Rig;
  run: DaemonRunInfo;
  machineId: string;
  deliverEpoch?: number | false;
}) {
  const { rig, run, machineId } = input;
  const desktop = makeDesktopLocalPairing({
    db: rig.db,
    workspaceId: rig.workspaceId,
    genesis: rig.genesis,
    signer: rig.owner,
    ledgerSigner: rig.owner.ledgerSigner,
    current: () => Effect.succeed(rig.currentView()),
  });

  const context = await Effect.runPromise(desktop.context());
  const prepRes = await udsRequest(run, '/e2ee/pairing', {
    method: 'POST',
    body: {
      version: 2,
      type: 'prepare',
      accountId: rig.accountId,
      workspaceId: rig.workspaceId,
      machineId,
      ...context,
    },
  });
  assert.equal(prepRes.status, 200, `/e2ee/pairing prepare HTTP ${prepRes.status}: ${prepRes.raw}`);
  assert.equal(prepRes.data?.ok, true, `/e2ee/pairing prepare !ok: ${prepRes.raw}`);
  const material = prepRes.data;

  const staged = await Effect.runPromise(
    desktop.stage({ ok: true, type: 'prepare', machineId, ...material })
  );
  assert.equal(staged.admitted, false);
  const admission = await Effect.runPromise(desktop.approve(context.pairingSessionId));
  assert.ok(admission, 'desktop.approve returned null');
  await rig.appendLedger(admission);
  const confirmed = await Effect.runPromise(desktop.confirmed(context.pairingSessionId));

  if (input.deliverEpoch !== false) {
    const epNum =
      typeof input.deliverEpoch === 'number' ? input.deliverEpoch : Math.max(...rig.epochs.keys());
    await deliverEpochKeyToDevice(rig, epNum, material.deviceId);
  }

  const actRes = await udsRequest(run, '/e2ee/pairing', {
    method: 'POST',
    body: {
      version: 2,
      type: 'activate',
      machineId,
      accountId: rig.accountId,
      workspaceId: rig.workspaceId,
      genesisHash: rig.genesisHash,
      approverDeviceId: context.approverDeviceId,
      approverSigningPublicKey: context.approverSigningPublicKey,
      checkpointPosition: context.checkpointPosition,
      checkpointHash: context.checkpointHash,
      pairingSessionId: context.pairingSessionId,
      machineDeviceId: material.deviceId,
    },
  });
  assert.equal(actRes.status, 200, `/e2ee/pairing activate HTTP ${actRes.status}: ${actRes.raw}`);
  assert.equal(actRes.data?.ok, true, `/e2ee/pairing activate !ok: ${actRes.raw}`);

  return { machineDeviceId: material.deviceId as string, material, context, confirmed };
}

async function deliverEpochKeyToDevice(rig: Rig, epochNum: number, deviceIdHex: string) {
  const keyBytes = rig.epochs.get(epochNum);
  assert.ok(keyBytes, `Missing epoch ${epochNum} key in rig`);
  const envelope = await Effect.runPromise(
    prepareEpochEnvelope({
      context: {
        genesis: rig.genesis,
        epoch: ok(Bytes.epochNumber(epochNum)),
        sender: ok(Bytes.deviceId(rig.owner.deviceId)),
        recipient: ok(Bytes.deviceId(unhex(deviceIdHex))),
      },
      key: ok(Bytes.epochKey(keyBytes)),
      signer: rig.owner.ledgerSigner,
      ledger: () => Effect.succeed(rig.currentView()),
    })
  );
  await rig.cloudPort.mailboxCall('put', {
    workspaceId: rig.workspaceId,
    credential: rig.ownerCredential,
    id: `${epochNum.toString(16).padStart(4, '0')}${randomBytes(14).toString('hex')}`,
    frameHex: hex(envelope),
  });
}

async function setupMachineProjectAndScriptedAcp(input: {
  rig: Rig;
  run: DaemonRunInfo;
  machineId: string;
  configId?: string;
  projectRootParent?: string;
}) {
  const { rig, run, machineId } = input;
  const cfgId = input.configId ?? `cfg-scripted-${rig.rng.hex(4)}`;
  const parentDir = input.projectRootParent ?? rig.sandbox.root;
  mkdirSync(parentDir, { recursive: true });
  const repoDir = createGitFixtureRepo(parentDir);

  const projRes = await udsRequest(run, '/project-control', {
    method: 'POST',
    body: {
      type: 'local-project/add',
      machineId,
      rootPath: repoDir,
      workspace: rig.workspaceId,
    },
  });
  assert.equal(projRes.status, 200, `local-project/add failed: ${projRes.raw}`);
  const localProjectId = projRes.data?.result?.localProjectId as string;
  assert.ok(localProjectId, `missing localProjectId: ${projRes.raw}`);

  const dpSetup = new DataPlaneTestClient(run.dataPlaneSocketPath, run.token);
  await dpSetup.connect();
  try {
    const mfRoom = {
      scope: 'flock-doc' as const,
      flockDocId: `${rig.workspaceId}:mf:${machineId}`,
    };
    const peer = `setup-${rig.rng.hex(4)}`;
    await dpSetup.join(rig.workspaceId, peer, mfRoom);
    const flock = new Flock(peer);
    flock.set(['agentConfig', cfgId], {
      id: cfgId,
      machineId,
      cliType: 'custom',
      agentType: 'scripted-acp',
      name: 'Scripted ACP E2EE',
      description: 'Real scripted ACP binary',
      env: {},
      customAcp: { command: rig.acpBin, args: [] },
    });
    dpSetup.sendUpdate(rig.workspaceId, peer, mfRoom, {
      kind: 'flock-json',
      bundle: flock.exportJson(),
    });
    const reader = new DataPlaneTestClient(run.dataPlaneSocketPath, run.token);
    await reader.connect();
    try {
      await waitFor(
        async () => {
          const snap = await reader.join(rig.workspaceId, `cfg-read-${rig.rng.hex(3)}`, mfRoom);
          const catalog = new Flock('cfg-reader');
          if (snap.payload?.bundle) catalog.importJson(snap.payload.bundle);
          return catalog.get(['agentConfig', cfgId])?.id === cfgId ? true : null;
        },
        10_000,
        100,
        `agentConfig ${cfgId} visible in mfRoom`
      );
    } finally {
      await reader.close();
    }
  } finally {
    await dpSetup.close();
  }

  return { repoDir, localProjectId, cfgId };
}

async function assertZeroLeaks(rig: Rig, dirs: string[], label: string) {
  const violations = rig.cloud.getViolations();
  assert.equal(
    violations.length,
    0,
    `${label}: Wire Canary violations: ${JSON.stringify(violations)}`
  );
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    const hits = await scanDirectoryForCanaries(dir, rig.canaries);
    rig.artifacts.canaryReport(`${label}:${dir}`, hits);
    assert.equal(hits.length, 0, `${label}: Disk canary leak in ${dir}: ${JSON.stringify(hits)}`);
  }
}

async function fetchOwnerContentStreamsToken(rig: Rig): Promise<{
  token: string;
  gatewayBaseUrl: string;
  bucketId: string;
}> {
  const res = await rig.convex('action', 'e2eeContent:contentStreamsToken', {
    workspaceId: rig.workspaceId,
    credential: rig.ownerCredential,
  });
  assert.ok(
    res?.token && res?.gatewayBaseUrl,
    `contentStreamsToken failed: ${JSON.stringify(res)}`
  );
  return res;
}

async function appendEncryptedDocUpdate(
  rig: Rig,
  docId: string,
  mutate: (doc: LoroDoc) => void,
  epochNum: number
) {
  const { token, gatewayBaseUrl } = await fetchOwnerContentStreamsToken(rig);
  const streamUrl = createLoroStreamUrl({
    baseUrl: gatewayBaseUrl,
    bucketId: 'lody-ec',
    streamId: getLoroStreamIdForDocId(rig.workspaceId, docId),
  });
  const putStream = await fetch(streamUrl, {
    method: 'PUT',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' },
  });
  assert.ok(putStream.ok, `PUT encrypted stream failed: ${putStream.status}`);
  const namespace = `lody-e2ee:${rig.genesisHash}`;
  const roomIdObj = { kind: 'doc' as const, docId };
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const binding = yield* makeStreamsUpdateBinding({
          genesis: rig.genesis,
          resource: `doc:${docId}`,
          model: 'loro',
          writeEpoch: epochNum,
          signer: rig.owner.ledgerSigner,
          ledger: () => Effect.succeed(rig.currentView()),
          readEpochKey: (epoch) => {
            const bytes = rig.epochs.get(epoch);
            return bytes
              ? Effect.succeed(ok(Bytes.epochKey(bytes)))
              : Effect.fail(new Error(`missing epoch ${epoch}`));
          },
        });
        yield* Effect.promise(async () => {
          const doc = new LoroDoc();
          const writer = new StreamsCrdt({
            streamUrl,
            adapter: createLoroDocAdapter(doc),
            auth: token,
            e2ee: {
              readPolicy: 'encrypted-only',
              writePolicy: 'encrypt',
              provider: {
                maxSealOverheadBytes: binding.maxSealOverheadBytes,
                seal: async (req: any) =>
                  Effect.runPromise(
                    binding.seal({
                      ...req,
                      additionalData: (header: Uint8Array) =>
                        encodeStreamsRoomAdditionalData(
                          namespace,
                          roomIdObj,
                          req.additionalData(header)
                        ),
                    })
                  ),
                open: async (req: any) =>
                  Effect.runPromise(
                    binding.open({
                      ...req,
                      additionalData: encodeStreamsRoomAdditionalData(
                        namespace,
                        roomIdObj,
                        req.additionalData
                      ),
                    })
                  ),
              },
            },
          });
          const joinRes = await writer.join();
          assert.ok(joinRes.ok, `StreamsCrdt join failed: ${JSON.stringify(joinRes)}`);
          try {
            mutate(doc);
            doc.commit();
            const syncRes = await writer.sync();
            assert.ok(syncRes.ok, `StreamsCrdt sync failed: ${JSON.stringify(syncRes)}`);
          } finally {
            await writer.close?.();
          }
        });
      })
    )
  );
}

// ===========================================================================
// J1: Cold E2EE workspace -> Electron Main pairing -> 4 MiB encrypted attachment
//     + real scripted-acp turn -> 0 Wire Canary + 0 Riverrun SQLite (-wal) leaks
// ===========================================================================
async function runJ1(seed: string) {
  const rig = await createRig('J1', seed);
  try {
    rig.artifacts.record('j1-start', { workspaceId: rig.workspaceId, seed });
    const dataDir = join(rig.sandbox.dataDir, 'rust-j1');
    mkdirSync(dataDir, { recursive: true });

    const daemon = await spawnRustDaemon({
      sandbox: rig.sandbox,
      cloudUrl: rig.cloud.baseUrl,
      dataDir,
      binaryPath: rig.rustBin,
      devCustody: true,
      credentials: {
        userId: rig.accountId,
        cliToken: rig.cliToken,
        email: 'j1@lody.local',
        machineId: rig.ownerMachineId,
      },
    });

    const run = daemon.runInfo;
    await pairDaemonWithElectronMain({ rig, run, machineId: rig.ownerMachineId });

    const unlockedDoc = await waitFor(
      async () => {
        const doc: any = await daemon.doctorSnapshot();
        const ws = doc?.e2ee?.workspaces?.find((w: any) => w.workspaceId === rig.workspaceId);
        return ws?.state === 'unlocked' && ws.allowsWrites && !ws.sealingHeld ? doc : null;
      },
      20_000,
      150,
      'J1 Rust daemon unlocked'
    );
    rig.artifacts.doctorSnapshot('j1-unlocked', unlockedDoc);

    // Register local project & lody-scripted-acp agent config
    const { localProjectId, repoDir, cfgId } = await setupMachineProjectAndScriptedAcp({
      rig,
      run,
      machineId: rig.ownerMachineId,
    });

    // 4 MiB + 4096 B encrypted attachment upload + download verification
    const sid = `sess_j1_${rig.rng.hex(6)}`;
    const attachPath = join(rig.sandbox.root, 'j1-canary-4mib.bin');
    const payload = Buffer.alloc(ENCRYPTED_ATTACHMENT_CHUNK_BYTES + 4096, 0x4b);
    Buffer.from(String(rig.canaries.attachmentText), 'utf8').copy(payload, 0);
    Buffer.from(String(rig.canaries.attachmentText), 'utf8').copy(
      payload,
      ENCRYPTED_ATTACHMENT_CHUNK_BYTES
    );
    await writeFile(attachPath, payload);
    const expectedSha = sha256Hex(payload);

    // Local plaintext handoff MUST be refused on encrypted workspace
    const refusedLocal = await udsRequest(run, '/session-control', {
      method: 'POST',
      body: {
        type: 'session/file-send-local',
        machineId: rig.ownerMachineId,
        workspaceId: rig.workspaceId,
        sessionId: sid,
        paths: [attachPath],
      },
    });
    assert.equal(
      refusedLocal.data?.success,
      false,
      'session/file-send-local must fail on E2EE workspace'
    );

    const uploadRes = await udsRequest(run, '/session-control', {
      method: 'POST',
      body: {
        type: 'session/file-upload',
        workspaceId: rig.workspaceId,
        sessionId: sid,
        paths: [attachPath],
      },
    });
    assert.equal(uploadRes.status, 200, `upload HTTP ${uploadRes.status}: ${uploadRes.raw}`);
    assert.equal(uploadRes.data?.success, true, `upload failed: ${uploadRes.raw}`);
    const uploadedFile = uploadRes.data.files?.[0];
    assert.ok(uploadedFile?.encryption, `missing encryption manifest: ${uploadRes.raw}`);
    assert.equal(uploadedFile.encryption.parts.length, 2, '4MiB+ file must upload as 2 chunks');
    assert.equal(uploadedFile.sha256, expectedSha);

    const restoredPath = join(rig.sandbox.root, 'j1-restored-4mib.bin');
    const dlRes = await udsRequest(run, '/session-control', {
      method: 'POST',
      body: {
        type: 'session/file-download',
        workspaceId: rig.workspaceId,
        sessionId: sid,
        encryption: uploadedFile.encryption,
        destPath: restoredPath,
      },
    });
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.data?.success, true, `download failed: ${dlRes.raw}`);
    assert.equal(dlRes.data.sha256, expectedSha, 'downloaded SHA-256 mismatch');
    assert.deepEqual(await readFile(restoredPath), payload, 'decrypted bytes mismatch');

    // Run real lody-scripted-acp turn via session CRDT + meta Flock
    const dp = new DataPlaneTestClient(run.dataPlaneSocketPath, run.token);
    await dp.connect();
    try {
      const roomId = `session-${sid}`;
      const sessionRoom = { scope: 'doc' as const, docId: roomId };
      await dp.join(rig.workspaceId, 'j1-peer', { scope: 'meta' });
      await dp.join(rig.workspaceId, 'j1-peer', sessionRoom);

      const doc = new LoroDoc();
      const turnId = `turn-j1-${rig.rng.hex(4)}`;
      appendSessionUserTurn(doc, sid, turnId, String(rig.canaries.promptText), {
        userId: rig.accountId,
        agentType: 'scripted-acp',
        modelId: 'v2-pro',
        modeId: 'agent',
      });
      dp.sendUpdate(rig.workspaceId, 'j1-peer', sessionRoom, {
        kind: 'doc-update',
        dataBase64: Buffer.from(doc.export({ mode: 'snapshot' })).toString('base64'),
      });

      const meta = new Flock('j1-peer');
      meta.set(['e', roomId], true);
      meta.set(['m', roomId, 'id'], sid);
      meta.set(['m', roomId, 'machineId'], rig.ownerMachineId);
      meta.set(['m', roomId, 'userId'], rig.accountId);
      meta.set(['m', roomId, 'cliType'], 'custom');
      meta.set(['m', roomId, 'agentType'], 'scripted-acp');
      meta.set(['m', roomId, 'agentConfigId'], cfgId);
      meta.set(['m', roomId, 'isArchived'], false);
      meta.set(['m', roomId, 'createdAt'], new Date().toISOString());
      meta.set(['m', roomId, 'status'], { type: 'initializing' });
      meta.set(['m', roomId, 'historyBackend'], 'loro');
      meta.set(['m', roomId, 'latestUserMsgId'], turnId);
      meta.set(['m', roomId, 'project'], {
        type: 'local',
        id: localProjectId,
        name: 'j1-repo',
        path: repoDir,
      });
      dp.sendUpdate(
        rig.workspaceId,
        'j1-peer',
        { scope: 'meta' },
        { kind: 'flock-json', bundle: meta.exportJson() }
      );

      const assistantTurn = await waitFor(
        async () => {
          const merged = new LoroDoc();
          for (const m of dp.messages) {
            if (
              m.type === 'update' &&
              m.room?.scope === 'doc' &&
              m.room?.docId === roomId &&
              m.payload?.kind === 'doc-update'
            ) {
              merged.import(Buffer.from(m.payload.dataBase64, 'base64'));
            }
          }
          const hist: any[] = (merged.toJSON() as any)?.history ?? [];
          return (
            hist.find((h) => h.role === 'assistant' && h.userTurnId === turnId && h.finished) ??
            null
          );
        },
        25_000,
        100,
        'J1 scripted ACP reply'
      ).catch(async (err) => {
        const snap = await dp.join(rig.workspaceId, 'j1-diag', { scope: 'meta' }).catch(() => null);
        const stFlock = new Flock('j1-diag');
        if (snap?.payload?.bundle) stFlock.importJson(snap.payload.bundle);
        const logFiles = await readdir(join(dataDir, 'logs')).catch(() => []);
        const logs = await Promise.all(
          logFiles.map(
            async (f) => `${f}:\n${(await readFile(join(dataDir, 'logs', f), 'utf8')).slice(-2500)}`
          )
        );
        throw new Error(
          `${err instanceof Error ? err.message : String(err)}\nmeta=${JSON.stringify(stFlock.get(['m', roomId]))}\n${logs.join('\n')}`
        );
      });
      const replyText = (assistantTurn.items ?? [])
        .filter((i: any) => i.type === 'text')
        .map((i: any) => i.text)
        .join('');
      assert.ok(
        replyText.includes(String(rig.canaries.promptText)),
        `ACP reply missing prompt canary: ${replyText}`
      );
    } finally {
      await dp.close();
    }

    // Assert 0 Wire Canary violations + 0 Riverrun SQLite (-wal) plaintext leaks
    await assertZeroLeaks(
      rig,
      [join(rig.sandbox.root, 'riverrun'), join(rig.sandbox.root, 'fake-cloud')],
      'J1'
    );
    const sqliteWalFiles = [
      rig.sandbox.riverrunSqlitePath,
      `${rig.sandbox.riverrunSqlitePath}-wal`,
      `${rig.sandbox.riverrunSqlitePath}-shm`,
    ].filter((p) => existsSync(p));
    for (const f of sqliteWalFiles) {
      const buf = await readFile(f);
      for (const [label, c] of Object.entries(rig.canaries)) {
        const needle = typeof c === 'string' ? Buffer.from(c, 'utf8') : Buffer.from(c);
        assert.equal(buf.includes(needle), false, `J1: SQLite file ${f} leaked canary ${label}`);
      }
    }

    await daemon.stop();
    rig.artifacts.record('j1-passed', { sha256: expectedSha });
    rig.artifacts.write();
    console.log('[J1] PASSED');
  } finally {
    await rig.sandbox.close();
  }
}

// ===========================================================================
// J2: Dual live TS CLI || Rust Daemon bidirectional encrypted interop +
//     MachineSharing v4 + ExecutionIntentV2 + 20-cap persisted + revocation
// ===========================================================================
async function runJ2(seed: string) {
  const rig = await createRig('J2', seed);
  try {
    rig.artifacts.record('j2-start', { workspaceId: rig.workspaceId, seed });
    const rustDir = join(rig.sandbox.dataDir, 'rust-j2');
    const tsDir = join(rig.sandbox.dataDir, 'ts-j2');
    const tsMachineId = `m-ts-${rig.rng.hex(4)}`;
    mkdirSync(rustDir, { recursive: true });
    mkdirSync(tsDir, { recursive: true });

    const rustDaemon = await spawnRustDaemon({
      sandbox: rig.sandbox,
      cloudUrl: rig.cloud.baseUrl,
      dataDir: rustDir,
      binaryPath: rig.rustBin,
      devCustody: true,
      credentials: {
        userId: rig.accountId,
        cliToken: rig.cliToken,
        email: 'j2-rust@lody.local',
        machineId: rig.ownerMachineId,
      },
    });

    const tsDaemon = await spawnTsDaemon({
      sandbox: rig.sandbox,
      cloudUrl: rig.cloud.baseUrl,
      dataDir: tsDir,
      credentials: {
        userId: rig.accountId,
        cliToken: rig.cliToken,
        email: 'j2-ts@lody.local',
        machineId: tsMachineId,
      },
      extraEnv: { LODY_LORO_STREAMS_WS_ENABLED: '1' },
    });

    const rustRun = rustDaemon.runInfo;
    const tsRun = tsDaemon.runInfo;

    const rustPaired = await pairDaemonWithElectronMain({
      rig,
      run: rustRun,
      machineId: rig.ownerMachineId,
    });
    const tsPaired = await pairDaemonWithElectronMain({
      rig,
      run: tsRun,
      machineId: tsMachineId,
    });

    await waitFor(
      async () => {
        const doc: any = await rustDaemon.doctorSnapshot();
        const ws = doc?.e2ee?.workspaces?.find((w: any) => w.workspaceId === rig.workspaceId);
        return ws?.state === 'unlocked' && ws.allowsWrites ? doc : null;
      },
      20_000,
      150,
      'J2 Rust unlocked'
    );

    // Bidirectional interop over shared Riverrun lody-ec stream (TS CLI -> Rust, Rust -> TS CLI)
    const {
      localProjectId: rustProjId,
      repoDir: rustRepoDir,
      cfgId: rustCfgId,
    } = await setupMachineProjectAndScriptedAcp({
      rig,
      run: rustRun,
      machineId: rig.ownerMachineId,
    });

    // Establish TS data-plane + Rust data-plane connected to same workspace
    const rustDp = new DataPlaneTestClient(rustRun.dataPlaneSocketPath, rustRun.token);
    const tsDp = new DataPlaneTestClient(tsRun.dataPlaneSocketPath, tsRun.token);
    await Promise.all([rustDp.connect(), tsDp.connect()]);
    try {
      // Wait until both daemons have attached remote E2EE Streams & exchanged meta over lody-ec.
      await waitFor(
        async () => {
          const tSnap = await tsDp.join(rig.workspaceId, `j2-ts-meta-${rig.rng.hex(3)}`, {
            scope: 'meta',
          });
          const rSnap = await rustDp.join(rig.workspaceId, `j2-rust-meta-${rig.rng.hex(3)}`, {
            scope: 'meta',
          });
          const tf = new Flock('j2-t-meta');
          const rf = new Flock('j2-r-meta');
          if (tSnap.payload?.bundle) tf.importJson(tSnap.payload.bundle);
          if (rSnap.payload?.bundle) rf.importJson(rSnap.payload.bundle);
          const ownerSeenByTs = Boolean(tf.get(['m', `machine-${rig.ownerMachineId}`, 'id']));
          const tsSeenByRust = Boolean(rf.get(['m', `machine-${tsMachineId}`, 'id']));
          return ownerSeenByTs && tsSeenByRust ? true : null;
        },
        20_000,
        150,
        'J2 bidirectional E2EE meta room sync (TS <-> Rust)'
      ).catch(async (err) => {
        const tSnap = await tsDp
          .join(rig.workspaceId, `j2-ts-meta-d`, { scope: 'meta' })
          .catch((e) => ({ err: String(e) }));
        const rSnap = await rustDp
          .join(rig.workspaceId, `j2-rust-meta-d`, { scope: 'meta' })
          .catch((e) => ({ err: String(e) }));
        throw new Error(`${err}\ntSnap=${JSON.stringify(tSnap)}\nrSnap=${JSON.stringify(rSnap)}`);
      });

      const interopDocId = `session-j2-${rig.rng.hex(4)}`;
      const interopRoom = { scope: 'doc' as const, docId: interopDocId };
      await Promise.all([
        rustDp.join(rig.workspaceId, 'j2-rust-peer', { scope: 'meta' }),
        rustDp.join(rig.workspaceId, 'j2-rust-peer', interopRoom),
        tsDp.join(rig.workspaceId, 'j2-ts-peer', { scope: 'meta' }),
        tsDp.join(rig.workspaceId, 'j2-ts-peer', interopRoom),
      ]);

      // 1. TS CLI writes encrypted CRDT doc update -> Rust decrypts & receives it!
      const sidTs = interopDocId.replace('session-', '');
      const tsDoc = new LoroDoc();
      const tsMarker = `ts-to-rust-${String(rig.canaries.promptText)}`;
      appendSessionUserTurn(tsDoc, sidTs, 'turn-ts-1', tsMarker, {
        userId: rig.accountId,
      });
      tsDp.sendUpdate(rig.workspaceId, 'j2-ts-peer', interopRoom, {
        kind: 'doc-update',
        dataBase64: Buffer.from(tsDoc.export({ mode: 'snapshot' })).toString('base64'),
      });
      // Re-open doc room on TS data-plane after writing so joinDocRoom pushes local update to lody-ec.
      const tsTrigger = new DataPlaneTestClient(tsRun.dataPlaneSocketPath, tsRun.token);
      await tsTrigger.connect();
      try {
        await tsTrigger.join(rig.workspaceId, `j2-ts-push-${rig.rng.hex(3)}`, interopRoom);
      } finally {
        tsTrigger.close();
      }

      await waitFor(
        async () => {
          const merged = new LoroDoc();
          for (const m of rustDp.messages) {
            if (
              (m.type === 'update' || m.type === 'joined') &&
              m.room?.docId === interopDocId &&
              m.payload?.kind === 'doc-update'
            ) {
              merged.import(Buffer.from(m.payload.dataBase64, 'base64'));
            }
          }
          const rawJson = JSON.stringify(merged.toJSON());
          return rawJson.includes(tsMarker) ? merged : null;
        },
        20_000,
        100,
        'Rust decrypts TS E2EE CRDT turn'
      );

      // 2. Rust writes encrypted CRDT + scripted-ACP turn -> TS CLI decrypts & receives it!
      const sidRust = `sess_j2_${rig.rng.hex(4)}`;
      const rustRoomId = `session-${sidRust}`;
      const rustSessRoom = { scope: 'doc' as const, docId: rustRoomId };
      await rustDp.join(rig.workspaceId, 'j2-rust-peer', rustSessRoom);
      const rustDoc = new LoroDoc();
      const rustMarker = `rust-to-ts-${String(rig.canaries.replyText)}`;
      const turnRustId = 'turn-rust-1';
      appendSessionUserTurn(rustDoc, sidRust, turnRustId, rustMarker, {
        userId: rig.accountId,
        agentType: 'scripted-acp',
      });
      rustDp.sendUpdate(rig.workspaceId, 'j2-rust-peer', rustSessRoom, {
        kind: 'doc-update',
        dataBase64: Buffer.from(rustDoc.export({ mode: 'snapshot' })).toString('base64'),
      });
      const meta = new Flock('j2-rust-peer');
      meta.set(['e', rustRoomId], true);
      meta.set(['m', rustRoomId, 'id'], sidRust);
      meta.set(['m', rustRoomId, 'machineId'], rig.ownerMachineId);
      meta.set(['m', rustRoomId, 'userId'], rig.accountId);
      meta.set(['m', rustRoomId, 'cliType'], 'custom');
      meta.set(['m', rustRoomId, 'agentType'], 'scripted-acp');
      meta.set(['m', rustRoomId, 'agentConfigId'], rustCfgId);
      meta.set(['m', rustRoomId, 'isArchived'], false);
      meta.set(['m', rustRoomId, 'createdAt'], new Date().toISOString());
      meta.set(['m', rustRoomId, 'status'], { type: 'initializing' });
      meta.set(['m', rustRoomId, 'historyBackend'], 'loro');
      meta.set(['m', rustRoomId, 'latestUserMsgId'], turnRustId);
      meta.set(['m', rustRoomId, 'project'], {
        type: 'local',
        id: rustProjId,
        name: 'j2-repo',
        path: rustRepoDir,
      });
      rustDp.sendUpdate(
        rig.workspaceId,
        'j2-rust-peer',
        { scope: 'meta' },
        { kind: 'flock-json', bundle: meta.exportJson() }
      );

      // First wait until Rust completes the scripted-ACP turn locally and pushes to lody-ec.
      await waitFor(
        async () => {
          const snap = await rustDp.join(
            rig.workspaceId,
            `j2-r-done-${rig.rng.hex(3)}`,
            rustSessRoom
          );
          if (snap.payload?.kind !== 'doc-update') return null;
          const doc = new LoroDoc();
          doc.import(Buffer.from(snap.payload.dataBase64, 'base64'));
          const hist: any[] = (doc.toJSON() as any)?.history ?? [];
          return hist.some((h) => h.role === 'assistant' && h.finished) ? true : null;
        },
        20_000,
        150,
        'Rust scripted-ACP turn completed'
      );

      await waitFor(
        async () => {
          const snap = await tsDp.join(
            rig.workspaceId,
            `j2-ts-pull-${rig.rng.hex(3)}`,
            rustSessRoom
          );
          const merged = new LoroDoc();
          if (snap.payload?.kind === 'doc-update') {
            merged.import(Buffer.from(snap.payload.dataBase64, 'base64'));
          }
          for (const m of tsDp.messages) {
            if (
              (m.type === 'update' || m.type === 'joined') &&
              m.room?.docId === rustRoomId &&
              m.payload?.kind === 'doc-update'
            ) {
              merged.import(Buffer.from(m.payload.dataBase64, 'base64'));
            }
          }
          const hist: any[] = (merged.toJSON() as any)?.history ?? [];
          const asst = hist.find((h) => h.role === 'assistant' && h.finished);
          return asst && JSON.stringify(asst).includes(rustMarker) ? asst : null;
        },
        25_000,
        200,
        'TS CLI decrypts Rust E2EE scripted-ACP turn'
      );
    } finally {
      await Promise.all([rustDp.close(), tsDp.close()]);
    }

    // MachineSharing v4 + ExecutionIntentV2 + 20-cap persisted + revocation!
    const memberCustody = await openNodeCustody(
      join(rig.sandbox.root, 'member-custody'),
      rig.sandbox
    );
    const prepMember = await Effect.runPromise(memberCustody.prepareDevice());
    const memberMembershipId = ok(Bytes.membershipId(randomBytes(16)));
    const memberUserId = ok(accountUserId(`member${rig.rng.hex(6)}`));
    const preparedJoin = await Effect.runPromise(
      prepareMemberJoin({
        genesis: rig.genesis,
        requestId: ok(Bytes.requestId(randomBytes(16))),
        userId: memberUserId,
        expiresAt: null,
        signer: prepMember.ledgerSigner,
      })
    );
    const joinBody = ok(
      prepareLedgerCommand(rig.currentView(), ok(Bytes.deviceId(rig.owner.deviceId)), {
        _tag: 'AdmitMember',
        membershipId: memberMembershipId,
        request: preparedJoin.request,
      })
    );
    const joinRecord = await Effect.runPromise(signLedgerRecord(joinBody, rig.owner.ledgerSigner));
    await rig.appendLedger({
      requestId: `add-member-${rig.rng.hex(4)}`,
      recordHex: hex(joinRecord),
    });
    const memberSigner = await Effect.runPromise(
      memberCustody.retainDevice(rig.genesis, prepMember)
    );

    // Deliver epoch 0 key to member so member can seal MachineSharing/RPC
    await deliverEpochKeyToDevice(rig, 0, hex(memberSigner.deviceId));

    // Commit signed MachineSharingV4 policy (sharedWithTeam = true)
    const ep0Key = ok(Bytes.epochKey(rig.epochs.get(0)!));
    const machineDev = rig.currentView().inspectState().devices.get(rustPaired.machineDeviceId);
    assert.ok(machineDev, 'missing rust machine device in ledger view');
    const genRes = ok(
      verifyMachineSharingGeneration({
        ledger: rig.currentView(),
        machineId: rig.ownerMachineId,
        device: ok(Bytes.signingPublicKey(machineDev.keyBundle.transportPublicKey)),
      })
    );
    const scope = {
      workspaceId: rig.workspaceId,
      genesisHash: rig.genesisHash,
      machineId: rig.ownerMachineId,
      ownerMembershipId: hex(rig.membershipId.toBytes()),
      generation: genRes.generation,
    };
    const commitSharing = async (
      sharedWithTeam: boolean,
      rev: number,
      prevDigest: string | null
    ) => {
      const reqId = randomBytes(16).toString('hex');
      const policy = {
        sessions: [],
        workspaceId: rig.workspaceId,
        genesisHash: rig.genesisHash,
        machineId: rig.ownerMachineId,
        ownerMembershipId: hex(rig.membershipId.toBytes()),
        revision: rev,
        previousDigest: prevDigest,
        sharedWithTeam,
        projects: [],
        signer: hex(rig.owner.deviceId),
        issuedAt: Date.now(),
        requestId: reqId,
        generation: genRes.generation,
      };
      const contentScope = ok(machineSharingContentScope(policy, 0));
      const frame = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const documentKey = yield* scopedDocumentKey(contentScope, ep0Key);
            return yield* sealMachineSharingPolicy({
              policy,
              epoch: 0,
              documentKey,
              signer: rig.owner.ledgerSigner,
              ledger: () => Effect.succeed(rig.currentView()),
              machineGeneration: genRes,
            });
          })
        )
      );
      const committed = await rig.convex('mutation', 'e2eeMachineSharing:commit', {
        ...scope,
        credential: rig.ownerCredential,
        expectedHead:
          prevDigest !== null
            ? { ...scope, status: 'active' as const, revision: rev - 1, digest: prevDigest }
            : null,
        revision: rev,
        previousDigest: prevDigest,
        requestId: reqId,
        frameHex: hex(frame),
      });
      assert.equal(
        committed.status,
        'committed',
        `sharing commit ${rev} failed: ${JSON.stringify(committed)}`
      );
      return committed.version.digest as string;
    };

    const sharingDigest1 = await commitSharing(true, 1, null);

    // Helper for member-signed ExecutionIntentV2 calls against Rust daemon
    const sendSignedMemberRpc = async (
      targetRun: DaemonRunInfo,
      method: string,
      requestId: string,
      params: Record<string, unknown>
    ) => {
      const headHash = hashRecordBytes(rig.records.at(-1)!);
      const sessionId = String(params.sessionId ?? '');
      const contentDigest = createHash('sha256')
        .update(canonicalIntentJson({ v: 1, method, params }))
        .digest();
      const sig = await Effect.runPromise(
        signExecutionIntent({
          kind: E2EE_INTENT_KIND.memberInput,
          genesis: rig.genesis,
          workspaceId: rig.workspaceId,
          targetMachineId: rig.ownerMachineId,
          scope: sessionId,
          messageId: requestId,
          contentDigest,
          ledgerPosition: rig.records.length - 1,
          ledgerHead: headHash,
          signer: memberSigner.ledgerSigner,
        })
      );
      const intentB64 = encodeE2eeIntentRecord({
        kind: E2EE_INTENT_KIND.memberInput,
        signerDeviceId: memberSigner.deviceId,
        ledgerPosition: rig.records.length - 1,
        ledgerHead: headHash.toBytes(),
        signature: sig,
      });
      return await udsRequest(targetRun, '/e2ee-remote-rpc', {
        method: 'POST',
        body: {
          workspaceId: rig.workspaceId,
          machineId: rig.ownerMachineId,
          requestId,
          method,
          params,
          requesterDeviceIdHex: hex(memberSigner.deviceId),
          e2eeIntent: intentB64,
        },
      });
    };

    // Wait until Rust daemon's periodic ledger sync picks up the admitted member + MachineSharingV4 policy.
    // Using Read-lane session/live-status does not consume a Write-lane derivation quota slot.
    let probeIdx = 0;
    await waitFor(
      async () => {
        const r = await sendSignedMemberRpc(
          rustRun,
          'session/live-status',
          `j2-probe-${++probeIdx}`,
          {
            sessionId: 'sess-j2-shared',
          }
        );
        return r.status === 200 && r.data?.ok === true ? r : null;
      },
      15_000,
      150,
      'Rust daemon accepts member after AdmitMember + MachineSharingV4 sync'
    );

    // Member sends 20 derived ExecutionIntentV2 write calls against same rootTurnId -> all 20 succeed; 21st rejected!
    const sharedRootTurn = `root-j2-${rig.rng.hex(4)}`;
    const makeSteerParams = (rootTurnId: string, seq: number) => ({
      sessionId: 'sess-j2-shared',
      rootTurnId,
      expectedTurnId: 'turn-expected-j2',
      userTurnId: `user-turn-j2-${seq}`,
      userId: rig.accountId,
      timestamp: new Date().toISOString(),
      inputConfig: { prompt: `steer-${seq}` },
    });
    for (let i = 1; i <= 20; i++) {
      const r = await sendSignedMemberRpc(
        rustRun,
        'session/steer',
        `j2-derive-${i}`,
        makeSteerParams(sharedRootTurn, i)
      );
      assert.equal(r.status, 200, `derived #${i} failed (${r.status}): ${r.raw}`);
      assert.equal(r.data?.ok, true, `derived #${i} !ok: ${r.raw}`);
    }
    const denied21 = await sendSignedMemberRpc(
      rustRun,
      'session/steer',
      'j2-derive-21',
      makeSteerParams(sharedRootTurn, 21)
    );
    assert.notEqual(denied21.status, 200, `21st derived call should be denied: ${denied21.raw}`);

    // Restart Rust daemon and confirm 21st derivation STILL denied (SQLite durable quota!)
    await rustDaemon.restart();
    const rustRun2 = rustDaemon.runInfo;

    const denied21AfterRestart = await sendSignedMemberRpc(
      rustRun2,
      'session/steer',
      'j2-derive-21-after-restart',
      makeSteerParams(sharedRootTurn, 22)
    );
    assert.notEqual(
      denied21AfterRestart.status,
      200,
      `21st derived call after restart must still be denied: ${denied21AfterRestart.raw}`
    );

    // Revoke member sharing policy (sharedWithTeam = false) -> fresh root request denied once TTL/sync updates!
    await commitSharing(false, 2, sharingDigest1);
    rig.cloud.setClockOffsetMs(16 * 60_000);
    let revAttempt = 0;
    const revokedCall = await waitFor(
      async () => {
        const idx = ++revAttempt;
        const r = await sendSignedMemberRpc(
          rustRun2,
          'session/steer',
          `j2-after-revoke-${idx}`,
          makeSteerParams('fresh-root-after-revoke', 100 + idx)
        );
        return r.status !== 200 ? r : null;
      },
      15_000,
      150,
      'Member request denied after sharing revocation'
    );
    assert.notEqual(revokedCall.status, 200);

    await assertZeroLeaks(
      rig,
      [join(rig.sandbox.root, 'riverrun'), join(rig.sandbox.root, 'fake-cloud')],
      'J2'
    );
    await Promise.all([rustDaemon.stop(), tsDaemon.stop()]);
    rig.artifacts.record('j2-passed', { rustMachine: rig.ownerMachineId, tsMachine: tsMachineId });
    rig.artifacts.write();
    console.log('[J2] PASSED');
  } finally {
    await rig.sandbox.close();
  }
}

// ===========================================================================
// J3: Epoch N->N+1 + 15m virtual clock write grace + Streams 503 + WS drop
//     + cold Rust daemon restart recovery + backlog catch-up
// ===========================================================================
async function runJ3(seed: string) {
  const rig = await createRig('J3', seed);
  try {
    const dataDir = join(rig.sandbox.dataDir, 'rust-j3');
    mkdirSync(dataDir, { recursive: true });
    const daemon = await spawnRustDaemon({
      sandbox: rig.sandbox,
      cloudUrl: rig.cloud.baseUrl,
      dataDir,
      binaryPath: rig.rustBin,
      devCustody: true,
      credentials: {
        userId: rig.accountId,
        cliToken: rig.cliToken,
        email: 'j3@lody.local',
        machineId: rig.ownerMachineId,
      },
    });

    const run = daemon.runInfo;
    const { machineDeviceId } = await pairDaemonWithElectronMain({
      rig,
      run,
      machineId: rig.ownerMachineId,
    });

    await waitFor(
      async () => {
        const doc: any = await daemon.doctorSnapshot();
        const ws = doc?.e2ee?.workspaces?.find((w: any) => w.workspaceId === rig.workspaceId);
        return ws?.state === 'unlocked' && !ws.sealingHeld ? doc : null;
      },
      20_000,
      150,
      'J3 initial unlock'
    );

    // Rotate Epoch 0 -> 1 WITHOUT delivering Epoch 1 key yet -> enters 15m grace on fallback Epoch 0
    const ep1Bytes = randomBytes(32);
    const ep1Key = ok(Bytes.epochKey(ep1Bytes));
    const ep0Key = ok(Bytes.epochKey(rig.epochs.get(0)!));
    rig.epochs.set(1, ep1Bytes);
    const ep1Commitment = ok(commitEpochKey(rig.genesis, 1, ep1Key));
    const ep1Packet = ok(
      sealHistoryPacket({
        genesis: rig.genesis,
        epoch: 1,
        currentKey: ep1Key,
        previousKey: ep0Key,
      })
    );
    const viewBeforeRot = rig.currentView();
    const rotBody = ok(
      encodeCbor([
        viewBeforeRot.head.toBytes(),
        rig.owner.deviceId,
        [7, 1, ep1Commitment.toBytes(), ep1Packet],
      ])
    );
    const rotRec = await Effect.runPromise(
      signLedgerRecord(ok(prepareLedgerRecord(viewBeforeRot, rotBody)), rig.owner.ledgerSigner)
    );
    await rig.appendLedger({ requestId: `rot-1-${rig.rng.hex(4)}`, recordHex: hex(rotRec) });

    // t0: grace starts (writeGraceDeadlineMs != null, sealingHeld == false)
    const graceActiveDoc = await waitFor(
      async () => {
        const doc: any = await daemon.doctorSnapshot();
        const ws = doc?.e2ee?.workspaces?.find((w: any) => w.workspaceId === rig.workspaceId);
        return ws?.writeGraceDeadlineMs != null && ws.sealingHeld === false ? doc : null;
      },
      20_000,
      200,
      'J3 grace started'
    );
    rig.artifacts.doctorSnapshot('j3-grace-t0', graceActiveDoc);

    // +10m virtual clock: still inside 15m grace, old epoch writes still allowed!
    rig.cloud.advanceClockMs(10 * 60_000);
    await new Promise((r) => setTimeout(r, 1800));
    const grace10Doc: any = await daemon.doctorSnapshot();
    const ws10 = grace10Doc?.e2ee?.workspaces?.find((w: any) => w.workspaceId === rig.workspaceId);
    assert.equal(
      ws10?.sealingHeld,
      false,
      `At +10m grace must still allow writes: ${JSON.stringify(ws10)}`
    );

    // +6m (+16m total): past 15m grace -> sealingHeld == true, reads remain open!
    rig.cloud.advanceClockMs(6 * 60_000);
    const grace16Doc = await waitFor(
      async () => {
        const doc: any = await daemon.doctorSnapshot();
        const ws = doc?.e2ee?.workspaces?.find((w: any) => w.workspaceId === rig.workspaceId);
        return ws?.sealingHeld === true && ws?.allowsReads === true ? doc : null;
      },
      20_000,
      200,
      'J3 sealingHeld after +16m'
    );
    rig.artifacts.doctorSnapshot('j3-sealing-held-16m', grace16Doc);

    // Deliver Epoch 1 key and push offline backlog update encrypted with Epoch 1
    await deliverEpochKeyToDevice(rig, 1, machineDeviceId);
    const backlogDocId = `session-j3-backlog-${rig.rng.hex(4)}`;
    await appendEncryptedDocUpdate(
      rig,
      backlogDocId,
      (backlogDoc) => {
        appendSessionUserTurn(
          backlogDoc,
          backlogDocId.replace('session-', ''),
          'turn-j3-backlog',
          String(rig.canaries.promptText),
          { userId: rig.accountId }
        );
      },
      1
    );

    // Inject Streams 503 + WS drop before cold restart, then verify daemon recovers cleanly
    rig.cloud.injectNextStreamsFault({ status: 503, count: 2 });
    rig.cloud.injectNextStreamsFault({ status: 'drop_ws', count: 1 });

    // Cold restart Rust daemon
    await daemon.restart();
    const run2 = daemon.runInfo;

    const recoveredDoc = await waitFor(
      async () => {
        const doc: any = await daemon.doctorSnapshot();
        const ws = doc?.e2ee?.workspaces?.find((w: any) => w.workspaceId === rig.workspaceId);
        return ws?.state === 'unlocked' &&
          ws.activeEpoch === 1 &&
          !ws.sealingHeld &&
          !ws.receivingHeld
          ? doc
          : null;
      },
      20_000,
      200,
      'J3 cold restart Epoch 1 unlocked'
    ).catch(async (err) => {
      const doc = await daemon.doctorSnapshot().catch((e) => ({ err: String(e) }));
      const fs = await readdir(join(dataDir, 'logs')).catch(() => []);
      const logs = (
        await Promise.all(
          fs.map(
            async (f) => `${f}:\n` + (await readFile(join(dataDir, 'logs', f), 'utf8')).slice(-2500)
          )
        )
      ).join('\n');
      throw new Error(`${err}\ndoc=${JSON.stringify(doc)}\n${logs}`);
    });
    rig.artifacts.doctorSnapshot('j3-recovered-epoch1', recoveredDoc);

    // Confirm Rust daemon catches up the offline encrypted backlog room from lody-ec
    const dp = new DataPlaneTestClient(run2.dataPlaneSocketPath, run2.token);
    await dp.connect();
    try {
      await dp.join(rig.workspaceId, 'j3-check', { scope: 'doc', docId: backlogDocId });
      await waitFor(
        async () => {
          const snap = await dp.join(rig.workspaceId, `j3-check-${rig.rng.hex(3)}`, {
            scope: 'doc',
            docId: backlogDocId,
          });
          const merged = new LoroDoc();
          if (snap?.payload?.kind === 'doc-update') {
            merged.import(Buffer.from(snap.payload.dataBase64, 'base64'));
          }
          for (const m of dp.messages) {
            if (
              (m.type === 'update' || m.type === 'joined') &&
              m.room?.docId === backlogDocId &&
              m.payload?.kind === 'doc-update'
            ) {
              merged.import(Buffer.from(m.payload.dataBase64, 'base64'));
            }
          }
          return JSON.stringify(merged.toJSON()).includes(String(rig.canaries.promptText))
            ? true
            : null;
        },
        15_000,
        150,
        'J3 offline backlog catch-up'
      ).catch(async (err) => {
        const { token: chkTok, gatewayBaseUrl: chkGw } = await fetchOwnerContentStreamsToken(rig);
        const chkUrl = createLoroStreamUrl({
          baseUrl: chkGw,
          bucketId: 'lody-ec',
          streamId: getLoroStreamIdForDocId(rig.workspaceId, backlogDocId),
        });
        const bootResp = await fetch(`${chkUrl}/bootstrap`, {
          headers: { authorization: `Bearer ${chkTok}` },
        });
        const bootBuf = Buffer.from(await bootResp.arrayBuffer());
        const fs = await readdir(join(dataDir, 'logs')).catch(() => []);
        const logs = (
          await Promise.all(
            fs.map(
              async (f) =>
                `${f}:\n` + (await readFile(join(dataDir, 'logs', f), 'utf8')).slice(-2500)
            )
          )
        ).join('\n');
        throw new Error(
          `${err}\nchkUrl=${chkUrl} boot=${bootResp.status} len=${bootBuf.length}\nmsgs=${dp.messages.length}\n${logs}`
        );
      });
    } finally {
      await dp.close();
    }

    await assertZeroLeaks(
      rig,
      [join(rig.sandbox.root, 'riverrun'), join(rig.sandbox.root, 'fake-cloud')],
      'J3'
    );
    await daemon.stop();
    rig.artifacts.record('j3-passed', {});
    rig.artifacts.write();
    console.log('[J3] PASSED');
  } finally {
    await rig.sandbox.close();
  }
}

async function sealTestRpcRequest(
  rig: Rig,
  machineId: string,
  bodyBytes: Uint8Array,
  epoch = 0
): Promise<Uint8Array> {
  return Effect.runPromise(
    sealRpcRequestContent({
      scope: {
        genesis: rig.genesisHash,
        resource: e2eeRpcResource(machineId),
        epoch,
      },
      epochKey: ok(Bytes.epochKey(rig.epochs.get(epoch)!)),
      signer: rig.owner.ledgerSigner,
      registeredSigningKey: new Uint8Array(rig.owner.ledgerSigner.keyBundle.signingPublicKey),
      plaintext: bodyBytes,
    })
  );
}

// ===========================================================================
// J4: 4 real SIGKILL (kill -9) crash-recovery windows
// ===========================================================================
async function runJ4(seed: string) {
  const rig = await createRig('J4', seed);
  try {
    const dataDir = join(rig.sandbox.dataDir, 'rust-j4');
    mkdirSync(dataDir, { recursive: true });
    const wipingBarrier = join(rig.sandbox.root, 'j4-wiping-barrier');

    // Window 1: SIGKILL after prepare / before activate
    const d = await spawnRustDaemon({
      sandbox: rig.sandbox,
      cloudUrl: rig.cloud.baseUrl,
      dataDir,
      binaryPath: rig.rustBin,
      devCustody: true,
      credentials: {
        userId: rig.accountId,
        cliToken: rig.cliToken,
        email: 'j4@lody.local',
        machineId: rig.ownerMachineId,
      },
      extraEnv: { LODY_E2EE_WIPING_BARRIER_FILE: wipingBarrier },
    });
    const run1 = d.runInfo;

    const desktop = makeDesktopLocalPairing({
      db: rig.db,
      workspaceId: rig.workspaceId,
      genesis: rig.genesis,
      signer: rig.owner,
      ledgerSigner: rig.owner.ledgerSigner,
      current: () => Effect.succeed(rig.currentView()),
    });
    const ctx1 = await Effect.runPromise(desktop.context());
    const prep1 = await udsRequest(run1, '/e2ee/pairing', {
      method: 'POST',
      body: {
        version: 2,
        type: 'prepare',
        accountId: rig.accountId,
        workspaceId: rig.workspaceId,
        machineId: rig.ownerMachineId,
        ...ctx1,
      },
    });
    assert.equal(prep1.data?.ok, true);
    await d.sigkill();

    // Restart after Window 1 crash -> clean state -> complete full pairing!
    await d.restart();
    const run2 = d.runInfo;
    const { machineDeviceId } = await pairDaemonWithElectronMain({
      rig,
      run: run2,
      machineId: rig.ownerMachineId,
    });
    await waitFor(
      async () => {
        const doc: any = await d.doctorSnapshot();
        const ws = doc?.e2ee?.workspaces?.find((w: any) => w.workspaceId === rig.workspaceId);
        return ws?.state === 'unlocked' ? doc : null;
      },
      20_000,
      150
    );

    // Window 2: SIGKILL after encrypted RPC / RealtimeJournal write -> retry returns saved response without re-running!
    const { token: rpcTok, gatewayBaseUrl: rpcGatewayUrl } =
      await fetchOwnerContentStreamsToken(rig);
    const reqStream = e2eeRpcRequestStream(rig.workspaceId, rig.ownerMachineId);
    const reqStreamUrl = createLoroStreamUrl({
      baseUrl: rpcGatewayUrl,
      bucketId: 'lody-ec',
      streamId: reqStream,
    });
    const resStream = e2eeRpcResponseStream(rig.workspaceId, hex(rig.owner.deviceId));
    await fetch(reqStreamUrl, {
      method: 'PUT',
      headers: { authorization: `Bearer ${rpcTok}`, 'content-type': 'application/json' },
    });

    const reqIdBytes = randomBytes(16);
    const reqIdHex = reqIdBytes.toString('hex');
    const bodyBytes = encodeE2eeRpcRequestBody({
      requestId: reqIdBytes,
      expiresAt: Date.now() + 120_000,
      method: 'machine/ping',
      params: new TextEncoder().encode(JSON.stringify({ probe: 'j4-window2' })),
    });
    const sealedReqFrame = await sealTestRpcRequest(rig, rig.ownerMachineId, bodyBytes, 0);

    const holdRpcRes = rig.cloud.holdNextRequest(new RegExp(resStream.replace(/:/g, '(?:%3A|:)')));
    const postRes1 = await fetch(reqStreamUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${rpcTok}`, 'content-type': 'application/json' },
      body: JSON.stringify({ id: reqIdHex, frame: hex(sealedReqFrame) }),
    });
    assert.ok(postRes1.ok, `POST reqStream failed: ${postRes1.status} ${await postRes1.text()}`);
    await Promise.race([
      holdRpcRes.hit,
      new Promise((_, rej) =>
        setTimeout(async () => {
          const fs = await readdir(join(dataDir, 'logs')).catch(() => []);
          const logs = (
            await Promise.all(
              fs.map(
                async (f) =>
                  `${f}:\n` + (await readFile(join(dataDir, 'logs', f), 'utf8')).slice(-2500)
              )
            )
          ).join('\n');
          rej(new Error(`Timed out waiting for holdRpcRes.hit (resStream=${resStream})\n${logs}`));
        }, 15_000)
      ),
    ]); // RealtimeJournal is now durably written before response hits cloud!
    await d.sigkill();
    holdRpcRes.release();

    await d.restart();
    const run3 = d.runInfo;

    // Retry exact same RPC request -> hits saved ciphertext in RealtimeJournal without re-executing!
    const resStreamUrl = createLoroStreamUrl({
      baseUrl: rpcGatewayUrl,
      bucketId: 'lody-ec',
      streamId: resStream,
    });
    await fetch(reqStreamUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${rpcTok}`, 'content-type': 'application/json' },
      body: JSON.stringify({ id: reqIdHex, frame: hex(sealedReqFrame) }),
    });
    await waitFor(
      async () => {
        const r = await fetch(`${resStreamUrl}?offset=-1`, {
          headers: { authorization: `Bearer ${rpcTok}` },
        });
        if (!r.ok) return null;
        const text = await r.text();
        return text.includes(reqIdHex) ? text : null;
      },
      20_000,
      150,
      'J4 window2 cached RPC response on retry'
    );

    // Window 3: SIGKILL mid-4 MiB upload -> restart -> re-upload succeeds with SHA-256 match!
    const sid = `sess_j4_${rig.rng.hex(4)}`;
    const attachPath = join(rig.sandbox.root, 'j4-4mib.bin');
    const attachBytes = Buffer.alloc(ENCRYPTED_ATTACHMENT_CHUNK_BYTES + 4096, 0x3c);
    Buffer.from(String(rig.canaries.attachmentText), 'utf8').copy(attachBytes, 0);
    await writeFile(attachPath, attachBytes);
    const expectedSha = sha256Hex(attachBytes);

    const holdUploadChunk2 = rig.cloud.holdNextRequest(/\/session-encrypted-files\/upload$/, 2);
    const uploadPromise = udsRequest(run3, '/session-control', {
      method: 'POST',
      body: {
        type: 'session/file-upload',
        workspaceId: rig.workspaceId,
        sessionId: sid,
        paths: [attachPath],
      },
    }).catch(() => null);
    await Promise.race([
      holdUploadChunk2.hit,
      new Promise((_, rej) =>
        setTimeout(() => rej(new Error('Timed out waiting for holdUploadChunk2.hit')), 15_000)
      ),
    ]); // Chunk 0 already uploaded; Chunk 1 paused in flight!
    await d.sigkill();
    holdUploadChunk2.release();
    await uploadPromise;

    await d.restart();
    const run4 = d.runInfo;

    // Retry upload cleanly after crash -> download -> exact SHA-256!
    const retryUp = await udsRequest(run4, '/session-control', {
      method: 'POST',
      body: {
        type: 'session/file-upload',
        workspaceId: rig.workspaceId,
        sessionId: sid,
        paths: [attachPath],
      },
    });
    assert.equal(retryUp.data?.success, true, `J4 retry upload failed: ${retryUp.raw}`);
    const out4 = join(rig.sandbox.root, 'j4-restored.bin');
    const dl4 = await udsRequest(run4, '/session-control', {
      method: 'POST',
      body: {
        type: 'session/file-download',
        workspaceId: rig.workspaceId,
        sessionId: sid,
        encryption: retryUp.data.files[0].encryption,
        destPath: out4,
      },
    });
    assert.equal(dl4.data?.sha256, expectedSha);
    assert.deepEqual(await readFile(out4), attachBytes);

    // Window 4: SIGKILL mid-revocation wipe after pending_wipe.json -> restart auto-resumes to removed.json!
    await writeFile(wipingBarrier, 'hold-wipe\n');
    await rig.cloud.revokeMachine(rig.workspaceId, rig.ownerMachineId);

    const pendingWipeFile = await waitFor(
      async () => {
        const findFile = async (dir: string, target: string): Promise<string | null> => {
          for (const ent of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
            const p = join(dir, ent.name);
            if (ent.isDirectory()) {
              const found = await findFile(p, target);
              if (found) return found;
            } else if (ent.name === target) return p;
          }
          return null;
        };
        return await findFile(dataDir, 'pending_wipe.json');
      },
      15_000,
      100,
      'J4 pending_wipe.json written'
    );
    assert.ok(pendingWipeFile);

    await d.sigkill();
    await rm(wipingBarrier, { force: true });

    await d.restart();

    await waitFor(
      async () => {
        const findRemoved = async (dir: string): Promise<boolean> => {
          for (const ent of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
            const p = join(dir, ent.name);
            if (ent.isDirectory()) {
              if (await findRemoved(p)) return true;
            } else if (ent.name === 'removed.json') return true;
          }
          return false;
        };
        return (await findRemoved(dataDir)) ? true : null;
      },
      15_000,
      100,
      'J4 removed.json completed after crash resume'
    );

    await assertZeroLeaks(
      rig,
      [join(rig.sandbox.root, 'riverrun'), join(rig.sandbox.root, 'fake-cloud')],
      'J4'
    );
    await d.stop();
    rig.artifacts.record('j4-passed', { machineDeviceId });
    rig.artifacts.write();
    console.log('[J4] PASSED');
  } finally {
    await rig.sandbox.close();
  }
}

// ===========================================================================
// J5: Adversarial blind server: 1B tamper, plaintext downgrade, local-only
//     methods, upgrade_required, revocation zero-residue + intact siblings
// ===========================================================================
async function runJ5(seed: string) {
  const rig = await createRig('J5', seed);
  try {
    const dataDir = join(rig.sandbox.dataDir, 'rust-j5');
    mkdirSync(dataDir, { recursive: true });

    // Plaintext ordinary local project on the SAME machine that MUST survive revocation wipe 100% intact!
    const ordinaryProject = join(rig.sandbox.root, 'ordinary-local-project');
    mkdirSync(ordinaryProject, { recursive: true });
    const ordinaryContent = 'ordinary unencrypted user project must remain 100% intact\n';
    await writeFile(join(ordinaryProject, 'NOTES.md'), ordinaryContent);

    const d1 = await spawnRustDaemon({
      sandbox: rig.sandbox,
      cloudUrl: rig.cloud.baseUrl,
      dataDir,
      binaryPath: rig.rustBin,
      devCustody: true,
      credentials: {
        userId: rig.accountId,
        cliToken: rig.cliToken,
        email: 'j5@lody.local',
        machineId: rig.ownerMachineId,
      },
    });
    const run = d1.runInfo;
    await pairDaemonWithElectronMain({ rig, run, machineId: rig.ownerMachineId });
    await waitFor(
      async () => {
        const doc: any = await d1.doctorSnapshot();
        const ws = doc?.e2ee?.workspaces?.find((w: any) => w.workspaceId === rig.workspaceId);
        return ws?.state === 'unlocked' ? doc : null;
      },
      20_000,
      150
    );

    // 1. E2EE_LOCAL_ONLY_METHODS ('machine/agent-config-set') rejected fail-closed over remote E2EE RPC
    const localOnlyRes = await udsRequest(run, '/e2ee-remote-rpc', {
      method: 'POST',
      body: {
        workspaceId: rig.workspaceId,
        machineId: rig.ownerMachineId,
        requestId: 'j5-local-only-1',
        method: 'machine/agent-config-set',
        params: { id: 'evil-cfg' },
        requesterDeviceIdHex: hex(rig.owner.deviceId),
      },
    });
    assert.notEqual(
      localOnlyRes.status,
      200,
      `local-only RPC must be refused: ${localOnlyRes.raw}`
    );

    // 2. 1-byte ciphertext tamper -> AEAD rejects & daemon stays alive
    const { token: rpcTok, gatewayBaseUrl: rpcGatewayUrl } =
      await fetchOwnerContentStreamsToken(rig);
    const reqStreamUrl = createLoroStreamUrl({
      baseUrl: rpcGatewayUrl,
      bucketId: 'lody-ec',
      streamId: e2eeRpcRequestStream(rig.workspaceId, rig.ownerMachineId),
    });
    await fetch(reqStreamUrl, {
      method: 'PUT',
      headers: { authorization: `Bearer ${rpcTok}`, 'content-type': 'application/json' },
    });
    rig.cloud.tamperNextCiphertext(/e2ee-rpc(?:%3A|:)req/);
    const tamperFrame = await sealTestRpcRequest(
      rig,
      rig.ownerMachineId,
      encodeE2eeRpcRequestBody({
        requestId: randomBytes(16),
        expiresAt: Date.now() + 60_000,
        method: 'machine/ping',
        params: new Uint8Array([0x7b, 0x7d]),
      }),
      0
    );
    const postTamperRes = await fetch(reqStreamUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${rpcTok}`, 'content-type': 'application/json' },
      body: JSON.stringify({ id: randomBytes(16).toString('hex'), frame: hex(tamperFrame) }),
    });
    assert.ok(postTamperRes.ok, `POST tampered RPC failed: ${postTamperRes.status}`);
    await waitFor(
      async () => {
        const files = await readdir(join(dataDir, 'logs')).catch(() => []);
        for (const f of files) {
          const content = await readFile(join(dataDir, 'logs', f), 'utf8').catch(() => '');
          if (content.includes('discarding malformed or tampered e2ee rpc request frame')) {
            return true;
          }
        }
        return null;
      },
      10_000,
      100,
      'J5 AEAD tamper rejection logged'
    );
    const hAfterTamper = await d1.getHealthz();
    assert.equal(hAfterTamper, 200, 'Daemon must survive 1-byte AEAD tamper');

    // 3. Adversarial blind server lies contentMode: "plaintext" -> binding.json blocks downgrade!
    rig.cloud.setWorkspaceListingOverride(rig.workspaceId, { contentMode: 'plaintext' });
    await d1.restart();
    const downgradeDoc = await waitFor(
      async () => {
        const doc: any = await d1.doctorSnapshot();
        const conflicts: string[] = doc?.e2ee?.downgradeConflicts ?? [];
        return conflicts.includes(rig.workspaceId) ? doc : null;
      },
      15_000,
      150,
      'J5 downgrade conflict detected'
    );
    rig.artifacts.doctorSnapshot('j5-downgrade-blocked', downgradeDoc);
    rig.cloud.setWorkspaceListingOverride(rig.workspaceId, undefined);

    // 4. Revocation wipe -> full-disk zero canary/ciphertext leaks while ordinary local project intact!
    await rig.cloud.revokeMachine(rig.workspaceId, rig.ownerMachineId);
    await waitFor(
      async () => {
        const doc: any = await d1.doctorSnapshot();
        const ws = doc?.e2ee?.workspaces?.find((w: any) => w.workspaceId === rig.workspaceId);
        return !ws || ws.state === 'removed' ? doc : null;
      },
      20_000,
      150,
      'J5 revocation wipe completed'
    );

    await d1.stop();
    await assertZeroLeaks(rig, [dataDir, join(rig.sandbox.root, 'riverrun')], 'J5');
    assert.equal(await readFile(join(ordinaryProject, 'NOTES.md'), 'utf8'), ordinaryContent);

    // 5. Higher major version capability -> upgrade_required halts pulls & seals
    const upgRig = await createRig('J5-upgrade', `${seed}-upg`);
    try {
      const upgDir = join(upgRig.sandbox.dataDir, 'rust-j5-upg');
      mkdirSync(upgDir, { recursive: true });
      const dUpg = await spawnRustDaemon({
        sandbox: upgRig.sandbox,
        cloudUrl: upgRig.cloud.baseUrl,
        dataDir: upgDir,
        binaryPath: upgRig.rustBin,
        devCustody: true,
        credentials: {
          userId: upgRig.accountId,
          cliToken: upgRig.cliToken,
          email: 'j5-upg@lody.local',
          machineId: upgRig.ownerMachineId,
        },
      });
      await pairDaemonWithElectronMain({
        rig: upgRig,
        run: dUpg.runInfo,
        machineId: upgRig.ownerMachineId,
      });
      await waitFor(
        async () => {
          const doc: any = await dUpg.doctorSnapshot();
          const ws = doc?.e2ee?.workspaces?.find((w: any) => w.workspaceId === upgRig.workspaceId);
          return ws?.state === 'unlocked' ? doc : null;
        },
        20_000,
        150
      );

      await upgRig.cloud.pushUpgradeRequired(upgRig.workspaceId, 99);
      await dUpg.restart();
      const upgradeDoc = await waitFor(
        async () => {
          const doc: any = await dUpg.doctorSnapshot();
          const ws = doc?.e2ee?.workspaces?.find((w: any) => w.workspaceId === upgRig.workspaceId);
          return ws?.state === 'upgrade_required' && !ws.allowsSyncPulls && !ws.allowsWrites
            ? doc
            : null;
        },
        15_000,
        150,
        'J5 upgrade_required halt'
      );
      rig.artifacts.doctorSnapshot('j5-upgrade-required', upgradeDoc);
      await dUpg.stop();
    } finally {
      await upgRig.sandbox.close();
    }

    rig.artifacts.record('j5-passed', {});
    rig.artifacts.write();
    console.log('[J5] PASSED');
  } finally {
    await rig.sandbox.close();
  }
}

// ===========================================================================
// J6: Pre-seed legacy TS layout -> local_data_incompatible -> /e2ee/reset-identity
//     -> re-pair Unlocked + headless `lody pair --offer` & `LODY_E2EE_OFFER`
// ===========================================================================
async function runJ6(seed: string) {
  const rig = await createRig('J6', seed);
  try {
    const dataDir = join(rig.sandbox.dataDir, 'rust-j6');
    mkdirSync(dataDir, { recursive: true });

    // Seed legacy TS E2EE custody directory layout on disk before booting Rust daemon
    const accountHashPrefix = createHash('sha256').update(rig.accountId).digest('hex').slice(0, 16);
    const legacyWsDir = join(dataDir, 'e2ee', accountHashPrefix, rig.workspaceId);
    const legacyCustodyDir = join(legacyWsDir, 'custody');
    mkdirSync(legacyCustodyDir, { recursive: true });
    await writeFile(join(legacyCustodyDir, 'legacy.machine.device'), 'ts-legacy-v1-blob');

    const d1 = await spawnRustDaemon({
      sandbox: rig.sandbox,
      cloudUrl: rig.cloud.baseUrl,
      dataDir,
      binaryPath: rig.rustBin,
      devCustody: true,
      credentials: {
        userId: rig.accountId,
        cliToken: rig.cliToken,
        email: 'j6@lody.local',
        machineId: rig.ownerMachineId,
      },
    });
    const run1 = d1.runInfo;

    const incompatDoc = await waitFor(
      async () => {
        const doc: any = await d1.doctorSnapshot();
        const ws = doc?.e2ee?.workspaces?.find((w: any) => w.workspaceId === rig.workspaceId);
        return ws?.state === 'local_data_incompatible' && ws.isFailClosed === true ? doc : null;
      },
      15_000,
      150,
      'J6 local_data_incompatible detected'
    );
    rig.artifacts.doctorSnapshot('j6-incompatible', incompatDoc);

    // Call real UDS POST /e2ee/reset-identity -> clears legacy state -> re-pair via Electron Main -> Unlocked
    const resetRes = await udsRequest(run1, '/e2ee/reset-identity', {
      method: 'POST',
      body: {
        accountId: rig.accountId,
        workspaceId: rig.workspaceId,
        machineId: rig.ownerMachineId,
        resetId: randomUUID(),
      },
    });
    assert.equal(
      resetRes.status,
      200,
      `/e2ee/reset-identity HTTP ${resetRes.status}: ${resetRes.raw}`
    );
    assert.equal(resetRes.data?.ok, true, `/e2ee/reset-identity !ok: ${resetRes.raw}`);

    await pairDaemonWithElectronMain({ rig, run: run1, machineId: rig.ownerMachineId });
    await waitFor(
      async () => {
        const doc: any = await d1.doctorSnapshot();
        const ws = doc?.e2ee?.workspaces?.find((w: any) => w.workspaceId === rig.workspaceId);
        return ws?.state === 'unlocked' ? doc : null;
      },
      20_000,
      150,
      'J6 re-paired after reset-identity'
    );
    await d1.stop();

    // Pure headless `lody pair --offer <TOKEN>` & `LODY_E2EE_OFFER` env var on isolated sandboxes
    for (const mode of ['flag', 'env'] as const) {
      const headlessDir = join(rig.sandbox.dataDir, `rust-j6-offer-${mode}`);
      const headlessHome = join(rig.sandbox.homeDir, `home-j6-offer-${mode}`);
      const headlessMid = `m-headless-${mode}-${rig.rng.hex(4)}`;
      mkdirSync(headlessDir, { recursive: true });
      mkdirSync(headlessHome, { recursive: true });
      seedCliAccount(headlessDir, {
        userId: rig.accountId,
        cliToken: rig.cliToken,
        email: `j6-${mode}@lody.local`,
        machineId: headlessMid,
      });

      const desktop = makeDesktopLocalPairing({
        db: rig.db,
        workspaceId: rig.workspaceId,
        genesis: rig.genesis,
        signer: rig.owner,
        ledgerSigner: rig.owner.ledgerSigner,
        current: () => Effect.succeed(rig.currentView()),
      });
      const offerCtx = await Effect.runPromise(desktop.context());

      const offerTokenHex = randomBytes(32).toString('hex');
      const offer = await Effect.runPromise(
        signRemoteMachineOfferV2(
          {
            version: 2,
            accountId: rig.accountId,
            workspaceId: rig.workspaceId,
            genesisHash: rig.genesisHash,
            membershipId: offerCtx.membershipId,
            checkpointPosition: offerCtx.checkpointPosition,
            checkpointHash: offerCtx.checkpointHash,
            pairingSessionId: offerCtx.pairingSessionId,
            deploymentUrl: 'https://lody.invalid',
            ingressUrl: 'https://lody.invalid',
            expiresAt: Date.now() + 120_000,
            token: offerTokenHex,
          },
          rig.owner.ledgerSigner
        )
      );
      await rig.convex('mutation', 'e2eeMachinePairing:begin', {
        workspaceId: rig.workspaceId,
        credential: rig.ownerCredential,
        offer,
      });
      const encodedOffer = encodeRemoteMachineCommandPayload(offer);
      const hEnv = makeDaemonEnv(
        headlessDir,
        rig.cloud.baseUrl,
        headlessHome,
        mode === 'env' ? { LODY_E2EE_OFFER: encodedOffer } : {}
      );

      // Start CLI pair asynchronously in background while test approves the claimed device & delivers epoch 0 key!
      const pairPromise = runCommand(
        rig.rustBin,
        mode === 'flag'
          ? ['machine', 'pair', '--offer', encodedOffer, '--json']
          : ['machine', 'pair', '--json'],
        hEnv
      );

      const claimedMaterial = await waitFor(
        async () => {
          const inspect = await rig.convex('query', 'e2eeMachinePairing:inspect', {
            workspaceId: rig.workspaceId,
            credential: rig.ownerCredential,
            pairingSessionId: offer.pairingSessionId,
          });
          return inspect?.status === 'claimed' ? inspect.material : null;
        },
        15_000,
        100,
        `J6 offer (${mode}) claimed`
      );

      await Effect.runPromise(
        desktop.stage({
          ok: true,
          type: 'prepare',
          ...claimedMaterial,
          pairingSessionId: offer.pairingSessionId,
        })
      );
      const admission = await Effect.runPromise(desktop.approve(offer.pairingSessionId));
      assert.ok(admission, 'desktop.approve returned null for remote offer');
      await rig.appendLedger({
        ...admission,
        machinePairingSessionId: offer.pairingSessionId,
        credentialHash: claimedMaterial.credentialHash,
      });
      await deliverEpochKeyToDevice(rig, 0, claimedMaterial.deviceId);

      const pairOut = await pairPromise;
      assert.ok(pairOut.length > 0, `headless pair (${mode}) produced empty output`);

      // Boot daemon on that sandbox and verify restore_persisted_workspaces() auto-mounts Unlocked!
      const hd = await spawnRustDaemon({
        sandbox: rig.sandbox,
        cloudUrl: rig.cloud.baseUrl,
        dataDir: headlessDir,
        binaryPath: rig.rustBin,
        devCustody: true,
      });
      const hDoc = await waitFor(
        async () => {
          const doc: any = await hd.doctorSnapshot();
          const ws = doc?.e2ee?.workspaces?.find((w: any) => w.workspaceId === rig.workspaceId);
          return ws?.state === 'unlocked' ? doc : null;
        },
        20_000,
        150,
        `J6 headless (${mode}) daemon auto-restore`
      );
      rig.artifacts.doctorSnapshot(`j6-headless-${mode}`, hDoc);
      await hd.stop();
    }

    await assertZeroLeaks(
      rig,
      [join(rig.sandbox.root, 'riverrun'), join(rig.sandbox.root, 'fake-cloud')],
      'J6'
    );
    rig.artifacts.record('j6-passed', {});
    rig.artifacts.write();
    console.log('[J6] PASSED');
  } finally {
    await rig.sandbox.close();
  }
}

export const journeyDeps: JourneyDeps = {
  createRig,
  pairDaemonWithElectronMain,
  setupMachineProjectAndScriptedAcp,
  assertZeroLeaks,
  fetchOwnerContentStreamsToken,
  sealTestRpcRequest,
  udsRequest,
  runDoctorJson,
  waitFor,
};

export type E2eeRig = Rig;

const ALL_HANDLERS: Record<JourneyId, (seed: string) => Promise<void>> = {
  J1: runJ1,
  J2: runJ2,
  J3: runJ3,
  J4: runJ4,
  J5: runJ5,
  J6: runJ6,
  J7: (seed) => runJ7(seed, journeyDeps),
  J8: (seed) => runJ8(seed, journeyDeps),
};

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((a) => a !== '--'),
    options: {
      only: { type: 'string' },
      seed: { type: 'string', default: 'e0-2b-default' },
    },
    allowPositionals: true,
    strict: false,
  });

  const selected: JourneyId[] = values.only
    ? String(values.only)
        .split(',')
        .map((s) => s.trim().toUpperCase() as JourneyId)
        .filter((s): s is JourneyId => (ALL_JOURNEYS as readonly string[]).includes(s))
    : [...ALL_JOURNEYS];

  if (selected.length === 0) {
    throw new Error(`No valid journeys matched --only=${values.only}`);
  }

  const seed = String(values.seed ?? 'e0-2b-default');
  console.log(`=== Track A E2EE Near-Prod E2E (seed=${seed}, journeys=${selected.join(',')}) ===`);
  for (const j of selected) {
    await ALL_HANDLERS[j](seed);
  }
  console.log(`=== Track A ALL SELECTED PASSED (${selected.join(',')}) ===`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
