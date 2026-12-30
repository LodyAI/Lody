// Gate 7 of specs/local-workspaces.zh.md: data written by the Node daemon.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { type DaemonHandle, Flock, startDaemon, waitUntil } from './harness.mts';
import {
  type Backend,
  callMcp,
  chat,
  continueChat,
  createSchedule,
  document,
  history,
  openWorkspace,
  storeFiles,
} from './local-workspace-lib.mts';

const BACKENDS: Backend[] = ['loro', 'roost'];

const legacyNodeEntry = process.env.LODY_PARITY_LEGACY_NODE_ENTRY?.trim() || undefined;
const startSourceNode = () =>
  startDaemon({ target: 'node', platform: 'local', nodeEntry: legacyNodeEntry });

const startNode = ({ tmpRoot, homeDir, dataDir }: DaemonHandle, nodeEntry?: string) =>
  startDaemon({ target: 'node', platform: 'local', tmpRoot, homeDir, dataDir, nodeEntry });

const startRust = ({ tmpRoot, homeDir, dataDir }: DaemonHandle) =>
  startDaemon({ target: 'rust', platform: 'cloud', tmpRoot, homeDir, dataDir });

type MetaReader = { get(key: string[]): unknown };

async function readProject(daemon: DaemonHandle, workspaceId: string, projectId: string) {
  const res = await daemon.projectControl({
    type: 'local-project/list',
    machineId: daemon.machineId,
  });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json?.ok, true, JSON.stringify(res.json));
  const group = res.json.result.workspaces.find((w: any) => w.workspaceId === workspaceId);
  assert.ok(group, JSON.stringify(res.json));
  const project = group.projects.find((p: any) => p.localProjectId === projectId);
  assert.ok(project, JSON.stringify(group));
  return project as { localProjectId: string; name: string; rootPath: string };
}

async function readMeta(daemon: DaemonHandle): Promise<MetaReader> {
  const dp = await daemon.connectDataPlane();
  try {
    const peer = `meta-reader-${crypto.randomUUID().slice(0, 8)}`;
    const joined = await dp.join(daemon.workspaceId, peer, { scope: 'meta' });
    const meta = new Flock(peer);
    if (joined.payload?.bundle) meta.importJson(joined.payload.bundle);
    return meta;
  } finally {
    dp.close();
  }
}

const waitForIdleMeta = (daemon: DaemonHandle, sessions: string[]) =>
  waitUntil(async () => {
    const meta = await readMeta(daemon);
    const idle = sessions.every(
      (sid) =>
        (meta.get(['m', `session-${sid}`, 'status']) as { type?: string } | undefined)?.type ===
        'idle'
    );
    return idle ? meta : null;
  }, 'idle session metadata');

function assertSessionMeta(
  meta: MetaReader,
  sessionId: string,
  expected: {
    machineId: string;
    userId: string;
    backend: Backend;
    project: { type: 'local'; id: string; name: string; path: string };
    latestUserMsgId?: string;
    status?: unknown;
  }
) {
  const roomId = `session-${sessionId}`;
  assert.equal(meta.get(['e', roomId]), true, `${roomId} exists in meta`);
  assert.equal(meta.get(['m', roomId, 'id']), sessionId, `${roomId} id`);
  assert.equal(meta.get(['m', roomId, 'machineId']), expected.machineId, `${roomId} machineId`);
  assert.equal(meta.get(['m', roomId, 'userId']), expected.userId, `${roomId} userId`);
  assert.equal(
    meta.get(['m', roomId, 'historyBackend']),
    expected.backend,
    `${roomId} historyBackend`
  );
  assert.equal(meta.get(['m', roomId, 'isArchived']), false, `${roomId} isArchived`);
  assert.deepEqual(meta.get(['m', roomId, 'project']), expected.project, `${roomId} project`);
  if (expected.latestUserMsgId !== undefined) {
    assert.equal(
      meta.get(['m', roomId, 'latestUserMsgId']),
      expected.latestUserMsgId,
      `${roomId} latestUserMsgId`
    );
  }
  if (expected.status !== undefined) {
    assert.deepEqual(meta.get(['m', roomId, 'status']), expected.status, `${roomId} status`);
  }
}

function assertListed(listed: unknown, sessionIds: string[], stage: string) {
  const serialized = JSON.stringify(listed);
  for (const sid of sessionIds) {
    assert.ok(serialized.includes(sid), `${stage}: conversation ${sid} is listed`);
  }
}

/** Replaces the whole history, as importing a changed conversation of another tool does. */
async function rewrite(daemon: DaemonHandle, sessionId: string, turn: Record<string, unknown>) {
  const digest = crypto.randomUUID();
  const { final } = await daemon.sessionControl({
    type: 'session/history-write',
    machineId: daemon.machineId,
    workspaceId: daemon.workspaceId,
    sessionId,
    operation: 'apply_import',
    payload: {
      input: {
        mode: 'resolve-conflict',
        externalHistory: { status: 'sync_conflict', importedTurnCount: 1, hashVersion: 2 },
        replay: {
          hashVersion: 2,
          replayDigest: digest,
          turnHashes: [digest],
          history: [turn],
          droppedNotifications: 0,
        },
      },
    },
  });
  assert.equal(final?.success, true, JSON.stringify(final));
  assert.equal(final.result?.status, 'accepted', JSON.stringify(final));
}

/** The daemon marks a message as handled a moment after the reply is complete. */
const settled = (read: () => Promise<any[]>) =>
  waitUntil(async () => {
    const turns = await read();
    return turns.flat().some((turn) => turn.status === 'processing') ? null : turns;
  }, 'handled messages');

const stored = (daemon: DaemonHandle, sessions: string[]) =>
  Promise.all(
    sessions.map((sid, i) =>
      BACKENDS[i] === 'loro' ? document(daemon, sid) : history(daemon, sid)
    )
  );

/** Digests of the files the Node daemon keeps conversations in. */
function oldFiles(dataDir: string) {
  return fs
    .readdirSync(dataDir, { recursive: true, encoding: 'utf8' })
    .filter((file) => /^(loro-repo\/.*|roost-history)\.sqlite3(-wal)?$/.test(file))
    .filter((file) => fs.statSync(path.join(dataDir, file)).size > 0)
    .sort()
    .map((file) => {
      const bytes = fs.readFileSync(path.join(dataDir, file));
      return [file, crypto.createHash('sha256').update(bytes).digest('hex')];
    });
}

test('gate 7: conversations of the Node daemon are there after the switch', async () => {
  let daemon = await startSourceNode();
  try {
    const { dataDir, workspaceId, machineId, userId } = daemon;
    const before = await openWorkspace(daemon, workspaceId);
    const project = await readProject(daemon, workspaceId, before.projectId);
    const projectMeta = {
      type: 'local' as const,
      id: before.projectId,
      name: 'repo',
      path: before.repoDir,
    };
    const sessions: string[] = [];
    for (const backend of BACKENDS) {
      sessions.push(await chat(before, backend, `written by Node in ${backend}`));
    }
    const rewritten = await chat(before, 'roost', 'replaced by an import');
    await settled(async () => (await history(daemon, rewritten))!);
    await rewrite(daemon, rewritten, {
      id: crypto.randomUUID(),
      role: 'user',
      timestamp: new Date().toISOString(),
      status: 'handled',
      items: [{ type: 'text', text: 'imported in Node' }],
      fileDiff: [],
    });
    const { attachment } = await storeFiles(before, sessions[0]!, 'attached in Node');
    const { scheduleId } = await createSchedule(before, 'scheduled in Node');
    const histories: any[][] = await settled(() => stored(daemon, sessions));
    before.dp.close();
    await daemon.stop({ preserveTmp: true });
    const files = oldFiles(dataDir);
    assert.equal(files.length > 1, true, JSON.stringify(files));

    daemon = await startRust(daemon);
    assert.equal(daemon.workspaceId, workspaceId);
    assert.equal(daemon.machineId, machineId);
    assert.equal(daemon.userId, userId);
    assert.deepEqual(await readProject(daemon, workspaceId, before.projectId), project);
    const after = { ...before, daemon, dp: await daemon.connectDataPlane() };
    const imported = await history(daemon, rewritten);
    assert.deepEqual(
      imported!.map((turn) => turn.items[0].text),
      ['imported in Node']
    );
    const listed = await callMcp(after, sessions[0]!, 'lody_session_list', {});
    assert.deepEqual(await stored(daemon, sessions), histories);
    for (const [i, sid] of sessions.entries()) {
      assert.ok(JSON.stringify(listed).includes(sid), `${BACKENDS[i]} conversation is listed`);
      await continueChat(after, BACKENDS[i]!, sid, `continued in ${BACKENDS[i]}`);
    }
    const attachedSession = await chat(after, 'roost', 'uses an attachment added in Node', [
      attachment,
    ]);
    const { schedules } = await callMcp(after, sessions[0]!, 'lody_catalog', {
      action: 'schedules',
    });
    assert.ok(JSON.stringify(schedules).includes(scheduleId), JSON.stringify(schedules));
    await settled(() => stored(daemon, sessions));
    await waitForIdleMeta(daemon, sessions);
    after.dp.close();

    // The second start must not bring back anything that changed since the first one.
    await daemon.stop({ preserveTmp: true });
    daemon = await startRust(daemon);
    for (const [i, turns] of (await stored(daemon, sessions)).entries()) {
      assert.equal(turns!.length, histories[i]!.length + 2);
      assert.deepEqual(turns!.slice(0, -2), histories[i]);
    }
    const historiesAB: any[][] = await settled(() => stored(daemon, sessions));
    const metaAB = await waitForIdleMeta(daemon, sessions);
    const turnIdsB = historiesAB.map((turns) => turns.at(-2).id as string);
    const statusAB = sessions.map((sid) => metaAB.get(['m', `session-${sid}`, 'status']));
    await daemon.stop({ preserveTmp: true });
    assert.deepEqual(oldFiles(dataDir), files);

    // The current Node daemon must perform the handoff. An older binary can then
    // reopen the same stores, verify the complete result and write the next turn.
    const readers = legacyNodeEntry ? [undefined, legacyNodeEntry] : [undefined];
    for (const entry of readers) {
      if (entry) await daemon.stop({ preserveTmp: true });
      daemon = await startNode(daemon, entry);
      assert.equal(daemon.workspaceId, workspaceId);
      assert.equal(daemon.machineId, machineId);
      assert.equal(daemon.userId, userId);
      assert.deepEqual(await readProject(daemon, workspaceId, before.projectId), project);
      // The Node daemon exposes its catalogue over the data plane, not Rust's MCP control route.
      const metaNode = await readMeta(daemon);
      for (const [i, sid] of sessions.entries()) {
        assertSessionMeta(metaNode, sid, {
          machineId,
          userId,
          backend: BACKENDS[i]!,
          project: projectMeta,
          latestUserMsgId: turnIdsB[i]!,
          status: statusAB[i],
        });
      }
      assertSessionMeta(metaNode, rewritten, {
        machineId,
        userId,
        backend: 'roost',
        project: projectMeta,
      });
      assertSessionMeta(metaNode, attachedSession, {
        machineId,
        userId,
        backend: 'roost',
        project: projectMeta,
      });
      assert.deepEqual(
        (await history(daemon, rewritten))!.map((turn) => turn.items[0].text),
        ['imported in Node']
      );
      assert.match(
        JSON.stringify(await history(daemon, attachedSession)),
        /uses an attachment added in Node/
      );
      assert.deepEqual(await stored(daemon, sessions), historiesAB);
    }
    const nodeAfter = { ...before, daemon };

    for (const [i, sid] of sessions.entries()) {
      await continueChat(nodeAfter, BACKENDS[i]!, sid, `continued by Node in ${BACKENDS[i]}`);
    }
    const historiesABC: any[][] = await settled(() => stored(daemon, sessions));
    for (const [i, turns] of historiesABC.entries()) {
      assert.equal(turns!.length, historiesAB[i]!.length + 2);
      assert.deepEqual(turns!.slice(0, -2), historiesAB[i]);
      assert.match(
        JSON.stringify(turns!.slice(-2)),
        new RegExp(`continued by Node in ${BACKENDS[i]}`)
      );
    }
    const metaNodeAfterC = await waitForIdleMeta(daemon, sessions);
    const turnIdsC = historiesABC.map((turns) => turns.at(-2).id as string);
    const statusC = sessions.map((sid) => metaNodeAfterC.get(['m', `session-${sid}`, 'status']));
    for (const [i, sid] of sessions.entries()) {
      assertSessionMeta(metaNodeAfterC, sid, {
        machineId,
        userId,
        backend: BACKENDS[i]!,
        project: projectMeta,
        latestUserMsgId: turnIdsC[i]!,
        status: statusC[i],
      });
    }
    await daemon.stop({ preserveTmp: true });
    const filesAfterNode = oldFiles(dataDir);
    assert.notDeepEqual(filesAfterNode, files);

    // Cold-start Rust again and verify A/B/C across both backends without mutating Node's DBs.
    daemon = await startRust(daemon);
    assert.equal(daemon.workspaceId, workspaceId);
    assert.equal(daemon.machineId, machineId);
    assert.equal(daemon.userId, userId);
    assert.deepEqual(await readProject(daemon, workspaceId, before.projectId), project);
    const rustFinal = { ...before, daemon };
    const rustListed = await callMcp(rustFinal, sessions[0]!, 'lody_session_list', {});
    assertListed(rustListed, [...sessions, rewritten, attachedSession], 'rust after node');
    const { schedules: rustSchedules } = await callMcp(rustFinal, sessions[0]!, 'lody_catalog', {
      action: 'schedules',
    });
    assert.ok(JSON.stringify(rustSchedules).includes(scheduleId), JSON.stringify(rustSchedules));
    const metaRustFinal = await readMeta(daemon);
    for (const [i, sid] of sessions.entries()) {
      assertSessionMeta(metaRustFinal, sid, {
        machineId,
        userId,
        backend: BACKENDS[i]!,
        project: projectMeta,
        latestUserMsgId: turnIdsC[i]!,
        status: statusC[i],
      });
    }
    assertSessionMeta(metaRustFinal, rewritten, {
      machineId,
      userId,
      backend: 'roost',
      project: projectMeta,
    });
    assertSessionMeta(metaRustFinal, attachedSession, {
      machineId,
      userId,
      backend: 'roost',
      project: projectMeta,
    });
    assert.deepEqual(
      (await history(daemon, rewritten))!.map((turn) => turn.items[0].text),
      ['imported in Node']
    );
    assert.match(
      JSON.stringify(await history(daemon, attachedSession)),
      /uses an attachment added in Node/
    );
    const finalStored = await stored(daemon, sessions);
    assert.deepEqual(finalStored, historiesABC);
    for (const [i, turns] of finalStored.entries()) {
      assert.equal(turns!.length, histories[i]!.length + 4);
      assert.deepEqual(turns!.slice(0, histories[i]!.length), histories[i]);
      assert.deepEqual(turns!.slice(0, -2), historiesAB[i]);
    }
    assert.deepEqual(
      (await history(daemon, sessions[0]!))!.map((turn) => turn.id),
      finalStored[0]!.map((turn) => turn.id)
    );
    await daemon.stop({ preserveTmp: true });
    assert.deepEqual(oldFiles(dataDir), filesAfterNode);
  } finally {
    await daemon.stop();
  }
});

test('gate 7: a reply that Node was writing does not block the conversation', async () => {
  let daemon = await startSourceNode();
  try {
    const before = await openWorkspace(daemon, daemon.workspaceId);
    const sessions: string[] = [];
    for (const backend of BACKENDS) {
      const sid = crypto.randomUUID();
      sessions.push(await chat(before, backend, 'HOLD_FOR_CANCEL', [], sid, false));
    }
    before.dp.close();
    daemon.child.kill('SIGKILL');
    await daemon.stop({ preserveTmp: true });
    daemon = await startRust(daemon);
    const after = { ...before, daemon, dp: await daemon.connectDataPlane() };
    for (const [i, sid] of sessions.entries()) {
      await continueChat(after, BACKENDS[i]!, sid, `after the crash in ${BACKENDS[i]}`);
      const turns = (await history(daemon, sid))!;
      assert.ok(
        turns.every((turn) => turn.finished),
        JSON.stringify(turns)
      );
    }
    after.dp.close();
  } finally {
    await daemon.stop();
  }
});
