import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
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
  commitEpochKey,
  hashRecordBytes,
  prepareEpochEnvelope,
  prepareLedgerCommand,
  signGenesisRecord,
  signLedgerRecord,
  verifyLedger,
  type LedgerView,
} from '../../../packages/e2ee-core/src/protocol/index.ts';
import {
  createLoroStreamUrl,
  getLoroStreamIdForDocId,
} from '../../../packages/shared/src/loro-streams-routing.ts';
import { startFakeCloudServer } from './fake-cloud.mts';
import { startFakeE2eeCloud } from './fake-e2ee-cloud.mts';
import {
  Flock,
  createTinyPngBuffer,
  LoroDoc,
  getParityTarget,
  resolveRustBinary,
  startDaemon,
  waitUntil,
  type DaemonHandle,
} from './harness.mts';
import { createIsolatedE2eeSandbox, spawnRustDaemon, type DaemonRunInfo } from './e2ee-e2e-lib.mts';
import { jsonShape, startNodeTodayMcp } from './today-rich-parity-lib.mts';

const cliReq = createRequire(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '../../cli/package.json')
);
const { LoroText } = cliReq('loro-crdt');

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const unhex = (value: string) => Uint8Array.from(Buffer.from(value, 'hex'));
function ok<T, E>(result: Result.Result<T, E>): T {
  if (Result.isFailure(result)) throw result.failure;
  return result.success;
}

function configureTodayMentionStyle(doc: any) {
  doc.configTextStyle({ mention: { expand: 'none' } });
}

function readTodayNodesWithMentions(doc: any) {
  const tree = doc.getTree('outline');
  const walk = (node: any): any => {
    const textContainer = node.data.get('text');
    const rawText = String(textContainer?.toString() ?? '');
    const mentions: Array<{ kind: string; id: string }> = [];
    if (textContainer && typeof textContainer.toDelta === 'function') {
      for (const span of textContainer.toDelta()) {
        const mark = span?.attributes?.mention;
        if (typeof span?.insert === 'string' && mark && typeof mark === 'object') {
          for (const ch of span.insert) {
            if (ch === '\uFFFC' && mark.kind && mark.id) {
              mentions.push({ kind: String(mark.kind), id: String(mark.id) });
            }
          }
        }
      }
    }
    return {
      id: String(node.id),
      rawText,
      mentions,
      todo: node.data.get('todo'),
      children: (node.children() ?? []).map(walk),
    };
  };
  return tree.roots().map(walk);
}

test('Today normal cloud sync, mention parsing/resolution/edit-preservation, and reconnect', async (t) => {
  if (getParityTarget() !== 'rust') {
    t.skip('Rust-only Today cloud sync E2E');
    return;
  }

  const wsId = `ws-today-mention-${randomUUID().slice(0, 8)}`;
  const userId = 'u-today-owner';
  const otherUserId = 'u-today-other';
  const collabUserId = 'u-collab';
  const machineId = randomUUID();
  const cliToken = 'lody_cli_today_mention_tok';
  let blockTodayWrites = false;

  const fakeCloud = await startFakeCloudServer({
    workspaceId: wsId,
    userId,
    cliToken,
    onAuthorizeDsRequest: ({ method, url }) => {
      if (
        blockTodayWrites &&
        (method === 'POST' || method === 'PUT') &&
        url.includes(encodeURIComponent(`${wsId}:td:`))
      ) {
        return 'unavailable';
      }
      return 'allow';
    },
  });

  const tmpRoot = fs.mkdtempSync('/tmp/lp-today-norm-');
  const homeDir = path.join(tmpRoot, 'h');
  const dataDir = path.join(tmpRoot, 'd');
  let daemon: DaemonHandle | null = null;
  let remoteMetaCrdt: any = null;
  let tsSeedPeer: any = null;
  let rustPagePeer: any = null;

  const startConnectedDaemon = () =>
    startDaemon({
      target: 'rust',
      platform: 'cloud',
      tmpRoot,
      homeDir,
      dataDir,
      startupTimeoutMs: 40_000,
      extraEnv: {
        LODY_AUTH_URL: fakeCloud.baseUrl,
        LODY_AUTH_SITE_URL: fakeCloud.baseUrl,
        LODY_SERVER_URL: fakeCloud.baseUrl,
        LODY_LORO_STREAMS_WS_ENABLED: 'false',
      },
      beforeStart: ({ dataDir: d }) => {
        if (!fs.existsSync(path.join(d, 'machine-id'))) {
          fs.writeFileSync(path.join(d, 'machine-id'), `${machineId}\n`, 'utf8');
        }
        if (!fs.existsSync(path.join(d, 'credentials.json'))) {
          fs.writeFileSync(
            path.join(d, 'credentials.json'),
            JSON.stringify({
              version: 3,
              token: cliToken,
              user: { id: userId, email: 'today@lody.test', name: 'Today Owner' },
              machine: { machineId, machineName: 'today-rust-host' },
              createdAt: new Date().toISOString(),
            }),
            'utf8'
          );
        }
      },
    });

  try {
    daemon = await startConnectedDaemon();

    const remoteAuth = () => 'parity-cloud-streams-token';
    const metaUrl = `${fakeCloud.baseUrl}/ds/lody/${encodeURIComponent(`${wsId}:meta`)}`;
    const remoteMetaFlock = new Flock('ts-today-mention-peer');
    remoteMetaCrdt = new FlockStreamsCrdt({
      streamUrl: metaUrl,
      adapter: createFlockAdapter(remoteMetaFlock),
      auth: remoteAuth,
    });
    await remoteMetaCrdt.join();

    const waitForDaemonMeta = async (predicate: (localMeta: Flock) => boolean, label: string) => {
      await waitUntil(
        async () => {
          const dp = await daemon!.connectDataPlane();
          try {
            const joined = await dp.join(wsId, 'daemon-meta-check', { scope: 'meta' });
            const localMeta = new Flock('daemon-meta-check');
            if (joined.payload?.bundle) localMeta.importJson(joined.payload.bundle);
            return predicate(localMeta);
          } finally {
            dp.close();
          }
        },
        label,
        15_000
      );
    };

    const nowMs = Date.now();
    const sid = randomUUID();
    const accessibleSid = `ses_acc_${randomUUID().slice(0, 6)}`;
    const hiddenSid = `ses_hid_${randomUUID().slice(0, 6)}`;
    for (const [room, fields] of [
      [
        `session-${sid}`,
        {
          id: sid,
          machineId,
          userId,
          isArchived: false,
          createdAt: new Date(nowMs).toISOString(),
          status: { type: 'running' },
        },
      ],
      [
        `session-${accessibleSid}`,
        {
          id: accessibleSid,
          machineId,
          userId,
          title: 'Owner OAuth [Fix]',
          isArchived: false,
          lastMessageAt: nowMs - 1_000,
          lastReadAt: nowMs - 10_000,
        },
      ],
      [
        `session-${hiddenSid}`,
        {
          id: hiddenSid,
          machineId,
          userId: otherUserId,
          title: 'Other Secret Budget',
          isArchived: false,
          lastMessageAt: nowMs - 1_000,
        },
      ],
    ] as const) {
      remoteMetaFlock.set(['e', room], true);
      for (const [k, v] of Object.entries(fields)) {
        remoteMetaFlock.set(['m', room, k], v as any);
      }
    }
    await remoteMetaCrdt.syncBarrier?.();
    await waitForDaemonMeta(
      (m) =>
        m.get(['m', `session-${sid}`, 'id']) === sid &&
        m.get(['m', `session-${accessibleSid}`, 'title']) === 'Owner OAuth [Fix]' &&
        m.get(['m', `session-${hiddenSid}`, 'userId']) === otherUserId,
      'Rust daemon ingested sessions in Meta'
    );

    const callTodayRaw = async (
      tool: 'lody_today' | 'lody_today_edit',
      action: string,
      args: Record<string, unknown>
    ) => {
      const response = await daemon!.requestUds(
        daemon!.runInfo.controlSocketPath,
        'POST',
        '/mcp-control',
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: tool, arguments: { action, arguments: args } },
        },
        {
          'x-lody-local-token': daemon!.runInfo.token,
          'x-lody-local-control': '1',
          'x-lody-mcp-session-id': sid,
          'x-lody-mcp-workspace-id': wsId,
          'x-lody-mcp-machine-id': machineId,
          'x-lody-mcp-workdir-b64': Buffer.from(tmpRoot).toString('base64url'),
        },
        { timeoutMs: 15_000 }
      );
      assert.equal(response.status, 200, JSON.stringify(response));
      return JSON.parse(response.json.result.content[0].text);
    };

    const callToday = async (
      tool: 'lody_today' | 'lody_today_edit',
      action: string,
      args: Record<string, unknown>
    ) => {
      const result = await callTodayRaw(tool, action, args);
      assert.equal(result.ok, true, JSON.stringify(result));
      return result;
    };

    const tsDate = '2026-12-14';
    const tsDocId = `today-${encodeURIComponent(userId)}-${tsDate}`;
    const tsStreamUrl = `${fakeCloud.baseUrl}/ds/lody/${encodeURIComponent(`${wsId}:td:${encodeURIComponent(userId)}:${tsDate}`)}`;
    const tsDoc = new LoroDoc();
    configureTodayMentionStyle(tsDoc);
    const tsTree = tsDoc.getTree('outline');
    tsTree.enableFractionalIndex(4);
    const tsNode = tsTree.createNode();
    const tsText = tsNode.data.setContainer('text', new LoroText());
    tsText.applyDelta([
      { insert: 'Sync with ' },
      { insert: '\uFFFC', attributes: { mention: { kind: 'member', id: collabUserId } } },
      { insert: ' on ' },
      { insert: '\uFFFC', attributes: { mention: { kind: 'session', id: accessibleSid } } },
      { insert: ' and ' },
      { insert: '\uFFFC', attributes: { mention: { kind: 'session', id: hiddenSid } } },
    ]);
    tsDoc.commit();

    tsSeedPeer = new LoroStreamsCrdt({
      streamUrl: tsStreamUrl,
      adapter: createLoroDocAdapter(tsDoc),
      auth: remoteAuth,
    });
    await tsSeedPeer.join();
    await tsSeedPeer.syncBarrier?.();
    remoteMetaFlock.set(['e', tsDocId], true);
    remoteMetaFlock.set(['m', tsDocId, 'userId'], userId);
    remoteMetaFlock.set(['m', tsDocId, 'date'], tsDate);
    await remoteMetaCrdt.syncBarrier?.();
    await waitForDaemonMeta(
      (m) => m.get(['e', tsDocId]) === true,
      'Rust daemon ingested TS Today meta'
    );

    const readTs = await callToday('lody_today', 'read', { date: tsDate });
    assert.equal(readTs.exists, true);
    const renderedTsText = String(readTs.nodes[0].text);
    assert.ok(
      renderedTsText.includes(`[@${collabUserId}](lody://member/${collabUserId})`),
      renderedTsText
    );
    assert.ok(
      renderedTsText.includes(
        `[@Owner OAuth \\[Fix\\]](lody://session/${accessibleSid}?workspace=${wsId}) (unread)`
      ),
      renderedTsText
    );
    assert.ok(
      renderedTsText.includes(
        `[Unavailable session](lody://session/${hiddenSid}?workspace=${wsId})`
      ),
      renderedTsText
    );
    assert.ok(
      !renderedTsText.includes('Other Secret Budget'),
      'Hidden session title must not leak'
    );
    assert.deepEqual(
      readTs.nodes[0].mentions.map((m: any) => ({
        kind: m.kind,
        id: m.id,
        accessible: m.accessible,
        status: m.status,
      })),
      [
        { kind: 'member', id: collabUserId, accessible: undefined, status: undefined },
        { kind: 'session', id: accessibleSid, accessible: true, status: 'unread' },
        { kind: 'session', id: hiddenSid, accessible: false, status: undefined },
      ]
    );

    const searchAccessible = await callToday('lody_today', 'search', {
      date: tsDate,
      query: 'Owner OAuth',
    });
    assert.equal(searchAccessible.hits.length, 1);
    const searchHidden = await callToday('lody_today', 'search', {
      date: tsDate,
      query: 'Other Secret',
    });
    assert.equal(searchHidden.hits.length, 0);

    const rustDate = '2026-12-15';
    const rustStreamUrl = `${fakeCloud.baseUrl}/ds/lody/${encodeURIComponent(`${wsId}:td:${encodeURIComponent(userId)}:${rustDate}`)}`;
    const fencedInput = [
      `Review [@OAuth](lody://session/${accessibleSid}?workspace=${wsId}) with lody://member/${collabUserId}`,
      '```',
      `lody://session/${accessibleSid}?workspace=${wsId}`,
      '```',
    ].join('\n');
    const added = await callToday('lody_today_edit', 'add', {
      date: rustDate,
      text: fencedInput,
      todo: true,
    });
    assert.equal(added.sync, 'synced');
    const nodeId = added.createdIds[0] as string;

    const peerDoc = new LoroDoc();
    configureTodayMentionStyle(peerDoc);
    rustPagePeer = new LoroStreamsCrdt({
      streamUrl: rustStreamUrl,
      adapter: createLoroDocAdapter(peerDoc),
      auth: remoteAuth,
    });
    await rustPagePeer.join();
    await waitUntil(
      () => readTodayNodesWithMentions(peerDoc).length === 1,
      'TS peer received Rust Today page with mentions',
      10_000
    );
    const peerInitial = readTodayNodesWithMentions(peerDoc)[0];
    assert.deepEqual(peerInitial.mentions, [
      { kind: 'session', id: accessibleSid },
      { kind: 'member', id: collabUserId },
    ]);
    assert.ok(
      peerInitial.rawText.includes(
        `\`\`\`\nlody://session/${accessibleSid}?workspace=${wsId}\n\`\`\``
      ),
      `Fenced link must stay literal: ${peerInitial.rawText}`
    );

    const readRust = await callToday('lody_today', 'read', { date: rustDate });
    const renderedBeforeEdit = String(readRust.nodes[0].text);

    const dropRejected = await callTodayRaw('lody_today_edit', 'edit', {
      date: rustDate,
      ref: nodeId,
      text: `Review only lody://member/${collabUserId}`,
      expectText: renderedBeforeEdit,
    });
    assert.equal(dropRejected.ok, false);

    const swapRejected = await callTodayRaw('lody_today_edit', 'edit', {
      date: rustDate,
      ref: nodeId,
      text: `Review lody://session/${hiddenSid}?workspace=${wsId} with lody://member/${collabUserId}`,
      expectText: renderedBeforeEdit,
    });
    assert.equal(swapRejected.ok, false);

    const preservedEdit = await callToday('lody_today_edit', 'edit', {
      date: rustDate,
      ref: nodeId,
      text: `Updated review lody://session/${accessibleSid}?workspace=${wsId} with lody://member/${collabUserId}`,
      expectText: renderedBeforeEdit,
    });
    assert.equal(preservedEdit.sync, 'synced');
    assert.equal(preservedEdit.node.mentions.length, 2);

    blockTodayWrites = true;
    const reconnectPendingEdit = await callToday('lody_today_edit', 'edit', {
      date: rustDate,
      ref: nodeId,
      text: `Auto-replayed reconnect lody://session/${accessibleSid}?workspace=${wsId} with lody://member/${collabUserId}`,
      expectText: preservedEdit.node.text,
    });
    assert.equal(reconnectPendingEdit.sync, 'pending');
    const pendingRead = await callToday('lody_today', 'read', { date: rustDate });
    assert.ok(
      String(pendingRead.nodes[0]?.text).includes('Auto-replayed reconnect '),
      JSON.stringify(pendingRead)
    );
    assert.equal(pendingRead.nodes[0]?.mentions.length, 2, JSON.stringify(pendingRead));
    assert.equal(
      readTodayNodesWithMentions(peerDoc)[0]?.rawText,
      'Updated review \uFFFC with \uFFFC'
    );

    blockTodayWrites = false;
    await waitUntil(
      () => {
        const nodes = readTodayNodesWithMentions(peerDoc);
        return (
          nodes.length === 1 &&
          nodes[0].rawText === 'Auto-replayed reconnect \uFFFC with \uFFFC' &&
          nodes[0].mentions.length === 2
        );
      },
      'TS peer automatically received pending Today edit after outage cleared (no follow-up edit)',
      15_000
    );

    blockTodayWrites = true;
    const restartPendingEdit = await callToday('lody_today_edit', 'edit', {
      date: rustDate,
      ref: nodeId,
      text: `Auto-replayed restart lody://session/${accessibleSid}?workspace=${wsId}`,
      expectText: reconnectPendingEdit.node.text,
      allowDropMentions: true,
    });
    assert.equal(restartPendingEdit.sync, 'pending');
    assert.equal(
      readTodayNodesWithMentions(peerDoc)[0]?.rawText,
      'Auto-replayed reconnect \uFFFC with \uFFFC'
    );

    await daemon.stop({ preserveTmp: true });
    daemon = null;
    blockTodayWrites = false;
    daemon = await startConnectedDaemon();

    await waitUntil(
      () => {
        const nodes = readTodayNodesWithMentions(peerDoc);
        return (
          nodes.length === 1 &&
          nodes[0].rawText === 'Auto-replayed restart \uFFFC' &&
          nodes[0].mentions.length === 1 &&
          nodes[0].mentions[0].kind === 'session' &&
          nodes[0].mentions[0].id === accessibleSid
        );
      },
      'TS peer automatically received pending Today edit after daemon restart (no follow-up edit)',
      15_000
    );
    const readAfterRestart = await callToday('lody_today', 'read', { date: rustDate });
    assert.ok(
      String(readAfterRestart.nodes[0]?.text).includes('Auto-replayed restart '),
      JSON.stringify(readAfterRestart)
    );
    assert.equal(readAfterRestart.nodes[0]?.mentions.length, 1, JSON.stringify(readAfterRestart));
  } finally {
    await rustPagePeer?.close().catch(() => {});
    await tsSeedPeer?.close().catch(() => {});
    await remoteMetaCrdt?.close().catch(() => {});
    if (daemon) {
      await daemon.stop().catch(() => {});
    }
    await fakeCloud.close().catch(() => {});
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Today fake E2EE cloud sync, mentions, ciphertext opacity, and reconnect', async (t) => {
  if (getParityTarget() !== 'rust') {
    t.skip('Rust-only Today E2EE sync E2E');
    return;
  }

  const sandbox = createIsolatedE2eeSandbox();
  const wsId = `ws_today_e2ee_${randomUUID().slice(0, 8)}`;
  const accountId = `acct${randomBytes(4).toString('hex')}`;
  const otherUserId = 'acct_other_member';
  const collabUserId = 'acct_collab_member';
  const machineId = randomUUID();
  const cliToken = `lody_cli_today_e2ee_${randomUUID().slice(0, 8)}`;
  const todayCanary = `TODAY_E2EE_CANARY_${randomBytes(8).toString('hex')}`;
  const hiddenTitleCanary = `HIDDEN_SESSION_SECRET_${randomBytes(8).toString('hex')}`;

  const riverrun = await startDevServer({
    host: '127.0.0.1',
    port: 0,
    dbPath: sandbox.riverrunSqlitePath,
    protocol: 'http1',
  });
  sandbox.own(riverrun.close);
  const bucketRes = await fetch(`${riverrun.baseUrl}/ds/lody-ec`, { method: 'PUT' });
  assert.ok(bucketRes.ok, `Riverrun bucket init failed: ${bucketRes.status}`);

  const fakeCloudDir = path.join(sandbox.root, 'fake-e2ee-cloud');
  fs.mkdirSync(fakeCloudDir, { recursive: true });
  const cloud = await startFakeE2eeCloud({
    directory: fakeCloudDir,
    workspaceId: wsId,
    userId: accountId,
    cliToken,
    durableStreamsUpstreamUrl: riverrun.baseUrl,
    enableStreamsWebSocket: true,
  });
  sandbox.own(cloud.close);
  cloud.registerCanary('today-text', todayCanary);
  cloud.registerCanary('hidden-title', hiddenTitleCanary);

  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE records(position INTEGER PRIMARY KEY, record BLOB NOT NULL)');
  sandbox.own(async () => db.close());

  const wrappingKey = randomBytes(32);
  const custodyScope = Effect.runSync(Scope.make());
  sandbox.own(() => Effect.runPromise(Scope.close(custodyScope, Exit.void)));
  const custody = await Effect.runPromise(
    makeNodeE2eeCustody({
      directory: path.join(sandbox.root, 'owner-custody'),
      wrapper: {
        protection: 'os-keystore',
        wrap: async (value: string) => {
          const nonce = randomBytes(12);
          const cipher = createCipheriv('aes-256-gcm', wrappingKey, nonce);
          return Buffer.concat([nonce, cipher.update(value), cipher.final(), cipher.getAuthTag()]);
        },
        unwrap: async (value: Buffer) => {
          const decipher = createDecipheriv('aes-256-gcm', wrappingKey, value.subarray(0, 12));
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
    }).pipe(Scope.provide(custodyScope))
  );
  const preparedOwner = await Effect.runPromise(custody.prepareDevice());
  const membershipId = ok(Bytes.membershipId(randomBytes(16)));
  const userId = ok(accountUserId(accountId));
  const epoch0Key = randomBytes(32);
  const { genesis, record: genesisRecord } = await Effect.runPromise(
    signGenesisRecord({
      signer: preparedOwner.ledgerSigner,
      initialKey: ok(Bytes.epochKey(epoch0Key)),
      membershipId,
      userId,
    })
  );
  const owner = await Effect.runPromise(custody.retainDevice(genesis, preparedOwner));
  const ownerDeviceId = ok(Bytes.deviceId(owner.deviceId));
  const { credential: ownerCredential, credentialHash: ownerCredentialHash } =
    await Effect.runPromise(custody.prepareDeviceCredential(genesis, owner.deviceId));
  const epochs = new Map<number, Uint8Array>([[0, epoch0Key]]);
  const genesisHash = hex(genesis.toBytes());
  const records: Uint8Array[] = [genesisRecord];
  db.prepare('INSERT INTO records VALUES(?,?)').run(0, genesisRecord);
  const currentView = (): LedgerView =>
    ok(
      verifyLedger({
        anchor: genesis,
        records,
        checkpoint: { head: hashRecordBytes(records.at(-1)!), length: records.length },
      })
    );

  const convex = async (kind: 'action' | 'query', fnPath: string, args: unknown) => {
    const response = await fetch(`${cloud.baseUrl}/api/${kind}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${cliToken}`,
      },
      body: JSON.stringify({ path: fnPath, args: [args], format: 'convex_encoded_json' }),
    });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    assert.equal(result.status, 'success', JSON.stringify(result));
    return result.value;
  };

  await convex('action', 'e2eeWorkspaces:create', {
    accountId,
    name: 'Today E2EE Workspace',
    slug: `today-e2ee-${randomUUID().slice(0, 6)}`,
    requestId: `create-${randomUUID().slice(0, 6)}`,
    developerMode: true,
    genesisRecordHex: hex(genesisRecord),
    deviceCredentialHash: ownerCredentialHash,
  });

  const appendLedger = async (req: { recordHex: string; requestId: string }) => {
    const rec = Buffer.from(req.recordHex, 'hex');
    const committed = await convex('action', 'e2eeWorkspaces:appendRecord', {
      workspaceId: wsId,
      ...req,
    });
    assert.equal(committed.status, 'committed', JSON.stringify(committed));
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
  await appendLedger({ requestId: `cap-${randomUUID().slice(0, 6)}`, recordHex: hex(declare) });

  const cloudPort = createCloudE2eePort({
    authBaseUrl: cloud.baseUrl,
    authSiteUrl: cloud.baseUrl,
    token: cliToken,
    logger: getLogger('today-e2ee-test'),
  });

  const udsRequest = (
    run: DaemonRunInfo,
    reqPath: string,
    body: unknown,
    extraHeaders: Record<string, string> = {}
  ) =>
    new Promise<{ status: number; data: any; raw: string }>((resolve, reject) => {
      const payload = JSON.stringify(body);
      const httpMod = cliReq('node:http');
      const req = httpMod.request(
        {
          socketPath: run.controlSocketPath,
          path: reqPath,
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload),
            'x-lody-local-token': run.token,
            'x-lody-local-control': '1',
            ...extraHeaders,
          },
          timeout: 20_000,
        },
        (res: any) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            let data: any = null;
            try {
              data = JSON.parse(raw);
            } catch {}
            resolve({ status: res.statusCode ?? 0, data, raw });
          });
        }
      );
      req.on('error', reject);
      req.end(payload);
    });

  const makeEncryptedPeerConfig = async (
    resource: string,
    model: 'loro' | 'flock',
    roomIdObj: { kind: 'meta' } | { kind: 'doc'; docId: string }
  ) => {
    const namespace = `lody-e2ee:${genesisHash}`;
    const binding = await Effect.runPromise(
      makeStreamsUpdateBinding({
        genesis,
        resource,
        model,
        writeEpoch: 0,
        signer: owner.ledgerSigner,
        ledger: () => Effect.succeed(currentView()),
        readEpochKey: (epoch) => {
          const bytes = epochs.get(epoch);
          return bytes
            ? Effect.succeed(ok(Bytes.epochKey(bytes)))
            : Effect.fail(new Error(`missing epoch ${epoch}`));
        },
      }).pipe(Scope.provide(custodyScope))
    );
    return {
      readPolicy: 'encrypted-only' as const,
      writePolicy: 'encrypt' as const,
      provider: {
        maxSealOverheadBytes: binding.maxSealOverheadBytes,
        seal: async (req: any) =>
          Effect.runPromise(
            binding.seal({
              ...req,
              additionalData: (header: Uint8Array) =>
                encodeStreamsRoomAdditionalData(namespace, roomIdObj, req.additionalData(header)),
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
    };
  };

  let metaCrdt: any = null;
  let todayPeerCrdt: any = null;
  try {
    const daemonProc = await spawnRustDaemon({
      sandbox,
      cloudUrl: cloud.baseUrl,
      binaryPath: resolveRustBinary('lody'),
      devCustody: true,
      credentials: {
        cliToken,
        userId: accountId,
        machineId,
      },
      extraEnv: {
        LODY_LORO_STREAMS_WS_ENABLED: 'false',
      },
      startupTimeoutMs: 25_000,
    });
    const run = daemonProc.runInfo;

    const desktop = makeDesktopLocalPairing({
      db,
      workspaceId: wsId,
      genesis,
      signer: owner,
      ledgerSigner: owner.ledgerSigner,
      current: () => Effect.succeed(currentView()),
    });
    const context = await Effect.runPromise(desktop.context());
    const prep = await udsRequest(run, '/e2ee/pairing', {
      version: 2,
      type: 'prepare',
      accountId,
      workspaceId: wsId,
      machineId,
      ...context,
    });
    assert.equal(prep.status, 200, prep.raw);
    assert.equal(prep.data?.ok, true, prep.raw);
    const material = prep.data;
    await Effect.runPromise(desktop.stage({ ok: true, type: 'prepare', machineId, ...material }));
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
          recipient: ok(Bytes.deviceId(unhex(material.deviceId))),
        },
        key: ok(Bytes.epochKey(epoch0Key)),
        signer: owner.ledgerSigner,
        ledger: () => Effect.succeed(currentView()),
      })
    );
    await cloudPort.mailboxCall('put', {
      workspaceId: wsId,
      credential: ownerCredential,
      id: `0000${randomBytes(14).toString('hex')}`,
      frameHex: hex(envelope),
    });

    const act = await udsRequest(run, '/e2ee/pairing', {
      version: 2,
      type: 'activate',
      machineId,
      accountId,
      workspaceId: wsId,
      genesisHash,
      approverDeviceId: context.approverDeviceId,
      approverSigningPublicKey: context.approverSigningPublicKey,
      checkpointPosition: context.checkpointPosition,
      checkpointHash: context.checkpointHash,
      pairingSessionId: context.pairingSessionId,
      machineDeviceId: material.deviceId,
    });
    assert.equal(act.status, 200, act.raw);
    assert.equal(act.data?.ok, true, act.raw);

    const contentTokenRes = await convex('action', 'e2eeContent:contentStreamsToken', {
      workspaceId: wsId,
      credential: ownerCredential,
    });
    const contentToken = String(contentTokenRes.token);
    const gatewayBaseUrl = String(contentTokenRes.gatewayBaseUrl ?? cloud.baseUrl);

    const metaStreamUrl = createLoroStreamUrl({
      baseUrl: gatewayBaseUrl,
      bucketId: 'lody-ec',
      streamId: `${wsId}:meta`,
    });
    await fetch(metaStreamUrl, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${contentToken}`,
        'content-type': 'application/octet-stream',
      },
    });

    const metaFlock = new Flock('ts-e2ee-meta-peer');
    metaCrdt = new FlockStreamsCrdt({
      streamUrl: metaStreamUrl,
      adapter: createFlockAdapter(metaFlock),
      auth: contentToken,
      e2ee: await makeEncryptedPeerConfig('meta', 'flock', { kind: 'meta' }),
    });
    await metaCrdt.join();

    const nowMs = Date.now();
    const invokingSid = randomUUID();
    const accessibleSid = `ses_e2ee_acc_${randomUUID().slice(0, 6)}`;
    const hiddenSid = `ses_e2ee_hid_${randomUUID().slice(0, 6)}`;
    for (const [room, fields] of [
      [
        `session-${invokingSid}`,
        {
          id: invokingSid,
          machineId,
          userId: accountId,
          isArchived: false,
          createdAt: new Date(nowMs).toISOString(),
          status: { type: 'running' },
        },
      ],
      [
        `session-${accessibleSid}`,
        {
          id: accessibleSid,
          machineId,
          userId: accountId,
          title: 'E2EE Accessible Task',
          isArchived: false,
          lastMessageAt: nowMs - 1_000,
          lastReadAt: nowMs - 10_000,
        },
      ],
      [
        `session-${hiddenSid}`,
        {
          id: hiddenSid,
          machineId,
          userId: otherUserId,
          title: hiddenTitleCanary,
          isArchived: false,
          lastMessageAt: nowMs - 1_000,
        },
      ],
    ] as const) {
      metaFlock.set(['e', room], true);
      for (const [k, v] of Object.entries(fields)) {
        metaFlock.set(['m', room, k], v as any);
      }
    }
    await metaCrdt.syncBarrier?.();

    const callToday = async (
      tool: 'lody_today' | 'lody_today_edit',
      action: string,
      args: Record<string, unknown>
    ) => {
      const res = await udsRequest(
        daemonProc.runInfo,
        '/mcp-control',
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: tool, arguments: { action, arguments: args } },
        },
        {
          'x-lody-mcp-session-id': invokingSid,
          'x-lody-mcp-workspace-id': wsId,
          'x-lody-mcp-machine-id': machineId,
          'x-lody-mcp-workdir-b64': Buffer.from(sandbox.root).toString('base64url'),
        }
      );
      assert.equal(res.status, 200, res.raw);
      return JSON.parse(res.data.result.content[0].text);
    };

    await waitUntil(
      async () => {
        const res = await callToday('lody_today', 'list', {});
        return res.ok === true;
      },
      'Rust E2EE daemon ready for Today MCP',
      20_000
    );

    const rustDate = '2026-12-15';
    const todayDocId = `today-${encodeURIComponent(accountId)}-${rustDate}`;
    const addRes = await callToday('lody_today_edit', 'add', {
      date: rustDate,
      todo: true,
      text: `${todayCanary} with lody://member/${collabUserId} on lody://session/${accessibleSid}?workspace=${wsId} and lody://session/${hiddenSid}?workspace=${wsId}`,
    });
    assert.equal(addRes.ok, true, JSON.stringify(addRes));
    assert.equal(addRes.sync, 'synced');
    const nodeId = addRes.createdIds[0] as string;

    const readRes = await callToday('lody_today', 'read', { date: rustDate });
    assert.equal(readRes.ok, true, JSON.stringify(readRes));
    const rendered = String(readRes.nodes[0].text);
    assert.ok(rendered.includes(todayCanary), rendered);
    assert.ok(
      rendered.includes(
        `[@E2EE Accessible Task](lody://session/${accessibleSid}?workspace=${wsId}) (unread)`
      ),
      rendered
    );
    assert.ok(
      rendered.includes(`[Unavailable session](lody://session/${hiddenSid}?workspace=${wsId})`),
      rendered
    );
    assert.ok(!rendered.includes(hiddenTitleCanary), 'Hidden session title must never leak');

    const todayStreamUrl = createLoroStreamUrl({
      baseUrl: gatewayBaseUrl,
      bucketId: 'lody-ec',
      streamId: getLoroStreamIdForDocId(wsId, todayDocId),
    });
    const peerDoc = new LoroDoc();
    configureTodayMentionStyle(peerDoc);
    todayPeerCrdt = new LoroStreamsCrdt({
      streamUrl: todayStreamUrl,
      adapter: createLoroDocAdapter(peerDoc),
      auth: contentToken,
      e2ee: await makeEncryptedPeerConfig(`doc:${todayDocId}`, 'loro', {
        kind: 'doc',
        docId: todayDocId,
      }),
    });
    await todayPeerCrdt.join();
    await waitUntil(
      () => readTodayNodesWithMentions(peerDoc).length === 1,
      'Independent TS E2EE peer decrypted Rust Today page',
      15_000
    );
    const decryptedNode = readTodayNodesWithMentions(peerDoc)[0];
    assert.ok(decryptedNode.rawText.includes(todayCanary));
    assert.deepEqual(decryptedNode.mentions, [
      { kind: 'member', id: collabUserId },
      { kind: 'session', id: accessibleSid },
      { kind: 'session', id: hiddenSid },
    ]);

    const peerTree = peerDoc.getTree('outline');
    const peerNode2 = peerTree.createNode();
    const peerText2 = peerNode2.data.setContainer('text', new LoroText());
    peerText2.applyDelta([
      { insert: `From TS E2EE peer ` },
      { insert: '\uFFFC', attributes: { mention: { kind: 'member', id: collabUserId } } },
    ]);
    peerDoc.commit();
    await todayPeerCrdt.syncBarrier?.();

    const readAfterPeerPush = await callToday('lody_today', 'read', { date: rustDate });
    assert.equal(readAfterPeerPush.nodes.length, 2, JSON.stringify(readAfterPeerPush));
    assert.equal(
      readAfterPeerPush.nodes[1].text,
      `From TS E2EE peer [@${collabUserId}](lody://member/${collabUserId})`
    );

    const pendingDate = '2026-12-16';
    const pendingDocId = `today-${encodeURIComponent(accountId)}-${pendingDate}`;
    const pendingStreamUrl = createLoroStreamUrl({
      baseUrl: gatewayBaseUrl,
      bucketId: 'lody-ec',
      streamId: getLoroStreamIdForDocId(wsId, pendingDocId),
    });
    const pendingPath = new URL(pendingStreamUrl).pathname;
    const stopPendingOutage = cloud.failWhile(pendingPath, 503, { methods: ['PUT', 'POST'] });
    try {
      const pendingAdd = await callToday('lody_today_edit', 'add', {
        date: pendingDate,
        todo: true,
        text: `${todayCanary} pending-restart E2EE with lody://member/${collabUserId} on lody://session/${accessibleSid}?workspace=${wsId}`,
      });
      assert.equal(pendingAdd.ok, true, JSON.stringify(pendingAdd));
      assert.equal(pendingAdd.sync, 'pending');

      const pendingLocalRead = await callToday('lody_today', 'read', { date: pendingDate });
      assert.equal(pendingLocalRead.ok, true, JSON.stringify(pendingLocalRead));
      assert.ok(
        String(pendingLocalRead.nodes[0]?.text).includes(todayCanary),
        JSON.stringify(pendingLocalRead)
      );

      const beforeRestartRemote = await fetch(pendingStreamUrl, {
        headers: { authorization: `Bearer ${contentToken}` },
      });
      assert.equal(beforeRestartRemote.status, 404);

      await daemonProc.restart(() => {
        stopPendingOutage();
      });
    } finally {
      stopPendingOutage();
    }

    const pendingPeerDoc = new LoroDoc();
    configureTodayMentionStyle(pendingPeerDoc);
    const pendingPeerCrdt = new LoroStreamsCrdt({
      streamUrl: pendingStreamUrl,
      adapter: createLoroDocAdapter(pendingPeerDoc),
      auth: contentToken,
      e2ee: await makeEncryptedPeerConfig(`doc:${pendingDocId}`, 'loro', {
        kind: 'doc',
        docId: pendingDocId,
      }),
    });
    try {
      await waitUntil(
        async () => {
          try {
            await pendingPeerCrdt.sync();
          } catch {
            return false;
          }
          const nodes = readTodayNodesWithMentions(pendingPeerDoc);
          return nodes.some(
            (n: any) =>
              n.rawText.includes(`${todayCanary} pending-restart E2EE`) && n.mentions.length === 2
          );
        },
        'Independent TS E2EE peer automatically decrypted pending Today page after daemon restart (no follow-up edit)',
        20_000
      );
    } finally {
      await pendingPeerCrdt.close().catch(() => {});
    }

    const reconnectDate = '2026-12-17';
    const reconnectDocId = `today-${encodeURIComponent(accountId)}-${reconnectDate}`;
    const reconnectStreamUrl = createLoroStreamUrl({
      baseUrl: gatewayBaseUrl,
      bucketId: 'lody-ec',
      streamId: getLoroStreamIdForDocId(wsId, reconnectDocId),
    });
    const reconnectPath = new URL(reconnectStreamUrl).pathname;
    const stopReconnectOutage = cloud.failWhile(reconnectPath, 503, {
      methods: ['PUT', 'POST'],
    });
    try {
      const reconnectAdd = await callToday('lody_today_edit', 'add', {
        date: reconnectDate,
        todo: true,
        text: `${todayCanary} pending-reconnect E2EE with lody://member/${collabUserId}`,
      });
      assert.equal(reconnectAdd.ok, true, JSON.stringify(reconnectAdd));
      assert.equal(reconnectAdd.sync, 'pending');

      const duringOutageRemote = await fetch(reconnectStreamUrl, {
        headers: { authorization: `Bearer ${contentToken}` },
      });
      assert.equal(duringOutageRemote.status, 404);
    } finally {
      stopReconnectOutage();
    }

    const reconnectPeerDoc = new LoroDoc();
    configureTodayMentionStyle(reconnectPeerDoc);
    const reconnectPeerCrdt = new LoroStreamsCrdt({
      streamUrl: reconnectStreamUrl,
      adapter: createLoroDocAdapter(reconnectPeerDoc),
      auth: contentToken,
      e2ee: await makeEncryptedPeerConfig(`doc:${reconnectDocId}`, 'loro', {
        kind: 'doc',
        docId: reconnectDocId,
      }),
    });
    try {
      await waitUntil(
        async () => {
          try {
            await reconnectPeerCrdt.sync();
          } catch {
            return false;
          }
          const nodes = readTodayNodesWithMentions(reconnectPeerDoc);
          return nodes.some(
            (n: any) =>
              n.rawText.includes(`${todayCanary} pending-reconnect E2EE`) && n.mentions.length === 1
          );
        },
        'Independent TS E2EE peer automatically decrypted pending Today page after in-process outage (no follow-up edit)',
        20_000
      );
    } finally {
      await reconnectPeerCrdt.close().catch(() => {});
    }

    // Today images in an encrypted workspace: the Rust daemon and the Node CLI both seal
    // the image into chunks behind the attachment grant, read it back, and reply alike.
    const imagePath = path.join(sandbox.root, 'e2ee-diagram.png');
    fs.writeFileSync(imagePath, createTinyPngBuffer());
    const nodeToday = await startNodeTodayMcp({
      root: path.join(sandbox.root, 'node-today'),
      workspaceId: wsId,
      userId: accountId,
      contentMode: 'e2ee',
      // This workspace is seeded without a catalog slug, so neither surface writes webUrl.
      workspaceSlug: '',
      webOrigin: 'https://lody.ai',
      apiBaseUrl: cloud.baseUrl,
      plaintextToken: cliToken,
      attachmentToken: async () =>
        String(
          (
            await convex('action', 'e2eeContent:contentStreamsToken', {
              workspaceId: wsId,
              credential: ownerCredential,
            })
          ).attachmentToken
        ),
    });
    try {
      const imageJourney = async (
        call: (
          tool: 'lody_today' | 'lody_today_edit',
          action: string,
          args: object
        ) => Promise<any>,
        date: string
      ) => {
        const added = await call('lody_today_edit', 'add', { date, text: 'sealed diagram' });
        assert.equal(added.ok, true, JSON.stringify(added));
        const target = added.createdLinks[0] as string;
        const uploadImage = await call('lody_today_edit', 'uploadImage', {
          target,
          path: imagePath,
          alt: 'sealed',
        });
        assert.equal(uploadImage.ok, true, JSON.stringify(uploadImage));
        const getImage = await call('lody_today', 'getImage', { target });
        assert.equal(getImage.ok, true, JSON.stringify(getImage));
        assert.deepEqual(fs.readFileSync(getImage.path), createTinyPngBuffer());
        const sealed = [...cloud.todayAssets.chunks.entries()].filter(([key]) =>
          key.includes(String(uploadImage.node.image.assetId))
        );
        assert.ok(sealed.length > 0, 'the image is stored as encrypted chunks');
        for (const [, chunk] of sealed) {
          assert.equal(chunk.includes(createTinyPngBuffer().subarray(0, 16)), false);
        }
        const editImage = await call('lody_today_edit', 'editImage', { target, alt: '' });
        assert.equal(editImage.ok, true, JSON.stringify(editImage));
        assert.equal(editImage.node.image.assetId, uploadImage.node.image.assetId);
        assert.equal(editImage.node.image.alt, undefined, 'an empty alt removes it');
        return { uploadImage, getImage, editImage };
      };
      const rustImage = await imageJourney(callToday, '2026-12-18');
      const nodeImage = await imageJourney(nodeToday.call, '2026-12-19');
      for (const name of ['uploadImage', 'getImage', 'editImage'] as const) {
        assert.deepEqual(
          jsonShape(rustImage[name]),
          jsonShape(nodeImage[name]),
          `${name}: rust ${JSON.stringify(rustImage[name])} node ${JSON.stringify(nodeImage[name])}`
        );
      }
    } finally {
      await nodeToday.close();
    }

    assert.deepEqual(
      cloud.getViolations(),
      [],
      `Plaintext Today/session canary leaked to fake E2EE cloud: ${JSON.stringify(cloud.getViolations())}`
    );

    void daemonProc;
  } finally {
    await todayPeerCrdt?.close().catch(() => {});
    await metaCrdt?.close().catch(() => {});
    await sandbox.close();
  }
});
