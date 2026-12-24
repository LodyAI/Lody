// Gates 1-3 of specs/local-workspaces.zh.md, without a network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { type DaemonHandle, startDaemon } from './harness.mts';
import {
  type Backend,
  assertEgressTrapWorks,
  chat,
  control,
  filesContaining,
  history,
  openWorkspace,
  storeFiles,
  watchEgress,
} from './local-workspace-lib.mts';

// The app people install, before they log in.
const startFresh = () => startDaemon({ platform: 'cloud' });
const BACKENDS: Backend[] = ['loro', 'roost'];
const list = async (daemon: DaemonHandle) =>
  (await control(daemon, { type: 'list' })).workspaces as {
    workspaceId: string;
    name: string;
    directory: string | null;
    state: string;
  }[];
const create = (daemon: DaemonHandle, directory: string, name = path.basename(directory)) =>
  control(daemon, { type: 'create', directory, name });
const restart = async (daemon: DaemonHandle) => {
  await daemon.stop({ preserveTmp: true });
  const { tmpRoot, homeDir, dataDir } = daemon;
  return startDaemon({ platform: 'cloud', tmpRoot, homeDir, dataDir });
};
const text = (turns: any[] | null) => JSON.stringify(turns);

test('gate 1: a fresh install works offline and never tries to reach the network', async () => {
  await assertEgressTrapWorks();
  const trap = await watchEgress();
  const daemon = await startFresh();
  try {
    const ws = await openWorkspace(daemon, daemon.workspaceId);
    for (const backend of BACKENDS) {
      const prompt = `offline-${backend}`;
      const sid = await chat(ws, backend, prompt);
      assert.match(text(await history(ws.daemon, sid)), new RegExp(`reply\\(.*${prompt}`));
    }
    ws.dp.close();
    assert.deepEqual(trap.report(), { packets: 0, names: [] });
  } finally {
    await daemon.stop();
    trap.close();
  }
});

test('gate 2: a workspace keeps its conversations in the folder the user chose', async () => {
  let daemon = await startFresh();
  try {
    const folder = path.join(daemon.tmpRoot, 'My Workspace');
    const { workspaceId } = await create(daemon, folder);
    assert.deepEqual(
      (await list(daemon)).map(({ name, directory, state }) => ({ name, directory, state })),
      [
        { name: 'Lody', directory: null, state: 'open' },
        { name: 'My Workspace', directory: folder, state: 'open' },
      ]
    );
    assert.ok(fs.existsSync(path.join(folder, 'lody-workspace.json')));
    const ws = await openWorkspace(daemon, workspaceId);
    const sessions = [];
    for (const backend of BACKENDS) {
      sessions.push(await chat(ws, backend, `canary-in-folder-${backend}`));
    }
    await storeFiles(ws, sessions[0]!, 'canary-in-folder-file');
    ws.dp.close();
    daemon = await restart(daemon);
    const scoped = { ...daemon, workspaceId } as DaemonHandle;
    for (const [i, backend] of BACKENDS.entries()) {
      const turns = await history(scoped, sessions[i]!);
      assert.match(text(turns), new RegExp(`canary-in-folder-${backend}`));
    }
    await daemon.stop({ preserveTmp: true });
    assert.equal(filesContaining(folder, 'canary-in-folder-file').length, 3);
    assert.notDeepEqual(filesContaining(folder, 'canary-in-folder-roost'), []);
    assert.deepEqual(filesContaining(daemon.dataDir, 'canary-in-folder'), []);
  } finally {
    await daemon.stop();
  }
});

test('gate 3: a folder can be closed, moved and reopened, and is never replaced', async () => {
  let daemon = await startFresh();
  const second = await startFresh();
  try {
    const folder = path.join(daemon.tmpRoot, 'first');
    const moved = path.join(daemon.tmpRoot, 'moved');
    const { workspaceId } = await create(daemon, folder);
    const state = async () =>
      (await list(daemon)).find((entry) => entry.workspaceId === workspaceId)?.state;
    const ws = await openWorkspace(daemon, workspaceId);
    const sid = await chat(ws, 'roost', 'survives a move');
    const { attachment } = await storeFiles(ws, sid, 'attached before the move');
    const scoped = () => ({ ...daemon, workspaceId }) as DaemonHandle;

    await assert.rejects(control(second, { type: 'open', directory: folder }), {
      code: 'LOCAL_WORKSPACE_IN_USE',
    });
    await assert.rejects(create(daemon, folder), { code: 'LOCAL_WORKSPACE_EXISTS' });

    await control(daemon, { type: 'close', workspaceId });
    assert.equal(await state(), undefined);
    fs.renameSync(folder, moved);
    await control(daemon, { type: 'open', directory: moved });
    assert.match(text(await history(scoped(), sid)), /survives a move/);
    assert.equal(fs.existsSync(attachment.path), false);
    await chat(ws, 'loro', 'uses an attachment added before the move', [attachment]);
    ws.dp.close();

    await daemon.stop({ preserveTmp: true });
    fs.renameSync(moved, folder);
    daemon = await restart(daemon);
    assert.equal(await state(), 'missing');
    assert.equal(fs.existsSync(moved), false, 'an empty workspace replaced the missing one');
    assert.equal(await history(scoped(), sid, true), null);

    await control(daemon, { type: 'open', directory: folder });
    assert.equal(await state(), 'open');
    assert.match(text(await history(scoped(), sid)), /survives a move/);
  } finally {
    await daemon.stop();
    await second.stop();
  }
});
