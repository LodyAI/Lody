import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { register } from '../../cli/node_modules/tsx/dist/esm/api/index.mjs';
import {
  StreamsCrdt,
  createLoroDocAdapter,
} from '../../cli/node_modules/@loro-dev/streams-crdt/dist/loro.js';
import { LoroDoc } from '../../cli/node_modules/loro-crdt/nodejs/index.js';
import { startDevServer } from '../../cli/node_modules/@loro-dev/sqlite-riverrun/dist/index.mjs';
import { Effect, Result } from '../../cli/node_modules/effect/dist/index.js';
import { makeNodeE2eeCustody } from '../../../packages/e2ee-core/src/adapters/node-custody/index.ts';
import {
  accountUserId,
  Bytes,
  extendLedger,
  hashRecordBytes,
  prepareEpochEnvelope,
  verifyLedger,
} from '../../../packages/e2ee-core/src/protocol/index.ts';
import {
  ENCRYPTED_ATTACHMENT_CHUNK_BYTES,
  encryptedAttachmentPath,
  readEncryptedAttachment,
} from '../../../packages/shared/src/encrypted-attachment.ts';
import { getSessionFileDownloadApiPath } from '../../../packages/shared/src/session-file.ts';
import type { SessionId, WorkspaceId } from '../../../packages/shared/src/ids.ts';
import {
  createLoroStreamUrl,
  getLoroStreamIdForDocId,
} from '../../../packages/shared/src/loro-streams-routing.ts';
import { startFakeE2eeCloud } from './fake-e2ee-cloud.mts';

register({ tsconfig: fileURLToPath(new URL('../../cli/tsconfig.json', import.meta.url)) });
const [
  { createCloudE2eePort },
  {
    activateCliE2eeWorkspaceLegacy,
    openCliE2eeWorkspaceLegacy,
    prepareCliE2eeMachineLegacy,
    validateCliE2eePairingIntentLegacy,
  },
  { getLogger },
  { SessionAttachmentTransfer },
  { makeDesktopLocalPairing },
  { prepareLedgerCommand, signGenesisRecord, signLedgerRecord },
] = await Promise.all([
  import('../../cli/src/lib/cloud-cli-port.ts'),
  import('../../cli/src/lib/e2ee/workspace-legacy.ts'),
  import('../../cli/src/utils/logger.ts'),
  import('../../cli/src/lib/session-attachment-transfer.ts'),
  import('../../electron/src/main/services/e2ee-local-pairing.mts'),
  import('../../cli/tests/e2ee-ledger-v2.ts'),
]);

const hex = (value: Uint8Array) => Buffer.from(value).toString('hex');
const ok = Result.getOrThrow;
const keyring = async () => {
  throw new Error('synthetic unavailable OS keyring');
};

test(
  'desktop v2 pairing admits a real CLI writer with zero plaintext canary hits',
  { timeout: 30_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'lody-e2ee-ts-baseline-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const previousDataDir = process.env.LODY_DATA_DIR;
    process.env.LODY_DATA_DIR = join(directory, 'profile');
    t.after(() => {
      if (previousDataDir === undefined) delete process.env.LODY_DATA_DIR;
      else process.env.LODY_DATA_DIR = previousDataDir;
    });

    const accountId = 'j63w8m5s0vf2p4hk91rzaytd7c6nq3gx';
    const workspaceId = 'baseline-workspace' as WorkspaceId;
    const machineId = 'baseline-machine';
    const cliToken = 'synthetic-baseline-token';
    const streams = await startDevServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: join(directory, 'riverrun.sqlite'),
      protocol: 'http1',
    });
    t.after(() => streams.close());
    const bucket = await fetch(`${streams.baseUrl}/ds/lody-ec`, { method: 'PUT' });
    assert.ok(bucket.ok);
    await bucket.arrayBuffer();
    const cloud = await startFakeE2eeCloud({
      directory,
      workspaceId,
      userId: accountId,
      cliToken,
      durableStreamsUpstreamUrl: streams.baseUrl,
    });
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE records(position INTEGER PRIMARY KEY, record BLOB NOT NULL)');
    let host: Awaited<ReturnType<typeof openCliE2eeWorkspaceLegacy>> | undefined;
    const canary = 'baseline private turn: café / 🐤 - 63e467d1';
    cloud.registerCanary('turn-text', canary);
    const cloudPort = createCloudE2eePort({
      authBaseUrl: cloud.baseUrl,
      authSiteUrl: cloud.baseUrl,
      token: cliToken,
      logger: getLogger('e2ee-baseline'),
    });
    const convex = async (kind: string, path: string, args: unknown) => {
      const response = await fetch(`${cloud.baseUrl}/api/${kind}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path, args: [args], format: 'convex_encoded_json' }),
      });
      const result = await response.json();
      assert.equal(response.status, 200, JSON.stringify(result));
      assert.equal(result.status, 'success');
      return result.value;
    };

    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const wrappingKey = randomBytes(32);
            const custody = yield* makeNodeE2eeCustody({
              directory: join(directory, 'desktop'),
              wrapper: {
                protection: 'os-keystore',
                wrap: async (value) => {
                  const nonce = randomBytes(12);
                  const cipher = createCipheriv('aes-256-gcm', wrappingKey, nonce);
                  return Buffer.concat([
                    nonce,
                    cipher.update(value),
                    cipher.final(),
                    cipher.getAuthTag(),
                  ]);
                },
                unwrap: async (value) => {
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
                    ]).toString(),
                    shouldReEncrypt: false,
                  };
                },
              },
            });
            const prepared = yield* custody.prepareDevice();
            const membershipId = ok(Bytes.membershipId(randomBytes(16)));
            const userId = ok(accountUserId(accountId));
            const key = ok(Bytes.epochKey(randomBytes(32)));
            const { genesis, record: genesisRecord } = yield* signGenesisRecord({
              signer: prepared,
              initialKey: key,
              membershipId,
              userId,
            });
            const owner = yield* custody.retainDevice(genesis, prepared);
            const { credential, credentialHash } = yield* custody.prepareDeviceCredential(
              genesis,
              owner.deviceId
            );
            const genesisHash = hex(genesis.toBytes());
            const created = yield* Effect.promise(() =>
              convex('action', 'e2eeWorkspaces:create', {
                accountId,
                name: 'Baseline',
                slug: 'baseline',
                requestId: 'baseline-create',
                developerMode: true,
                genesisRecordHex: hex(genesisRecord),
                deviceCredentialHash: credentialHash,
              })
            );
            assert.equal(created.genesisHash, genesisHash);
            const store = db.prepare('INSERT INTO records VALUES(?,?)');
            store.run(0, genesisRecord);
            const genesisHead = hashRecordBytes(genesisRecord);
            let view = ok(
              verifyLedger({
                anchor: genesis,
                records: [genesisRecord],
                checkpoint: { head: genesisHead, length: 1 },
              })
            );
            const append = async (request: { recordHex: string; requestId: string }) => {
              const record = Buffer.from(request.recordHex, 'hex');
              const committed = await convex('action', 'e2eeWorkspaces:appendRecord', {
                workspaceId,
                ...request,
              });
              assert.equal(committed.status, 'committed');
              const length = view.length + 1;
              view = ok(extendLedger(view, [record], { head: hashRecordBytes(record), length }));
              store.run(length - 1, record);
            };
            const declare = yield* signLedgerRecord(
              ok(
                prepareLedgerCommand(view, owner.publicKey, {
                  _tag: 'DeclareCapabilities',
                  capabilities: [1, 2],
                })
              ),
              owner
            );
            yield* Effect.promise(() =>
              append({ requestId: 'baseline-capabilities', recordHex: hex(declare) })
            );

            const desktop = makeDesktopLocalPairing({
              db,
              workspaceId,
              genesis,
              signer: owner,
              ledgerSigner: owner.ledgerSigner,
              current: () => Effect.succeed(view),
            });
            const context = yield* desktop.context();
            const material = yield* Effect.promise(() =>
              prepareCliE2eeMachineLegacy({ ...context, accountId, machineId, keyring })
            );
            assert.ok(!('superseded' in material));
            assert.equal(
              (yield* desktop.stage({ ok: true, type: 'prepare', machineId, ...material }))
                .admitted,
              false
            );
            const admission = yield* desktop.approve(context.pairingSessionId);
            assert.ok(admission);
            yield* Effect.promise(() => append(admission));
            const confirmed = yield* desktop.confirmed(context.pairingSessionId);
            const envelope = yield* prepareEpochEnvelope({
              context: {
                genesis,
                epoch: ok(Bytes.epochNumber(0)),
                sender: ok(Bytes.deviceId(owner.deviceId)),
                recipient: ok(Bytes.deviceId(Buffer.from(material.deviceId, 'hex'))),
              },
              key,
              signer: owner.ledgerSigner,
              ledger: () => Effect.succeed(view),
            });
            yield* Effect.promise(() =>
              cloudPort.mailboxCall('put', {
                workspaceId,
                credential,
                id: '11'.repeat(16),
                frameHex: hex(envelope),
              })
            );
            const options = {
              workspaceId,
              genesisHash,
              ...confirmed,
              accountId,
              machineId,
              expectedDeviceId: material.deviceId,
              remotePairing: false,
              keyring,
              cloud: cloudPort,
              onUnavailable: () => undefined,
            };
            yield* Effect.promise(() =>
              validateCliE2eePairingIntentLegacy({ ...options, deviceId: material.deviceId })
            );
            yield* Effect.promise(() => activateCliE2eeWorkspaceLegacy(options));
            host = yield* Effect.promise(() => openCliE2eeWorkspaceLegacy(options));
            yield* Effect.promise(() => host!.refresh());
            assert.equal((yield* Effect.promise(() => host!.status())).hasCurrentKey, true);
            const installed = yield* Effect.promise(() =>
              convex('query', 'e2eeMailbox:status', {
                workspaceId,
                credential,
                slot: { genesis: genesisHash, epoch: 0, recipient: material.deviceId },
              })
            );
            assert.equal(installed.status, 'InstallationReported');

            if (host.content.mode !== 'protected') throw new Error('expected protected content');
            const docId = 'baseline-turn';
            const room = host.content.resolve({ kind: 'doc', docId });
            if (room.mode !== 'protected') throw new Error('expected protected room');
            const tokens = yield* host.tokens.createTokenProvider({ workspaceId });
            const token = yield* tokens.getToken();
            const bucketId = host.bucketId();
            assert.equal(bucketId, 'lody-ec');
            const url = createLoroStreamUrl({
              baseUrl: tokens.getGatewayBaseUrl(),
              bucketId,
              streamId: getLoroStreamIdForDocId(workspaceId, docId),
            });
            const headers = {
              authorization: `Bearer ${token}`,
              'content-type': 'application/octet-stream',
            };
            const streamCreated = yield* Effect.promise(() =>
              fetch(url, { method: 'PUT', headers })
            );
            assert.ok(streamCreated.ok);
            yield* Effect.promise(() => streamCreated.arrayBuffer());
            yield* Effect.promise(async () => {
              const local = new LoroDoc();
              const remote = new LoroDoc();
              const transport = (doc: LoroDoc) =>
                new StreamsCrdt({
                  streamUrl: url,
                  adapter: createLoroDocAdapter(doc),
                  auth: token,
                  e2ee: room.config,
                });
              const writer = transport(local);
              const reader = transport(remote);
              try {
                local.getText('turn').insert(0, canary);
                local.commit();
                const appended = await writer.appendWriteOnly();
                assert.ok(appended.ok, JSON.stringify(appended));
                const synced = await reader.sync();
                assert.ok(synced.ok, JSON.stringify(synced));
                assert.equal(remote.getText('turn').toString(), canary);

                cloud.tamperNextCiphertext(new URL(url).pathname);
                local.getText('turn').insert(0, 'should never arrive: ');
                local.commit();
                const tampered = await writer.appendWriteOnly();
                assert.ok(tampered.ok, JSON.stringify(tampered));
                assert.equal((await reader.sync()).ok, false);
                assert.equal(remote.getText('turn').toString(), canary);
              } finally {
                await Promise.all([writer.close(), reader.close()]);
                local.free();
                remote.free();
              }
            });
            const plaintext = new TextEncoder().encode(canary);
            yield* Effect.promise(async () => {
              const sessionId = 'baseline-turn' as SessionId;
              const source = Buffer.alloc(ENCRYPTED_ATTACHMENT_CHUNK_BYTES + plaintext.length);
              source.set(plaintext, 0);
              source.set(plaintext, ENCRYPTED_ATTACHMENT_CHUNK_BYTES);
              const fileName = `${canary}.txt`;
              const absolutePath = join(directory, 'attachment.txt');
              await writeFile(absolutePath, source);
              const token = await host!.attachmentToken();
              const relay = new SessionAttachmentTransfer(cliToken, cloud.baseUrl, {
                token: () => Promise.resolve(token),
              });
              const file = await relay.uploadValidatedSessionFile({
                workspaceId,
                sessionId,
                file: {
                  absolutePath,
                  fileName,
                  mimeType: 'text/plain',
                  textPreview: false,
                  sizeBytes: source.length,
                  sha256: createHash('sha256').update(source).digest('hex'),
                },
              });
              assert.ok(file.encryption);
              assert.equal(file.encryption.parts.length, 2);
              const chunks = [];
              for await (const chunk of readEncryptedAttachment({
                workspaceId,
                sessionId,
                encryption: file.encryption,
                fetchPart: (fileId) =>
                  fetch(
                    new URL(
                      encryptedAttachmentPath(
                        getSessionFileDownloadApiPath(workspaceId, sessionId, fileId)
                      ),
                      cloud.baseUrl
                    ),
                    { headers: { authorization: `Bearer ${token}` } }
                  ),
              }))
                chunks.push(chunk);
              assert.deepEqual(Buffer.concat(chunks), source);
            });

            assert.equal(
              (yield* Effect.promise(() => fetch(url, { method: 'HEAD', headers }))).status,
              200
            );
            cloud.setClockOffsetMs(301_000);
            assert.equal(
              (yield* Effect.promise(() => fetch(url, { method: 'HEAD', headers }))).status,
              401
            );
          })
        )
      );
      assert.deepEqual(cloud.getViolations(), []);
      t.diagnostic('Wire Canary positive journey: 0 violations');

      const probe = await fetch(`${cloud.baseUrl}/plaintext-probe`, {
        method: 'POST',
        body: canary,
      });
      assert.equal(probe.status, 404);
      assert.deepEqual(cloud.getViolations(), [
        {
          label: 'turn-text',
          route: '/plaintext-probe',
          surface: 'body',
          encoding: 'raw',
          offset: 0,
        },
      ]);
    } finally {
      try {
        await host?.close();
      } finally {
        db.close();
        await cloud.close();
      }
    }
  }
);

test(
  'wire audit detects encoded HTTP and Convex WebSocket canaries',
  { timeout: 10_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'lody-e2ee-audit-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const cloud = await startFakeE2eeCloud({
      directory,
      workspaceId: 'audit',
      userId: 'audit',
      cliToken: 'fixture',
      now: () => 1_000,
    });
    try {
      const text = 'wire probe: café 🐤';
      const registration = await fetch(`${cloud.baseUrl}/__audit/canaries`, {
        method: 'POST',
        body: JSON.stringify({ label: 'probe', text }),
      });
      assert.equal(registration.status, 201);
      assert.deepEqual(cloud.getViolations(), []);
      cloud.setClockOffsetMs(25);
      cloud.failOnce('/api/time', 503);
      const rejected = await fetch(`${cloud.baseUrl}/api/time?q=${encodeURIComponent(text)}`, {
        headers: { 'x-probe': Buffer.from(text).toString('base64') },
      });
      assert.equal(rejected.status, 503);
      await rejected.arrayBuffer();
      const afterRetry = await fetch(`${cloud.baseUrl}/api/time`);
      assert.equal((await afterRetry.json()).now, 1_025);

      const ws = new WebSocket(`${cloud.baseUrl.replace('http:', 'ws:')}/api/1.0.0/sync`);
      try {
        await once(ws, 'open');
        const receipt = once(ws, 'message');
        ws.send(JSON.stringify({ type: 'Authenticate', baseVersion: 0, value: text }));
        await receipt;
      } finally {
        ws.close();
      }
      const response = await fetch(`${cloud.baseUrl}/__audit/violations`);
      assert.deepEqual(await response.json(), cloud.getViolations());
      assert.deepEqual(
        cloud.getViolations().map(({ surface, encoding }) => [surface, encoding]),
        [
          ['headers', 'base64'],
          ['query', 'url-encoded'],
          ['websocket', 'raw'],
        ]
      );
    } finally {
      await cloud.close();
    }
  }
);
