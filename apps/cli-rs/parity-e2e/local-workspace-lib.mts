import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  type DaemonHandle,
  Flock,
  LoroDoc,
  appendSessionUserTurn,
  createGitFixtureRepo,
  createMockAcpV2Script,
  registerMockAcpV2,
  waitUntil,
} from './harness.mts';

export type Backend = 'loro' | 'roost';

/** Calls the daemon's local-workspace endpoint and returns its result, or throws its error. */
export async function control(daemon: DaemonHandle, payload: Record<string, unknown>) {
  const { status, json } = await daemon.controlPost('/local-workspace-control', payload);
  if (status !== 200 || json?.ok !== true) {
    throw Object.assign(new Error(`${status} ${JSON.stringify(json)}`), {
      code: String(json?.error).split(':')[0],
    });
  }
  return json.result;
}

/** Everything a conversation needs in one workspace: a project, an Agent and a reader. */
export async function openWorkspace(daemon: DaemonHandle, workspaceId: string) {
  // The Node daemon has one local workspace and no endpoint for them.
  const local = daemon.target === 'rust' && workspaceId.startsWith('lw_');
  const userId = local ? (await control(daemon, { type: 'list' })).ownerUserId : daemon.userId;
  const scoped = { ...daemon, workspaceId, userId } as DaemonHandle;
  const dp = await daemon.connectDataPlane();
  const parent = fs.mkdtempSync(path.join(daemon.tmpRoot, 'repo-'));
  const repoDir = createGitFixtureRepo(parent);
  const added = await daemon.projectControl({
    type: 'local-project/add',
    machineId: daemon.machineId,
    rootPath: repoDir,
    workspace: workspaceId,
  });
  assert.equal(added.status, 200, JSON.stringify(added.json));
  const agentId = `cfg-${crypto.randomUUID()}`;
  const agent = { id: agentId, name: 'Mock', args: [createMockAcpV2Script(daemon.tmpRoot)] };
  await registerMockAcpV2(scoped, dp, [agent], { mode: 'rpc' });
  return {
    daemon: scoped,
    dp,
    repoDir,
    agentId,
    projectId: added.json.result.localProjectId as string,
  };
}
type SignTurn = (turn: {
  machineId: string;
  sessionId: string;
  turnId: string;
  inputConfig: unknown;
}) => Promise<string>;
/** `sign` is set for encrypted workspaces, where Agents only run signed messages. */
export type OpenWorkspace = Awaited<ReturnType<typeof openWorkspace>> & { sign?: SignTurn };

/** Starts a conversation, waits for the Agent's reply and returns the session id. */
export async function chat(
  ws: OpenWorkspace,
  backend: Backend,
  prompt: string,
  attachments: Record<string, unknown>[] = [],
  sessionId: string = crypto.randomUUID(),
  replyFinished = true
) {
  const { daemon, dp } = ws;
  const { workspaceId, machineId, userId } = daemon;
  const roomId = `session-${sessionId}`;
  const turnId = crypto.randomUUID();
  const peer = `peer-${sessionId.slice(0, 8)}`;
  const meta = new Flock(peer);
  const setMeta = (fields: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(fields)) meta.set(['m', roomId, key], value);
    dp.sendUpdate(
      workspaceId,
      peer,
      { scope: 'meta' },
      { kind: 'flock-json', bundle: meta.exportJson() }
    );
  };
  await dp.join(workspaceId, peer, { scope: 'meta' });
  meta.set(['e', roomId], true);
  const fields = {
    id: sessionId,
    machineId,
    userId,
    cliType: 'custom',
    agentType: 'mock-parity-v2',
    agentConfigId: ws.agentId,
    isArchived: false,
    createdAt: new Date().toISOString(),
    status: { type: 'initializing' },
    historyBackend: backend,
    project: { type: 'local', id: ws.projectId, name: 'repo', path: ws.repoDir },
  };
  const inputConfig = {
    prompt,
    cliType: 'custom',
    agentType: 'mock-parity-v2',
    modelId: 'v2-pro',
    modeId: 'agent',
    ...(attachments.length > 0 && {
      inputBlocks: [{ type: 'text', text: prompt }, ...attachments],
    }),
  };
  const e2eeIntent = await ws.sign?.({ machineId, sessionId, turnId, inputConfig });
  if (backend === 'loro') {
    const room = { scope: 'doc' as const, docId: roomId };
    await dp.join(workspaceId, peer, room);
    const doc = new LoroDoc();
    appendSessionUserTurn(doc, sessionId, turnId, prompt, {
      userId,
      inputBlocks: inputConfig.inputBlocks,
      extraItems: attachments,
      e2eeIntent,
    });
    dp.sendUpdate(workspaceId, peer, room, {
      kind: 'doc-update',
      dataBase64: Buffer.from(doc.export({ mode: 'snapshot' })).toString('base64'),
    });
  } else {
    setMeta(fields);
    await waitUntil(async () => (await history(daemon, sessionId, true)) !== null, 'Roost session');
    const written = await daemon.sessionControl({
      type: 'session/history-write',
      machineId,
      workspaceId,
      sessionId,
      operation: 'append',
      payload: {
        entry: {
          id: turnId,
          role: 'user',
          userId,
          timestamp: new Date().toISOString(),
          status: 'pending',
          finished: true,
          fileDiff: [],
          items: [{ type: 'text', text: prompt }, ...attachments],
          inputConfig,
          ...(e2eeIntent && { e2eeIntent }),
        },
      },
    });
    assert.equal(written.final?.success, true, JSON.stringify(written.final));
  }
  setMeta({ ...fields, latestUserMsgId: turnId });
  await waitForReply(daemon, sessionId, turnId, prompt, replyFinished);
  return sessionId;
}

async function waitForReply(
  daemon: DaemonHandle,
  sessionId: string,
  id: string,
  prompt: string,
  finished = true
) {
  const reply = await waitUntil(
    async () => {
      const turns = (await history(daemon, sessionId)) ?? [];
      return turns.find((turn) => turn.userTurnId === id && turn.finished === finished);
    },
    `reply to "${prompt}"`,
    25_000
  );
  // The Agent repeats what it was sent. Nobody but the owner writes in these tests.
  assert.doesNotMatch(JSON.stringify(reply.items), /another workspace member/);
}

/** Sends another message to a conversation and waits for the reply. */
export async function continueChat(
  ws: OpenWorkspace,
  backend: Backend,
  sessionId: string,
  prompt: string
) {
  const { machineId, workspaceId, userId } = ws.daemon;
  const id = crypto.randomUUID();
  const peer = `peer-${id.slice(0, 8)}`;
  const docId = `session-${sessionId}`;
  const inputConfig = {
    prompt,
    cliType: 'custom',
    agentType: 'mock-parity-v2',
    modelId: 'v2-pro',
    modeId: 'agent',
  };
  const e2eeIntent = await ws.sign?.({ machineId, sessionId, turnId: id, inputConfig });
  const dp = await ws.daemon.connectDataPlane();
  try {
    if (backend === 'loro') {
      const room = { scope: 'doc' as const, docId };
      const joined = await dp.join(workspaceId, peer, room);
      const doc = new LoroDoc();
      doc.import(Buffer.from(joined.payload.dataBase64, 'base64'));
      appendSessionUserTurn(doc, sessionId, id, prompt, { userId, e2eeIntent });
      dp.sendUpdate(workspaceId, peer, room, {
        kind: 'doc-update',
        dataBase64: Buffer.from(doc.export({ mode: 'snapshot' })).toString('base64'),
      });
    } else {
      const { final } = await ws.daemon.sessionControl({
        type: 'session/history-write',
        machineId,
        workspaceId,
        sessionId,
        operation: 'append',
        payload: {
          entry: {
            id,
            role: 'user',
            userId,
            timestamp: new Date().toISOString(),
            status: 'pending',
            finished: true,
            fileDiff: [],
            items: [{ type: 'text', text: prompt }],
            inputConfig,
            ...(e2eeIntent && { e2eeIntent }),
          },
        },
      });
      assert.equal(final?.success, true, JSON.stringify(final));
    }
    await dp.join(workspaceId, peer, { scope: 'meta' });
    const meta = new Flock(peer);
    meta.set(['m', docId, 'latestUserMsgId'], id);
    dp.sendUpdate(
      workspaceId,
      peer,
      { scope: 'meta' },
      { kind: 'flock-json', bundle: meta.exportJson() }
    );
    await waitForReply(ws.daemon, sessionId, id, prompt);
  } finally {
    await dp.close();
  }
}

/** Creates an hourly schedule. */
export async function createSchedule(ws: OpenWorkspace, prompt: string) {
  const { machineId, workspaceId } = ws.daemon;
  const scheduleId = crypto.randomUUID();
  const send = async (command: Record<string, unknown>) => {
    const { json } = await ws.daemon.controlPost('/schedule-control', {
      machineId,
      workspaceId,
      command: { scheduleId, requestId: crypto.randomUUID(), ...command },
    });
    assert.equal(json?.ok, true, JSON.stringify(json));
  };
  const draft = {
    title: 'Hourly',
    machineId,
    trigger: { kind: 'interval', everyMs: 3_600_000, anchorAt: new Date().toISOString() },
    misfirePolicy: { kind: 'run_once' },
    overlapPolicy: 'skip',
    agent: { agentConfigId: ws.agentId },
    mcpServerIds: [],
    destination: { kind: 'new_session' },
    retryPolicy: { dispatchMaxAttempts: 2, dispatchMaxAgeMs: 300_000 },
    prompt,
  };
  await send({ action: 'create', draft });
  return { scheduleId, send };
}

/** Creates a schedule, runs it and waits for the Agent to be asked. */
export async function runSchedule(ws: OpenWorkspace, promptLog: string, prompt: string) {
  const { send } = await createSchedule(ws, prompt);
  await send({ action: 'run' });
  await waitUntil(
    () => fs.existsSync(promptLog) && fs.readFileSync(promptLog, 'utf8').includes(prompt),
    `scheduled run in ${ws.daemon.workspaceId}`,
    15_000
  );
}

/** Stores one file of every kind a workspace keeps and returns the blocks that refer to them. */
export async function storeFiles(ws: OpenWorkspace, sessionId: string, content: string) {
  const { daemon } = ws;
  const { machineId, workspaceId } = daemon;
  const source = path.join(daemon.tmpRoot, 'notes.txt');
  fs.writeFileSync(source, content);
  const send = async (payload: Record<string, unknown>) => {
    const { final } = await daemon.sessionControl({ machineId, workspaceId, ...payload });
    assert.equal(final?.success, true, JSON.stringify(final));
    return final;
  };
  const prepared = await send({
    type: 'session/attachment-prepare',
    sessionId,
    path: source,
    kind: 'file',
    fileName: 'notes.txt',
    mimeType: 'text/plain',
  });
  const sent = await send({ type: 'session/file-send-local', sessionId, paths: [source] });
  await send({
    type: 'today/asset-store-local',
    assetId: `ta_${'0'.repeat(26)}`,
    mime: 'image/png',
    base64: Buffer.from(content).toString('base64'),
  });
  fs.rmSync(source);
  return {
    attachment: prepared.attachment as Record<string, unknown> & { path: string },
    sentFile: sent.files[0] as Record<string, unknown> & { fileId: string },
  };
}

/** The conversation as the daemon stores it, or null while it is not available. */
export async function history(daemon: DaemonHandle, sessionId: string, allowMissing = false) {
  const { status, final } = await daemon.sessionControl({
    type: 'session/history-read',
    machineId: daemon.machineId,
    workspaceId: daemon.workspaceId,
    sessionId,
    query: { kind: 'readAll' },
  });
  if (status !== 200 || final?.success !== true) {
    // The Node daemon serves these conversations as documents only.
    if (final?.error === 'Session does not use Roost history.') return document(daemon, sessionId);
    if (allowMissing) return null;
    throw new Error(`history-read failed: ${status} ${JSON.stringify(final)}`);
  }
  return final.result as any[];
}

/** The turns in the conversation's Loro document. */
export async function document(daemon: DaemonHandle, sessionId: string) {
  const dp = await daemon.connectDataPlane();
  try {
    const room = { scope: 'doc' as const, docId: `session-${sessionId}` };
    const joined = await dp.join(daemon.workspaceId, `reader-${sessionId.slice(0, 8)}`, room);
    const doc = new LoroDoc();
    doc.import(Buffer.from(joined.payload.dataBase64, 'base64'));
    return doc.toJSON().history as any[];
  } finally {
    dp.close();
  }
}

/** Calls a Lody tool as the Agent of `sessionId` would. */
export async function callMcp(ws: OpenWorkspace, sessionId: string, name: string, args: object) {
  const { daemon } = ws;
  const response = await daemon.requestUds(
    daemon.runInfo.controlSocketPath,
    'POST',
    '/mcp-control',
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    {
      'x-lody-local-token': daemon.runInfo.token,
      'x-lody-local-control': '1',
      'x-lody-mcp-session-id': sessionId,
      'x-lody-mcp-workspace-id': daemon.workspaceId,
      'x-lody-mcp-machine-id': daemon.machineId,
      'x-lody-mcp-workdir-b64': Buffer.from(daemon.tmpRoot).toString('base64url'),
    },
    { timeoutMs: 20_000 }
  );
  const result = response.json?.result;
  assert.ok(result && !result.isError, JSON.stringify(response.json));
  return JSON.parse(result.content[0].text);
}

/** Files under `root` that contain `needle`. */
export function filesContaining(root: string, needle: string) {
  return fs
    .readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => fs.readFileSync(file).includes(needle));
}

/** Records connection attempts and DNS queries of the current network namespace. */
export async function watchEgress() {
  assert.equal(process.env.LODY_LW_OFFLINE, '1', 'run through run-local-workspace.mts');
  // Not /sys/class/net, which still shows the namespace it was mounted in.
  const sent = () => {
    const line = fs.readFileSync('/proc/net/dev', 'utf8').match(/^ *trap:(.*)$/m);
    assert.ok(line, 'run through run-local-workspace.mts');
    return Number(line[1]!.trim().split(/ +/)[9]);
  };
  const names: string[] = [];
  const dns = dgram.createSocket('udp4');
  dns.on('message', (packet) => names.push(packet.subarray(12).toString('latin1')));
  await new Promise<void>((resolve, reject) => {
    dns.once('error', reject);
    dns.bind(53, '127.0.0.53', resolve);
  });
  const start = sent();
  return {
    report: () => ({ packets: sent() - start, names: [...names] }),
    close: () => dns.close(),
  };
}

/** Proves that the trap notices both kinds of attempt before its silence is trusted. */
export async function assertEgressTrapWorks() {
  const trap = await watchEgress();
  try {
    await new Promise<void>((resolve) => {
      const socket = net.connect({ host: '192.0.2.1', port: 443, timeout: 300 });
      const done = () => (socket.destroy(), resolve());
      socket.once('timeout', done).once('error', done);
    });
    const query = dgram.createSocket('udp4');
    await new Promise((resolve) => query.send('probe-query-name', 53, '127.0.0.53', resolve));
    await waitUntil(() => trap.report().names.length > 0, 'DNS probe');
    query.close();
    assert.ok(trap.report().packets > 0, 'the trap missed a connection attempt');
  } finally {
    trap.close();
  }
}
