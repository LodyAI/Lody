import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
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
  StreamsCrdt as LoroStreamsCrdt,
  createLoroDocAdapter,
} from '../../cli/node_modules/@loro-dev/streams-crdt/dist/loro.js';
import {
  StreamsCrdt as FlockStreamsCrdt,
  createFlockAdapter,
} from '../../cli/node_modules/@loro-dev/streams-crdt/dist/flock.js';
import { startDevServer } from '../../cli/node_modules/@loro-dev/sqlite-riverrun/dist/index.mjs';
import { Effect, Exit, Result, Scope } from '../../cli/node_modules/effect/dist/index.js';
import { makeNodeE2eeCustody } from '../../../packages/e2ee-core/src/adapters/node-custody/index.ts';
import {
  Bytes,
  accountUserId,
  hashRecordBytes,
  prepareEpochEnvelope,
  prepareLedgerCommand,
  signExecutionIntent,
  signGenesisRecord,
  signLedgerRecord,
  verifyLedger,
  type LedgerView,
} from '../../../packages/e2ee-core/src/protocol/index.ts';
import {
  E2EE_INTENT_KIND,
  encodeE2eeIntentRecord,
  scheduleDeclarationSubject,
} from '../../../packages/shared/src/e2ee-execution-intent.ts';
import { recordScheduleAuthorization } from '../../../packages/shared/src/schedule-authorization.ts';
import {
  buildScheduleRegistryRow,
  getLoroScheduleStreamId,
  getScheduleRegistryFlockDocId,
  manualScheduleRunKey,
  scheduleDefinitionFingerprint,
  scheduleOwnSessionId,
  scheduleRegistryKeys,
} from '../../../packages/shared/src/schedule-registry.ts';
import type { ScheduleDocument } from '../../../packages/shared/src/schedule-types.ts';
import type { WorkspaceId } from '../../../packages/shared/src/ids.ts';
import { createLoroStreamUrl } from '../../../packages/shared/src/loro-streams-routing.ts';
import { startFakeE2eeCloud } from './fake-e2ee-cloud.mts';
import {
  DataPlaneTestClient,
  Flock,
  LoroDoc,
  LoroMap,
  LoroText,
  createGitFixtureRepo,
} from './harness.mts';
import {
  type DaemonRunInfo,
  createCanaries,
  createIsolatedE2eeSandbox,
  resolveRustDevBinary,
  resolveScriptedAcpBinary,
  scanDirectoryForCanaries,
  spawnRustDaemon,
} from './e2ee-e2e-lib.mts';

const ok = <T,>(res: Result.Result<T, unknown>): T => {
  assert.ok(Result.isSuccess(res), `Protocol Result failed: ${JSON.stringify(res)}`);
  return res.success;
};

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const unhex = (value: string) => Uint8Array.from(Buffer.from(value, 'hex'));

function makeRng(seed: string) {
  let ctr = 0;
  return {
    hex(bytes: number): string {
      const chunks: string[] = [];
      while (chunks.join('').length < bytes * 2) {
        chunks.push(createHash('sha256').update(`${seed}:${ctr++}`).digest('hex'));
      }
      return chunks.join('').slice(0, bytes * 2);
    },
  };
}

async function waitFor<T>(
  probe: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 20_000,
  intervalMs = 100,
  label = 'condition'
): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  let lastErr: unknown;
  while (true) {
    try {
      const value = await probe();
      if (value !== null && value !== undefined && value !== false) return value;
      lastErr = undefined;
    } catch (err) {
      lastErr = err;
    }
    if (performance.now() >= deadline) {
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for ${label}${
          lastErr ? ` (last error: ${String(lastErr)})` : ''
        }`
      );
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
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
        resolve({ status: res.statusCode ?? 0, data: parsed, raw });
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
    const parsed = JSON.parse(text);
    if (!res.ok || parsed?.status === 'error') {
      throw new Error(`convex ${path} failed (${res.status}): ${text}`);
    }
    return parsed?.value !== undefined ? parsed.value : parsed;
  };
}

function writeScheduleDocumentIntoLoroDoc(
  doc: LoroDoc,
  document: ScheduleDocument,
  includeMessageContainer = false
) {
  const writeMap = (map: LoroMap, obj: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined) continue;
      if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
        const child = map.setContainer(k, new LoroMap());
        writeMap(child, v as Record<string, unknown>);
      } else {
        map.set(k, v as any);
      }
    }
  };
  const defMap = doc.getMap('definition');
  writeMap(defMap, document.definition as unknown as Record<string, unknown>);
  const promptText = doc.getText('prompt') as LoroText;
  if (promptText.toString() !== document.prompt) {
    if (promptText.length > 0) promptText.delete(0, promptText.length);
    if (document.prompt.length > 0) promptText.insert(0, document.prompt);
  }
  if (includeMessageContainer && document.message) {
    const msgMap = doc.getMap('message');
    msgMap.set('payload', document.message as any);
  }
  doc.getList('timeline');
  doc.getList('scheduleAuthorizations');
  doc.commit();
}

function signTsScheduleDeclaration(input: {
  genesis: Bytes.GenesisHash;
  workspaceId: WorkspaceId;
  document: ScheduleDocument;
  manualRunKey?: string;
  ledgerPosition: number;
  ledgerHead: Uint8Array;
  signerDeviceId: Uint8Array;
  ledgerSigner: any;
}): Promise<string> {
  return Effect.runPromise(
    Effect.gen(function* () {
      const subject = scheduleDeclarationSubject(input.document, input.manualRunKey);
      const signature = yield* signExecutionIntent({
        ...subject,
        contentDigest: unhex(subject.contentDigest),
        genesis: input.genesis,
        workspaceId: input.workspaceId,
        ledgerPosition: input.ledgerPosition,
        ledgerHead: hashRecordBytes(input.ledgerHead),
        signer: input.ledgerSigner,
      });
      return encodeE2eeIntentRecord({
        kind: E2EE_INTENT_KIND.scheduleDeclaration,
        signerDeviceId: input.signerDeviceId,
        ledgerPosition: input.ledgerPosition,
        ledgerHead: hashRecordBytes(input.ledgerHead).toBytes(),
        signature,
      });
    })
  );
}

test(
  'E2EE TS schedules authorize valid owner signatures (due + disabled manual) and block unsigned, wrong-signer, and post-sign-mutated runs',
  { timeout: 120_000 },
  async () => {
    const sandbox = createIsolatedE2eeSandbox();
    try {
      const seed = 'e2ee-sched-auth-v1';
      const rng = makeRng(seed);
      const workspaceId = `ws_${rng.hex(6)}` as WorkspaceId;
      const accountId = `acct${rng.hex(6)}`;
      const cliToken = `tok_${rng.hex(16)}`;
      const ownerMachineId = `m-owner-${rng.hex(4)}`;
      const canaries = createCanaries(seed);

      const rustBin = await resolveRustDevBinary(
        'lody',
        process.env.LODY_RUST_BIN ?? '/tmp/cli-rs-target/debug/lody'
      );
      const acpBin = await resolveScriptedAcpBinary(
        process.env.LODY_SCRIPTED_ACP_BIN ?? '/tmp/cli-rs-target/debug/lody-scripted-acp'
      );

      // Isolated owner + intruder custody (synthetic AES-GCM wrapper, no OS keyring touched).
      const openCustody = async (dir: string) => {
        const scope = Scope.makeUnsafe();
        sandbox.own(() => Effect.runPromise(Scope.close(scope, Exit.void)));
        const wrappingKey = randomBytes(32);
        return Effect.runPromise(
          makeNodeE2eeCustody({
            directory: dir,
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
                const decipher = createDecipheriv(
                  'aes-256-gcm',
                  wrappingKey,
                  value.subarray(0, 12)
                );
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
      };
      const ownerCustody = await openCustody(join(sandbox.root, 'owner-custody'));
      const intruderCustody = await openCustody(join(sandbox.root, 'intruder-custody'));
      const preparedOwner = await Effect.runPromise(ownerCustody.prepareDevice());
      const preparedIntruder = await Effect.runPromise(intruderCustody.prepareDevice());

      const epoch0Bytes = randomBytes(32);
      const epoch0Key = ok(Bytes.epochKey(epoch0Bytes));
      const { genesis, record: genesisRecord } = await Effect.runPromise(
        signGenesisRecord({
          signer: preparedOwner.ledgerSigner,
          initialKey: epoch0Key,
          membershipId: ok(Bytes.membershipId(randomBytes(16))),
          userId: ok(accountUserId(accountId)),
        })
      );
      const owner = await Effect.runPromise(ownerCustody.retainDevice(genesis, preparedOwner));
      const intruder = await Effect.runPromise(
        intruderCustody.retainDevice(genesis, preparedIntruder)
      );
      const ownerDeviceId = ok(Bytes.deviceId(owner.deviceId));
      const { credential: ownerCredential, credentialHash: ownerCredentialHash } =
        await Effect.runPromise(ownerCustody.prepareDeviceCredential(genesis, owner.deviceId));
      const genesisHash = hex(genesis.toBytes());

      const records: Uint8Array[] = [genesisRecord];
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
        name: 'E2EE Schedule Auth Test',
        slug: `e2ee-sched-${rng.hex(4)}`,
        requestId: `create-${rng.hex(6)}`,
        developerMode: true,
        genesisRecordHex: hex(genesisRecord),
        deviceCredentialHash: ownerCredentialHash,
      });
      assert.equal(created.genesisHash, genesisHash);

      const appendLedger = async (request: { recordHex: string; requestId: string }) => {
        const committed = await convex('action', 'e2eeWorkspaces:appendRecord', {
          workspaceId,
          ...request,
        });
        assert.equal(committed.status, 'committed');
        const rec = Buffer.from(request.recordHex, 'hex');
        records.push(rec);
        db.prepare('INSERT INTO records VALUES(?,?)').run(records.length - 1, rec);
      };

      const declareCap = await Effect.runPromise(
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
      await appendLedger({ requestId: `cap-${rng.hex(6)}`, recordHex: hex(declareCap) });

      const cloudPort = createCloudE2eePort({
        authBaseUrl: cloud.baseUrl,
        authSiteUrl: cloud.baseUrl,
        token: cliToken,
        logger: getLogger('e2ee-schedule-auth-e2e'),
      });

      const daemonDataDir = join(sandbox.dataDir, 'rust-sched');
      mkdirSync(daemonDataDir, { recursive: true });
      const daemon = await spawnRustDaemon({
        sandbox,
        cloudUrl: cloud.baseUrl,
        dataDir: daemonDataDir,
        binaryPath: rustBin,
        devCustody: true,
        extraEnv: {
          LODY_LORO_STREAMS_WS_ENABLED: 'true',
        },
        credentials: {
          userId: accountId,
          cliToken,
          email: 'sched-e2ee@lody.local',
          machineId: ownerMachineId,
        },
      });
      const run = daemon.runInfo;

      // Pair daemon via real DesktopLocalPairing.
      const desktop = makeDesktopLocalPairing({
        db,
        workspaceId,
        genesis,
        signer: owner,
        ledgerSigner: owner.ledgerSigner,
        current: () => Effect.succeed(currentView()),
      });
      const context = await Effect.runPromise(desktop.context());
      const prepRes = await udsRequest(run, '/e2ee/pairing', {
        method: 'POST',
        body: {
          version: 2,
          type: 'prepare',
          accountId,
          workspaceId,
          machineId: ownerMachineId,
          ...context,
        },
      });
      assert.equal(prepRes.status, 200, prepRes.raw);
      await Effect.runPromise(
        desktop.stage({ ok: true, type: 'prepare', machineId: ownerMachineId, ...prepRes.data })
      );
      const admission = await Effect.runPromise(desktop.approve(context.pairingSessionId));
      assert.ok(admission);
      await appendLedger(admission);
      await Effect.runPromise(desktop.confirmed(context.pairingSessionId));

      const envelope = await Effect.runPromise(
        prepareEpochEnvelope({
          context: {
            genesis,
            epoch: ok(Bytes.epochNumber(0)),
            sender: ownerDeviceId,
            recipient: ok(Bytes.deviceId(unhex(prepRes.data.deviceId))),
          },
          key: epoch0Key,
          signer: owner.ledgerSigner,
          ledger: () => Effect.succeed(currentView()),
        })
      );
      await cloudPort.mailboxCall('put', {
        workspaceId,
        credential: ownerCredential,
        id: `0000${randomBytes(14).toString('hex')}`,
        frameHex: hex(envelope),
      });

      const actRes = await udsRequest(run, '/e2ee/pairing', {
        method: 'POST',
        body: {
          version: 2,
          type: 'activate',
          machineId: ownerMachineId,
          accountId,
          workspaceId,
          genesisHash,
          approverDeviceId: context.approverDeviceId,
          approverSigningPublicKey: context.approverSigningPublicKey,
          checkpointPosition: context.checkpointPosition,
          checkpointHash: context.checkpointHash,
          pairingSessionId: context.pairingSessionId,
          machineDeviceId: prepRes.data.deviceId,
        },
      });
      assert.equal(actRes.status, 200, actRes.raw);

      await waitFor(
        async () => {
          const snap: any = await daemon.doctorSnapshot();
          const ws = snap?.e2ee?.workspaces?.find((w: any) => w.workspaceId === workspaceId);
          return ws?.state === 'unlocked' && ws.allowsWrites && !ws.sealingHeld ? snap : null;
        },
        20_000,
        100,
        'Rust daemon unlocked'
      );

      // Register local project + scripted-acp config + machine ownerUserId in Meta.
      const repoDir = createGitFixtureRepo(sandbox.root);
      const projRes = await udsRequest(run, '/project-control', {
        method: 'POST',
        body: {
          type: 'local-project/add',
          machineId: ownerMachineId,
          rootPath: repoDir,
          workspace: workspaceId,
        },
      });
      assert.equal(projRes.status, 200, projRes.raw);
      const localProjectId = projRes.data?.result?.localProjectId as string;
      assert.ok(localProjectId);

      const cfgId = `cfg-sched-${rng.hex(4)}`;
      const dpSetup = new DataPlaneTestClient(run.dataPlaneSocketPath, run.token);
      await dpSetup.connect();
      try {
        const mfRoom = {
          scope: 'flock-doc' as const,
          flockDocId: `${workspaceId}:mf:${ownerMachineId}`,
        };
        const mfPeer = `mf-${rng.hex(4)}`;
        await dpSetup.join(workspaceId, mfPeer, mfRoom);
        const mfFlock = new Flock(mfPeer);
        mfFlock.set(['agentConfig', cfgId], {
          id: cfgId,
          machineId: ownerMachineId,
          cliType: 'custom',
          agentType: 'scripted-acp',
          name: 'Scripted ACP Sched',
          description: 'Scripted ACP for schedule tests',
          env: {},
          customAcp: { command: acpBin, args: [] },
        });
        dpSetup.sendUpdate(workspaceId, mfPeer, mfRoom, {
          kind: 'flock-json',
          bundle: mfFlock.exportJson(),
        });

        const metaPeer = `meta-${rng.hex(4)}`;
        const metaSnap = await dpSetup.join(workspaceId, metaPeer, { scope: 'meta' });
        const metaFlock = new Flock(metaPeer);
        if (metaSnap.payload?.bundle) metaFlock.importJson(metaSnap.payload.bundle);
        const machineKey = `machine-${ownerMachineId}`;
        metaFlock.set(['e', machineKey], true);
        metaFlock.set(['m', machineKey, 'ownerUserId'], accountId);
        metaFlock.set(['m', machineKey, 'hostType'], 'user');
        dpSetup.sendUpdate(
          workspaceId,
          metaPeer,
          { scope: 'meta' },
          {
            kind: 'flock-json',
            bundle: metaFlock.exportJson(),
          }
        );

        await waitFor(
          async () => {
            const m = await dpSetup.join(workspaceId, `chk-meta-${rng.hex(3)}`, { scope: 'meta' });
            const f = new Flock('chk-meta');
            if (m.payload?.bundle) f.importJson(m.payload.bundle);
            const cfgSnap = await dpSetup.join(workspaceId, `chk-mf-${rng.hex(3)}`, mfRoom);
            const cf = new Flock('chk-mf');
            if (cfgSnap.payload?.bundle) cf.importJson(cfgSnap.payload.bundle);
            return f.get(['m', machineKey, 'ownerUserId']) === accountId &&
              cf.get(['agentConfig', cfgId])?.id === cfgId
              ? true
              : null;
          },
          10_000,
          100,
          'meta + mf initialized'
        );
      } finally {
        await dpSetup.close();
      }

      const fetchToken = async () =>
        convex('action', 'e2eeContent:contentStreamsToken', {
          workspaceId,
          credential: ownerCredential,
        });

      const withStreamsE2ee = async (
        resource: string,
        model: 'loro' | 'flock',
        roomIdObj: any,
        runWithConfig: (config: any) => Promise<void>
      ) => {
        const namespace = `lody-e2ee:${genesisHash}`;
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const binding = yield* makeStreamsUpdateBinding({
                genesis,
                resource,
                model,
                writeEpoch: 0,
                signer: owner.ledgerSigner,
                ledger: () => Effect.succeed(currentView()),
                readEpochKey: (ep: number) =>
                  ep === 0
                    ? Effect.succeed(ok(Bytes.epochKey(epoch0Bytes)))
                    : Effect.fail(new Error(`bad epoch ${ep}`)),
              });
              yield* Effect.promise(() =>
                runWithConfig({
                  readPolicy: 'encrypted-only' as const,
                  writePolicy: 'encrypt' as const,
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
                })
              );
            })
          )
        );
      };

      const publishEncryptedScheduleDoc = async (
        scheduleId: string,
        mutate: (doc: LoroDoc) => void
      ) => {
        const { token, gatewayBaseUrl } = await fetchToken();
        const docId = `schedule-${scheduleId}`;
        const streamUrl = createLoroStreamUrl({
          baseUrl: gatewayBaseUrl,
          bucketId: 'lody-ec',
          streamId: getLoroScheduleStreamId(workspaceId, scheduleId),
        });
        await fetch(streamUrl, {
          method: 'PUT',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' },
        });
        const doc = new LoroDoc();
        await withStreamsE2ee(`doc:${docId}`, 'loro', { kind: 'doc', docId }, async (config) => {
          const writer = new LoroStreamsCrdt({
            streamUrl,
            adapter: createLoroDocAdapter(doc),
            auth: token,
            e2ee: config,
          });
          const j = await writer.join();
          assert.ok(j.ok, `schedule doc join failed: ${JSON.stringify(j)}`);
          try {
            mutate(doc);
            doc.commit();
            const s = await writer.sync();
            assert.ok(s.ok, `schedule doc sync failed: ${JSON.stringify(s)}`);
          } finally {
            await writer.close?.();
          }
        });
      };

      const publishEncryptedSrFlock = async (mutate: (flock: Flock) => void) => {
        const { token, gatewayBaseUrl } = await fetchToken();
        const flockDocId = getScheduleRegistryFlockDocId(workspaceId);
        const streamUrl = createLoroStreamUrl({
          baseUrl: gatewayBaseUrl,
          bucketId: 'lody-ec',
          streamId: flockDocId,
        });
        await fetch(streamUrl, {
          method: 'PUT',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' },
        });
        const flock = new Flock(`ts-sr-${rng.hex(4)}`);
        await withStreamsE2ee(
          `flock:${flockDocId}`,
          'flock',
          { kind: 'flock', flockDocId },
          async (config) => {
            const writer = new FlockStreamsCrdt({
              streamUrl,
              adapter: createFlockAdapter(flock),
              auth: token,
              e2ee: config,
            });
            const j = await writer.join();
            assert.ok(j.ok, `sr flock join failed: ${JSON.stringify(j)}`);
            try {
              mutate(flock);
              flock.commit();
              const s = await writer.sync();
              assert.ok(s.ok, `sr flock sync failed: ${JSON.stringify(s)}`);
            } finally {
              await writer.close?.();
            }
          }
        );
      };

      const now = Date.now();
      const baseDef = (
        scheduleId: string,
        opts: {
          enabled?: boolean;
          epoch?: number;
          trigger?: any;
          destination?: any;
        } = {}
      ): ScheduleDocument['definition'] => ({
        scheduleId,
        title: `E2EE ${scheduleId}`,
        ownerId: accountId,
        machineId: ownerMachineId,
        enabled: opts.enabled ?? true,
        activationId: `act_${scheduleId}`,
        activeFrom: now - 60_000,
        trigger: opts.trigger ?? { kind: 'once', at: new Date(now - 5_000).toISOString() },
        misfirePolicy: { kind: 'run_once' },
        overlapPolicy: 'queue_one',
        agent: { agentConfigId: cfgId },
        project: { kind: 'local', localProjectId },
        destination: opts.destination ?? { kind: 'own_session', epoch: opts.epoch ?? 1 },
        retryPolicy: { dispatchMaxAttempts: 5, dispatchMaxAgeMs: 3_600_000 },
        createdAt: now - 60_000,
        updatedAt: now - 60_000,
        createdBy: accountId,
      });

      const lastRecord = records.at(-1)!;
      const lastPos = records.length - 1;
      const srRows: Array<[string[], any]> = [];

      // N1: Unsigned / legacy declaration (no e2eeIntent)
      const sUnsigned = `sched_unsigned_${rng.hex(3)}`;
      const docN1: ScheduleDocument = {
        definition: baseDef(sUnsigned),
        prompt: `[SCRIPTED:REPLY:LEAK_${sUnsigned}]`,
        timeline: [],
      };
      await publishEncryptedScheduleDoc(sUnsigned, (d) => {
        writeScheduleDocumentIntoLoroDoc(d, docN1);
        recordScheduleAuthorization(d, docN1); // NO e2eeIntent!
      });
      srRows.push([scheduleRegistryKeys.schedule(sUnsigned), buildScheduleRegistryRow(docN1)]);

      // N2: Wrong signer device (intruder device not in ledger / different signer)
      const sBadSigner = `sched_badsigner_${rng.hex(3)}`;
      const docN2: ScheduleDocument = {
        definition: baseDef(sBadSigner),
        prompt: `[SCRIPTED:REPLY:LEAK_${sBadSigner}]`,
        timeline: [],
      };
      const badIntent = await signTsScheduleDeclaration({
        genesis,
        workspaceId,
        document: docN2,
        ledgerPosition: lastPos,
        ledgerHead: lastRecord,
        signerDeviceId: intruder.deviceId,
        ledgerSigner: intruder.ledgerSigner,
      });
      await publishEncryptedScheduleDoc(sBadSigner, (d) => {
        writeScheduleDocumentIntoLoroDoc(d, docN2);
        recordScheduleAuthorization(d, docN2, undefined, badIntent);
      });
      srRows.push([scheduleRegistryKeys.schedule(sBadSigner), buildScheduleRegistryRow(docN2)]);

      // N3: Post-signing prompt mutation (old valid signature over unmutated prompt, :sr points to mutated fp)
      const sMutated = `sched_mutated_${rng.hex(3)}`;
      const docN3Orig: ScheduleDocument = {
        definition: baseDef(sMutated),
        prompt: `[SCRIPTED:REPLY:ORIG_${sMutated}]`,
        timeline: [],
      };
      const origIntent = await signTsScheduleDeclaration({
        genesis,
        workspaceId,
        document: docN3Orig,
        ledgerPosition: lastPos,
        ledgerHead: lastRecord,
        signerDeviceId: owner.deviceId,
        ledgerSigner: owner.ledgerSigner,
      });
      const docN3Mutated: ScheduleDocument = {
        ...docN3Orig,
        prompt: `[SCRIPTED:REPLY:MUTATED_${sMutated}]`,
      };
      await publishEncryptedScheduleDoc(sMutated, (d) => {
        writeScheduleDocumentIntoLoroDoc(d, docN3Orig);
        recordScheduleAuthorization(d, docN3Orig, undefined, origIntent);
        const pt = d.getText('prompt') as LoroText;
        pt.delete(0, pt.length);
        pt.insert(0, docN3Mutated.prompt);
      });
      srRows.push([
        scheduleRegistryKeys.schedule(sMutated),
        buildScheduleRegistryRow(docN3Mutated),
      ]);

      // N4: Disabled manual run WITHOUT 'manual' declaration (valid 'definition' only)
      const sManualUnsigned = `sched_man_unsigned_${rng.hex(3)}`;
      const manBadReqId = `mreq_bad_${rng.hex(4)}`;
      const docN4: ScheduleDocument = {
        definition: baseDef(sManualUnsigned, {
          enabled: false,
          trigger: { kind: 'cron', expression: '0 9 * * *', timeZone: 'UTC' },
        }),
        prompt: `[SCRIPTED:REPLY:LEAK_${sManualUnsigned}]`,
        timeline: [],
      };
      const defIntentN4 = await signTsScheduleDeclaration({
        genesis,
        workspaceId,
        document: docN4,
        ledgerPosition: lastPos,
        ledgerHead: lastRecord,
        signerDeviceId: owner.deviceId,
        ledgerSigner: owner.ledgerSigner,
      });
      await publishEncryptedScheduleDoc(sManualUnsigned, (d) => {
        writeScheduleDocumentIntoLoroDoc(d, docN4);
        recordScheduleAuthorization(d, docN4, undefined, defIntentN4);
      });
      srRows.push([
        scheduleRegistryKeys.schedule(sManualUnsigned),
        buildScheduleRegistryRow(docN4),
      ]);
      srRows.push([
        scheduleRegistryKeys.manual(sManualUnsigned, manBadReqId),
        {
          manualRunId: manBadReqId,
          scheduleId: sManualUnsigned,
          activationId: docN4.definition.activationId,
          actorId: accountId,
          requestedAt: now - 1_000,
        },
      ]);

      // P1: Positive due execution (`enabled: true`, signed `definition`)
      const sValidDue = `sched_due_ok_${rng.hex(3)}`;
      const dueReply = `E2EE_DUE_OK_${rng.hex(4)}_${canaries.promptText}`;
      const docP1: ScheduleDocument = {
        definition: baseDef(sValidDue),
        prompt: `[SCRIPTED:REPLY:${dueReply}]`,
        timeline: [],
      };
      const fpDue = scheduleDefinitionFingerprint(docP1);
      const p1Intent = await signTsScheduleDeclaration({
        genesis,
        workspaceId,
        document: docP1,
        ledgerPosition: lastPos,
        ledgerHead: lastRecord,
        signerDeviceId: owner.deviceId,
        ledgerSigner: owner.ledgerSigner,
      });
      await publishEncryptedScheduleDoc(sValidDue, (d) => {
        writeScheduleDocumentIntoLoroDoc(d, docP1);
        recordScheduleAuthorization(d, docP1, undefined, p1Intent);
      });
      srRows.push([scheduleRegistryKeys.schedule(sValidDue), buildScheduleRegistryRow(docP1)]);

      // P2: Positive disabled manual run (`enabled: false`, signed `definition` + signed `manual`)
      const sValidMan = `sched_man_ok_${rng.hex(3)}`;
      const manOkReqId = `mreq_ok_${rng.hex(4)}`;
      const manOkKey = manualScheduleRunKey(sValidMan, manOkReqId);
      const manReply = `E2EE_MANUAL_OK_${rng.hex(4)}`;
      const docP2: ScheduleDocument = {
        definition: baseDef(sValidMan, {
          enabled: false,
          trigger: { kind: 'cron', expression: '0 9 * * *', timeZone: 'UTC' },
        }),
        prompt: `[SCRIPTED:REPLY:${manReply}]`,
        timeline: [],
      };
      const fpMan = scheduleDefinitionFingerprint(docP2);
      const p2DefIntent = await signTsScheduleDeclaration({
        genesis,
        workspaceId,
        document: docP2,
        ledgerPosition: lastPos,
        ledgerHead: lastRecord,
        signerDeviceId: owner.deviceId,
        ledgerSigner: owner.ledgerSigner,
      });
      const p2ManIntent = await signTsScheduleDeclaration({
        genesis,
        workspaceId,
        document: docP2,
        manualRunKey: manOkKey,
        ledgerPosition: lastPos,
        ledgerHead: lastRecord,
        signerDeviceId: owner.deviceId,
        ledgerSigner: owner.ledgerSigner,
      });
      await publishEncryptedScheduleDoc(sValidMan, (d) => {
        writeScheduleDocumentIntoLoroDoc(d, docP2);
        recordScheduleAuthorization(d, docP2, undefined, p2DefIntent);
        recordScheduleAuthorization(d, docP2, manOkKey, p2ManIntent);
      });
      srRows.push([scheduleRegistryKeys.schedule(sValidMan), buildScheduleRegistryRow(docP2)]);
      srRows.push([
        scheduleRegistryKeys.manual(sValidMan, manOkReqId),
        {
          manualRunId: manOkReqId,
          scheduleId: sValidMan,
          activationId: docP2.definition.activationId,
          actorId: accountId,
          requestedAt: now - 1_000,
        },
      ]);

      // Publish all schedule registry entries atomically into encrypted `{ws}:sr`.
      await publishEncryptedSrFlock((flock) => {
        for (const [k, v] of srRows) {
          flock.set(k, v);
        }
      });

      // Verify positive due session (P1) and positive manual session (P2) both execute & finish.
      const dueSessionId = scheduleOwnSessionId(sValidDue, 1);
      const manSessionId = scheduleOwnSessionId(sValidMan, 1);
      const dpVerify = new DataPlaneTestClient(run.dataPlaneSocketPath, run.token);
      await dpVerify.connect();
      try {
        await dpVerify.join(workspaceId, 'chk-due', {
          scope: 'doc',
          docId: `session-${dueSessionId}`,
        });
        await dpVerify.join(workspaceId, 'chk-man', {
          scope: 'doc',
          docId: `session-${manSessionId}`,
        });
        const extractSessionHistory = (docId: string): any[] => {
          const merged = new LoroDoc();
          for (const m of dpVerify.messages) {
            if (
              (m.type === 'update' || m.type === 'joined') &&
              m.room?.scope === 'doc' &&
              m.room?.docId === docId &&
              m.payload?.kind === 'doc-update' &&
              typeof m.payload?.dataBase64 === 'string'
            ) {
              merged.import(Buffer.from(m.payload.dataBase64, 'base64'));
            }
          }
          return ((merged.toJSON() as any)?.history ?? []) as any[];
        };
        const checkSessionFinished = async (sid: string, expectedReply: string) => {
          const docId = `session-${sid}`;
          let history = extractSessionHistory(docId);
          if (history.length === 0) {
            const snap = await dpVerify.join(workspaceId, `chk-poll-${rng.hex(3)}`, {
              scope: 'doc',
              docId,
            });
            if (snap.payload?.dataBase64) {
              const d = new LoroDoc();
              d.import(Buffer.from(snap.payload.dataBase64, 'base64'));
              history = ((d.toJSON() as any)?.history ?? []) as any[];
            }
          }
          const userTurn = history.find((h) => h?.role === 'user');
          const assistantTurn = history.find(
            (h) => h?.role === 'assistant' && h?.finished === true
          );
          if (!userTurn || !assistantTurn) return null;
          const text = JSON.stringify(assistantTurn);
          if (!text.includes(expectedReply)) return null;
          return { userTurn, assistantTurn };
        };

        const p1Outcome = await waitFor(
          () => checkSessionFinished(dueSessionId, dueReply),
          45_000,
          200,
          `P1 due schedule ${sValidDue} finished`
        );
        assert.equal(p1Outcome.userTurn.scheduleRun?.definitionFingerprint, fpDue);
        assert.equal(p1Outcome.userTurn.scheduleRun?.scheduleId, sValidDue);

        const p2Outcome = await waitFor(
          () => checkSessionFinished(manSessionId, manReply),
          45_000,
          150,
          `P2 manual schedule ${sValidMan} finished`
        );
        assert.equal(p2Outcome.userTurn.scheduleRun?.definitionFingerprint, fpMan);
        assert.equal(p2Outcome.userTurn.scheduleRun?.manualRunKey, manOkKey);

        // Wait until every negative schedule has been evaluated & blocked in schedule_runs SQLite ledger,
        // and confirm none of their destination sessions ever received any turns.
        const ledgerDbPath = join(daemonDataDir, 'schedules.sqlite');
        await waitFor(
          async () => {
            if (!existsSync(ledgerDbPath)) return null;
            const dbRead = new DatabaseSync(ledgerDbPath, { open: true, readOnly: true });
            try {
              for (const negId of [sUnsigned, sBadSigner, sMutated, sManualUnsigned]) {
                const row = dbRead
                  .prepare(
                    'SELECT state, payload FROM schedule_runs WHERE workspace_id = ? AND schedule_id = ?'
                  )
                  .get(workspaceId, negId) as { state: string; payload: string } | undefined;
                if (!row) return null;
                const payload = JSON.parse(row.payload);
                if (
                  row.state !== 'retry_wait' ||
                  payload.errorCode !== 'E2EE_SCHEDULE_NOT_AUTHORIZED'
                ) {
                  return null;
                }
              }
              return true;
            } finally {
              dbRead.close();
            }
          },
          20_000,
          150,
          'All N1..N4 negative runs recorded as retry_wait + E2EE_SCHEDULE_NOT_AUTHORIZED'
        );

        for (const negId of [sUnsigned, sBadSigner, sMutated, sManualUnsigned]) {
          const negSid = scheduleOwnSessionId(negId, 1);
          const snap = await dpVerify.join(workspaceId, `chk-neg-${rng.hex(3)}`, {
            scope: 'doc',
            docId: `session-${negSid}`,
          });
          if (snap.payload?.dataBase64) {
            const d = new LoroDoc();
            d.import(Buffer.from(snap.payload.dataBase64, 'base64'));
            const history: any[] = (d.toJSON() as any)?.history ?? [];
            assert.equal(
              history.length,
              0,
              `Unauthorized schedule ${negId} must never materialize or dispatch any turn`
            );
          }
        }
      } catch (err) {
        const diag: Record<string, unknown> = {};
        try {
          diag.doctor = await daemon.doctorSnapshot();
        } catch (e) {
          diag.doctorErr = String(e);
        }
        const ledgerDbPath = join(daemonDataDir, 'schedules.sqlite');
        if (existsSync(ledgerDbPath)) {
          const dbRead = new DatabaseSync(ledgerDbPath, { open: true, readOnly: true });
          try {
            diag.ledgerRuns = dbRead
              .prepare('SELECT schedule_id, state, payload FROM schedule_runs')
              .all();
          } finally {
            dbRead.close();
          }
        }
        const logDir = join(daemonDataDir, 'logs');
        if (existsSync(logDir)) {
          diag.logs = Object.fromEntries(
            readdirSync(logDir).map((f) => [f, readFileSync(join(logDir, f), 'utf8').slice(-4000)])
          );
        }
        console.error('E2EE_SCHED_DIAG:', JSON.stringify(diag, null, 2));
        throw err;
      } finally {
        await dpVerify.close();
      }

      // Assert zero plaintext / canary leaks on wire and disk.
      assert.equal(cloud.getViolations().length, 0, JSON.stringify(cloud.getViolations()));
      for (const dir of [join(sandbox.root, 'riverrun'), fakeCloudDir]) {
        const hits = await scanDirectoryForCanaries(dir, canaries);
        assert.equal(hits.length, 0, `Canary leak in ${dir}: ${JSON.stringify(hits)}`);
      }
    } finally {
      await sandbox.close();
    }
  }
);
