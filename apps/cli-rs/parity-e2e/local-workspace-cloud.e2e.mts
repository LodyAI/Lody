// Gates 4-6 of specs/local-workspaces.zh.md, against a self-hosted server on this machine.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { type DaemonHandle, resolveRustBinary, startDaemon, waitUntil } from './harness.mts';
import { seedCliAccount } from './e2ee-e2e-lib.mts';
import {
  type Backend,
  chat,
  control,
  filesContaining,
  history,
  openWorkspace,
  runSchedule,
  storeFiles,
} from './local-workspace-lib.mts';
import { startMobileSelfhostServer } from './mobile-selfhost-server.mts';

const BACKENDS: Backend[] = ['loro', 'roost'];

const startServer = () =>
  startMobileSelfhostServer({
    splitOrigins: true,
    port: 0,
    startDaemon: false,
    seedE2ee: false,
    certDir: path.join(import.meta.dirname, '../target/selfhost-e2e-certs'),
  });
type Server = Awaited<ReturnType<typeof startServer>>;

const promptLog = path.join(os.tmpdir(), `local-workspace-prompts-${process.pid}.jsonl`);
const daemonOptions = (server: Server) => ({
  platform: 'cloud' as const,
  extraEnv: {
    PARITY_ACP_PROMPT_LOG_PATH: promptLog,
    LODY_AUTH_URL: server.internalHttpOrigin,
    LODY_AUTH_SITE_URL: server.internalHttpOrigin,
    LODY_SERVER_URL: server.internalHttpOrigin,
    LODY_LORO_STREAMS_BASE_URL: server.internalHttpOrigin,
    LODY_LORO_STREAMS_WS_ENABLED: 'false',
    LODY_E2EE_DEV_CUSTODY: '1',
    LODY_CA_BUNDLE: server.caCertPath!,
  },
});

/** Stops the daemon, changes its data directory and starts it again. */
async function restart(server: Server, daemon: DaemonHandle, change: () => void) {
  await daemon.stop({ preserveTmp: true });
  change();
  const { tmpRoot, homeDir, dataDir } = daemon;
  return startDaemon({ ...daemonOptions(server), tmpRoot, homeDir, dataDir });
}

function logIn(server: Server, daemon: DaemonHandle) {
  fs.rmSync(path.join(daemon.dataDir, 'machine-id'));
  const { userId, email } = server.readyInfo.testAccount;
  const { machineId } = daemon;
  seedCliAccount(daemon.dataDir, { userId, email, machineId, cliToken: server.cliToken });
}

function logOut(server: Server, daemon: DaemonHandle) {
  const { extraEnv } = daemonOptions(server);
  const env = { ...process.env, ...extraEnv, HOME: daemon.homeDir, LODY_PLATFORM: 'cloud' };
  execFileSync(resolveRustBinary('lody'), ['logout'], {
    env: { ...env, LODY_DATA_DIR: daemon.dataDir },
  });
  assert.equal(fs.existsSync(path.join(daemon.dataDir, 'credentials.json')), false);
}

test('gate 4: local and cloud workspaces work side by side through login and logout', async () => {
  const server = await startServer();
  let daemon = await startDaemon(daemonOptions(server));
  try {
    const folder = path.join(daemon.tmpRoot, 'folder');
    const created = await control(daemon, { type: 'create', directory: folder, name: 'Folder' });
    const cloud = server.readyInfo.workspaceId;
    const locals = [daemon.workspaceId, created.workspaceId as string];
    const conversations: { workspaceId: string; sessionId: string; prompt: string }[] = [];
    const converse = async (workspaceId: string, prompt: string) => {
      const ws = await openWorkspace(daemon, workspaceId);
      for (const backend of BACKENDS) {
        const sessionId = randomUUID();
        const { sentFile } = await storeFiles(ws, sessionId, `${prompt} file`);
        await chat(ws, backend, `${prompt} ${backend}`, [sentFile], sessionId);
        conversations.push({ workspaceId, sessionId, prompt: `${prompt} ${backend}` });
      }
      if (workspaceId !== cloud) {
        await runSchedule(ws, promptLog, `${prompt} schedule in ${workspaceId}`);
      }
      ws.dp.close();
    };
    const checkAll = async (workspaceIds: string[]) => {
      for (const { workspaceId, sessionId, prompt } of conversations) {
        if (!workspaceIds.includes(workspaceId)) continue;
        const turns = await history({ ...daemon, workspaceId } as DaemonHandle, sessionId);
        assert.match(JSON.stringify(turns), new RegExp(prompt));
      }
    };
    for (const id of locals) await converse(id, 'local-canary before login');

    daemon = await restart(server, daemon, () => logIn(server, daemon));
    await checkAll(locals);
    for (const id of locals) await converse(id, 'local-canary while logged in');
    await converse(cloud, 'cloud-canary');
    const serverData = path.dirname(server.dataDir);
    await waitUntil(
      () => filesContaining(serverData, 'cloud-canary').length > 0,
      'the cloud conversation to be uploaded'
    );
    await waitUntil(() => server.uploadedFiles().length > 0, 'the cloud file to be uploaded');
    const noLocalContent = () => {
      assert.deepEqual(filesContaining(serverData, 'local-canary'), []);
      for (const { bytes } of server.uploadedFiles()) assert.match(`${bytes}`, /^cloud-canary/);
    };
    noLocalContent();

    daemon = await restart(server, daemon, () => logOut(server, daemon));
    await checkAll(locals);
    for (const id of locals) await converse(id, 'local-canary after logout');
    await checkAll(locals);
    noLocalContent();
  } finally {
    await daemon.stop();
    await server.close();
    fs.rmSync(promptLog, { force: true });
  }
});
