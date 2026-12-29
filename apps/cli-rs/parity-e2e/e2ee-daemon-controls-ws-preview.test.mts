import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { writeFile } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { register } from '../../cli/node_modules/tsx/dist/esm/api/index.mjs';
register({ tsconfig: fileURLToPath(new URL('../../cli/tsconfig.json', import.meta.url)) });

const [{ build: esbuild }] = await Promise.all([
  import('../../cli/node_modules/esbuild/lib/main.js'),
]);

import {
  StreamsCrdt,
  createLoroDocAdapter,
} from '../../cli/node_modules/@loro-dev/streams-crdt/dist/loro.js';
import { Effect, Exit, Result, Scope } from '../../cli/node_modules/effect/dist/index.js';
import { encodeStreamsRoomAdditionalData } from '../../cli/node_modules/loro-repo/dist/transport/streams.js';
import { makeStreamsUpdateBinding } from '../../../packages/e2ee-core/src/adapters/loro-streams/index.ts';
import { makeNodeE2eeCustody } from '../../../packages/e2ee-core/src/adapters/node-custody/index.ts';
import {
  Bytes,
  accountUserId,
  hashRecordBytes,
  openRpcResponseContent,
  prepareDeviceAdmission,
  prepareLedgerCommand,
  sealRpcRequestContent,
  signExecutionIntent,
  signGenesisRecord,
  signLedgerRecord,
} from '../../../packages/e2ee-core/src/protocol/index.ts';
import {
  E2EE_INTENT_KIND,
  canonicalIntentJson,
  encodeE2eeIntentRecord,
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
import {
  createLoroStreamUrl,
  getLoroStreamIdForDocId,
} from '../../../packages/shared/src/loro-streams-routing.ts';
import { streamsSnapshotCodec } from '../../../packages/shared/src/streams-snapshot-codec.ts';
import {
  assistantText,
  journeyDeps,
  parseMcpCallRaw,
  runLoroTurnAndWaitReply,
  seedLoroSessionMetaAndOpen,
  signUserTurn,
  waitForDaemonUnlocked,
} from './e2ee-rig.mts';
import { repoRoot, scanDirectoryForCanaries, spawnRustDaemon } from './e2ee-e2e-lib.mts';
import {
  DataPlaneTestClient,
  Flock,
  LoroDoc,
  appendSessionUserTurn,
  createGitFixtureRepo,
} from './harness.mts';

type DaemonRunInfo = Awaited<ReturnType<typeof spawnRustDaemon>>['runInfo'];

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

const ok = <T,>(res: Result.Result<T, unknown>): T => {
  assert.ok(Result.isSuccess(res), `Protocol Result failed: ${JSON.stringify(res)}`);
  return res.success;
};

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const unhex = (value: string) => new Uint8Array(Buffer.from(value, 'hex'));

type Rig = Awaited<ReturnType<typeof journeyDeps.createRig>>;

type AcpRecordedEvent = {
  pid: number;
  event: string;
  session_id?: string;
  mode?: string;
  marker?: string;
  outcome?: string;
  stop_reason?: string;
};

function readAcpEvents(eventLogPath: string): AcpRecordedEvent[] {
  if (!existsSync(eventLogPath)) return [];
  return readFileSync(eventLogPath, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as AcpRecordedEvent);
}

async function openIsolatedNodeCustody(directory: string, sandbox: Rig['sandbox']) {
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

async function buildForeignWorkspaceCryptoFixture(sandbox: Rig['sandbox']) {
  const foreignCustody = await openIsolatedNodeCustody(
    join(sandbox.root, 'foreign-custody'),
    sandbox
  );
  const prepared = await Effect.runPromise(foreignCustody.prepareDevice());
  const membershipId = ok(Bytes.membershipId(randomBytes(16)));
  const accountId = `acct0000${randomBytes(4).toString('hex')}`;
  const epoch0Bytes = randomBytes(32);
  const { genesis, record: genesisRecord } = await Effect.runPromise(
    signGenesisRecord({
      signer: prepared.ledgerSigner,
      initialKey: ok(Bytes.epochKey(epoch0Bytes)),
      membershipId,
      userId: ok(accountUserId(accountId)),
    })
  );
  const owner = await Effect.runPromise(foreignCustody.retainDevice(genesis, prepared));
  return {
    workspaceId: `ws_foreign_${randomBytes(4).toString('hex')}`,
    genesis,
    genesisHash: hex(genesis.toBytes()),
    records: [genesisRecord],
    epochs: new Map<number, Uint8Array>([[0, epoch0Bytes]]),
    owner,
  };
}

async function stageRustBinaryWithPreviewWorker(
  rustBin: string,
  stageDir: string
): Promise<string> {
  mkdirSync(stageDir, { recursive: true });
  const stagedBin = join(stageDir, process.platform === 'win32' ? 'lody.exe' : 'lody');
  try {
    linkSync(rustBin, stagedBin);
  } catch {
    copyFileSync(rustBin, stagedBin);
  }
  const srcDir = dirname(rustBin);
  const prebuiltWorker = join(srcDir, 'lody-preview-worker.mjs');
  const stagedWorker = join(stageDir, 'lody-preview-worker.mjs');
  if (existsSync(prebuiltWorker)) {
    copyFileSync(prebuiltWorker, stagedWorker);
    const prebuiltCf = join(srcDir, 'cloudflared-worker.js');
    if (existsSync(prebuiltCf)) copyFileSync(prebuiltCf, join(stageDir, 'cloudflared-worker.js'));
    return stagedBin;
  }

  const cliDir = join(repoRoot, 'apps/cli');
  writeFileSync(join(stageDir, 'package.json'), JSON.stringify({ type: 'module' }) + '\n');
  const banner = {
    js: "import {createRequire as __lodyEmbeddedRequire} from 'node:module';const require = __lodyEmbeddedRequire(import.meta.url);",
  };
  for (const [name, entry] of [
    ['lody-preview-worker.mjs', 'src/preview/rust-worker.ts'],
    ['cloudflared-worker.js', 'src/preview/cloudflared-worker.ts'],
  ]) {
    await esbuild({
      absWorkingDir: cliDir,
      entryPoints: [entry],
      outfile: join(stageDir, name),
      platform: 'node',
      bundle: true,
      format: 'esm',
      banner,
      keepNames: true,
    });
  }
  return stagedBin;
}

async function readEncryptedSessionHistoryIndependent(rig: Rig, sessionId: string): Promise<any[]> {
  const docId = `session-${sessionId}`;
  const tokRes: any = await journeyDeps.fetchOwnerContentStreamsToken(rig);
  const streamUrl = createLoroStreamUrl({
    baseUrl: tokRes.gatewayBaseUrl,
    bucketId: 'lody-ec',
    streamId: getLoroStreamIdForDocId(rig.workspaceId, docId),
  });
  const namespace = `lody-e2ee:${rig.genesisHash}`;
  const roomIdObj = { kind: 'doc' as const, docId };
  return await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const binding = yield* makeStreamsUpdateBinding({
          genesis: rig.genesis,
          resource: `doc:${docId}`,
          model: 'loro',
          writeEpoch: 0,
          signer: rig.owner.ledgerSigner,
          ledger: () => Effect.succeed(rig.currentView()),
          readEpochKey: (epoch) => {
            const bytes = rig.epochs.get(epoch);
            return bytes
              ? Effect.succeed(ok(Bytes.epochKey(bytes)))
              : Effect.fail(new Error(`missing epoch ${epoch}`));
          },
        });
        return yield* Effect.promise(async () => {
          const doc = new LoroDoc();
          const reader = new StreamsCrdt({
            streamUrl,
            adapter: createLoroDocAdapter(doc),
            snapshotCodec: streamsSnapshotCodec,
            auth: tokRes.token,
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
          try {
            const synced = await reader.sync();
            assert.ok(synced.ok, `Independent E2EE stream sync failed: ${JSON.stringify(synced)}`);
            return ((doc.toJSON() as any)?.history ?? []) as any[];
          } finally {
            await reader.close();
            doc.free();
          }
        });
      })
    )
  );
}

function tamperIntentRecordBase64Url(intentB64: string): string {
  const bytes = Buffer.from(intentB64, 'base64url');
  assert.ok(bytes.length > 10, `unexpected intent length: ${bytes.length}`);
  bytes[bytes.length - 5] ^= 0x01;
  return bytes.toString('base64url');
}

async function sendEncryptedRpcEx(opts: {
  rig: Rig;
  machineId: string;
  machineDeviceId: string;
  method: string;
  params: Record<string, unknown>;
  epoch?: number;
  signer?: any;
  signIntent?: boolean;
  tamperIntentSignature?: boolean;
  intentMethod?: string;
  intentRig?: {
    workspaceId: string;
    genesis: Bytes.GenesisHash;
    records: Uint8Array[];
    owner: any;
  };
  sealRig?: {
    genesisHash: string;
    epochs: Map<number, Uint8Array>;
    owner: any;
  };
  expiresAtMs?: number;
  feature?: boolean;
  scope?: string;
  waitForResponse?: boolean;
}): Promise<{ requestId: string; status: string; payload: any }> {
  const { rig, machineId, machineDeviceId, method, params } = opts;
  const epoch = opts.epoch ?? 0;
  const signer = opts.signer ?? rig.owner;
  const sealCtx = opts.sealRig ?? rig;
  const { token, gatewayBaseUrl } = await journeyDeps.fetchOwnerContentStreamsToken(rig);
  const reqStream = e2eeRpcRequestStream(rig.workspaceId, machineId);
  const resStream = e2eeRpcResponseStream(rig.workspaceId, hex(signer.deviceId));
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
  let wireParams: Record<string, unknown> = { ...params };
  if (opts.signIntent) {
    const iRig = opts.intentRig ?? {
      workspaceId: rig.workspaceId,
      genesis: rig.genesis,
      records: rig.records,
      owner: signer,
    };
    const headHash = hashRecordBytes(iRig.records.at(-1)!);
    const scope =
      opts.scope ??
      (typeof params.sessionId === 'string' && params.sessionId.length > 0
        ? params.sessionId
        : machineId);
    const contentDigest = createHash('sha256')
      .update(canonicalIntentJson({ v: 1, method: opts.intentMethod ?? method, params }))
      .digest();
    const signature = await Effect.runPromise(
      signExecutionIntent({
        kind: E2EE_INTENT_KIND.memberInput,
        genesis: iRig.genesis,
        workspaceId: iRig.workspaceId,
        targetMachineId: machineId,
        scope,
        messageId: reqIdHex,
        contentDigest,
        ledgerPosition: iRig.records.length - 1,
        ledgerHead: headHash,
        signer: signer.ledgerSigner,
      })
    );
    let e2eeIntent = encodeE2eeIntentRecord({
      kind: E2EE_INTENT_KIND.memberInput,
      signerDeviceId: signer.deviceId,
      ledgerPosition: iRig.records.length - 1,
      ledgerHead: headHash.toBytes(),
      signature,
    });
    if (opts.tamperIntentSignature) {
      e2eeIntent = tamperIntentRecordBase64Url(e2eeIntent);
    }
    wireParams = { ...wireParams, e2eeIntent };
  }

  let encodedParamsBytes: Uint8Array;
  if (opts.feature) {
    const jsonBytes = new TextEncoder().encode(
      JSON.stringify({
        requestId: reqIdHex,
        request: {
          workspaceId: rig.workspaceId,
          machineId,
          method,
          params: wireParams,
        },
      })
    );
    const page = new Uint8Array(8 + jsonBytes.length);
    const view = new DataView(page.buffer);
    view.setUint32(0, 0);
    view.setUint32(4, 1);
    page.set(jsonBytes, 8);
    encodedParamsBytes = page;
  } else {
    encodedParamsBytes = new TextEncoder().encode(JSON.stringify(wireParams));
  }

  const bodyBytes = encodeE2eeRpcRequestBody({
    requestId: reqIdBytes,
    expiresAt: opts.expiresAtMs ?? Date.now() + 120_000,
    method,
    params: encodedParamsBytes,
  });

  const sealed = await Effect.runPromise(
    sealRpcRequestContent({
      scope: {
        genesis: sealCtx.genesisHash,
        resource: e2eeRpcResource(machineId),
        epoch,
      },
      epochKey: ok(Bytes.epochKey(sealCtx.epochs.get(epoch)!)),
      signer: signer.ledgerSigner,
      registeredSigningKey: new Uint8Array(signer.ledgerSigner.keyBundle.signingPublicKey),
      plaintext: bodyBytes,
    })
  );

  const postRes = await fetch(reqStreamUrl, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ id: reqIdHex, frame: hex(sealed) }),
  });
  assert.ok(
    postRes.ok,
    `POST ${method} reqStream failed: ${postRes.status} ${await postRes.text()}`
  );

  if (opts.waitForResponse === false) {
    return { requestId: reqIdHex, status: 'sent', payload: null };
  }

  const frameHex = await journeyDeps.waitFor(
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
  assert.equal(hex(decoded.requestId), reqIdHex);
  if (opts.feature) {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(sealed.length);
    assert.equal(
      hex(decoded.requestDigest),
      createHash('sha256').update(length).update(sealed).digest('hex')
    );
    const view = new DataView(
      decoded.payload.buffer,
      decoded.payload.byteOffset,
      decoded.payload.byteLength
    );
    const count = view.getUint32(0);
    const len = view.getUint32(4);
    assert.equal(count, 1, `unexpected feature response page count ${count}`);
    const pageJson = JSON.parse(
      new TextDecoder('utf8', { fatal: true }).decode(decoded.payload.subarray(8, 8 + len))
    );
    return { requestId: reqIdHex, status: decoded.kind, payload: pageJson };
  }
  const payload = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(decoded.payload));
  return { requestId: reqIdHex, status: decoded.kind, payload };
}

async function assertNoResponsesForIds(
  rig: Rig,
  signerDeviceId: Uint8Array,
  rejectedIds: string[],
  label: string
) {
  const { token, gatewayBaseUrl } = await journeyDeps.fetchOwnerContentStreamsToken(rig);
  const resStreamUrl = createLoroStreamUrl({
    baseUrl: gatewayBaseUrl,
    bucketId: 'lody-ec',
    streamId: e2eeRpcResponseStream(rig.workspaceId, hex(signerDeviceId)),
  });
  const r = await fetch(`${resStreamUrl}?offset=-1`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (r.status === 404) return;
  assert.ok(r.ok, `${label}: failed reading response stream (${r.status})`);
  const raw = await r.text();
  for (const id of rejectedIds) {
    assert.ok(
      !raw.includes(id),
      `${label}: rejected request ${id} unexpectedly produced a response on ${resStreamUrl}`
    );
  }
}

async function registerCanary(rig: Rig, label: string, text: string) {
  const res = await fetch(`${rig.cloud.baseUrl}/__audit/canaries`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ label, text }),
  });
  assert.ok(res.ok, `canary registration failed for ${label}`);
}

test(
  'D2 & D3: Rust daemon E2EE session controls (ExecutionIntentV2), negative gates, encrypted code-collab RPC, web preview gate, WS fault recovery & zero-leak audit',
  { timeout: 180_000 },
  async () => {
    const rig = await journeyDeps.createRig('e2ee-d2-d3', 'd2-d3-ws-preview-v1');
    const holdPromptCanary = `CANARY_HOLD_${rig.rng.hex(10)}`;
    const steerCanary = `CANARY_STEER_${rig.rng.hex(10)}`;
    const withdrawCanary = `CANARY_WITHDRAW_${rig.rng.hex(10)}`;
    const fileCanary = `CANARY_FILE_${rig.rng.hex(10)}`;
    const previewCanary = `CANARY_PREVIEW_${rig.rng.hex(10)}`;
    const previewTokenCanary = `CANARY_PVTOK_${rig.rng.hex(8)}`;
    const wsFaultPromptCanary = `CANARY_WS_PROMPT_${rig.rng.hex(10)}`;
    const wsFaultReplyCanary = `CANARY_WS_REPLY_${rig.rng.hex(10)}`;

    const extraCanaries: Record<string, string> = {
      HOLD_PROMPT: holdPromptCanary,
      STEER_TEXT: steerCanary,
      WITHDRAW_TEXT: withdrawCanary,
      FILE_TEXT: fileCanary,
      PREVIEW_BODY: previewCanary,
      PREVIEW_TOKEN: previewTokenCanary,
      WS_PROMPT: wsFaultPromptCanary,
      WS_REPLY: wsFaultReplyCanary,
    };
    for (const [label, text] of Object.entries(extraCanaries)) {
      await registerCanary(rig, label, text);
      (rig.canaries as Record<string, string>)[label] = text;
    }

    try {
      const stagedRustBin = await stageRustBinaryWithPreviewWorker(
        rig.rustBin,
        join(rig.sandbox.root, 'daemon-bin')
      );
      const daemonDataDir = join(rig.sandbox.dataDir, 'daemon-d2-d3');
      mkdirSync(daemonDataDir, { recursive: true });
      const daemon = await spawnRustDaemon({
        sandbox: rig.sandbox,
        cloudUrl: rig.cloud.baseUrl,
        dataDir: daemonDataDir,
        binaryPath: stagedRustBin,
        devCustody: true,
        extraEnv: { LODY_LORO_STREAMS_WS_ENABLED: 'true' },
        credentials: {
          userId: rig.accountId,
          cliToken: rig.cliToken,
          email: 'd2d3-e2ee@lody.local',
          machineId: rig.ownerMachineId,
        },
      });
      const run = daemon.runInfo as DaemonRunInfo & { dataPlaneSocketPath: string };

      const { machineDeviceId } = await journeyDeps.pairDaemonWithElectronMain({
        rig,
        run,
        machineId: rig.ownerMachineId,
      });
      await waitForDaemonUnlocked(rig, journeyDeps, daemon, run);

      const stateRes = await journeyDeps.udsRequest(run, '/state', { method: 'GET' });
      assert.equal(stateRes.status, 200);
      assert.equal(
        stateRes.data?.webPreview,
        true,
        `expected webPreview: true in /state, got: ${stateRes.raw}`
      );

      const projDirParent = join(rig.sandbox.root, 'projects');
      mkdirSync(projDirParent, { recursive: true });
      const repoDir = createGitFixtureRepo(projDirParent);
      const projRes = await journeyDeps.udsRequest(run, '/project-control', {
        method: 'POST',
        body: {
          type: 'local-project/add',
          machineId: rig.ownerMachineId,
          rootPath: repoDir,
          workspace: rig.workspaceId,
        },
      });
      assert.equal(projRes.status, 200, `local-project/add failed: ${projRes.raw}`);
      const localProjectId = projRes.data?.result?.localProjectId as string;
      assert.ok(localProjectId);

      const cfgId = `cfg-scripted-trace-${rig.rng.hex(4)}`;
      const ctrlCfgId = `cfg-scripted-ctrl-${rig.rng.hex(4)}`;
      const acpEventLogPath = join(rig.sandbox.root, 'scripted-acp-events.jsonl');
      const dp = new DataPlaneTestClient(run.dataPlaneSocketPath, run.token);
      await dp.connect();

      const previewServer = http.createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<html><body>preview:${previewCanary}:${previewTokenCanary}</body></html>`);
      });
      await new Promise<void>((done) => previewServer.listen(0, '127.0.0.1', done));
      rig.sandbox.own(
        () => new Promise<void>((done, fail) => previewServer.close((e) => (e ? fail(e) : done())))
      );

      try {
        const mfRoom = {
          scope: 'flock-doc' as const,
          flockDocId: `${rig.workspaceId}:mf:${rig.ownerMachineId}`,
        };
        for (const agentCfg of [
          {
            id: cfgId,
            machineId: rig.ownerMachineId,
            cliType: 'custom',
            agentType: 'scripted-acp',
            name: 'Scripted ACP Traced E2EE',
            description: 'Real scripted ACP binary with event-log trace',
            env: {},
            customAcp: { command: rig.acpBin, args: ['--event-log', acpEventLogPath] },
          },
          {
            id: ctrlCfgId,
            machineId: rig.ownerMachineId,
            cliType: 'custom',
            agentType: 'scripted-acp',
            name: 'Scripted ACP Controller',
            description: 'Untraced controller scripted ACP binary',
            env: {},
            customAcp: { command: rig.acpBin, args: [] },
          },
        ]) {
          const saved = await journeyDeps.udsRequest(run, '/machine-rpc', {
            body: {
              workspaceId: rig.workspaceId,
              machineId: rig.ownerMachineId,
              method: 'machine/agent-config',
              params: {
                action: 'save',
                operationId: randomUUID(),
                expectedRevision: null,
                config: agentCfg,
              },
            },
          });
          assert.equal(saved.status, 200, `machine/agent-config save failed: ${saved.raw}`);
          assert.ok(
            saved.data?.ok && saved.data.result?.outcome?.ok,
            `scripted Agent save failed for ${agentCfg.id}: ${saved.raw}`
          );
        }
        await journeyDeps.waitFor(
          async () => {
            const snap = await dp.join(rig.workspaceId, `cfg-chk-${rig.rng.hex(3)}`, mfRoom);
            const f = new Flock('chk');
            if (snap.payload?.bundle) f.importJson(snap.payload.bundle);
            return f.get(['agentConfig', cfgId])?.id === cfgId &&
              f.get(['agentConfig', ctrlCfgId])?.id === ctrlCfgId
              ? true
              : null;
          },
          10_000,
          100,
          'traced scripted-acp agentConfig synced'
        );

        const ctrlSid = `sess_ctrl_${rig.rng.hex(6)}`;
        const { roomId: ctrlRoomId, sessionRoom: ctrlSessionRoom } =
          await seedLoroSessionMetaAndOpen({
            dp,
            workspaceId: rig.workspaceId,
            peerId: 'ctrl-peer',
            sessionId: ctrlSid,
            machineId: rig.ownerMachineId,
            userId: rig.accountId,
            cfgId: ctrlCfgId,
            localProjectId,
            repoDir,
          });
        await runLoroTurnAndWaitReply({
          deps: journeyDeps,
          dp,
          workspaceId: rig.workspaceId,
          peerId: 'ctrl-peer',
          sessionId: ctrlSid,
          roomId: ctrlRoomId,
          sessionRoom: ctrlSessionRoom,
          userId: rig.accountId,
          prompt: '[SCRIPTED:REPLY:ctrl-ready]',
          turnId: `t-ctrl-init-${rig.rng.hex(4)}`,
          rig,
          machineId: rig.ownerMachineId,
        });

        const callCtrlMcp = async (toolName: string, argsObj: Record<string, unknown>) => {
          const res = await runLoroTurnAndWaitReply({
            deps: journeyDeps,
            dp,
            workspaceId: rig.workspaceId,
            peerId: 'ctrl-peer',
            sessionId: ctrlSid,
            roomId: ctrlRoomId,
            sessionRoom: ctrlSessionRoom,
            userId: rig.accountId,
            prompt: `[SCRIPTED:MCP_CALL:lody:${toolName}:${JSON.stringify(argsObj)}]`,
            turnId: `t-mcp-${toolName}-${rig.rng.hex(4)}`,
            timeoutMs: 30_000,
            rig,
            machineId: rig.ownerMachineId,
          });
          const raw = parseMcpCallRaw(assistantText(res.replyEntry), 'lody', toolName);
          let parsed: any = raw;
          if (raw.startsWith('accepted:') || raw.startsWith('rejected:')) {
            const body = raw.slice(raw.indexOf(':') + 1);
            try {
              parsed = JSON.parse(body);
            } catch {
              parsed = body;
            }
          }
          return { raw, parsed };
        };

        const targetSid = `sess_target_${rig.rng.hex(6)}`;
        const { roomId: targetRoomId, sessionRoom: targetSessionRoom } =
          await seedLoroSessionMetaAndOpen({
            dp,
            workspaceId: rig.workspaceId,
            peerId: 'target-peer',
            sessionId: targetSid,
            machineId: rig.ownerMachineId,
            userId: rig.accountId,
            cfgId,
            localProjectId,
            repoDir,
          });

        const submitDirectTurn = async (turnId: string, prompt: string) => {
          const e2eeIntent = await signUserTurn(rig, {
            machineId: rig.ownerMachineId,
            sessionId: targetSid,
            turnId,
            inputConfig: {
              prompt,
              cliType: 'custom',
              agentType: 'scripted-acp',
              modelId: 'v2-pro',
              modeId: 'agent',
            },
          });
          const doc = new LoroDoc();
          appendSessionUserTurn(doc, targetSid, turnId, prompt, {
            userId: rig.accountId,
            agentType: 'scripted-acp',
            modelId: 'v2-pro',
            modeId: 'agent',
            e2eeIntent,
          });
          dp.sendUpdate(rig.workspaceId, 'target-peer', targetSessionRoom, {
            kind: 'doc-update',
            dataBase64: Buffer.from(doc.export({ mode: 'snapshot' })).toString('base64'),
          });
          const m = new Flock('target-peer');
          m.set(['m', targetRoomId, 'latestUserMsgId'], turnId);
          dp.sendUpdate(
            rig.workspaceId,
            'target-peer',
            { scope: 'meta' },
            { kind: 'flock-json', bundle: m.exportJson() }
          );
          doc.free();
        };

        const foreignRig = await buildForeignWorkspaceCryptoFixture(rig.sandbox);

        const holdDir1 = join(rig.sandbox.root, 'hold-d2-1');
        mkdirSync(holdDir1, { recursive: true });
        const turn1Id = `t-hold-1-${rig.rng.hex(4)}`;
        await submitDirectTurn(turn1Id, `[SCRIPTED:HOLD:${holdDir1}] ${holdPromptCanary}`);
        await journeyDeps.waitFor(
          () => existsSync(join(holdDir1, 'entered')) || null,
          20_000,
          50,
          'scripted-acp entered HOLD 1'
        );

        const runningStatus = await sendEncryptedRpcEx({
          rig,
          machineId: rig.ownerMachineId,
          machineDeviceId,
          method: 'session/live-status',
          params: { sessionId: targetSid, includeActivity: true },
        });
        assert.equal(runningStatus.payload?.state, 'running');

        const fakeQueuedTurnId = `t-nonexistent-${rig.rng.hex(4)}`;
        const invalidVectors: Array<{
          label: string;
          method: string;
          params: Record<string, unknown>;
          extra?: Partial<Parameters<typeof sendEncryptedRpcEx>[0]>;
        }> = [];
        for (const [method, params] of [
          ['session/cancel', { sessionId: targetSid, turnId: turn1Id }],
          [
            'session/steer',
            {
              sessionId: targetSid,
              expectedTurnId: turn1Id,
              userTurnId: `t-bad-steer-${rig.rng.hex(4)}`,
              userId: rig.accountId,
              timestamp: new Date().toISOString(),
              inputConfig: { prompt: 'must-never-steer' },
            },
          ],
          [
            'session/withdraw-input',
            {
              sessionId: targetSid,
              userTurnId: fakeQueuedTurnId,
              requesterSessionId: ctrlSid,
              userId: rig.accountId,
            },
          ],
        ] as Array<[string, Record<string, unknown>]>) {
          invalidVectors.push(
            { label: `${method}:unsigned`, method, params, extra: { signIntent: false } },
            {
              label: `${method}:malformed-feature-intent`,
              method,
              params: { ...params, e2eeIntent: null },
              extra: { feature: true },
            },
            {
              label: `${method}:tampered-sig`,
              method,
              params,
              extra: { signIntent: true, tamperIntentSignature: true },
            },
            {
              label: `${method}:expired`,
              method,
              params,
              extra: { signIntent: true, expiresAtMs: Date.now() - 60_000 },
            },
            {
              label: `${method}:wrong-workspace-intent`,
              method,
              params,
              extra: { signIntent: true, intentRig: foreignRig },
            }
          );
        }
        invalidVectors.push({
          label: 'session/preview-status:ambiguous-session',
          method: 'session/preview-status',
          params: {
            sessionId: targetSid,
            sourceSessionId: ctrlSid,
            requestedByUserId: rig.accountId,
          },
          extra: { feature: true },
        });
        for (const [label, extra] of Object.entries({
          signature: { tamperIntentSignature: true },
          expired: { expiresAtMs: Date.now() - 60_000 },
          expiredWithoutIntent: { signIntent: false, expiresAtMs: Date.now() - 60_000 },
          workspace: { intentRig: { ...rig, workspaceId: foreignRig.workspaceId } },
          action: { intentMethod: 'session/preview-revoke' },
          subject: { scope: ctrlSid },
        })) {
          invalidVectors.push({
            label: `session/preview-status:${label}`,
            method: 'session/preview-status',
            params: { sessionId: targetSid, requestedByUserId: rig.accountId },
            extra: { feature: true, signIntent: true, ...extra },
          });
        }
        invalidVectors.push({
          label: 'session/cancel:wrong-workspace-seal',
          method: 'session/cancel',
          params: { sessionId: targetSid, turnId: turn1Id },
          extra: { signIntent: true, intentRig: foreignRig, sealRig: foreignRig },
        });

        const rejectedRequestIds: string[] = [];
        for (const vec of invalidVectors) {
          const sent = await sendEncryptedRpcEx({
            rig,
            machineId: rig.ownerMachineId,
            machineDeviceId,
            method: vec.method,
            params: vec.params,
            waitForResponse: false,
            ...vec.extra,
          });
          rejectedRequestIds.push(sent.requestId);
        }

        const barrierPing = await sendEncryptedRpcEx({
          rig,
          machineId: rig.ownerMachineId,
          machineDeviceId,
          method: 'machine/ping',
          params: {},
        });
        assert.equal(barrierPing.payload?.success, true);
        await assertNoResponsesForIds(
          rig,
          rig.owner.deviceId,
          rejectedRequestIds,
          'D2 negative security gates'
        );
        const eventsAfterNegatives = readAcpEvents(acpEventLogPath);
        assert.equal(
          eventsAfterNegatives.some(
            (e) => e.event === 'session-cancel' || e.event === 'session-steer'
          ),
          false,
          `Negative gates must not touch ACP, got: ${JSON.stringify(eventsAfterNegatives)}`
        );
        const stillRunning = await sendEncryptedRpcEx({
          rig,
          machineId: rig.ownerMachineId,
          machineDeviceId,
          method: 'session/live-status',
          params: { sessionId: targetSid },
        });
        assert.equal(stillRunning.payload?.state, 'running');

        const cancelRes = await sendEncryptedRpcEx({
          rig,
          machineId: rig.ownerMachineId,
          machineDeviceId,
          method: 'session/cancel',
          params: {
            sessionId: targetSid,
            turnId: turn1Id,
          },
          feature: true,
        });
        assert.equal(cancelRes.payload?.ok, true);
        assert.equal(cancelRes.payload.result.type, 'session/cancel_response');
        assert.equal(cancelRes.payload.result.success, true);

        await journeyDeps.waitFor(
          () => {
            const evs = readAcpEvents(acpEventLogPath);
            const hasCancel = evs.some((e) => e.event === 'session-cancel');
            const hasCancelledEnd = evs.some(
              (e) => e.event === 'prompt-end' && e.stop_reason === 'cancelled'
            );
            return hasCancel && hasCancelledEnd ? evs : null;
          },
          15_000,
          100,
          'ACP event log records session-cancel and prompt-end stop_reason=cancelled'
        );
        await journeyDeps.waitFor(
          async () => {
            const hist = await readEncryptedSessionHistoryIndependent(rig, targetSid);
            const u = hist.find((e) => e.role === 'user' && e.id === turn1Id);
            const a = hist.find((e) => e.role === 'assistant' && e.userTurnId === turn1Id);
            return u?.status === 'canceled' && a?.finished === true ? { u, a } : null;
          },
          15_000,
          150,
          'independent E2EE reader observes Turn 1 settled as cancelled'
        );
        await journeyDeps.waitFor(
          async () => {
            const st = await sendEncryptedRpcEx({
              rig,
              machineId: rig.ownerMachineId,
              machineDeviceId,
              method: 'session/live-status',
              params: { sessionId: targetSid },
            });
            return st.payload?.state === 'idle' ? true : null;
          },
          15_000,
          100,
          'targetSid returns to idle after cancel'
        );

        const holdDirSteer = join(rig.sandbox.root, 'hold-d2-steer');
        mkdirSync(holdDirSteer, { recursive: true });
        const steerBaseTurnId = `t-hold-steer-${rig.rng.hex(4)}`;
        const steerBaseCanary = `CANARY_STEER_BASE_${rig.rng.hex(8)}`;
        await registerCanary(rig, 'STEER_BASE', steerBaseCanary);
        (rig.canaries as Record<string, string>).STEER_BASE = steerBaseCanary;
        await submitDirectTurn(
          steerBaseTurnId,
          `[SCRIPTED:HOLD:${holdDirSteer}] ${steerBaseCanary}`
        );
        await journeyDeps.waitFor(
          () => existsSync(join(holdDirSteer, 'entered')) || null,
          20_000,
          50,
          'scripted-acp entered HOLD for steer'
        );

        const steerTurnId = `t-steer-${rig.rng.hex(4)}`;
        const steerPromptText = `[MARK:E2EE_STEER] ${steerCanary}`;
        const steerRes = await sendEncryptedRpcEx({
          rig,
          machineId: rig.ownerMachineId,
          machineDeviceId,
          method: 'session/steer',
          params: {
            sessionId: targetSid,
            expectedTurnId: steerBaseTurnId,
            userTurnId: steerTurnId,
            userId: rig.accountId,
            timestamp: new Date().toISOString(),
            inputConfig: {
              prompt: steerPromptText,
              inputBlocks: [{ type: 'text', text: steerPromptText }],
            },
          },
          signIntent: true,
        });
        assert.equal(steerRes.payload?.type, 'session/steer_response');
        assert.equal(steerRes.payload?.applied, true, `steer failed: ${JSON.stringify(steerRes)}`);

        await journeyDeps.waitFor(
          () => {
            const evs = readAcpEvents(acpEventLogPath);
            return (
              evs.find(
                (e) =>
                  e.event === 'session-steer' &&
                  e.outcome === 'injected' &&
                  e.marker === 'E2EE_STEER'
              ) ?? null
            );
          },
          15_000,
          100,
          'ACP event log records session-steer injected'
        );
        await journeyDeps.waitFor(
          async () => {
            const hist = await readEncryptedSessionHistoryIndependent(rig, targetSid);
            return hist.some(
              (e) =>
                e.role === 'assistant' &&
                e.userTurnId === steerBaseTurnId &&
                assistantText(e).includes(steerCanary)
            )
              ? true
              : null;
          },
          15_000,
          150,
          'independent E2EE reader observes steered text in assistant history'
        );

        writeFileSync(join(holdDirSteer, 'release'), 'ok');
        await journeyDeps.waitFor(
          async () => {
            const st = await sendEncryptedRpcEx({
              rig,
              machineId: rig.ownerMachineId,
              machineDeviceId,
              method: 'session/live-status',
              params: { sessionId: targetSid },
            });
            return st.payload?.state === 'idle' ? true : null;
          },
          15_000,
          100,
          'targetSid returns to idle after steered turn finishes'
        );

        const holdDir2 = join(rig.sandbox.root, 'hold-d2-2');
        mkdirSync(holdDir2, { recursive: true });
        const turn2HoldId = `t-hold-2-${rig.rng.hex(4)}`;
        await submitDirectTurn(turn2HoldId, `[SCRIPTED:HOLD:${holdDir2}] [MARK:HOLD_2]`);
        await journeyDeps.waitFor(
          () => existsSync(join(holdDir2, 'entered')) || null,
          15_000,
          50,
          'scripted-acp entered HOLD 2'
        );

        const qChat = await callCtrlMcp('lody_session_chat', {
          operationId: `op-q-withdraw-${rig.rng.hex(4)}`,
          sessionId: targetSid,
          deliveryMode: 'queue',
          prompt: `[SCRIPTED:REPLY:${withdrawCanary}] [MARK:WITHDRAW_NEVER]`,
        });
        assert.ok(qChat.raw.startsWith('accepted:'), `queue chat failed: ${qChat.raw}`);
        const qItem = qChat.parsed?.items?.[0]?.target ?? qChat.parsed?.target;
        const qTurnId = (qItem?.userTurnId ?? qChat.parsed?.userTurnId) as string;
        assert.ok(qTurnId, `missing queued userTurnId in ${qChat.raw}`);

        await journeyDeps.waitFor(
          async () => {
            const qList = await callCtrlMcp('lody_session_queue', {
              action: 'list',
              sessionId: targetSid,
            });
            return (qList.parsed?.items ?? []).some((it: any) => it.userTurnId === qTurnId)
              ? true
              : null;
          },
          15_000,
          150,
          'queued turn visible before withdraw'
        );

        const withdrawRes = await sendEncryptedRpcEx({
          rig,
          machineId: rig.ownerMachineId,
          machineDeviceId,
          method: 'session/withdraw-input',
          params: {
            sessionId: targetSid,
            userTurnId: qTurnId,
            requesterSessionId: ctrlSid,
            userId: rig.accountId,
          },
          signIntent: true,
        });
        assert.equal(withdrawRes.payload?.outcome, 'withdrawn');

        await writeFile(join(holdDir2, 'release'), 'go', 'utf8');
        await journeyDeps.waitFor(
          async () => {
            const hist = await readEncryptedSessionHistoryIndependent(rig, targetSid);
            return hist.some(
              (e) => e.role === 'assistant' && e.userTurnId === turn2HoldId && e.finished
            )
              ? true
              : null;
          },
          20_000,
          150,
          'HOLD 2 finishes after release'
        );

        const postWithdrawTurnId = `t-post-wd-${rig.rng.hex(4)}`;
        await submitDirectTurn(
          postWithdrawTurnId,
          '[SCRIPTED:REPLY:after-withdraw-ok] [MARK:POST_WITHDRAW]'
        );
        const postHist = await journeyDeps.waitFor(
          async () => {
            const hist = await readEncryptedSessionHistoryIndependent(rig, targetSid);
            return hist.some(
              (e) => e.role === 'assistant' && e.userTurnId === postWithdrawTurnId && e.finished
            )
              ? hist
              : null;
          },
          20_000,
          150,
          'post-withdraw turn finishes'
        );
        const withdrawnUserEntry = postHist.find((e) => e.id === qTurnId);
        assert.equal(withdrawnUserEntry?.status, 'canceled');
        assert.equal(
          postHist.some((e) => e.role === 'assistant' && e.userTurnId === qTurnId),
          false,
          'withdrawn turn must never produce an assistant entry'
        );
        const eventsAfterWithdraw = readAcpEvents(acpEventLogPath);
        assert.equal(
          eventsAfterWithdraw.some((e) => e.marker === 'WITHDRAW_NEVER'),
          false,
          'withdrawn turn must never reach scripted-acp'
        );
        assert.equal(
          eventsAfterWithdraw.some((e) => e.marker === 'POST_WITHDRAW'),
          true,
          'subsequent turn after withdraw must execute normally'
        );

        const fixtureDir = join(repoDir, 'e2ee-fixture');
        mkdirSync(fixtureDir, { recursive: true });
        const fixtureContent = `secret-file:${fileCanary}\n`;
        await writeFile(join(fixtureDir, 'canary-secret.txt'), fixtureContent, 'utf8');

        const listRes = await sendEncryptedRpcEx({
          rig,
          machineId: rig.ownerMachineId,
          machineDeviceId,
          method: 'code-collab/list-dir',
          params: { sessionId: targetSid, rootId: 'main', path: 'e2ee-fixture' },
          feature: true,
        });
        assert.equal(listRes.payload?.ok, true, `list-dir failed: ${JSON.stringify(listRes)}`);
        const listBody = listRes.payload?.result;
        assert.equal(listBody?.ok, true, `list-dir body failed: ${JSON.stringify(listRes)}`);
        assert.equal(listBody?.result?.status, 'ok');
        assert.ok(
          (listBody?.result?.entries ?? []).some((e: any) => e.name === 'canary-secret.txt'),
          `expected canary-secret.txt in ${JSON.stringify(listRes.payload)}`
        );

        const openRes = await sendEncryptedRpcEx({
          rig,
          machineId: rig.ownerMachineId,
          machineDeviceId,
          method: 'code-collab/open-text',
          params: {
            sessionId: targetSid,
            rootId: 'main',
            path: 'e2ee-fixture/canary-secret.txt',
          },
          feature: true,
        });
        assert.equal(openRes.payload?.ok, true, `open-text failed: ${JSON.stringify(openRes)}`);
        const openBody = openRes.payload?.result;
        assert.equal(openBody?.ok, true, `open-text body failed: ${JSON.stringify(openRes)}`);
        assert.equal(openBody?.result?.status, 'ok');
        assert.equal(openBody?.result?.text?.text, fixtureContent);

        const traversalRes = await sendEncryptedRpcEx({
          rig,
          machineId: rig.ownerMachineId,
          machineDeviceId,
          method: 'code-collab/open-text',
          params: { sessionId: targetSid, rootId: 'main', path: '../outside.txt' },
          feature: true,
        });
        assert.equal(traversalRes.payload?.ok, true);
        const traversalBody = traversalRes.payload?.result;
        assert.equal(traversalBody?.ok, true);
        assert.equal(traversalBody?.result?.status, 'error');
        assert.equal(traversalBody?.result?.code, 'invalid_path');

        const previewPort = (previewServer.address() as { port: number }).port;
        const previewTarget = { protocol: 'http', host: '127.0.0.1', port: previewPort };

        const reportRes = await journeyDeps.udsRequest(run, '/session-control', {
          method: 'POST',
          body: {
            type: 'session/preview-candidate-report',
            workspaceId: rig.workspaceId,
            sessionId: targetSid,
            target: previewTarget,
          },
        });
        assert.equal(reportRes.status, 200, `preview candidate report HTTP ${reportRes.status}`);
        const reportEnvelope = Array.isArray(reportRes.data?.responses)
          ? reportRes.data.responses.at(-1)
          : reportRes.data;
        assert.equal(reportEnvelope?.success, true, `preview report failed: ${reportRes.raw}`);
        assert.equal(reportEnvelope?.candidate?.status, 'available');

        const localAcquire = await journeyDeps.udsRequest(run, '/machine-rpc', {
          method: 'POST',
          body: {
            method: 'session/preview-endpoint-acquire',
            machineId: rig.ownerMachineId,
            workspaceId: rig.workspaceId,
            params: {
              sessionId: targetSid,
              requestedByUserId: rig.accountId,
              target: previewTarget,
            },
          },
        });
        assert.equal(
          localAcquire.status,
          200,
          `local endpoint acquire failed: ${localAcquire.raw}`
        );
        const viewerUrl = localAcquire.data?.result?.endpoint?.viewerUrl as string;
        assert.ok(viewerUrl, `missing viewerUrl: ${localAcquire.raw}`);
        const viewerParsed = new URL(viewerUrl);
        const previewHtmlRes = await new Promise<{ status: number; body: string }>(
          (resolve, reject) => {
            const req = http.request(
              {
                host: viewerParsed.hostname.endsWith('.localhost')
                  ? '127.0.0.1'
                  : viewerParsed.hostname,
                port: Number(viewerParsed.port),
                path: `${viewerParsed.pathname}${viewerParsed.search}`,
                method: 'GET',
                headers: { host: viewerParsed.host },
              },
              (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (c) => chunks.push(c));
                res.on('end', () =>
                  resolve({
                    status: res.statusCode ?? 0,
                    body: Buffer.concat(chunks).toString('utf8'),
                  })
                );
              }
            );
            req.on('error', reject);
            req.end();
          }
        );
        assert.equal(previewHtmlRes.status, 200);
        assert.ok(
          previewHtmlRes.body.includes(previewCanary),
          `unexpected preview HTML: ${previewHtmlRes.body}`
        );

        const peerCustody = await openIsolatedNodeCustody(
          join(rig.sandbox.root, 'peer-preview-custody'),
          rig.sandbox
        );
        const preparedPeer = await Effect.runPromise(peerCustody.prepareDevice());
        const peerAdmission = await Effect.runPromise(
          prepareDeviceAdmission({
            genesis: rig.genesis,
            membershipId: rig.membershipId,
            kind: 'personal',
            signer: preparedPeer.ledgerSigner,
          })
        );
        const admitRec = await Effect.runPromise(
          signLedgerRecord(
            ok(
              prepareLedgerCommand(
                rig.currentView(),
                ok(Bytes.deviceId(rig.owner.deviceId)),
                peerAdmission.command
              )
            ),
            rig.owner.ledgerSigner
          )
        );
        await rig.appendLedger({
          requestId: `admit-peer-${rig.rng.hex(6)}`,
          recordHex: hex(admitRec),
        });
        const peerDev = await Effect.runPromise(
          peerCustody.retainDevice(rig.genesis, preparedPeer)
        );

        const peerPreviewOk = await journeyDeps.waitFor(
          async () => {
            const ping = await sendEncryptedRpcEx({
              rig,
              machineId: rig.ownerMachineId,
              machineDeviceId,
              method: 'session/preview-status',
              params: { sessionId: targetSid, requestedByUserId: rig.accountId },
              signer: peerDev,
              signIntent: false,
              feature: true,
              waitForResponse: false,
            });
            try {
              const { token, gatewayBaseUrl } =
                await journeyDeps.fetchOwnerContentStreamsToken(rig);
              const resUrl = createLoroStreamUrl({
                baseUrl: gatewayBaseUrl,
                bucketId: 'lody-ec',
                streamId: e2eeRpcResponseStream(rig.workspaceId, hex(peerDev.deviceId)),
              });
              for (let i = 0; i < 6; i++) {
                const r = await fetch(`${resUrl}?offset=-1`, {
                  headers: { authorization: `Bearer ${token}` },
                });
                if (r.ok) {
                  const text = await r.text();
                  for (const line of text.split(/\r?\n/)) {
                    if (!line.trim()) continue;
                    const parsed = JSON.parse(line);
                    const arr = Array.isArray(parsed) ? parsed : [parsed];
                    const hit = arr.find((e: any) => e?.id === ping.requestId && e?.frame);
                    if (hit) {
                      const machineDev = rig
                        .currentView()
                        .inspectState()
                        .devices.get(machineDeviceId)!;
                      const opened = await Effect.runPromise(
                        openRpcResponseContent({
                          scope: {
                            genesis: rig.genesisHash,
                            resource: e2eeRpcResource(machineIdFrom(rig)),
                            epoch: 0,
                          },
                          epochKey: ok(Bytes.epochKey(rig.epochs.get(0)!)),
                          expectedSigner: {
                            deviceId: machineDeviceId,
                            signingPublicKey: new Uint8Array(machineDev.keyBundle.signingPublicKey),
                          },
                          frame: unhex(hit.frame),
                        })
                      );
                      const dec = decodeE2eeRpcResponseBody(opened);
                      const view = new DataView(
                        dec.payload.buffer,
                        dec.payload.byteOffset,
                        dec.payload.byteLength
                      );
                      const len = view.getUint32(4);
                      return JSON.parse(new TextDecoder().decode(dec.payload.subarray(8, 8 + len)));
                    }
                  }
                }
                await new Promise((r2) => setTimeout(r2, 100));
              }
            } catch {}
            return null;
          },
          20_000,
          300,
          'daemon ledger sync admits peerDev for E2EE preview-status'
        );
        assert.equal(
          peerPreviewOk?.ok,
          true,
          `peerDev preview-status failed: ${JSON.stringify(peerPreviewOk)}`
        );
        assert.equal(peerPreviewOk?.result?.success, true);
        assert.equal(peerPreviewOk.result.type, 'session/preview-status_response');
        assert.equal(peerPreviewOk.result.sessionId, targetSid);

        function machineIdFrom(r: Rig) {
          return r.ownerMachineId;
        }

        const intruderCustody = await openIsolatedNodeCustody(
          join(rig.sandbox.root, 'intruder-preview-custody'),
          rig.sandbox
        );
        const preparedIntruder = await Effect.runPromise(intruderCustody.prepareDevice());
        const intruderDev = await Effect.runPromise(
          intruderCustody.retainDevice(rig.genesis, preparedIntruder)
        );
        const intruderAttempt = await sendEncryptedRpcEx({
          rig,
          machineId: rig.ownerMachineId,
          machineDeviceId,
          method: 'session/preview-status',
          params: { sessionId: targetSid, requestedByUserId: rig.accountId },
          signer: intruderDev,
          signIntent: false,
          feature: true,
          waitForResponse: false,
        });

        const spoofRes = await sendEncryptedRpcEx({
          rig,
          machineId: rig.ownerMachineId,
          machineDeviceId,
          method: 'session/preview-status',
          params: { sessionId: targetSid, requestedByUserId: 'spoofed-user-id' },
          signer: peerDev,
          signIntent: false,
          feature: true,
        });
        assert.equal(
          spoofRes.payload?.ok,
          false,
          `spoofed user must be denied: ${JSON.stringify(spoofRes)}`
        );

        const localOnlyAcquireAttempt = await sendEncryptedRpcEx({
          rig,
          machineId: rig.ownerMachineId,
          machineDeviceId,
          method: 'session/preview-endpoint-acquire',
          params: { sessionId: targetSid, requestedByUserId: rig.accountId, target: previewTarget },
          signIntent: false,
          feature: true,
          waitForResponse: false,
        });

        const revokePeerRec = await Effect.runPromise(
          signLedgerRecord(
            ok(
              prepareLedgerCommand(rig.currentView(), ok(Bytes.deviceId(rig.owner.deviceId)), {
                _tag: 'RevokeDevice',
                target: ok(Bytes.deviceId(peerDev.deviceId)),
                confirmedRecoveryOnly: true,
              })
            ),
            rig.owner.ledgerSigner
          )
        );
        await rig.appendLedger({
          requestId: `revoke-peer-${rig.rng.hex(6)}`,
          recordHex: hex(revokePeerRec),
        });
        // Admit a fresh sentinel device strictly after RevokeDevice(peerDev) so the
        // hash-chained ledger proves the daemon ingested the revocation before probing.
        const postRevokeCustody = await openIsolatedNodeCustody(
          join(rig.sandbox.root, 'post-revoke-sentinel-custody'),
          rig.sandbox
        );
        const preparedPostRevoke = await Effect.runPromise(postRevokeCustody.prepareDevice());
        const postRevokeAdmission = await Effect.runPromise(
          prepareDeviceAdmission({
            genesis: rig.genesis,
            membershipId: rig.membershipId,
            kind: 'personal',
            signer: preparedPostRevoke.ledgerSigner,
          })
        );
        const admitPostRevokeRec = await Effect.runPromise(
          signLedgerRecord(
            ok(
              prepareLedgerCommand(
                rig.currentView(),
                ok(Bytes.deviceId(rig.owner.deviceId)),
                postRevokeAdmission.command
              )
            ),
            rig.owner.ledgerSigner
          )
        );
        await rig.appendLedger({
          requestId: `admit-post-revoke-${rig.rng.hex(6)}`,
          recordHex: hex(admitPostRevokeRec),
        });
        const postRevokeDev = await Effect.runPromise(
          postRevokeCustody.retainDevice(rig.genesis, preparedPostRevoke)
        );
        await journeyDeps.waitFor(
          async () => {
            const ping = await sendEncryptedRpcEx({
              rig,
              machineId: rig.ownerMachineId,
              machineDeviceId,
              method: 'session/preview-status',
              params: { sessionId: targetSid, requestedByUserId: rig.accountId },
              signer: postRevokeDev,
              signIntent: false,
              feature: true,
              waitForResponse: false,
            });
            const { token, gatewayBaseUrl } = await journeyDeps.fetchOwnerContentStreamsToken(rig);
            const resUrl = createLoroStreamUrl({
              baseUrl: gatewayBaseUrl,
              bucketId: 'lody-ec',
              streamId: e2eeRpcResponseStream(rig.workspaceId, hex(postRevokeDev.deviceId)),
            });
            for (let i = 0; i < 6; i++) {
              const r = await fetch(`${resUrl}?offset=-1`, {
                headers: { authorization: `Bearer ${token}` },
              });
              if (r.ok && (await r.text()).includes(ping.requestId)) return true;
              await new Promise((r2) => setTimeout(r2, 100));
            }
            return null;
          },
          20_000,
          300,
          'daemon ledger sync observes RevokeDevice'
        );

        const revokedPeerStatus = await sendEncryptedRpcEx({
          rig,
          machineId: rig.ownerMachineId,
          machineDeviceId,
          method: 'session/preview-status',
          params: { sessionId: targetSid, requestedByUserId: rig.accountId },
          signer: peerDev,
          signIntent: false,
          feature: true,
          waitForResponse: false,
        });
        const revokedPeerRevoke = await sendEncryptedRpcEx({
          rig,
          machineId: rig.ownerMachineId,
          machineDeviceId,
          method: 'session/preview-revoke',
          params: { sessionId: targetSid, requestedByUserId: rig.accountId },
          signer: peerDev,
          signIntent: false,
          feature: true,
          waitForResponse: false,
        });

        const ownerRevokeRes = await sendEncryptedRpcEx({
          rig,
          machineId: rig.ownerMachineId,
          machineDeviceId,
          method: 'session/preview-revoke',
          params: { sessionId: targetSid, requestedByUserId: rig.accountId },
          signIntent: true,
          feature: true,
        });
        assert.equal(ownerRevokeRes.payload?.ok, true);
        assert.equal(ownerRevokeRes.payload?.result?.success, true);
        assert.equal(ownerRevokeRes.payload?.result?.connection?.status, 'closed');

        await assertNoResponsesForIds(
          rig,
          intruderDev.deviceId,
          [intruderAttempt.requestId],
          'intruder preview gate'
        );
        await assertNoResponsesForIds(
          rig,
          rig.owner.deviceId,
          [localOnlyAcquireAttempt.requestId],
          'local-only preview RPC gate'
        );
        await assertNoResponsesForIds(
          rig,
          peerDev.deviceId,
          [revokedPeerStatus.requestId, revokedPeerRevoke.requestId],
          'revoked peer preview gate'
        );

        rig.cloud.injectNextStreamsFault({ status: 'drop_ws', count: 2 });
        rig.cloud.injectNextStreamsFault({ status: 503, count: 2 });

        const wsRecoveryTurnId = `t-ws-rec-${rig.rng.hex(4)}`;
        await submitDirectTurn(
          wsRecoveryTurnId,
          `[SCRIPTED:REPLY:${wsFaultReplyCanary}] [MARK:WS_RECOVER] ${wsFaultPromptCanary}`
        );

        const recoveredHist = await journeyDeps.waitFor(
          async () => {
            const hist = await readEncryptedSessionHistoryIndependent(rig, targetSid);
            const u = hist.find((e) => e.role === 'user' && e.id === wsRecoveryTurnId);
            const a = hist.find(
              (e) => e.role === 'assistant' && e.userTurnId === wsRecoveryTurnId && e.finished
            );
            return u?.status === 'handled' && a ? hist : null;
          },
          30_000,
          150,
          'daemon auto-recovers from drop_ws + 503 faults and delivers encrypted reply'
        );
        const recoveredAssts = recoveredHist.filter(
          (e) => e.role === 'assistant' && e.userTurnId === wsRecoveryTurnId
        );
        assert.equal(recoveredAssts.length, 1, 'must not execute duplicate assistant turns');
        assert.ok(assistantText(recoveredAssts[0]).includes(wsFaultReplyCanary));
        const wsRecoverAcpEvents = readAcpEvents(acpEventLogPath).filter(
          (e) => e.event === 'prompt-start' && e.marker === 'WS_RECOVER'
        );
        assert.equal(wsRecoverAcpEvents.length, 1, 'WS_RECOVER turn must execute exactly once');

        const violationsRes = await fetch(`${rig.cloud.baseUrl}/__audit/violations`);
        assert.equal(violationsRes.status, 200);
        assert.deepEqual(await violationsRes.json(), []);
        assert.deepEqual(rig.cloud.getPlaintextAttachmentHits(), []);

        const riverrunHits = await scanDirectoryForCanaries(
          join(rig.sandbox.root, 'riverrun'),
          rig.canaries
        );
        assert.deepEqual(
          riverrunHits,
          [],
          `Riverrun canary leaks: ${JSON.stringify(riverrunHits)}`
        );
        const riverrunDbHits = await scanDirectoryForCanaries(rig.sandbox.root, {});
        assert.deepEqual(riverrunDbHits, []);
        await journeyDeps.assertZeroLeaks(
          rig,
          [join(rig.sandbox.root, 'riverrun'), join(rig.sandbox.root, 'fake-cloud')],
          'D2-D3-E2EE-Audit'
        );
        for (const suffix of ['', '-wal', '-shm']) {
          const dbFile = rig.sandbox.riverrunSqlitePath + suffix;
          if (!existsSync(dbFile)) continue;
          const rawBytes = readFileSync(dbFile);
          for (const [label, value] of Object.entries(rig.canaries)) {
            const needle = Buffer.from(String(value));
            assert.equal(rawBytes.includes(needle), false, `Canary ${label} leaked in ${dbFile}`);
          }
        }
      } finally {
        dp.close();
      }
    } finally {
      await rig.sandbox.close();
    }
  }
);
