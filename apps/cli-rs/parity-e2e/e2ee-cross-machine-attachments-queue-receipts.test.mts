import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import http from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { register } from '../../cli/node_modules/tsx/dist/esm/api/index.mjs';
register({ tsconfig: fileURLToPath(new URL('../../cli/tsconfig.json', import.meta.url)) });

import {
  StreamsCrdt,
  createLoroDocAdapter,
} from '../../cli/node_modules/@loro-dev/streams-crdt/dist/loro.js';
import { Effect, Result } from '../../cli/node_modules/effect/dist/index.js';
import { encodeStreamsRoomAdditionalData } from '../../cli/node_modules/loro-repo/dist/transport/streams.js';
import { makeStreamsUpdateBinding } from '../../../packages/e2ee-core/src/adapters/loro-streams/index.ts';
import { Bytes } from '../../../packages/e2ee-core/src/protocol/index.ts';
import {
  assertEncryptedAttachmentReference,
  encryptedAttachmentPath,
  readEncryptedAttachment,
} from '../../../packages/shared/src/encrypted-attachment.ts';
import { getSessionFileDownloadApiPath } from '../../../packages/shared/src/session-file.ts';
import {
  createLoroStreamUrl,
  getLoroStreamIdForDocId,
} from '../../../packages/shared/src/loro-streams-routing.ts';
import { streamsSnapshotCodec } from '../../../packages/shared/src/streams-snapshot-codec.ts';
import {
  assistantText,
  parseMcpCallRaw,
  runLoroTurnAndWaitReply,
  seedLoroSessionMetaAndOpen,
  sendEncryptedRpc,
  journeyDeps,
  waitForDaemonUnlocked,
} from './e2ee-rig.mts';
import { spawnRustDaemon } from './e2ee-e2e-lib.mts';
import { DataPlaneTestClient, Flock, LoroDoc } from './harness.mts';

const VALID_1X1_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

const VALID_1X1_JPEG_HEADER = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x01, 0x00, 0x48,
  0x00, 0x48, 0x00, 0x00, 0xff, 0xd9,
]);

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function ok<T>(res: Result.Result<T, unknown>): T {
  assert.ok(Result.isSuccess(res), `Protocol Result failed: ${JSON.stringify(res)}`);
  return res.success;
}

function extractOpTarget(parsed: any): {
  sessionId?: string;
  userTurnId?: string;
  delivery?: string;
} {
  const topTarget = parsed?.items?.[0]?.target ?? parsed?.completion?.value?.items?.[0]?.target;
  return {
    sessionId: topTarget?.sessionId ?? parsed?.target?.sessionId ?? parsed?.sessionId,
    userTurnId: topTarget?.userTurnId ?? parsed?.target?.userTurnId ?? parsed?.userTurnId,
    delivery: parsed?.items?.[0]?.delivery ?? parsed?.delivery,
  };
}

function parseAttachmentsJsonFromReplyText(text: string): any {
  const marker = 'ATTACHMENTS_JSON:';
  const idx = text.indexOf(marker);
  assert.ok(idx >= 0, `Expected ${marker} in text: ${text}`);
  return JSON.parse(text.slice(idx + marker.length).trim());
}

/**
 * Independent E2EE Loro Streams reader using only workspace epoch keys against `lody-ec`.
 */
async function readEncryptedSessionHistoryIndependent(rig: any, sessionId: string): Promise<any[]> {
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

/**
 * Downloads & decrypts an E2EE attachment from the fake-e2ee-cloud HTTP endpoint
 * as an independent verifier with no access to daemon local disk.
 */
async function downloadAndVerifyEncryptedAttachment(input: {
  rig: any;
  kind: 'image' | 'file';
  objectId: string;
  storageSessionId: string;
  manifest: unknown;
  expectedBytes: Buffer;
  forbiddenCanaries: string[];
  label: string;
}) {
  const validated = assertEncryptedAttachmentReference(input.kind, input.objectId, input.manifest);
  const tokRes: any = await journeyDeps.fetchOwnerContentStreamsToken(input.rig);
  assert.ok(tokRes.attachmentToken, 'Expected attachmentToken from contentStreamsToken');

  const chunks: Uint8Array[] = [];
  for await (const chunk of readEncryptedAttachment({
    workspaceId: input.rig.workspaceId as any,
    sessionId: input.storageSessionId as any,
    encryption: validated,
    fetchPart: async (partId: string) => {
      const dlPath = encryptedAttachmentPath(
        getSessionFileDownloadApiPath(
          input.rig.workspaceId as any,
          input.storageSessionId as any,
          partId
        ),
        input.kind
      );
      const res = await fetch(`${input.rig.cloud.baseUrl}${dlPath}`, {
        headers: { authorization: `Bearer ${tokRes.attachmentToken}` },
      });
      assert.equal(res.status, 200, `Encrypted HTTP download ${dlPath} failed (${res.status})`);
      const wireBytes = Buffer.from(await res.arrayBuffer());
      for (const c of input.forbiddenCanaries) {
        assert.ok(
          !wireBytes.includes(Buffer.from(c, 'utf8')),
          `Plaintext canary '${c}' leaked in encrypted HTTP chunk ${partId} for ${input.label}`
        );
      }
      return new Response(new Uint8Array(wireBytes), { status: 200 });
    },
  })) {
    chunks.push(chunk);
  }
  const decrypted = Buffer.concat(chunks);
  assert.equal(
    decrypted.length,
    input.expectedBytes.length,
    `Length mismatch on independent decrypt of ${input.label}`
  );
  assert.equal(
    sha256Hex(decrypted),
    sha256Hex(input.expectedBytes),
    `SHA-256 mismatch on independent decrypt of ${input.label}`
  );
  assert.equal(
    Buffer.compare(decrypted, input.expectedBytes),
    0,
    `Byte-for-byte mismatch on independent decrypt of ${input.label}`
  );
}

test(
  'fake E2EE cloud cross-machine create/chat/upload attachments, queue, independent byte verification, receipts & read ack',
  { timeout: 120_000 },
  async () => {
    const rig = await journeyDeps.createRig('e2ee-xattach', 'cross-attach-queue-rcpt-v1');
    const createFileCanary = `CANARY_CREATE_FILE_${rig.rng.hex(10)}`;
    const chatFileCanary = `CANARY_CHAT_FILE_${rig.rng.hex(10)}`;
    const uploadFileCanary = `CANARY_UPLOAD_FILE_${rig.rng.hex(10)}`;
    const queueFileCanary = `CANARY_QUEUE_FILE_${rig.rng.hex(10)}`;
    const queuePromptCanary = `CANARY_QUEUE_PROMPT_${rig.rng.hex(8)}`;
    const withdrawCanary = `CANARY_WITHDRAW_${rig.rng.hex(8)}`;
    const allCanaries = [
      createFileCanary,
      chatFileCanary,
      uploadFileCanary,
      queueFileCanary,
      queuePromptCanary,
      withdrawCanary,
    ];
    for (const [idx, c] of allCanaries.entries()) {
      rig.cloud.registerCanary(`CANARY_${idx}`, c);
    }

    try {
      const machineAId = rig.ownerMachineId;
      const machineBId = `m-peer-b-${rig.rng.hex(4)}`;
      const dataDirA = join(rig.sandbox.dataDir, 'daemon-a');
      const dataDirB = join(rig.sandbox.dataDir, 'daemon-b');
      mkdirSync(dataDirA, { recursive: true });
      mkdirSync(dataDirB, { recursive: true });

      const daemonA = await spawnRustDaemon({
        sandbox: rig.sandbox,
        cloudUrl: rig.cloud.baseUrl,
        dataDir: dataDirA,
        binaryPath: rig.rustBin,
        devCustody: true,
        extraEnv: { LODY_LORO_STREAMS_WS_ENABLED: 'true' },
        credentials: {
          userId: rig.accountId,
          cliToken: rig.cliToken,
          email: 'peer-a@lody.local',
          machineId: machineAId,
        },
      });
      const daemonB = await spawnRustDaemon({
        sandbox: rig.sandbox,
        cloudUrl: rig.cloud.baseUrl,
        dataDir: dataDirB,
        binaryPath: rig.rustBin,
        devCustody: true,
        extraEnv: { LODY_LORO_STREAMS_WS_ENABLED: 'true' },
        credentials: {
          userId: rig.accountId,
          cliToken: rig.cliToken,
          email: 'peer-b@lody.local',
          machineId: machineBId,
        },
      });
      const runA = daemonA.runInfo;
      const runB = daemonB.runInfo;

      await journeyDeps.pairDaemonWithElectronMain({ rig, run: runA, machineId: machineAId });
      const { machineDeviceId: machineBDeviceId } = await journeyDeps.pairDaemonWithElectronMain({
        rig,
        run: runB,
        machineId: machineBId,
      });
      await Promise.all([
        waitForDaemonUnlocked(rig, journeyDeps, daemonA, runA),
        waitForDaemonUnlocked(rig, journeyDeps, daemonB, runB),
      ]);

      const projA = await journeyDeps.setupMachineProjectAndScriptedAcp({
        rig,
        run: runA,
        machineId: machineAId,
        configId: `cfg-a-${rig.rng.hex(4)}`,
        projectRootParent: join(rig.sandbox.root, 'projects', 'a'),
      });
      const projB = await journeyDeps.setupMachineProjectAndScriptedAcp({
        rig,
        run: runB,
        machineId: machineBId,
        configId: `cfg-b-${rig.rng.hex(4)}`,
        projectRootParent: join(rig.sandbox.root, 'projects', 'b'),
      });

      const dpA = new DataPlaneTestClient(runA.dataPlaneSocketPath, runA.token);
      const dpB = new DataPlaneTestClient(runB.dataPlaneSocketPath, runB.token);
      await Promise.all([dpA.connect(), dpB.connect()]);

      try {
        await journeyDeps.waitFor(
          async () => {
            const aMetaSnap = await dpA.join(rig.workspaceId, 'meta-probe-a', {
              scope: 'meta',
            });
            const bMetaSnap = await dpB.join(rig.workspaceId, 'meta-probe-b', {
              scope: 'meta',
            });
            const af = new Flock('chk-a');
            const bf = new Flock('chk-b');
            if (aMetaSnap.payload?.bundle) af.importJson(aMetaSnap.payload.bundle);
            if (bMetaSnap.payload?.bundle) bf.importJson(bMetaSnap.payload.bundle);
            return af.get(['m', `machine-${machineBId}`, 'id']) &&
              bf.get(['m', `machine-${machineAId}`, 'id'])
              ? true
              : null;
          },
          40_000,
          250,
          'bidirectional Machine A <-> Machine B E2EE meta sync'
        );

        const ctrlSid = `sess_ctrl_${rig.rng.hex(6)}`;
        const { roomId: ctrlRoomId, sessionRoom: ctrlSessionRoom } =
          await seedLoroSessionMetaAndOpen({
            dp: dpA,
            workspaceId: rig.workspaceId,
            peerId: 'ctrl-peer',
            sessionId: ctrlSid,
            machineId: machineAId,
            userId: rig.accountId,
            cfgId: projA.cfgId,
            localProjectId: projA.localProjectId,
            repoDir: projA.repoDir,
          });
        await runLoroTurnAndWaitReply({
          deps: journeyDeps,
          dp: dpA,
          workspaceId: rig.workspaceId,
          peerId: 'ctrl-peer',
          sessionId: ctrlSid,
          roomId: ctrlRoomId,
          sessionRoom: ctrlSessionRoom,
          userId: rig.accountId,
          prompt: 'baseline controller ready',
          turnId: `t-ctrl-init-${rig.rng.hex(4)}`,
          rig,
          machineId: machineAId,
        });

        const callCtrlMcp = async (
          toolName: string,
          argsObj: Record<string, unknown>,
          timeoutMs = 35_000
        ) => {
          const res = await runLoroTurnAndWaitReply({
            deps: journeyDeps,
            dp: dpA,
            workspaceId: rig.workspaceId,
            peerId: 'ctrl-peer',
            sessionId: ctrlSid,
            roomId: ctrlRoomId,
            sessionRoom: ctrlSessionRoom,
            userId: rig.accountId,
            prompt: `[SCRIPTED:MCP_CALL:lody:${toolName}:${JSON.stringify(argsObj)}]`,
            turnId: `t-mcp-${toolName}-${rig.rng.hex(4)}`,
            timeoutMs,
            rig,
            machineId: machineAId,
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
          return { raw, parsed, replyEntry: res.replyEntry, fullHistory: res.fullHistory };
        };

        const callCtrlMcpDirect = async (
          toolName: string,
          argsObj: Record<string, unknown>,
          timeoutMs = 20_000
        ) => {
          const payload = JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: toolName, arguments: argsObj },
          });
          const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
            const req = http.request(
              {
                socketPath: runA.controlSocketPath,
                agent: false,
                method: 'POST',
                path: '/mcp-control',
                headers: {
                  'content-type': 'application/json',
                  'content-length': String(Buffer.byteLength(payload)),
                  'x-lody-local-control': '1',
                  'x-lody-local-token': runA.token,
                  'x-lody-mcp-session-id': ctrlSid,
                  'x-lody-mcp-workspace-id': rig.workspaceId,
                  'x-lody-mcp-machine-id': machineAId,
                  'x-lody-mcp-workdir-b64': Buffer.from(projA.repoDir).toString('base64url'),
                },
                timeout: timeoutMs,
              },
              (reply) => {
                const chunks: Buffer[] = [];
                reply.on('data', (c) => chunks.push(Buffer.from(c)));
                reply.on('end', () =>
                  resolve({
                    status: reply.statusCode ?? 0,
                    body: Buffer.concat(chunks).toString('utf8'),
                  })
                );
              }
            );
            req.on('timeout', () => req.destroy(new Error(`/mcp-control ${toolName} timed out`)));
            req.on('error', reject);
            req.write(payload);
            req.end();
          });
          assert.equal(res.status, 200, `/mcp-control ${toolName} HTTP ${res.status}: ${res.body}`);
          const rpc = JSON.parse(res.body);
          assert.equal(rpc.jsonrpc, '2.0', `/mcp-control ${toolName} non-jsonrpc: ${res.body}`);
          assert.equal(rpc.error, undefined, `/mcp-control ${toolName} rpc error: ${res.body}`);
          const isError = rpc.result?.isError === true;
          const text = String(rpc.result?.content?.[0]?.text ?? '');
          let parsed: any = text;
          try {
            parsed = text ? JSON.parse(text) : null;
          } catch {}
          return {
            raw: `${isError ? 'rejected' : 'accepted'}:${text}`,
            parsed,
            rpc,
          };
        };

        const createImgBytes = Buffer.concat([
          VALID_1X1_PNG,
          Buffer.from('PNG-CREATE-' + createFileCanary, 'utf8'),
        ]);
        const createFileBytes = Buffer.concat([
          Buffer.from([0x00, 0x01, 0x02, 0xff]),
          Buffer.from(`create-bin-${createFileCanary}\n`, 'utf8'),
        ]);
        const createImgPath = join(projA.repoDir, 'create-pic.png');
        const createFilePath = join(projA.repoDir, 'create-data.bin');
        await Promise.all([
          writeFile(createImgPath, createImgBytes),
          writeFile(createFilePath, createFileBytes),
        ]);

        const createOpId = `op-create-media-${rig.rng.hex(4)}`;
        const createCall = await callCtrlMcp('lody_session_create', {
          operationId: createOpId,
          machineId: machineBId,
          agentConfigId: projB.cfgId,
          workContext: { kind: 'local', projectId: projB.localProjectId },
          prompt: '[SCRIPTED:INSPECT_ATTACHMENTS]',
          attachments: [createImgPath, createFilePath],
          wait: true,
          timeoutSeconds: 25,
        });
        assert.ok(
          createCall.raw.startsWith('accepted:'),
          `Cross-machine create with attachments failed: ${createCall.raw}`
        );
        const createTarget = extractOpTarget(createCall.parsed);
        const remoteSid = createTarget.sessionId as string;
        const createTurnId = createTarget.userTurnId as string;
        assert.ok(remoteSid && createTurnId, `Missing session/turn in create: ${createCall.raw}`);
        assert.equal(rig.cloud.getPlaintextAttachmentHits().length, 0);

        const createStats = rig.cloud.getEncryptedAttachmentStats();
        assert.ok(
          createStats.imagesUploaded >= 1,
          `Expected encrypted image upload: ${JSON.stringify(createStats)}`
        );
        assert.ok(
          createStats.filesUploaded >= 1,
          `Expected encrypted file upload: ${JSON.stringify(createStats)}`
        );

        const createHist = await callCtrlMcp('lody_session_history', {
          sessionId: remoteSid,
          limit: 10,
        });
        assert.ok(
          createHist.raw.startsWith('accepted:'),
          `create history failed: ${createHist.raw}`
        );
        const createReplyItem = (createHist.parsed?.items ?? []).find(
          (i: any) => i.role === 'assistant' && String(i.text ?? '').includes('ATTACHMENTS_JSON:')
        );
        assert.ok(createReplyItem, `Missing create INSPECT_ATTACHMENTS reply: ${createHist.raw}`);
        const createInspect = parseAttachmentsJsonFromReplyText(createReplyItem.text);
        assert.equal(createInspect.images, 1);
        assert.equal(createInspect.imageDigests?.[0]?.byteLen, createImgBytes.length);
        assert.equal(createInspect.imageDigests?.[0]?.sha256, sha256Hex(createImgBytes));
        assert.equal(createInspect.fileDigests?.[0]?.exists, true);
        assert.equal(createInspect.fileDigests?.[0]?.byteLen, createFileBytes.length);
        assert.equal(createInspect.fileDigests?.[0]?.sha256, sha256Hex(createFileBytes));

        const indCreateHistory = await journeyDeps.waitFor(
          async () => {
            const hist = await readEncryptedSessionHistoryIndependent(rig, remoteSid);
            const u = hist.find((e) => e.role === 'user' && e.id === createTurnId);
            return u?.status === 'handled' ? hist : null;
          },
          15_000,
          150,
          'independent receiver observes handled create turn'
        );
        const indCreateUser = indCreateHistory.find(
          (e) => e.role === 'user' && e.id === createTurnId
        );
        assert.equal(indCreateUser?.read, true, 'completed user turn must be marked read=true');
        const createBlocks: any[] = indCreateUser?.inputConfig?.inputBlocks ?? [];
        const createImgBlock = createBlocks.find((b) => b.type === 'image');
        const createFileBlock = createBlocks.find((b) => b.type === 'file');
        assert.ok(createImgBlock?.encryption && createFileBlock?.encryption);
        await downloadAndVerifyEncryptedAttachment({
          rig,
          kind: 'image',
          objectId: createImgBlock.imageId,
          storageSessionId: createImgBlock.storageSessionId ?? remoteSid,
          manifest: createImgBlock.encryption,
          expectedBytes: createImgBytes,
          forbiddenCanaries: allCanaries,
          label: 'cross-machine create image',
        });
        await downloadAndVerifyEncryptedAttachment({
          rig,
          kind: 'file',
          objectId: createFileBlock.fileId,
          storageSessionId: createFileBlock.storageSessionId ?? remoteSid,
          manifest: createFileBlock.encryption,
          expectedBytes: createFileBytes,
          forbiddenCanaries: allCanaries,
          label: 'cross-machine create file',
        });

        const chatImgBytes = Buffer.concat([
          VALID_1X1_JPEG_HEADER,
          Buffer.from('JPEG-CHAT-' + chatFileCanary, 'utf8'),
        ]);
        const chatFileBytes = Buffer.from(`chat-file-payload-${chatFileCanary}\n`, 'utf8');
        const chatImgPath = join(projA.repoDir, 'chat-pic.jpg');
        const chatFilePath = join(projA.repoDir, 'chat-notes.txt');
        await Promise.all([
          writeFile(chatImgPath, chatImgBytes),
          writeFile(chatFilePath, chatFileBytes),
        ]);

        const chatOpId = `op-chat-media-${rig.rng.hex(4)}`;
        const chatCall = await callCtrlMcp('lody_session_chat', {
          operationId: chatOpId,
          sessionId: remoteSid,
          prompt: '[SCRIPTED:INSPECT_ATTACHMENTS]',
          attachments: [chatImgPath, chatFilePath],
          wait: true,
          timeoutSeconds: 25,
        });
        assert.ok(chatCall.raw.startsWith('accepted:'), `chat failed: ${chatCall.raw}`);
        const chatTurnId = extractOpTarget(chatCall.parsed).userTurnId as string;
        assert.ok(chatTurnId);

        const chatHist = await callCtrlMcp('lody_session_history', {
          sessionId: remoteSid,
          limit: 10,
        });
        const chatReplyItem = [...(chatHist.parsed?.items ?? [])]
          .reverse()
          .find(
            (i: any) => i.role === 'assistant' && String(i.text ?? '').includes('ATTACHMENTS_JSON:')
          );
        assert.ok(chatReplyItem);
        const chatInspect = parseAttachmentsJsonFromReplyText(chatReplyItem.text);
        assert.equal(chatInspect.imageDigests?.[0]?.sha256, sha256Hex(chatImgBytes));
        assert.equal(chatInspect.fileDigests?.[0]?.sha256, sha256Hex(chatFileBytes));

        const indChatHist = await journeyDeps.waitFor(
          async () => {
            const hist = await readEncryptedSessionHistoryIndependent(rig, remoteSid);
            const u = hist.find((e) => e.role === 'user' && e.id === chatTurnId);
            return u?.status === 'handled' ? hist : null;
          },
          15_000,
          150,
          'independent receiver observes handled chat turn'
        );
        const indChatUser = indChatHist.find((e) => e.role === 'user' && e.id === chatTurnId);
        assert.equal(indChatUser?.read, true);
        const chatImgBlock = indChatUser.inputConfig.inputBlocks.find(
          (b: any) => b.type === 'image'
        );
        const chatFileBlock = indChatUser.inputConfig.inputBlocks.find(
          (b: any) => b.type === 'file'
        );
        await downloadAndVerifyEncryptedAttachment({
          rig,
          kind: 'image',
          objectId: chatImgBlock.imageId,
          storageSessionId: chatImgBlock.storageSessionId ?? remoteSid,
          manifest: chatImgBlock.encryption,
          expectedBytes: chatImgBytes,
          forbiddenCanaries: allCanaries,
          label: 'cross-machine chat jpeg',
        });
        await downloadAndVerifyEncryptedAttachment({
          rig,
          kind: 'file',
          objectId: chatFileBlock.fileId,
          storageSessionId: chatFileBlock.storageSessionId ?? remoteSid,
          manifest: chatFileBlock.encryption,
          expectedBytes: chatFileBytes,
          forbiddenCanaries: allCanaries,
          label: 'cross-machine chat file',
        });

        const upImgBytes = Buffer.concat([
          VALID_1X1_PNG,
          Buffer.from('PNG-UPLOAD-' + uploadFileCanary, 'utf8'),
        ]);
        const upFileBytes = Buffer.from(`upload-bin-${uploadFileCanary}\n`, 'utf8');
        const upImgPath = join(projB.repoDir, 'b-upload.png');
        const upFilePath = join(projB.repoDir, 'b-artifact.txt');
        await Promise.all([writeFile(upImgPath, upImgBytes), writeFile(upFilePath, upFileBytes)]);

        const upImgCall = await callCtrlMcp('lody_session_chat', {
          operationId: `op-up-img-${rig.rng.hex(4)}`,
          sessionId: remoteSid,
          prompt: `[SCRIPTED:MCP_CALL:lody:lody_upload:${JSON.stringify({
            kind: 'images',
            paths: ['b-upload.png'],
          })}]`,
          wait: true,
          timeoutSeconds: 25,
        });
        assert.ok(
          upImgCall.raw.startsWith('accepted:'),
          `lody_upload img turn failed: ${upImgCall.raw}`
        );

        const upFileCall = await callCtrlMcp('lody_session_chat', {
          operationId: `op-up-file-${rig.rng.hex(4)}`,
          sessionId: remoteSid,
          prompt: `[SCRIPTED:MCP_CALL:lody:lody_upload:${JSON.stringify({
            kind: 'files',
            paths: ['b-artifact.txt'],
          })}]`,
          wait: true,
          timeoutSeconds: 25,
        });
        assert.ok(
          upFileCall.raw.startsWith('accepted:'),
          `lody_upload file turn failed: ${upFileCall.raw}`
        );
        assert.equal(rig.cloud.getPlaintextAttachmentHits().length, 0);

        const indUploadHist = await journeyDeps.waitFor(
          async () => {
            const hist = await readEncryptedSessionHistoryIndependent(rig, remoteSid);
            let imgEntry: any = null;
            let fileEntry: any = null;
            for (const e of hist) {
              for (const it of e.items ?? []) {
                if (it?.type === 'image_group' && Array.isArray(it.images)) {
                  const found = it.images.find((im: any) => im?.fileName === 'b-upload.png');
                  if (found?.encryption) imgEntry = found;
                }
                if (it?.type === 'file' && it?.fileName === 'b-artifact.txt' && it?.encryption) {
                  fileEntry = it;
                }
              }
            }
            return imgEntry && fileEntry ? { imgEntry, fileEntry } : null;
          },
          20_000,
          150,
          'independent receiver sees lody_upload image + file manifests'
        );
        await downloadAndVerifyEncryptedAttachment({
          rig,
          kind: 'image',
          objectId: indUploadHist.imgEntry.imageId,
          storageSessionId: remoteSid,
          manifest: indUploadHist.imgEntry.encryption,
          expectedBytes: upImgBytes,
          forbiddenCanaries: allCanaries,
          label: 'cross-machine lody_upload image',
        });
        await downloadAndVerifyEncryptedAttachment({
          rig,
          kind: 'file',
          objectId: indUploadHist.fileEntry.fileId,
          storageSessionId: remoteSid,
          manifest: indUploadHist.fileEntry.encryption,
          expectedBytes: upFileBytes,
          forbiddenCanaries: allCanaries,
          label: 'cross-machine lody_upload file',
        });

        const holdDir = join(rig.sandbox.root, 'queue-hold');
        mkdirSync(holdDir, { recursive: true });
        const holdOpId = `op-q-hold-${rig.rng.hex(4)}`;
        const holdRes = await callCtrlMcp('lody_session_chat', {
          operationId: holdOpId,
          sessionId: remoteSid,
          prompt: `[SCRIPTED:HOLD:${holdDir}]`,
        });
        assert.ok(holdRes.raw.startsWith('accepted:'), `Hold turn failed: ${holdRes.raw}`);
        await journeyDeps.waitFor(
          () => existsSync(join(holdDir, 'entered')) || null,
          15_000,
          50,
          'Machine B entered HOLD barrier'
        );

        const qImgBytes = Buffer.concat([
          VALID_1X1_PNG,
          Buffer.from('PNG-QUEUED-' + queueFileCanary, 'utf8'),
        ]);
        const qFileBytes = Buffer.from(`queued-file-${queueFileCanary}\n`, 'utf8');
        const qImgPath = join(projA.repoDir, 'queued-pic.png');
        const qFilePath = join(projA.repoDir, 'queued-doc.txt');
        await Promise.all([writeFile(qImgPath, qImgBytes), writeFile(qFilePath, qFileBytes)]);

        const q1OpId = `op-q1-${rig.rng.hex(4)}`;
        const q1Call = await callCtrlMcp('lody_session_chat', {
          operationId: q1OpId,
          sessionId: remoteSid,
          deliveryMode: 'queue',
          prompt: `[SCRIPTED:INSPECT_ATTACHMENTS] ${queuePromptCanary}`,
          attachments: [qImgPath, qFilePath],
        });
        assert.ok(q1Call.raw.startsWith('accepted:'), `q1 chat failed: ${q1Call.raw}`);
        const q1Target = extractOpTarget(q1Call.parsed);
        assert.equal(q1Target.delivery, 'queued');
        const q1TurnId = q1Target.userTurnId as string;
        assert.ok(q1TurnId);

        const q2OpId = `op-q2-${rig.rng.hex(4)}`;
        const q2Call = await callCtrlMcp('lody_session_chat', {
          operationId: q2OpId,
          sessionId: remoteSid,
          deliveryMode: 'queue',
          prompt: `[SCRIPTED:REPLY:should-be-withdrawn-${withdrawCanary}]`,
        });
        assert.ok(q2Call.raw.startsWith('accepted:'), `q2 chat failed: ${q2Call.raw}`);
        const q2Target = extractOpTarget(q2Call.parsed);
        assert.equal(q2Target.delivery, 'queued');
        const q2TurnId = q2Target.userTurnId as string;
        assert.ok(q2TurnId);

        const qListed = await journeyDeps.waitFor(
          async () => {
            const res = await callCtrlMcp('lody_session_queue', {
              action: 'list',
              sessionId: remoteSid,
            });
            if (!res.raw.startsWith('accepted:')) return null;
            const ids = (res.parsed?.items ?? []).map((it: any) => it.userTurnId);
            return ids.includes(q1TurnId) && ids.includes(q2TurnId) ? res.parsed : null;
          },
          15_000,
          150,
          'lody_session_queue(list) returns both cross-machine queued turns'
        );
        const q1Listed = qListed.items.find((it: any) => it.userTurnId === q1TurnId);
        assert.equal(q1Listed?.own, true);
        assert.equal(q1Listed?.sender?.sessionId, ctrlSid);

        const stWhileHeld = await callCtrlMcp('lody_session_status_many', {
          sessionIds: [remoteSid],
        });
        const remoteStatus = stWhileHeld.parsed?.items?.[0]?.value;
        assert.equal(remoteStatus?.execution?.executionState, 'busy');
        assert.ok((remoteStatus?.execution?.queuedTurnCount ?? 0) >= 2);

        const withdrawRpc = await sendEncryptedRpc(
          rig,
          journeyDeps,
          machineBId,
          machineBDeviceId,
          'session/withdraw-input',
          {
            sessionId: remoteSid,
            userTurnId: q2TurnId,
            requesterSessionId: ctrlSid,
            userId: rig.accountId,
          },
          0,
          { signIntent: true }
        );
        assert.equal(withdrawRpc.status, 'success');
        assert.equal(withdrawRpc.payload?.outcome, 'withdrawn');

        const qAfterWithdraw = await callCtrlMcp('lody_session_queue', {
          action: 'list',
          sessionId: remoteSid,
        });
        const remainingIds = (qAfterWithdraw.parsed?.items ?? []).map((it: any) => it.userTurnId);
        assert.ok(remainingIds.includes(q1TurnId));
        assert.ok(!remainingIds.includes(q2TurnId));

        await writeFile(join(holdDir, 'release'), 'go', 'utf8');
        const q1Done = await journeyDeps.waitFor(
          async () => {
            const hist = await readEncryptedSessionHistoryIndependent(rig, remoteSid);
            const u = hist.find((e) => e.role === 'user' && e.id === q1TurnId);
            const a = hist.find(
              (e) => e.role === 'assistant' && e.userTurnId === q1TurnId && e.finished
            );
            return u?.status === 'handled' && a ? { hist, u, a } : null;
          },
          25_000,
          150,
          'queued turn q1 promotes and finishes after HOLD release'
        );
        const q1Inspect = parseAttachmentsJsonFromReplyText(assistantText(q1Done.a));
        assert.equal(q1Inspect.imageDigests?.[0]?.sha256, sha256Hex(qImgBytes));
        assert.equal(q1Inspect.fileDigests?.[0]?.sha256, sha256Hex(qFileBytes));
        const q2Entry = q1Done.hist.find((e: any) => e.id === q2TurnId);
        assert.equal(q2Entry?.status, 'canceled', 'withdrawn turn must remain canceled');
        assert.equal(
          q1Done.hist.some((e: any) => e.role === 'assistant' && e.userTurnId === q2TurnId),
          false,
          'withdrawn turn q2 must not have an assistant turn'
        );

        const q1ImgBlock = q1Done.u.inputConfig.inputBlocks.find((b: any) => b.type === 'image');
        const q1FileBlock = q1Done.u.inputConfig.inputBlocks.find((b: any) => b.type === 'file');
        await downloadAndVerifyEncryptedAttachment({
          rig,
          kind: 'image',
          objectId: q1ImgBlock.imageId,
          storageSessionId: q1ImgBlock.storageSessionId ?? remoteSid,
          manifest: q1ImgBlock.encryption,
          expectedBytes: qImgBytes,
          forbiddenCanaries: allCanaries,
          label: 'queued cross-machine image',
        });
        await downloadAndVerifyEncryptedAttachment({
          rig,
          kind: 'file',
          objectId: q1FileBlock.fileId,
          storageSessionId: q1FileBlock.storageSessionId ?? remoteSid,
          manifest: q1FileBlock.encryption,
          expectedBytes: qFileBytes,
          forbiddenCanaries: allCanaries,
          label: 'queued cross-machine file',
        });

        const unreadHoldDir = join(rig.sandbox.root, 'unread-hold');
        mkdirSync(unreadHoldDir, { recursive: true });
        const unreadOpId = `op-unread-${rig.rng.hex(4)}`;
        const unreadReplyMarker = `UNREAD_ACK_${rig.rng.hex(4)}`;
        const unreadChat = await callCtrlMcp('lody_session_chat', {
          operationId: unreadOpId,
          sessionId: remoteSid,
          prompt: `[SCRIPTED:HOLD:${unreadHoldDir}]`,
        });
        assert.ok(unreadChat.raw.startsWith('accepted:'));
        await journeyDeps.waitFor(
          () => existsSync(join(unreadHoldDir, 'entered')) || null,
          15_000,
          50,
          'Machine B entered unread HOLD barrier'
        );

        const pausePatch = new Flock('ctrl-pause');
        pausePatch.set(['m', ctrlRoomId, 'queuePaused'], true);
        dpA.sendUpdate(
          rig.workspaceId,
          'ctrl-peer',
          { scope: 'meta' },
          { kind: 'flock-json', bundle: pausePatch.exportJson() }
        );
        await journeyDeps.waitFor(
          async () => {
            const snap = await dpA.join(rig.workspaceId, 'ctrl-pause-chk', {
              scope: 'meta',
            });
            const f = new Flock('pause-v');
            if (snap.payload?.bundle) f.importJson(snap.payload.bundle);
            return f.get(['m', ctrlRoomId, 'queuePaused']) === true ? true : null;
          },
          10_000,
          100,
          'ctrlSid queuePaused synced'
        );

        await writeFile(join(unreadHoldDir, 'release'), unreadReplyMarker, 'utf8');

        const statusUnread = await journeyDeps.waitFor(
          async () => {
            const res = await callCtrlMcpDirect('lody_session_status_many', {
              sessionIds: [remoteSid],
            });
            assert.ok(res.raw.startsWith('accepted:'), `status_many failed: ${res.raw}`);
            const unread = res.parsed?.items?.[0]?.value?.unreadCompletedOperations;
            return Array.isArray(unread) && unread.some((o: any) => o.operationId === unreadOpId)
              ? unread
              : null;
          },
          20_000,
          200,
          'unreadCompletedOperations surfaces completed cross-machine op before history read'
        );
        const unreadEntry = statusUnread.find((o: any) => o.operationId === unreadOpId);
        assert.equal(unreadEntry.status, 'succeeded');
        assert.ok(unreadEntry.assistantTurnId, 'unread entry should carry assistantTurnId');

        const ackHist = await callCtrlMcpDirect('lody_session_history', {
          sessionId: remoteSid,
          limit: 5,
        });
        assert.ok(ackHist.raw.startsWith('accepted:'), `history read failed: ${ackHist.raw}`);
        assert.ok(
          JSON.stringify(ackHist.parsed).includes(unreadReplyMarker),
          'history read did not include expected assistant turn'
        );

        const statusAfterRead = await callCtrlMcpDirect('lody_session_status_many', {
          sessionIds: [remoteSid],
        });
        assert.ok(
          statusAfterRead.raw.startsWith('accepted:'),
          `status_many after read failed: ${statusAfterRead.raw}`
        );
        const remainingUnread =
          statusAfterRead.parsed?.items?.[0]?.value?.unreadCompletedOperations ?? [];
        assert.ok(
          !remainingUnread.some((o: any) => o.operationId === unreadOpId),
          `unreadCompletedOperations should clear after lody_session_history read, got: ${JSON.stringify(remainingUnread)}`
        );

        const stillPausedSnap = await dpA.join(rig.workspaceId, 'ctrl-pause-chk', {
          scope: 'meta',
        });
        const stillPausedFlock = new Flock('pause-still-v');
        if (stillPausedSnap.payload?.bundle) {
          stillPausedFlock.importJson(stillPausedSnap.payload.bundle);
        }
        assert.equal(
          stillPausedFlock.get(['m', ctrlRoomId, 'queuePaused']),
          true,
          'ctrlSid must remain paused until explicit unpausePatch'
        );

        const unpausePatch = new Flock('ctrl-unpause');
        unpausePatch.set(['m', ctrlRoomId, 'queuePaused'], false);
        dpA.sendUpdate(
          rig.workspaceId,
          'ctrl-peer',
          { scope: 'meta' },
          { kind: 'flock-json', bundle: unpausePatch.exportJson() }
        );
        await journeyDeps.waitFor(
          async () => {
            const snap = await dpA.join(rig.workspaceId, 'ctrl-pause-chk', {
              scope: 'meta',
            });
            const f = new Flock('unpause-v');
            if (snap.payload?.bundle) f.importJson(snap.payload.bundle);
            return f.get(['m', ctrlRoomId, 'queuePaused']) === false ? true : null;
          },
          10_000,
          100,
          'ctrlSid queuePaused cleared'
        );
        const autoRcptOpId = `op-autorcpt-${rig.rng.hex(4)}`;
        const autoRcptMarker = `AUTO_RCPT_${rig.rng.hex(4)}`;
        const autoCall = await callCtrlMcp('lody_session_chat', {
          operationId: autoRcptOpId,
          sessionId: remoteSid,
          prompt: `[SCRIPTED:REPLY:${autoRcptMarker}]`,
        });
        assert.ok(autoCall.raw.startsWith('accepted:'));

        await journeyDeps.waitFor(
          async () => {
            const hist = await readEncryptedSessionHistoryIndependent(rig, ctrlSid);
            const rcptTurn = hist.find(
              (e: any) =>
                e.role === 'user' &&
                JSON.stringify(e).includes(autoRcptOpId) &&
                JSON.stringify(e).includes(autoRcptMarker)
            );
            return rcptTurn ?? null;
          },
          25_000,
          200,
          'automatic delegated operation receipt delivered to ctrlSid'
        );

        assert.equal(rig.cloud.getPlaintextAttachmentHits().length, 0);
        await journeyDeps.assertZeroLeaks(
          rig,
          [join(rig.sandbox.root, 'riverrun'), join(rig.sandbox.root, 'fake-cloud')],
          'E2EE Cross-Machine Media/Queue/Receipts'
        );
      } finally {
        dpA.close();
        dpB.close();
      }
    } finally {
      await rig.sandbox.close();
    }
  }
);
