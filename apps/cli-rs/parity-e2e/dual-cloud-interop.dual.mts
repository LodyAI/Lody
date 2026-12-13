/**
 * Dual-daemon interop: a real TS daemon and a real connected Rust daemon share one workspace
 * through one loopback fake cloud. Each daemon has its own HOME and LODY_DATA_DIR; nothing is
 * shared on disk and no document is imported by hand. Run only through `run-dual.mts`.
 *
 * Per direction, the caller daemon receives the user turn and session meta through its own
 * local data plane (the renderer's path) with `machineId` bound to the executor machine. The
 * executor must pick the turn up from the cloud, run its own registered Agent, and the caller
 * must observe the reply through its data plane. The executor is then restarted on the same
 * directories and must execute a second turn. Plaintext `loro` history only: Roost history
 * (`{ws}:sh:{sid}`) is not synced by the Rust daemon yet.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  Flock,
  LoroDoc,
  appendSessionUserTurn,
  createGitFixtureRepo,
  createMockAcpV2Script,
  registerMockAcpV2,
  startDaemon,
  waitUntil,
  type DaemonHandle,
  type DataPlaneTestClient,
  type ParityTarget,
} from './harness.mts';
import { startFakeCloudServer, type FakeCloudServer } from './fake-cloud.mts';

const TS_CLI = process.env.LODY_DUAL_TS_CLI;
const RUST_BIN = process.env.LODY_DUAL_RUST_BIN;
if (!TS_CLI || !RUST_BIN) {
  throw new Error('LODY_DUAL_TS_CLI and LODY_DUAL_RUST_BIN are required; use run-dual.mts.');
}

const TURN_TIMEOUT_MS = 60_000;
const AGENT_CONFIG_ID = 'cfg-dual-v2';

interface Cloud {
  fake: FakeCloudServer;
  wsId: string;
  userId: string;
  cliToken: string;
}

interface DualNode {
  target: ParityTarget;
  machineId: string;
  daemon: DaemonHandle;
  /** One line is appended each time this daemon launches the mock Agent. */
  launchMarker: string;
}

async function startCloud(): Promise<Cloud> {
  const wsId = `ws-dual-${crypto.randomUUID().slice(0, 8)}`;
  const userId = 'user-dual-1';
  const cliToken = 'lody_cli_dual_token';
  const fake = await startFakeCloudServer({ workspaceId: wsId, userId, cliToken });
  return { fake, wsId, userId, cliToken };
}

const mfStreamPath = (cloud: Cloud, machineId: string) =>
  `/ds/lody/${encodeURIComponent(`${cloud.wsId}:mf:${machineId}`)}`;

async function startCloudDaemon(
  cloud: Cloud,
  target: ParityTarget,
  machineId: string,
  dirs?: { tmpRoot: string; homeDir: string; dataDir: string }
): Promise<DaemonHandle> {
  return await startDaemon({
    target,
    platform: 'cloud',
    nodeEntry: TS_CLI,
    rustBin: RUST_BIN,
    startupTimeoutMs: 40_000,
    ...(dirs ?? {}),
    extraEnv: {
      LODY_AUTH_URL: cloud.fake.baseUrl,
      LODY_AUTH_SITE_URL: cloud.fake.baseUrl,
      LODY_SERVER_URL: cloud.fake.baseUrl,
      LODY_LORO_STREAMS_WS_ENABLED: 'false',
    },
    beforeStart: dirs
      ? undefined
      : ({ dataDir }) => {
          fs.writeFileSync(path.join(dataDir, 'machine-id'), `${machineId}\n`, 'utf8');
          fs.writeFileSync(
            path.join(dataDir, 'credentials.json'),
            JSON.stringify({
              version: 3,
              token: cloud.cliToken,
              user: { id: cloud.userId, email: 'dual@lody.test', name: 'Dual User' },
              machine: { machineId, machineName: `dual-${target}` },
              createdAt: new Date().toISOString(),
            }),
            'utf8'
          );
        },
  });
}

async function startNode(cloud: Cloud, target: ParityTarget): Promise<DualNode> {
  const machineId = crypto.randomUUID();
  const before = cloud.fake.requests.length;
  const daemon = await startCloudDaemon(cloud, target, machineId);
  assert.equal(daemon.machineId, machineId, `${target} daemon must keep the seeded machine id`);
  // Proves this daemon is a cloud composition actually talking to the fake cloud.
  await waitUntil(
    () =>
      cloud.fake.requests
        .slice(before)
        .some((r) => r.url.startsWith(mfStreamPath(cloud, machineId))),
    `${target} daemon reached the fake cloud with its machine flock stream`,
    TURN_TIMEOUT_MS
  );
  const launchMarker = path.join(daemon.tmpRoot, 'agent-launches.log');
  return { target, machineId, daemon, launchMarker };
}

/**
 * Registers a daemon's own Agent and local project on that daemon. Both sides get the same
 * Agent id, so a caller that wrongly claimed a session bound elsewhere could run it; the Agent
 * command is a wrapper that records each launch before running the shared mock ACP script.
 */
async function prepareMachine(cloud: Cloud, node: DualNode) {
  const { daemon } = node;
  const mockPath = createMockAcpV2Script(daemon.tmpRoot);
  const wrapperPath = path.join(daemon.tmpRoot, 'agent-launch-wrapper.mjs');
  fs.writeFileSync(
    wrapperPath,
    [
      "import fs from 'node:fs';",
      "import { pathToFileURL } from 'node:url';",
      `fs.appendFileSync(${JSON.stringify(node.launchMarker)}, process.pid + '\\n');`,
      `await import(pathToFileURL(${JSON.stringify(mockPath)}).href);`,
      '',
    ].join('\n'),
    'utf8'
  );
  const scoped = { ...daemon, workspaceId: cloud.wsId };
  const dp = await daemon.connectDataPlane();
  try {
    await registerMockAcpV2(scoped, dp, [
      { id: AGENT_CONFIG_ID, name: 'Dual Mock V2', args: [wrapperPath] },
    ]);
  } finally {
    dp.close();
  }
  const repoDir = createGitFixtureRepo(daemon.tmpRoot);
  const addRes = await daemon.projectControl({
    type: 'local-project/add',
    machineId: node.machineId,
    rootPath: repoDir,
    workspace: cloud.wsId,
  });
  assert.equal(addRes.status, 200, JSON.stringify(addRes.json));
  return { localProjectId: addRes.json.result.localProjectId as string, repoDir };
}

/** Caller-side view of one session room, kept current from the caller's data-plane frames. */
class CallerRoom {
  readonly doc = new LoroDoc();
  private cursor = 0;
  private readonly dp: DataPlaneTestClient;
  private readonly roomId: string;
  constructor(dp: DataPlaneTestClient, roomId: string) {
    this.dp = dp;
    this.roomId = roomId;
  }

  absorb() {
    const msgs = this.dp.messages;
    for (; this.cursor < msgs.length; this.cursor++) {
      const m = msgs[this.cursor]!;
      if (m.room?.scope !== 'doc' || m.room.docId !== this.roomId) continue;
      const carriesDoc = m.type === 'update' || m.type === 'joined';
      if (carriesDoc && typeof m.payload?.dataBase64 === 'string') {
        this.doc.import(Buffer.from(m.payload.dataBase64, 'base64'));
      }
    }
  }

  history(): any[] {
    this.absorb();
    const json = this.doc.toJSON() as any;
    return Array.isArray(json.history) ? json.history : [];
  }
}

function replyText(turn: any): string {
  return (Array.isArray(turn?.items) ? turn.items : [])
    .filter((i: any) => i?.type === 'text' && typeof i.text === 'string')
    .map((i: any) => i.text)
    .join('');
}

const toBase64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const metaBundle = (meta: any) => ({ kind: 'flock-json' as const, bundle: meta.exportJson() });

function launchCount(node: DualNode): number {
  if (!fs.existsSync(node.launchMarker)) return 0;
  return fs.readFileSync(node.launchMarker, 'utf8').split('\n').filter(Boolean).length;
}

async function waitForReply(room: CallerRoom, turnId: string, prompt: string, label: string) {
  const reply = await waitUntil(
    () =>
      room
        .history()
        .find((h) => h.role === 'assistant' && h.userTurnId === turnId && h.finished === true),
    label,
    TURN_TIMEOUT_MS
  );
  const text = replyText(reply);
  assert.ok(text.includes(prompt), `${label}: unexpected reply text ${text}`);
  const hist = room.history();
  assert.equal(
    hist.filter((h) => h.role === 'user' && h.id === turnId).length,
    1,
    `${label}: user turn duplicated`
  );
  assert.equal(
    hist.filter((h) => h.role === 'assistant' && h.userTurnId === turnId).length,
    1,
    `${label}: more than one executor answered`
  );
  return reply;
}

async function runDirection(callerTarget: ParityTarget, executorTarget: ParityTarget) {
  const cloud = await startCloud();
  const nodes: DualNode[] = [];
  let callerDp: DataPlaneTestClient | null = null;
  try {
    const caller = await startNode(cloud, callerTarget);
    nodes.push(caller);
    const executor = await startNode(cloud, executorTarget);
    nodes.push(executor);
    assert.notEqual(caller.daemon.dataDir, executor.daemon.dataDir);
    assert.notEqual(caller.daemon.homeDir, executor.daemon.homeDir);

    await prepareMachine(cloud, caller);
    const { localProjectId, repoDir } = await prepareMachine(cloud, executor);

    const sid = crypto.randomUUID();
    const roomId = `session-${sid}`;
    const sessionRoom = { scope: 'doc' as const, docId: roomId };
    const peer = `dual-renderer-${callerTarget}`;
    callerDp = await caller.daemon.connectDataPlane();
    await callerDp.join(cloud.wsId, peer, { scope: 'meta' });
    await callerDp.join(cloud.wsId, peer, sessionRoom);
    const room = new CallerRoom(callerDp, roomId);

    // Turn 1: written into the caller daemon, bound to the executor machine.
    const turn1 = `dual-turn-1-${callerTarget}-to-${executorTarget}`;
    const prompt1 = `Hello from ${callerTarget} to ${executorTarget}`;
    room.absorb();
    const before1 = room.doc.oplogVersion();
    appendSessionUserTurn(room.doc, sid, turn1, prompt1, { userId: cloud.userId });
    callerDp.sendUpdate(cloud.wsId, peer, sessionRoom, {
      kind: 'doc-update',
      dataBase64: toBase64(room.doc.export({ mode: 'update', from: before1 })),
    });
    const meta = new Flock(peer);
    meta.set(['e', roomId], true);
    meta.set(['m', roomId, 'id'], sid);
    meta.set(['m', roomId, 'machineId'], executor.machineId);
    meta.set(['m', roomId, 'userId'], cloud.userId);
    meta.set(['m', roomId, 'cliType'], 'custom');
    meta.set(['m', roomId, 'agentType'], 'mock-parity-v2');
    meta.set(['m', roomId, 'agentConfigId'], AGENT_CONFIG_ID);
    meta.set(['m', roomId, 'isArchived'], false);
    meta.set(['m', roomId, 'createdAt'], new Date().toISOString());
    meta.set(['m', roomId, 'status'], { type: 'initializing' });
    meta.set(['m', roomId, 'historyBackend'], 'loro');
    meta.set(['m', roomId, 'latestUserMsgId'], turn1);
    meta.set(['m', roomId, 'project'], {
      type: 'local',
      id: localProjectId,
      name: 'dual-repo',
      path: repoDir,
    });
    callerDp.sendUpdate(cloud.wsId, peer, { scope: 'meta' }, metaBundle(meta));

    await waitForReply(
      room,
      turn1,
      prompt1,
      `turn 1 executed by ${executorTarget}, observed on ${callerTarget}`
    );
    assert.ok(launchCount(executor) >= 1, `${executorTarget} executor never launched its Agent`);

    // Reconnect: the executor restarts on its own directories and must still own the session.
    const dirs = {
      tmpRoot: executor.daemon.tmpRoot,
      homeDir: executor.daemon.homeDir,
      dataDir: executor.daemon.dataDir,
    };
    await executor.daemon.stop({ preserveTmp: true });
    executor.daemon = await startCloudDaemon(cloud, executorTarget, executor.machineId, dirs);
    assert.equal(
      executor.daemon.machineId,
      executor.machineId,
      'executor machine id changed across restart'
    );

    const turn2 = `dual-turn-2-${callerTarget}-to-${executorTarget}`;
    const prompt2 = `Second turn after ${executorTarget} restart`;
    room.absorb();
    const before2 = room.doc.oplogVersion();
    appendSessionUserTurn(room.doc, sid, turn2, prompt2, { userId: cloud.userId });
    callerDp.sendUpdate(cloud.wsId, peer, sessionRoom, {
      kind: 'doc-update',
      dataBase64: toBase64(room.doc.export({ mode: 'update', from: before2 })),
    });
    meta.set(['m', roomId, 'latestUserMsgId'], turn2);
    callerDp.sendUpdate(cloud.wsId, peer, { scope: 'meta' }, metaBundle(meta));

    await waitForReply(room, turn2, prompt2, `turn 2 executed by restarted ${executorTarget}`);
    // Turn 1 must not have been re-run by the restarted executor.
    assert.equal(
      room.history().filter((h) => h.role === 'assistant' && h.userTurnId === turn1).length,
      1,
      'turn 1 was executed again after the executor restart'
    );
    assert.equal(
      launchCount(caller),
      0,
      `caller ${callerTarget} launched an Agent for a session bound elsewhere`
    );
  } catch (err) {
    for (const node of nodes) {
      const tail = node.daemon.stderr().slice(-3000);
      console.error(`--- ${node.target} daemon (${node.machineId}) stderr tail ---\n${tail}`);
    }
    throw err;
  } finally {
    callerDp?.close();
    for (const node of nodes.reverse()) {
      await node.daemon.stop().catch(() => {});
    }
    await cloud.fake.close();
  }
}

test('dual.1 TS caller -> cloud -> Rust executor, turn 2 after Rust restart', async () => {
  await runDirection('node', 'rust');
});

test('dual.2 Rust caller -> cloud -> TS executor, turn 2 after TS restart', async () => {
  await runDirection('rust', 'node');
});
