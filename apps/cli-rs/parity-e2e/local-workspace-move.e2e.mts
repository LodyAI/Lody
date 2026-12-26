// Gate 5 of specs/local-workspaces.zh.md: a local workspace moves to an encrypted cloud workspace.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { register } from '../../cli/node_modules/tsx/dist/esm/api/index.mjs';
register({ tsconfig: fileURLToPath(new URL('../../cli/tsconfig.json', import.meta.url)) });

import { type DaemonHandle, startDaemon, waitUntil } from './harness.mts';
import { seedCliAccount } from './e2ee-e2e-lib.mts';
import { journeyDeps, signUserTurn, waitForDaemonUnlocked } from './e2ee-rig.mts';
import {
  type Backend,
  type OpenWorkspace,
  callMcp,
  chat,
  continueChat,
  control,
  createSchedule,
  history,
  openWorkspace,
  storeFiles,
} from './local-workspace-lib.mts';

const BACKENDS: Backend[] = ['loro', 'roost'];

/** Uploading an attachment replaces where it is stored, not what it is. */
const withoutUploads = (turns: any[]) =>
  turns.map((turn) => ({
    ...turn,
    items: turn.items.map((item: any) =>
      item.type === 'file' ? { fileName: item.fileName, sha256: item.sha256 } : item
    ),
  }));

test('gate 5: a local workspace stays in use until its cloud workspace is paid', async () => {
  const rig = await journeyDeps.createRig('local-unpaid', 'local-unpaid-v1');
  const daemon = await startDaemon({
    platform: 'cloud',
    extraEnv: {
      LODY_AUTH_URL: rig.cloud.baseUrl,
      LODY_AUTH_SITE_URL: rig.cloud.baseUrl,
      LODY_SERVER_URL: rig.cloud.baseUrl,
      LODY_LORO_STREAMS_BASE_URL: rig.cloud.baseUrl,
      LODY_LORO_STREAMS_WS_ENABLED: 'true',
      LODY_E2EE_DEV_CUSTODY: '1',
    },
    beforeStart: ({ dataDir }) => {
      const { accountId: userId, cliToken, ownerMachineId: machineId } = rig;
      seedCliAccount(dataDir, { userId, cliToken, email: 'owner@lody.local', machineId });
    },
  });
  const row = async (workspaceId: string) =>
    (await control(daemon, { type: 'list' })).workspaces.find(
      (ws: any) => ws.workspaceId === workspaceId
    );
  try {
    const { runInfo: run, machineId } = daemon;
    await journeyDeps.pairDaemonWithElectronMain({ rig, run, machineId });
    const doctorSnapshot = () =>
      journeyDeps.runDoctorJson(rig.rustBin, {
        HOME: daemon.homeDir,
        LODY_DATA_DIR: daemon.dataDir,
        LODY_PLATFORM: 'cloud',
      });
    await waitForDaemonUnlocked(rig, journeyDeps, { doctorSnapshot }, run);
    rig.cloud.setCheckoutPending(rig.workspaceId, true);

    const directory = path.join(daemon.tmpRoot, 'Empty');
    const { workspaceId } = await control(daemon, { type: 'create', directory, name: 'Empty' });
    const move = (targetWorkspaceId: string) =>
      control(daemon, { type: 'move', workspaceId, targetWorkspaceId });
    // The user gave up the first cloud workspace and deleted it.
    await move('ws-deleted-before-payment');
    await waitUntil(async () => (await row(workspaceId))?.move?.error, 'the first refusal');
    await move(rig.workspaceId);
    await waitUntil(async () => {
      const { move: state } = await row(workspaceId);
      return state.targetWorkspaceId === rig.workspaceId && state.error;
    }, 'the refusal before payment');
    const local = await openWorkspace(daemon, workspaceId);
    const prompt = 'still working here';
    const sessionId = await chat(local, 'loro', prompt);
    assert.equal((await row(workspaceId)).move.uploaded, 0);

    rig.cloud.setCheckoutPending(rig.workspaceId, false);
    await waitUntil(async () => (await row(workspaceId)) === undefined, 'the move', 60_000);
    const target = { ...daemon, workspaceId: rig.workspaceId, userId: rig.accountId };
    const [turn] = await history(target, sessionId);
    assert.equal(turn.items[0].text, prompt);
    await assert.rejects(move('ws-another'), { code: 'LOCAL_WORKSPACE_MOVED' });
  } finally {
    await daemon.stop().catch(() => {});
    await rig.sandbox.close();
  }
});

test('gate 5: a local workspace moves to the encrypted cloud and goes on there', async (t) => {
  const rig = await journeyDeps.createRig('local-move', 'local-move-v1');
  const canary = `CANARY_LOCAL_${rig.rng.hex(8)}`;
  rig.cloud.registerCanary('CANARY_LOCAL', canary);
  const promptLog = path.join(rig.sandbox.root, 'prompts.jsonl');
  const daemons: DaemonHandle[] = [];
  const logIn = (dataDir: string, machineId: string) => {
    fs.rmSync(path.join(dataDir, 'machine-id'), { force: true });
    const { accountId: userId, cliToken } = rig;
    seedCliAccount(dataDir, { userId, cliToken, email: 'owner@lody.local', machineId });
  };
  /** Without a machine id, nobody logs in. */
  const start = async (machineId?: string, at?: DaemonHandle) => {
    const daemon = await startDaemon({
      platform: 'cloud',
      ...(at && { tmpRoot: at.tmpRoot, homeDir: at.homeDir, dataDir: at.dataDir }),
      extraEnv: {
        PARITY_ACP_PROMPT_LOG_PATH: promptLog,
        LODY_AUTH_URL: rig.cloud.baseUrl,
        LODY_AUTH_SITE_URL: rig.cloud.baseUrl,
        LODY_SERVER_URL: rig.cloud.baseUrl,
        LODY_LORO_STREAMS_BASE_URL: rig.cloud.baseUrl,
        LODY_LORO_STREAMS_WS_ENABLED: 'true',
        LODY_E2EE_DEV_CUSTODY: '1',
      },
      beforeStart: ({ dataDir }) => {
        if (machineId) logIn(dataDir, machineId);
        else if (!at) fs.writeFileSync(path.join(dataDir, 'machine-id'), rig.ownerMachineId);
      },
    });
    daemons.push(daemon);
    return daemon;
  };
  const pair = async (daemon: DaemonHandle) => {
    const { runInfo: run, machineId } = daemon;
    await journeyDeps.pairDaemonWithElectronMain({ rig, run, machineId });
    await waitForDaemonUnlocked(
      rig,
      journeyDeps,
      {
        doctorSnapshot: () =>
          journeyDeps.runDoctorJson(rig.rustBin, {
            HOME: daemon.homeDir,
            LODY_DATA_DIR: daemon.dataDir,
            LODY_PLATFORM: 'cloud',
          }),
      },
      run
    );
  };
  const inCloud = (daemon: DaemonHandle): DaemonHandle => ({
    ...daemon,
    workspaceId: rig.workspaceId,
    userId: rig.accountId,
  });
  try {
    let daemon = await start();
    const defaultId = daemon.workspaceId;
    await daemon.stop({ preserveTmp: true });
    daemon = await start(rig.ownerMachineId, daemon);
    const directory = path.join(daemon.tmpRoot, 'My notes');
    const { workspaceId } = await control(daemon, { type: 'create', directory, name: 'My notes' });
    const local = await openWorkspace(daemon, workspaceId);
    const before = new Map<string, any[]>();
    const backendOf = new Map<string, Backend>();
    const prompts: string[] = [];
    for (const backend of BACKENDS) {
      for (const n of [1, 2]) {
        const sessionId = randomUUID();
        const prompt = `${canary} ${backend} ${n}`;
        const { attachment, sentFile } = await storeFiles(local, sessionId, `${canary} file ${n}`);
        await chat(local, backend, prompt, [attachment, sentFile], sessionId);
        before.set(sessionId, await history(local.daemon, sessionId));
        backendOf.set(sessionId, backend);
        prompts.push(prompt);
      }
    }
    await createSchedule(local, `${canary} scheduled`);
    await pair(daemon);
    assert.deepEqual(rig.cloud.listAttachments(), []);

    // Kill the daemon as soon as part of the workspace is in the cloud.
    const row = async (at: DaemonHandle) =>
      (await control(at, { type: 'list' })).workspaces.find(
        (ws: any) => ws.workspaceId === workspaceId
      );
    await control(daemon, { type: 'move', workspaceId, targetWorkspaceId: rig.workspaceId });
    await waitUntil(async () => (await row(daemon))?.move?.uploaded > 0, 'part of the move');
    assert.equal((await row(daemon)).move.state, 'copying');
    daemon.child.kill('SIGKILL');
    await once(daemon.child, 'exit');

    daemon = await start(undefined, daemon);
    // The workspace stays in use until everything is there.
    const late = `${canary} written during the move`;
    const source = { ...local, daemon: { ...daemon, workspaceId, userId: local.daemon.userId } };
    for (const [sessionId, backend] of backendOf) {
      const prompt = `${late} ${sessionId}`;
      await continueChat(source, backend, sessionId, prompt);
      before.set(sessionId, await history(source.daemon, sessionId));
      prompts.push(prompt);
    }
    await waitUntil(async () => (await row(daemon)) === undefined, 'the move to finish', 60_000);

    const target = inCloud(daemon);
    for (const [sessionId, turns] of before) {
      assert.deepEqual(withoutUploads(await history(target, sessionId)), withoutUploads(turns));
    }
    await assert.rejects(control(daemon, { type: 'open', directory }), {
      code: 'LOCAL_WORKSPACE_MOVED',
    });
    assert.ok(fs.readdirSync(path.join(directory, 'loro', 'namespaces')).length > 0);

    // A second computer has nothing but the cloud.
    const other = await start(`m-other-${rig.rng.hex(4)}`);
    await pair(other);
    const sign: OpenWorkspace['sign'] = (turn) => signUserTurn(rig, turn);
    const elsewhere = { ...(await openWorkspace(inCloud(other), rig.workspaceId)), sign };
    const caller = randomUUID();
    prompts.push(`${canary} on the second computer`);
    await chat(elsewhere, 'loro', prompts.at(-1)!, [], caller);
    for (const [sessionId, turns] of before) {
      const read = await callMcp(elsewhere, caller, 'lody_session_history', { sessionId });
      assert.deepEqual(
        read.items.map((item: any) => item.id),
        turns.map((turn) => turn.id)
      );
      const sent = turns.filter((turn) => turn.role === 'user').map((turn) => turn.items[0].text);
      assert.deepEqual(
        read.items.filter((item: any) => item.role === 'user').map((item: any) => item.text),
        sent
      );
    }
    const catalog = await callMcp(elsewhere, caller, 'lody_catalog', { action: 'schedules' });
    const [schedule] = catalog.schedules;
    assert.deepEqual([schedule.enabled, schedule.ownerId], [false, rig.accountId]);
    await waitUntil(() => rig.cloud.listAttachments().length >= before.size, 'attachments', 30_000);

    // Conversations go on in the cloud workspace, and nothing old runs again.
    const moved = { ...local, daemon: target, sign };
    for (const [sessionId, backend] of backendOf) {
      const prompt = `${canary} after ${sessionId}`;
      await continueChat(moved, backend, sessionId, prompt);
      prompts.push(prompt);
    }
    // The workspace of a new install has no folder of its own. It moves the same way.
    const byDefault = await openWorkspace(daemon, defaultId);
    prompts.push(`${canary} in the default workspace`);
    const defaultSession = await chat(byDefault, 'roost', prompts.at(-1)!);
    const defaultTurns = await history(byDefault.daemon, defaultSession);
    const to = { targetWorkspaceId: rig.workspaceId };
    await control(daemon, { type: 'move', workspaceId: defaultId, ...to });
    await waitUntil(
      async () => (await control(daemon, { type: 'list' })).workspaces.length === 0,
      'the default workspace to move'
    );
    assert.deepEqual(await history(target, defaultSession), defaultTurns);

    const asked = fs
      .readFileSync(promptLog, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter((entry) => !entry.isTitleAgent)
      .map((entry) => entry.text);
    // The schedule is paused, so it is not among them.
    assert.deepEqual(asked.sort(), prompts.sort());
    await journeyDeps.assertZeroLeaks(rig, [path.dirname(rig.sandbox.riverrunSqlitePath)], t.name);
  } finally {
    for (const daemon of daemons) await daemon.stop().catch(() => {});
    await rig.sandbox.close();
  }
});
