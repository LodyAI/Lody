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
import { spawn, type ChildProcess } from 'node:child_process';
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
  /** JSONL trace appended by mock ACP on every actual `session/prompt` request. */
  promptLog: string;
}

interface AcpPromptTraceEntry {
  method: 'session/prompt';
  rpcId: string | number | null;
  sessionId: string | null;
  pid: number;
  ppid: number;
  instanceId: string;
  turnCounter: number;
  resumed: boolean;
  blocks: Array<{ type: string; text?: string }>;
  text: string;
  receivedAtMs: number;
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

async function startNode(
  cloud: Cloud,
  target: ParityTarget,
  startFn: (cloud: Cloud, target: ParityTarget, machineId: string) => Promise<DaemonHandle> = startCloudDaemon,
  timeoutMs = TURN_TIMEOUT_MS
): Promise<DualNode> {
  const machineId = crypto.randomUUID();
  const before = cloud.fake.requests.length;
  const daemon = await startFn(cloud, target, machineId);
  try {
    assert.equal(daemon.machineId, machineId, `${target} daemon must keep the seeded machine id`);
    // Proves this daemon is a cloud composition actually talking to the fake cloud.
    await waitUntil(
      () =>
        cloud.fake.requests
          .slice(before)
          .some((r) => r.url.startsWith(mfStreamPath(cloud, machineId))),
      `${target} daemon reached the fake cloud with its machine flock stream`,
      timeoutMs
    );
    const launchMarker = path.join(daemon.tmpRoot, 'agent-launches.log');
    const promptLog = path.join(daemon.tmpRoot, 'agent-prompts.jsonl');
    return { target, machineId, daemon, launchMarker, promptLog };
  } catch (err) {
    const errTail = daemon.stderr().slice(-3000);
    const outTail = daemon.stdout().slice(-1500);
    const recentCloud = cloud.fake.requests
      .slice(before)
      .slice(-20)
      .map((r) => `${r.method} ${r.url}`);
    console.error(
      `--- failed startNode ${target} (${machineId}) stderr tail ---\n${errTail}\n--- stdout tail ---\n${outTail}\n--- recent cloud requests ---\n${recentCloud.join('\n')}`
    );
    await daemon.stop().catch(() => {});
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(
      `${message}\n[startNode failure: target=${target} machineId=${machineId} pid=${daemon.runInfo.pid} recentCloud=${JSON.stringify(recentCloud)}]\nSTDERR:\n${errTail}`,
      { cause: err }
    );
  }
}

async function restartExecutorNode(
  cloud: Cloud,
  executor: DualNode,
  startFn: (
    cloud: Cloud,
    target: ParityTarget,
    machineId: string,
    dirs: { tmpRoot: string; homeDir: string; dataDir: string }
  ) => Promise<DaemonHandle> = startCloudDaemon,
  timeoutMs = TURN_TIMEOUT_MS
): Promise<{ beforeRestartReqIdx: number; previousDaemonPid: number }> {
  const previousDaemonPid = executor.daemon.runInfo.pid;
  const dirs = {
    tmpRoot: executor.daemon.tmpRoot,
    homeDir: executor.daemon.homeDir,
    dataDir: executor.daemon.dataDir,
  };
  await executor.daemon.stop({ preserveTmp: true });
  const beforeRestartReqIdx = cloud.fake.requests.length;
  let restarted: DaemonHandle | null = null;
  try {
    restarted = await startFn(cloud, executor.target, executor.machineId, dirs);
    assert.equal(restarted.machineId, executor.machineId, 'executor machine id changed across restart');
    assert.notEqual(
      restarted.runInfo.pid,
      previousDaemonPid,
      'restarted executor must run in a new daemon process'
    );
    await waitUntil(
      () =>
        cloud.fake.requests
          .slice(beforeRestartReqIdx)
          .some((r) => r.url.startsWith(mfStreamPath(cloud, executor.machineId))),
      `restarted ${executor.target} daemon reached the fake cloud with its machine flock stream`,
      timeoutMs
    );
    executor.daemon = restarted;
    restarted = null;
    return { beforeRestartReqIdx, previousDaemonPid };
  } catch (err) {
    if (restarted) {
      const errTail = restarted.stderr().slice(-3000);
      const outTail = restarted.stdout().slice(-1500);
      const recentCloud = cloud.fake.requests
        .slice(beforeRestartReqIdx)
        .slice(-20)
        .map((r) => `${r.method} ${r.url}`);
      console.error(
        `--- failed restart ${executor.target} (${executor.machineId}) stderr tail ---\n${errTail}\n--- stdout tail ---\n${outTail}\n--- recent cloud requests ---\n${recentCloud.join('\n')}`
      );
      await restarted.stop({ preserveTmp: true }).catch(() => {});
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(
        `${message}\n[restart failure: target=${executor.target} machineId=${executor.machineId} pid=${restarted.runInfo.pid} recentCloud=${JSON.stringify(recentCloud)}]\nSTDERR:\n${errTail}`,
        { cause: err }
      );
    }
    throw err;
  }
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
      `process.env.PARITY_ACP_PROMPT_LOG_PATH = ${JSON.stringify(node.promptLog)};`,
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

function readPromptLog(promptLogPath: string): AcpPromptTraceEntry[] {
  if (!fs.existsSync(promptLogPath)) return [];
  return fs
    .readFileSync(promptLogPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as AcpPromptTraceEntry);
}

/** Extract only the current turn's request text, stripping any prepended replay context. */
function extractCurrentRequestText(entry: Pick<AcpPromptTraceEntry, 'blocks'>): string {
  const textBlocks = entry.blocks
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text);
  const currentReqMarker = '=== Current Request ===';
  const endContextMarker = '=== End of Previous Context ===';
  const markerBlockIdx = textBlocks.findLastIndex(
    (t) => t.includes(currentReqMarker) || t.includes(endContextMarker)
  );
  if (markerBlockIdx !== -1) {
    const markerBlock = textBlocks[markerBlockIdx]!;
    const afterInSameBlock = markerBlock.includes(currentReqMarker)
      ? markerBlock.slice(markerBlock.lastIndexOf(currentReqMarker) + currentReqMarker.length).trim()
      : markerBlock.slice(markerBlock.lastIndexOf(endContextMarker) + endContextMarker.length).trim();
    const trailing = textBlocks.slice(markerBlockIdx + 1).join('\n').trim();
    return [afterInSameBlock, trailing].filter(Boolean).join('\n');
  }
  return textBlocks.join('\n').trim();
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

    const executorDaemonPid1 = executor.daemon.runInfo.pid;
    const sessionStreamPrefix = `/ds/lody/${encodeURIComponent(`${cloud.wsId}:s:${sid}`)}`;
    const metaStreamPrefix = `/ds/lody/${encodeURIComponent(`${cloud.wsId}:meta`)}`;

    // Turn 1: written into the caller daemon, bound to the executor machine.
    const beforeTurn1ReqIdx = cloud.fake.requests.length;
    const turn1 = `dual-turn-1-${callerTarget}-to-${executorTarget}`;
    const marker1 = `[dual-req:${turn1}:${crypto.randomUUID().slice(0, 8)}]`;
    const prompt1 = `Hello from ${callerTarget} to ${executorTarget} ${marker1}`;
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
    const promptsAfterTurn1 = readPromptLog(executor.promptLog);
    assert.equal(
      promptsAfterTurn1.length,
      1,
      `expected exactly 1 mock ACP session/prompt on turn 1, got ${promptsAfterTurn1.length}: ${JSON.stringify(promptsAfterTurn1)}`
    );
    const promptEntry1 = promptsAfterTurn1[0]!;
    assert.equal(
      promptEntry1.ppid,
      executorDaemonPid1,
      `turn 1 mock ACP ppid ${promptEntry1.ppid} must belong to first executor daemon ${executorDaemonPid1}`
    );
    const currentReq1 = extractCurrentRequestText(promptEntry1);
    assert.ok(
      currentReq1.includes(marker1),
      `turn 1 session/prompt missing request marker ${marker1}; currentReq=${JSON.stringify(currentReq1)}`
    );
    assert.equal(
      readPromptLog(caller.promptLog).length,
      0,
      `caller ${callerTarget} mock ACP received unexpected session/prompt on turn 1`
    );

    const turn1CloudReqs = cloud.fake.requests.slice(beforeTurn1ReqIdx);
    assert.ok(
      turn1CloudReqs.some(
        (r) => (r.method === 'POST' || r.method === 'PUT') && r.url.startsWith(sessionStreamPrefix)
      ),
      'turn 1 did not sync session stream updates via fake cloud (POST/PUT)'
    );
    assert.ok(
      turn1CloudReqs.some((r) => r.method === 'GET' && r.url.startsWith(sessionStreamPrefix)),
      'turn 1 did not sync session stream reads via fake cloud (GET)'
    );
    assert.ok(
      turn1CloudReqs.some(
        (r) => (r.method === 'POST' || r.method === 'PUT') && r.url.startsWith(metaStreamPrefix)
      ),
      'turn 1 did not sync meta stream updates via fake cloud (POST/PUT)'
    );

    // Reconnect: the executor restarts on its own directories and must still own the session.
    const { beforeRestartReqIdx } = await restartExecutorNode(cloud, executor);
    const executorDaemonPid2 = executor.daemon.runInfo.pid;

    const beforeTurn2ReqIdx = cloud.fake.requests.length;
    const turn2 = `dual-turn-2-${callerTarget}-to-${executorTarget}`;
    const marker2 = `[dual-req:${turn2}:${crypto.randomUUID().slice(0, 8)}]`;
    const prompt2 = `Second turn after ${executorTarget} restart ${marker2}`;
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

    const allExecutorPrompts = readPromptLog(executor.promptLog);
    assert.equal(
      allExecutorPrompts.length,
      2,
      `expected 2 mock ACP session/prompt calls total (1 per turn), got ${allExecutorPrompts.length}: ${JSON.stringify(allExecutorPrompts)}`
    );
    assert.equal(
      allExecutorPrompts[0]!.instanceId,
      promptEntry1.instanceId,
      'turn 1 session/prompt trace entry changed across restart'
    );
    const promptsAfterRestart = allExecutorPrompts.filter((entry) => entry.ppid === executorDaemonPid2);
    assert.equal(
      promptsAfterRestart.length,
      1,
      `restarted ${executorTarget} daemon (${executorDaemonPid2}) must receive exactly 1 session/prompt, got ${promptsAfterRestart.length}`
    );
    const promptEntry2 = promptsAfterRestart[0]!;
    assert.notEqual(
      promptEntry2.instanceId,
      promptEntry1.instanceId,
      'turn 2 must be received by a new mock ACP process after executor restart'
    );
    const currentReq2 = extractCurrentRequestText(promptEntry2);
    assert.ok(
      currentReq2.includes(marker2),
      `turn 2 session/prompt missing request marker ${marker2}; currentReq=${JSON.stringify(currentReq2)}`
    );
    assert.ok(
      !currentReq2.includes(marker1),
      `restarted ${executorTarget} received turn 1 request marker ${marker1} as current request: ${JSON.stringify(currentReq2)}`
    );

    const restartAndTurn2Reqs = cloud.fake.requests.slice(beforeRestartReqIdx);
    const turn2CloudReqs = cloud.fake.requests.slice(beforeTurn2ReqIdx);
    assert.ok(
      turn2CloudReqs.some((r) => r.method === 'POST' && r.url.startsWith(sessionStreamPrefix)),
      'turn 2 did not sync session stream updates via fake cloud (POST)'
    );
    assert.ok(
      restartAndTurn2Reqs.some((r) => r.method === 'GET' && r.url.startsWith(sessionStreamPrefix)),
      'restarted executor / turn 2 did not sync session stream reads via fake cloud (GET)'
    );
    assert.ok(
      turn2CloudReqs.some((r) => r.method === 'POST' && r.url.startsWith(metaStreamPrefix)),
      'turn 2 did not sync meta stream updates via fake cloud (POST)'
    );

    // Turn 1 must not have been duplicated in session history after the executor restart.
    assert.equal(
      room.history().filter((h) => h.role === 'assistant' && h.userTurnId === turn1).length,
      1,
      'turn 1 was executed again after the executor restart'
    );
    assert.equal(
      readPromptLog(caller.promptLog).length,
      0,
      `caller ${callerTarget} mock ACP received unexpected session/prompt`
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

test('dual.3 regression: extractCurrentRequestText ignores turn 1 marker inside replay context', () => {
  const m1 = '[dual-req:turn-1:aaaa1111]';
  const m2 = '[dual-req:turn-2:bbbb2222]';
  const replayPrefix =
    `=== Previous Conversation Context ===\n[User]\nHello ${m1}\n\n[Assistant]\nreply: Hello ${m1}\n` +
    '=== End of Previous Context ===';

  assert.equal(
    extractCurrentRequestText({
      blocks: [{ type: 'text', text: `Hello ${m1}` }],
    }),
    `Hello ${m1}`
  );

  const twoBlockReplay = extractCurrentRequestText({
    blocks: [
      { type: 'text', text: `${replayPrefix}\n\n=== Current Request ===` },
      { type: 'text', text: `Second turn ${m2}` },
    ],
  });
  assert.ok(twoBlockReplay.includes(m2));
  assert.ok(!twoBlockReplay.includes(m1));

  const singleBlockReplay = extractCurrentRequestText({
    blocks: [{ type: 'text', text: `${replayPrefix}\n\n=== Current Request ===\nSecond turn ${m2}` }],
  });
  assert.ok(singleBlockReplay.includes(m2));
  assert.ok(!singleBlockReplay.includes(m1));

  const leakedTurn1 = extractCurrentRequestText({
    blocks: [
      { type: 'text', text: `${replayPrefix}\n\n=== Current Request ===` },
      { type: 'text', text: `Hello ${m1}` },
    ],
  });
  assert.ok(leakedTurn1.includes(m1));
});

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code !== 'ESRCH';
  }
}

test('dual.4 regression: startDaemon readiness failure kills only its child, cleans owned tmpRoot, and preserves evidence', async () => {
  const fixtureDir = fs.mkdtempSync('/tmp/dr4-');
  const fakeEntry = path.join(fixtureDir, 'stuck-daemon.mjs');
  const recordFile = path.join(fixtureDir, 'spawned.jsonl');
  const callerOwnedTmp = path.join(fixtureDir, 'caller-owned');
  fs.mkdirSync(callerOwnedTmp, { recursive: true });

  fs.writeFileSync(
    fakeEntry,
    [
      "import fs from 'node:fs';",
      "import http from 'node:http';",
      "import net from 'node:net';",
      "import path from 'node:path';",
      'const dataDir = process.env.LODY_DATA_DIR;',
      "const runDir = path.join(dataDir, 'run');",
      'fs.mkdirSync(runDir, { recursive: true });',
      "const probeSock = path.join(runDir, 'probe.sock');",
      "const ctrlSock = path.join(runDir, 'ctrl.sock');",
      "const dpSock = path.join(runDir, 'dp.sock');",
      'const probeSrv = http.createServer((req, res) => {',
      "  res.writeHead(200, { 'content-type': 'application/json' });",
      "  res.end(JSON.stringify({ startupStage: 'starting', machineId: 'stuck-mid' }));",
      '});',
      'await new Promise((r) => probeSrv.listen(probeSock, r));',
      'const ctrlSrv = net.createServer();',
      'await new Promise((r) => ctrlSrv.listen(ctrlSock, r));',
      'const dpSrv = net.createServer();',
      'await new Promise((r) => dpSrv.listen(dpSock, r));',
      "fs.writeFileSync(path.join(runDir, 'daemon.json'), JSON.stringify({",
      '  pid: process.pid,',
      '  socketPath: probeSock,',
      '  controlSocketPath: ctrlSock,',
      '  dataPlaneSocketPath: dpSock,',
      "  version: '0.0.0-stuck',",
      '  startedAt: new Date().toISOString(),',
      "  token: 'tok-0123456789abcdef',",
      '}));',
      "console.error('STUCK_DAEMON_EVIDENCE');",
      `fs.appendFileSync(${JSON.stringify(recordFile)}, JSON.stringify({ pid: process.pid, tmpRoot: path.dirname(dataDir) }) + '\\n');`,
      "process.on('SIGTERM', () => process.exit(0));",
      'setInterval(() => {}, 1000);',
      '',
    ].join('\n'),
    'utf8'
  );

  let unrelated: ChildProcess | null = null;
  try {
    unrelated = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000);"], {
      stdio: 'ignore',
    });
    assert.ok(unrelated.pid && isPidAlive(unrelated.pid));

    await assert.rejects(
      () =>
        startDaemon({
          target: 'node',
          nodeEntry: fakeEntry,
          startupTimeoutMs: 500,
        }),
      (err: Error) => {
        assert.match(err.message, /daemon \/state ready/);
        assert.match(err.message, /STUCK_DAEMON_EVIDENCE/);
        assert.match(err.message, /pid=\d+/);
        return true;
      }
    );

    await assert.rejects(
      () =>
        startDaemon({
          target: 'node',
          nodeEntry: fakeEntry,
          tmpRoot: callerOwnedTmp,
          startupTimeoutMs: 500,
        }),
      /STUCK_DAEMON_EVIDENCE/
    );

    const records = fs
      .readFileSync(recordFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { pid: number; tmpRoot: string });
    assert.equal(records.length, 2);
    assert.equal(isPidAlive(records[0]!.pid), false, 'owned stuck child must be killed');
    assert.equal(fs.existsSync(records[0]!.tmpRoot), false, 'owned tmpRoot must be removed');
    assert.equal(isPidAlive(records[1]!.pid), false, 'caller-tmp stuck child must be killed');
    assert.equal(fs.existsSync(callerOwnedTmp), true, 'caller-owned tmpRoot must be preserved');
    assert.equal(isPidAlive(unrelated.pid!), true, 'unrelated process must remain untouched');
  } finally {
    if (unrelated?.pid && isPidAlive(unrelated.pid)) {
      const exited = new Promise<void>((resolve) => unrelated!.once('exit', () => resolve()));
      unrelated.kill('SIGTERM');
      await Promise.race([exited, new Promise((r) => setTimeout(r, 2_000))]);
    }
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
});

test('dual.5 regression: startNode and restartExecutorNode clean up only their own failure and only hand over on success', async () => {
  const cloud = await startCloud();
  const stopEvents: string[] = [];
  const makeStubDaemon = (
    label: string,
    pid: number,
    machineId: string,
    tmpRoot: string
  ): DaemonHandle =>
    ({
      target: 'node',
      tmpRoot,
      homeDir: path.join(tmpRoot, 'h'),
      dataDir: path.join(tmpRoot, 'd'),
      hostPort: 0,
      runInfo: {
        pid,
        socketPath: '',
        controlSocketPath: '',
        dataPlaneSocketPath: '',
        version: '0.0.0-stub',
        startedAt: new Date().toISOString(),
        token: 'tok',
      },
      terminalSocketPath: '',
      machineId,
      workspaceId: cloud.wsId,
      userId: cloud.userId,
      child: {} as ChildProcess,
      stdout: () => `${label}-stdout`,
      stderr: () => `${label}-stderr-evidence`,
      stop: async (opts) => {
        stopEvents.push(`${label}:preserve=${Boolean(opts?.preserveTmp)}`);
        return { exitCode: 0, signal: null };
      },
    }) as DaemonHandle;

  try {
    const existingCaller = makeStubDaemon('caller', 1001, 'mid-caller', '/tmp/stub-caller');

    await assert.rejects(
      () =>
        startNode(
          cloud,
          'rust',
          async () => makeStubDaemon('bad-node', 1002, 'wrong-machine-id', '/tmp/stub-bad-node'),
          500
        ),
      (err: Error) => {
        assert.match(err.message, /bad-node-stderr-evidence/);
        return true;
      }
    );
    assert.deepEqual(stopEvents, ['bad-node:preserve=false']);

    stopEvents.length = 0;
    await assert.rejects(
      () =>
        startNode(
          cloud,
          'rust',
          async (_cloud, _target, machineId) =>
            makeStubDaemon('no-stream-node', 1003, machineId, '/tmp/stub-no-stream'),
          200
        ),
      (err: Error) => {
        assert.match(err.message, /no-stream-node-stderr-evidence/);
        return true;
      }
    );
    assert.deepEqual(stopEvents, ['no-stream-node:preserve=false']);

    const executorInitial = makeStubDaemon('exec-v1', 2001, 'mid-exec', '/tmp/stub-exec');
    const executorNode: DualNode = {
      target: 'rust',
      machineId: 'mid-exec',
      daemon: executorInitial,
      launchMarker: '/tmp/stub-exec/launch',
      promptLog: '/tmp/stub-exec/prompts',
    };

    stopEvents.length = 0;
    await assert.rejects(
      () =>
        restartExecutorNode(
          cloud,
          executorNode,
          async () => {
            throw new Error('simulated startCloudDaemon readiness failure');
          },
          500
        ),
      /simulated startCloudDaemon readiness failure/
    );
    assert.equal(
      executorNode.daemon,
      executorInitial,
      'readiness failure during restart must not hand over executor.daemon'
    );
    assert.deepEqual(stopEvents, ['exec-v1:preserve=true']);

    stopEvents.length = 0;
    await assert.rejects(
      () =>
        restartExecutorNode(
          cloud,
          executorNode,
          async () => makeStubDaemon('exec-bad-restart', 2002, 'changed-mid', '/tmp/stub-exec'),
          500
        ),
      (err: Error) => {
        assert.match(err.message, /exec-bad-restart-stderr-evidence/);
        return true;
      }
    );
    assert.equal(
      executorNode.daemon,
      executorInitial,
      'failed restart must not hand over executor.daemon'
    );
    assert.deepEqual(stopEvents, ['exec-v1:preserve=true', 'exec-bad-restart:preserve=true']);

    stopEvents.length = 0;
    const executorGoodRestart = makeStubDaemon('exec-v2', 2003, 'mid-exec', '/tmp/stub-exec');
    await restartExecutorNode(
      cloud,
      executorNode,
      async (_cloud, _target, machineId) => {
        cloud.fake.requests.push({ method: 'GET', url: mfStreamPath(cloud, machineId) });
        return executorGoodRestart;
      },
      500
    );
    assert.equal(executorNode.daemon, executorGoodRestart);
    assert.deepEqual(stopEvents, ['exec-v1:preserve=true']);
    assert.ok(existingCaller.machineId === 'mid-caller');
  } finally {
    await cloud.fake.close();
  }
});
