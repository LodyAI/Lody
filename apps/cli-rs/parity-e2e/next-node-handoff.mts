/**
 * Minimal ordinary Node <-> Next `lody-app-server` <-> ordinary Node local handoff regression:
 *   Node daemon (`target: 'node', platform: 'local'`)
 *   -> Next `lody-app-server` (real `desktop_host` + `ui_client` `input/submit`)
 *   -> Node daemon reopen (lossless project, identity, anchor, history readback + follow-up write)
 *
 * Reuses `local-workspace-lib.mts`, `harness.mts`, `e2ee-e2e-lib.mts`, and `AppServerPipeConnection`.
 * Touches no production code, no cloud services, and no real user data.
 *
 * Run:
 *   LODY_APP_SERVER_BIN=/abs/lody-app-server \
 *   node --import ./apps/electron/scripts/node-test-ts-resolve.mjs \
 *     apps/cli-rs/parity-e2e/next-node-handoff.mts
 *
 * Optional: LODY_PARITY_LEGACY_NODE_ENTRY=/abs/dist-dev/index.js
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  AppServerPipeConnection,
  AppServerRpcError,
} from '../../../packages/shared/src/node/app-server-pipe.ts';
import { assertProcessGone, isolatedEnvironment, spawnOwned, waitFor } from './e2ee-e2e-lib.mts';
import { type DaemonHandle, Flock, startDaemon, waitUntil } from './harness.mts';
import { chat, continueChat, history, openWorkspace } from './local-workspace-lib.mts';
import { type HistoryEntry as StoredTurn, requireExecutableEnv } from './next-seed-helpers.mts';

const CAP = 'desktop-next-host-v1';
const METHOD_CLIENT_EXECUTE = 'client/execute';

type Json = Record<string, unknown>;
let currentStage = 'init';

function plainText(entry: StoredTurn): string {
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
  assert.ok(
    !existsSync(join(dataDir, 'run', 'app-server.json')),
    'app-server.json must be removed'
  );
  const entries = await readdir(dataDir, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith('.lock')) {
      checkUnlocked(join(entry.parentPath, entry.name));
    }
  }
}

async function readProject(daemon: DaemonHandle, workspaceId: string, projectId: string) {
  const res = await daemon.projectControl({
    type: 'local-project/list',
    machineId: daemon.machineId,
  });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json?.ok, true, JSON.stringify(res.json));
  const group = res.json.result.workspaces.find((w: Json) => w.workspaceId === workspaceId);
  assert.ok(group, JSON.stringify(res.json));
  const project = group.projects.find((p: Json) => p.localProjectId === projectId);
  assert.ok(project, JSON.stringify(group));
  return project as { localProjectId: string; name: string; rootPath: string };
}

async function readMetaSnapshot(daemon: DaemonHandle, sessionId: string) {
  const dp = await daemon.connectDataPlane();
  const peer = `meta-check-${randomUUID().slice(0, 8)}`;
  const meta = new Flock(peer);
  try {
    const joined = await dp.join(daemon.workspaceId, peer, { scope: 'meta' });
    if (joined.payload?.bundle) meta.importJson(joined.payload.bundle);
    const roomId = `session-${sessionId}`;
    return {
      exists: meta.get(['e', roomId]),
      id: meta.get(['m', roomId, 'id']),
      status: meta.get(['m', roomId, 'status']) as { type?: string } | null,
      latestUserMsgId: meta.get(['m', roomId, 'latestUserMsgId']),
      agentConfigId: meta.get(['m', roomId, 'agentConfigId']),
      machineId: meta.get(['m', roomId, 'machineId']),
      userId: meta.get(['m', roomId, 'userId']),
      historyBackend: meta.get(['m', roomId, 'historyBackend']),
      isArchived: meta.get(['m', roomId, 'isArchived']),
      project: meta.get(['m', roomId, 'project']),
    };
  } finally {
    dp.close();
    meta.free?.();
  }
}

async function waitIdle(daemon: DaemonHandle, sessionId: string, latestUserMsgId: string) {
  return waitFor(async () => {
    const snapshot = await readMetaSnapshot(daemon, sessionId);
    return snapshot.status?.type === 'idle' && snapshot.latestUserMsgId === latestUserMsgId
      ? snapshot
      : undefined;
  });
}

const waitSettled = (daemon: DaemonHandle, sessionId: string) =>
  waitUntil(async () => {
    const turns = ((await history(daemon, sessionId)) ?? []) as StoredTurn[];
    if (turns.length === 0) return null;
    if (turns.some((turn) => turn.status === 'processing')) return null;
    if (turns.some((turn) => turn.role === 'assistant' && turn.finished !== true)) return null;
    return turns;
  }, `settled history for ${sessionId}`);

function spawnAppServer(binary: string, home: string, data: string, token: string) {
  const proc = spawnOwned(
    binary,
    ['serve', '--data-dir', data, '--host-secret-stdin', '--defer-agent-subsystem'],
    {
      env: {
        ...isolatedEnvironment(home, data),
        LODY_PLATFORM: 'local',
        LODY_DISABLE_SHELL_ENV: '1',
        LODY_MCP_HTTP_DISABLED: '1',
        USER: 'test',
      },
      stdio: ['pipe', 'ignore', 'ignore'],
    }
  );
  proc.child.stdin?.on('error', () => {});
  proc.child.stdin?.end(token + '\n');
  return proc;
}

async function awaitExitWithin<T>(
  exited: Promise<T>,
  timeoutMs: number,
  message: string
): Promise<T> {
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

async function assertNextRefusesLockedDir(
  binary: string,
  home: string,
  data: string
): Promise<void> {
  const proc = spawnAppServer(binary, home, data, randomBytes(32).toString('hex'));
  try {
    const exited = await awaitExitWithin(
      proc.exited,
      12_000,
      'app-server did not fail closed on locked Node dataDir'
    );
    assert.equal(exited.signal, null, 'app-server must exit normally, not via signal');
    assert.ok(
      typeof exited.code === 'number' && exited.code !== 0,
      'app-server must exit non-zero on locked Node dataDir'
    );
  } finally {
    await proc.stop();
  }
}

async function runNextPhase(
  appServerBin: string,
  home: string,
  data: string,
  expected: {
    workspaceId: string;
    machineId: string;
    userId: string;
    projectId: string;
    projectName: string;
    sessionId: string;
    nodeTexts: string[];
    loroSessionId: string;
    loroTexts: string[];
    longSessionId: string;
    longTurns: StoredTurn[];
  }
): Promise<{ inputId: string; prompt: string; reply: string; loroToolCallId: string }> {
  const token = randomBytes(32).toString('hex');
  const proc = spawnAppServer(appServerBin, home, data, token);
  let host: AppServerPipeConnection | undefined;
  let ui: AppServerPipeConnection | undefined;
  try {
    const pid = proc.pid;
    assert.ok(pid, 'app-server did not spawn');
    const endpoint = await waitFor(async () => {
      assert.ok(
        proc.child.exitCode === null && proc.child.signalCode === null,
        'app-server exited early'
      );
      const raw = await readFile(join(data, 'run', 'app-server.json'), 'utf8').catch(() => null);
      if (!raw) return;
      const meta = JSON.parse(raw);
      if (meta.pid !== pid) return;
      assert.ok(typeof meta.endpoint === 'string' && meta.endpoint.startsWith('unix://'));
      return String(meta.endpoint).slice('unix://'.length);
    }, 30_000);

    currentStage = 'phase2-host-connect';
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
    assert.equal((await host.request<Json>('daemon/start')).running, true);
    const started = await host.request<Json>('agent/start', {
      serverInstanceId,
      connectionEpoch,
      seq: 1,
    });
    assert.equal(started.enabled, true);
    assert.equal(started.state, 'running');
    assert.equal(started.machineId, expected.machineId);

    currentStage = 'phase2-ui-connect';
    const openUi = async () => {
      const minted = await host!.request<Json>('ui/mint-token', { ttlMs: 60_000 });
      assert.ok(typeof minted.uiToken === 'string');
      return AppServerPipeConnection.connect({
        ipcPath: endpoint,
        role: 'ui_client',
        token: minted.uiToken,
        clientInstanceId: 'ui-' + randomBytes(8).toString('hex'),
        capabilities: ['wire_v1'],
        requestTimeoutMs: 30_000,
      });
    };
    ui = await openUi();

    const desktop = async <T,>(
      client: AppServerPipeConnection,
      action: string,
      payload: unknown
    ): Promise<T> => {
      const reply = await client.request<{ reply: { data: T } }>(METHOD_CLIENT_EXECUTE, {
        command: {
          domain: 'extended',
          namespace: 'desktopWorkspace',
          schema_version: 1,
          action,
          payload,
        },
      });
      return reply.reply.data;
    };

    const canonical = async <T,>(
      method: string,
      params: unknown,
      options: { id?: number; priority?: 'p0' | 'p1' } = {}
    ): Promise<T> => {
      try {
        return await ui!.request<T>(method, params, options);
      } catch (error) {
        if (error instanceof AppServerRpcError) {
          const code =
            typeof error.data === 'object' &&
            error.data !== null &&
            typeof (error.data as { code?: unknown }).code === 'string'
              ? (error.data as { code: string }).code
              : error.message;
          throw new Error(code, { cause: error });
        }
        throw error;
      }
    };
    let nextWatchCloseId = 100;
    let nextRangeId = 200;
    const closeWatch = (watchId: number) =>
      canonical('watch/close', { watchId }, { id: nextWatchCloseId++, priority: 'p0' });

    currentStage = 'phase2-next-attach';
    const access = await waitFor(async () => {
      try {
        return await canonical<{
          workspaceId: string;
          machineId: string;
          userId: string;
          scopeId: number;
        }>('workspace/attach', {});
      } catch (error) {
        // Mirror the desktop: only a busy workspace can retry its read-only attach.
        if (error instanceof Error && error.message === 'busy') return undefined;
        throw error;
      }
    }, 15_000);
    assert.equal(access.workspaceId, expected.workspaceId);
    assert.equal(access.machineId, expected.machineId);
    assert.equal(access.userId, expected.userId);

    const readPage = async (id: number, query: Json, at: unknown = 'tail', rows = 20) =>
      canonical<{
        page: {
          items: Array<{
            id: string;
            version: number;
            body: string;
            detail?: {
              role?: string;
              truncated?: boolean;
              kind?: string;
              projectId?: string | null;
              projectName?: string | null;
              readOnly?: boolean;
            };
          }>;
          before: string | null;
          after: string | null;
        };
      }>('view/read', { query, window: { at, rows, bytes: 65_536 } }, { id });

    // Verify Node-created session AND Node `{ type: 'local', id, name, path }` project in Next.
    currentStage = 'phase2-next-first-screen';
    const sessionsPage = await readPage(1, {
      kind: 'sessions',
      workspaceId: access.workspaceId,
      filter: { search: '', archived: false },
      sort: 'updated',
      group: 'none',
    });
    const sessionRow = sessionsPage.page.items.find((row) => row.id === expected.sessionId);
    assert.ok(sessionRow, 'Node-created session must appear in Next first-screen list');
    assert.equal(sessionRow.detail?.kind, 'session');
    assert.equal(sessionRow.detail?.projectId, expected.projectId);
    assert.equal(sessionRow.detail?.projectName, expected.projectName);

    const initialHistory = await readPage(2, {
      kind: 'history',
      workspaceId: access.workspaceId,
      sessionId: expected.sessionId,
      projection: 'messages',
    });
    assert.deepEqual(
      initialHistory.page.items.map((row) => row.body),
      expected.nodeTexts
    );

    // Verify explicit legacy `historyBackend=loro` row is visible read-only, pages cleanly, and rejects writes.
    currentStage = 'phase2-loro-preview';
    const loroRow = sessionsPage.page.items.find((row) => row.id === expected.loroSessionId);
    assert.ok(loroRow, 'legacy loro session must appear in Next first-screen list');
    assert.equal(loroRow.detail?.kind, 'session');
    assert.equal(loroRow.detail?.readOnly, true);
    assert.equal(loroRow.detail?.projectId, expected.projectId);
    const loroQuery: Json = {
      kind: 'history',
      workspaceId: access.workspaceId,
      sessionId: expected.loroSessionId,
      projection: 'messages',
    };
    const loroTail = (await readPage(20, loroQuery, 'tail', 2)).page;
    assert.deepEqual(
      loroTail.items.map((row) => row.body),
      expected.loroTexts.slice(2, 4)
    );
    assert.ok(typeof loroTail.before === 'string' && loroTail.before.length > 0);
    const loroOlder = (await readPage(21, loroQuery, { before: loroTail.before }, 2)).page;
    assert.deepEqual(
      loroOlder.items.map((row) => row.body),
      expected.loroTexts.slice(0, 2)
    );
    assert.ok(typeof loroOlder.after === 'string' && loroOlder.after.length > 0);
    assert.equal(new Set([...loroOlder.items, ...loroTail.items].map((row) => row.id)).size, 4);
    const loroForward = (await readPage(22, loroQuery, { after: loroOlder.after }, 2)).page;
    assert.deepEqual(
      loroForward.items.map((row) => row.body),
      expected.loroTexts.slice(2, 4)
    );
    const watchLoro = (id: number, query: Json = loroQuery, rows = 2) =>
      canonical<{ page: { items: Array<{ body: string }> } }>(
        'view/watch',
        {
          query,
          window: { at: 'tail', rows, bytes: 65_536 },
          push: { frames: 1, bytes: 65_536 },
        },
        { id }
      );
    const loroWatchId = 23;
    const loroWatch = await watchLoro(loroWatchId);
    assert.deepEqual(
      loroWatch.page.items.map((row) => row.body),
      expected.loroTexts.slice(2, 4)
    );
    await closeWatch(loroWatchId);
    await assert.rejects(
      canonical(
        'input/submit',
        {
          target: {
            workspaceId: access.workspaceId,
            sessionId: expected.loroSessionId,
            machineId: access.machineId,
          },
          inputId: randomUUID(),
          text: `blocked loro write ${randomUUID().slice(0, 8)}`,
          mode: 'send',
        },
        { id: 24 }
      ),
      { message: 'unauthorized' },
      'input/submit on read-only legacy loro session must be rejected'
    );
    assert.deepEqual(
      (await readPage(25, loroQuery, 'tail', 2)).page.items.map((row) => row.body),
      expected.loroTexts.slice(2, 4)
    );

    const readRange = (
      sessionId: string,
      id: string,
      version: number,
      field: { kind: 'blocks' } | { kind: 'body' },
      offset: number,
      bytes: number
    ) =>
      canonical<{
        scopeId: number;
        id: string;
        version: number;
        start: number;
        data: string;
        next: { offset: number } | null;
      }>(
        'view/read',
        {
          query: {
            workspaceId: access.workspaceId,
            sessionId,
            id,
            version,
            field,
          },
          range: {
            start: { offset },
            bytes,
          },
        },
        { id: nextRangeId++ }
      );

    // Read structured tool blocks from a normal-length Loro assistant row via canonical `view/read` range.
    currentStage = 'phase2-loro-blocks';
    const loroAssistant = loroTail.items[1]!;
    assert.equal(loroAssistant.detail?.role, 'assistant');
    assert.notEqual(loroAssistant.detail?.truncated, true);
    const callBlocks = (sessionId: string, id: string, version: number, offset = 0, bytes = 256) =>
      readRange(sessionId, id, version, { kind: 'blocks' }, offset, bytes);
    await assert.rejects(
      callBlocks(expected.loroSessionId, loroAssistant.id, (loroAssistant.version + 1) >>> 0),
      { message: 'stale' },
      'blocks range read with wrong version must be rejected'
    );
    await assert.rejects(
      callBlocks(expected.longSessionId, loroAssistant.id, loroAssistant.version),
      { message: 'stale' },
      'blocks range read across sessions must be rejected'
    );
    let blocksJson = '';
    let blocksOffset: number | undefined = 0;
    let blocksSlices = 0;
    for (let pageIndex = 0; pageIndex < 32; pageIndex += 1) {
      const slice = await callBlocks(
        expected.loroSessionId,
        loroAssistant.id,
        loroAssistant.version,
        blocksOffset
      );
      assert.equal(slice.scopeId, access.scopeId);
      assert.equal(slice.id, loroAssistant.id);
      assert.equal(slice.version, loroAssistant.version);
      assert.equal(slice.start, blocksOffset);
      assert.ok(slice.data.length > 0, 'blocks range slice must not be empty');
      blocksJson += slice.data;
      blocksSlices += 1;
      if (slice.next === null) {
        blocksOffset = undefined;
        break;
      }
      assert.equal(slice.next.offset, Buffer.byteLength(blocksJson));
      blocksOffset = slice.next.offset;
    }
    assert.equal(blocksOffset, undefined, 'blocks range pagination exceeded bounded loop');
    assert.ok(blocksSlices >= 2, `expected multi-chunk blocks range read, got ${blocksSlices}`);
    const loroBlocks = JSON.parse(blocksJson) as Array<{
      kind: string;
      text?: string;
      id?: string;
      title?: string;
      status?: string;
      toolKind?: string;
    }>;
    assert.ok(Array.isArray(loroBlocks), 'blocks range payload must be a JSON array');
    const loroToolBlock = loroBlocks.find((item) => item.kind === 'toolCall');
    assert.ok(loroToolBlock, 'Loro assistant row must expose a toolCall block');
    assert.equal(loroToolBlock.title, 'Inspect workspace');
    assert.equal(loroToolBlock.status, 'completed');
    assert.equal(loroToolBlock.toolKind, 'read');
    assert.ok(typeof loroToolBlock.id === 'string' && loroToolBlock.id.startsWith('tc-'));
    const loroToolCallId = loroToolBlock.id;

    // Resolve both sides of another real Loro conversation by their delivered row and byte offset.
    currentStage = 'phase2-loro-long';
    const longQuery = { ...loroQuery, sessionId: expected.longSessionId };
    const tail = (await readPage(30, longQuery, 'tail', 1)).page;
    assert.ok(tail.before);
    const older = (await readPage(31, longQuery, { before: tail.before }, 1)).page;
    for (const [index, page] of [older, tail].entries()) {
      const original = expected.longTurns[index]!;
      const full = plainText(original);
      assert.equal(page.items.length, 1);
      const row = page.items[0]!;
      assert.equal(row.id, original.id);
      assert.equal(row.detail?.role, original.role);
      assert.equal(row.detail?.truncated, true);
      assert.ok(row.body.length > 0 && row.body.length < full.length && full.startsWith(row.body));
      const body = (offset: number, version = row.version, sessionId = expected.longSessionId) =>
        readRange(sessionId, row.id, version, { kind: 'body' }, offset, 16_384);
      const offset = Buffer.byteLength(row.body);
      await assert.rejects(body(offset, (row.version + 1) >>> 0), { message: 'stale' });
      await assert.rejects(body(offset, row.version, expected.loroSessionId), { message: 'stale' });
      const compass = row.body.indexOf('🧭');
      assert.ok(compass >= 0);
      await assert.rejects(body(Buffer.byteLength(row.body.slice(0, compass)) + 1), {
        message: 'invalidRequest',
      });
      let text = row.body;
      let bodyChunks = 0;
      // Follow the host's actual byte boundaries until the full body is reconstructed.
      for (let part = 0; part < 8; part++) {
        const chunkOffset = Buffer.byteLength(text);
        const chunk = await body(chunkOffset);
        assert.equal(chunk.scopeId, access.scopeId);
        assert.equal(chunk.id, row.id);
        assert.equal(chunk.version, row.version);
        assert.equal(chunk.start, chunkOffset);
        assert.ok(chunk.data.length > 0);
        text += chunk.data;
        bodyChunks += 1;
        assert.ok(full.startsWith(text));
        assert.equal(chunk.next !== null, text.length < full.length);
        if (chunk.next === null) break;
        assert.equal(chunk.next.offset, Buffer.byteLength(text));
      }
      assert.ok(bodyChunks >= 2, `expected multi-chunk body range read, got ${bodyChunks}`);
      assert.equal(text, full);
    }

    // An ordinary, separately authenticated window temporarily withdraws one
    // row's explicit history backend while both canonical Next views are open.
    currentStage = 'phase2-loro-row-watch';
    const targetWatch = 40;
    const siblingWatch = 41;
    const { workspaceId } = access;
    const target = await watchLoro(targetWatch);
    const sibling = await watchLoro(siblingWatch, longQuery, 1);
    assert.deepEqual(
      target.page.items.map((row) => row.body),
      expected.loroTexts.slice(2)
    );
    assert.deepEqual(sibling.page.items, tail.items);
    const lost = Promise.withResolvers<void>();
    const errors: Array<{ watchId?: number; state?: string; error?: string }> = [];
    const stopEvents = ui.onNotification(({ method, params }) => {
      if (method === 'scope/invalidated') {
        const p = params as { scopeId?: number } | undefined;
        if (p?.scopeId === access.scopeId) {
          errors.push({ error: 'workspace invalidated' });
          lost.resolve();
        }
        return;
      }
      if (method !== 'view/changed') return;
      const p = params as { watchId?: number; state?: string } | undefined;
      if (p?.state === 'closed' && p.watchId !== undefined) {
        errors.push({ watchId: p.watchId, state: 'closed' });
        if (p.watchId === targetWatch) lost.resolve();
      }
    });
    const editor = await openUi();
    try {
      currentStage = 'phase2-loro-row-meta';
      assert.equal(await desktop(editor, 'available', { workspaceId }), true);
      const commit = async (restore: boolean) => {
        const receipt = await desktop<{ outcome: string }>(editor, 'commit', {
          workspaceId,
          command: {
            kind: 'upsert-doc',
            docId: 'session-' + expected.loroSessionId,
            ...(restore
              ? { patch: { historyBackend: 'loro' } }
              : { patch: {}, clear: ['historyBackend'] }),
          },
        });
        assert.equal(receipt.outcome, 'committed');
      };
      await commit(false);
      try {
        currentStage = 'phase2-loro-row-watch-loss';
        await awaitExitWithin(lost.promise, 15_000, 'Loro view did not close');
        assert.deepEqual(errors, [{ watchId: targetWatch, state: 'closed' }]);
        await assert.rejects(
          callBlocks(expected.loroSessionId, loroAssistant.id, loroAssistant.version),
          { message: 'unauthorized' }
        );
        await assert.rejects(readPage(42, loroQuery, 'tail', 2), { message: 'unauthorized' });
        currentStage = 'phase2-loro-row-sibling';
        assert.deepEqual((await readPage(43, longQuery, 'tail', 1)).page.items, tail.items);
      } finally {
        await commit(true);
      }
      currentStage = 'phase2-loro-row-restored';
      const fresh = await watchLoro(44);
      assert.deepEqual(fresh.page.items, target.page.items);
      assert.deepEqual(errors, [{ watchId: targetWatch, state: 'closed' }]);
      for (const watchId of [siblingWatch, 44]) {
        await closeWatch(watchId);
      }
    } finally {
      stopEvents();
      await editor.close('row_check_complete');
    }

    // Submit a real turn through Next against the Node-registered mock-parity-v2 AgentConfig.
    currentStage = 'phase2-next-submit';
    const prompt = `written by Next ${randomUUID().slice(0, 8)}`;
    const inputId = randomUUID();
    const submitRes = await canonical<{ result: string }>(
      'input/submit',
      {
        target: {
          workspaceId: access.workspaceId,
          sessionId: expected.sessionId,
          machineId: access.machineId,
        },
        inputId,
        text: prompt,
        mode: 'send',
      },
      { id: 3 }
    );
    assert.ok(
      ['accepted', 'savedInOrder', 'taken'].includes(submitRes.result),
      `unexpected receipt: ${submitRes.result}`
    );

    currentStage = 'phase2-next-reply';
    const reply = await waitFor(async () => {
      const page = await readPage(4, {
        kind: 'history',
        workspaceId: access.workspaceId,
        sessionId: expected.sessionId,
        projection: 'messages',
      });
      const bodies = page.page.items.map((row) => row.body);
      if (bodies.length !== expected.nodeTexts.length + 2) return undefined;
      if (bodies.at(-2) !== prompt) return undefined;
      const assistant = bodies.at(-1)!;
      return assistant.includes(`: ${prompt}`) ? assistant : undefined;
    }, 30_000);

    currentStage = 'phase2-agent-idle';
    await waitFor(async () => {
      const st = await host!.request<Json>('agent/status', { serverInstanceId, connectionEpoch });
      return st.state === 'running' && st.activeAgentTurns === 0 ? true : undefined;
    }, 20_000);

    currentStage = 'phase2-shutdown';
    await ui.close('next_phase_done');
    ui = undefined;
    const stopped = await host.request<Json>('agent/stop', {
      serverInstanceId,
      connectionEpoch,
      seq: 2,
    });
    assert.equal(stopped.enabled, false);
    assert.equal(stopped.state, 'stopped');
    assert.equal(stopped.seq, 2);
    const ack = await host.request<Json>('server/shutdown', { reason: 'user_exit' });
    assert.equal(ack.accepted, true);
    await host.close('finished');
    host = undefined;
    const exited = await awaitExitWithin(proc.exited, 15_000, 'app-server did not exit cleanly');
    assert.deepEqual(exited, { code: 0, signal: null });
    assertProcessGone(pid);
    await assertLocksReleased(data);
    return { inputId, prompt, reply, loroToolCallId };
  } finally {
    await ui?.close('cleanup').catch(() => {});
    await host?.close('cleanup').catch(() => {});
    await proc.stop();
  }
}

export async function runNextNodeHandoffCheck(): Promise<Record<string, unknown>> {
  const appServerBin = requireExecutableEnv('LODY_APP_SERVER_BIN', true);
  const nodeEntry = process.env.LODY_PARITY_LEGACY_NODE_ENTRY?.trim() || undefined;
  const root = await mkdtemp(join(tmpdir(), 'lody-node-next-'));
  const homeDir = join(root, 'home');
  const dataDir = join(root, 'data');
  const auxDir = join(root, 'aux');
  try {
    await mkdir(homeDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await mkdir(auxDir, { recursive: true });

    // Phase 1: ordinary Node daemon creates local project, AgentConfig, and Roost turn.
    currentStage = 'phase1-node-seed';
    const startNode = () =>
      startDaemon({
        target: 'node',
        platform: 'local',
        tmpRoot: auxDir,
        homeDir,
        dataDir,
        nodeEntry,
        extraEnv: { LODY_DISABLE_SHELL_ENV: '1' },
      });
    const node1 = await startNode();
    let expected: {
      workspaceId: string;
      machineId: string;
      userId: string;
      projectId: string;
      projectName: string;
      projectRoot: string;
      projectMeta: Record<string, unknown>;
      sessionId: string;
      nodeTurns: StoredTurn[];
      loroSessionId: string;
      loroTurns: StoredTurn[];
      longSessionId: string;
      longTurns: StoredTurn[];
      machineIdBefore: string;
    };
    let agentId: string;
    let repoDir: string;
    try {
      const ws = await openWorkspace(node1, node1.workspaceId);
      try {
        const project = await readProject(node1, node1.workspaceId, ws.projectId);
        const nodePrompt = 'written by Node before Next';
        const sessionId = await chat(ws, 'roost', nodePrompt);
        const nodeTurns = await waitSettled(node1, sessionId);
        assert.equal(nodeTurns.length, 2);
        assert.equal(nodeTurns[0]!.role, 'user');
        assert.equal(plainText(nodeTurns[0]!), nodePrompt);
        assert.equal(nodeTurns[1]!.role, 'assistant');
        assert.equal(nodeTurns[1]!.userTurnId, nodeTurns[0]!.id);
        assert.ok(plainText(nodeTurns[1]!).includes(`: ${nodePrompt}`));
        const metaBefore = await waitIdle(node1, sessionId, nodeTurns[0]!.id);
        assert.equal(metaBefore.id, sessionId);
        assert.equal(metaBefore.agentConfigId, ws.agentId);
        assert.equal(metaBefore.historyBackend, 'roost');
        const loroSessionId = await chat(ws, 'loro', 'legacy loro turn 1');
        await continueChat(ws, 'loro', loroSessionId, 'legacy loro turn 2');
        const loroTurns = await waitFor(async () => {
          const rows = await waitSettled(node1, loroSessionId);
          return rows.length === 4 ? rows : undefined;
        });
        const loroMetaBefore = await waitIdle(node1, loroSessionId, loroTurns[2]!.id);
        assert.equal(loroMetaBefore.historyBackend, 'loro');

        currentStage = 'phase1-loro-long';
        const longPrompt = `long loro ${'字"🧭\\'.repeat(6400)} END`;
        const longSessionId = await chat(ws, 'loro', longPrompt);
        const longTurns = await waitSettled(node1, longSessionId);
        assert.equal(longTurns.length, 2);
        assert.equal(plainText(longTurns[0]!), longPrompt);
        assert.equal(longTurns[1]!.userTurnId, longTurns[0]!.id);
        assert.ok(plainText(longTurns[1]!).includes(longPrompt));
        assert.equal(
          (await waitIdle(node1, longSessionId, longTurns[0]!.id)).historyBackend,
          'loro'
        );
        const machineIdBefore = await readFile(join(dataDir, 'machine-id'), 'utf8');
        assert.ok(machineIdBefore.trim().length > 0, 'machine-id anchor must exist');
        const projectMeta = { type: 'local', id: ws.projectId, name: 'repo', path: ws.repoDir };
        expected = {
          workspaceId: node1.workspaceId,
          machineId: node1.machineId,
          userId: node1.userId,
          projectId: project.localProjectId,
          projectName: project.name,
          projectRoot: project.rootPath,
          projectMeta,
          sessionId,
          nodeTurns,
          loroSessionId,
          loroTurns,
          longSessionId,
          longTurns,
          machineIdBefore,
        };
        agentId = ws.agentId;
        repoDir = ws.repoDir;
      } finally {
        ws.dp.close();
      }
      currentStage = 'phase1-lock-collision';
      await assertNextRefusesLockedDir(appServerBin, homeDir, dataDir);
      // The original daemon must still be serving the unchanged conversation.
      assert.deepEqual(await history(node1, expected.sessionId), expected.nodeTurns);
      assert.equal(await readFile(join(dataDir, 'machine-id'), 'utf8'), expected.machineIdBefore);
    } finally {
      await node1.stop({ preserveTmp: true });
    }
    await assertLocksReleased(dataDir);

    // Phase 2: Next `lody-app-server` reads Node's project & history and runs one real turn.
    currentStage = 'phase2-next';
    const nextTurn = await runNextPhase(appServerBin, homeDir, dataDir, {
      workspaceId: expected.workspaceId,
      machineId: expected.machineId,
      userId: expected.userId,
      projectId: expected.projectId,
      projectName: String(expected.projectMeta.name),
      sessionId: expected.sessionId,
      nodeTexts: expected.nodeTurns.map(plainText),
      loroSessionId: expected.loroSessionId,
      loroTexts: expected.loroTurns.map(plainText),
      longSessionId: expected.longSessionId,
      longTurns: expected.longTurns,
    });
    assert.equal(
      await readFile(join(dataDir, 'machine-id'), 'utf8'),
      expected.machineIdBefore,
      'machine-id anchor changed after Next phase'
    );

    // Phase 3: ordinary Node daemon reopens, verifies exact project/meta/history, and sends turn 3.
    currentStage = 'phase3-node-reopen';
    const node2 = await startNode();
    try {
      assert.equal(node2.workspaceId, expected.workspaceId);
      assert.equal(node2.machineId, expected.machineId);
      assert.equal(node2.userId, expected.userId);
      assert.equal(await readFile(join(dataDir, 'machine-id'), 'utf8'), expected.machineIdBefore);

      const projectAfter = await readProject(node2, node2.workspaceId, expected.projectId);
      assert.equal(projectAfter.name, expected.projectName);
      assert.equal(realpathSync(projectAfter.rootPath), realpathSync(expected.projectRoot));

      const metaAfter = await readMetaSnapshot(node2, expected.sessionId);
      assert.equal(metaAfter.exists, true);
      assert.equal(metaAfter.id, expected.sessionId);
      assert.equal(metaAfter.latestUserMsgId, nextTurn.inputId);
      assert.equal(metaAfter.status?.type, 'idle');
      assert.equal(metaAfter.agentConfigId, agentId);
      assert.equal(metaAfter.machineId, expected.machineId);
      assert.equal(metaAfter.userId, expected.userId);
      assert.equal(metaAfter.historyBackend, 'roost');
      assert.equal(metaAfter.isArchived, false);
      assert.deepEqual(metaAfter.project, expected.projectMeta);

      const afterNext = await waitSettled(node2, expected.sessionId);
      assert.equal(afterNext.length, 4);
      assert.deepEqual(
        afterNext.slice(0, 2).map((turn) => turn.id),
        expected.nodeTurns.map((turn) => turn.id)
      );
      assert.equal(afterNext[1]!.userTurnId, afterNext[0]!.id);
      assert.equal(afterNext[2]!.id, nextTurn.inputId);
      assert.deepEqual(
        afterNext.map((row) => ({ role: row.role, text: plainText(row) })),
        [
          ...expected.nodeTurns.map((row) => ({ role: row.role, text: plainText(row) })),
          { role: 'user', text: nextTurn.prompt },
          { role: 'assistant', text: nextTurn.reply },
        ]
      );
      assert.equal(new Set(afterNext.map((row) => row.id)).size, afterNext.length);
      assert.equal(afterNext[3]!.userTurnId, afterNext[2]!.id);

      const loroMetaAfter = await readMetaSnapshot(node2, expected.loroSessionId);
      assert.equal(loroMetaAfter.historyBackend, 'loro');
      assert.equal(loroMetaAfter.latestUserMsgId, expected.loroTurns[2]!.id);
      assert.equal(loroMetaAfter.status?.type, 'idle');
      assert.deepEqual(loroMetaAfter.project, expected.projectMeta);
      const reopenedLoroTurns = await waitSettled(node2, expected.loroSessionId);
      assert.deepEqual(reopenedLoroTurns, expected.loroTurns);
      const reopenedToolItem = (reopenedLoroTurns[3]!.items ?? []).find((raw) => {
        const item = raw as Json;
        return item.type === 'tool_call' && item.toolCallId === nextTurn.loroToolCallId;
      }) as Json | undefined;
      assert.ok(reopenedToolItem, 'Loro tool_call block must survive reopen unchanged');
      assert.equal(reopenedToolItem.title, 'Inspect workspace');
      assert.equal(reopenedToolItem.status, 'completed');
      assert.equal(reopenedToolItem.kind, 'read');

      currentStage = 'phase3-loro-long';
      const longMeta = await readMetaSnapshot(node2, expected.longSessionId);
      assert.equal(longMeta.historyBackend, 'loro');
      assert.equal(longMeta.latestUserMsgId, expected.longTurns[0]!.id);
      assert.deepEqual(await waitSettled(node2, expected.longSessionId), expected.longTurns);

      currentStage = 'phase3-node-followup';
      const dp = await node2.connectDataPlane();
      try {
        const reopenPrompt = `written by Node after Next ${randomUUID().slice(0, 8)}`;
        await continueChat(
          { daemon: node2, dp, repoDir, agentId, projectId: expected.projectId },
          'roost',
          expected.sessionId,
          reopenPrompt
        );
        const finalRows = await waitSettled(node2, expected.sessionId);
        assert.equal(finalRows.length, 6);
        assert.deepEqual(
          finalRows
            .slice(0, 4)
            .map((row) => ({ id: row.id, role: row.role, text: plainText(row) })),
          afterNext.map((row) => ({ id: row.id, role: row.role, text: plainText(row) }))
        );
        assert.equal(finalRows[4]!.role, 'user');
        assert.equal(plainText(finalRows[4]!), reopenPrompt);
        assert.equal(finalRows[5]!.role, 'assistant');
        assert.equal(finalRows[5]!.userTurnId, finalRows[4]!.id);
        assert.ok(plainText(finalRows[5]!).includes(`: ${reopenPrompt}`));
        assert.equal(new Set(finalRows.map((row) => row.id)).size, finalRows.length);
        const finalMeta = await waitIdle(node2, expected.sessionId, finalRows[4]!.id);
        assert.equal(finalMeta.agentConfigId, agentId);
        assert.deepEqual(finalMeta.project, expected.projectMeta);
      } finally {
        dp.close();
      }
    } finally {
      await node2.stop({ preserveTmp: true });
    }
    await assertLocksReleased(dataDir);
    assert.equal(await readFile(join(dataDir, 'machine-id'), 'utf8'), expected.machineIdBefore);

    return {
      ok: true,
      nodeCreatedProjectAndSession: true,
      lockCollisionRejected: true,
      nextReadNodeProjectAndTurnOk: true,
      loroPreviewReadOnlyRejectedOk: true,
      loroBlocksAndReopenOk: true,
      loroRowAccessLostBeforeReadyOk: true,
      loroLongBodiesAndReopenOk: true,
      nodeReopenReadbackAndFollowupOk: true,
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runNextNodeHandoffCheck()
    .then((report) => process.stdout.write(JSON.stringify(report) + '\n'))
    .catch((err) => {
      // Daemon startup errors may include process logs. Keep diagnostics to stage, code and frames.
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
              .filter(
                (line) =>
                  line.includes('next-node-handoff.mts') || line.includes('app-server-pipe.ts')
              )
              .slice(0, 6)
              .map((line) => line.trim())
              .join(' | ')
          : '';
      process.stderr.write(
        `next-node-handoff failed stage=${currentStage} code=${code}${frames ? ` stack=${frames}` : ''}\n`
      );
      process.exit(1);
    });
}
