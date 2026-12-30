/**
 * Synthetic existing local user-directory upgrade & downgrade check:
 *   legacy `lody` daemon -> Next `lody-app-server` -> legacy `lody` daemon
 *
 * Verifies lock exclusivity (no double-write), `machine-id` anchor preservation,
 * first-screen Next visibility of legacy history, a real scripted-acp turn and
 * confirmed receipt through Next, and lossless readback + follow-up write after
 * downgrading back to the legacy CLI. Never relaxes `isolated_local_dir` or any
 * runtime gate.
 *
 * Run:
 *   LODY_PARITY_RUST_BIN=/abs/lody \
 *   LODY_APP_SERVER_BIN=/abs/lody-app-server \
 *   LODY_SCRIPTED_ACP_BIN=/abs/lody-scripted-acp \
 *   node --import ./apps/electron/scripts/node-test-ts-resolve.mjs apps/cli-rs/parity-e2e/next-legacy-downgrade.mts
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  AppServerPipeConnection,
  AppServerRpcError,
} from '../../../packages/shared/src/node/app-server-pipe.ts';
import { assertProcessGone, isolatedEnvironment, spawnOwned, waitFor } from './e2ee-e2e-lib.mts';
import {
  type DaemonHandle,
  Flock,
  createGitFixtureRepo,
  startDaemon,
} from './harness.mts';
import {
  type HistoryEntry,
  buildTextEntry,
  copyHistoryBatch,
  requireExecutableEnv,
  resolveOwnerUserId,
  saveScriptedAgentConfig,
  writeSessionMeta,
} from './next-seed-helpers.mts';

const CAP = 'desktop-next-host-v1';
const METHOD_CLIENT_EXECUTE = 'client/execute';
const SESSION_ID = 'legacy-upgrade-session';
const AGENT_CONFIG_ID = 'cfg-legacy-downgrade-acp';
const BASE_TIME_MS = Date.UTC(2026, 0, 2, 0, 0, 0);

type Json = Record<string, unknown>;

let currentStage = 'init';

function setStage(stage: string): void {
  currentStage = stage;
}

function plainText(entry: HistoryEntry): string {
  return (entry.items ?? [])
    .filter((item) => item.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text!)
    .join('');
}

function checkUnlocked(lock: string): void {
  if (process.platform === 'darwin') {
    execFileSync('perl', [
      '-MFcntl=:flock',
      '-e',
      'open(my $f, "+<", $ARGV[0]) or die $!; flock($f, LOCK_EX | LOCK_NB) or die $!',
      lock,
    ]);
  } else {
    execFileSync('flock', ['-n', lock, 'true']);
  }
}

async function assertLocksReleased(dataDir: string): Promise<void> {
  assert.ok(!existsSync(join(dataDir, 'run', 'daemon.json')), 'daemon.json must be removed');
  assert.ok(!existsSync(join(dataDir, 'run', 'app-server.json')), 'app-server.json must be removed');
  const entries = await readdir(dataDir, { recursive: true, withFileTypes: true });
  const locks = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.lock'))
    .map((entry) => join(entry.parentPath, entry.name));
  for (const expected of ['app-server.lock', 'storage.lock', join('loro', 'files.lock')]) {
    assert.ok(
      locks.some((file) => file.endsWith(expected)),
      `missing expected lock file: ${expected}`
    );
  }
  for (const lock of locks) checkUnlocked(lock);
}

async function assertProjectListed(
  daemon: DaemonHandle,
  workspaceId: string,
  projectId: string,
  expectedName: string,
  expectedRoot: string,
  label: string
): Promise<void> {
  const listed = await daemon.projectControl({
    type: 'local-project/list',
    machineId: daemon.machineId,
  });
  assert.equal(listed.status, 200, `${label}: local-project/list HTTP ${listed.status}`);
  assert.equal(listed.json?.ok, true, `${label}: local-project/list non-ok`);
  const workspaces = listed.json?.result?.workspaces;
  assert.ok(Array.isArray(workspaces), `${label}: missing result.workspaces array`);
  const ws = workspaces.find((entry: Json) => (entry.workspaceId ?? entry.id) === workspaceId);
  assert.ok(ws, `${label}: workspace ${workspaceId} missing from local-project/list`);
  assert.ok(Array.isArray(ws.projects), `${label}: workspace missing projects array`);
  const project = ws.projects.find((entry: Json) => (entry.localProjectId ?? entry.id) === projectId);
  assert.ok(project, `${label}: local project missing`);
  assert.equal(project.name, expectedName, `${label}: project name mismatch`);
  assert.equal(typeof project.rootPath, 'string', `${label}: project rootPath missing`);
  assert.equal(
    realpathSync(project.rootPath),
    realpathSync(expectedRoot),
    `${label}: project rootPath mismatch`
  );
}

async function readAllHistory(daemon: DaemonHandle, sessionId: string): Promise<HistoryEntry[]> {
  const { status, final } = await daemon.sessionControl({
    type: 'session/history-read',
    machineId: daemon.machineId,
    workspaceId: daemon.workspaceId,
    sessionId,
    query: { kind: 'readAll' },
  });
  assert.equal(status, 200, JSON.stringify(final));
  assert.ok(final?.type === 'session/history-read_response' && Array.isArray(final.result));
  return final.result as HistoryEntry[];
}

async function seedLegacySession(
  daemon: DaemonHandle,
  repoDir: string,
  projectId: string,
  userId: string
): Promise<{ entries: Array<Record<string, unknown>>; expected: Array<{ role: string; text: string }> }> {
  const entries = [
    buildTextEntry('legacy-u1', 'user', 'Legacy question one', new Date(BASE_TIME_MS).toISOString(), userId),
    buildTextEntry('legacy-a1', 'assistant', 'Legacy answer one', new Date(BASE_TIME_MS + 1_000).toISOString(), userId, 'legacy-u1'),
    buildTextEntry('legacy-u2', 'user', 'Legacy question two', new Date(BASE_TIME_MS + 2_000).toISOString(), userId),
    buildTextEntry('legacy-a2', 'assistant', 'Legacy answer two', new Date(BASE_TIME_MS + 3_000).toISOString(), userId, 'legacy-u2'),
  ];

  const dp = await daemon.connectDataPlane();
  const peer = 'downgrade-seed-meta';
  const meta = new Flock(peer);
  try {
    await dp.join(daemon.workspaceId, peer, { scope: 'meta' });
    writeSessionMeta(meta, SESSION_ID, {
      id: SESSION_ID,
      title: 'Legacy upgrade session',
      titleSource: 'user',
      userId,
      machineId: daemon.machineId,
      agentType: 'scripted-conformance',
      agentConfigId: AGENT_CONFIG_ID,
      cliType: 'custom',
      historyBackend: 'roost',
      isArchived: false,
      createdAt: entries[0]!.timestamp,
      updatedAt: entries[3]!.timestamp,
      latestUserMsgId: 'legacy-u2',
      lastHandledUserMsgId: 'legacy-u2',
      status: { type: 'idle' },
      project: { kind: 'local', localProjectId: projectId, name: basename(repoDir), rootPath: repoDir },
    });
    dp.sendUpdate(daemon.workspaceId, peer, { scope: 'meta' }, { kind: 'flock-json', bundle: meta.exportJson() });
  } finally {
    dp.close();
    meta.free?.();
  }

  await copyHistoryBatch(daemon, SESSION_ID, entries);

  const read = await readAllHistory(daemon, SESSION_ID);
  assert.equal(read.length, 4);
  const expected = [
    { role: 'user', text: 'Legacy question one' },
    { role: 'assistant', text: 'Legacy answer one' },
    { role: 'user', text: 'Legacy question two' },
    { role: 'assistant', text: 'Legacy answer two' },
  ];
  assert.deepEqual(
    read.map((row) => ({ role: row.role, text: plainText(row) })),
    expected
  );
  return { entries, expected };
}

function spawnAppServer(binary: string, home: string, data: string, token: string) {
  const proc = spawnOwned(binary, ['serve', '--data-dir', data, '--host-secret-stdin', '--defer-agent-subsystem'], {
    env: {
      ...isolatedEnvironment(home, data),
      LODY_PLATFORM: 'local',
      LODY_DISABLE_SHELL_ENV: '1',
      LODY_MCP_HTTP_DISABLED: '1',
      USER: 'test',
    },
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  proc.child.stdin?.on('error', () => {});
  proc.child.stdin?.end(token + '\n');
  return proc;
}

async function awaitExitWithin<T>(exited: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    exited,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      timer.unref();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function assertNextRefusesLockedDir(binary: string, home: string, data: string): Promise<void> {
  const proc = spawnAppServer(binary, home, data, randomBytes(32).toString('hex'));
  try {
    const exited = await awaitExitWithin(
      proc.exited,
      12_000,
      'app-server did not fail closed on locked dataDir'
    );
    assert.equal(exited.signal, null, 'app-server must exit normally, not via signal, on locked dataDir');
    assert.ok(
      typeof exited.code === 'number' && exited.code !== 0,
      'app-server must exit non-zero when refusing a locked legacy dataDir'
    );
  } finally {
    await proc.stop();
  }
}

async function runNextPhase(
  appServerBin: string,
  home: string,
  data: string,
  expectedScope: { workspaceId: string; machineId: string; userId: string },
  expectedLegacyTexts: string[]
): Promise<{ prompt: string; reply: string }> {
  const token = randomBytes(32).toString('hex');
  const proc = spawnAppServer(appServerBin, home, data, token);
  let host: AppServerPipeConnection | undefined;
  let ui: AppServerPipeConnection | undefined;
  try {
    const pid = proc.pid;
    assert.ok(pid, 'app-server did not spawn');
    const endpoint = await waitFor(async () => {
      assert.ok(proc.child.exitCode === null && proc.child.signalCode === null, 'app-server exited early');
      const raw = await readFile(join(data, 'run', 'app-server.json'), 'utf8').catch(() => null);
      if (!raw) return;
      const meta = JSON.parse(raw);
      if (meta.pid !== pid) return;
      assert.ok(typeof meta.endpoint === 'string' && meta.endpoint.startsWith('unix://'));
      return String(meta.endpoint).slice('unix://'.length);
    }, 30_000);

    setStage('phase2-host-connect');
    host = await AppServerPipeConnection.connect({
      ipcPath: endpoint,
      role: 'desktop_host',
      token,
      clientInstanceId: 'host-' + randomBytes(8).toString('hex'),
      capabilities: ['wire_v1', 'host_control', CAP],
      requestTimeoutMs: 30_000,
    });
    const { serverInstanceId, connectionEpoch, capabilities } = host.handshakeResult;
    assert.ok(capabilities.includes(CAP), 'missing desktop-next-host-v1 capability');
    assert.ok(serverInstanceId && Number.isSafeInteger(connectionEpoch) && connectionEpoch > 0);
    setStage('phase2-agent-initial-status');
    const initialStatus = await host.request<Json>('agent/status', { serverInstanceId, connectionEpoch });
    assert.equal(initialStatus.enabled, false);
    assert.equal(initialStatus.state, 'stopped');
    assert.equal(initialStatus.activeAgentTurns, 0);

    setStage('phase2-daemon-start');
    assert.equal((await host.request<Json>('daemon/start')).running, true);
    setStage('phase2-agent-start');
    const started = await host.request<Json>('agent/start', { serverInstanceId, connectionEpoch, seq: 1 });
    assert.equal(started.enabled, true);
    assert.equal(started.state, 'running');
    assert.equal(started.machineId, expectedScope.machineId);

    setStage('phase2-ui-connect');
    const minted = await host.request<Json>('ui/mint-token', { ttlMs: 60_000 });
    assert.ok(typeof minted.uiToken === 'string');
    ui = await AppServerPipeConnection.connect({
      ipcPath: endpoint,
      role: 'ui_client',
      token: minted.uiToken,
      clientInstanceId: 'ui-' + randomBytes(8).toString('hex'),
      capabilities: ['wire_v1'],
      requestTimeoutMs: 30_000,
    });

    const invokeNext = async <T,>(action: string, payload: unknown): Promise<T> => {
      const reply = await ui!.request<{ reply: { data: { value?: T; error?: string } } }>(
        METHOD_CLIENT_EXECUTE,
        {
          command: {
            domain: 'extended',
            namespace: 'desktopWorkspace',
            schema_version: 1,
            action,
            payload,
          },
        }
      );
      const dataField = reply.reply.data;
      assert.equal(dataField.error, undefined, `next ${action} failed: ${dataField.error}`);
      return dataField.value as T;
    };

    setStage('phase2-next-attach');
    const access = await waitFor(async () => {
      try {
        return await invokeNext<{ workspaceId: string; machineId: string; userId: string }>('nextAttach', {});
      } catch {
        return undefined;
      }
    }, 15_000);
    assert.equal(access.workspaceId, expectedScope.workspaceId);
    assert.equal(access.machineId, expectedScope.machineId);
    assert.equal(access.userId, expectedScope.userId);

    const readPage = async (id: number, query: Json) =>
      invokeNext<{ result: { page: { items: Array<{ id: string; body: string }> } } }>('nextCall', {
        workspaceId: access.workspaceId,
        data: {
          id,
          method: 'view/read',
          params: { query, window: { at: 'tail', rows: 20, bytes: 65_536 } },
        },
      });

    // First-screen visibility: legacy session and all legacy messages appear cleanly.
    setStage('phase2-next-first-screen');
    const sessionsPage = await readPage(1, {
      kind: 'sessions',
      workspaceId: access.workspaceId,
      filter: { search: '', archived: false },
      sort: 'updated',
      group: 'none',
    });
    assert.ok(
      sessionsPage.result.page.items.some((row) => row.id === SESSION_ID),
      'legacy session must be visible in Next first-screen list'
    );

    const initialHistory = await readPage(2, {
      kind: 'history',
      workspaceId: access.workspaceId,
      sessionId: SESSION_ID,
      projection: 'messages',
    });
    const initialBodies = initialHistory.result.page.items.map((row) => row.body);
    assert.deepEqual(initialBodies, expectedLegacyTexts);

    // Real operation through Next: submit one turn, confirm receipt, wait for Echo.
    setStage('phase2-next-submit');
    const marker = 'next-upgrade-' + randomUUID();
    const prompt = `[MARK:${marker}]`;
    const reply = `Echo: ${prompt}`;
    const inputId = randomUUID();
    const submitRes = await invokeNext<{ result: string }>('nextCall', {
      workspaceId: access.workspaceId,
      data: {
        id: 3,
        method: 'input/submit',
        params: {
          target: {
            workspaceId: access.workspaceId,
            sessionId: SESSION_ID,
            machineId: access.machineId,
          },
          inputId,
          text: prompt,
          mode: 'send',
        },
      },
    });
    assert.ok(['accepted', 'savedInOrder', 'taken'].includes(submitRes.result), `unexpected receipt: ${submitRes.result}`);

    await waitFor(async () => {
      const page = await readPage(4, {
        kind: 'history',
        workspaceId: access.workspaceId,
        sessionId: SESSION_ID,
        projection: 'messages',
      });
      const bodies = page.result.page.items.map((row) => row.body);
      return bodies.includes(prompt) && bodies.includes(reply) ? bodies : undefined;
    }, 30_000);

    setStage('phase2-wait-turn-idle');
    await waitFor(async () => {
      const st = await host!.request<Json>('agent/status', { serverInstanceId, connectionEpoch });
      return st.state === 'running' && st.activeAgentTurns === 0 ? true : undefined;
    }, 20_000);

    setStage('phase2-agent-stop');
    await ui.close('next_phase_done');
    ui = undefined;
    const stopped = await host.request<Json>('agent/stop', { serverInstanceId, connectionEpoch, seq: 2 });
    assert.equal(stopped.enabled, false);
    assert.equal(stopped.state, 'stopped');
    assert.equal(stopped.seq, 2);

    setStage('phase2-shutdown');
    const ack = await host.request<Json>('server/shutdown', { reason: 'user_exit' });
    assert.equal(ack.accepted, true);
    await host.close('finished');
    host = undefined;
    const exited = await awaitExitWithin(proc.exited, 15_000, 'app-server did not exit cleanly');
    assert.deepEqual(exited, { code: 0, signal: null });
    assertProcessGone(pid);
    await assertLocksReleased(data);
    return { prompt, reply };
  } finally {
    await ui?.close('cleanup').catch(() => {});
    await host?.close('cleanup').catch(() => {});
    await proc.stop();
  }
}

export async function runNextLegacyDowngradeCheck(): Promise<Record<string, unknown>> {
  const rustBin = requireExecutableEnv('LODY_PARITY_RUST_BIN', true);
  const appServerBin = requireExecutableEnv('LODY_APP_SERVER_BIN', true);
  const scriptedBin = requireExecutableEnv('LODY_SCRIPTED_ACP_BIN', true);

  const root = await mkdtemp(join(tmpdir(), 'lody-downgrade-'));
  const homeDir = join(root, 'home');
  const dataDir = join(root, 'data');
  const auxDir = join(root, 'aux');
  const repoParent = join(root, 'repos');
  const eventLogPath = join(auxDir, 'scripted-acp-events.jsonl');
  try {
    await mkdir(homeDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await mkdir(auxDir, { recursive: true });
    await mkdir(repoParent, { recursive: true });
    await writeFile(eventLogPath, '', 'utf8');
    const repoDir = createGitFixtureRepo(repoParent);

    // Phase 1: legacy CLI seeds synthetic existing user data directory.
    setStage('phase1-legacy-seed');
    const legacy1 = await startDaemon({
      target: 'rust',
      platform: 'local',
      tmpRoot: auxDir,
      homeDir,
      dataDir,
      rustBin,
    });
    let scope: { workspaceId: string; machineId: string; userId: string };
    let projectId: string;
    let legacyExpected: Array<{ role: string; text: string }>;
    let machineIdBefore: string;
    try {
      const userId = await resolveOwnerUserId(legacy1);
      const scoped = { ...legacy1, userId } as DaemonHandle;
      const added = await scoped.projectControl({
        type: 'local-project/add',
        machineId: scoped.machineId,
        rootPath: repoDir,
        workspace: scoped.workspaceId,
      });
      assert.equal(added.status, 200);
      assert.equal(added.json?.ok, true);
      projectId = added.json.result.localProjectId as string;
      await assertProjectListed(scoped, scoped.workspaceId, projectId, basename(repoDir), repoDir, 'phase1');
      await saveScriptedAgentConfig(scoped, scriptedBin, eventLogPath, {
        agentConfigId: AGENT_CONFIG_ID,
        description: 'Local scripted ACP agent for upgrade/downgrade test',
        peer: 'downgrade-agent-check',
      });
      const seeded = await seedLegacySession(scoped, repoDir, projectId, userId);
      legacyExpected = seeded.expected;
      scope = { workspaceId: scoped.workspaceId, machineId: scoped.machineId, userId };
      machineIdBefore = await readFile(join(dataDir, 'machine-id'), 'utf8');
      assert.ok(machineIdBefore.trim().length > 0, 'machine-id anchor must exist');

      // Double-write protection: Next AppServer must fail closed while legacy CLI holds locks.
      setStage('phase1-lock-collision');
      await assertNextRefusesLockedDir(appServerBin, homeDir, dataDir);
      assert.equal(await readFile(join(dataDir, 'machine-id'), 'utf8'), machineIdBefore);
    } finally {
      await legacy1.stop({ preserveTmp: true });
    }
    await assertLocksReleased(dataDir);

    // Phase 2: Next AppServer opens the same directory, reads first-screen legacy state, writes 1 turn.
    setStage('phase2-app-server-boot');
    const nextTurn = await runNextPhase(
      appServerBin,
      homeDir,
      dataDir,
      scope,
      legacyExpected.map((row) => row.text)
    );
    assert.equal(
      await readFile(join(dataDir, 'machine-id'), 'utf8'),
      machineIdBefore,
      'machine-id anchor changed after Next phase'
    );

    // Phase 3: downgrade back to legacy CLI and verify lossless readback + continued write.
    setStage('phase3-downgrade-readback');
    const legacy2 = await startDaemon({
      target: 'rust',
      platform: 'local',
      tmpRoot: auxDir,
      homeDir,
      dataDir,
      rustBin,
    });
    try {
      assert.equal(legacy2.machineId, scope.machineId);
      assert.equal(legacy2.workspaceId, scope.workspaceId);
      assert.equal(await readFile(join(dataDir, 'machine-id'), 'utf8'), machineIdBefore);

      await assertProjectListed(
        legacy2,
        legacy2.workspaceId,
        projectId,
        basename(repoDir),
        repoDir,
        'phase3-downgrade'
      );

      const afterNext = await readAllHistory(legacy2, SESSION_ID);
      const expectedAfterNext = [
        ...legacyExpected,
        { role: 'user', text: nextTurn.prompt },
        { role: 'assistant', text: nextTurn.reply },
      ];
      assert.deepEqual(
        afterNext.map((row) => ({ role: row.role, text: plainText(row) })),
        expectedAfterNext
      );
      assert.equal(new Set(afterNext.map((row) => row.id)).size, afterNext.length);
      assert.equal(afterNext[5]!.userTurnId, afterNext[4]!.id);

      // Follow-up write under legacy CLI proves full read/write continuity.
      setStage('phase3-legacy-followup');
      const rollbackMarker = 'legacy-after-downgrade-' + randomUUID();
      const rollbackPrompt = `[MARK:${rollbackMarker}]`;
      const rollbackTurnId = randomUUID();
      const chat = await legacy2.sessionControl({
        type: 'session/chat',
        machineId: legacy2.machineId,
        workspaceId: legacy2.workspaceId,
        sessionId: SESSION_ID,
        userTurnId: rollbackTurnId,
        userId: scope.userId,
        userName: 'Legacy User',
        userEmail: 'legacy@example.invalid',
        acpSessionConfig: {
          cliType: 'custom',
          agentType: 'scripted-conformance',
          agentConfigId: AGENT_CONFIG_ID,
          prompt: rollbackPrompt,
        },
      });
      assert.equal(chat.status, 200);
      assert.equal(chat.final?.success, true);

      const finalRows = await waitFor(async () => {
        const rows = await readAllHistory(legacy2, SESSION_ID);
        return rows.length === 8 && rows[7]!.finished ? rows : undefined;
      }, 30_000);
      assert.deepEqual(
        finalRows.map((row) => ({ role: row.role, text: plainText(row) })),
        [
          ...expectedAfterNext,
          { role: 'user', text: rollbackPrompt },
          { role: 'assistant', text: `Echo: ${rollbackPrompt}` },
        ]
      );
      assert.equal(new Set(finalRows.map((row) => row.id)).size, finalRows.length);
      assert.equal(finalRows[6]!.id, rollbackTurnId);
      assert.equal(finalRows[7]!.userTurnId, rollbackTurnId);
    } finally {
      await legacy2.stop({ preserveTmp: true });
    }
    await assertLocksReleased(dataDir);
    assert.equal(await readFile(join(dataDir, 'machine-id'), 'utf8'), machineIdBefore);

    return {
      ok: true,
      lockCollisionRejected: true,
      anchorPreserved: true,
      nextFirstScreenAndTurnOk: true,
      downgradeReadbackAndWriteOk: true,
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runNextLegacyDowngradeCheck()
    .then((report) => process.stdout.write(JSON.stringify(report) + '\n'))
    .catch((err) => {
      const code =
        err instanceof AppServerRpcError
          ? err.rpcCode
          : err && typeof err === 'object' && 'code' in err
            ? String((err as { code?: unknown }).code ?? 'unknown')
            : 'unknown';
      const frames =
        err instanceof Error && typeof err.stack === 'string'
          ? err.stack
              .split('\n')
              .filter((line) => line.includes('next-legacy-downgrade.mts') || line.includes('app-server-pipe.ts'))
              .slice(0, 6)
              .map((line) => line.trim())
              .join(' | ')
          : '';
      process.stderr.write(
        `next-legacy-downgrade failed stage=${currentStage} code=${code} message=${err instanceof Error ? err.message : String(err)}${frames ? ` stack=${frames}` : ''}\n`
      );
      process.exit(1);
    });
}
