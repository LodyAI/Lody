import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { register } from '../../cli/node_modules/tsx/dist/esm/api/index.mjs';
register({ tsconfig: fileURLToPath(new URL('../../cli/tsconfig.json', import.meta.url)) });

const [{ createCloudE2eePort }, { getLogger }, { makeDesktopLocalPairing }] = await Promise.all([
  import('../../cli/src/lib/cloud-cli-port.ts'),
  import('../../cli/src/utils/logger.ts'),
  import('../../electron/src/main/services/e2ee-local-pairing.mts'),
]);

import { startDevServer } from '../../cli/node_modules/@loro-dev/sqlite-riverrun/dist/index.mjs';
import { Effect, Exit, Result, Scope } from '../../cli/node_modules/effect/dist/index.js';
import { makeNodeE2eeCustody } from '../../../packages/e2ee-core/src/adapters/node-custody/index.ts';
import {
  Bytes,
  accountUserId,
  commitEpochKey,
  hashRecordBytes,
  openRpcResponseContent,
  prepareEpochEnvelope,
  prepareLedgerCommand,
  prepareLedgerRecord,
  sealHistoryPacket,
  sealRpcRequestContent,
  signExecutionIntent,
  signGenesisRecord,
  signLedgerRecord,
  verifyLedger,
  type LedgerView,
} from '../../../packages/e2ee-core/src/protocol/index.ts';
import { encodeCbor } from '../../../packages/e2ee-core/src/internal/foundation/cbor.ts';
import {
  E2EE_INTENT_KIND,
  canonicalIntentJson,
  encodeE2eeIntentRecord,
  turnExecutionDigest,
} from '../../../packages/shared/src/e2ee-execution-intent.ts';
import {
  decodeE2eeRpcResponseBody,
  encodeE2eeRpcRequestBody,
} from '../../../packages/loro-streams-rpc/src/e2ee-wire.ts';
import {
  e2eeRpcRequestStream,
  e2eeRpcResource,
  e2eeRpcResponseStream,
} from '../../../packages/loro-streams-rpc/src/e2ee-resource.ts';
import { createLoroStreamUrl } from '../../../packages/shared/src/loro-streams-routing.ts';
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
  resolveRustDevBinary,
  runCommand,
  scanDirectoryForCanaries,
} from './e2ee-e2e-lib.mts';
import { startFakeE2eeCloud } from './fake-e2ee-cloud.mts';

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

async function createRig(journey: string, seed: string): Promise<Rig> {
  const rng = makeRng(`${seed}:${journey}`);
  const sandbox = createIsolatedE2eeSandbox();
  const artifacts = new E2eeArtifactBundle(join(sandbox.artifactDir, journey), journey, seed, [
    'exec',
    'node',
    'apps/cli-rs/parity-e2e/run.mts',
    '--target=rust',
    'e2ee-cross-machine',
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

  // The shared catalog is a projection. The daemon launches encrypted Agents
  // from its private machine store, which the save RPC updates alongside it.
  const saved = await udsRequest(run, '/machine-rpc', {
    body: {
      workspaceId: rig.workspaceId,
      machineId,
      method: 'machine/agent-config',
      params: {
        action: 'save',
        operationId: randomUUID(),
        expectedRevision: null,
        config: {
          id: cfgId,
          machineId,
          cliType: 'custom',
          agentType: 'scripted-acp',
          name: 'Scripted ACP E2EE',
          description: 'Real scripted ACP binary',
          env: {},
          customAcp: { command: rig.acpBin, args: [] },
        },
      },
    },
  });
  assert.equal(saved.status, 200, `machine/agent-config request failed: ${saved.raw}`);
  assert.ok(
    saved.data?.ok && saved.data.result?.outcome?.ok,
    `scripted Agent save failed: ${saved.raw}`
  );

  const reader = new DataPlaneTestClient(run.dataPlaneSocketPath, run.token);
  await reader.connect();
  try {
    const mfRoom = {
      scope: 'flock-doc' as const,
      flockDocId: `${rig.workspaceId}:mf:${machineId}`,
    };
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

export type JourneyDeps = {
  createRig: (journey: any, seed: string) => Promise<any>;
  pairDaemonWithElectronMain: (input: {
    rig: any;
    run: DaemonRunInfo;
    machineId: string;
    deliverEpoch?: number | false;
  }) => Promise<any>;
  setupMachineProjectAndScriptedAcp: (input: {
    rig: any;
    run: DaemonRunInfo;
    machineId: string;
    configId?: string;
    projectRootParent?: string;
  }) => Promise<{ repoDir: string; localProjectId: string; cfgId: string }>;
  assertZeroLeaks: (rig: any, dirs: string[], label: string) => Promise<void>;
  fetchOwnerContentStreamsToken: (
    rig: any
  ) => Promise<{ token: string; gatewayBaseUrl: string; expiresAt: number }>;
  sealTestRpcRequest: (
    rig: any,
    machineId: string,
    bodyBytes: Uint8Array,
    epoch?: number
  ) => Promise<Uint8Array>;
  udsRequest: <T = any>(
    run: DaemonRunInfo,
    path: string,
    options?: { method?: 'GET' | 'POST'; body?: unknown; control?: boolean }
  ) => Promise<{ status: number; data: T; raw: string }>;
  runDoctorJson: (binaryPath: string, env: Record<string, string>) => Promise<any>;
  waitFor: <T>(
    fn: () => Promise<T | null | undefined | false> | T | null | undefined | false,
    timeoutMs?: number,
    intervalMs?: number,
    label?: string
  ) => Promise<T>;
};

export function assistantText(entry: any): string {
  if (!entry) return '';
  if (typeof entry.text === 'string' && entry.text.length > 0) return entry.text;
  if (typeof entry.content === 'string' && entry.content.length > 0) return entry.content;
  if (Array.isArray(entry.items)) {
    return entry.items
      .filter((i: any) => i?.type === 'text' && typeof i?.text === 'string')
      .map((i: any) => i.text)
      .join('\n');
  }
  return '';
}

export function parseMcpCallRaw(
  replyText: string,
  expectedServer: string,
  expectedTool: string
): string {
  const prefix = `MCP_CALL_RESULT:${expectedServer}:${expectedTool}:`;
  const idx = replyText.indexOf(prefix);
  assert.ok(idx >= 0, `Expected '${prefix}' in reply: ${replyText}`);
  return replyText.slice(idx + prefix.length);
}

export async function waitForDaemonUnlocked(
  rig: any,
  deps: JourneyDeps,
  daemon: any,
  run: DaemonRunInfo
) {
  await deps.waitFor(
    async () => {
      const doc = await daemon.doctorSnapshot();
      const ws = doc?.e2ee?.workspaces?.find((w: any) => w.workspaceId === rig.workspaceId);
      return ws?.state === 'unlocked' ? doc : null;
    },
    20_000,
    100,
    `daemon unlocked for ${rig.workspaceId}`
  );
  const dp = new DataPlaneTestClient(run.dataPlaneSocketPath, run.token);
  await dp.connect();
  try {
    await dp.join(rig.workspaceId, `unlock-probe-${rig.rng.hex(3)}`, { scope: 'meta' });
  } finally {
    dp.close();
  }
}

/** Signs an execution intent as the owner's device. */
async function signMemberInput(
  rig: any,
  subject: { machineId: string; scope: string; messageId: string; contentDigest: Uint8Array }
): Promise<string> {
  const { machineId: targetMachineId, ...rest } = subject;
  const ledgerPosition = rig.records.length - 1;
  const ledgerHead = hashRecordBytes(rig.records.at(-1)!);
  const kind = E2EE_INTENT_KIND.memberInput;
  const signature = await Effect.runPromise(
    signExecutionIntent({
      ...rest,
      kind,
      genesis: rig.genesis,
      workspaceId: rig.workspaceId,
      targetMachineId,
      ledgerPosition,
      ledgerHead,
      signer: rig.owner.ledgerSigner,
    })
  );
  return encodeE2eeIntentRecord({
    kind,
    signerDeviceId: rig.owner.deviceId,
    ledgerPosition,
    ledgerHead: ledgerHead.toBytes(),
    signature,
  });
}

/** The `e2eeIntent` of a message the owner writes to a session. */
export async function signUserTurn(
  rig: any,
  turn: { machineId: string; sessionId: string; turnId: string; inputConfig: unknown }
): Promise<string> {
  const digest = turnExecutionDigest({ inputConfig: turn.inputConfig });
  assert.ok(digest, 'the message has no executable input');
  return signMemberInput(rig, {
    machineId: turn.machineId,
    scope: turn.sessionId,
    messageId: turn.turnId,
    contentDigest: unhex(digest),
  });
}

export async function sendEncryptedRpc(
  rig: any,
  deps: JourneyDeps,
  machineId: string,
  machineDeviceId: string,
  method: string,
  params: Record<string, unknown>,
  epoch = 0,
  options?: { signIntent?: boolean; scope?: string }
): Promise<{ status: string; payload: any }> {
  const { token, gatewayBaseUrl } = await deps.fetchOwnerContentStreamsToken(rig);
  const reqStream = e2eeRpcRequestStream(rig.workspaceId, machineId);
  const resStream = e2eeRpcResponseStream(rig.workspaceId, hex(rig.owner.deviceId));
  const reqStreamUrl = createLoroStreamUrl({
    baseUrl: gatewayBaseUrl,
    bucketId: 'lody-ec',
    streamId: reqStream,
  });
  const resStreamUrl = createLoroStreamUrl({
    baseUrl: gatewayBaseUrl,
    bucketId: 'lody-ec',
    streamId: resStream,
  });
  await fetch(reqStreamUrl, {
    method: 'PUT',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  });

  const reqIdBytes = randomBytes(16);
  const reqIdHex = reqIdBytes.toString('hex');
  let wireParams: Record<string, unknown> = params;
  if (options?.signIntent) {
    const scope =
      options.scope ??
      (typeof params.sessionId === 'string' && params.sessionId.length > 0
        ? params.sessionId
        : machineId);
    const contentDigest = createHash('sha256')
      .update(canonicalIntentJson({ v: 1, method, params }))
      .digest();
    const e2eeIntent = await signMemberInput(rig, {
      machineId,
      scope,
      messageId: reqIdHex,
      contentDigest,
    });
    wireParams = { ...params, e2eeIntent };
  }
  const bodyBytes = encodeE2eeRpcRequestBody({
    requestId: reqIdBytes,
    expiresAt: Date.now() + 120_000,
    method,
    params: new TextEncoder().encode(JSON.stringify(wireParams)),
  });
  const sealed = await deps.sealTestRpcRequest(rig, machineId, bodyBytes, epoch);

  const postRes = await fetch(reqStreamUrl, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ id: reqIdHex, frame: hex(sealed) }),
  });
  assert.ok(
    postRes.ok,
    `POST ${method} reqStream failed: ${postRes.status} ${await postRes.text()}`
  );

  const frameHex = await deps.waitFor(
    async () => {
      const r = await fetch(`${resStreamUrl}?offset=-1`, {
        headers: { authorization: `Bearer ${token}` },
      });
      if (!r.ok) return null;
      const raw = await r.text();
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          const entries = Array.isArray(parsed) ? parsed : [parsed];
          for (const entry of entries) {
            if (entry?.id === reqIdHex && typeof entry?.frame === 'string') {
              return entry.frame as string;
            }
          }
        } catch {}
      }
      const re = new RegExp(
        `\\{\\s*"id"\\s*:\\s*"${reqIdHex}"\\s*,\\s*"frame"\\s*:\\s*"([0-9a-fA-F]+)"|\\{\\s*"frame"\\s*:\\s*"([0-9a-fA-F]+)"\\s*,\\s*"id"\\s*:\\s*"${reqIdHex}"`
      );
      const m = re.exec(raw);
      return m ? (m[1] ?? m[2] ?? null) : null;
    },
    20_000,
    100,
    `encrypted RPC response for ${method}`
  );

  const machineDev = rig.currentView().inspectState().devices.get(machineDeviceId);
  assert.ok(machineDev, `Machine device ${machineDeviceId} missing from ledger`);

  const opened = await Effect.runPromise(
    openRpcResponseContent({
      scope: {
        genesis: rig.genesisHash,
        resource: e2eeRpcResource(machineId),
        epoch,
      },
      epochKey: ok(Bytes.epochKey(rig.epochs.get(epoch)!)),
      expectedSigner: {
        deviceId: machineDeviceId,
        signingPublicKey: new Uint8Array(machineDev.keyBundle.signingPublicKey),
      },
      frame: unhex(frameHex),
    })
  );
  const decoded = decodeE2eeRpcResponseBody(opened);
  const payload = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(decoded.payload));
  return { status: decoded.kind, payload };
}

export async function seedLoroSessionMetaAndOpen(input: {
  dp: DataPlaneTestClient;
  workspaceId: string;
  peerId: string;
  sessionId: string;
  machineId: string;
  userId: string;
  cfgId: string;
  localProjectId?: string;
  repoDir?: string;
}) {
  const roomId = `session-${input.sessionId}`;
  const sessionRoom = { scope: 'doc' as const, docId: roomId };
  await input.dp.join(input.workspaceId, input.peerId, { scope: 'meta' });
  await input.dp.join(input.workspaceId, input.peerId, sessionRoom);

  const meta = new Flock(input.peerId);
  meta.set(['e', roomId], true);
  meta.set(['m', roomId, 'id'], input.sessionId);
  meta.set(['m', roomId, 'machineId'], input.machineId);
  meta.set(['m', roomId, 'userId'], input.userId);
  meta.set(['m', roomId, 'cliType'], 'custom');
  meta.set(['m', roomId, 'agentType'], 'scripted-acp');
  meta.set(['m', roomId, 'agentConfigId'], input.cfgId);
  meta.set(['m', roomId, 'isArchived'], false);
  meta.set(['m', roomId, 'createdAt'], new Date().toISOString());
  meta.set(['m', roomId, 'status'], { type: 'initializing' });
  meta.set(['m', roomId, 'historyBackend'], 'loro');
  if (input.localProjectId && input.repoDir) {
    meta.set(['m', roomId, 'project'], {
      type: 'local',
      id: input.localProjectId,
      name: 'e2ee-proj',
      path: input.repoDir,
    });
  }
  input.dp.sendUpdate(
    input.workspaceId,
    input.peerId,
    { scope: 'meta' },
    { kind: 'flock-json', bundle: meta.exportJson() }
  );
  return { roomId, sessionRoom };
}

function collectSessionHistoryFromDp(dp: DataPlaneTestClient, roomId: string): any[] {
  const merged = new LoroDoc();
  for (const m of dp.messages) {
    if (
      (m.type === 'update' || m.type === 'joined') &&
      m.room?.scope === 'doc' &&
      m.room?.docId === roomId &&
      m.payload?.kind === 'doc-update' &&
      typeof m.payload?.dataBase64 === 'string'
    ) {
      merged.import(Buffer.from(m.payload.dataBase64, 'base64'));
    }
  }
  return ((merged.toJSON() as any)?.history ?? []) as any[];
}

export async function runLoroTurnAndWaitReply(input: {
  deps: JourneyDeps;
  dp: DataPlaneTestClient;
  workspaceId: string;
  peerId: string;
  sessionId: string;
  roomId: string;
  sessionRoom: { scope: 'doc'; docId: string };
  userId: string;
  prompt: string;
  turnId: string;
  inputBlocks?: Array<Record<string, unknown>>;
  timeoutMs?: number;
  e2eeIntent?: string;
  rig?: any;
  machineId?: string;
}): Promise<{ replyEntry: any; fullHistory: any[] }> {
  const inputConfig = {
    prompt: input.prompt,
    cliType: 'custom',
    agentType: 'scripted-acp',
    modelId: 'v2-pro',
    modeId: 'agent',
    ...(input.inputBlocks ? { inputBlocks: input.inputBlocks } : {}),
  };
  const e2eeIntent =
    input.e2eeIntent ??
    (input.rig && input.machineId
      ? await signUserTurn(input.rig, {
          machineId: input.machineId,
          sessionId: input.sessionId,
          turnId: input.turnId,
          inputConfig,
        })
      : undefined);
  assert.ok(
    e2eeIntent,
    `runLoroTurnAndWaitReply requires e2eeIntent or (rig + machineId) for encrypted turn ${input.turnId}`
  );
  const doc = new LoroDoc();
  appendSessionUserTurn(doc, input.sessionId, input.turnId, input.prompt, {
    userId: input.userId,
    agentType: 'scripted-acp',
    modelId: 'v2-pro',
    modeId: 'agent',
    e2eeIntent,
    ...(input.inputBlocks ? { inputBlocks: input.inputBlocks } : {}),
  });
  input.dp.sendUpdate(input.workspaceId, input.peerId, input.sessionRoom, {
    kind: 'doc-update',
    dataBase64: Buffer.from(doc.export({ mode: 'snapshot' })).toString('base64'),
  });

  const meta = new Flock(input.peerId);
  meta.set(['m', input.roomId, 'latestUserMsgId'], input.turnId);
  input.dp.sendUpdate(
    input.workspaceId,
    input.peerId,
    { scope: 'meta' },
    { kind: 'flock-json', bundle: meta.exportJson() }
  );

  const replyEntry = await input.deps.waitFor(
    async () => {
      const hist = collectSessionHistoryFromDp(input.dp, input.roomId);
      const found = hist.find(
        (h) => h.role === 'assistant' && h.userTurnId === input.turnId && h.finished
      );
      if (found) return { replyEntry: found, fullHistory: hist };
      const failed = hist.find(
        (h) => h.id === input.turnId && (h.status === 'failed' || h.status === 'error')
      );
      if (failed) {
        throw new Error(`Turn ${input.turnId} failed: ${JSON.stringify(failed)}`);
      }
      return null;
    },
    input.timeoutMs ?? 25_000,
    100,
    `assistant reply for turn ${input.turnId}`
  );
  return replyEntry;
}
