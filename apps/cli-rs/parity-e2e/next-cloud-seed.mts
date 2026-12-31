// A standalone producer in the disposable self-host daemon's storage. A consumer
// must fetch the session through its own authenticated workspace connection.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { Effect } from '../../cli/node_modules/effect/dist/index.js';
import type { LocalSessionControlResponse } from '../../../packages/shared/src/message.ts';
import { assertLoopback, readDaemonInfo, waitFor } from './e2ee-e2e-lib.mts';
import { DataPlaneTestClient, Flock, localIpc, localSessionControl } from './harness.mts';
import type { MobileSelfhostServer } from './mobile-selfhost-server.mts';

type Server = MobileSelfhostServer;
type Text = { id: string; role: 'user' | 'assistant'; text: string };
export type NextCloudHistorySeed = {
  workspaceId: string;
  sessionId: string;
  title: string;
  messages: Text[];
};

function fixtureOrigin(server: Server) {
  const { convexUrl, siteUrl, workspaceId, testAccount } = server.readyInfo;
  const url = assertLoopback(convexUrl);
  assert.ok(url.port && url.origin === convexUrl && siteUrl === convexUrl);
  assert.match(workspaceId, /^ws-selfhost-[0-9a-f]{8}$/);
  assert.ok(testAccount.email === 'e2e@lody.local', 'Use only the built-in self-host test account');
  return url.origin;
}

async function executor(server: Server) {
  fixtureOrigin(server);
  const { daemonControl, daemonPid, machineId, workspaceId, localProjectId } = server.readyInfo;
  assert.ok(daemonControl && daemonPid && localProjectId, 'Start the self-host fixture with startDaemon:true');
  assert.equal(server.dataDir, join(daemonControl.workdir, 'd'));
  const run = await readDaemonInfo(server.dataDir);
  assert.ok(run.pid === daemonPid && run.controlSocketPath === daemonControl.controlSocketPath &&
    run.token === daemonControl.token, 'Fixture daemon was replaced');
  assert.ok('dataPlaneSocketPath' in run && typeof run.dataPlaneSocketPath === 'string');
  const client = localIpc.makeLocalControlClientSocket({
    socketPath: run.controlSocketPath, token: run.token
  });
  async function send(sessionId: string, action: Record<string, unknown>) {
    const message = { ...action, sessionId, machineId, workspaceId };
    assert.ok(localSessionControl.isLocalSessionControlRequest(message), 'Invalid fixture request');
    const frames: LocalSessionControlResponse[] = await Effect.runPromise(
      client.sessionControl(message, { timeoutMs: 15000 })
    );
    const reply = frames.at(-1);
    assert.ok(reply && 'sessionId' in reply && reply.sessionId === sessionId &&
      'success' in reply && reply.success, `Fixture ${action.type} failed`);
    return reply;
  }
  return { send, localProjectId, plane: new DataPlaneTestClient(run.dataPlaneSocketPath, run.token) };
}

// Batch an ordered, fully handled prefix so the two real ACP exchanges cross
// a production history-page boundary. Nothing in this prefix should run.
function prefix(userId: string) {
  const messages: Text[] = [];
  const history = Array.from({ length: 24 }, (_, n) => {
    const id = randomUUID();
    const role = n % 2 === 0 ? 'user' : 'assistant';
    const text = 'Earlier cloud line ' + String(n + 1).padStart(2, '0');
    const parent = messages.at(-1)?.id;
    messages.push({ id, role, text });
    return {
      id, role, timestamp: new Date(Date.UTC(2025, 0, 1, 0, 0, n)).toISOString(),
      ...(role === 'user'
        ? { userId, status: 'handled', inputConfig: { prompt: text } }
        : { userTurnId: parent }),
      finished: true, fileDiff: [], items: [{ type: 'text', text }]
    };
  });
  return { history, messages };
}

type Entry = {
  id: string;
  role: string;
  status?: string;
  finished?: boolean;
  userTurnId?: string;
  items?: { type?: string; text?: string }[];
};

function plain(entry: Entry) {
  return {
    id: entry.id, role: entry.role,
    text: entry.items?.filter((item) => item.type === 'text').map((item) => item.text).join('')
  };
}

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CREATION_PROMPT_PREFIX = 'next cloud first prompt';
const PRIOR_CLOUD_MARKER_RE = /^cloud-(?:sent|stopped)-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function creationMarkerFor(workspaceId: string): string {
  return `cloud-create-${workspaceId}`;
}

function creationPromptFor(workspaceId: string): string {
  return `${CREATION_PROMPT_PREFIX} [MARK:${creationMarkerFor(workspaceId)}]`;
}

function isCanonicalUuidV4(value: string): boolean {
  return UUID_V4_RE.test(value);
}

/** Publishes the daemon's real localProject and reviewed agentConfig into the
 * machine flock without any deleteLocalProject command, preserving existing fields. */
export async function ensureNextCloudCreationCatalog(server: Server): Promise<void> {
  const { machineId, workspaceId, agentType, agentConfigId } = server.readyInfo;
  const { localProjectId, plane } = await executor(server);
  const room = { scope: 'flock-doc' as const, flockDocId: `${workspaceId}:mf:${machineId}` };
  const peer = 'next-cloud-mf-' + randomUUID().slice(0, 8);
  const mf = new Flock(peer);
  try {
    await plane.connect();
    const joined = await plane.join(workspaceId, peer, room);
    if (joined.payload?.bundle) mf.importJson(joined.payload.bundle);
    assert.equal(
      mf.get(['cmd', 'deleteLocalProject', localProjectId]),
      undefined,
      'Fixture local project must not have a pending delete command'
    );
    const existingAgent = mf.get(['agentConfig', agentConfigId]);
    assert.ok(
      existingAgent &&
        typeof existingAgent === 'object' &&
        (existingAgent as Record<string, unknown>).id === agentConfigId &&
        (existingAgent as Record<string, unknown>).machineId === machineId,
      'Fixture agentConfig missing or mismatched in machine flock'
    );
    mf.set(['agentConfig', agentConfigId], {
      ...(existingAgent as Record<string, unknown>),
      id: agentConfigId,
      machineId,
      cliType: 'custom',
      agentType,
      enabled: true,
      needsReview: false,
    });
    mf.set(['localProject', localProjectId], {
      id: localProjectId,
      name: basename(server.projectDir),
      rootPath: server.projectDir,
    });
    plane.sendUpdate(workspaceId, peer, room, {
      kind: 'flock-json',
      bundle: mf.exportJson(),
    });
  } finally {
    plane.close();
    mf.free?.();
  }

  await waitFor(async () => {
    const { plane: reader } = await executor(server);
    const check = new Flock('next-cloud-mf-check-' + randomUUID().slice(0, 8));
    try {
      await reader.connect();
      const joined = await reader.join(workspaceId, 'next-cloud-mf-check', room);
      if (joined.payload?.bundle) check.importJson(joined.payload.bundle);
      const proj = check.get(['localProject', localProjectId]) as Record<string, unknown> | undefined;
      const agent = check.get(['agentConfig', agentConfigId]) as Record<string, unknown> | undefined;
      return Boolean(
        proj &&
          proj.id === localProjectId &&
          proj.rootPath === server.projectDir &&
          check.get(['cmd', 'deleteLocalProject', localProjectId]) === undefined &&
          agent &&
          agent.id === agentConfigId &&
          agent.machineId === machineId &&
          agent.enabled === true &&
          agent.needsReview === false
      );
    } finally {
      reader.close();
      check.free?.();
    }
  }, 20000);
}

export async function countNextCloudAcpEvents(server: Server): Promise<number> {
  const log = await readFile(server.acpEventLogPath, 'utf8').catch(() => '');
  return log.split('\n').slice(0, -1).filter(Boolean).length;
}

async function readMetaSession(
  server: Server,
  workspaceId: string,
  sessionId: string
): Promise<Record<string, unknown> | undefined> {
  const { plane } = await executor(server);
  const room = `session-${sessionId}`;
  const peer = 'next-cloud-meta-' + randomUUID().slice(0, 8);
  const meta = new Flock(peer);
  let joinedRoom = false;
  try {
    await plane.connect();
    const joined = await plane.join(workspaceId, peer, { scope: 'meta' });
    joinedRoom = true;
    if (joined.payload?.bundle) meta.importJson(joined.payload.bundle);
    if (!meta.get(['e', room])) return undefined;
    const read = (key: string) => meta.get(['m', room, key]);
    return {
      id: read('id'),
      title: read('title'),
      machineId: read('machineId'),
      userId: read('userId'),
      historyBackend: read('historyBackend'),
      project: read('project'),
    };
  } finally {
    if (joinedRoom) {
      try {
        plane.leave(workspaceId, peer, { scope: 'meta' });
      } catch {
        // Best-effort leave before destroying the socket.
      }
    }
    plane.close();
    meta.free?.();
  }
}

/** Independently verifies a newly created cloud session executed the agreed
 * first prompt exactly once across ACP events and Roost history. */
export async function observeNextCloudCreation(
  server: Server,
  sessionId: string,
  afterAcpEvents = 0
): Promise<NextCloudHistorySeed> {
  assert.ok(isCanonicalUuidV4(sessionId), 'sessionId must be a canonical lowercase UUIDv4');
  const { workspaceId, machineId, localProjectId, testAccount } = server.readyInfo;
  const creationMarker = creationMarkerFor(workspaceId);
  const creationPrompt = creationPromptFor(workspaceId);
  const { send } = await executor(server);
  return waitFor(async () => {
    const log = await readFile(server.acpEventLogPath, 'utf8');
    const windowEvents = log
      .split('\n')
      .slice(0, -1)
      .slice(afterAcpEvents)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as AgentEvent);
    const creationEvents: AgentEvent[] = [];
    const titleEvents: AgentEvent[] = [];
    for (const event of windowEvents) {
      if (event.event !== 'prompt-start' && event.event !== 'prompt-end' && event.event !== 'prompt-crash') {
        continue;
      }
      if (event.mode === 'title') {
        titleEvents.push(event);
      } else if (event.marker === creationMarker) {
        assert.notEqual(event.event, 'prompt-crash', 'Creation prompt crashed scripted agent');
        assert.equal(event.mode, 'reply', 'Unexpected mode for creation prompt marker');
        creationEvents.push(event);
      } else if (!(typeof event.marker === 'string' && PRIOR_CLOUD_MARKER_RE.test(event.marker))) {
        assert.fail('Unexpected non-creation prompt event');
      }
    }
    const starts = creationEvents.filter((event) => event.event === 'prompt-start');
    const ends = creationEvents.filter((event) => event.event === 'prompt-end');
    assert.ok(starts.length <= 1 && ends.length <= 1, 'Agent executed creation prompt more than once');
    const start = starts[0];
    const end = ends[0];
    if (!start || !end) return;
    assert.ok(start.session_id && start.session_id === end.session_id && start.pid === end.pid);
    assert.equal(end.stop_reason, 'end_turn');
    for (const titleEvent of titleEvents) {
      if (titleEvent.marker === creationMarker) {
        assert.ok(
          titleEvent.session_id && titleEvent.session_id !== start.session_id,
          'Title prompt ran inside the creation ACP session'
        );
      }
    }

    const meta = await readMetaSession(server, workspaceId, sessionId);
    if (!meta) return;
    assert.equal(meta.id, sessionId);
    assert.equal(meta.machineId, machineId);
    assert.equal(meta.userId, testAccount.userId);
    assert.equal(meta.historyBackend, 'roost');
    assert.ok(meta.project && typeof meta.project === 'object', 'Missing Meta project');
    assert.equal((meta.project as Record<string, unknown>).localProjectId, localProjectId);

    const read = await send(sessionId, { type: 'session/history-read', query: { kind: 'readAll' } });
    assert.ok(read.type === 'session/history-read_response' && Array.isArray(read.result));
    const rows = read.result as Entry[];
    assert.ok(rows.length <= 2, 'Unexpected duplicate or extra creation history rows');
    if (rows.length < 2) return;
    const user = rows[0]!;
    const assistant = rows[1]!;
    if (!assistant.finished || user.status !== 'handled') return;
    assert.equal(user.role, 'user');
    assert.equal(assistant.role, 'assistant');
    assert.equal(assistant.userTurnId, user.id);
    const userText = plain(user).text;
    const assistantText = plain(assistant).text;
    assert.equal(userText, creationPrompt);
    assert.equal(assistantText, `Echo: ${creationPrompt}`);
    assert.notEqual(user.id, assistant.id);
    const title = typeof meta.title === 'string' && meta.title.trim() ? meta.title : sessionId;
    return {
      workspaceId,
      sessionId,
      title,
      messages: [
        { id: user.id, role: 'user', text: creationPrompt },
        { id: assistant.id, role: 'assistant', text: `Echo: ${creationPrompt}` },
      ],
    };
  }, 28000);
}

/** Uses the daemon's real local Meta, Roost and ACP endpoints. Its RepoEngine
 * owns all remote synchronization. Never share a database with the reader. */
export async function seedNextCloudHistory(server: Server): Promise<NextCloudHistorySeed> {
  await ensureNextCloudCreationCatalog(server);
  const { machineId, workspaceId, agentType, agentConfigId, testAccount } = server.readyInfo;
  const { userId } = testAccount;
  const { send, localProjectId, plane } = await executor(server);
  const sessionId = randomUUID();
  const title = 'Shared history ' + sessionId.slice(0, 8);
  const { history, messages } = prefix(userId);
  const lastUser = messages.at(-2)!.id;
  const room = 'session-' + sessionId;
  const peer = 'next-cloud-' + sessionId;
  const meta = new Flock(peer);
  try {
    await plane.connect();
    await plane.join(workspaceId, peer, { scope: 'meta' });
    const fields = {
      id: sessionId, title, titleSource: 'user', userId, machineId, agentType, agentConfigId,
      cliType: 'custom', historyBackend: 'roost', isArchived: false,
      createdAt: history[0]!.timestamp, updatedAt: history.at(-1)!.timestamp,
      latestUserMsgId: lastUser, lastHandledUserMsgId: lastUser, status: { type: 'idle' },
      project: {
        kind: 'local', localProjectId, rootPath: server.projectDir, name: basename(server.projectDir)
      }
    };
    meta.set(['e', room], true);
    for (const [key, value] of Object.entries(fields)) meta.set(['m', room, key], value);
    plane.sendUpdate(workspaceId, peer, { scope: 'meta' }, { kind: 'flock-json', bundle: meta.exportJson() });
    // This diagnostic reads the self-host's synced Meta. Its Loro counters
    // cannot establish Roost contents, which the reader must verify itself.
    await waitFor(async () => {
      const { sessions } = await server.getState();
      if (Array.isArray(sessions) && sessions.some((row) =>
        row.id === sessionId && row.title === title && row.machineId === machineId)) return true;
    }, 25000);
  } finally {
    plane.close();
    meta.free?.();
  }

  const copy = await send(sessionId, {
    type: 'session/history-write', operation: 'copy_history', payload: { history }
  });
  assert.ok(copy.type === 'session/history-write_response' && copy.historyCount === history.length);
  for (const round of ['one', 'two']) {
    const reply = `Cloud answer ${round} ${sessionId.slice(0, 8)}`;
    const prompt = `Cloud question ${round} [SCRIPTED:REPLY:${reply}]`;
    const userTurnId = randomUUID();
    const receipt = await send(sessionId, {
      type: 'session/chat', userTurnId, userId,
      userName: 'Self-host tester', userEmail: testAccount.email,
      acpSessionConfig: { cliType: 'custom', agentType, agentConfigId, prompt }
    });
    assert.ok(receipt.type === 'session/chat_response' && receipt.userTurnId === userTurnId);
    const rows = await waitFor(async () => {
      const read = await send(sessionId, { type: 'session/history-read', query: { kind: 'readAll' } });
      assert.ok(read.type === 'session/history-read_response' && Array.isArray(read.result));
      const entries = read.result as Entry[];
      return entries.some((entry) => entry.role === 'assistant' && entry.finished &&
        entry.userTurnId === userTurnId) ? entries : undefined;
    }, 30000);
    const assistant = rows.at(-1)!;
    assert.equal(assistant.userTurnId, userTurnId);
    messages.push({ id: userTurnId, role: 'user', text: prompt },
      { id: assistant.id, role: 'assistant', text: reply });
    assert.deepEqual(rows.map(plain), messages);
  }
  assert.equal(new Set(messages.map((row) => row.id)).size, messages.length);
  return { workspaceId, sessionId, title, messages };
}

type AgentEvent = {
  event: string;
  mode?: string;
  marker?: string;
  session_id?: string;
  pid: number;
  stop_reason?: string;
};

/** Only observe the original fixture. A successful input receipt alone doesn't
 * prove that the executor ran, how often it ran, or whether Stop reached it. */
export async function observeNextCloudTurn(
  server: Server,
  seed: NextCloudHistorySeed,
  phase: 'sent' | 'stopped'
): Promise<NextCloudHistorySeed> {
  assert.equal(server.readyInfo.workspaceId, seed.workspaceId);
  const { send } = await executor(server);
  const { sessionId } = seed;
  const stages = phase === 'sent' ? ['sent'] : ['sent', 'stopped'];
  const expected = seed.messages.length + 2 * stages.length;
  let progress = 'waiting';
  return waitFor(async () => {
    // An append in progress may not yet have terminated the final JSON line.
    const log = await readFile(server.acpEventLogPath, 'utf8');
    const events = log.split('\n').slice(0, -1).map((line) => JSON.parse(line) as AgentEvent);
    for (const stage of stages) {
      const marker = 'cloud-' + stage + '-' + sessionId;
      const marked = events.filter((event) => event.marker === marker);
      const starts = marked.filter((event) => event.event === 'prompt-start');
      const ends = marked.filter((event) => event.event === 'prompt-end');
      assert.ok(starts.length <= 1 && ends.length <= 1, 'Agent processed the same prompt twice');
      const start = starts[0];
      const end = ends[0];
      if (!start || !end) {
        progress = [stage, 'acp', events.length, starts.length, ends.length].join('-')
        return;
      }
      assert.ok(start.session_id && start.session_id === end.session_id && start.pid === end.pid);
      assert.equal(end.stop_reason, stage === 'sent' ? 'end_turn' : 'cancelled');
      if (stage === 'stopped' && !events.slice(events.indexOf(start) + 1).some((event) =>
        event.event === 'session-cancel' && event.session_id === start.session_id && event.pid === start.pid
      )) return;
    }

    const read = await send(sessionId, { type: 'session/history-read', query: { kind: 'readAll' } });
    assert.ok(read.type === 'session/history-read_response' && Array.isArray(read.result));
    const rows = read.result as Entry[];
    assert.ok(rows.length <= expected, 'Unexpected duplicate or extra cloud history rows');
    progress = [phase, 'rows', rows.length, expected].join('-')
    if (rows.length < expected) return;
    const user = rows.at(-2)!;
    const assistant = rows.at(-1)!;
    progress = [phase, 'settle', Number(!!assistant.finished), Number(user.status === 'handled'), Number(user.status === 'canceled')].join('-')
    if (!assistant.finished || user.status !== (phase === 'sent' ? 'handled' : 'canceled')) return;
    assert.equal(user.role, 'user');
    assert.equal(assistant.role, 'assistant');
    assert.equal(assistant.userTurnId, user.id);
    const messages = rows.map((row): Text => {
      const { id, role, text } = plain(row);
      assert.ok(id && (role === 'user' || role === 'assistant') && typeof text === 'string');
      return { id, role, text };
    });
    assert.equal(new Set(messages.map((row) => row.id)).size, messages.length);
    assert.deepEqual(messages.slice(0, seed.messages.length), seed.messages);
    return { ...seed, messages };
  }, 28000).catch((error:unknown) => {
    if (error instanceof Error && error.message.startsWith('Readiness deadline exceeded')) throw new Error('probe-' + progress)
    throw error
  });
}

type Login = { token: string; user: { id: string } };

async function authenticatedOwner(server: Server) {
  const origin = fixtureOrigin(server);
  const { workspaceId, testAccount } = server.readyInfo;
  async function request<T>(path: string, body?: object, token?: string): Promise<T> {
    const response = await fetch(origin + '/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: 'Bearer ' + token } : {})
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(10000)
    });
    assert.equal(response.status, 200, 'Self-host request failed at ' + path);
    return (await response.json()) as T;
  }
  const owner = await request<Login>('auth/sign-in/email', {
    email: testAccount.email, password: testAccount.password
  });
  assert.equal(owner.user.id, testAccount.userId);
  const role = (token: string) => request<{ role: string }>(
    'auth/organization/get-active-member-role?organizationId=' + encodeURIComponent(workspaceId),
    undefined, token
  );
  assert.equal((await role(owner.token)).role, 'owner');
  return { request, owner, role };
}

/** These real organizations sort ahead of ws-selfhost- in the directory.
 * Their creator uses a separate session from the desktop under test. */
export async function seedNextCloudDirectory(server: Server) {
  const { request, owner } = await authenticatedOwner(server);
  for (let i = 0; i < 25; i++) {
    const item = await request<{ id: string }>('auth/organization/create', {
      name: 'Directory fixture ' + i, slug: 'directory-fixture-' + i
    }, owner.token);
    assert.match(item.id, /^ws-[0-9a-f]{8}$/);
  }
}

/** Transfer only this disposable ordinary workspace. Keep the original session
 * signed in, so the reader must notice the loss of its owner role itself. */
export async function transferNextCloudOwnership(server: Server, seed: NextCloudHistorySeed) {
  const { workspaceId } = server.readyInfo;
  assert.equal(seed.workspaceId, workspaceId);
  const { request, owner, role } = await authenticatedOwner(server);
  const email = 'second-' + randomUUID() + '@example.invalid';
  const member = await request<Login>('auth/sign-up/email', {
    email, name: 'Synthetic new owner', password: randomUUID()
  });
  assert.ok(member.user.id && member.user.id !== owner.user.id);
  const invitation = await request<{ id: string; organizationId: string }>(
    'auth/organization/invite-member', { organizationId: workspaceId, email, role: 'member' },
    owner.token
  );
  assert.equal(invitation.organizationId, workspaceId);
  const accepted = await request<{ member: { id: string; userId: string; organizationId: string } }>(
    'auth/organization/accept-invitation', { invitationId: invitation.id }, member.token
  );
  assert.equal(accepted.member.organizationId, workspaceId);
  assert.equal(accepted.member.userId, member.user.id);
  const jwt = await request<{ token: string }>('auth/convex/token', undefined, owner.token);
  assert.ok(jwt.token && jwt.token !== owner.token);
  const transfer = await request<{ status: string }>('mutation', {
    path: 'auth:transferWorkspaceOwnership',
    args: [{ workspaceId, targetMemberId: accepted.member.id }],
    format: 'convex_encoded_json'
  }, jwt.token);
  assert.equal(transfer.status, 'success');
  assert.equal((await role(member.token)).role, 'owner');
  assert.equal((await role(owner.token)).role, 'admin');
}
