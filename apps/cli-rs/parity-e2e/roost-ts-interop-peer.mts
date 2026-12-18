import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Effect, Exit, Result, Scope } from '../../cli/node_modules/effect/dist/index.js';
import { META_ROOM } from '../../../packages/shared/node_modules/@loro-dev/loro-repo-client/dist/index.js';
import {
  Bytes,
  accountUserId,
  envelopeRouting,
  hashRecordBytes,
  openEpochEnvelope,
  prepareMemberJoin,
  signDeviceCredentialBinding,
  signExecutionIntent,
  verifyExecutionIntent,
  verifyLedger,
} from '../../../packages/e2ee-core/src/protocol/index.ts';
import { encodeMemberKeyPackage } from '../../../packages/e2ee-client/src/member.ts';
import {
  copyEpochKeyBytes,
  disposeEpochKey,
} from '../../../packages/e2ee-core/src/internal/foundation/epoch-key.ts';
import { makeNodeE2eeCustody } from '../../../packages/e2ee-core/src/adapters/node-custody/index.ts';
import {
  E2EE_INTENT_KIND,
  decodeE2eeIntentRecord,
  encodeE2eeIntentRecord,
  findPermissionResponsePromptInEntries,
  permissionResponseDigest,
  turnExecutionDigest,
} from '../../../packages/shared/src/e2ee-execution-intent.ts';
import {
  connectNativeRepo,
  nativeSupportsRoost,
  nativeWriteOptions,
  type NativeRoostRepoClient,
} from '../../../packages/shared/src/node/native-repo.ts';
import {
  NATIVE_CONTENT_REMOTE_ID,
  attachNativeEncryptedWorkspace,
  nativeLocalIdentities,
  nativePendingWipeMarker,
} from '../../../packages/shared/src/node/native-encrypted-workspace.ts';
import { RepoRoostNativeClient } from '../../../packages/shared/src/node/native-roost-client.ts';
import { getLoroSessionHistoryStreamId } from '../../../packages/shared/src/loro-streams-routing.ts';

Error.stackTraceLimit = 40;
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const repoRoot = resolve(__dirname, '../../..');
const loaderPath = join(repoRoot, 'apps/electron/scripts/node-test-ts-resolve.mjs');
const hostScriptPath = join(repoRoot, 'packages/shared/tests/fixtures/native-repo-host.mjs');

for (const key of [
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
]) {
  delete process.env[key];
}

const ok = <A, E>(r: Result.Result<A, E>, label: string): A => {
  if (Result.isFailure(r)) {
    throw new Error(`${label} failed: ${JSON.stringify(r.failure)}`);
  }
  return r.success;
};

const toHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
const fromHex = (hex: string): Uint8Array => new Uint8Array(Buffer.from(hex, 'hex'));
const asRawBytes = (val: unknown): Uint8Array => {
  if (val instanceof Uint8Array) return new Uint8Array(val);
  if (val && typeof (val as { toBytes?: unknown }).toBytes === 'function') {
    return new Uint8Array((val as { toBytes(): Uint8Array }).toBytes());
  }
  throw new Error(`Expected Uint8Array or Bytes wrapper, got ${typeof val}`);
};

type PeerState = {
  workspaceId: string;
  genesisHash: string;
  requestId: string;
  deviceIdHex: string;
  credential: string;
  roostSeedHex: string;
  epochsHex: Record<string, string>;
};

async function convexCall<T>(
  convexUrl: string,
  jwt: string,
  kind: 'query' | 'mutation' | 'action',
  path: string,
  args: Record<string, unknown>
): Promise<T> {
  const res = await fetch(`${convexUrl}/api/${kind}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${jwt}`,
    },
    body: JSON.stringify({ path, args: [args], format: 'convex_encoded_json' }),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let parsed: { status?: string; value?: T; errorMessage?: string };
  try {
    parsed = JSON.parse(text) as { status?: string; value?: T; errorMessage?: string };
  } catch {
    throw new Error(`Non-JSON response from ${path} (${res.status}): ${text}`);
  }
  if (!res.ok || parsed.status === 'error') {
    throw new Error(`convex ${path} failed (${res.status}): ${text}`);
  }
  return (parsed.value !== undefined ? parsed.value : parsed) as T;
}

async function openPersistentCustody(stateDir: string) {
  mkdirSync(stateDir, { recursive: true });
  const wrapPath = join(stateDir, 'wrap.key');
  const wrapKey = existsSync(wrapPath)
    ? readFileSync(wrapPath)
    : (() => {
        const key = randomBytes(32);
        writeFileSync(wrapPath, key);
        return key;
      })();
  const custodyDir = join(stateDir, 'custody');
  mkdirSync(custodyDir, { recursive: true, mode: 0o700 });
  chmodSync(custodyDir, 0o700);
  const scope = Scope.makeUnsafe();
  const custody = await Effect.runPromise(
    Scope.provide(
      makeNodeE2eeCustody({
        directory: custodyDir,
        wrapper: {
          protection: 'os-keystore',
          wrap: async (value) => {
            const nonce = randomBytes(12);
            const cipher = createCipheriv('aes-256-gcm', wrapKey, nonce);
            return Buffer.concat([
              nonce,
              cipher.update(value),
              cipher.final(),
              cipher.getAuthTag(),
            ]);
          },
          unwrap: async (value) => {
            const decipher = createDecipheriv('aes-256-gcm', wrapKey, value.subarray(0, 12));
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
      }),
      scope
    )
  );
  return {
    custody,
    close: async () => {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    },
  };
}

function loadPeerState(stateDir: string): PeerState {
  return JSON.parse(readFileSync(join(stateDir, 'peer.json'), 'utf8')) as PeerState;
}

function savePeerState(stateDir: string, state: PeerState): void {
  writeFileSync(join(stateDir, 'peer.json'), JSON.stringify(state, null, 2));
}

async function openAttachedNativeContext(params: {
  stateDir: string;
  convexUrl: string;
  jwt: string;
  state: PeerState;
}) {
  const { custody, close: closeCustody } = await openPersistentCustody(params.stateDir);
  const genesis = ok(Bytes.genesisHash(fromHex(params.state.genesisHash)), 'genesis');
  const device = await Effect.runPromise(custody.openDevice(genesis, 'personal'));
  const deviceIdHex = toHex(device.deviceId);
  assert.equal(deviceIdHex, params.state.deviceIdHex, 'reopened deviceId mismatch');

  // Claim membership if still pending, then fetch & verify authoritative ledger.
  await convexCall(params.convexUrl, params.jwt, 'mutation', 'e2eeMembers:claim', {
    workspaceId: params.state.workspaceId,
    requestId: params.state.requestId,
  }).catch(() => undefined);

  const hist = await convexCall<{
    genesisHash: string;
    recordsHex: string[];
    checkpoint: { headHash: string; length: number };
  }>(params.convexUrl, params.jwt, 'query', 'e2eeWorkspaces:history', {
    workspaceId: params.state.workspaceId,
    credential: params.state.credential,
  });
  const records = hist.recordsHex.map((entry) => fromHex(entry));
  const lastRecord = records.at(-1);
  assert.ok(lastRecord, 'empty workspace ledger');
  const ledgerView = ok(
    verifyLedger({
      anchor: genesis,
      records,
      checkpoint: {
        head: hashRecordBytes(lastRecord),
        length: records.length,
      },
    }),
    'verifyLedger'
  );
  const ledgerState = ledgerView.inspectState();
  const currentEpoch = ledgerState.epoch.number;

  // Fetch and unwrap any missing epoch envelopes from mailbox.
  for (let epoch = 0; epoch <= currentEpoch; epoch += 1) {
    if (params.state.epochsHex[String(epoch)]) continue;
    const fetched = await convexCall<{
      items: Array<{ sender: string; frameHex: string }>;
    }>(params.convexUrl, params.jwt, 'query', 'e2eeMailbox:fetch', {
      workspaceId: params.state.workspaceId,
      credential: params.state.credential,
      epoch,
      cursor: null,
      limit: 20,
    });
    let openedKey: Uint8Array | undefined;
    for (const item of fetched.items) {
      const frame = fromHex(item.frameHex);
      const routing = ok(envelopeRouting(frame), 'envelopeRouting');
      const keyRes = await Effect.runPromise(
        Effect.result(
          openEpochEnvelope({
            context: {
              genesis,
              epoch: routing.epoch,
              sender: ok(Bytes.deviceId(fromHex(item.sender)), 'sender'),
              recipient: ok(Bytes.deviceId(device.deviceId), 'recipient'),
            },
            pair: device.encryption,
            frame,
            ledger: () => Effect.succeed(ledgerView),
          })
        )
      );
      if (Result.isSuccess(keyRes)) {
        openedKey = copyEpochKeyBytes(keyRes.success);
        disposeEpochKey(keyRes.success);
        break;
      }
    }
    assert.ok(openedKey, `failed to open epoch ${epoch} envelope for TS peer`);
    params.state.epochsHex[String(epoch)] = toHex(openedKey);
  }
  savePeerState(params.stateDir, params.state);

  const repoDataDir = join(params.stateDir, 'native-repo');
  mkdirSync(repoDataDir, { recursive: true });
  const connection = await connectNativeRepo({
    dataDir: repoDataDir,
    launcher: () => ({
      command: process.execPath,
      args: ['--no-use-env-proxy', '--import', loaderPath, hostScriptPath],
      env: process.env,
    }),
  });
  const client = connection.client as NativeRoostRepoClient;
  assert.equal(await nativeSupportsRoost(client), true, 'native-repo must support Roost');

  const admittedDevices = [...ledgerState.devices.entries()].map(([idHex, dev]) => ({
    deviceId: fromHex(idHex),
    publicKey: asRawBytes(dev.keyBundle.signingPublicKey),
  }));
  const writer = `ts-interop-${deviceIdHex.slice(0, 12)}`;

  let attachError: unknown;
  const handle = await attachNativeEncryptedWorkspace({
    client,
    workspaceId: params.state.workspaceId,
    genesisHash: params.state.genesisHash,
    writer,
    onInstallFailure: (err) => {
      attachError = err;
      console.error('[ts-peer] onInstallFailure:', err);
    },
    onRemoteConfigureFailure: (err) => {
      attachError = err;
      console.error('[ts-peer] onRemoteConfigureFailure:', err);
    },
    contentToken: async () => {
      const tok = await convexCall<{
        token: string;
        bucketId: string;
        gatewayBaseUrl: string;
        expiresIn: number;
      }>(params.convexUrl, params.jwt, 'action', 'e2eeContent:contentStreamsToken', {
        workspaceId: params.state.workspaceId,
        credential: params.state.credential,
      });
      return {
        token: tok.token,
        bucketId: tok.bucketId,
        gatewayBaseUrl: tok.gatewayBaseUrl,
        expiresIn: tok.expiresIn,
      };
    },
    syncKeyring: async () => {
      await client.keyringConfigure(params.state.workspaceId, genesis.toBytes(), {
        contentVersion: 1,
      });
      await client.keyringAdmitDevices(params.state.workspaceId, admittedDevices);
      for (const [epStr, keyHex] of Object.entries(params.state.epochsHex)) {
        await client.keyringInstallEpoch(params.state.workspaceId, Number(epStr), fromHex(keyHex));
      }
      await Effect.runPromise(
        custody.withEngineDeviceKey(genesis, device.publicKey, async ({ deviceId, signingKey }) => {
          await client.keyringSetDeviceSigner(
            params.state.workspaceId,
            writer,
            deviceId,
            signingKey
          );
        })
      );
      await client.keyringSetSealEpoch(params.state.workspaceId, currentEpoch);
      return { mayWrite: true };
    },
    pendingWipe: nativePendingWipeMarker(repoDataDir, params.state.workspaceId),
    identities: nativeLocalIdentities(repoDataDir, params.state.workspaceId),
    webSocket: false,
  });
  if (attachError !== undefined) {
    throw attachError;
  }

  const closeAll = async () => {
    handle.close();
    let hostPid: number | undefined;
    try {
      const ep = JSON.parse(readFileSync(join(repoDataDir, 'engine.json'), 'utf8')) as {
        pid?: number;
      };
      hostPid = ep.pid;
    } catch {}
    await connection.close().catch(() => undefined);
    if (hostPid) {
      try {
        process.kill(hostPid, 'SIGTERM');
      } catch {}
    }
    await closeCustody().catch(() => undefined);
  };

  return {
    custody,
    genesis,
    device,
    deviceIdHex,
    ledgerView,
    ledgerState,
    ledgerPosition: records.length - 1,
    ledgerHead: hashRecordBytes(lastRecord),
    client,
    writer,
    closeAll,
  };
}

async function runPrepareJoin(cfg: {
  stateDir: string;
  convexUrl: string;
  jwt: string;
  userId: string;
  inviteToken: string;
  workspaceId: string;
}) {
  const preview = await convexCall<{
    status: string;
    offer?: { genesisHash: string; expiresAt: number };
    genesisHash?: string;
    expiresAt?: number;
  }>(cfg.convexUrl, cfg.jwt, 'query', 'e2eeMembers:preview', { token: cfg.inviteToken });
  assert.equal(
    preview.status,
    'available',
    `invite preview unavailable: ${JSON.stringify(preview)}`
  );
  const genesisHash = preview.offer?.genesisHash ?? preview.genesisHash;
  const expiresAt = preview.offer?.expiresAt ?? preview.expiresAt ?? Date.now() + 3600_000;
  assert.ok(genesisHash, `invite preview missing genesisHash: ${JSON.stringify(preview)}`);

  const { custody, close } = await openPersistentCustody(cfg.stateDir);
  try {
    const genesis = ok(Bytes.genesisHash(fromHex(genesisHash)), 'genesis');
    const prepared = await Effect.runPromise(custody.prepareDevice('personal'));
    const reqIdBytes = randomBytes(16);
    const reqId = ok(Bytes.requestId(reqIdBytes), 'requestId');
    const acctId = ok(accountUserId(cfg.userId), 'accountUserId');
    const join = await Effect.runPromise(
      prepareMemberJoin({
        genesis,
        requestId: reqId,
        userId: acctId,
        expiresAt,
        signer: prepared.ledgerSigner,
      })
    );
    const retained = await Effect.runPromise(custody.retainDevice(genesis, prepared));
    const cred = await Effect.runPromise(
      custody.prepareDeviceCredential(genesis, retained.deviceId)
    );
    const bindingSig = await Effect.runPromise(
      signDeviceCredentialBinding({
        genesis,
        pairingSessionId: reqIdBytes,
        credentialHash: fromHex(cred.credentialHash),
        signer: retained.ledgerSigner,
      })
    );
    const keyPackageHex = encodeMemberKeyPackage({
      evidence: join.evidence,
      credentialHash: cred.credentialHash,
      bindingSignature: bindingSig,
    });
    const submitted = await convexCall<{ requestId: string; state: string }>(
      cfg.convexUrl,
      cfg.jwt,
      'mutation',
      'e2eeMembers:submit',
      { token: cfg.inviteToken, keyPackageHex }
    );
    assert.equal(
      submitted.state,
      'pending',
      `unexpected submit state: ${JSON.stringify(submitted)}`
    );

    const deviceIdHex = toHex(retained.deviceId);
    const state: PeerState = {
      workspaceId: cfg.workspaceId,
      genesisHash,
      requestId: submitted.requestId,
      deviceIdHex,
      credential: cred.credential,
      roostSeedHex: randomBytes(32).toString('hex'),
      epochsHex: {},
    };
    savePeerState(cfg.stateDir, state);
    const digest = createHash('sha256')
      .update('lody-e2ee/safety-number/v1\0')
      .update(keyPackageHex)
      .digest();
    const safetyGroups: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      safetyGroups.push(String(digest.readUInt32BE(i * 4) % 100_000).padStart(5, '0'));
    }
    const safetyNumber = safetyGroups.join(' ');
    console.log(
      JSON.stringify({
        ok: true,
        requestId: submitted.requestId,
        deviceIdHex,
        genesisHash,
        safetyNumber,
      })
    );
  } finally {
    await close();
  }
}

async function runSetupMachines(cfg: {
  stateDir: string;
  convexUrl: string;
  jwt: string;
  machines: Array<{
    machineId: string;
    name: string;
    protocolCapabilities: Record<string, number>;
  }>;
}) {
  const state = loadPeerState(cfg.stateDir);
  const ctx = await openAttachedNativeContext({
    stateDir: cfg.stateDir,
    convexUrl: cfg.convexUrl,
    jwt: cfg.jwt,
    state,
  });
  try {
    await ctx.client.createRoom(state.workspaceId, META_ROOM, 'encrypted');
    const writeOpts = nativeWriteOptions(ctx.client, state.workspaceId);
    const ops: Array<{ op: 'put'; key: string[]; value: unknown }> = [];
    const roomsToSync: Array<{ kind: 'meta' | 'flock'; id: string }> = [META_ROOM];
    for (const machine of cfg.machines) {
      const roomId = `machine-${machine.machineId}`;
      const mfRoomId = `${state.workspaceId}:mf:${machine.machineId}`;
      const mfRoom = { kind: 'flock' as const, id: mfRoomId };
      ops.push({ op: 'put', key: ['e', roomId], value: true });
      ops.push({ op: 'put', key: ['ef', mfRoomId], value: true });
      ops.push({ op: 'put', key: ['m', roomId, 'id'], value: machine.machineId });
      ops.push({ op: 'put', key: ['m', roomId, 'name'], value: machine.name });
      ops.push({ op: 'put', key: ['m', roomId, 'os'], value: 'macos' });
      ops.push({ op: 'put', key: ['m', roomId, 'cliVersion'], value: '0.121.0-ts-interop' });
      ops.push({
        op: 'put',
        key: ['m', roomId, 'protocolCapabilities'],
        value: machine.protocolCapabilities,
      });
      if ((machine.protocolCapabilities.e2eeRoostStreams ?? 0) >= 1) {
        ops.push({
          op: 'put',
          key: ['m', roomId, 'features'],
          value: { sessionEdit: true },
        });
      }
      await ctx.client.createRoom(state.workspaceId, mfRoom, 'encrypted');
      const mfOps: Array<{ op: 'put'; key: string[]; value: unknown }> = [
        {
          op: 'put',
          key: ['agentConfig', 'cfg-scripted-acp'],
          value: {
            id: 'cfg-scripted-acp',
            machineId: machine.machineId,
            cliType: 'custom',
            agentType: 'scripted-acp',
            name: 'Scripted ACP (E2EE Interop)',
            description: 'Encrypted Roost interop agent config',
            env: {},
          },
        },
        {
          op: 'put',
          key: ['protocolCapabilities'],
          value: machine.protocolCapabilities,
        },
      ];
      if ((machine.protocolCapabilities.e2eeRoostStreams ?? 0) >= 1) {
        mfOps.push(
          {
            op: 'put',
            key: ['agentConfig', 'cfg-codex'],
            value: {
              id: 'cfg-codex',
              machineId: machine.machineId,
              cliType: 'builtin',
              agentType: 'codex',
              name: 'Codex (E2EE Interop)',
              description: 'Encrypted Roost editable codex config',
              env: {},
            },
          },
          {
            op: 'put',
            key: ['acpCapabilities', 'cfg-codex'],
            value: { sessionEdit: true },
          }
        );
      }
      await ctx.client.flockBatch(state.workspaceId, mfRoom, mfOps, writeOpts);
      roomsToSync.push(mfRoom);
    }
    await ctx.client.flockBatch(state.workspaceId, META_ROOM, ops, writeOpts);
    const report = await ctx.client.syncRooms(
      state.workspaceId,
      roomsToSync,
      NATIVE_CONTENT_REMOTE_ID,
      { pullOnly: false }
    );
    assert.equal(report.blockedRooms, 0, `META_ROOM sync blocked: ${JSON.stringify(report)}`);
    console.log(
      JSON.stringify({
        ok: true,
        deviceIdHex: ctx.deviceIdHex,
        ledgerPosition: ctx.ledgerPosition,
        epoch: ctx.ledgerState.epoch.number,
      })
    );
  } finally {
    await ctx.closeAll();
  }
}

async function runVerifyAndRespond(cfg: {
  stateDir: string;
  convexUrl: string;
  jwt: string;
  sessionId: string;
  targetMachineId: string;
  userId: string;
  rustUserTurnId: string;
  rustUserText: string;
  rustPermRequestId: string;
  rustPermOptionId: string;
  rustSignerDeviceIdHex: string;
  tsUserTurnId: string;
  tsUserCanary: string;
  tsAssistantTurnId: string;
  tsReplyCanary: string;
  tsPermRequestId: string;
  tsProposalEntryId: string;
  tsProposalItemId: string;
  tsProposalTitle: string;
  tsProposalRequesterUserId: string;
}) {
  const isPrimarySegment = (seg: unknown): boolean =>
    typeof seg === 'string' && (seg === 'primary' || seg.startsWith('primary:'));
  const state = loadPeerState(cfg.stateDir);
  const ctx = await openAttachedNativeContext({
    stateDir: cfg.stateDir,
    convexUrl: cfg.convexUrl,
    jwt: cfg.jwt,
    state,
  });
  const adapter = new RepoRoostNativeClient(
    ctx.client,
    state.workspaceId,
    fromHex(state.roostSeedHex),
    { expectsCloudSync: true }
  );
  try {
    const streamId = getLoroSessionHistoryStreamId(
      state.workspaceId as never,
      cfg.sessionId as never
    );
    const stream = adapter.stream(streamId);
    const pulled = await adapter.syncStream(streamId, { pullOnly: true, timeoutMs: 15_000 });
    assert.equal(pulled, true, `TS peer failed to pull ${streamId}`);

    const headers = await stream.latestTurnHeaders(200n);
    const readResults = await stream.readTurns(headers.map((h) => h.turnId));
    const parsedTurns: Array<{
      turnIdHex: string;
      sealed: boolean;
      envelope: Record<string, any>;
    }> = [];
    for (const res of readResults) {
      assert.equal(res.kind, 'found', `expected complete turn, got ${res.kind}`);
      if (res.kind !== 'found') continue;
      assert.equal(res.turn.bodyVerified, true, 'turn bodyVerified must be true');
      parsedTurns.push({
        turnIdHex: toHex(res.turn.turnId),
        sealed: res.turn.sealed !== null,
        envelope: JSON.parse(res.turn.contentJson) as Record<string, any>,
      });
    }

    const rustDevice = ctx.ledgerState.devices.get(cfg.rustSignerDeviceIdHex);
    assert.ok(
      rustDevice,
      `rust signer device ${cfg.rustSignerDeviceIdHex} missing in verified TS ledger`
    );

    // 1. Verify Rust-authored user turn + kind=1 MemberMessage e2eeIntent in TypeScript.
    const rustUserTurn = parsedTurns.find(
      (t) =>
        t.envelope?.lodyHistory?.kind === 'message' &&
        isPrimarySegment(t.envelope?.lodyHistory?.segmentId) &&
        t.envelope?.lodyHistory?.businessId === cfg.rustUserTurnId
    );
    assert.ok(
      rustUserTurn,
      `Rust user turn ${cfg.rustUserTurnId} not found in TS decrypted Roost stream (${parsedTurns.length} turns)`
    );
    assert.equal(rustUserTurn.sealed, true, 'Rust user turn must be sealed');
    const rustEntry = rustUserTurn.envelope.content as Record<string, any>;
    assert.ok(
      JSON.stringify(rustEntry).includes(cfg.rustUserText),
      `Rust user turn missing expected text ${cfg.rustUserText}`
    );
    const decodedKind1 = decodeE2eeIntentRecord(rustEntry.e2eeIntent);
    assert.ok(decodedKind1, `invalid Rust kind=1 e2eeIntent: ${String(rustEntry.e2eeIntent)}`);
    assert.equal(decodedKind1.kind, E2EE_INTENT_KIND.memberInput, 'expected kind=1 MemberInput');
    assert.equal(
      toHex(decodedKind1.signerDeviceId),
      cfg.rustSignerDeviceIdHex,
      'Rust kind=1 signerDeviceId mismatch'
    );
    const kind1DigestHex = turnExecutionDigest({
      inputConfig: rustEntry.inputConfig,
      derivedFrom: rustEntry.derivedFrom,
      scheduleRun: rustEntry.scheduleRun,
    });
    assert.ok(
      kind1DigestHex,
      `failed to compute TS turnExecutionDigest for ${JSON.stringify(rustEntry.inputConfig)}`
    );
    ok(
      verifyExecutionIntent(
        {
          kind: E2EE_INTENT_KIND.memberInput,
          genesis: ctx.genesis,
          workspaceId: state.workspaceId,
          targetMachineId: cfg.targetMachineId,
          scope: cfg.sessionId,
          messageId: cfg.rustUserTurnId,
          contentDigest: fromHex(kind1DigestHex),
          ledgerPosition: decodedKind1.ledgerPosition,
          ledgerHead: ok(Bytes.recordHash(decodedKind1.ledgerHead), 'kind1 ledgerHead'),
        },
        asRawBytes(rustDevice.keyBundle.signingPublicKey),
        decodedKind1.signature
      ),
      'TS verifyExecutionIntent(kind=1) on Rust sendTurn'
    );

    // 2. Verify Rust-authored permission_response + kind=4 PermissionResponse e2eeIntent in TypeScript.
    const rustPermTurn = parsedTurns.find(
      (t) =>
        t.envelope?.lodyHistory?.kind === 'permission_response' &&
        t.envelope?.lodyHistory?.businessId === cfg.rustPermRequestId
    );
    assert.ok(
      rustPermTurn,
      `Rust permission_response ${cfg.rustPermRequestId} not found in TS decrypted Roost stream`
    );
    assert.equal(rustPermTurn.sealed, true, 'Rust permission_response must be sealed');
    const primaryEntries = parsedTurns
      .filter(
        (t) =>
          t.envelope?.lodyHistory?.kind === 'message' &&
          isPrimarySegment(t.envelope?.lodyHistory?.segmentId)
      )
      .map((t) => t.envelope.content);
    const promptBinding = findPermissionResponsePromptInEntries(
      primaryEntries,
      cfg.rustPermRequestId
    );
    assert.ok(
      promptBinding,
      `failed to find permission prompt binding for ${cfg.rustPermRequestId}`
    );
    const rustOutcome = rustPermTurn.envelope.content?.outcome as Record<string, any>;
    assert.equal(rustOutcome?.optionId, cfg.rustPermOptionId, 'Rust permission optionId mismatch');
    const decodedKind4 = decodeE2eeIntentRecord(rustOutcome?.e2eeIntent);
    assert.ok(decodedKind4, `invalid Rust kind=4 e2eeIntent: ${String(rustOutcome?.e2eeIntent)}`);
    assert.equal(
      decodedKind4.kind,
      E2EE_INTENT_KIND.permissionResponse,
      'expected kind=4 PermissionResponse'
    );
    assert.equal(
      toHex(decodedKind4.signerDeviceId),
      cfg.rustSignerDeviceIdHex,
      'Rust kind=4 signerDeviceId mismatch'
    );
    const kind4DigestHex = permissionResponseDigest({
      outcome: rustOutcome,
      prompt: promptBinding,
    });
    assert.ok(kind4DigestHex, 'failed to compute TS permissionResponseDigest');
    ok(
      verifyExecutionIntent(
        {
          kind: E2EE_INTENT_KIND.permissionResponse,
          genesis: ctx.genesis,
          workspaceId: state.workspaceId,
          targetMachineId: cfg.targetMachineId,
          scope: cfg.sessionId,
          messageId: cfg.rustPermRequestId,
          contentDigest: fromHex(kind4DigestHex),
          ledgerPosition: decodedKind4.ledgerPosition,
          ledgerHead: ok(Bytes.recordHash(decodedKind4.ledgerHead), 'kind4 ledgerHead'),
        },
        asRawBytes(rustDevice.keyBundle.signingPublicKey),
        decodedKind4.signature
      ),
      'TS verifyExecutionIntent(kind=4) on Rust respondPermission'
    );

    // 3. Write TS-authored user turn (kind=1 e2eeIntent), TS-authored assistant turn (replying to
    //    `rustUserTurnId` with canary + permissionRequest), TS-authored `role: "system"` proposal
    //    notice turn, and TS-authored permission_response (kind=4 e2eeIntent).
    const nowIso = new Date().toISOString();
    const tsInputConfig = {
      agentConfigId: 'cfg-scripted-acp',
      cliType: 'custom',
      agentType: 'scripted-acp',
      prompt: cfg.tsUserCanary,
    };
    const tsKind1Digest = turnExecutionDigest({ inputConfig: tsInputConfig });
    assert.ok(tsKind1Digest, 'failed to compute TS kind=1 digest');
    const tsKind1Sig = await Effect.runPromise(
      signExecutionIntent({
        kind: E2EE_INTENT_KIND.memberInput,
        genesis: ctx.genesis,
        workspaceId: state.workspaceId,
        targetMachineId: cfg.targetMachineId,
        scope: cfg.sessionId,
        messageId: cfg.tsUserTurnId,
        contentDigest: fromHex(tsKind1Digest),
        ledgerPosition: ctx.ledgerPosition,
        ledgerHead: ctx.ledgerHead,
        signer: ctx.device.ledgerSigner,
      })
    );
    const tsKind1Intent = encodeE2eeIntentRecord({
      kind: E2EE_INTENT_KIND.memberInput,
      signerDeviceId: ctx.device.deviceId,
      ledgerPosition: ctx.ledgerPosition,
      ledgerHead: ctx.ledgerHead.toBytes(),
      signature: tsKind1Sig,
    });

    const tsUserEnvelope = {
      lodyHistory: {
        version: '1',
        kind: 'message',
        businessId: cfg.tsUserTurnId,
        segmentId: 'primary',
      },
      content: {
        id: cfg.tsUserTurnId,
        role: 'user',
        userId: cfg.userId,
        author: { kind: 'human', userId: cfg.userId },
        status: 'handled',
        read: true,
        finished: true,
        timestamp: nowIso,
        fileDiff: [],
        items: [{ type: 'text', text: cfg.tsUserCanary }],
        inputConfig: tsInputConfig,
        e2eeIntent: tsKind1Intent,
      },
      attachments: [],
    };
    const tsUserKey = Buffer.from(JSON.stringify(['message', cfg.tsUserTurnId, 'primary']));
    await stream.writeBatch([
      {
        kind: 'createOnce',
        key: tsUserKey,
        parents: [],
        contentJson: JSON.stringify(tsUserEnvelope),
      },
      { kind: 'sealOnce', key: tsUserKey, expectedNextSeq: 1n },
    ]);

    const tsPermToolCall = {
      type: 'tool_call',
      toolCallId: `tc-${cfg.tsPermRequestId}`,
      title: 'TS Native Roost Permission Check',
      kind: 'execute',
      status: 'pending',
      permissionRequest: {
        requestId: cfg.tsPermRequestId,
        options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' },
        ],
      },
    };
    const tsAssistantEnvelope = {
      lodyHistory: {
        version: '1',
        kind: 'message',
        businessId: cfg.tsAssistantTurnId,
        segmentId: 'primary',
      },
      content: {
        id: cfg.tsAssistantTurnId,
        role: 'assistant',
        userTurnId: cfg.rustUserTurnId,
        finished: true,
        timestamp: nowIso,
        items: [{ type: 'text', text: cfg.tsReplyCanary }, tsPermToolCall],
      },
      attachments: [],
    };
    const tsAssistantKey = Buffer.from(
      JSON.stringify(['message', cfg.tsAssistantTurnId, 'primary'])
    );
    await stream.writeBatch([
      {
        kind: 'createOnce',
        key: tsAssistantKey,
        parents: [],
        contentJson: JSON.stringify(tsAssistantEnvelope),
      },
      { kind: 'sealOnce', key: tsAssistantKey, expectedNextSeq: 1n },
    ]);

    const tsProposalEnvelope = {
      lodyHistory: {
        version: '1',
        kind: 'message',
        businessId: cfg.tsProposalEntryId,
        segmentId: 'primary',
      },
      content: {
        id: cfg.tsProposalEntryId,
        role: 'system',
        timestamp: nowIso,
        items: [
          {
            type: 'system_notice',
            itemId: cfg.tsProposalItemId,
            name: 'agent_role_proposal',
            meta: {
              roleId: 'role-ts-interop',
              requesterUserId: cfg.tsProposalRequesterUserId,
              command: {
                action: 'create',
                name: cfg.tsProposalTitle,
                description: 'TS interop encrypted Roost proposal',
                promptPrefix: 'TS interop encrypted Roost proposal',
                machineId: cfg.targetMachineId,
                agentConfigId: 'cfg-scripted-acp',
              },
            },
          },
        ],
      },
      attachments: [],
    };
    const tsProposalKey = Buffer.from(
      JSON.stringify(['message', cfg.tsProposalEntryId, 'primary'])
    );
    await stream.writeBatch([
      {
        kind: 'createOnce',
        key: tsProposalKey,
        parents: [],
        contentJson: JSON.stringify(tsProposalEnvelope),
      },
      { kind: 'sealOnce', key: tsProposalKey, expectedNextSeq: 1n },
    ]);

    const tsPromptBinding = findPermissionResponsePromptInEntries(
      [tsAssistantEnvelope.content],
      cfg.tsPermRequestId
    );
    assert.ok(tsPromptBinding, 'failed to extract TS prompt binding');
    const tsOutcomeUnsigned = { outcome: 'selected', optionId: 'allow-once' };
    const tsKind4Digest = permissionResponseDigest({
      outcome: tsOutcomeUnsigned,
      prompt: tsPromptBinding,
    });
    assert.ok(tsKind4Digest, 'failed to compute TS kind=4 digest');
    const tsKind4Sig = await Effect.runPromise(
      signExecutionIntent({
        kind: E2EE_INTENT_KIND.permissionResponse,
        genesis: ctx.genesis,
        workspaceId: state.workspaceId,
        targetMachineId: cfg.targetMachineId,
        scope: cfg.sessionId,
        messageId: cfg.tsPermRequestId,
        contentDigest: fromHex(tsKind4Digest),
        ledgerPosition: ctx.ledgerPosition,
        ledgerHead: ctx.ledgerHead,
        signer: ctx.device.ledgerSigner,
      })
    );
    const tsKind4Intent = encodeE2eeIntentRecord({
      kind: E2EE_INTENT_KIND.permissionResponse,
      signerDeviceId: ctx.device.deviceId,
      ledgerPosition: ctx.ledgerPosition,
      ledgerHead: ctx.ledgerHead.toBytes(),
      signature: tsKind4Sig,
    });
    const tsOwnerHex = toHex(adapter.owner).toLowerCase();
    const tsPermEnvelope = {
      lodyHistory: {
        version: '1',
        kind: 'permission_response',
        businessId: cfg.tsPermRequestId,
        segmentId: `response:${tsOwnerHex}`,
      },
      content: {
        assistantBusinessId: cfg.tsAssistantTurnId,
        outcome: {
          ...tsOutcomeUnsigned,
          e2eeIntent: tsKind4Intent,
        },
      },
      attachments: [],
    };
    const tsPermKey = Buffer.from(
      JSON.stringify(['permission_response', cfg.tsPermRequestId, `response:${tsOwnerHex}`])
    );
    await stream.writeBatch([
      {
        kind: 'createOnce',
        key: tsPermKey,
        parents: [],
        contentJson: JSON.stringify(tsPermEnvelope),
      },
      { kind: 'sealOnce', key: tsPermKey, expectedNextSeq: 1n },
    ]);

    const pushed = await adapter.syncStream(streamId, { timeoutMs: 15_000 });
    assert.equal(pushed, true, `TS peer failed to push ${streamId}`);

    console.log(
      JSON.stringify({
        ok: true,
        rustKind1Verified: true,
        rustKind4Verified: true,
        tsDeviceIdHex: ctx.deviceIdHex,
        tsOwnerHex,
        tsKind1Intent,
        tsKind4Intent,
      })
    );
  } finally {
    await adapter.closeAsync().catch(() => undefined);
    await ctx.closeAll();
  }
}

async function runSeedPagination(cfg: {
  stateDir: string;
  convexUrl: string;
  jwt: string;
  sessionId: string;
  totalPrimaries: number;
  supersededIndices: number[];
}) {
  const state = loadPeerState(cfg.stateDir);
  const ctx = await openAttachedNativeContext({
    stateDir: cfg.stateDir,
    convexUrl: cfg.convexUrl,
    jwt: cfg.jwt,
    state,
  });
  const adapter = new RepoRoostNativeClient(
    ctx.client,
    state.workspaceId,
    fromHex(state.roostSeedHex),
    { expectsCloudSync: true }
  );
  try {
    const streamId = getLoroSessionHistoryStreamId(
      state.workspaceId as never,
      cfg.sessionId as never
    );
    const stream = adapter.stream(streamId);
    const ownerHex = toHex(adapter.owner).toLowerCase();
    const supersededSet = new Set(cfg.supersededIndices);
    const expectedVisibleIds: string[] = [];
    const baseMs = Date.parse('2026-12-18T12:00:00.000Z');

    for (let i = 0; i < cfg.totalPrimaries; i += 1) {
      const padded = String(i).padStart(3, '0');
      const bid = `m4-turn-${padded}`;
      const isUser = i % 2 === 0;
      const tsIso = new Date(baseMs + i * 1_000).toISOString();
      const primaryEnv = {
        lodyHistory: {
          version: '1',
          kind: 'message',
          businessId: bid,
          segmentId: 'primary',
        },
        content: {
          id: bid,
          role: isUser ? 'user' : 'assistant',
          ...(isUser ? { status: 'handled', read: true } : {}),
          finished: true,
          timestamp: tsIso,
          items: [{ type: 'text', text: `Pagination body #${padded}` }],
        },
        attachments: [],
      };
      const primaryKey = Buffer.from(JSON.stringify(['message', bid, 'primary']));
      const refs = await stream.writeBatch([
        {
          kind: 'createOnce',
          key: primaryKey,
          parents: [],
          contentJson: JSON.stringify(primaryEnv),
        },
        { kind: 'sealOnce', key: primaryKey, expectedNextSeq: 1n },
      ]);
      const primaryTurnId = refs.updates[0].turnId;
      const primaryTurnIdHex = toHex(primaryTurnId).toLowerCase();

      if (supersededSet.has(i)) {
        const readRes = await stream.readTurns([primaryTurnId]);
        assert.equal(readRes[0]?.kind, 'found', `read primary ${bid} for supersession`);
        const sealedHash = readRes[0].kind === 'found' ? readRes[0].turn.sealed : null;
        assert.ok(sealedHash, `primary ${bid} missing sealed hash`);
        const supKey = Buffer.from(
          JSON.stringify(['supersession', `sup-${padded}`, 'supersession'])
        );
        const supEnv = {
          lodyHistory: {
            version: '1',
            kind: 'supersession',
            businessId: `sup-${padded}`,
            segmentId: 'supersession',
          },
          content: {
            version: '1',
            supersedes: [primaryTurnIdHex],
          },
          attachments: [],
        };
        await stream.writeBatch([
          {
            kind: 'createOnce',
            key: supKey,
            parents: [{ id: primaryTurnId, hash: sealedHash }],
            contentJson: JSON.stringify(supEnv),
          },
          { kind: 'sealOnce', key: supKey, expectedNextSeq: 1n },
        ]);
      } else {
        expectedVisibleIds.push(bid);
        if (!isUser && i % 4 === 1) {
          const stateSeg = `state:${primaryTurnIdHex}:${ownerHex}:patch-${padded}`;
          const stateKey = Buffer.from(JSON.stringify(['message', bid, stateSeg]));
          const stateEnv = {
            lodyHistory: {
              version: '1',
              kind: 'message',
              businessId: bid,
              segmentId: stateSeg,
            },
            content: {
              format: 'lody-message-state',
              version: 1,
              primaryTurnId: primaryTurnIdHex,
              patches: [
                {
                  kind: 'set',
                  path: [{ key: 'items' }, { index: 0 }, { key: 'text' }],
                  contentJson: JSON.stringify(`Patched pagination body #${padded}`),
                },
              ],
            },
            attachments: [],
          };
          await stream.writeBatch([
            {
              kind: 'createOnce',
              key: stateKey,
              parents: [],
              contentJson: JSON.stringify(stateEnv),
            },
            { kind: 'sealOnce', key: stateKey, expectedNextSeq: 1n },
          ]);
        }
        if (i % 6 === 0) {
          const permId = `perm-m4-${padded}`;
          const permSeg = `response:${ownerHex}`;
          const permKey = Buffer.from(JSON.stringify(['permission_response', permId, permSeg]));
          const permEnv = {
            lodyHistory: {
              version: '1',
              kind: 'permission_response',
              businessId: permId,
              segmentId: permSeg,
            },
            content: {
              assistantBusinessId: bid,
              outcome: { outcome: 'selected', optionId: 'allow-once' },
            },
            attachments: [],
          };
          await stream.writeBatch([
            {
              kind: 'createOnce',
              key: permKey,
              parents: [],
              contentJson: JSON.stringify(permEnv),
            },
            { kind: 'sealOnce', key: permKey, expectedNextSeq: 1n },
          ]);
        }
      }
    }

    const pushed = await adapter.syncStream(streamId, { timeoutMs: 20_000 });
    assert.equal(pushed, true, `TS peer failed to push pagination stream ${streamId}`);
    console.log(
      JSON.stringify({
        ok: true,
        expectedVisibleIds,
        ownerHex,
      })
    );
  } finally {
    await adapter.closeAsync().catch(() => undefined);
    await ctx.closeAll();
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      mode: { type: 'string' },
      config: { type: 'string' },
    },
  });
  const mode = values.mode;
  const configPath = values.config;
  assert.ok(
    mode && configPath,
    'Usage: --mode <prepare-join|setup-machines|verify-and-respond|seed-pagination> --config <path>'
  );
  const cfg = JSON.parse(readFileSync(configPath, 'utf8'));
  if (mode === 'prepare-join') {
    await runPrepareJoin(cfg);
  } else if (mode === 'setup-machines') {
    await runSetupMachines(cfg);
  } else if (mode === 'verify-and-respond') {
    await runVerifyAndRespond(cfg);
  } else if (mode === 'seed-pagination') {
    await runSeedPagination(cfg);
  } else {
    throw new Error(`Unknown mode: ${mode}`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});
