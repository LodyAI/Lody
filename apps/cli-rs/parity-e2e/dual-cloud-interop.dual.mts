/**
 * Dual-daemon interop: a real TS daemon and a real connected Rust daemon share one workspace
 * through one loopback fake cloud. Each daemon has its own HOME and LODY_DATA_DIR; nothing is
 * shared on disk and no document is imported by hand. Run only through `run-dual.mts`.
 *
 * Per direction, a held seed session on the caller daemon exposes its real `lody` HTTP MCP
 * endpoint. Through that MCP endpoint, the caller daemon runs `lody_session_create` bound to
 * the executor machine and observes the reply via `lody_session_history`. The executor is then
 * restarted on the same directories and must execute a second turn sent via `lody_session_chat`.
 * Plaintext `loro` history only: Roost history (`{ws}:sh:{sid}`) is not synced by the Rust
 * daemon yet.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  EphemeralStore,
  Flock,
  LoroDoc,
  WaitAbortError,
  appendSessionUserTurn,
  createGitFixtureRepo,
  createMockAcpV2Script,
  presenceShared,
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
  lodySessionId: string | null;
  lodyMachineId: string | null;
  hasLodyMcp: boolean;
  cwd: string | null;
  sessionOpenKind: 'session/new' | 'session/resume' | null;
  isTitleAgent: boolean;
  pid: number;
  ppid: number;
  instanceId: string;
  turnCounter: number;
  resumed: boolean;
  blocks: Array<{ type: string; text?: string }>;
  text: string;
  receivedAtMs: number;
}

interface AcpLaunchEntry {
  pid: number;
  ppid: number;
  lodySessionId: string | null;
  isTitleAgent: boolean;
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
  dirs?: { tmpRoot: string; homeDir: string; dataDir: string },
  extraEnv?: Record<string, string>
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
      ...(extraEnv ?? {}),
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
  startFn: (cloud: Cloud, target: ParityTarget, machineId: string) => Promise<DaemonHandle> = (
    c,
    t,
    m
  ) => startCloudDaemon(c, t, m),
  timeoutMs = TURN_TIMEOUT_MS
): Promise<DualNode> {
  const machineId = crypto.randomUUID();
  const before = cloud.fake.requests.length;
  const daemon = await startFn(cloud, target, machineId);
  try {
    assert.equal(daemon.machineId, machineId, `${target} daemon must keep the seeded machine id`);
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
    assert.equal(
      restarted.machineId,
      executor.machineId,
      'executor machine id changed across restart'
    );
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
      `fs.appendFileSync(${JSON.stringify(node.launchMarker)}, JSON.stringify({ pid: process.pid, ppid: process.ppid, lodySessionId: process.env.LODY_SESSION_ID ?? null, isTitleAgent: process.env.LODY_TITLE_AGENT === '1' }) + '\\n');`,
      `await import(pathToFileURL(${JSON.stringify(mockPath)}).href);`,
      '',
    ].join('\n'),
    'utf8'
  );
  const scoped = { ...daemon, workspaceId: cloud.wsId };
  const dp = await daemon.connectDataPlane();
  try {
    await registerMockAcpV2(
      scoped,
      dp,
      [{ id: AGENT_CONFIG_ID, name: 'Dual Mock V2', args: [wrapperPath] }],
      { mode: 'rpc' }
    );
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

const toBase64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const metaBundle = (meta: any) => ({ kind: 'flock-json' as const, bundle: meta.exportJson() });

function readLaunchLog(launchMarkerPath: string): AcpLaunchEntry[] {
  if (!fs.existsSync(launchMarkerPath)) return [];
  return fs
    .readFileSync(launchMarkerPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as AcpLaunchEntry);
}

function readPromptLog(promptLogPath: string): AcpPromptTraceEntry[] {
  if (!fs.existsSync(promptLogPath)) return [];
  return fs
    .readFileSync(promptLogPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as AcpPromptTraceEntry);
}

function isUserDispatchForSession(entry: AcpPromptTraceEntry, sid: string): boolean {
  return entry.isTitleAgent === false && entry.hasLodyMcp === true && entry.lodySessionId === sid;
}

function isTitleGenerationPrompt(entry: AcpPromptTraceEntry): boolean {
  return (
    entry.isTitleAgent === true &&
    entry.lodySessionId === null &&
    entry.hasLodyMcp === false &&
    entry.sessionOpenKind === 'session/new' &&
    entry.text.startsWith('You generate titles for coding sessions.')
  );
}

/** Extract only the current turn's request text, stripping any prepended replay context. */
function extractCurrentRequestText(entry: Pick<AcpPromptTraceEntry, 'blocks'>): string {
  const textBlocks = entry.blocks
    .filter(
      (b): b is { type: 'text'; text: string } => b.type === 'text' && typeof b.text === 'string'
    )
    .map((b) => b.text);
  const currentReqMarker = '=== Current Request ===';
  const endContextMarker = '=== End of Previous Context ===';
  const markerBlockIdx = textBlocks.findLastIndex(
    (t) => t.includes(currentReqMarker) || t.includes(endContextMarker)
  );
  if (markerBlockIdx !== -1) {
    const markerBlock = textBlocks[markerBlockIdx]!;
    const afterInSameBlock = markerBlock.includes(currentReqMarker)
      ? markerBlock
          .slice(markerBlock.lastIndexOf(currentReqMarker) + currentReqMarker.length)
          .trim()
      : markerBlock
          .slice(markerBlock.lastIndexOf(endContextMarker) + endContextMarker.length)
          .trim();
    const trailing = textBlocks
      .slice(markerBlockIdx + 1)
      .join('\n')
      .trim();
    return [afterInSameBlock, trailing].filter(Boolean).join('\n');
  }
  return textBlocks.join('\n').trim();
}

function isMachineOnlineInFakeCloud(cloud: Cloud, machineId: string): boolean {
  const key = `/ds/lody/${encodeURIComponent(`${cloud.wsId}:meta`)}?ephemeral=presence`;
  const entry = cloud.fake.streams.get(key);
  if (!entry || entry.bodies.length === 0) return false;
  const store = new EphemeralStore(presenceShared.LODY_PRESENCE_TTL_MS);
  for (const body of entry.bodies) {
    if (body.byteLength > 0) {
      try {
        store.apply(body);
      } catch {}
    }
  }
  const parsed = presenceShared.parseLodyPresenceStates(store.getAllStates());
  return presenceShared.collectOnlineMachineIdsFromPresence(parsed, Date.now()).has(machineId);
}

class McpToolError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  constructor(message: string, opts: { code?: string; retryable?: boolean; cause?: unknown } = {}) {
    super(message, opts.cause ? { cause: opts.cause } : undefined);
    this.name = 'McpToolError';
    this.code = opts.code ?? 'MCP_TOOL_ERROR';
    this.retryable = opts.retryable ?? false;
  }
}

interface McpHttpEndpoint {
  url: string;
  headers?: Array<{ name?: string; value?: string }>;
}

async function createMcpClient(
  endpoint: McpHttpEndpoint,
  routeLabel: string
): Promise<{
  callTool: (name: string, args: Record<string, unknown>) => Promise<any>;
}> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  if (Array.isArray(endpoint.headers)) {
    for (const h of endpoint.headers) {
      if (h?.name && h?.value) headers[h.name] = h.value;
    }
  }
  let nextRpcId = 1;
  let mcpSessionId: string | undefined;

  const postMcp = async (body: Record<string, unknown>) => {
    const reqHeaders = {
      ...headers,
      ...(mcpSessionId ? { 'mcp-session-id': mcpSessionId } : {}),
    };
    const res = await fetch(endpoint.url, {
      method: 'POST',
      headers: reqHeaders,
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: any = null;
    if (text.trim().startsWith('{')) {
      parsed = JSON.parse(text);
    } else {
      for (const line of text.split('\n')) {
        if (line.startsWith('data:')) {
          const payload = line.slice(5).trim();
          if (payload.startsWith('{')) parsed = JSON.parse(payload);
        }
      }
    }
    return {
      status: res.status,
      sessionId: res.headers.get('mcp-session-id') ?? undefined,
      json: parsed,
      raw: text,
    };
  };

  const init = await postMcp({
    jsonrpc: '2.0',
    id: nextRpcId++,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'dual-cloud-interop', version: '1.0.0' },
    },
  });
  if (init.status !== 200 || !init.json?.result?.serverInfo) {
    throw new McpToolError(
      `MCP initialize failed (${routeLabel}, status=${init.status}): ${init.raw.slice(0, 600)}`
    );
  }
  mcpSessionId = init.sessionId;

  const callTool = async (name: string, args: Record<string, unknown>) => {
    const res = await postMcp({
      jsonrpc: '2.0',
      id: nextRpcId++,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    if (res.status !== 200) {
      throw new McpToolError(
        `MCP tool ${name} HTTP ${res.status} (${routeLabel}): ${res.raw.slice(0, 600)}`
      );
    }
    if (res.json?.error) {
      throw new McpToolError(
        `MCP JSON-RPC error on ${name} (${routeLabel}): ${JSON.stringify(res.json.error)}`
      );
    }
    const result = res.json?.result;
    const textItem = Array.isArray(result?.content)
      ? result.content.find((c: any) => c?.type === 'text' && typeof c.text === 'string')?.text
      : undefined;
    let payload: any = textItem;
    if (typeof textItem === 'string') {
      try {
        payload = JSON.parse(textItem);
      } catch {}
    }
    if (result?.isError) {
      const code = String(payload?.error?.code ?? payload?.code ?? 'MCP_TOOL_ERROR');
      const retryable = Boolean(payload?.error?.retryable ?? payload?.retryable);
      throw new McpToolError(
        `MCP tool ${name} failed (${routeLabel}): ${textItem ?? res.raw.slice(0, 600)}`,
        { code, retryable }
      );
    }
    return payload;
  };

  return { callTool };
}

function readOperationError(
  payload: any
): { code?: string; message?: string; retryable?: boolean } | null {
  if (payload?.completion?.error) return payload.completion.error;
  const item = payload?.items?.[0] ?? payload?.completion?.value?.items?.[0] ?? null;
  if (item?.error) return item.error;
  if (item?.status === 'failed' || item?.status === 'cancelled') {
    return { code: String(item.status).toUpperCase(), message: JSON.stringify(item) };
  }
  return null;
}

async function resolveOperationTarget(
  mcp: { callTool: (name: string, args: Record<string, unknown>) => Promise<any> },
  initialPayload: any,
  label: string
): Promise<{ sessionId: string; userTurnId: string; operationId: string | null }> {
  const extract = (payload: any) => {
    const err = readOperationError(payload);
    if (err) {
      throw new WaitAbortError(`${label} operation failed: ${JSON.stringify(err)}`);
    }
    const target =
      payload?.items?.[0]?.target ??
      payload?.completion?.value?.items?.[0]?.target ??
      (payload?.sessionId
        ? { sessionId: payload.sessionId, userTurnId: payload.userTurnId ?? payload.turnId }
        : null);
    const operationId =
      typeof payload?.id === 'string'
        ? payload.id
        : typeof payload?.operationId === 'string'
          ? payload.operationId
          : null;
    const sessionId = typeof target?.sessionId === 'string' ? target.sessionId : null;
    const userTurnId = typeof target?.userTurnId === 'string' ? target.userTurnId : null;
    const state = typeof payload?.state === 'string' ? payload.state : null;
    if (
      (!sessionId || !userTurnId) &&
      (state === 'finished' || state === 'failed' || state === 'cancelled')
    ) {
      throw new WaitAbortError(
        `${label} operation ended (${state}) without target ids: ${JSON.stringify(payload)}`
      );
    }
    return {
      sessionId,
      userTurnId,
      operationId,
    };
  };

  const immediate = extract(initialPayload);
  if (immediate.sessionId && immediate.userTurnId) {
    return {
      sessionId: immediate.sessionId,
      userTurnId: immediate.userTurnId,
      operationId: immediate.operationId,
    };
  }
  if (!immediate.operationId) {
    throw new Error(
      `${label} returned neither target ids nor operationId: ${JSON.stringify(initialPayload)}`
    );
  }
  const opId = immediate.operationId;
  return await waitUntil(
    async () => {
      try {
        const snapshot = await mcp.callTool('lody_operation', {
          action: 'get',
          arguments: { operationId: opId },
        });
        const resolved = extract(snapshot);
        if (resolved.sessionId && resolved.userTurnId) {
          return {
            sessionId: resolved.sessionId,
            userTurnId: resolved.userTurnId,
            operationId: opId,
          };
        }
        return null;
      } catch (err) {
        if (err instanceof McpToolError && !err.retryable) {
          throw new WaitAbortError(err.message);
        }
        throw err;
      }
    },
    `${label} operation target ready`,
    TURN_TIMEOUT_MS,
    150
  );
}

async function waitForMcpHistoryReply<T>(
  mcp: { callTool: (name: string, args: Record<string, unknown>) => Promise<any> },
  sessionId: string,
  checkItems: (items: any[]) => T | null,
  label: string
): Promise<T> {
  return await waitUntil(
    async () => {
      let historyRes: any;
      try {
        historyRes = await mcp.callTool('lody_session_history', {
          sessionId,
          limit: 20,
        });
      } catch (err) {
        if (err instanceof McpToolError && !err.retryable) {
          throw new WaitAbortError(err.message);
        }
        throw err;
      }
      const items = Array.isArray(historyRes?.items) ? historyRes.items : [];
      return checkItems(items);
    },
    label,
    TURN_TIMEOUT_MS,
    200
  );
}

async function runDirection(callerTarget: ParityTarget, executorTarget: ParityTarget) {
  const cloud = await startCloud();
  const nodes: DualNode[] = [];
  const mcpDumpPath = path.join('/tmp', `lp-mcp-${crypto.randomUUID().slice(0, 8)}.json`);
  let callerDp: DataPlaneTestClient | null = null;
  try {
    const caller = await startNode(cloud, callerTarget, (c, t, m) =>
      startCloudDaemon(c, t, m, undefined, { PARITY_MCP_DUMP_PATH: mcpDumpPath })
    );
    nodes.push(caller);
    const executor = await startNode(cloud, executorTarget);
    nodes.push(executor);
    assert.notEqual(caller.daemon.dataDir, executor.daemon.dataDir);
    assert.notEqual(caller.daemon.homeDir, executor.daemon.homeDir);

    const { localProjectId: callerProjectId, repoDir: callerRepoDir } = await prepareMachine(
      cloud,
      caller
    );
    const beforeExecutorPrepIdx = cloud.fake.requests.length;
    const { localProjectId: executorProjectId } = await prepareMachine(cloud, executor);

    const peer = `dual-seed-${callerTarget}`;
    callerDp = await caller.daemon.connectDataPlane();
    await callerDp.join(cloud.wsId, peer, { scope: 'meta' });

    await waitUntil(
      () =>
        cloud.fake.requests
          .slice(beforeExecutorPrepIdx)
          .some(
            (r) =>
              (r.method === 'POST' || r.method === 'PUT') &&
              r.url.startsWith(mfStreamPath(cloud, executor.machineId))
          ),
      `${executorTarget} executor flushed machine flock to fake cloud`,
      TURN_TIMEOUT_MS
    );
    await waitUntil(
      () => isMachineOnlineInFakeCloud(cloud, executor.machineId),
      `${executorTarget} executor online in fake cloud presence`,
      TURN_TIMEOUT_MS
    );
    await waitUntil(
      async () => {
        const snap = await callerDp!.join(cloud.wsId, peer, { scope: 'meta' });
        const metaView = new Flock(peer);
        if (snap.payload?.bundle) metaView.importJson(snap.payload.bundle);
        return Boolean(metaView.get(['m', `machine-${executor.machineId}`, 'id']));
      },
      `${callerTarget} caller observed ${executorTarget} machine in synced meta`,
      TURN_TIMEOUT_MS
    );

    const seedSid = crypto.randomUUID();
    const seedRoomId = `session-${seedSid}`;
    const seedRoom = { scope: 'doc' as const, docId: seedRoomId };
    await callerDp.join(cloud.wsId, peer, seedRoom);
    const seedView = new CallerRoom(callerDp, seedRoomId);
    const seedTurnId = `dual-seed-turn-${callerTarget}`;
    const seedDoc = new LoroDoc();
    appendSessionUserTurn(seedDoc, seedSid, seedTurnId, `HOLD_FOR_CANCEL dual seed ${seedSid}`, {
      userId: cloud.userId,
    });
    callerDp.sendUpdate(cloud.wsId, peer, seedRoom, {
      kind: 'doc-update',
      dataBase64: toBase64(seedDoc.export({ mode: 'snapshot' })),
    });
    const seedMeta = new Flock(peer);
    seedMeta.set(['e', seedRoomId], true);
    seedMeta.set(['m', seedRoomId, 'id'], seedSid);
    seedMeta.set(['m', seedRoomId, 'machineId'], caller.machineId);
    seedMeta.set(['m', seedRoomId, 'userId'], cloud.userId);
    seedMeta.set(['m', seedRoomId, 'cliType'], 'custom');
    seedMeta.set(['m', seedRoomId, 'agentType'], 'mock-parity-v2');
    seedMeta.set(['m', seedRoomId, 'agentConfigId'], AGENT_CONFIG_ID);
    seedMeta.set(['m', seedRoomId, 'title'], 'Dual Seed Session');
    seedMeta.set(['m', seedRoomId, 'titleSource'], 'user');
    seedMeta.set(['m', seedRoomId, 'isArchived'], false);
    seedMeta.set(['m', seedRoomId, 'createdAt'], new Date().toISOString());
    seedMeta.set(['m', seedRoomId, 'status'], { type: 'initializing' });
    seedMeta.set(['m', seedRoomId, 'historyBackend'], 'loro');
    seedMeta.set(['m', seedRoomId, 'latestUserMsgId'], seedTurnId);
    seedMeta.set(['m', seedRoomId, 'project'], {
      type: 'local',
      id: callerProjectId,
      name: 'dual-seed-repo',
      path: callerRepoDir,
    });
    callerDp.sendUpdate(cloud.wsId, peer, { scope: 'meta' }, metaBundle(seedMeta));

    const lodyHttp = await waitUntil(
      () => {
        if (!fs.existsSync(mcpDumpPath)) return null;
        const raw = fs.readFileSync(mcpDumpPath, 'utf8').trim();
        if (!raw) return null;
        const servers = JSON.parse(raw) as any[];
        return (
          servers.find(
            (s) => s?.name === 'lody' && s?.type === 'http' && typeof s?.url === 'string'
          ) ?? null
        );
      },
      `${callerTarget} seed session exported lody HTTP MCP server`,
      TURN_TIMEOUT_MS
    );

    await waitUntil(
      () =>
        seedView
          .history()
          .some(
            (h) =>
              h.role === 'assistant' &&
              h.userTurnId === seedTurnId &&
              Array.isArray(h.items) &&
              h.items.some(
                (i: any) => i?.type === 'thought' && String(i.text).includes('HOLDING_TURN')
              )
          ) &&
        readPromptLog(caller.promptLog).some((entry) => isUserDispatchForSession(entry, seedSid)),
      `${callerTarget} seed session entered active HOLDING_TURN`,
      TURN_TIMEOUT_MS
    );

    const callerSeedPrompts = readPromptLog(caller.promptLog).filter((entry) =>
      isUserDispatchForSession(entry, seedSid)
    );
    assert.equal(
      callerSeedPrompts.length,
      1,
      `${callerTarget} seed session must receive 1 user dispatch`
    );
    assert.ok(
      extractCurrentRequestText(callerSeedPrompts[0]!).includes('HOLD_FOR_CANCEL'),
      `${callerTarget} seed prompt log did not record seed turn`
    );
    assert.equal(
      readPromptLog(executor.promptLog).length,
      0,
      `${executorTarget} executor must have 0 prompts before MCP lody_session_create`
    );

    const routeLabel = `${callerTarget} -> ${executorTarget}`;
    const mcp = await createMcpClient(lodyHttp, routeLabel);

    const executorDaemonPid1 = executor.daemon.runInfo.pid;
    const beforeTurn1ReqIdx = cloud.fake.requests.length;
    const marker1 = `[dual-req:turn1:${callerTarget}-to-${executorTarget}:${crypto.randomUUID().slice(0, 8)}]`;
    const prompt1 = `Hello from ${callerTarget} to ${executorTarget} ${marker1}`;
    const marker2 = `[dual-req:turn2:${callerTarget}-to-${executorTarget}:${crypto.randomUUID().slice(0, 8)}]`;
    const prompt2 = `Second turn after ${executorTarget} restart ${marker2}`;

    const createPayload = await mcp.callTool('lody_session_create', {
      operationId: crypto.randomUUID(),
      machineId: executor.machineId,
      agentConfigId: AGENT_CONFIG_ID,
      workContext: { kind: 'local', projectId: executorProjectId },
      useCurrentSessionAsParent: false,
      prompt: prompt1,
    });
    const created = await resolveOperationTarget(
      mcp,
      createPayload,
      `lody_session_create (${routeLabel})`
    );
    const sid = created.sessionId;
    const turn1Id = created.userTurnId;
    assert.notEqual(sid, seedSid, 'delegated session must be distinct from caller seed session');

    const sessionStreamPrefix = `/ds/lody/${encodeURIComponent(`${cloud.wsId}:s:${sid}`)}`;
    const metaStreamPrefix = `/ds/lody/${encodeURIComponent(`${cloud.wsId}:meta`)}`;

    const assistant1Id = await waitForMcpHistoryReply(
      mcp,
      sid,
      (items) => {
        const reply = items.find(
          (i) =>
            i?.role === 'assistant' &&
            Boolean(i.completedAt) &&
            typeof i.text === 'string' &&
            i.text.includes(prompt1)
        );
        if (!reply) return null;
        assert.equal(
          items.filter((i) => i?.role === 'user' && i.id === turn1Id).length,
          1,
          `turn 1 (${routeLabel}): user turn duplicated in lody_session_history`
        );
        assert.equal(
          items.filter((i) => i?.role === 'assistant').length,
          1,
          `turn 1 (${routeLabel}): expected exactly 1 assistant reply in lody_session_history`
        );
        return String(reply.id);
      },
      `turn 1 observed via ${callerTarget} MCP lody_session_history`
    );

    const promptsAfterTurn1 = readPromptLog(executor.promptLog);
    const unexpectedTurn1 = promptsAfterTurn1.filter(
      (entry) => !isUserDispatchForSession(entry, sid) && !isTitleGenerationPrompt(entry)
    );
    assert.equal(
      unexpectedTurn1.length,
      0,
      `unexpected non-session/non-title session/prompt on executor turn 1: ${JSON.stringify(unexpectedTurn1)}`
    );
    const titlePromptsTurn1 = promptsAfterTurn1.filter(isTitleGenerationPrompt);
    assert.ok(
      titlePromptsTurn1.length <= 1,
      `expected at most 1 title-generation prompt on executor turn 1, got ${titlePromptsTurn1.length}: ${JSON.stringify(titlePromptsTurn1)}`
    );
    const dispatchesTurn1 = promptsAfterTurn1.filter((entry) =>
      isUserDispatchForSession(entry, sid)
    );
    assert.equal(
      dispatchesTurn1.length,
      1,
      `expected exactly 1 session/prompt user dispatch for ${sid} on turn 1, got ${dispatchesTurn1.length}: ${JSON.stringify(promptsAfterTurn1)}`
    );
    const promptEntry1 = dispatchesTurn1[0]!;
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
    assert.ok(
      !currentReq1.includes(marker2),
      `turn 1 session/prompt unexpectedly carried turn 2 marker ${marker2}`
    );
    const callerPromptsAfterTurn1 = readPromptLog(caller.promptLog);
    assert.equal(
      callerPromptsAfterTurn1.filter((entry) => entry.lodySessionId === sid).length,
      0,
      `caller ${callerTarget} mock ACP received session/prompt for delegated session ${sid} on turn 1`
    );
    assert.equal(
      callerPromptsAfterTurn1.filter((entry) => isUserDispatchForSession(entry, seedSid)).length,
      1,
      `caller ${callerTarget} received extra non-seed user dispatch on turn 1`
    );
    const callerTitlePromptsTurn1 = callerPromptsAfterTurn1.filter(isTitleGenerationPrompt);
    assert.ok(
      callerTitlePromptsTurn1.length <= 1,
      `caller ${callerTarget} generated too many titles on turn 1 (${callerTitlePromptsTurn1.length})`
    );
    assert.equal(
      callerTitlePromptsTurn1.filter(
        (entry) => entry.text.includes(marker1) || entry.text.includes(marker2)
      ).length,
      0,
      `caller ${callerTarget} generated a title for delegated session ${sid} on turn 1`
    );
    assert.equal(
      callerPromptsAfterTurn1.filter((entry) => extractCurrentRequestText(entry).includes(marker1))
        .length,
      0,
      `caller ${callerTarget} received delegated marker ${marker1} on turn 1`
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

    const { beforeRestartReqIdx } = await restartExecutorNode(cloud, executor);
    const executorDaemonPid2 = executor.daemon.runInfo.pid;
    await waitUntil(
      () => isMachineOnlineInFakeCloud(cloud, executor.machineId),
      `restarted ${executorTarget} executor online in fake cloud presence`,
      TURN_TIMEOUT_MS
    );

    const beforeTurn2ReqIdx = cloud.fake.requests.length;
    const chatPayload = await mcp.callTool('lody_session_chat', {
      sessionId: sid,
      operationId: crypto.randomUUID(),
      prompt: prompt2,
    });
    const chatted = await resolveOperationTarget(
      mcp,
      chatPayload,
      `lody_session_chat (${routeLabel})`
    );
    assert.equal(chatted.sessionId, sid, 'lody_session_chat targeted unexpected sessionId');
    const turn2Id = chatted.userTurnId;

    await waitForMcpHistoryReply(
      mcp,
      sid,
      (items) => {
        const reply2 = items.find(
          (i) =>
            i?.role === 'assistant' &&
            i.id !== assistant1Id &&
            Boolean(i.completedAt) &&
            typeof i.text === 'string' &&
            i.text.includes(prompt2)
        );
        if (!reply2) return null;
        assert.equal(
          items.filter((i) => i?.role === 'user' && i.id === turn1Id).length,
          1,
          `turn 2 (${routeLabel}): turn 1 user entry duplicated`
        );
        assert.equal(
          items.filter((i) => i?.role === 'user' && i.id === turn2Id).length,
          1,
          `turn 2 (${routeLabel}): turn 2 user entry duplicated`
        );
        const assistants = items.filter((i) => i?.role === 'assistant');
        assert.equal(
          assistants.length,
          2,
          `turn 2 (${routeLabel}): expected 2 total assistant replies, got ${assistants.length}`
        );
        assert.equal(
          assistants.filter((i) => i.id === assistant1Id).length,
          1,
          'turn 1 assistant reply missing or duplicated after restart'
        );
        return reply2;
      },
      `turn 2 observed via ${callerTarget} MCP lody_session_history`
    );

    const allExecutorPrompts = readPromptLog(executor.promptLog);
    const unexpectedAll = allExecutorPrompts.filter(
      (entry) => !isUserDispatchForSession(entry, sid) && !isTitleGenerationPrompt(entry)
    );
    assert.equal(
      unexpectedAll.length,
      0,
      `unexpected non-session/non-title session/prompt on executor: ${JSON.stringify(unexpectedAll)}`
    );
    const allTitlePrompts = allExecutorPrompts.filter(isTitleGenerationPrompt);
    assert.ok(
      allTitlePrompts.length <= 1,
      `expected at most 1 title-generation prompt on executor across both turns, got ${allTitlePrompts.length}: ${JSON.stringify(allTitlePrompts)}`
    );
    const allDispatches = allExecutorPrompts.filter((entry) =>
      isUserDispatchForSession(entry, sid)
    );
    assert.equal(
      allDispatches.length,
      2,
      `expected 2 session/prompt user dispatches for ${sid} total (1 per turn), got ${allDispatches.length}: ${JSON.stringify(allExecutorPrompts)}`
    );
    assert.equal(
      allDispatches[0]!.instanceId,
      promptEntry1.instanceId,
      'turn 1 session/prompt trace entry changed across restart'
    );
    const dispatchesAfterRestart = allDispatches.filter(
      (entry) => entry.ppid === executorDaemonPid2
    );
    assert.equal(
      dispatchesAfterRestart.length,
      1,
      `restarted ${executorTarget} daemon (${executorDaemonPid2}) must receive exactly 1 user dispatch for ${sid}, got ${dispatchesAfterRestart.length}`
    );
    const promptEntry2 = dispatchesAfterRestart[0]!;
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

    const callerPrompts = readPromptLog(caller.promptLog);
    assert.equal(
      callerPrompts.filter(
        (entry) => !isUserDispatchForSession(entry, seedSid) && !isTitleGenerationPrompt(entry)
      ).length,
      0,
      `caller ${callerTarget} received unexpected session/prompt: ${JSON.stringify(callerPrompts)}`
    );
    assert.equal(
      callerPrompts.filter((entry) => entry.lodySessionId === sid).length,
      0,
      `caller ${callerTarget} mock ACP received session/prompt for delegated session ${sid}`
    );
    assert.equal(
      callerPrompts.filter((entry) => isUserDispatchForSession(entry, seedSid)).length,
      1,
      `caller ${callerTarget} must have exactly 1 seed user dispatch`
    );
    const callerTitlePrompts = callerPrompts.filter(isTitleGenerationPrompt);
    assert.ok(
      callerTitlePrompts.length <= 1,
      `caller ${callerTarget} generated unexpected extra titles (${callerTitlePrompts.length}): ${JSON.stringify(callerTitlePrompts)}`
    );
    assert.equal(
      callerTitlePrompts.filter(
        (entry) => entry.text.includes(marker1) || entry.text.includes(marker2)
      ).length,
      0,
      `caller ${callerTarget} generated a title for delegated session ${sid}`
    );
    assert.equal(
      callerPrompts.filter((entry) => {
        const cur = extractCurrentRequestText(entry);
        return cur.includes(marker1) || cur.includes(marker2);
      }).length,
      0,
      `caller ${callerTarget} received delegated turn markers`
    );
    const callerLaunches = readLaunchLog(caller.launchMarker);
    const callerSessionLaunches = callerLaunches.filter((e) => !e.isTitleAgent);
    assert.equal(
      callerSessionLaunches.length,
      1,
      `caller ${callerTarget} launched non-title Agents other than its own seed session: ${JSON.stringify(callerSessionLaunches)}`
    );
    assert.equal(
      callerSessionLaunches.filter((e) => e.lodySessionId === sid).length,
      0,
      `caller ${callerTarget} launched an Agent for delegated session ${sid}`
    );
    const callerTitleLaunches = callerLaunches.filter((e) => e.isTitleAgent);
    assert.ok(
      callerTitleLaunches.length <= 1,
      `caller ${callerTarget} launched title Agent more than seed allowance: ${JSON.stringify(callerTitleLaunches)}`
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
    fs.rmSync(mcpDumpPath, { force: true });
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
    blocks: [
      { type: 'text', text: `${replayPrefix}\n\n=== Current Request ===\nSecond turn ${m2}` },
    ],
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

  const sid = 'sess-delegated-1';
  const makeEntry = (overrides: Partial<AcpPromptTraceEntry>): AcpPromptTraceEntry => ({
    method: 'session/prompt',
    rpcId: 1,
    sessionId: 'acp-v2-sess-1',
    lodySessionId: sid,
    lodyMachineId: 'mid-exec',
    hasLodyMcp: true,
    cwd: '/tmp/repo',
    sessionOpenKind: 'session/new',
    isTitleAgent: false,
    pid: 100,
    ppid: 10,
    instanceId: 'inst-1',
    turnCounter: 1,
    resumed: false,
    blocks: [{ type: 'text', text: `Hello ${m1}` }],
    text: `Hello ${m1}`,
    receivedAtMs: 1,
    ...overrides,
  });

  const turn1Entry = makeEntry({});
  const titleEntry = makeEntry({
    lodySessionId: null,
    lodyMachineId: null,
    hasLodyMcp: false,
    cwd: '/tmp/lody-title-agent-abc',
    isTitleAgent: true,
    pid: 101,
    instanceId: 'inst-title',
    text: `You generate titles for coding sessions.\n<task_description>\nHello ${m1}\n</task_description>`,
    blocks: [
      {
        type: 'text',
        text: `You generate titles for coding sessions.\n<task_description>\nHello ${m1}\n</task_description>`,
      },
    ],
  });
  const turn2Entry = makeEntry({
    sessionOpenKind: 'session/resume',
    resumed: true,
    pid: 200,
    ppid: 20,
    instanceId: 'inst-2',
    blocks: [{ type: 'text', text: `Second ${m2}` }],
    text: `Second ${m2}`,
  });
  const disguisedDup = makeEntry({
    sessionOpenKind: 'session/new',
    lodySessionId: sid,
    isTitleAgent: true,
    text: `You generate titles for coding sessions.\nHello ${m1}`,
  });

  const validLog = [turn1Entry, titleEntry, turn2Entry];
  assert.equal(validLog.filter((e) => isUserDispatchForSession(e, sid)).length, 2);
  assert.equal(
    validLog.filter((e) => !isUserDispatchForSession(e, sid) && !isTitleGenerationPrompt(e)).length,
    0
  );
  assert.equal(isTitleGenerationPrompt(disguisedDup), false);
  assert.equal(isUserDispatchForSession(disguisedDup, sid), false);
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
    unrelated = spawn(
      process.execPath,
      ['-e', "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000);"],
      {
        stdio: 'ignore',
      }
    );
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

test('dual.4b regression: startDaemon cancels hanging /state headers or body under single startup budget, kills child, and cleans tmpRoot', async () => {
  const fixtureDir = fs.mkdtempSync('/tmp/dr4b-');
  const recordFile = path.join(fixtureDir, 'spawned.jsonl');
  const seenHeadersFile = path.join(fixtureDir, 'seen-headers.flag');
  const seenBodyFile = path.join(fixtureDir, 'seen-body.flag');
  const hangHeadersEntry = path.join(fixtureDir, 'hang-headers-daemon.mjs');
  const hangBodyEntry = path.join(fixtureDir, 'hang-body-daemon.mjs');

  const writeHangScript = (
    entryPath: string,
    mode: 'headers' | 'body',
    seenPath: string,
    evidenceTag: string
  ) => {
    const handler =
      mode === 'headers'
        ? `fs.writeFileSync(${JSON.stringify(seenPath)}, 'headers-seen'); /* leave open until aborted */`
        : `res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"startupStage":"rea', () => { fs.writeFileSync(${JSON.stringify(seenPath)}, 'body-flushed'); });`;
    fs.writeFileSync(
      entryPath,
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
        `const probeSrv = http.createServer((_req, res) => { ${handler} });`,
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
        "  version: '0.0.0-hang',",
        '  startedAt: new Date().toISOString(),',
        "  token: 'tok-hang-0123456789abcdef',",
        '}));',
        `console.error(${JSON.stringify(evidenceTag)});`,
        `fs.appendFileSync(${JSON.stringify(recordFile)}, JSON.stringify({ pid: process.pid, tmpRoot: path.dirname(dataDir) }) + '\\n');`,
        "process.on('SIGTERM', () => process.exit(0));",
        '',
      ].join('\n'),
      'utf8'
    );
  };

  writeHangScript(hangHeadersEntry, 'headers', seenHeadersFile, 'HANG_HEADERS_EVIDENCE');
  writeHangScript(hangBodyEntry, 'body', seenBodyFile, 'HANG_BODY_EVIDENCE');

  try {
    await assert.rejects(
      () =>
        startDaemon({
          target: 'node',
          nodeEntry: hangHeadersEntry,
          startupTimeoutMs: 400,
        }),
      (err: Error) => {
        assert.match(err.message, /daemon \/state ready/);
        assert.match(err.message, /HANG_HEADERS_EVIDENCE/);
        assert.match(err.message, /pid=\d+/);
        return true;
      }
    );
    assert.equal(
      fs.existsSync(seenHeadersFile),
      true,
      'child must have received /state request before timeout'
    );

    await assert.rejects(
      () =>
        startDaemon({
          target: 'node',
          nodeEntry: hangBodyEntry,
          startupTimeoutMs: 400,
        }),
      (err: Error) => {
        assert.match(err.message, /daemon \/state ready/);
        assert.match(err.message, /HANG_BODY_EVIDENCE/);
        assert.match(err.message, /pid=\d+/);
        return true;
      }
    );
    assert.equal(
      fs.existsSync(seenBodyFile),
      true,
      'child must have flushed partial /state body before abort'
    );

    const records = fs
      .readFileSync(recordFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { pid: number; tmpRoot: string });
    assert.equal(records.length, 2);
    assert.equal(isPidAlive(records[0]!.pid), false, 'header-hanging child must be killed');
    assert.equal(
      fs.existsSync(records[0]!.tmpRoot),
      false,
      'header-hanging owned tmpRoot must be removed'
    );
    assert.equal(isPidAlive(records[1]!.pid), false, 'body-hanging child must be killed');
    assert.equal(
      fs.existsSync(records[1]!.tmpRoot),
      false,
      'body-hanging owned tmpRoot must be removed'
    );
  } finally {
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

test('dual.6 regression: startDaemon returns full handle with hostPort and cleans up on post-readiness failure', async () => {
  const fixtureDir = fs.mkdtempSync('/tmp/dr6-');
  const readyEntry = path.join(fixtureDir, 'ready-daemon.mjs');
  const missingMidEntry = path.join(fixtureDir, 'missing-mid-daemon.mjs');
  const recordFile = path.join(fixtureDir, 'spawned.jsonl');

  const buildFakeScript = (statePayload: Record<string, unknown>) =>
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
      `  res.end(${JSON.stringify(JSON.stringify(statePayload))});`,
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
      "  version: '0.0.0-ready',",
      '  startedAt: new Date().toISOString(),',
      "  token: 'tok-0123456789abcdef',",
      '}));',
      `fs.appendFileSync(${JSON.stringify(recordFile)}, JSON.stringify({ pid: process.pid, tmpRoot: path.dirname(dataDir) }) + '\\n');`,
      "process.on('SIGTERM', () => process.exit(0));",
      'setInterval(() => {}, 1000);',
      '',
    ].join('\n');

  fs.writeFileSync(
    readyEntry,
    buildFakeScript({ startupStage: 'ready', machineId: 'ready-mid-6' }),
    'utf8'
  );
  fs.writeFileSync(missingMidEntry, buildFakeScript({ startupStage: 'ready' }), 'utf8');

  let daemon: DaemonHandle | null = null;
  try {
    daemon = await startDaemon({
      target: 'node',
      nodeEntry: readyEntry,
      startupTimeoutMs: 5_000,
    });
    assert.ok(
      Number.isInteger(daemon.hostPort) && daemon.hostPort > 0,
      'hostPort must be defined and positive'
    );
    assert.equal(daemon.machineId, 'ready-mid-6');
    assert.ok(daemon.terminalSocketPath.endsWith('lody-oss-terminal.sock'));
    const readyTmp = daemon.tmpRoot;
    const readyPid = daemon.runInfo.pid;
    await daemon.stop();
    daemon = null;
    assert.equal(isPidAlive(readyPid), false);
    assert.equal(fs.existsSync(readyTmp), false);

    await assert.rejects(
      () =>
        startDaemon({
          target: 'node',
          nodeEntry: missingMidEntry,
          waitForReady: false,
          startupTimeoutMs: 5_000,
        }),
      (err: Error) => {
        assert.match(err.message, /startDaemon failure: target=node pid=\d+/);
        return true;
      }
    );

    const records = fs
      .readFileSync(recordFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { pid: number; tmpRoot: string });
    assert.equal(records.length, 2);
    assert.equal(isPidAlive(records[1]!.pid), false, 'post-readiness failing child must be killed');
    assert.equal(
      fs.existsSync(records[1]!.tmpRoot),
      false,
      'owned tmpRoot must be removed on post-readiness failure'
    );
  } finally {
    if (daemon) await daemon.stop().catch(() => {});
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
});

test('dual.7 regression: registerMockAcpV2 supports explicit machine/agent-config RPC mode for Rust while preserving default Flock mode', async () => {
  const wsId = 'ws-reg-7';
  const mid = 'mid-reg-7';
  const makeStubHarness = (
    target: ParityTarget,
    rpcResponder?: (
      payload: any,
      attempt: number,
      savedConfigs: Map<string, any>
    ) => { status: number; json: any }
  ) => {
    const rpcCalls: any[] = [];
    const dpUpdates: any[] = [];
    const savedConfigs = new Map<string, any>();
    const makeDp = () =>
      ({
        join: async (_ws: string, _peer: string, _room: any) => {
          const flock = new Flock('stub-reader');
          for (const [id, cfg] of savedConfigs.entries()) {
            flock.set(['agentConfig', id], cfg);
          }
          return { payload: { bundle: flock.exportJson() } };
        },
        sendUpdate: (_ws: string, _peer: string, room: any, payload: any) => {
          dpUpdates.push({ room, payload });
          if (payload?.kind === 'flock-json' && payload.bundle) {
            const flock = new Flock('stub-ingest');
            flock.importJson(payload.bundle);
            const cfg = flock.get(['agentConfig', 'cfg-reg-7']);
            if (cfg) savedConfigs.set('cfg-reg-7', cfg);
          }
        },
        close: () => {},
      }) as unknown as DataPlaneTestClient;

    const daemon = {
      target,
      machineId: mid,
      workspaceId: wsId,
      machineRpc: async (payload: any) => {
        rpcCalls.push(payload);
        if (rpcResponder) return rpcResponder(payload, rpcCalls.length, savedConfigs);
        const cfg = payload?.params?.config;
        if (cfg?.id) savedConfigs.set(cfg.id, cfg);
        return { status: 200, json: { ok: true, result: { outcome: { ok: true } } } };
      },
      connectDataPlane: async () => makeDp(),
    } as unknown as DaemonHandle;

    return { daemon, dp: makeDp(), rpcCalls, dpUpdates };
  };

  const rpcRust = makeStubHarness('rust');
  await registerMockAcpV2(
    rpcRust.daemon,
    rpcRust.dp,
    [{ id: 'cfg-reg-7', name: 'Dual Mock V2', args: ['/tmp/mock.mjs'] }],
    { mode: 'rpc' }
  );
  assert.equal(rpcRust.rpcCalls.length, 1);
  assert.equal(rpcRust.rpcCalls[0].method, 'machine/agent-config');
  assert.equal(rpcRust.rpcCalls[0].params.action, 'save');
  assert.equal(rpcRust.rpcCalls[0].params.expectedRevision, null);
  assert.equal(rpcRust.rpcCalls[0].params.config.id, 'cfg-reg-7');
  assert.equal(rpcRust.dpUpdates.length, 0);

  const defaultRust = makeStubHarness('rust');
  await registerMockAcpV2(defaultRust.daemon, defaultRust.dp, [
    { id: 'cfg-reg-7', name: 'Mock Parity V2', args: ['/tmp/mock.mjs'] },
  ]);
  assert.equal(defaultRust.rpcCalls.length, 0);
  assert.equal(defaultRust.dpUpdates.length, 1);

  const preparingResponse = {
    status: 200,
    json: {
      ok: true,
      result: {
        type: 'machine/agent-config',
        action: 'operation',
        outcome: {
          ok: false,
          code: 'unavailable',
          error: 'Lody is still preparing the Agents on this machine.',
        },
      },
    },
  };

  // Retries transient startup "still preparing" responses until the store becomes ready.
  const recoveringNode = makeStubHarness('node', (payload, attempt, savedConfigs) => {
    if (attempt <= 2) return preparingResponse;
    const cfg = payload?.params?.config;
    if (cfg?.id) savedConfigs.set(cfg.id, cfg);
    return { status: 200, json: { ok: true, result: { outcome: { ok: true } } } };
  });
  await registerMockAcpV2(
    recoveringNode.daemon,
    recoveringNode.dp,
    [{ id: 'cfg-reg-7', name: 'Dual Mock V2', args: ['/tmp/mock.mjs'] }],
    { mode: 'rpc', rpcReadyTimeoutMs: 5_000, rpcRetryIntervalMs: 1 }
  );
  assert.equal(recoveringNode.rpcCalls.length, 3);
  assert.equal(
    new Set(recoveringNode.rpcCalls.map((c) => c.params.operationId)).size,
    1,
    'retries should keep the same operationId'
  );

  // Fails with a clear timeout message if the Agent store stays in "still preparing".
  const stuckPreparingNode = makeStubHarness('node', () => preparingResponse);
  await assert.rejects(
    () =>
      registerMockAcpV2(
        stuckPreparingNode.daemon,
        stuckPreparingNode.dp,
        [{ id: 'cfg-reg-7', name: 'Dual Mock V2', args: ['/tmp/mock.mjs'] }],
        { mode: 'rpc', rpcReadyTimeoutMs: 15, rpcRetryIntervalMs: 5 }
      ),
    (err: Error) => {
      assert.match(err.message, /Timed out after 15ms/);
      assert.match(err.message, /still preparing the Agents on this machine/);
      return true;
    }
  );
  assert.ok(stuckPreparingNode.rpcCalls.length >= 1);

  // Never retries non-transient auth, validation, or non-startup unavailable failures.
  const nonRetryableCases: Array<{ label: string; response: { status: number; json: any } }> = [
    {
      label: 'HTTP 403 auth failure',
      response: { status: 403, json: { ok: false, error: 'forbidden' } },
    },
    {
      label: 'validation error outcome',
      response: {
        status: 200,
        json: {
          ok: true,
          result: { outcome: { ok: false, code: 'invalid', error: 'Invalid Agent config.' } },
        },
      },
    },
    {
      label: 'non-startup unavailable (damaged Agent file)',
      response: {
        status: 200,
        json: {
          ok: true,
          result: {
            outcome: {
              ok: false,
              code: 'unavailable',
              error: 'The Agent file on this machine is damaged: /tmp/agents.json',
            },
          },
        },
      },
    },
  ];
  for (const { label, response } of nonRetryableCases) {
    const stub = makeStubHarness('node', () => response);
    await assert.rejects(
      () =>
        registerMockAcpV2(
          stub.daemon,
          stub.dp,
          [{ id: 'cfg-reg-7', name: 'Dual Mock V2', args: ['/tmp/mock.mjs'] }],
          { mode: 'rpc', rpcReadyTimeoutMs: 5_000, rpcRetryIntervalMs: 1 }
        ),
      (err: Error) => {
        assert.match(err.message, /Failed to save mock Agent cfg-reg-7/);
        return true;
      },
      `expected immediate rejection for ${label}`
    );
    assert.equal(stub.rpcCalls.length, 1, `must not retry ${label}`);
  }
});

test('dual.8 regression: resolveOperationTarget fails immediately on terminal operation without target', async () => {
  let getCalls = 0;
  const stubMcp = {
    callTool: async (name: string) => {
      assert.equal(name, 'lody_operation');
      getCalls += 1;
      return {
        id: 'op-term-1',
        state: 'finished',
        completion: { type: 'result', value: { items: [] } },
      };
    },
  };

  await assert.rejects(
    () =>
      resolveOperationTarget(
        stubMcp,
        { id: 'op-term-1', state: 'active', items: [{ status: 'active' }] },
        'lody_session_create (rust -> node)'
      ),
    (err: Error) => {
      assert.ok(
        err instanceof WaitAbortError,
        'must abort waitUntil immediately instead of polling to timeout'
      );
      assert.match(err.message, /ended \(finished\) without target ids/);
      return true;
    }
  );
  assert.equal(getCalls, 1);

  await assert.rejects(
    () =>
      resolveOperationTarget(
        stubMcp,
        {
          id: 'op-term-2',
          state: 'finished',
          completion: { error: { code: 'UNSUPPORTED', message: 'remote machine not supported' } },
        },
        'lody_session_create (rust -> node)'
      ),
    (err: Error) => {
      assert.ok(err instanceof WaitAbortError);
      assert.match(err.message, /UNSUPPORTED/);
      return true;
    }
  );
  assert.equal(getCalls, 1);
});
