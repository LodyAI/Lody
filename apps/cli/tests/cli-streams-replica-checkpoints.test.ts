/**
 * The daemon and one-shot CLI commands open the same `repo.sqlite3` with their
 * own in-memory replicas. Streams progress must therefore belong to the replica
 * that loaded it: a process that hydrated before another process advanced data
 * and cursor has to bootstrap, not resume at that tail. Meta/Flock cursors are
 * replica-bound; LoroDoc cursor writes are daemon-only; commands can seed covered progress.
 *
 * Drives the real CLI composition (`createCliSqliteRepoStore` +
 * `createCliStreamsTransport` + `LoroRepo`) against a scripted Streams server.
 */
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { getCliHttpFetch } from '../src/utils/http-transport';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import { runCommandTextLegacy } from '@lody/shared/node/process';
import { writeUsageSharing } from '@lody/shared/node/usage-sharing';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Flock } from '@loro-dev/flock-wasm';
import { LoroDoc } from 'loro-crdt';
import {
  getLoroMetaStreamId,
  DEFAULT_LORO_STREAMS_BASE_URL,
  LEGACY_LORO_STREAMS_BASE_URL,
  getLoroStreamIdForDocId,
  getWorkspaceFlockDocId,
  type WorkspaceId,
} from '@lody/shared';
import type { LoroStreamsTokenProviderLegacy } from '@lody/platform';
import { LoroRepo } from 'loro-repo';
import {
  createCliSqliteRepoStore,
  createCliIncompleteRecoveryStore,
  hasPersistedCatalogRemoteState,
  createDocumentRemoteCursorStore,
  ProcessDocumentRemoteCursorStore,
  type CliSqliteRepoStore,
  type DocumentCursorScope,
} from '../src/lib/loro/sqlite-repo-store';
import { createCliStreamsTransport } from '../src/lib/loro/streams-transport';
import type { Logger } from '../src/utils/logger';

import { Effect, Layer } from 'effect';
import { makeApplicationRuntime } from '@lody/shared/node/application-runtime';
import {
  makeLoroStreamsTokenProvider,
  makeLoroStreamsTokenWebPorts,
  LoroStreamsTokenPorts,
} from '@lody/shared';
import { LoroDocumentManager } from '../src/lib/loro/doc';
import { WorkspacePresenceOwnersLive } from '../src/lib/loro/workspace-presence';
import { presencePlatformLayer } from '../src/platform/presence';
import {
  bindWorkspacePresenceApplicationLegacy,
  createCliPresenceRuntimeLegacy,
  recoverCliPresenceApplicationShutdown,
  WorkspacePresenceLegacyFailure,
} from '../src/lib/loro/presence-legacy';
import { CliMachineMonitorRuntime } from '../src/lib/loro/machine-monitor';
import { CliPromptSuggestions } from '../src/lib/loro/prompt-suggestions';

const workspaceId = 'ws-replica-checkpoints' as WorkspaceId;
const gatewayBaseUrl = 'https://streams.checkpoint.invalid';
const tail100 = '00000000000000000100';
const keyA = ['m', 'doc-a', 'title'];

const silentLogger = new Proxy({}, { get: () => () => {} }) as Logger;

const tokenProvider = {
  getToken: async () => 'streams-jwt',
  getGatewayBaseUrl: () => gatewayBaseUrl,
  getShardHostSuffix: () => undefined,
  invalidate: () => {},
  createAuthCallback: () => async () => 'streams-jwt',
} as unknown as LoroStreamsTokenProviderLegacy;

const toArrayBuffer = (value: Uint8Array): ArrayBuffer => value.slice().buffer as ArrayBuffer;

const metaSnapshotWithA = (): Uint8Array => {
  const server = new Flock('server');
  server.put(keyA, 'A');
  return server.exportFile();
};

/** Streams serving `snapshot` at offset 100; catch-up from 100 has nothing new. */
function createStreamsServer(
  snapshot: Uint8Array,
  respond?: (url: URL, method: string, init?: RequestInit) => Response | undefined
) {
  const requests: URL[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      requests.push(url);
      const intercepted = respond?.(url, init?.method ?? 'GET', init);
      if (intercepted) return intercepted;
      if (init?.method === 'POST') {
        const headers = new Headers(init.headers);
        return new Response(null, {
          headers: {
            'Producer-Epoch': headers.get('Producer-Epoch') ?? '0',
            'Producer-Seq': headers.get('Producer-Seq') ?? '0',
            'Stream-Next-Offset': tail100,
            'Stream-Up-To-Date': 'true',
          },
        });
      }
      if (url.pathname.endsWith('/bootstrap')) {
        return new Response(
          new Blob([
            '--cp\r\nContent-Type: application/octet-stream\r\n\r\n',
            toArrayBuffer(snapshot),
            '\r\n--cp--\r\n',
          ]),
          {
            headers: {
              'Content-Type': 'multipart/mixed; boundary=cp',
              'Stream-Snapshot-Offset': tail100,
              'Stream-Next-Offset': tail100,
              'Stream-Up-To-Date': 'true',
            },
          }
        );
      }
      return new Response(null, {
        headers: {
          'Content-Type': 'application/octet-stream',
          'Stream-Next-Offset': url.searchParams.get('offset') ?? tail100,
          'Stream-Up-To-Date': 'true',
        },
      });
    })
  );
  const bootstraps = () => requests.filter((url) => url.pathname.endsWith('/bootstrap')).length;
  return { bootstraps, requests };
}

type CliProcess = {
  store: CliSqliteRepoStore;
  repo: LoroRepo;
  documentRemoteCursorStore: ReturnType<typeof createDocumentRemoteCursorStore>;
};

let dataDir: string;
const openProcesses = new Set<CliProcess>();
const originalDataDir = process.env.LODY_DATA_DIR;

/** One daemon or one-shot command: its own connection and in-memory replica. */
async function openCliProcess(scope: DocumentCursorScope = 'shared-durable'): Promise<CliProcess> {
  const store = await createCliSqliteRepoStore(workspaceId);
  const repo = await LoroRepo.create({
    storageAdapter: store.storageAdapter,
    metaDebounceCommitMs: 0,
  });
  const cliProcess = {
    store,
    repo,
    documentRemoteCursorStore: createDocumentRemoteCursorStore(store, scope),
  };
  openProcesses.add(cliProcess);
  return cliProcess;
}

async function closeCliProcess(cliProcess: CliProcess): Promise<void> {
  openProcesses.delete(cliProcess);
  await cliProcess.repo.destroy();
  cliProcess.store.sqliteStore.close();
}

async function withTransport<T>(
  cliProcess: CliProcess,
  run: (adapter: Awaited<ReturnType<typeof createCliStreamsTransport>>['adapter']) => Promise<T>,
  baseUrl = gatewayBaseUrl,
  webSocketEnabled = false,
  userId = 'synthetic-user'
): Promise<T> {
  const { adapter } = await createCliStreamsTransport({
    webSocketEnabled,
    userId,
    content: { mode: 'plaintext' },
    incompleteRecoveryStore: createCliIncompleteRecoveryStore(
      cliProcess.store,
      cliProcess.documentRemoteCursorStore instanceof ProcessDocumentRemoteCursorStore
        ? 'process'
        : 'shared-durable'
    ),
    workspaceId,
    tokenProvider: { ...tokenProvider, getGatewayBaseUrl: () => baseUrl },
    repo: cliProcess.repo,
    documentRemoteCursorStore: cliProcess.documentRemoteCursorStore,
    logger: silentLogger,
  });
  try {
    return await run(adapter);
  } finally {
    await adapter.close();
  }
}

const syncMeta = (cliProcess: CliProcess) =>
  withTransport(cliProcess, (adapter) => adapter.syncMeta(cliProcess.repo.getMeta()));

const syncDoc = (cliProcess: CliProcess, docId: string, doc: LoroDoc) =>
  withTransport(cliProcess, (adapter) => adapter.syncDoc(docId, doc));

beforeEach(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lody-replica-checkpoints-'));
  process.env.LODY_DATA_DIR = dataDir;
});

afterEach(async () => {
  for (const cliProcess of [...openProcesses]) await closeCliProcess(cliProcess);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  if (originalDataDir === undefined) delete process.env.LODY_DATA_DIR;
  else process.env.LODY_DATA_DIR = originalDataDir;
  await fs.rm(dataDir, { recursive: true, force: true });
});

function enableTestStreamsAttribution() {
  vi.stubEnv('LODY_PLATFORM', 'cloud');
  vi.stubEnv('DO_NOT_TRACK', '0');
  vi.stubEnv('LODY_DISABLE_USAGE_SHARING', 'false');
  expect(getLodyDataDir('cloud')).toBe(path.resolve(dataDir));
  writeUsageSharing(true);
}

const launchReader = (docId: string, mode: string) =>
  runCommandTextLegacy({
    command: process.execPath,
    args: [
      '--import',
      'tsx',
      'tests/fixtures/cold-doc-reader.ts',
      dataDir,
      mode,
      workspaceId,
      docId,
      String(Date.now()),
    ],
    cwd: path.resolve(import.meta.dirname, '..'),
    env: { ...process.env, HOME: dataDir, LODY_DATA_DIR: dataDir },
    check: 'none',
    timeout: '45 seconds',
  });

describe('CLI Streams checkpoints are bound to the replica that loaded them', () => {
  it('shares one bootstrap across five cold Node processes and reopens at the saved offset', async () => {
    const docId = 'session-parallel';
    const count = 5;
    await fs.mkdir(path.join(dataDir, 'ready'));
    const crashed = await launchReader(docId, 'crash');
    expect(crashed.code, crashed.stderr).toBe(27);
    const outputs = await Promise.all(
      Array.from({ length: count }, async () => {
        const result = await launchReader(docId, String(count));
        expect(result.code, result.stderr).toBe(0);
        return JSON.parse(result.stdout.trim()) as {
          pid: number;
          bootstraps: number;
          resumed: boolean;
          text: string;
        };
      })
    );
    expect(new Set(outputs.map((r) => r.pid)).size).toBe(count);
    expect(outputs.map((r) => r.text)).toEqual(Array(count).fill('covered'));
    expect(outputs.reduce((sum, r) => sum + r.bootstraps, 0)).toBe(1);
    expect(outputs.filter((r) => r.bootstraps === 0 && r.resumed)).toHaveLength(4);
    const next = await openCliProcess('process');
    const server = createStreamsServer(new Uint8Array());
    const doc = (await next.repo.openPersistedDoc(docId)).doc;
    expect(doc.getText('t').toString()).toBe('covered');
    expect((await syncDoc(next, docId, doc)).ok).toBe(true);
    expect(server.bootstraps()).toBe(0);
    expect(next.store.sqliteStore.db.prepare('SELECT * FROM remote_cursors').all()).toEqual([]);
  }, 60_000);

  it('still synchronizes independently when the lock directory is unavailable', async () => {
    const id = 'session-no-lock';
    const cli = await openCliProcess('process');
    await fs.writeFile(path.join(cli.store.baseDir, 'command-reads'), 'not a directory');
    const remote = new LoroDoc();
    remote.getText('t').insert(0, 'complete');
    createStreamsServer(remote.export({ mode: 'snapshot' }));
    remote.free();
    const doc = (await cli.repo.openPersistedDoc(id)).doc;
    expect((await syncDoc(cli, id, doc)).ok).toBe(true);
    expect(doc.getText('t').toString()).toBe('complete');
  });

  it('does not adopt another account’s cold result into a pre-opened empty replica', async () => {
    const id = 'session-separate';
    const first = await openCliProcess('process');
    const other = await openCliProcess('process');
    const empty = (await other.repo.openPersistedDoc(id)).doc;
    const remote = new LoroDoc();
    remote.getText('t').insert(0, 'first');
    const server = createStreamsServer(remote.export({ mode: 'snapshot' }));
    remote.free();
    expect((await syncDoc(first, id, (await first.repo.openPersistedDoc(id)).doc)).ok).toBe(true);
    expect(server.bootstraps()).toBe(1);
    const denied = createStreamsServer(new Uint8Array(), () => new Response(null, { status: 403 }));
    const result = await withTransport(
      other,
      (adapter) => adapter.syncDoc(id, empty),
      gatewayBaseUrl,
      false,
      'other-user'
    );
    expect(result.ok).toBe(false);
    expect(denied.bootstraps()).toBe(1);
    expect(empty.getText('t').toString()).toBe('');
  });

  it.each(['slow', 'stalled', 'trickle', 'fixed'])(
    'bounds a %s command bootstrap and reopens safely',
    async (mode) => {
      enableTestStreamsAttribution();
      const docId = 'session-read';
      const remote = new LoroDoc();
      remote.getText('t').insert(0, 'complete');
      const snapshot = remote.export({ mode: 'snapshot' });
      remote.free();
      const payload = Buffer.concat([
        Buffer.from('--cp\r\nContent-Type: application/octet-stream\r\n\r\n'),
        snapshot,
        Buffer.from('\r\n--cp--\r\n'),
      ]);
      const start = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
      const cancelled = Promise.withResolvers<void>();
      let signal: AbortSignal | null | undefined;
      let headers = new Headers();
      // Recovery may also bootstrap the workspace Meta room. Only the target
      // document owns this deadline, body and retry count.
      const target = `/${encodeURIComponent(getLoroStreamIdForDocId(workspaceId, docId))}/bootstrap`;
      let attempts = 0;
      createStreamsServer(snapshot, (url, _, init) => {
        if (!url.pathname.endsWith(target)) return;
        if (++attempts > 1) return;
        signal = init?.signal;
        headers = new Headers(init?.headers);
        return new Response(
          new ReadableStream<Uint8Array>({
            start: (c) => start.resolve(c),
            cancel: () => cancelled.resolve(),
          }),
          {
            headers: {
              'Content-Type': 'multipart/mixed; boundary=cp',
              'Stream-Snapshot-Offset': tail100,
              'Stream-Next-Offset': tail100,
              'Stream-Up-To-Date': 'true',
            },
          }
        );
      });
      vi.stubGlobal(
        'fetch',
        getCliHttpFetch({ env: { LODY_HTTP_TRANSPORT: 'node' }, logger: silentLogger })
      );
      const cli = await openCliProcess('process');
      const manager = new LoroDocumentManager({
        workspaceId,
        userId: 'synthetic-user',
        logger: silentLogger,
        metaSub: null,
        repo: cli.repo,
        sqliteRepoStore: cli.store,
        documentRemoteCursorStore: cli.documentRemoteCursorStore,
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        await withTransport(cli, async (adapter) => {
          await cli.repo.addTransport('streams', adapter, { ephemeral: false });
          const sync = manager.syncDocOrThrow(docId, mode === 'fixed' ? { timeoutMs: 45_000 } : {});
          const outcome =
            mode === 'slow'
              ? expect(sync).resolves.toBeUndefined()
              : expect(sync).rejects.toThrow('Timeout waiting for document sync');
          const controller = await start.promise;
          expect(headers.get('user-agent')).toContain('(oneshot)');
          expect(headers.get('X-Loro-Client')).toContain('runtime=oneshot');
          expect(headers.get('X-Loro-Context')).toContain('phase=bootstrap');
          expect(headers.get('X-Loro-Context')).toContain('cursor=empty_store');
          const chunks = mode === 'trickle' ? 12 : 2;
          for (let i = 0; i < chunks; i++) {
            await vi.advanceTimersByTimeAsync(19_000);
            controller.enqueue(payload.subarray(i, i + 1));
          }
          if (mode === 'slow') {
            controller.enqueue(payload.subarray(chunks));
            controller.close();
          } else {
            await vi.advanceTimersByTimeAsync(
              mode === 'trickle' ? 12_000 : mode === 'fixed' ? 7_000 : 30_000
            );
            expect(signal?.aborted).toBe(true);
            await cancelled.promise;
          }
          await outcome;
          await cli.repo.removeTransport('streams');
        });
      } finally {
        vi.useRealTimers();
        openProcesses.delete(cli);
        await manager.cleanUp({ fast: true, preserveSessionStatus: true });
      }
      const reopened = await openCliProcess('process');
      const doc = (await reopened.repo.openPersistedDoc(docId)).doc;
      expect(doc.getText('t').toString()).toBe(mode === 'slow' ? 'complete' : '');
      expect((await syncDoc(reopened, docId, doc)).ok).toBe(true);
      expect(doc.getText('t').toString()).toBe('complete');
      expect(attempts).toBe(mode === 'slow' ? 1 : 2);
      expect(await fs.readdir(path.join(cli.store.baseDir, 'command-reads'))).toEqual([]);
    }
  );

  it('repairs only an unchanged uncovered process row at the same offset', async () => {
    const id = 'session-repair';
    const remote = new LoroDoc();
    remote.setPeerId('1');
    remote.getText('t').insert(0, 'a');
    const server = createStreamsServer(remote.export({ mode: 'snapshot' }));
    remote.free();
    const first = await openCliProcess('process');
    expect((await syncDoc(first, id, (await first.repo.openPersistedDoc(id)).doc)).ok).toBe(true);
    const db = first.store.sqliteStore.db;
    db.exec('ALTER TABLE cli_process_doc_cursors DROP COLUMN cold_reader');
    db.prepare('UPDATE cli_process_doc_cursors SET server_lower_bound_version = ?').run('{"99":1}');
    const stale = await openCliProcess('process');
    const staleDoc = (await stale.repo.openPersistedDoc(id)).doc;
    db.prepare('UPDATE cli_process_doc_cursors SET server_lower_bound_version = ?').run('{"98":1}');
    expect((await syncDoc(stale, id, staleDoc)).ok).toBe(true);
    const row = () =>
      db.prepare('SELECT server_lower_bound_version AS vv FROM cli_process_doc_cursors').get();
    expect(row()).toEqual({ vv: '{"98":1}' });
    const repair = await openCliProcess('process');
    expect((await syncDoc(repair, id, (await repair.repo.openPersistedDoc(id)).doc)).ok).toBe(true);
    expect(row()).toEqual({ vv: '{"1":1}' });
    await closeCliProcess(repair);
    const next = await openCliProcess('process');
    expect((await syncDoc(next, id, (await next.repo.openPersistedDoc(id)).doc)).ok).toBe(true);
    expect(server.bootstraps()).toBe(3);
  });

  it('backs off unchanged pending updates across command restarts and recovers the missing prefix', async () => {
    enableTestStreamsAttribution();
    const id = 'session-missing';
    const base = new LoroDoc();
    base.getText('t').insert(0, 'base');
    const contexts: (string | null)[] = [];
    const server = createStreamsServer(base.export({ mode: 'snapshot' }), (url, _, init) => {
      if (url.pathname.endsWith('/bootstrap'))
        contexts.push(new Headers(init?.headers).get('X-Loro-Context'));
      return undefined;
    });
    const seed = await openCliProcess('process');
    const doc = (await seed.repo.openPersistedDoc(id)).doc;
    expect((await syncDoc(seed, id, doc)).ok).toBe(true);
    const author = new LoroDoc();
    author.getText('more').insert(0, 'a');
    author.commit();
    const from = author.version();
    author.getText('more').push('b');
    author.commit();
    doc.import(author.export({ mode: 'update', from }));
    await seed.repo.flush();
    await closeCliProcess(seed);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      for (let i = 0; i < 3; i++) {
        const cli = await openCliProcess('process');
        const loaded = (await cli.repo.openPersistedDoc(id)).doc;
        expect(loaded.exportPendingUpdates()?.length).toBeGreaterThan(0);
        const result = await syncDoc(cli, id, loaded);
        expect(result.error?.streamsCode).toBe('apply_incomplete');
        expect(loaded.getText('more').toString()).toBe('');
        await closeCliProcess(cli);
      }
      expect(server.bootstraps()).toBe(2);
      expect(contexts[1]).toContain('cursor=pending');
      const retry = await launchReader(id, 'pending');
      expect(retry.code, retry.stderr).toBe(0);
      expect(JSON.parse(retry.stdout)).toEqual({
        bootstraps: 0,
        code: 'apply_incomplete',
        pending: true,
      });
      vi.setSystemTime(Date.now() + 30_001);
      base.import(author.export({ mode: 'snapshot' }));
      const fixed = createStreamsServer(base.export({ mode: 'snapshot' }));
      const cli = await openCliProcess('process');
      const restored = (await cli.repo.openPersistedDoc(id)).doc;
      expect((await syncDoc(cli, id, restored)).ok).toBe(true);
      expect(fixed.bootstraps()).toBe(1);
      expect(restored.exportPendingUpdates()).toBeUndefined();
      expect(restored.getText('more').toString()).toBe('ab');
    } finally {
      vi.useRealTimers();
      author.free();
      base.free();
    }
  });
  it.each([false, true])(
    'live rooms try the shared WS gateway only when enabled (%s) and still sync over HTTP',
    async (webSocketEnabled) => {
      const liveRead = Promise.withResolvers<void>();
      const server = createStreamsServer(metaSnapshotWithA(), (url) => {
        if (url.searchParams.has('live')) liveRead.resolve();
        return undefined;
      });
      const daemon = await openCliProcess();
      await withTransport(
        daemon,
        async (adapter) => {
          const room = adapter.joinMetaRoom(daemon.repo.getMeta());
          try {
            await room.firstSyncedWithRemote;
            await liveRead.promise;
          } finally {
            room.unsubscribe();
          }
        },
        gatewayBaseUrl,
        webSocketEnabled
      );
      expect(daemon.repo.getMeta().get(keyA)).toBe('A');
      const probes = server.requests.filter((url) => url.pathname === '/ds/ws');
      expect(probes.map((url) => url.origin)).toEqual(
        webSocketEnabled ? [new URL(gatewayBaseUrl).origin] : []
      );
    }
  );

  it.each([false, true])(
    'attaches cloud ephemeral rooms only when enabled (%s)',
    async (attachCloudEphemeralSinks) => {
      const seen = new Set<string>();
      const requested = new Map<string, () => void>();
      const roomsReady = Promise.all(
        ['presence', 'machine-monitor'].map(
          (room) => new Promise<void>((resolve) => requested.set(room, resolve))
        )
      );
      const server = createStreamsServer(metaSnapshotWithA(), (url, method, init) => {
        const ephemeral = url.searchParams.get('ephemeral');
        if (ephemeral) seen.add(ephemeral);
        if (ephemeral && method === 'GET') requested.get(ephemeral)?.();
        if (ephemeral && method === 'GET') {
          let stopped = false;
          let stop = () => {};
          const body = new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('event: bootstrap\ndata: \n\n'));
              stop = () => {
                if (!stopped) {
                  stopped = true;
                  controller.close();
                }
              };
              init?.signal?.addEventListener('abort', stop, { once: true });
            },
            cancel() {
              stopped = true;
              init?.signal?.removeEventListener('abort', stop);
            },
          });
          return new Response(body, {
            headers: { 'Content-Type': 'text/event-stream', 'Stream-SSE-Data-Encoding': 'base64' },
          });
        }
        return undefined;
      });
      const app = makeApplicationRuntime(
        WorkspacePresenceOwnersLive.pipe(
          Layer.provide(presencePlatformLayer(silentLogger, globalThis.fetch))
        ),
        {
          recover: recoverCliPresenceApplicationShutdown,
          project: (cause) => new WorkspacePresenceLegacyFailure(cause),
        }
      );
      bindWorkspacePresenceApplicationLegacy(app);
      const cli = await openCliProcess('process');
      const manager = new LoroDocumentManager({
        repo: cli.repo,
        workspaceId,
        userId: 'synthetic-user',
        logger: silentLogger,
        metaSub: null,
        sqliteRepoStore: cli.store,
        documentRemoteCursorStore: cli.documentRemoteCursorStore,
        attachCloudEphemeralSinks,
        presenceRuntime: await createCliPresenceRuntimeLegacy(workspaceId),
        machineMonitorRuntime: new CliMachineMonitorRuntime({ workspaceId, logger: silentLogger }),
        promptSuggestions: new CliPromptSuggestions(workspaceId, silentLogger),
        streamsTokens: {
          createTokenProvider: () =>
            makeLoroStreamsTokenProvider({
              endpoint: 'https://synthetic.invalid/token',
              workspaceId,
            }).pipe(
              Effect.provideService(
                LoroStreamsTokenPorts,
                makeLoroStreamsTokenWebPorts({
                  credential: Effect.succeed('synthetic'),
                  fetchImpl: async () =>
                    new Response(
                      JSON.stringify({ token: 'synthetic', expiresIn: 900, gatewayBaseUrl })
                    ),
                })
              )
            ),
        },
      });
      vi.useFakeTimers({
        toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
      });
      try {
        const attaching = manager.attachRemoteStreamsTransport();
        await attaching;
        if (attachCloudEphemeralSinks) await roomsReady;
        expect((await syncMeta(cli)).ok).toBe(true);
        expect(cli.repo.getMeta().get(keyA)).toBe('A');
        expect(server.bootstraps()).toBe(1);
        expect(seen.has('presence')).toBe(attachCloudEphemeralSinks);
        expect(seen.has('machine-monitor')).toBe(attachCloudEphemeralSinks);
        if (!attachCloudEphemeralSinks) expect([...seen]).toEqual([]);
        await manager.detachRemoteStreamsTransport();
        await manager.detachRemoteStreamsTransport();
      } finally {
        openProcesses.delete(cli);
        vi.useRealTimers();
        await manager.cleanUp({ fast: true });
        await app.closeLegacy();
      }
    }
  );

  it.each(['import', 'importBatch'] as const)(
    'preserves pending-only %s updates across a SQLite restart',
    async (method) => {
      const remote = new LoroDoc();
      remote.setPeerId(1n);
      remote.getText('t').insert(0, 'base|');
      const snapshot = remote.export({ mode: 'snapshot' });
      const beforeA = remote.oplogVersion();
      remote.getText('t').push('A');
      const updateA = remote.export({ mode: 'update', from: beforeA });
      const beforeB = remote.oplogVersion();
      remote.getText('t').push('B');
      const updateB = remote.export({ mode: 'update', from: beforeB });

      const daemon = await openCliProcess();
      const docId = `session-pending-${method}`;
      const doc = (await daemon.repo.openPersistedDoc(docId)).doc;
      doc.import(snapshot);
      await daemon.repo.flush();
      const applied = doc.oplogVersion().encode();

      const imported = method === 'import' ? doc.import(updateB) : doc.importBatch([updateB]);
      // B has been received, but cannot emit an applied change before A arrives.
      expect(imported.success.size).toBe(0);
      expect(imported.pending?.size).toBeGreaterThan(0);
      expect(doc.getText('t').toString()).toBe('base|');
      expect(doc.oplogVersion().encode()).toEqual(applied);
      await daemon.repo.flush();
      await closeCliProcess(daemon);

      const restarted = await openCliProcess();
      const restored = (await restarted.repo.openPersistedDoc(docId)).doc;
      expect(restored.getText('t').toString()).toBe('base|');
      expect(restored.oplogVersion().encode()).toEqual(applied);
      restored.import(updateA);
      expect(restored.getText('t').toString()).toBe('base|AB');
      expect(restored.oplogVersion().encode()).toEqual(remote.oplogVersion().encode());
      await restarted.repo.flush();
      await closeCliProcess(restarted);

      const reopened = await openCliProcess();
      const complete = (await reopened.repo.openPersistedDoc(docId)).doc;
      expect(complete.getText('t').toString()).toBe('base|AB');
      expect(complete.oplogVersion().encode()).toEqual(remote.oplogVersion().encode());
    }
  );

  it('recognizes remote catalog history only after real Streams persistence, across restart and purge', async () => {
    const daemon = await openCliProcess();
    const docId = getWorkspaceFlockDocId(workspaceId);
    const local = await daemon.repo.openFlockDoc(docId);
    local.flock.set(['project', 'locally-authored'], 'local');
    await daemon.repo.flush();
    expect(hasPersistedCatalogRemoteState(daemon.store.dbPath, docId)).toBe(false);
    expect(hasPersistedCatalogRemoteState(daemon.store.dbPath, undefined)).toBe(false);
    const remote = new Flock('remote');
    remote.set(['project', 'remote-project'], 'remote');
    createStreamsServer(remote.exportFile());
    expect(
      (await withTransport(daemon, (adapter) => adapter.syncFlockDoc(docId, local.flock))).ok
    ).toBe(true);
    expect(local.flock.get(['project', 'remote-project'])).toBe('remote');
    expect(hasPersistedCatalogRemoteState(daemon.store.dbPath, docId)).toBe(true);
    createStreamsServer(metaSnapshotWithA());
    expect((await syncMeta(daemon)).ok).toBe(true);
    expect(hasPersistedCatalogRemoteState(daemon.store.dbPath, undefined)).toBe(true);
    await closeCliProcess(daemon);
    const restarted = await openCliProcess();
    expect(hasPersistedCatalogRemoteState(restarted.store.dbPath, docId)).toBe(true);
    expect(hasPersistedCatalogRemoteState(restarted.store.dbPath, undefined)).toBe(true);
    await restarted.store.storageAdapter.deleteFlockDoc?.(docId);
    expect(hasPersistedCatalogRemoteState(restarted.store.dbPath, docId)).toBe(false);
  });

  it('bootstraps a process that hydrated before another process advanced the shared file', async () => {
    const server = createStreamsServer(metaSnapshotWithA());
    // The one-shot command opens first, while the file is still empty.
    const oneShot = await openCliProcess('process');
    const daemon = await openCliProcess('shared-durable');

    expect((await syncMeta(daemon)).ok).toBe(true);
    expect(daemon.repo.getMeta().get(keyA)).toBe('A');
    expect(server.bootstraps()).toBe(1);

    // The file now holds A and the daemon's offset-100 checkpoint, but the
    // one-shot replica never loaded A: resuming at 100 would skip it forever.
    expect((await syncMeta(oneShot)).ok).toBe(true);
    expect(oneShot.repo.getMeta().get(keyA)).toBe('A');
    expect(server.bootstraps()).toBe(2);

    // Meta progress lives with the replica checkpoints, not in the shared
    // LoroDoc cursor table.
    const metaStreamSuffix = `/${encodeURIComponent(getLoroMetaStreamId(workspaceId))}`;
    const sharedRows = oneShot.store.sqliteStore.db
      .prepare('SELECT stream_url FROM remote_cursors')
      .all() as Array<{ stream_url: string }>;
    expect(sharedRows.filter((row) => row.stream_url.endsWith(metaStreamSuffix))).toEqual([]);
  });

  it('bootstraps a doc a one-shot command loaded before the daemon advanced it', async () => {
    const docId = 'session-one-shot';
    const remote = new LoroDoc();
    remote.getText('t').insert(0, 'A');
    const server = createStreamsServer(remote.export({ mode: 'snapshot' }));
    // The one-shot command opens the session doc first, while it is still empty.
    const oneShot = await openCliProcess('process');
    const oneShotDoc = (await oneShot.repo.openPersistedDoc(docId)).doc;
    const daemon = await openCliProcess('shared-durable');
    const daemonDoc = (await daemon.repo.openPersistedDoc(docId)).doc;

    expect((await syncDoc(daemon, docId, daemonDoc)).ok).toBe(true);
    expect(daemonDoc.getText('t').toString()).toBe('A');
    expect(server.bootstraps()).toBe(1);

    // The shared file now holds A and the daemon's offset-100 doc cursor; the
    // one-shot replica never loaded A and must not resume at that tail.
    expect((await syncDoc(oneShot, docId, oneShotDoc)).ok).toBe(true);
    expect(oneShotDoc.getText('t').toString()).toBe('A');
    expect(server.bootstraps()).toBe(2);
  });

  it.each(['meta', 'flock'] as const)(
    'resumes %s across gateway aliases without bootstrap',
    async (kind) => {
      const server = createStreamsServer(metaSnapshotWithA());
      const id = 'named-flock';
      const first = await openCliProcess();
      const sync = async (cli: CliProcess, baseUrl: string) => {
        const flock =
          kind === 'meta' ? cli.repo.getMeta() : (await cli.repo.openFlockDoc(id)).flock;
        const result = await withTransport(
          cli,
          (adapter) =>
            kind === 'meta' ? adapter.syncMeta(flock) : adapter.syncFlockDoc(id, flock),
          baseUrl
        );
        expect(result.ok).toBe(true);
        expect(flock.get(keyA)).toBe('A');
      };
      await sync(first, LEGACY_LORO_STREAMS_BASE_URL);
      await first.repo.flush();
      await closeCliProcess(first);
      expect(server.bootstraps()).toBe(1);
      const next = await openCliProcess();
      await sync(next, DEFAULT_LORO_STREAMS_BASE_URL);
      expect(server.bootstraps()).toBe(1);
    }
  );

  it('freezes a process cursor with document load before another connection advances it', async () => {
    const id = 'session-atomic';
    const remote = new LoroDoc();
    remote.getText('t').insert(0, 'cached');
    const server = createStreamsServer(remote.export({ mode: 'snapshot' }));
    const daemon = await openCliProcess();
    const doc = (await daemon.repo.openPersistedDoc(id)).doc;
    expect((await syncDoc(daemon, id, doc)).ok).toBe(true);
    const oneShot = await openCliProcess('process');
    const loaded = (await oneShot.repo.openPersistedDoc(id)).doc;
    const row = daemon.store.sqliteStore.db
      .prepare('SELECT stream_url FROM remote_cursors')
      .get() as { stream_url: string };
    const original = await daemon.documentRemoteCursorStore.load(row.stream_url);
    if (!original) throw new Error('missing cursor');
    await daemon.documentRemoteCursorStore.save({ ...original, nextOffset: '200' });
    const before = daemon.store.sqliteStore.db.prepare('SELECT * FROM remote_cursors').all();
    server.requests.length = 0;
    expect((await syncDoc(oneShot, id, loaded)).ok).toBe(true);
    expect(server.bootstraps()).toBe(0);
    expect(server.requests.some((url) => url.searchParams.get('offset') === tail100)).toBe(true);
    expect(daemon.store.sqliteStore.db.prepare('SELECT * FROM remote_cursors').all()).toEqual(
      before
    );
  });

  it('uses only HEAD after a daemon persists an unchanged incomplete tail', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const author = new LoroDoc();
    author.getText('t').insert(0, 'prefix');
    author.commit();
    const from = author.version();
    author.getText('t').push('|tail');
    author.commit();
    const dependent = author.export({ mode: 'update', from });
    const frame = new Uint8Array(4 + dependent.byteLength);
    new DataView(frame.buffer).setUint32(0, dependent.byteLength);
    frame.set(dependent, 4);
    const methods: string[] = [];
    const server = createStreamsServer(new Uint8Array(), (url, method) => {
      methods.push(method);
      if (method === 'HEAD')
        return new Response(null, {
          headers: {
            'Stream-Next-Offset': tail100,
            'Stream-Snapshot-Offset': '-1',
            'Content-Type': 'application/octet-stream',
          },
        });
      if (url.pathname.endsWith('/bootstrap'))
        return new Response(
          '--cp\r\nContent-Type: application/octet-stream\r\n\r\n\r\n--cp--\r\n',
          {
            headers: {
              'Content-Type': 'multipart/mixed; boundary=cp',
              'Stream-Snapshot-Offset': '-1',
              'Stream-Next-Offset': '-1',
              'Stream-Up-To-Date': 'false',
            },
          }
        );
      return new Response(toArrayBuffer(frame), {
        headers: {
          'Content-Type': 'application/octet-stream',
          'Stream-Next-Offset': tail100,
          'Stream-Up-To-Date': 'true',
        },
      });
    });
    const daemon = await openCliProcess();
    const id = 'incomplete';
    const doc = (await daemon.repo.openPersistedDoc(id)).doc;
    const url = `${gatewayBaseUrl}/ds/lody/${getLoroStreamIdForDocId(workspaceId, id)}`;
    const records = createCliIncompleteRecoveryStore(daemon.store, 'shared-durable');
    await withTransport(daemon, async (adapter) => {
      const live = adapter.joinDocRoom(id, doc);
      void live.firstSyncedWithRemote.catch(() => {});
      try {
        await vi.waitFor(async () => expect(await records.load(url)).not.toBeNull(), {
          interval: 0,
        });
      } finally {
        live.unsubscribe();
      }
    });
    await closeCliProcess(daemon);
    const restarted = await openCliProcess('process');
    const loaded = (await restarted.repo.openPersistedDoc(id)).doc;
    methods.length = 0;
    const before = server.bootstraps();
    expect((await syncDoc(restarted, id, loaded)).ok).toBe(false);
    expect(methods).toEqual(['HEAD']);
    expect(server.bootstraps()).toBe(before);
    expect(loaded.getText('t').toString()).toBe('');
    author.free();
  });

  it('shares recovery metadata across connections while command writes remain private', async () => {
    const daemon = await openCliProcess();
    const url = `${LEGACY_LORO_STREAMS_BASE_URL}/ds/lody/recovery`;
    const alias = `${DEFAULT_LORO_STREAMS_BASE_URL}/ds/lody/recovery`;
    const record = {
      streamUrl: url,
      observedTailOffset: tail100,
      observedSnapshotOffset: null,
      attempts: 1,
      updatedAtMs: 0,
    };
    await createCliIncompleteRecoveryStore(daemon.store, 'shared-durable').save(record);
    const command = await openCliProcess('process');
    const privateStore = createCliIncompleteRecoveryStore(command.store, 'process');
    expect(await privateStore.load(alias)).toEqual({ ...record, streamUrl: alias });
    await privateStore.save({ ...record, observedTailOffset: '200' });
    await privateStore.delete?.(alias);
    expect(await privateStore.load(url)).toBeNull();
    const restarted = createCliIncompleteRecoveryStore(command.store, 'shared-durable');
    expect(await restarted.load(alias)).toEqual({ ...record, streamUrl: alias });
    await restarted.delete?.(alias);
    expect(await createCliIncompleteRecoveryStore(daemon.store, 'process').load(url)).toBeNull();
  });

  it('seeds a covered large session from SQLite without bootstrap or shared cursor writes', async () => {
    const docId = 'session-covered';
    const remote = new LoroDoc();
    remote.setPeerId('1');
    const body = 'synthetic history|'.repeat(100_000);
    remote.getText('t').insert(0, body);
    const server = createStreamsServer(remote.export({ mode: 'snapshot' }));
    const daemon = await openCliProcess('shared-durable');
    const daemonDoc = (await daemon.repo.openPersistedDoc(docId)).doc;
    expect((await syncDoc(daemon, docId, daemonDoc)).ok).toBe(true);
    const rows = () => daemon.store.sqliteStore.db.prepare('SELECT * FROM remote_cursors').all();
    const before = rows();
    expect(before).toHaveLength(1);

    const oneShot = await openCliProcess('process');
    const doc = (await oneShot.repo.openPersistedDoc(docId)).doc;
    expect(doc.getText('t').toString()).toBe(body);
    server.requests.length = 0;
    expect((await syncDoc(oneShot, docId, doc)).ok).toBe(true);
    expect(server.bootstraps()).toBe(0);
    expect(server.requests.some((url) => url.searchParams.get('offset') === tail100)).toBe(true);
    expect(doc.oplogVersion().toJSON()).toEqual(remote.oplogVersion().toJSON());
    expect(rows()).toEqual(before);

    const cursorRow = before[0] as { stream_url: string };
    const cursor = await oneShot.documentRemoteCursorStore.load(cursorRow.stream_url);
    expect(cursor).not.toBeNull();
    if (!cursor) throw new Error('missing covered cursor');
    await oneShot.documentRemoteCursorStore.save({ ...cursor, nextOffset: '200' });
    expect((await oneShot.documentRemoteCursorStore.load(cursor.streamUrl))?.nextOffset).toBe(
      '200'
    );
    await oneShot.documentRemoteCursorStore.delete?.(cursor.streamUrl);
    expect(await oneShot.documentRemoteCursorStore.load(cursor.streamUrl)).toBeNull();
    expect(rows()).toEqual(before);
  });

  it.each([{}, { '1': 'invalid' }, { '1': -1 }])(
    'bootstraps instead of seeding an invalid cursor version %j',
    async (serverLowerBoundVersion) => {
      const docId = 'session-invalid-seed';
      const remote = new LoroDoc();
      remote.setPeerId('1');
      remote.getText('t').insert(0, 'complete history');
      const server = createStreamsServer(remote.export({ mode: 'snapshot' }));
      const daemon = await openCliProcess();
      const doc = (await daemon.repo.openPersistedDoc(docId)).doc;
      expect((await syncDoc(daemon, docId, doc)).ok).toBe(true);
      const rows = daemon.store.sqliteStore.db
        .prepare('SELECT stream_url FROM remote_cursors')
        .all() as Array<{ stream_url: string }>;
      const streamUrl = rows[0]?.stream_url;
      if (!streamUrl) throw new Error('missing daemon cursor');
      const cursor = await daemon.documentRemoteCursorStore.load(streamUrl);
      if (!cursor) throw new Error('missing daemon cursor');
      const invalid = { ...cursor, serverLowerBoundVersion };
      await daemon.documentRemoteCursorStore.save(invalid);
      const oneShot = await openCliProcess('process');
      const restored = (await oneShot.repo.openPersistedDoc(docId)).doc;
      expect((await syncDoc(oneShot, docId, restored)).ok).toBe(true);
      expect(server.bootstraps()).toBe(2);
      expect(restored.getText('t').toString()).toBe('complete history');
      expect(await daemon.documentRemoteCursorStore.load(streamUrl)).toEqual(invalid);
    }
  );

  it('does not repair a corrupt daemon cursor row while bootstrapping a command', async () => {
    const docId = 'session-corrupt-cursor';
    const remote = new LoroDoc();
    remote.getText('t').insert(0, 'complete history');
    const server = createStreamsServer(remote.export({ mode: 'snapshot' }));
    const daemon = await openCliProcess();
    expect((await syncDoc(daemon, docId, (await daemon.repo.openPersistedDoc(docId)).doc)).ok).toBe(
      true
    );
    daemon.store.sqliteStore.db
      .prepare('UPDATE remote_cursors SET server_lower_bound_version = ?')
      .run('invalid json');
    const rows = () => daemon.store.sqliteStore.db.prepare('SELECT * FROM remote_cursors').all();
    const before = rows();
    const oneShot = await openCliProcess('process');
    const doc = (await oneShot.repo.openPersistedDoc(docId)).doc;
    expect((await syncDoc(oneShot, docId, doc)).ok).toBe(true);
    expect(server.bootstraps()).toBe(2);
    expect(doc.getText('t').toString()).toBe('complete history');
    expect(rows()).toEqual(before);
  });

  it('bootstraps a pending-only replica and restores its missing causal prefix without writing shared cursors', async () => {
    const docId = 'session-pending-seed';
    const remote = new LoroDoc();
    remote.setPeerId('1');
    remote.getText('t').insert(0, 'A');
    remote.commit();
    const beforeU2 = remote.oplogVersion();
    remote.getText('t').push('B');
    remote.commit();
    const u2 = remote.export({ mode: 'update', from: beforeU2 });
    const oneShot = await openCliProcess('process');
    const oldDoc = (await oneShot.repo.openPersistedDoc(docId)).doc;
    expect(oldDoc.import(u2).pending?.size).toBeGreaterThan(0);
    // Pinned Loro 1.17.0 retains pending separately from both version vectors.
    expect([...oldDoc.oplogVersion().toJSON()]).toEqual([]);
    expect([...oldDoc.version().toJSON()]).toEqual([]);
    expect(oldDoc.exportPendingUpdates()?.byteLength).toBeGreaterThan(0);

    createStreamsServer(remote.export({ mode: 'snapshot' }));
    const daemon = await openCliProcess();
    expect((await syncDoc(daemon, docId, (await daemon.repo.openPersistedDoc(docId)).doc)).ok).toBe(
      true
    );
    const rows = () => daemon.store.sqliteStore.db.prepare('SELECT * FROM remote_cursors').all();
    const before = rows();
    const row = before[0] as { stream_url: string };
    expect(
      (await daemon.documentRemoteCursorStore.load(row.stream_url))?.serverLowerBoundVersion
    ).toEqual({ '1': 2 });
    const recovery = createStreamsServer(remote.export({ mode: 'snapshot' }));
    expect((await syncDoc(oneShot, docId, oldDoc)).ok).toBe(true);
    expect(recovery.bootstraps()).toBe(1);
    expect(oldDoc.getText('t').toString()).toBe('AB');
    expect(oldDoc.version().toJSON()).toEqual(remote.version().toJSON());
    expect(oldDoc.exportPendingUpdates()).toBeUndefined();
    expect(rows()).toEqual(before);
  });

  it.each(['pending', 'detached'] as const)(
    'refuses a seed for a %s replica even when its oplog covers the cursor',
    async (state) => {
      const docId = 'session-applied-seed';
      const remote = new LoroDoc();
      remote.setPeerId('1');
      remote.getText('t').insert(0, 'A');
      remote.commit();
      const prefix = remote.frontiers();
      remote.getText('t').push('B');
      remote.commit();
      createStreamsServer(remote.export({ mode: 'snapshot' }));
      const daemon = await openCliProcess();
      expect(
        (await syncDoc(daemon, docId, (await daemon.repo.openPersistedDoc(docId)).doc)).ok
      ).toBe(true);
      const rows = () => daemon.store.sqliteStore.db.prepare('SELECT * FROM remote_cursors').all();
      const before = rows();
      const row = before[0] as { stream_url: string };
      const oneShot = await openCliProcess('process');
      const doc = (await oneShot.repo.openPersistedDoc(docId)).doc;
      if (state === 'pending') {
        remote.getText('t').push('C');
        remote.commit();
        const beforeD = remote.oplogVersion();
        remote.getText('t').push('D');
        remote.commit();
        expect(
          doc.import(remote.export({ mode: 'update', from: beforeD })).pending?.size
        ).toBeGreaterThan(0);
        expect([...doc.version().toJSON()]).toEqual([['1', 2]]);
        expect(doc.exportPendingUpdates()?.byteLength).toBeGreaterThan(0);
      } else {
        doc.checkout(prefix);
        expect([...doc.version().toJSON()]).toEqual([['1', 1]]);
      }
      expect([...doc.oplogVersion().toJSON()]).toEqual([['1', 2]]);
      const cursors = oneShot.documentRemoteCursorStore;
      if (!(cursors instanceof ProcessDocumentRemoteCursorStore))
        throw new Error('missing process cursor store');
      cursors.bindDocument(getLoroStreamIdForDocId(workspaceId, docId), doc);
      expect(await cursors.load(row.stream_url)).toBeNull();
      expect(rows()).toEqual(before);
      if (state === 'detached') doc.attach();
    }
  );

  it('rejects a future peer even when every other peer clock is covered', async () => {
    const docId = 'session-future-peer';
    const remote = new LoroDoc();
    remote.setPeerId('1');
    remote.getText('t').insert(0, 'base|');
    const server = createStreamsServer(remote.export({ mode: 'snapshot' }));
    const daemon = await openCliProcess();
    const daemonDoc = (await daemon.repo.openPersistedDoc(docId)).doc;
    expect((await syncDoc(daemon, docId, daemonDoc)).ok).toBe(true);
    remote.setPeerId('2');
    remote.getText('t').push('new peer');
    const rows = daemon.store.sqliteStore.db
      .prepare('SELECT stream_url FROM remote_cursors')
      .all() as Array<{ stream_url: string }>;
    const streamUrl = rows[0]?.stream_url;
    if (!streamUrl) throw new Error('missing daemon cursor');
    const cursor = await daemon.documentRemoteCursorStore.load(streamUrl);
    if (!cursor) throw new Error('missing daemon cursor');
    // Capture a cursor with an uncovered peer alongside the older durable doc.
    await daemon.documentRemoteCursorStore.save({
      ...cursor,
      serverLowerBoundVersion: Object.fromEntries(remote.version().toJSON()),
    });
    const future = await daemon.documentRemoteCursorStore.load(streamUrl);
    const oneShot = await openCliProcess('process');
    const oldDoc = (await oneShot.repo.openPersistedDoc(docId)).doc;
    expect(oldDoc.getText('t').toString()).toBe('base|');
    const recovery = createStreamsServer(remote.export({ mode: 'snapshot' }));
    expect((await syncDoc(oneShot, docId, oldDoc)).ok).toBe(true);
    expect(recovery.bootstraps()).toBe(1);
    expect(oldDoc.getText('t').toString()).toBe('base|new peer');
    expect(oldDoc.oplogVersion().toJSON()).toEqual(remote.oplogVersion().toJSON());
    expect(await daemon.documentRemoteCursorStore.load(streamUrl)).toEqual(future);
    expect(server.bootstraps()).toBe(1);
  });

  it('does not advance the checkpoint past data that failed to persist before a crash', async () => {
    const server = createStreamsServer(metaSnapshotWithA());
    const daemon = await openCliProcess();
    const storage = daemon.store.storageAdapter;
    const diskFull = () => new Error('SQLITE_FULL: database or disk is full');
    const save = storage.save.bind(storage);
    storage.save = async (payload) => {
      if (payload.type === 'meta-update') throw diskFull();
      await save(payload);
    };
    // loro-repo commits metadata through the atomic `saveMany` when the adapter has it.
    const saveMany = storage.saveMany?.bind(storage);
    expect(saveMany).toBeDefined();
    storage.saveMany = async (payloads) => {
      if (payloads.some((payload) => payload.type === 'meta-update')) throw diskFull();
      await saveMany?.(payloads);
    };

    const result = await syncMeta(daemon).catch((error: unknown) => ({ ok: false, error }));
    expect(result.ok).toBe(false);
    expect(daemon.repo.getMeta().get(keyA)).toBe('A');

    // Crash: the process dies without the shutdown flush.
    openProcesses.delete(daemon);
    daemon.store.sqliteStore.close();

    const restarted = await openCliProcess();
    expect(restarted.repo.getMeta().get(keyA)).toBeUndefined();
    expect((await syncMeta(restarted)).ok).toBe(true);
    expect(restarted.repo.getMeta().get(keyA)).toBe('A');
    expect(server.bootstraps()).toBe(2);
  });

  it('resumes from its own durable checkpoint after a restart instead of bootstrapping again', async () => {
    const server = createStreamsServer(metaSnapshotWithA());
    const daemon = await openCliProcess();
    expect((await syncMeta(daemon)).ok).toBe(true);
    await closeCliProcess(daemon);

    const restarted = await openCliProcess();
    expect(restarted.repo.getMeta().get(keyA)).toBe('A');
    expect((await syncMeta(restarted)).ok).toBe(true);
    expect(server.bootstraps()).toBe(1);
  });

  it('persists covered one-shot doc cursors without a daemon so consecutive one-shot reads resume incrementally', async () => {
    const docId = 'session-oneshot-resume';
    const tail200 = '00000000000000000200';
    const remote = new LoroDoc();
    remote.setPeerId('1');
    const body = 'synthetic session transcript|'.repeat(10_000);
    remote.getText('t').insert(0, body);
    remote.commit();
    const v1 = remote.oplogVersion();
    const snap1 = remote.export({ mode: 'snapshot' });

    const server1 = createStreamsServer(snap1);
    const first = await openCliProcess('process');
    const firstDoc = (await first.repo.openPersistedDoc(docId)).doc;
    expect(
      (
        await withTransport(
          first,
          (adapter) => adapter.syncDoc(docId, firstDoc),
          LEGACY_LORO_STREAMS_BASE_URL
        )
      ).ok
    ).toBe(true);
    expect(firstDoc.getText('t').toString()).toBe(body);
    expect(server1.bootstraps()).toBe(1);
    expect(first.store.sqliteStore.db.prepare('SELECT * FROM remote_cursors').all()).toEqual([]);
    await closeCliProcess(first);

    remote.getText('t').push('|delta');
    remote.commit();
    const delta = remote.export({ mode: 'update', from: v1 });
    const frame = new Uint8Array(4 + delta.byteLength);
    new DataView(frame.buffer).setUint32(0, delta.byteLength, false);
    frame.set(delta, 4);

    const server2 = createStreamsServer(remote.export({ mode: 'snapshot' }), (url, method) => {
      if (method === 'GET' && !url.pathname.endsWith('/bootstrap')) {
        const offset = url.searchParams.get('offset');
        if (offset === tail100) {
          return new Response(toArrayBuffer(frame), {
            headers: {
              'Content-Type': 'application/octet-stream',
              'Stream-Next-Offset': tail200,
              'Stream-Up-To-Date': 'true',
            },
          });
        }
        if (offset === tail200) {
          return new Response(null, {
            headers: {
              'Content-Type': 'application/octet-stream',
              'Stream-Next-Offset': tail200,
              'Stream-Up-To-Date': 'true',
            },
          });
        }
      }
      return undefined;
    });

    const second = await openCliProcess('process');
    const secondDoc = (await second.repo.openPersistedDoc(docId)).doc;
    expect(secondDoc.getText('t').toString()).toBe(body);
    expect(
      (
        await withTransport(
          second,
          (adapter) => adapter.syncDoc(docId, secondDoc),
          DEFAULT_LORO_STREAMS_BASE_URL
        )
      ).ok
    ).toBe(true);
    expect(server2.bootstraps()).toBe(0);
    expect(server2.requests.some((url) => url.searchParams.get('offset') === tail100)).toBe(true);
    expect(secondDoc.getText('t').toString()).toBe(`${body}|delta`);
    expect(second.store.sqliteStore.db.prepare('SELECT * FROM remote_cursors').all()).toEqual([]);
    await closeCliProcess(second);

    server2.requests.length = 0;
    const third = await openCliProcess('process');
    const thirdDoc = (await third.repo.openPersistedDoc(docId)).doc;
    expect(
      (
        await withTransport(
          third,
          (adapter) => adapter.syncDoc(docId, thirdDoc),
          DEFAULT_LORO_STREAMS_BASE_URL
        )
      ).ok
    ).toBe(true);
    expect(server2.bootstraps()).toBe(0);
    expect(server2.requests.some((url) => url.searchParams.get('offset') === tail200)).toBe(true);
    expect(thirdDoc.getText('t').toString()).toBe(`${body}|delta`);
  });

  it('does not persist a one-shot doc cursor when SQLite persistence fails before a crash', async () => {
    const docId = 'session-oneshot-persist-fail';
    const remote = new LoroDoc();
    remote.setPeerId('1');
    remote.getText('t').insert(0, 'must-not-skip');
    remote.commit();
    const server = createStreamsServer(remote.export({ mode: 'snapshot' }));

    const failedOneShot = await openCliProcess('process');
    const doc = (await failedOneShot.repo.openPersistedDoc(docId)).doc;
    const storage = failedOneShot.store.storageAdapter;
    const diskFull = () => new Error('SQLITE_FULL: database or disk is full');
    const originalSave = storage.save.bind(storage);
    storage.save = async (payload) => {
      if (payload.type === 'doc-snapshot' || payload.type === 'doc-update') throw diskFull();
      await originalSave(payload);
    };
    const originalSaveMany = storage.saveMany?.bind(storage);
    storage.saveMany = async (payloads) => {
      if (payloads.some((p) => p.type === 'doc-snapshot' || p.type === 'doc-update')) {
        throw diskFull();
      }
      await originalSaveMany?.(payloads);
    };

    const result = await syncDoc(failedOneShot, docId, doc).catch((error: unknown) => ({
      ok: false,
      error,
    }));
    expect(result.ok).toBe(false);

    openProcesses.delete(failedOneShot);
    failedOneShot.store.sqliteStore.close();

    const recovered = await openCliProcess('process');
    const restored = (await recovered.repo.openPersistedDoc(docId)).doc;
    expect(restored.getText('t').toString()).toBe('');
    expect((await syncDoc(recovered, docId, restored)).ok).toBe(true);
    expect(server.bootstraps()).toBe(2);
    expect(restored.getText('t').toString()).toBe('must-not-skip');
  });

  it('keeps concurrent daemon replicas isolated from one-shot cursor writes', async () => {
    const docId = 'session-daemon-isolated-from-oneshot';
    const remote = new LoroDoc();
    remote.setPeerId('1');
    remote.getText('t').insert(0, 'remote-content');
    remote.commit();
    const server = createStreamsServer(remote.export({ mode: 'snapshot' }));

    const daemon = await openCliProcess('shared-durable');
    const daemonDoc = (await daemon.repo.openPersistedDoc(docId)).doc;
    expect(daemonDoc.getText('t').toString()).toBe('');

    const oneShot = await openCliProcess('process');
    const oneShotDoc = (await oneShot.repo.openPersistedDoc(docId)).doc;
    expect((await syncDoc(oneShot, docId, oneShotDoc)).ok).toBe(true);
    expect(oneShotDoc.getText('t').toString()).toBe('remote-content');
    expect(server.bootstraps()).toBe(1);
    expect(daemon.store.sqliteStore.db.prepare('SELECT * FROM remote_cursors').all()).toEqual([]);

    expect((await syncDoc(daemon, docId, daemonDoc)).ok).toBe(true);
    expect(server.bootstraps()).toBe(2);
    expect(daemonDoc.getText('t').toString()).toBe('remote-content');
  });

  it('prevents a stale concurrent one-shot from skipping data or regressing a newer process cursor', async () => {
    const docId = 'session-oneshot-concurrent';
    const tail200 = '00000000000000000200';
    const tail300 = '00000000000000000300';
    const encodeFrame = (bytes: Uint8Array) => {
      const frame = new Uint8Array(4 + bytes.byteLength);
      new DataView(frame.buffer).setUint32(0, bytes.byteLength, false);
      frame.set(bytes, 4);
      return frame;
    };

    const remote = new LoroDoc();
    remote.setPeerId('1');
    remote.getText('t').insert(0, 'A');
    remote.commit();
    const v1 = remote.oplogVersion();
    const snap1 = remote.export({ mode: 'snapshot' });

    remote.getText('t').push('B');
    remote.commit();
    const v2 = remote.oplogVersion();
    const deltaB = encodeFrame(remote.export({ mode: 'update', from: v1 }));

    remote.getText('t').push('C');
    remote.commit();
    const deltaBC = encodeFrame(remote.export({ mode: 'update', from: v1 }));

    createStreamsServer(snap1);
    const seed = await openCliProcess('process');
    expect((await syncDoc(seed, docId, (await seed.repo.openPersistedDoc(docId)).doc)).ok).toBe(
      true
    );
    await closeCliProcess(seed);

    const staleOneShot = await openCliProcess('process');
    const staleDoc = (await staleOneShot.repo.openPersistedDoc(docId)).doc;
    expect(staleDoc.getText('t').toString()).toBe('A');

    const fastServer = createStreamsServer(remote.export({ mode: 'snapshot' }), (url, method) => {
      if (method === 'GET' && url.searchParams.get('offset') === tail100) {
        return new Response(toArrayBuffer(deltaBC), {
          headers: {
            'Content-Type': 'application/octet-stream',
            'Stream-Next-Offset': tail300,
            'Stream-Up-To-Date': 'true',
          },
        });
      }
      return undefined;
    });
    const fastOneShot = await openCliProcess('process');
    const fastDoc = (await fastOneShot.repo.openPersistedDoc(docId)).doc;
    expect((await syncDoc(fastOneShot, docId, fastDoc)).ok).toBe(true);
    expect(fastServer.bootstraps()).toBe(0);
    expect(fastDoc.getText('t').toString()).toBe('ABC');
    await closeCliProcess(fastOneShot);

    const staleServer = createStreamsServer(remote.export({ mode: 'snapshot' }), (url, method) => {
      if (method === 'GET' && url.searchParams.get('offset') === tail100) {
        return new Response(toArrayBuffer(deltaB), {
          headers: {
            'Content-Type': 'application/octet-stream',
            'Stream-Next-Offset': tail200,
            'Stream-Up-To-Date': 'true',
          },
        });
      }
      return undefined;
    });
    expect((await syncDoc(staleOneShot, docId, staleDoc)).ok).toBe(true);
    expect(staleServer.bootstraps()).toBe(0);
    expect(staleServer.requests.some((url) => url.searchParams.get('offset') === tail100)).toBe(
      true
    );
    expect(staleDoc.getText('t').toString()).toBe('AB');
    await closeCliProcess(staleOneShot);

    const nextServer = createStreamsServer(remote.export({ mode: 'snapshot' }));
    const nextOneShot = await openCliProcess('process');
    const nextDoc = (await nextOneShot.repo.openPersistedDoc(docId)).doc;
    expect(nextDoc.getText('t').toString()).toBe('ABC');
    expect((await syncDoc(nextOneShot, docId, nextDoc)).ok).toBe(true);
    expect(nextServer.bootstraps()).toBe(0);
    expect(nextServer.requests.some((url) => url.searchParams.get('offset') === tail300)).toBe(
      true
    );
    expect(v2.toJSON().size).toBeGreaterThan(0);
  });

  it('prefers the more advanced covered process cursor when the daemon cursor is older', async () => {
    const docId = 'session-oneshot-ahead-of-daemon';
    const tail200 = '00000000000000000200';
    const remote = new LoroDoc();
    remote.setPeerId('1');
    remote.getText('t').insert(0, 'A');
    remote.commit();
    const v1 = remote.oplogVersion();
    const snap1 = remote.export({ mode: 'snapshot' });

    createStreamsServer(snap1);
    const daemon = await openCliProcess('shared-durable');
    expect((await syncDoc(daemon, docId, (await daemon.repo.openPersistedDoc(docId)).doc)).ok).toBe(
      true
    );
    const daemonCursorRowsBefore = daemon.store.sqliteStore.db
      .prepare('SELECT * FROM remote_cursors')
      .all();

    remote.getText('t').push('B');
    remote.commit();
    const delta = remote.export({ mode: 'update', from: v1 });
    const frame = new Uint8Array(4 + delta.byteLength);
    new DataView(frame.buffer).setUint32(0, delta.byteLength, false);
    frame.set(delta, 4);

    const deltaServer = createStreamsServer(remote.export({ mode: 'snapshot' }), (url, method) => {
      if (method === 'GET' && url.searchParams.get('offset') === tail100) {
        return new Response(toArrayBuffer(frame), {
          headers: {
            'Content-Type': 'application/octet-stream',
            'Stream-Next-Offset': tail200,
            'Stream-Up-To-Date': 'true',
          },
        });
      }
      return undefined;
    });

    const first = await openCliProcess('process');
    const firstDoc = (await first.repo.openPersistedDoc(docId)).doc;
    expect((await syncDoc(first, docId, firstDoc)).ok).toBe(true);
    expect(deltaServer.bootstraps()).toBe(0);
    expect(firstDoc.getText('t').toString()).toBe('AB');
    await closeCliProcess(first);

    expect(daemon.store.sqliteStore.db.prepare('SELECT * FROM remote_cursors').all()).toEqual(
      daemonCursorRowsBefore
    );

    deltaServer.requests.length = 0;
    const second = await openCliProcess('process');
    const secondDoc = (await second.repo.openPersistedDoc(docId)).doc;
    expect((await syncDoc(second, docId, secondDoc)).ok).toBe(true);
    expect(deltaServer.bootstraps()).toBe(0);
    expect(deltaServer.requests.some((url) => url.searchParams.get('offset') === tail200)).toBe(
      true
    );
    expect(deltaServer.requests.some((url) => url.searchParams.get('offset') === tail100)).toBe(
      false
    );
  });

  it('ignores unbarriered process cursor saves and recovers via bootstrap from an uncovered process cursor row', async () => {
    vi.stubEnv('LODY_PLATFORM', 'cloud');
    vi.stubEnv('DO_NOT_TRACK', undefined);
    vi.stubEnv('LODY_DISABLE_USAGE_SHARING', undefined);
    const docId = 'session-oneshot-uncovered-process-cursor';
    const remote = new LoroDoc();
    remote.setPeerId('1');
    remote.getText('t').insert(0, 'A');
    remote.commit();
    const snapA = remote.export({ mode: 'snapshot' });

    createStreamsServer(snapA);
    const first = await openCliProcess('process');
    const firstDoc = (await first.repo.openPersistedDoc(docId)).doc;
    expect((await syncDoc(first, docId, firstDoc)).ok).toBe(true);

    const streamUrl = `${gatewayBaseUrl}/ds/lody/${encodeURIComponent(getLoroStreamIdForDocId(workspaceId, docId))}`;
    const persistedBefore = first.store.sqliteStore.db
      .prepare(
        'SELECT next_offset, server_lower_bound_version FROM cli_process_doc_cursors WHERE doc_id = ?'
      )
      .all(docId);
    expect(persistedBefore).toHaveLength(1);

    await first.documentRemoteCursorStore.save({
      streamUrl,
      nextOffset: '00000000000000000999',
      serverLowerBoundVersion: { '1': 1 },
      updatedAtMs: Date.now(),
    });
    expect(
      first.store.sqliteStore.db
        .prepare(
          'SELECT next_offset, server_lower_bound_version FROM cli_process_doc_cursors WHERE doc_id = ?'
        )
        .all(docId)
    ).toEqual(persistedBefore);

    remote.setPeerId('2');
    remote.getText('t').push('B');
    remote.commit();
    first.store.sqliteStore.db
      .prepare(
        'UPDATE cli_process_doc_cursors SET next_offset = ?, server_lower_bound_version = ? WHERE doc_id = ?'
      )
      .run(
        '00000000000000000200',
        JSON.stringify(Object.fromEntries(remote.version().toJSON())),
        docId
      );
    await closeCliProcess(first);

    let context: string | null = null;
    const recovery = createStreamsServer(
      remote.export({ mode: 'snapshot' }),
      (url, _method, init) => {
        if (url.pathname.endsWith('/bootstrap'))
          context = new Headers(init?.headers).get('X-Loro-Context');
        return undefined;
      }
    );
    const second = await openCliProcess('process');
    const secondDoc = (await second.repo.openPersistedDoc(docId)).doc;
    expect(secondDoc.getText('t').toString()).toBe('A');
    expect((await syncDoc(second, docId, secondDoc)).ok).toBe(true);
    expect(recovery.bootstraps()).toBe(1);
    expect(context).toContain('cursor=coverage_failed');
    expect(secondDoc.getText('t').toString()).toBe('AB');
  });

  it('ignores a malformed cli_process_doc_cursors schema during loadDoc and falls back to bootstrap', async () => {
    const docId = 'session-oneshot-malformed-table';
    const remote = new LoroDoc();
    remote.setPeerId('1');
    remote.getText('t').insert(0, 'survived');
    remote.commit();

    const server = createStreamsServer(remote.export({ mode: 'snapshot' }));
    const seed = await openCliProcess('process');
    const seedDoc = (await seed.repo.openPersistedDoc(docId)).doc;
    seedDoc.import(remote.export({ mode: 'snapshot' }));
    await seed.repo.flush();
    seed.store.sqliteStore.db.exec(
      'DROP TABLE IF EXISTS cli_process_doc_cursors; CREATE TABLE cli_process_doc_cursors (broken TEXT);'
    );
    await closeCliProcess(seed);

    const next = await openCliProcess('process');
    const loaded = (await next.repo.openPersistedDoc(docId)).doc;
    expect(loaded.getText('t').toString()).toBe('survived');
    expect((await syncDoc(next, docId, loaded)).ok).toBe(true);
    expect(server.bootstraps()).toBe(1);
    expect(loaded.getText('t').toString()).toBe('survived');
  });

  it('deletes persisted process cursor rows on delete() without touching shared daemon cursors', async () => {
    const docId = 'session-oneshot-delete-disk';
    const remote = new LoroDoc();
    remote.setPeerId('1');
    remote.getText('t').insert(0, 'payload');
    remote.commit();

    const server = createStreamsServer(remote.export({ mode: 'snapshot' }));
    const first = await openCliProcess('process');
    const firstDoc = (await first.repo.openPersistedDoc(docId)).doc;
    expect(
      (
        await withTransport(
          first,
          (adapter) => adapter.syncDoc(docId, firstDoc),
          LEGACY_LORO_STREAMS_BASE_URL
        )
      ).ok
    ).toBe(true);
    expect(server.bootstraps()).toBe(1);
    expect(
      first.store.sqliteStore.db
        .prepare('SELECT stream_url FROM cli_process_doc_cursors WHERE doc_id = ?')
        .all(docId)
    ).toHaveLength(1);

    const aliasUrl = `${DEFAULT_LORO_STREAMS_BASE_URL}/ds/lody/${encodeURIComponent(getLoroStreamIdForDocId(workspaceId, docId))}`;
    await first.documentRemoteCursorStore.delete?.(aliasUrl);
    expect(
      first.store.sqliteStore.db
        .prepare('SELECT stream_url FROM cli_process_doc_cursors WHERE doc_id = ?')
        .all(docId)
    ).toEqual([]);
    expect(first.store.sqliteStore.db.prepare('SELECT * FROM remote_cursors').all()).toEqual([]);
    await closeCliProcess(first);

    const second = await openCliProcess('process');
    const secondDoc = (await second.repo.openPersistedDoc(docId)).doc;
    expect(
      (
        await withTransport(
          second,
          (adapter) => adapter.syncDoc(docId, secondDoc),
          DEFAULT_LORO_STREAMS_BASE_URL
        )
      ).ok
    ).toBe(true);
    expect(server.bootstraps()).toBe(2);
  });
});

// These cases intentionally exercise the published SDK through the real daemon composition.
describe('CLI gateway namespace fences retain offline SQLite data', () => {
  for (const kind of ['doc', 'flock', 'meta'] as const) {
    for (const [status, code] of [
      [404, 'space_not_found'],
      [410, 'space_generation_fenced'],
    ] as const) {
      it(`${kind}: ${status} ${code} cannot auto-create or upload the namespace and preserves drafts across reopen`, async () => {
        const methods: string[] = [];
        createStreamsServer(new Uint8Array(), (_url, method) => {
          methods.push(method);
          return method === 'GET'
            ? new Response(null, { status, headers: { 'Stream-Error-Code': code } })
            : undefined;
        });
        const daemon = await openCliProcess();
        const id = 'offline-draft';
        const doc = kind === 'doc' ? (await daemon.repo.openPersistedDoc(id)).doc : undefined;
        const flock =
          kind === 'meta'
            ? daemon.repo.getMeta()
            : kind === 'flock'
              ? (await daemon.repo.openFlockDoc(id)).flock
              : undefined;
        if (doc) {
          doc.getMap('data').set('draft', 'unsent CLI text');
          doc.commit();
        } else flock!.put(['draft'], 'unsent CLI text');
        await daemon.repo.flush();
        const result = await withTransport(daemon, (adapter) =>
          doc
            ? adapter.syncDoc(id, doc)
            : kind === 'meta'
              ? adapter.syncMeta(flock!)
              : adapter.syncFlockDoc(id, flock!)
        );
        expect(result.ok).toBe(false);
        expect(methods.some((method) => method === 'PUT' || method === 'POST')).toBe(false);
        await daemon.repo.flush();
        await closeCliProcess(daemon);
        const restarted = await openCliProcess();
        if (kind === 'doc') {
          expect((await restarted.repo.openPersistedDoc(id)).doc.getMap('data').get('draft')).toBe(
            'unsent CLI text'
          );
        } else {
          const restored =
            kind === 'meta'
              ? restarted.repo.getMeta()
              : (await restarted.repo.openFlockDoc(id)).flock;
          expect(restored.get(['draft'])).toBe('unsent CLI text');
        }
      });
    }
  }
});

describe('CLI Flock snapshot catch-up cost', () => {
  it.each([
    'small-snapshot',
    'large-snapshot',
    'local-draft',
    'missing-size',
    'probe-failed',
    'exact-byte-offsets',
  ] as const)('%s survives SQLite reopen with the matching cursor', async (scenario) => {
    const source = new Flock('cost-source');
    source.put(keyA, 'A');
    createStreamsServer(source.exportFile());
    const cli = await openCliProcess();
    expect((await syncMeta(cli)).ok).toBe(true);
    const from = source.version();
    source.put(keyA, 'B');
    const snapshot = source.exportFile();
    const payload = new TextEncoder().encode(JSON.stringify(source.exportJson(from)));
    const update = new Uint8Array(4 + payload.byteLength);
    new DataView(update.buffer).setUint32(0, payload.byteLength, false);
    update.set(payload, 4);
    const tail =
      scenario === 'exact-byte-offsets' ? '90071992547410968577' : '00000000000004000000';
    if (scenario === 'exact-byte-offsets') {
      const store = cli.repo.getReplicaCheckpointStore({ kind: 'meta', flock: cli.repo.getMeta() });
      const url = `${gatewayBaseUrl}/ds/lody/${encodeURIComponent(getLoroMetaStreamId(workspaceId))}`;
      const cursor = await store.load(url);
      expect(cursor).not.toBeNull();
      await store.save({ ...cursor!, nextOffset: '90071992547409920000' });
    }
    const requests: { method: string; url: URL }[] = [];
    createStreamsServer(snapshot, (url, method) => {
      requests.push({ url, method });
      if (method === 'HEAD' && scenario === 'probe-failed')
        return new Response(null, { status: 503 });
      if (method === 'GET' && url.pathname.includes('/snapshot/') && scenario === 'missing-size')
        return new Response(null);
      if (method === 'HEAD')
        return new Response(null, {
          headers: {
            'Stream-Next-Offset': tail,
            'Stream-Snapshot-Offset': tail,
          },
        });
      if (method === 'GET' && url.pathname.includes('/snapshot/'))
        return new Response(null, {
          headers: {
            'Content-Length': String(
              scenario === 'large-snapshot' ? 20 * 1024 * 1024 : snapshot.byteLength
            ),
          },
        });
      if (url.pathname.endsWith('/bootstrap'))
        return new Response(
          new Blob([
            '--cp\r\nContent-Type: application/octet-stream\r\n\r\n',
            toArrayBuffer(snapshot),
            '\r\n--cp--\r\n',
          ]),
          {
            headers: {
              'Content-Type': 'multipart/mixed; boundary=cp',
              'Stream-Snapshot-Offset': tail,
              'Stream-Next-Offset': tail,
              'Stream-Up-To-Date': 'true',
            },
          }
        );
      if (method === 'GET')
        return new Response(toArrayBuffer(update), {
          headers: {
            'Content-Type': 'application/octet-stream',
            'Stream-Next-Offset': tail,
            'Stream-Up-To-Date': 'true',
          },
        });
      return undefined;
    });
    if (scenario === 'local-draft') cli.repo.getMeta().put(['draft'], 'offline CLI edit');
    expect((await syncMeta(cli)).ok).toBe(true);
    expect(cli.repo.getMeta().get(keyA)).toBe('B');
    expect(requests.some(({ url }) => url.pathname.endsWith('/bootstrap'))).toBe(
      scenario === 'small-snapshot' || scenario === 'exact-byte-offsets'
    );
    if (scenario === 'local-draft') {
      expect(cli.repo.getMeta().get(['draft'])).toBe('offline CLI edit');
      expect(requests.some(({ method }) => method === 'POST')).toBe(true);
    }
    await closeCliProcess(cli);
    const reopened = await openCliProcess();
    expect(reopened.repo.getMeta().get(keyA)).toBe('B');
    if (scenario === 'local-draft')
      expect(reopened.repo.getMeta().get(['draft'])).toBe('offline CLI edit');
    const request = requests.find(
      ({ method, url }) =>
        method === 'HEAD' ||
        (method === 'GET' &&
          !url.pathname.includes('/snapshot/') &&
          !url.pathname.endsWith('/bootstrap'))
    )!;
    const streamUrl = `${request.url.origin}${request.url.pathname}`;
    const checkpoint = await reopened.repo
      .getReplicaCheckpointStore({ kind: 'meta', flock: reopened.repo.getMeta() })
      .load(streamUrl);
    expect(checkpoint?.nextOffset).toBe(tail);
  });
});

it('adds only stable client metadata to a Streams WS upgrade and preserves the negotiated protocol', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing local address');
    for (const path of ['/ds/ws', '/other']) {
      const accepted = once(server, 'connection');
      const socket = new WebSocket('ws://127.0.0.1:' + address.port + path, [
        'loro-ds-v1.1',
        'loro-ds-v1',
      ]);
      const [[peer, request]] = await Promise.all([accepted, once(socket, 'open')]);
      peer.terminate();
      expect(request.url).toBe(path);
      expect(socket.protocol).toBe('loro-ds-v1.1');
      expect(request.headers['x-loro-context']).toBeUndefined();
      if (path === '/ds/ws') expect(request.headers['x-loro-client']).toContain('v=1;app=lody;');
      else expect(request.headers['x-loro-client']).toBeUndefined();
    }
  } finally {
    for (const peer of server.clients) peer.terminate();
    server.close();
  }
});
