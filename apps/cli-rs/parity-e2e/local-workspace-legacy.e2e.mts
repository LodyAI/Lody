// Gate 7 of specs/local-workspaces.zh.md: data written by the Node daemon.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { type DaemonHandle, startDaemon, waitUntil } from './harness.mts';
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

const startRust = ({ tmpRoot, homeDir, dataDir }: DaemonHandle) =>
  startDaemon({ target: 'rust', platform: 'cloud', tmpRoot, homeDir, dataDir });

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
  let daemon = await startDaemon({ target: 'node', platform: 'local' });
  try {
    const { dataDir, workspaceId, machineId } = daemon;
    const before = await openWorkspace(daemon, workspaceId);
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
    await chat(after, 'roost', 'uses an attachment added in Node', [attachment]);
    const { schedules } = await callMcp(after, sessions[0]!, 'lody_catalog', {
      action: 'schedules',
    });
    assert.ok(JSON.stringify(schedules).includes(scheduleId), JSON.stringify(schedules));
    after.dp.close();

    // The second start must not bring back anything that changed since the first one.
    await daemon.stop({ preserveTmp: true });
    daemon = await startRust(daemon);
    for (const [i, turns] of (await stored(daemon, sessions)).entries()) {
      assert.equal(turns!.length, histories[i]!.length + 2);
      assert.deepEqual(turns!.slice(0, -2), histories[i]);
    }
    await daemon.stop({ preserveTmp: true });
    assert.deepEqual(oldFiles(dataDir), files);
  } finally {
    await daemon.stop();
  }
});

test('gate 7: a reply that Node was writing does not block the conversation', async () => {
  let daemon = await startDaemon({ target: 'node', platform: 'local' });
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
