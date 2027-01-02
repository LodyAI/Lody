import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { META_ROOM, RepoRpcError, type RepoClient } from '@loro-dev/loro-repo-client';
import {
  PROTOCOL_VERSION,
  connectEngine,
  engineIsOlder,
  engineSatisfies,
  readEngineEndpoint,
} from '@loro-dev/loro-repo-client/node';
import { startProcessLegacy } from '../src/node/process';
import {
  ExternalMetadataNotCommittedError,
  LoroRepo,
  type JsonObject,
  type RepoEvent,
} from 'loro-repo';

const notCommitted = (reason: string) => new ExternalMetadataNotCommittedError(reason);
import { Flock } from '@loro-dev/flock-wasm';
import { createNativeFlockDocs } from '../src/node/native-flock-docs';
import {
  createDocRoom,
  createNativeDocs,
  createNativeRemoteHistoryPort,
  importLegacyDoc,
  listNativeDocIds,
} from '../src/node/native-docs';
import { LoroDoc, LoroList, LoroMap, isContainer, type Container } from 'loro-crdt';
import { createHistoryWriter } from '../src/history-writer';
import { createSessionControlPlaneMirror } from '../src/session-control-plane';
import {
  createLoroSessionData,
  createRemoteControlState,
  createRemoteHistoryCommands,
  createRemoteLoroHistoryReader,
  readRemoteHistoryTranscript,
  readRemoteLatestGoal,
  selectTranscriptHistoryPositions,
  shareObservation,
  type SessionDataChange,
} from '../src/session-data';
import type { SessionHistory, SessionId } from '../src';
import {
  connectNativeRepo,
  importLegacyRoom,
  nativeWriterState,
  pullNativeRooms,
  readLegacyBacklogProgress,
  REQUIRED_NATIVE_ENGINE_CAPABILITIES,
  setNativeNamespaceRemote,
  setNativeNamespaceWriter,
  setNativeWriterState,
  settleLegacyBacklogItem,
  syncNativeColdRooms,
  type LegacyFlockBundle,
} from '../src/node/native-repo';
import { commitFlockPayloads, setNativeRoomExpiry } from '../src/node/native-flock-docs';
import { commitDocUpdates, nativeRoutesTodayPages } from '../src/node/native-docs';
import { replayLegacyShortcutStore } from '../src/native-legacy-backlog';
import { FileSystemStorageAdaptor } from 'loro-repo/storage/filesystem';
import { createNativeWorkspaceMeta } from '../src/node/native-workspace-meta';
import {
  collectNativeEngineDiagnostics,
  resetNativeDiagnosticsForTest,
} from '../src/node/native-diagnostics';
import { ScheduleRepository, type ScheduleRepositoryPort } from '../src/schedule-repository';
import { isNativeDocId, isNativeFlockDocId } from '../src/native-workspace-meta-ipc';
import {
  LocalShortcutStore,
  PromptShortcutRuntime,
  type PromptShortcut,
  type ShortcutPublicationPort,
} from '../src/prompt-shortcuts';
import { mergeShortcutHandoffRooms } from '../src/prompt-shortcuts/handoff';
import { createTodayPageUndo, openTodayOutline } from '../src/today-outline';
import { getTodayDocId, type TodayDate } from '../src/today-types';
import {
  readNativeShortcutHandoff,
  recordNativeShortcutRoom,
  removeNativeShortcutHandoff,
  writeNativeShortcutHandoffs,
} from '../src/node/native-shortcut-handoff';

const hostScript = fileURLToPath(new URL('./fixtures/native-repo-host.mjs', import.meta.url));
const earlierHostScript = fileURLToPath(
  new URL('./fixtures/native-repo-host-earlier.mjs', import.meta.url)
);
const launcherScript = fileURLToPath(
  new URL('./fixtures/native-repo-launcher.mjs', import.meta.url)
);
const launcher = () => ({ command: process.execPath, args: [hostScript] });
const ns = 'ws-native-meta';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {});
});

async function hostPid(dataDir: string) {
  return (JSON.parse(await readFile(join(dataDir, 'engine.json'), 'utf8')) as { pid: number }).pid;
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function untilGone(pid: number) {
  while (alive(pid)) await new Promise((resolve) => setImmediate(resolve));
}
/** The running host: right after a kill, `engine.json` names the dead one until its successor starts. */
async function liveHostPid(dataDir: string) {
  for (;;) {
    const pid = await hostPid(dataDir).catch(() => 0);
    if (pid && alive(pid)) return pid;
    await new Promise((resolve) => setImmediate(resolve));
  }
}
async function killHost(dataDir: string, signal: NodeJS.Signals) {
  const pid = await liveHostPid(dataDir);
  process.kill(pid, signal);
  await untilGone(pid);
}

async function setup() {
  const dataDir = await mkdtemp(join(tmpdir(), 'lody-native-meta-'));
  const connection = await connectNativeRepo({ launcher, dataDir });
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  cleanups.push(() => killHost(dataDir, 'SIGTERM'));
  cleanups.push(() => connection.close());
  return { dataDir, connection };
}

/** A second process's connection (desktop main in production). */
async function peer(dataDir: string) {
  const client = await connectEngine(dataDir, { queueWhileReconnecting: false });
  cleanups.push(() => client.close());
  return client;
}

async function nativeRepo(client: RepoClient) {
  const meta = createNativeWorkspaceMeta(client, ns, notCommitted);
  const repo = await LoroRepo.createWithExternalMetadata<JsonObject>({}, meta);
  cleanups.push(() => meta.close());
  cleanups.push(() => repo.destroy());
  const events: RepoEvent<JsonObject>[] = [];
  repo.watch((event) => events.push(event));
  return { repo, events };
}

function nextEvent(
  events: RepoEvent<JsonObject>[],
  match: (event: RepoEvent<JsonObject>) => boolean
) {
  const start = events.length;
  return new Promise<RepoEvent<JsonObject>>((resolve) => {
    const poll = () => {
      const found = events.slice(start).find(match);
      if (found) resolve(found);
      else setImmediate(poll);
    };
    poll();
  });
}

async function legacyBundle() {
  const legacy = await LoroRepo.create<JsonObject>({});
  await legacy.upsertDocMeta('session-a', { title: 'A', futureField: { nested: [1, 2] } });
  await legacy.upsertDocMeta('session-b', { title: 'B', pinned: true });
  await legacy.upsertDocMeta('session-b', { pinned: undefined });
  await legacy.upsertDocMeta('session-c', { title: 'C' });
  await legacy.deleteDoc('session-c');
  const flock = await legacy.openFlockDoc('ws:fi:one');
  flock.flock.put(['x'], 1);
  await legacy.persistFlockDocNow('ws:fi:one', flock.flock);
  const bundle = legacy.getMeta().exportJson() as LegacyFlockBundle;
  await legacy.destroy();
  return bundle;
}

describe('native Workspace Meta', () => {
  it('migrates legacy Meta losslessly and publishes once', async () => {
    const { connection } = await setup();
    const bundle = await legacyBundle();
    expect(
      await importLegacyRoom(connection.client, ns, META_ROOM, 'cli', async () => bundle)
    ).toBe('imported');
    const { registers } = await connection.client.flockReadRegisters(ns, META_ROOM);
    for (const [key, record] of Object.entries(bundle.entries)) {
      const register = registers.find((row) => JSON.stringify(row.key) === key);
      const clock = register?.clock;
      expect(`${clock?.physicalTime},${clock?.logicalCounter},${clock?.peerId}`).toBe(record.c);
      expect(register?.deleted).toBe(record.d === undefined);
    }
    const { repo } = await nativeRepo(connection.client);
    expect((await repo.getDocMeta('session-a'))?.meta).toEqual({
      title: 'A',
      futureField: { nested: [1, 2] },
    });
    expect((await repo.getDocMeta('session-b'))?.meta).toEqual({ title: 'B' });
    expect((await repo.getDocMeta('session-c'))?.deleted).toBe(true);
    expect((await repo.getFlockDoc('ws:fi:one'))?.deleted).toBe(false);
    expect(
      await importLegacyRoom(connection.client, ns, META_ROOM, 'cli', () => {
        throw new Error('must not load');
      })
    ).toBe('already-published');
  });

  it('the host process writes no core file and logs its hardening before it serves', async () => {
    const { dataDir } = await setup();
    const pid = await hostPid(dataDir);
    const own = async () =>
      (await readFile(join(dataDir, 'host.log'), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { event: string; pid: number })
        .filter((line) => line.pid === pid);
    await vi.waitFor(async () =>
      expect((await own()).map((line) => line.event)).toEqual(['start', 'serving'])
    );
    const started = (await own())[0] as unknown as {
      hardening: { platform: string; dumpableCleared: boolean };
    };
    expect(started).toMatchObject({ event: 'start', pid, hardening: { coreDumpsDisabled: true } });
    expect(started.hardening.platform).toBe(process.platform);
    if (process.platform === 'linux') {
      expect(started.hardening.dumpableCleared).toBe(true);
      const limits = await readFile(`/proc/${pid}/limits`, 'utf8');
      expect(limits).toMatch(/^Max core file size\s+0\s+0\s/m);
    }
  });

  /**
   * Whatever waits on a pipe to the launcher (Playwright on Electron, a script)
   * must not wait on the host too. bash duplicates the pipe to descriptor 50,
   * which Node leaves without close-on-exec, as Electron main leaves the
   * descriptors it inherited; end-of-file arrives only once no process holds it.
   */
  it.skipIf(process.platform === 'win32')(
    "the host keeps none of its launcher's descriptors",
    async () => {
      const dataDir = await mkdtemp(join(tmpdir(), 'lody-native-detached-'));
      cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
      cleanups.push(() => killHost(dataDir, 'SIGTERM'));
      const launching = startProcessLegacy({
        command: 'bash',
        args: ['-c', 'exec 50>&1; exec "$0" "$1" "$2"', process.execPath, launcherScript, dataDir],
        options: { stdio: ['ignore', 'pipe', 'ignore'] },
      });
      let output = '';
      for await (const chunk of launching.child.stdout!) output += String(chunk);
      expect(output.trim()).toBe('connected');
      expect(alive(await hostPid(dataDir))).toBe(true);
    },
    30_000
  );

  describe('while files.lock is held without engine.json', () => {
    /** What a host records while it holds `files.lock` starting; `pid` must be alive. */
    const holding = (dataDir: string, stalled: boolean) =>
      writeFile(
        join(dataDir, 'engine.state.json'),
        JSON.stringify({
          phase: 'starting',
          pid: process.pid,
          since_ms: Date.now(),
          limit_ms: 30_000,
          step: 'open_storage',
          stalled,
        })
      );
    const events = async (dataDir: string) =>
      (
        await collectNativeEngineDiagnostics({
          switch: { workspaceMeta: true, encrypted: false, source: 'environment' },
          dataDir,
          workspaceId: ns,
        })
      ).events;
    const emptyDir = async () => {
      resetNativeDiagnosticsForTest();
      const dataDir = await mkdtemp(join(tmpdir(), 'lody-native-holder-'));
      cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
      return dataDir;
    };

    it('waits for a starting holder without launching a second host', async () => {
      const dataDir = await emptyDir();
      cleanups.push(() => killHost(dataDir, 'SIGTERM'));
      await holding(dataDir, false);
      let launches = 0;
      const counting = () => {
        launches += 1;
        return launcher();
      };
      let waiting!: () => void;
      const waited = new Promise<void>((resolve) => (waiting = resolve));
      let finish!: () => void;
      const finished = new Promise<void>((resolve) => (finish = resolve));
      const connecting = connectNativeRepo({
        launcher: counting,
        dataDir,
        wait: async () => {
          waiting();
          await finished;
          await new Promise((resolve) => setImmediate(resolve));
        },
      });
      await waited;
      expect(launches).toBe(0);
      /** The holder finishes starting: a host this test starts itself. */
      startProcessLegacy({
        command: process.execPath,
        args: [hostScript, dataDir],
        options: { stdio: 'ignore' },
      }).child.once('error', () => {});
      finish();
      const connection = await connecting;
      cleanups.push(() => connection.close());
    });

    it('records a stalled holder and leaves the next attempt to the caller', async () => {
      const dataDir = await emptyDir();
      await holding(dataDir, true);
      await expect(connectNativeRepo({ launcher, dataDir })).rejects.toMatchObject({
        code: 'ENGINE_STARTING',
        stalled: true,
      });
      const recorded = await events(dataDir);
      expect(recorded.hostStall).toMatchObject({ count: 1 });
      expect(recorded.hostLaunch).toBeUndefined();
    });

    it('launches one host when nothing holds the lock and waits while it starts', async () => {
      const dataDir = await emptyDir();
      cleanups.push(() => killHost(dataDir, 'SIGTERM'));
      const connection = await connectNativeRepo({ launcher, dataDir });
      cleanups.push(() => connection.close());
      expect((await events(dataDir)).hostLaunch).toMatchObject({ count: 1 });
    });
  });

  it('commits session state with omitted nested fields and still clears top-level fields', async () => {
    const { connection } = await setup();
    const { repo } = await nativeRepo(connection.client);
    await repo.upsertDocMeta('session-ps1_example', { processingUserMsgId: 'turn' });
    const status = { type: 'running', detail: undefined };
    await repo.upsertDocMeta('session-ps1_example', {
      processingUserMsgId: undefined,
      status: status as unknown as JsonObject,
    });
    expect((await repo.getDocMeta('session-ps1_example'))?.meta).toEqual({
      status: { type: 'running' },
    });
  });

  it('shares one host between processes; one side closing leaves the other working', async () => {
    const { dataDir, connection } = await setup();
    const other = await peer(dataDir);
    const daemon = await nativeRepo(connection.client);
    const main = await nativeRepo(other);

    const seen = nextEvent(
      main.events,
      (e) => e.kind === 'doc-metadata' && e.docId === 'session-1'
    );
    await daemon.repo.upsertDocMeta('session-1', { title: 'from daemon' });
    expect(await seen).toMatchObject({ patch: { title: 'from daemon' }, by: 'sync' });
    await main.repo.upsertDocMeta('session-1', { lastReadAt: 5 });
    expect((await main.repo.getDocMeta('session-1'))?.meta).toEqual({
      title: 'from daemon',
      lastReadAt: 5,
    });

    await connection.close();
    await main.repo.deleteDoc('session-1');
    expect((await main.repo.getDocMeta('session-1'))?.deleted).toBe(true);
  });

  it("takes over an earlier build's host that is still running, keeping its data and clients", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'lody-native-upgrade-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    cleanups.push(() => killHost(dataDir, 'SIGTERM'));
    const earlierHost = startProcessLegacy({
      command: process.execPath,
      args: [earlierHostScript, dataDir],
      options: {
        stdio: 'ignore',
        env: { ...process.env, LODY_TEST_EARLIER_CAPABILITIES: 'doc_list_fields,engine_handoff' },
      },
    });
    earlierHost.child.once('error', () => {});
    const earlier = await connectEngine(dataDir, { waitForEndpointMs: 10_000 });
    cleanups.push(() => earlier.close());
    const earlierPid = await hostPid(dataDir);
    expect(engineSatisfies(await readEngineEndpoint(dataDir))).toBe(false);
    const earlierMeta = createNativeWorkspaceMeta(earlier, ns, notCommitted);
    cleanups.push(() => earlierMeta.close());
    await earlierMeta.open(() => {});
    await earlierMeta.commit({
      kind: 'upsert-doc',
      docId: 'session-1',
      patch: { title: 'before' },
    });

    const connection = await connectNativeRepo({ launcher, dataDir });
    cleanups.push(() => connection.close());
    const endpoint = await readEngineEndpoint(dataDir);
    expect(engineSatisfies(endpoint)).toBe(true);
    expect(endpoint.pid).not.toBe(earlierPid);
    await untilGone(earlierPid);
    const current = await nativeRepo(connection.client);
    expect((await current.repo.getDocMeta('session-1'))?.meta).toEqual({ title: 'before' });

    await earlier.whenConnected();
    const seen = nextEvent(
      current.events,
      (e) => e.kind === 'doc-metadata' && e.docId === 'session-2'
    );
    await earlierMeta.commit({ kind: 'upsert-doc', docId: 'session-2', patch: { title: 'after' } });
    await seen;
    expect((await current.repo.getDocMeta('session-2'))?.meta).toEqual({ title: 'after' });
  });

  it('starts its own host to replace one that speaks an earlier protocol, but never a later one', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'lody-native-protocol-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    cleanups.push(() => killHost(dataDir, 'SIGTERM'));
    startProcessLegacy({
      command: process.execPath,
      args: [hostScript, dataDir],
      options: { stdio: 'ignore' },
    }).child.once('error', () => {});
    const earlier = await connectEngine(dataDir, { waitForEndpointMs: 10_000 });
    const earlierPid = await hostPid(dataDir);
    const { repo } = await nativeRepo(earlier);
    await repo.upsertDocMeta('session-1', { title: 'before' });
    await earlier.close();
    const publishProtocol = async (protocol: number) => {
      const file = join(dataDir, 'engine.json');
      const endpoint = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
      await writeFile(file, JSON.stringify({ ...endpoint, protocol_version: protocol }));
    };

    // The SDK hands the directory over between real releases; here the earlier host just leaves.
    let launches = 0;
    const replacing = async () => {
      launches += 1;
      await killHost(dataDir, 'SIGTERM');
      return launcher();
    };

    await publishProtocol(PROTOCOL_VERSION + 1);
    await expect(connectNativeRepo({ launcher: replacing, dataDir })).rejects.toThrow(
      'ENGINE_PROTOCOL_MISMATCH'
    );
    expect(launches).toBe(0);
    expect(alive(earlierPid)).toBe(true);

    await publishProtocol(PROTOCOL_VERSION - 1);
    const connection = await connectNativeRepo({ launcher: replacing, dataDir });
    cleanups.push(() => connection.close());
    expect(launches).toBe(1);
    expect(await hostPid(dataDir)).not.toBe(earlierPid);
    const current = await nativeRepo(connection.client);
    expect((await current.repo.getDocMeta('session-1'))?.meta).toEqual({ title: 'before' });
  });

  it('moves to its own release when an earlier release with the same capabilities still runs', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'lody-native-fix-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    cleanups.push(() => killHost(dataDir, 'SIGTERM'));
    const earlierHost = startProcessLegacy({
      command: process.execPath,
      args: [earlierHostScript, dataDir],
      options: { stdio: 'ignore', env: { ...process.env, LODY_TEST_EARLIER_VERSION: '0.0.9' } },
    });
    earlierHost.child.once('error', () => {});
    const earlier = await connectEngine(dataDir, { waitForEndpointMs: 10_000 });
    cleanups.push(() => earlier.close());
    const earlierEndpoint = await readEngineEndpoint(dataDir);
    expect(engineSatisfies(earlierEndpoint)).toBe(true);
    expect(engineIsOlder(earlierEndpoint)).toBe(true);
    const earlierMeta = createNativeWorkspaceMeta(earlier, ns, notCommitted);
    cleanups.push(() => earlierMeta.close());
    await earlierMeta.open(() => {});
    await earlierMeta.commit({
      kind: 'upsert-doc',
      docId: 'session-1',
      patch: { title: 'before' },
    });

    const connection = await connectNativeRepo({ launcher, dataDir });
    cleanups.push(() => connection.close());
    await untilGone(earlierEndpoint.pid);
    await connection.client.whenConnected();
    const current = await readEngineEndpoint(dataDir);
    expect(engineIsOlder(current)).toBe(false);
    expect(current.pid).not.toBe(earlierEndpoint.pid);
    const repo = await nativeRepo(connection.client);
    expect((await repo.repo.getDocMeta('session-1'))?.meta).toEqual({ title: 'before' });
    await earlier.whenConnected();
    const seen = nextEvent(
      repo.events,
      (e) => e.kind === 'doc-metadata' && e.docId === 'session-2'
    );
    await earlierMeta.commit({ kind: 'upsert-doc', docId: 'session-2', patch: { title: 'after' } });
    await seen;
    expect((await repo.repo.getDocMeta('session-2'))?.meta).toEqual({ title: 'after' });
  });

  it('recovers every view from a new snapshot after the host crashes', async () => {
    const { dataDir, connection } = await setup();
    const daemon = await nativeRepo(connection.client);
    await daemon.repo.upsertDocMeta('session-1', { title: 'before' });

    const reconnected = new Promise<void>((resolve) => {
      const stop = connection.client.onConnectionStateChange((state) => {
        if (state === 'connected') {
          stop();
          resolve();
        }
      });
    });
    await killHost(dataDir, 'SIGKILL');
    await reconnected;
    const reset = nextEvent(daemon.events, (e) => e.kind === 'doc-metadata' && e.docId === 'x');
    const other = await peer(dataDir);
    const writer = createNativeWorkspaceMeta(other, ns, notCommitted);
    cleanups.push(() => writer.close());
    await writer.open(() => {});
    await writer.commit({ kind: 'upsert-doc', docId: 'x', patch: { title: 'after' } });
    await reset;
    expect((await daemon.repo.getDocMeta('session-1'))?.meta).toEqual({ title: 'before' });
    await daemon.repo.upsertDocMeta('session-1', { title: 'again' });
    expect((await daemon.repo.getDocMeta('session-1'))?.meta).toEqual({ title: 'again' });
  });

  it('keeps metadata writable after a refusal before writing, a handoff, or a reconnect after commit', async () => {
    const { dataDir, connection } = await setup();
    const real = connection.client;
    let inject: 'read' | 'handoff' | 'after-commit' | undefined;
    const client = new Proxy(real, {
      get(target, key) {
        const value: unknown = Reflect.get(target, key, target);
        if (typeof value !== 'function') return value;
        const call = (args: unknown[]) =>
          (value as (...a: unknown[]) => unknown).apply(target, args);
        if (key === 'flockReadMany')
          return async (...args: unknown[]) => {
            if (inject === 'read') {
              inject = undefined;
              throw new Error('disconnected');
            }
            return call(args);
          };
        if (key === 'flockBatchConditional')
          return async (...args: unknown[]) => {
            if (inject === 'handoff') {
              inject = undefined;
              await killHost(dataDir, 'SIGKILL');
              throw new RepoRpcError('unsupported', 'ENGINE_HANDING_OFF: draining for a successor');
            }
            const result = await call(args);
            if (inject === 'after-commit') {
              inject = undefined;
              await killHost(dataDir, 'SIGKILL');
            }
            return result;
          };
        return (...args: unknown[]) => call(args);
      },
    }) as RepoClient;
    const daemon = await nativeRepo(client);
    const title = async () => (await daemon.repo.getDocMeta('d'))?.meta.title;

    inject = 'read';
    await expect(daemon.repo.upsertDocMeta('d', { title: 'refused' })).rejects.toBeInstanceOf(
      ExternalMetadataNotCommittedError
    );
    await daemon.repo.upsertDocMeta('d', { title: 'one' });
    expect(await title()).toBe('one');

    inject = 'handoff';
    await daemon.repo.upsertDocMeta('d', { title: 'two' });
    expect(await title()).toBe('two');

    inject = 'after-commit';
    await daemon.repo.upsertDocMeta('d', { title: 'three' });
    expect(await title()).toBe('three');
    /** A refusal while the connection is still settling is a retryable non-commit, never a latch. */
    for (let attempt = 1; ; attempt++) {
      if (real.connectionState !== 'connected') await real.whenConnected();
      try {
        await daemon.repo.upsertDocMeta('d', { title: 'four' });
        break;
      } catch (error) {
        if (!(error instanceof ExternalMetadataNotCommittedError) || attempt === 5) throw error;
      }
    }
    expect(await title()).toBe('four');
  });

  it('applies concurrent field writes from two writers without losing either', async () => {
    const { dataDir, connection } = await setup();
    const a = createNativeWorkspaceMeta(connection.client, ns, notCommitted);
    const b = createNativeWorkspaceMeta(await peer(dataDir), ns, notCommitted);
    cleanups.push(
      () => a.close(),
      () => b.close()
    );
    await Promise.all([a.open(() => {}), b.open(() => {})]);
    await Promise.all([
      a.commit({ kind: 'upsert-doc', docId: 'd', patch: { left: 1 } }),
      b.commit({ kind: 'upsert-doc', docId: 'd', patch: { right: 2 } }),
      b.commit({ kind: 'ensure-doc', docId: 'd' }),
    ]);
    const { repo } = await nativeRepo(connection.client);
    expect((await repo.getDocMeta('d'))?.meta).toEqual({ left: 1, right: 2 });
  });

  it('keeps writes made by another process while a large view is still paging in', async () => {
    const { dataDir, connection } = await setup();
    const entries: LegacyFlockBundle['entries'] = {};
    for (let i = 0; i < 6000; i++) {
      const id = `doc-${i.toString().padStart(5, '0')}`;
      entries[JSON.stringify(['e', id])] = { c: `${1_000 + i},0,seed`, d: true };
      entries[JSON.stringify(['m', id, 'n'])] = { c: `${1_000 + i},1,seed`, d: 0 };
    }
    await importLegacyRoom(connection.client, ns, META_ROOM, 'seed', async () => ({
      version: 0,
      entries,
    }));
    const writer = createNativeWorkspaceMeta(await peer(dataDir), ns, notCommitted);
    cleanups.push(() => writer.close());
    await writer.open(() => {});
    const touched = ['doc-00000', 'doc-02999', 'doc-05999', 'doc-new'];
    const [{ repo }] = await Promise.all([
      nativeRepo(connection.client),
      (async () => {
        for (let round = 1; round <= 5; round++)
          for (const id of touched)
            await writer.commit({ kind: 'upsert-doc', docId: id, patch: { n: round } });
        await writer.commit({ kind: 'delete-doc', docId: 'doc-03000' });
      })(),
    ]);
    const settled = new Promise<void>((resolve) => {
      const check = async () => {
        const last = await repo.getDocMeta('doc-03000');
        if (last?.deleted) resolve();
        else setImmediate(() => void check());
      };
      void check();
    });
    await settled;
    for (const id of touched) expect((await repo.getDocMeta(id))?.meta).toEqual({ n: 5 });
    expect(repo.listDocSync().length).toBe(6001);
  });

  it('fails closed with native_meta_closed after close() without resurrecting a dropped namespace or leaking subscriptions', async () => {
    const { dataDir, connection } = await setup();
    const droppedNs = 'ws-meta-closed-drop';
    const nsFile = join(
      dataDir,
      'namespaces',
      `ns_${Buffer.from(droppedNs).toString('hex')}.sqlite3`
    );
    const meta = createNativeWorkspaceMeta(connection.client, droppedNs, notCommitted);
    await meta.commit({
      kind: 'upsert-doc',
      docId: 'session-before-drop',
      patch: { title: 'Before Drop' },
    });
    expect(existsSync(nsFile)).toBe(true);
    expect((await meta.readDoc('session-before-drop'))?.meta).toEqual({ title: 'Before Drop' });

    const origCreateRoom = connection.client.createRoom.bind(connection.client);
    const origSubscribe = connection.client.beginFlockChangesSubscription.bind(connection.client);
    let createRoomCalls = 0;
    let subscribeCalls = 0;
    try {
      (
        connection.client as unknown as {
          createRoom: typeof connection.client.createRoom;
        }
      ).createRoom = (...args) => {
        if (args[0] === droppedNs) createRoomCalls += 1;
        return origCreateRoom(...args);
      };
      (
        connection.client as unknown as {
          beginFlockChangesSubscription: typeof connection.client.beginFlockChangesSubscription;
        }
      ).beginFlockChangesSubscription = (...args) => {
        if (args[0] === droppedNs) subscribeCalls += 1;
        return origSubscribe(...args);
      };

      await meta.close();
      await connection.client.dropNamespace(droppedNs);
      expect(existsSync(nsFile)).toBe(false);

      await expect(meta.readDoc('session-before-drop')).rejects.toThrow('native_meta_closed');
      await expect(meta.readDocFresh('session-before-drop')).rejects.toThrow('native_meta_closed');
      await expect(meta.listDocs()).rejects.toThrow('native_meta_closed');
      await expect(meta.open(() => {})).rejects.toThrow('native_meta_closed');
      await expect(
        meta.commit({ kind: 'ensure-doc', docId: 'session-after-close' })
      ).rejects.toThrow('native_meta_closed');
      await expect(meta.exportFile()).rejects.toThrow('native_meta_closed');
      await expect(meta.importFile(new Uint8Array())).rejects.toThrow('native_meta_closed');

      expect(createRoomCalls).toBe(0);
      expect(subscribeCalls).toBe(0);
      expect(existsSync(nsFile)).toBe(false);
    } finally {
      (
        connection.client as unknown as {
          createRoom: typeof connection.client.createRoom;
        }
      ).createRoom = origCreateRoom;
      (
        connection.client as unknown as {
          beginFlockChangesSubscription: typeof connection.client.beginFlockChangesSubscription;
        }
      ).beginFlockChangesSubscription = origSubscribe;
    }
  });

  it('close() racing an in-flight start() fails closed with native_meta_closed, releases any created observation, and never throws TypeError', async () => {
    const { connection } = await setup();
    const raceCreateNs = 'ws-meta-race-create';
    const origCreateRoom = connection.client.createRoom.bind(connection.client);
    const origSubscribe = connection.client.beginFlockChangesSubscription.bind(connection.client);
    const origScanPage = connection.client.flockScanPage.bind(connection.client);

    let enteredCreate!: () => void;
    const createEntered = new Promise<void>((resolve) => {
      enteredCreate = resolve;
    });
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    let createRaceSubscribes = 0;

    try {
      (
        connection.client as unknown as {
          createRoom: typeof connection.client.createRoom;
        }
      ).createRoom = async (...args) => {
        if (args[0] === raceCreateNs) {
          enteredCreate();
          await createGate;
        }
        return origCreateRoom(...args);
      };
      (
        connection.client as unknown as {
          beginFlockChangesSubscription: typeof connection.client.beginFlockChangesSubscription;
        }
      ).beginFlockChangesSubscription = (...args) => {
        if (args[0] === raceCreateNs) createRaceSubscribes += 1;
        return origSubscribe(...args);
      };

      const metaA = createNativeWorkspaceMeta(connection.client, raceCreateNs, notCommitted);
      const pendingRead = expect(metaA.readDoc('doc-1')).rejects.toThrow('native_meta_closed');
      const pendingFresh = expect(metaA.readDocFresh('doc-1')).rejects.toThrow(
        'native_meta_closed'
      );
      const pendingOpen = expect(metaA.open(() => {})).rejects.toThrow('native_meta_closed');

      await createEntered;
      await metaA.close();
      releaseCreate();

      await Promise.all([pendingRead, pendingFresh, pendingOpen]);
      expect(createRaceSubscribes).toBe(0);
    } finally {
      (
        connection.client as unknown as {
          createRoom: typeof connection.client.createRoom;
        }
      ).createRoom = origCreateRoom;
      (
        connection.client as unknown as {
          beginFlockChangesSubscription: typeof connection.client.beginFlockChangesSubscription;
        }
      ).beginFlockChangesSubscription = origSubscribe;
    }

    const raceReadyNs = 'ws-meta-race-ready';
    let enteredScan!: () => void;
    const scanEntered = new Promise<void>((resolve) => {
      enteredScan = resolve;
    });
    let releaseScan!: () => void;
    const scanGate = new Promise<void>((resolve) => {
      releaseScan = resolve;
    });
    let releaseCalls = 0;

    try {
      (
        connection.client as unknown as {
          beginFlockChangesSubscription: typeof connection.client.beginFlockChangesSubscription;
        }
      ).beginFlockChangesSubscription = (...args) => {
        const opened = origSubscribe(...args);
        if (args[0] !== raceReadyNs) return opened;
        const origRelease = opened.handle.release.bind(opened.handle);
        return {
          ...opened,
          handle: {
            ...opened.handle,
            release: () => {
              releaseCalls += 1;
              return origRelease();
            },
          },
        };
      };
      (
        connection.client as unknown as {
          flockScanPage: typeof connection.client.flockScanPage;
        }
      ).flockScanPage = async (...args) => {
        if (args[0] === raceReadyNs) {
          enteredScan();
          await scanGate;
        }
        return origScanPage(...args);
      };

      const metaB = createNativeWorkspaceMeta(connection.client, raceReadyNs, notCommitted);
      const pendingRead = expect(metaB.readDoc('doc-1')).rejects.toThrow('native_meta_closed');
      const pendingList = expect(metaB.listDocs()).rejects.toThrow('native_meta_closed');

      await scanEntered;
      await metaB.close();
      releaseScan();

      await Promise.all([pendingRead, pendingList]);
      expect(releaseCalls).toBeGreaterThanOrEqual(1);
    } finally {
      (
        connection.client as unknown as {
          beginFlockChangesSubscription: typeof connection.client.beginFlockChangesSubscription;
        }
      ).beginFlockChangesSubscription = origSubscribe;
      (
        connection.client as unknown as {
          flockScanPage: typeof connection.client.flockScanPage;
        }
      ).flockScanPage = origScanPage;
    }
  });

  it('aborts commit() and importFile() waiting on a pending writer immediately with native_meta_closed when close() is called', async () => {
    const { connection } = await setup();
    const pendingNs = 'ws-meta-pending-writer-close';
    setNativeNamespaceWriter(connection.client, pendingNs, 'pending-writer');
    expect(nativeWriterState(connection.client, pendingNs)).toBe('pending');

    const origReadMany = connection.client.flockReadMany.bind(connection.client);
    const origBatch = connection.client.flockBatchConditional.bind(connection.client);
    const origImport = connection.client.importRoomState.bind(connection.client);
    let readDone!: () => void;
    const readFinished = new Promise<void>((resolve) => {
      readDone = resolve;
    });
    let batchCalls = 0;
    let importCalls = 0;

    try {
      (
        connection.client as unknown as {
          flockReadMany: typeof connection.client.flockReadMany;
        }
      ).flockReadMany = async (...args) => {
        const result = await origReadMany(...args);
        if (args[0] === pendingNs) readDone();
        return result;
      };
      (
        connection.client as unknown as {
          flockBatchConditional: typeof connection.client.flockBatchConditional;
        }
      ).flockBatchConditional = async (...args) => {
        if (args[0] === pendingNs) batchCalls += 1;
        return origBatch(...args);
      };
      (
        connection.client as unknown as {
          importRoomState: typeof connection.client.importRoomState;
        }
      ).importRoomState = async (...args) => {
        if (args[0] === pendingNs) importCalls += 1;
        return origImport(...args);
      };

      const meta = createNativeWorkspaceMeta(connection.client, pendingNs, notCommitted);
      await meta.open(() => {});
      const snapshot = await meta.exportFile();

      let commitSettled = false;
      let commitError: unknown;
      const commitPromise = meta
        .commit({ kind: 'upsert-doc', docId: 'session-pending', patch: { title: 'blocked' } })
        .catch((error: unknown) => {
          commitSettled = true;
          commitError = error;
        });

      await readFinished;
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      expect(commitSettled).toBe(false);
      expect(batchCalls).toBe(0);

      await meta.close();
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      expect(commitSettled).toBe(true);
      await commitPromise;
      expect(commitError).toBeInstanceOf(Error);
      expect(commitError).not.toBeInstanceOf(ExternalMetadataNotCommittedError);
      expect((commitError as Error).message).toBe('native_meta_closed');
      expect(batchCalls).toBe(0);

      const metaForImport = createNativeWorkspaceMeta(connection.client, pendingNs, notCommitted);
      await metaForImport.open(() => {});
      let importSettled = false;
      let importError: unknown;
      const importPromise = metaForImport.importFile(snapshot).catch((error: unknown) => {
        importSettled = true;
        importError = error;
      });
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      expect(importSettled).toBe(false);
      expect(importCalls).toBe(0);

      await metaForImport.close();
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      expect(importSettled).toBe(true);
      await importPromise;
      expect(importError).toBeInstanceOf(Error);
      expect(importError).not.toBeInstanceOf(ExternalMetadataNotCommittedError);
      expect((importError as Error).message).toBe('native_meta_closed');
      expect(importCalls).toBe(0);

      setNativeWriterState(connection.client, pendingNs, 'bound');
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      expect(batchCalls).toBe(0);
      expect(importCalls).toBe(0);
    } finally {
      (
        connection.client as unknown as {
          flockReadMany: typeof connection.client.flockReadMany;
        }
      ).flockReadMany = origReadMany;
      (
        connection.client as unknown as {
          flockBatchConditional: typeof connection.client.flockBatchConditional;
        }
      ).flockBatchConditional = origBatch;
      (
        connection.client as unknown as {
          importRoomState: typeof connection.client.importRoomState;
        }
      ).importRoomState = origImport;
    }
  });

  it("emits by: 'local' for commits from this meta instance and by: 'sync' for external commits", async () => {
    const { dataDir, connection } = await setup();
    const peerClient = await peer(dataDir);
    const testNs = 'ws-meta-local-vs-sync';
    const metaA = createNativeWorkspaceMeta(connection.client, testNs, notCommitted);
    const metaB = createNativeWorkspaceMeta(peerClient, testNs, notCommitted);
    cleanups.push(
      () => metaA.close(),
      () => metaB.close()
    );

    const recordChanges = async (meta: typeof metaA) => {
      type MetaUpdate = Parameters<Parameters<typeof meta.open>[0]>[0];
      type ChangeUpdate = Extract<MetaUpdate, { kind: 'changes' }>;
      const log: ChangeUpdate[] = [];
      const waiters: Array<(u: ChangeUpdate) => void> = [];
      await meta.open((update) => {
        if (update.kind !== 'changes') return;
        log.push(update);
        for (const waiter of [...waiters]) waiter(update);
      });
      return {
        log,
        waitFor: (match: (u: ChangeUpdate) => boolean) => {
          const existing = log.find(match);
          if (existing) return Promise.resolve(existing);
          return new Promise<ChangeUpdate>((resolve) => {
            const check = (u: ChangeUpdate) => {
              if (!match(u)) return;
              const idx = waiters.indexOf(check);
              if (idx >= 0) waiters.splice(idx, 1);
              resolve(u);
            };
            waiters.push(check);
          });
        },
      };
    };

    const a = await recordChanges(metaA);
    const b = await recordChanges(metaB);

    const bSeesLocalDoc = b.waitFor((u) =>
      u.changes.docs.some((doc) => doc.docId === 'session-local')
    );
    await metaA.commit({ kind: 'upsert-doc', docId: 'session-local', patch: { title: 'local' } });
    expect(a.log.find((u) => u.changes.docs.some((d) => d.docId === 'session-local'))?.by).toBe(
      'local'
    );
    expect((await bSeesLocalDoc).by).toBe('sync');

    const bSeesLocalFlock = b.waitFor((u) =>
      u.changes.flockDocs.some((doc) => doc.flockDocId === 'ws:wf:local-flock')
    );
    await metaA.commit({ kind: 'ensure-flock', flockDocId: 'ws:wf:local-flock' });
    expect(
      a.log.find((u) => u.changes.flockDocs.some((d) => d.flockDocId === 'ws:wf:local-flock'))?.by
    ).toBe('local');
    expect((await bSeesLocalFlock).by).toBe('sync');

    const aSeesRemoteDoc = a.waitFor((u) =>
      u.changes.docs.some((doc) => doc.docId === 'session-remote')
    );
    await metaB.commit({
      kind: 'upsert-doc',
      docId: 'session-remote',
      patch: { title: 'remote' },
    });
    expect(b.log.find((u) => u.changes.docs.some((d) => d.docId === 'session-remote'))?.by).toBe(
      'local'
    );
    expect((await aSeesRemoteDoc).by).toBe('sync');

    const batchSpy = vi
      .spyOn(connection.client, 'flockBatchConditional')
      .mockRejectedValueOnce(new Error('rpc failed'));
    try {
      await expect(
        metaA.commit({ kind: 'upsert-doc', docId: 'session-fail', patch: { title: 'fail' } })
      ).rejects.toThrow('rpc failed');
    } finally {
      batchSpy.mockRestore();
    }

    const aSeesFailDoc = a.waitFor((u) =>
      u.changes.docs.some((doc) => doc.docId === 'session-fail')
    );
    await metaB.commit({
      kind: 'upsert-doc',
      docId: 'session-fail',
      patch: { title: 'from-peer' },
    });
    expect((await aSeesFailDoc).by).toBe('sync');
  });
});

describe('natively owned named Flock documents', () => {
  const CATALOG = 'ws:wf:workspace';
  const owner = (client: RepoClient) =>
    createNativeFlockDocs(
      client,
      ns,
      (id) => id === CATALOG,
      (file) => Flock.fromFile(file).exportJson()
    );
  const replica = async (client: RepoClient) => {
    const repo = await LoroRepo.create({ externalFlockDocs: owner(client) });
    cleanups.push(() => repo.destroy());
    return { repo, handle: await repo.openFlockDoc(CATALOG) };
  };
  const until = async (check: () => boolean) => {
    while (!check()) await new Promise((resolve) => setImmediate(resolve));
  };

  it('migrates the legacy body and converges a daemon and a renderer replica', async () => {
    const { dataDir, connection } = await setup();
    const legacy = new Flock('legacy');
    legacy.put(['mcpServer', 'a'], { name: 'a' });
    legacy.delete(['mcpServer', 'gone']);
    await importLegacyRoom(
      connection.client,
      ns,
      { kind: 'flock', id: CATALOG },
      'cli',
      async () => legacy.exportJson() as LegacyFlockBundle
    );
    const daemon = await replica(connection.client);
    const renderer = await replica(await peer(dataDir));
    expect(daemon.handle.flock.get(['mcpServer', 'a'])).toEqual({ name: 'a' });

    daemon.handle.flock.put(['role', 'shared'], 'daemon');
    renderer.handle.flock.put(['role', 'shared'], 'renderer');
    daemon.handle.flock.put(['role', 'daemon'], 1);
    renderer.handle.flock.put(['role', 'renderer'], 2);
    await Promise.all([
      daemon.repo.persistFlockDocNow(CATALOG, daemon.handle.flock),
      renderer.repo.persistFlockDocNow(CATALOG, renderer.handle.flock),
    ]);
    const settled = (flock: Flock) =>
      flock.get(['role', 'daemon']) === 1 && flock.get(['role', 'renderer']) === 2;
    await until(() => settled(daemon.handle.flock) && settled(renderer.handle.flock));
    const native = Flock.fromFile(
      (await connection.client.exportFlockRaw(ns, { kind: 'flock', id: CATALOG })).bytes
    );
    const winner = native.get(['role', 'shared']);
    expect(['daemon', 'renderer']).toContain(winner);
    await until(
      () =>
        daemon.handle.flock.get(['role', 'shared']) === winner &&
        renderer.handle.flock.get(['role', 'shared']) === winner
    );
    expect(native.get(['role', 'daemon'])).toBe(1);
    expect(native.get(['role', 'renderer'])).toBe(2);
  });

  it('keeps a change pending while the host is down and commits it after relaunch', async () => {
    const { dataDir, connection } = await setup();
    const daemon = await replica(connection.client);
    const reconnected = new Promise<void>((resolve) => {
      const stop = connection.client.onConnectionStateChange((state) => {
        if (state === 'connected') {
          stop();
          resolve();
        }
      });
    });
    await killHost(dataDir, 'SIGKILL');
    daemon.handle.flock.put(['row'], 'offline');
    await expect(daemon.repo.persistFlockDocNow(CATALOG, daemon.handle.flock)).rejects.toThrow();
    expect(daemon.handle.flock.get(['row'])).toBe('offline');
    await reconnected;
    await daemon.repo.flush();
    const native = Flock.fromFile(
      (await connection.client.exportFlockRaw(ns, { kind: 'flock', id: CATALOG })).bytes
    );
    expect(native.get(['row'])).toBe('offline');
  });
});

describe('remote Session history reader', () => {
  const DOC = 'session-remote';
  const turn = (index: number, extra: Partial<SessionHistory> = {}): SessionHistory =>
    ({
      id: `turn-${index}`,
      role: index % 2 === 0 ? 'user' : 'assistant',
      timestamp: '2026-01-01T00:00:00Z',
      items: [{ type: 'text', text: `body ${index}` }],
      fileDiff: [],
      ...(index % 2 === 0
        ? { inputConfig: { prompt: 'secret prompt', agentRoleId: 'role-a', mcpServerIds: [] } }
        : { userTurnId: `turn-${index - 1}` }),
      ...extra,
    }) as SessionHistory;
  const until = async (check: () => boolean) => {
    while (!check()) await new Promise((resolve) => setImmediate(resolve));
  };

  /** The daemon's writing replica and a second process's remote reader. */
  async function open() {
    const { dataDir, connection } = await setup();
    const repo = await LoroRepo.create({
      externalDocs: createNativeDocs(connection.client, ns, (id) => id === DOC),
    });
    cleanups.push(() => repo.destroy());
    const { doc } = await repo.openPersistedDoc(DOC);
    const data = createLoroSessionData({ sessionId: 'remote' as SessionId, doc });
    const commit = () => repo.persistDocNow(DOC, doc);
    const port = createNativeRemoteHistoryPort(await peer(dataDir), ns, DOC);
    const remote = createRemoteLoroHistoryReader(port);
    return { data, commit, remote, port };
  }

  it('reads the latest page, turns and outputs as the in-process reader does', async () => {
    const { data, commit, remote } = await open();
    for (let i = 0; i < 90; i++) await data.commands.appendTurn(turn(i));
    await commit();
    const local = await data.history.readLatestDirectoryPage!(40);
    const page = await remote.readLatestDirectoryPage!(40);
    const facts = (rows: typeof page.rows) =>
      rows.map((row) => ({ ...row, inputConfig: row.inputConfig }));
    expect(facts(page.rows)).toEqual(facts(local.rows));
    expect(page).toMatchObject({ startPosition: 50, totalCount: 90, hasMoreOlder: true });
    expect(JSON.stringify(page.rows)).not.toContain('secret prompt');
    const older = await remote.readOlderDirectoryPage!(page.cursor!, 40);
    expect(older.rows.map((row) => row.turnId)).toEqual(
      Array.from({ length: 40 }, (_, i) => `turn-${10 + i}`)
    );
    expect(await remote.readTurn('turn-3')).toEqual(data.history.readTurn('turn-3'));
    expect(await remote.readTurn('turn-404')).toEqual({ state: 'missing' });
    expect(await remote.readTurnOutput('turn-88')).toEqual(data.history.readTurnOutput('turn-88'));
  });

  it('serves concurrent turn reads past the page byte limit as the in-process reader does', async () => {
    const { data, commit, remote } = await open();
    const body = 'y'.repeat(48 * 1024);
    for (let i = 0; i < 60; i++)
      await data.commands.appendTurn(
        turn(i, { items: [{ type: 'text', text: `${i}:${body}` }] } as never)
      );
    await commit();
    await remote.readDirectory(0, 60);
    const ids = ['turn-2', 'turn-3', 'turn-4', 'turn-3', 'turn-30', 'turn-59', 'turn-404'];
    const [reads, range] = await Promise.all([
      Promise.all(ids.map((id) => remote.readTurn(id))),
      remote.readRange(55, 62),
    ]);
    expect(reads).toEqual(ids.map((id) => data.history.readTurn(id)));
    expect(range).toEqual(data.history.readRange(55, 62));
  });

  it('reads display turns, one child run and selected items as the in-process reader does', async () => {
    const { data, commit, remote } = await open();
    const body = 'transcript '.repeat(2000);
    const task = (taskId: string) => ({
      type: 'subagent_task',
      taskId,
      status: 'in_progress',
      run: {
        sessionId: 'root',
        snapshot: {
          state: 'running',
          support: { stream: ['text', 'tool'], progress: false, cancel: false, outputRead: 'none' },
        },
        items: [
          { type: 'tool_call', toolCallId: taskId, status: 'completed', kind: 'edit' },
          { type: 'text', text: `${body}\nLatest action ${taskId}` },
          { type: 'text', text: '   ' },
        ],
      },
    });
    const goal = {
      type: 'goal',
      threadId: 'thread-1',
      turnId: null,
      objective: 'ship',
      status: 'active',
      tokenBudget: null,
      tokensUsed: 1,
      timeUsedSeconds: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    await data.commands.appendTurn(turn(0));
    data.writer.append(
      turn(1, {
        items: [
          { type: 'text', text: 'prose' },
          task('a'),
          goal,
          {
            type: 'tool_call',
            toolCallId: 'top',
            status: 'completed',
            kind: 'read',
            title: 'Read',
          },
          task('b'),
        ],
      } as never)
    );
    await commit();
    await remote.readDirectory(0, 2);
    const display = await remote.readTurnForDisplay!('turn-1');
    expect(display).toEqual(data.history.readTurnForDisplay!('turn-1'));
    expect(JSON.stringify(display)).not.toContain(body);
    expect(JSON.stringify(display)).toContain('Latest action b');
    expect(await remote.readSubagentRun!('turn-1', 'root', 'a')).toEqual(
      data.history.readSubagentRun!('turn-1', 'root', 'a')
    );
    expect(await remote.readSubagentRun!('turn-1', 'other-root', 'a')).toBeUndefined();
    const selected = await remote.readTurnSelectingItems!('turn-1', ['goal', 'tool_call']);
    const whole = data.history.readTurn('turn-1');
    if (selected.state !== 'ready' || whole.state !== 'ready') throw new Error('turn missing');
    expect(selected.turn).toEqual({
      ...whole.turn,
      items: (whole.turn.items as { type: string }[]).filter((item) =>
        ['goal', 'tool_call'].includes(item.type)
      ),
    });
  });

  it('reads a whole directory past the page byte limit and the newest goal as the in-process reader does', async () => {
    const { data, commit, remote, port } = await open();
    const goal = (status: string) => ({
      type: 'goal',
      threadId: 'thread-1',
      turnId: null,
      objective: 'ship the release',
      status,
      tokenBudget: null,
      tokensUsed: 1,
      timeUsedSeconds: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    expect(await readRemoteLatestGoal(port)).toBeNull();
    const big = 'x'.repeat(8192);
    for (let i = 0; i < 400; i++)
      await data.commands.appendTurn(
        i === 41
          ? turn(i, { items: [goal('complete'), goal('active')] } as never)
          : turn(i, i % 2 === 0 ? ({ inputConfig: { agentRoleId: big } } as never) : {})
      );
    await commit();
    const whole = await remote.readDirectory(0, 400);
    expect(whole.map((row) => row.turnId)).toEqual(
      data.history.readDirectory(0, 400).map((row) => row.turnId)
    );
    const latest = await remote.readLatestDirectoryPage!(300);
    expect(latest.rows.map((row) => row.turnId)).toEqual(
      (await data.history.readLatestDirectoryPage!(300)).rows.map((row) => row.turnId)
    );
    const older = await remote.readOlderDirectoryPage!(latest.cursor!, 300);
    expect(older).toMatchObject({ startPosition: 0, hasMoreOlder: false });
    expect(older.rows.map((row) => row.turnId)).toEqual(
      data.history.readDirectory(0, 100).map((row) => row.turnId)
    );
    expect(await readRemoteLatestGoal(port)).toEqual(data.readLatestGoal());
    expect(data.readLatestGoal()).toMatchObject({ status: 'active' });
  });

  it('selects the same visible transcript tail as the in-process history', async () => {
    const { data, commit, port } = await open();
    for (let i = 0; i < 120; i++)
      await data.commands.appendTurn(
        i % 7 === 0
          ? turn(i, { items: [{ type: 'text', text: '   ' }] } as never)
          : i % 11 === 0
            ? turn(i, {
                items: [
                  {
                    type: 'image',
                    imageId: 'synthetic-image',
                    mimeType: 'image/png',
                    sizeBytes: 9,
                  },
                ],
              } as never)
            : turn(i)
      );
    await commit();
    for (const options of [{ limit: 10 }, { limit: 500, reverse: true }]) {
      const local = selectTranscriptHistoryPositions(
        data.writer.readQuery({ transcriptVisibility: true }),
        options
      );
      const remote = await readRemoteHistoryTranscript(port, options);
      expect(remote.positions).toEqual(local.positions);
      expect(remote.hasMore).toBe(local.total > local.positions.length);
      expect(remote.entries).toEqual(
        data.writer.readSelected(() => local.positions, { transcriptVisibility: true })
      );
    }
  });

  it('reads the same rows for the latest transcript turns whatever the history length', async () => {
    const { data, commit, port } = await open();
    let rowsRead = 0;
    const counting: typeof port = {
      ...port,
      readListFields: async (start, end, fields) => {
        const page = await port.readListFields(start, end, fields);
        rowsRead += page.rows.length;
        return page;
      },
    };
    const readTail = async () => {
      rowsRead = 0;
      const result = await readRemoteHistoryTranscript(counting, { limit: 50 });
      return { result, rowsRead };
    };
    for (let i = 0; i < 300; i++) await data.commands.appendTurn(turn(i));
    await commit();
    const short = await readTail();
    for (let i = 300; i < 3000; i++) await data.commands.appendTurn(turn(i));
    await commit();
    const long = await readTail();
    expect(long.rowsRead).toBe(short.rowsRead);
    expect(long.rowsRead).toBeLessThanOrEqual(64 + 50);
    expect(long.result.hasMore).toBe(true);
    expect(long.result.positions).toEqual(Array.from({ length: 50 }, (_, i) => 2950 + i));
    const all = await readRemoteHistoryTranscript(port, { limit: 3000 });
    expect(all.hasMore).toBe(false);
    expect((await readRemoteHistoryTranscript(port, { limit: 2999 })).hasMore).toBe(true);
  });

  it('notifies appends structurally and field edits by turn id, never by content', async () => {
    const { data, commit, remote } = await open();
    for (let i = 0; i < 4; i++) await data.commands.appendTurn(turn(i));
    await commit();
    const changes: SessionDataChange[] = [];
    const observation = remote.observe((change) => changes.push(change));
    await observation.initial;
    await remote.readLatestDirectoryPage!(40);

    await data.commands.appendTurn(turn(4));
    await commit();
    await until(() => changes.some((change) => change.kind === 'structure'));
    expect(changes).toEqual([{ kind: 'structure', from: 4, to: 5 }]);

    await data.commands.applyHistoryAction({
      kind: 'user-status',
      turnId: 'turn-2',
      status: 'failed',
    });
    await commit();
    await until(() => changes.some((change) => change.kind === 'changed'));
    expect(changes.at(-1)).toEqual({ kind: 'changed', ids: ['turn-2'] });
    expect((await remote.readTurn('turn-2')).state).toBe('ready');
    observation.unsubscribe();
  });
});

describe('remote Session writes', () => {
  /** Container kind at every path, then the plain JSON, of a document. */
  const shape = (doc: LoroDoc) => {
    const kinds: Record<string, string> = {};
    const walk = (value: unknown, path: string) => {
      if (!isContainer(value)) return;
      const container = value as Container;
      kinds[path] = container.kind();
      if (container.kind() === 'Map') {
        const map = container as unknown as { keys(): string[]; get(k: string): unknown };
        for (const key of map.keys()) walk(map.get(key), `${path}.${key}`);
      } else if (container.kind() === 'List' || container.kind() === 'MovableList') {
        const list = container as unknown as { length: number; get(i: number): unknown };
        for (let i = 0; i < list.length; i++) walk(list.get(i), `${path}[${i}]`);
      }
    };
    const roots = doc.getShallowValue() as Record<string, unknown>;
    const json = doc.toJSON() as Record<string, unknown>;
    const empty = (value: unknown) =>
      value === undefined ||
      (Array.isArray(value) ? value.length === 0 : Object.keys(value as object).length === 0);
    for (const name of Object.keys(roots)) {
      if (empty(json[name])) continue;
      const kind = String(roots[name]).split(':').pop() ?? '';
      const root =
        kind === 'List'
          ? doc.getList(name)
          : kind === 'MovableList'
            ? doc.getMovableList(name)
            : kind === 'Text'
              ? doc.getText(name)
              : doc.getMap(name);
      walk(root, name);
    }
    return {
      kinds,
      json: Object.fromEntries(Object.entries(json).filter(([, value]) => !empty(value))),
    };
  };

  it('creates the containers the HistoryWriter and the control Mirror create', async () => {
    const { connection } = await setup();
    const client = connection.client;
    const turn = {
      id: 'u-1',
      role: 'user',
      timestamp: '2026-01-01T00:00:00Z',
      status: 'pending',
      items: [{ type: 'text', text: 'hello' }],
      fileDiff: [],
      plan: [{ content: 'step', status: 'pending', priority: 'medium' }],
      inputConfig: { prompt: 'hello', agentRoleId: 'role-a', mcpServerIds: ['m'] },
    } as unknown as SessionHistory;
    const queued = {
      task: 'next',
      userId: 'local:me',
      timestamp: '2026-01-01T00:00:00Z',
      project: { kind: 'local', id: 'p' },
      acpSessionConfig: { prompt: 'next', cliType: 'codex', agentType: 'codex' },
    };

    const local = new LoroDoc();
    createHistoryWriter(local).append(turn);
    const mirror = createSessionControlPlaneMirror({
      doc: local,
      initialState: { session: { id: 'remote' } } as never,
    });
    mirror.setState((draft) => {
      draft.mq = [queued as never];
      draft.humanInputReceipts = { 'u-1': { userId: 'local:me' } } as never;
      draft.cancelRequest = { id: 'c-1', turnId: 'u-1' } as never;
    });
    local.commit();
    await createDocRoom(client, ns, 'session-reference');
    await client.importRoomState(
      ns,
      { kind: 'loro_doc', id: 'session-reference' },
      {
        snapshot: local.export({ mode: 'snapshot' }),
      }
    );

    await createDocRoom(client, ns, 'session-remote-writes');
    const room = { kind: 'loro_doc' as const, id: 'session-remote-writes' };
    await client.applyDocPatch(ns, room, [
      { op: 'arr_splice', path: ['history'], at: 0, del: 0, items: [turn as never] },
      { op: 'arr_splice', path: ['mq'], at: 0, del: 0, items: [queued as never] },
      { op: 'set', path: ['humanInputReceipts', 'u-1'], value: { userId: 'local:me' } },
      { op: 'set', path: ['cancelRequest', 'id'], value: 'c-1' },
      { op: 'set', path: ['cancelRequest', 'turnId'], value: 'u-1' },
    ]);

    const load = async (id: string) =>
      LoroDoc.fromSnapshot((await client.exportLoroRaw(ns, { kind: 'loro_doc', id })).bytes);
    const reference = shape(await load('session-reference'));
    const remote = shape(await load('session-remote-writes'));
    expect(remote.kinds).toEqual(reference.kinds);
    expect(remote.json).toEqual(reference.json);
  });

  const CONTROL_ROOTS = ['mq', 'humanInputReceipts', 'cancelRequest'] as const;
  type Control = Record<(typeof CONTROL_ROOTS)[number], unknown>;
  const until = async (check: () => boolean) => {
    while (!check()) await new Promise((resolve) => setImmediate(resolve));
  };

  /** The daemon's writing replica plus two renderer-side remote views. */
  async function openRemote(docId: string) {
    const { dataDir, connection } = await setup();
    const repo = await LoroRepo.create({
      externalDocs: createNativeDocs(connection.client, ns, (id) => id === docId),
    });
    cleanups.push(() => repo.destroy());
    const { doc } = await repo.openPersistedDoc(docId);
    const daemon = {
      doc,
      data: createLoroSessionData({ sessionId: 'remote' as SessionId, doc }),
      mirror: createSessionControlPlaneMirror({
        doc,
        initialState: { session: { id: 'remote' } } as never,
      }),
      commit: () => repo.persistDocNow(docId, doc),
    };
    const view = async () => {
      const port = shareObservation(createNativeRemoteHistoryPort(await peer(dataDir), ns, docId));
      const control = createRemoteControlState<Control>(port, CONTROL_ROOTS, {} as Control);
      cleanups.push(async () => control.close());
      await control.ready;
      return { port, control, commands: createRemoteHistoryCommands(port) };
    };
    return { daemon, a: await view(), b: await view() };
  }

  it('queues, edits, reorders and removes control rows by identity across replicas', async () => {
    const { daemon, a, b } = await openRemote('session-control');
    const item = (task: string) => ({
      task,
      userId: 'local:me',
      timestamp: '2026-01-01T00:00:00Z',
      acpSessionConfig: { prompt: task, cliType: 'codex', agentType: 'codex' },
    });
    const mq = (state: Control) => (state.mq ?? []) as { $cid?: string; task: string }[];
    await a.control.update((draft) => {
      draft.mq = [...mq(draft), item('one'), item('two')];
      draft.humanInputReceipts = { 'u-1': { userId: 'local:me' } };
    });
    await until(() => mq(b.control.getState()).length === 2);
    const [one, two] = mq(b.control.getState());
    expect(one?.$cid).toEqual(expect.any(String));

    await until(() => (daemon.mirror.getState().mq ?? []).length === 2);
    expect(daemon.mirror.getState().mq?.map((row) => row.$cid)).toEqual([one!.$cid, two!.$cid]);

    daemon.mirror.setState((draft) => {
      draft.mq = (draft.mq ?? []).filter((row) => row.$cid !== one!.$cid);
    });
    daemon.doc.commit();
    await daemon.commit();
    await b.control.update((draft) => {
      draft.mq = mq(draft)
        .map((row) => (row.$cid === two!.$cid ? { ...row, task: 'two (edited)' } : row))
        .concat([item('three') as never]);
    });
    await until(
      () =>
        JSON.stringify(mq(a.control.getState()).map((row) => row.task)) ===
        JSON.stringify(['two (edited)', 'three'])
    );
    expect(daemon.mirror.getState().humanInputReceipts).toEqual({ 'u-1': { userId: 'local:me' } });
  });

  it('commits back-to-back control writes, each against the head the previous one left', async () => {
    const { daemon, a, b } = await openRemote('session-control-burst');
    const item = (task: string) => ({
      task,
      userId: 'local:me',
      timestamp: '2026-01-01T00:00:00Z',
      acpSessionConfig: { prompt: task, cliType: 'codex', agentType: 'codex' },
    });
    const tasks = (state: Control) =>
      ((state.mq ?? []) as { task: string }[]).map((row) => row.task);
    await a.control.update((draft) => {
      draft.mq = [item('zero')];
    });
    const first = a.control.update((draft) => {
      draft.mq = [...((draft.mq ?? []) as unknown[]), item('one')];
    });
    const second = a.control.update((draft) => {
      draft.mq = [...((draft.mq ?? []) as unknown[]), item('two')];
      draft.humanInputReceipts = { 'u-2': { userId: 'local:me' } };
    });
    expect(tasks(a.control.getState())).toEqual(['zero', 'one', 'two']);
    await Promise.all([first, second]);
    expect(tasks(a.control.getState())).toEqual(['zero', 'one', 'two']);
    await until(() => tasks(b.control.getState()).length === 3);
    expect(tasks(b.control.getState())).toEqual(['zero', 'one', 'two']);
    await until(() => (daemon.mirror.getState().mq ?? []).length === 3);
    expect(daemon.mirror.getState().humanInputReceipts).toEqual({ 'u-2': { userId: 'local:me' } });
  });

  it('appends, edits and answers turns with the writer planners under concurrent writes', async () => {
    const { daemon, a } = await openRemote('session-history');
    await daemon.data.commands.appendTurn({
      id: 'u-1',
      role: 'user',
      timestamp: '2026-01-01T00:00:00Z',
      status: 'pending',
      items: [{ type: 'text', text: 'hi' }],
      fileDiff: [],
    } as never);
    await daemon.data.commands.appendTurn({
      id: 'a-1',
      role: 'assistant',
      timestamp: '2026-01-01T00:00:00Z',
      userTurnId: 'u-1',
      items: [
        { type: 'text', text: 'working' },
        {
          type: 'tool_call',
          toolCallId: 'tc-1',
          title: 'Run',
          status: 'pending',
          permissionRequest: { requestId: 'p-1', options: [] },
        },
      ],
      fileDiff: [],
    } as never);
    await daemon.commit();

    const writing = (async () => {
      for (let i = 0; i < 10; i++) {
        await daemon.data.commands.appendTurn({
          id: `n-${i}`,
          role: 'assistant',
          timestamp: '2026-01-01T00:00:00Z',
          items: [{ type: 'text', text: `note ${i}` }],
          fileDiff: [],
        } as never);
        await daemon.commit();
      }
    })();
    const answered = await a.commands.respondPermission(
      'p-1',
      { outcome: 'selected', optionId: 'allow' } as never,
      { turnId: 'a-1' }
    );
    await writing;
    expect(answered).toBe(true);

    await a.commands.appendTurn({
      id: 'u-2',
      role: 'user',
      timestamp: '2026-01-01T00:00:01Z',
      status: 'pending',
      items: [{ type: 'text', text: 'next' }],
      fileDiff: [],
    } as never);
    await a.commands.applyHistoryAction({
      kind: 'user-status',
      turnId: 'u-2',
      status: 'processing',
    } as never);

    await until(() => daemon.data.history.count() === 13);
    const answer = daemon.data.history.readTurn('a-1');
    expect(answer.state).toBe('ready');
    const tool = (
      answer as { turn: { items: { permissionRequest?: { outcome?: unknown } }[] } }
    ).turn.items.find((item) => item.permissionRequest);
    expect(tool?.permissionRequest?.outcome).toEqual({ outcome: 'selected', optionId: 'allow' });
    await until(() => {
      const read = daemon.data.history.readTurn('u-2');
      return read.state === 'ready' && read.turn.status === 'processing';
    });
  });

  it('skips duplicate pre-ready reset reload in createRemoteControlState while honoring live resets', async () => {
    const readPaths: string[] = [];
    let emit:
      | ((
          event:
            | { kind: 'reset' }
            | { kind: 'changes'; changes: readonly { path: readonly (string | number)[] }[] }
        ) => void)
      | null = null;
    let resolveReady!: () => void;
    const readyPromise = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    let valueVersion = 1;
    const port = {
      readPathAt: async (path: readonly (string | number)[]) => {
        readPaths.push(String(path[0]));
        return { value: { v: valueVersion }, roomTxId: valueVersion };
      },
      observePaths: (listener: typeof emit) => {
        emit = listener;
        // Mirror Rust `observe_doc_paths`: emit baseline `reset` before `ready` resolves.
        listener?.({ kind: 'reset' });
        return {
          ready: readyPromise,
          close: () => {},
        };
      },
      applyPatch: async () => ({ roomTxId: 1 }),
      readListFields: async () => ({ len: 0, start: 0, rows: [], roomTxId: 0 }),
    };

    const control = createRemoteControlState<{ session?: { v: number }; control?: { v: number } }>(
      port as never,
      ['session', 'control'],
      {}
    );
    // Pre-ready reset must not have triggered an early reload before `ready` resolves.
    expect(readPaths).toEqual([]);

    resolveReady();
    await control.ready;
    expect(readPaths).toEqual(['session', 'control']);
    expect(control.getState()).toEqual({ session: { v: 1 }, control: { v: 1 } });

    // A live reconnect reset after `ready` must still trigger a fresh reload of all roots.
    valueVersion = 2;
    emit?.({ kind: 'reset' });
    await until(() => control.getState().session?.v === 2);
    expect(readPaths).toEqual(['session', 'control', 'session', 'control']);
    control.close();
  });

  it('delivers the first live reset to createRemoteLoroHistoryReader behind shareObservation', async () => {
    let emit:
      | ((
          event:
            | { kind: 'reset' }
            | { kind: 'changes'; changes: readonly { path: readonly (string | number)[] }[] }
        ) => void)
      | null = null;
    let resolveReady!: () => void;
    const readyPromise = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    const basePort = {
      readPathAt: async () => ({ value: {}, roomTxId: 1 }),
      readPath: async () => ({}),
      applyPatch: async () => ({ frontiers: [] }),
      readListFields: async () => ({ len: 0, start: 0, rows: [], roomTxId: 0 }),
      observePaths: (listener: typeof emit) => {
        emit = listener;
        // Baseline reset emitted before ready, consumed by the first subscriber (`control`).
        listener?.({ kind: 'reset' });
        return { ready: readyPromise, close: () => {} };
      },
    };
    const sharedPort = shareObservation(basePort as never);
    const control = createRemoteControlState<{ session?: Record<string, unknown> }>(
      sharedPort,
      ['session'],
      {}
    );
    resolveReady();
    await control.ready;

    const reader = createRemoteLoroHistoryReader(sharedPort);
    const events: string[] = [];
    const sub = reader.observe((change) => events.push(change.kind));
    await sub.initial;

    // Wait for ready microtasks, then emit the FIRST live reconnect reset.
    await Promise.resolve();
    emit?.({ kind: 'reset' });
    for (let i = 0; i < 4; i += 1) await Promise.resolve();

    expect(events).toEqual(['structure']);
    sub.unsubscribe();
    control.close();
  });

  it('writes the same history as the HistoryWriter for every renderer command', async () => {
    const { connection } = await setup();
    await createDocRoom(connection.client, ns, 'session-parity');
    const port = createNativeRemoteHistoryPort(connection.client, ns, 'session-parity');
    const remote = createRemoteHistoryCommands(port);
    const doc = new LoroDoc();
    const local = createLoroSessionData({ sessionId: 'parity' as SessionId, doc }).commands;
    const user = (id: string, text: string, extra: object = {}) =>
      ({
        id,
        role: 'user',
        timestamp: '2026-01-01T00:00:00Z',
        status: 'pending',
        items: [{ type: 'text', text }],
        fileDiff: [],
        inputConfig: { prompt: text, mcpServerIds: [], configOptionValues: { effort: 'high' } },
        ...extra,
      }) as never;
    const steps: [string, (c: typeof local) => Promise<unknown>][] = [
      ['append user', (c) => c.appendTurn(user('u-1', 'hello'))],
      [
        'append assistant with a request',
        (c) =>
          c.appendTurn({
            id: 'a-1',
            role: 'assistant',
            timestamp: '2026-01-01T00:00:00Z',
            userTurnId: 'u-1',
            items: [
              { type: 'text', text: 'working' },
              {
                type: 'tool_call',
                toolCallId: 'tc-1',
                title: 'Run',
                status: 'pending',
                permissionRequest: { requestId: 'p-1', options: [] },
              },
            ],
            plan: [{ content: 'step', status: 'pending', priority: 'medium' }],
            fileDiff: [],
          } as never),
      ],
      ['replace user', (c) => c.replaceTurn('u-1', user('u-1', 'hello again', { read: true }))],
      [
        'answer request',
        (c) =>
          c.respondPermission('p-1', { outcome: 'selected', optionId: 'allow' } as never, {
            turnId: 'a-1',
          }),
      ],
      [
        'answer again (never overwrites)',
        (c) => c.respondPermission('p-1', { outcome: 'cancelled' } as never),
      ],
      [
        'answer an unknown request',
        (c) => c.respondPermission('p-404', { outcome: 'cancelled' } as never),
      ],
      [
        'status processing',
        (c) =>
          c.applyHistoryAction({
            kind: 'user-status',
            turnId: 'u-1',
            status: 'processing',
          } as never),
      ],
      [
        'guarded status refused once started',
        (c) =>
          c.applyHistoryAction({
            kind: 'user-status',
            turnId: 'u-1',
            status: 'canceled',
            onlyAwaitingStart: true,
          } as never),
      ],
      ['duplicate copy', (c) => c.appendTurn(user('u-1', 'copy'))],
      [
        'status of every copy',
        (c) =>
          c.applyHistoryAction({
            kind: 'user-status',
            turnId: 'u-1',
            status: 'completed',
          } as never),
      ],
      ['invalid append', (c) => c.appendTurn({ id: 'bad', role: 'user', items: 'nope' } as never)],
      ['replace missing', (c) => c.replaceTurn('nope', user('nope', 'x'))],
    ];
    const outcome = async (run: () => Promise<unknown>) => {
      try {
        return { ok: await run() };
      } catch (error) {
        return { error: (error as Error).name };
      }
    };
    for (const [label, step] of steps) {
      const a = await outcome(() => step(local));
      const b = await outcome(() => step(remote as never));
      expect({ label, result: b }).toEqual({ label, result: a });
    }
    const stored = LoroDoc.fromSnapshot(
      (await connection.client.exportLoroRaw(ns, { kind: 'loro_doc', id: 'session-parity' })).bytes
    );
    expect(shape(stored)).toEqual(shape(doc));
  });
});

describe('natively owned Schedule documents', () => {
  it('writes a Schedule in one replica and reads it in another through the same owner', async () => {
    const { dataDir, connection } = await setup();
    const rows = new Map<string, unknown>();
    /** One process's repository over its own connection; the registry rows are shared. */
    const open = async (client: RepoClient) => {
      const repo = await LoroRepo.create({
        externalDocs: createNativeDocs(client, ns, isNativeDocId),
      });
      cleanups.push(() => repo.destroy());
      const opened = new Map<string, LoroDoc>();
      const port: ScheduleRepositoryPort = {
        openPersistedDoc: async (id) => {
          const { doc } = await repo.openPersistedDoc(id);
          opened.set(id, doc);
          return { doc };
        },
        openFlockDoc: async () => ({
          flock: {
            scan: () => [...rows].map(([key, value]) => ({ key: JSON.parse(key), value })),
            get: (key) => rows.get(JSON.stringify(key)),
            set: (key, value) => rows.set(JSON.stringify(key), value),
          },
        }),
        flush: async () => {
          for (const [id, doc] of opened) await repo.persistDocNow(id, doc);
        },
      };
      return new ScheduleRepository(port, ns as never);
    };
    const daemon = await open(connection.client);
    const saved = await daemon.save({
      scheduleId: 'native',
      draft: {
        title: 'Nightly',
        machineId: 'machine',
        trigger: { kind: 'interval', everyMs: 60_000, anchorAt: '2026-01-01T00:00:00Z' },
        agent: { agentConfigId: 'agent', modeId: 'safe' },
        misfirePolicy: { kind: 'skip' },
        overlapPolicy: 'queue_one',
        retryPolicy: { dispatchMaxAttempts: 5, dispatchMaxAgeMs: 86_400_000 },
        prompt: 'summarize the day',
      },
      actorId: 'owner',
      now: 1,
      activationId: 'activation',
      activityId: 'created',
      create: true,
    });
    const desktop = await open(await peer(dataDir));
    expect(await desktop.read('native')).toEqual(saved);
    const stored = LoroDoc.fromSnapshot(
      (await connection.client.exportLoroRaw(ns, { kind: 'loro_doc', id: 'schedule-native' })).bytes
    );
    expect(stored.getText('prompt').toString()).toBe('summarize the day');
  });
});

describe('natively owned Preview comment documents', () => {
  it('imports a replica the owning process never opens, then serves it to a renderer replica', async () => {
    const { dataDir, connection } = await setup();
    const docId = 'preview-comment-session-1';
    const legacy = new LoroDoc();
    legacy.getMap('meta').set('sessionId', 'session-1');
    const turn = legacy.getMap('turns').setContainer('turn-1', new LoroMap());
    turn.set('turnId', 'turn-1');
    const comment = turn.setContainer('comments', new LoroList()).insertContainer(0, new LoroMap());
    comment.set('id', 'comment-1');
    comment.set('body', 'tighten the header');
    legacy.commit();
    const load = async () => ({
      snapshot: legacy.export({ mode: 'snapshot' }),
      version: Object.fromEntries(legacy.oplogVersion().toJSON()),
    });
    expect(await importLegacyDoc(connection.client, ns, docId, 'cli-sqlite', load)).toBe(
      'imported'
    );
    expect(await importLegacyDoc(connection.client, ns, docId, 'cli-sqlite', load)).toBe(
      'already-published'
    );

    const renderer = await LoroRepo.create({
      externalDocs: createNativeDocs(await peer(dataDir), ns, isNativeDocId),
    });
    cleanups.push(() => renderer.destroy());
    const { doc } = await renderer.openPersistedDoc(docId);
    expect(doc.toJSON()).toEqual(legacy.toJSON());
  });
});

describe('native document ownership', () => {
  it('leaves legacy session-comment documents on the legacy store', async () => {
    const { connection } = await setup();
    const repo = await LoroRepo.create({
      externalDocs: createNativeDocs(connection.client, ns, isNativeDocId),
    });
    cleanups.push(() => repo.destroy());
    for (const id of ['session-owned', 'session-comment-legacy']) {
      const { doc } = await repo.openPersistedDoc(id);
      doc.getMap('probe').set('id', id);
      doc.commit();
      await repo.persistDocNow(id, doc);
    }
    const native = await listNativeDocIds(connection.client, ns);
    expect(native).toContain('session-owned');
    expect(native).not.toContain('session-comment-legacy');
  });

  it('supports async host launchers and normalizes loopback NO_PROXY when spawning', async () => {
    const { spawnDetachedHost } = await import('@loro-dev/loro-repo-engine');
    const dataDir = await mkdtemp(join(tmpdir(), 'lody-native-proxy-env-'));
    let capturedEnv: Record<string, string> | undefined;
    const connection = await connectNativeRepo({
      dataDir,
      launcher: async () => ({
        command: process.execPath,
        args: [hostScript],
        env: {
          ...process.env,
          HTTP_PROXY: 'http://127.0.0.1:7890',
          HTTPS_PROXY: 'http://127.0.0.1:7890',
          NO_PROXY: '',
          no_proxy: 'corp.internal',
        },
        spawn: (command, args, env) => {
          capturedEnv = env;
          return spawnDetachedHost(command, args, { env });
        },
      }),
    });
    cleanups.push(async () => {
      const pid = (await connection.client.engineInfo().catch(() => undefined))?.pid;
      await connection.close();
      if (pid) {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {}
      }
      await rm(dataDir, { recursive: true, force: true });
    });
    expect(capturedEnv?.HTTP_PROXY).toBe('http://127.0.0.1:7890');
    expect(capturedEnv?.HTTPS_PROXY).toBe('http://127.0.0.1:7890');
    expect(capturedEnv?.NO_PROXY).toContain('127.0.0.1');
    expect(capturedEnv?.NO_PROXY).toContain('localhost');
    expect(capturedEnv?.NO_PROXY).toContain('::1');
    expect(capturedEnv?.NO_PROXY).toContain('corp.internal');
    expect(capturedEnv?.no_proxy).toBe(capturedEnv?.NO_PROXY);
  });
});

describe('natively owned Prompt Shortcuts', () => {
  const INDEX = `${ns}:shortcut-index`;
  const shortcut = (id: string, slug: string): PromptShortcut => ({
    v: 1,
    id,
    workspaceId: ns,
    ownerUserId: 'member',
    name: slug,
    slug,
    prompt: `Prompt ${slug}`,
    mentions: [],
    scope: {},
    revision: `${id}-rev-1`,
    createdAt: 1,
    updatedAt: 1,
  });
  /** A renderer's repo in native mode: every room is an engine replica, nothing is stored. */
  const nativeRepo = async (client: RepoClient) => {
    const repo = await LoroRepo.create({
      externalFlockDocs: createNativeFlockDocs(
        client,
        ns,
        (id) => isNativeFlockDocId(ns, id),
        (file) => Flock.fromFile(file).exportJson()
      ),
      externalDocs: createNativeDocs(client, ns, isNativeDocId),
    });
    cleanups.push(() => repo.destroy());
    return repo;
  };
  /** The engine's remote: rooms are live while open and the engine uploads. */
  const engineRemote: ShortcutPublicationPort = {
    canWrite: () => true,
    acquire: async () => ({ join: async () => {}, sync: async () => {}, release: async () => {} }),
    dispose: async () => {},
  };
  const open = async (client: RepoClient) => {
    const repo = await nativeRepo(client);
    const store = await LocalShortcutStore.open({ repo, workspaceId: ns, userId: 'member' });
    const runtime = new PromptShortcutRuntime(store, engineRemote);
    cleanups.push(() => runtime.dispose());
    return { repo, store, runtime };
  };
  const until = async (check: () => boolean) => {
    while (!check()) await new Promise((resolve) => setImmediate(resolve));
  };

  it('publishes a saved Shortcut into the engine, and another process lists it', async () => {
    const { dataDir, connection } = await setup();
    const desktop = await open(connection.client);
    await desktop.runtime.save({ value: shortcut('sc-1', 'review'), base: null });
    await desktop.runtime.flush();
    expect(desktop.runtime.getSnapshot().errors).toEqual({});
    expect(desktop.store.get('sc-1')?.operation).toBeNull();

    const index = Flock.fromFile(
      (await connection.client.exportFlockRaw(ns, { kind: 'flock', id: INDEX })).bytes
    );
    expect([...index.scan()].some((row) => JSON.stringify(row.value).includes('review'))).toBe(
      true
    );
    const other = await open(await peer(dataDir));
    expect(other.store.get('sc-1')?.entry.slug).toBe('review');
    await until(() => other.runtime.getSnapshot().entries.some((entry) => entry.id === 'sc-1'));
  });

  it("replays a member's legacy store into the engine once, offline edits and all", async () => {
    const { connection } = await setup();
    const { client } = connection;
    const dir = await mkdtemp(join(tmpdir(), 'lody-shortcut-legacy-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const legacyRepo = await LoroRepo.create({
      storageAdapter: new FileSystemStorageAdaptor({ baseDir: dir }),
    });
    const legacyStore = await LocalShortcutStore.open({
      repo: legacyRepo,
      workspaceId: ns,
      userId: 'member',
    });
    await legacyStore.save({ value: shortcut('sc-1', 'review'), base: null });
    await legacyRepo.flush();
    await legacyRepo.destroy();

    const storage = new FileSystemStorageAdaptor({ baseDir: dir });
    const source = 'renderer:shortcuts.test';
    const replay = () =>
      replayLegacyShortcutStore({
        workspaceId: ns,
        storage,
        signal: new AbortController().signal,
        backlog: {
          begin: async () => [...(await readLegacyBacklogProgress(client, ns, source))],
          settle: (key, outcome) => settleLegacyBacklogItem(client, ns, source, key, outcome),
          end: async () => {},
        },
        commitFlock: async (id, bundle) => {
          await recordNativeShortcutRoom(client, ns, { kind: 'flock', id });
          await commitFlockPayloads(client, ns, id, [bundle]);
        },
        commitDoc: async (id, update) => {
          await recordNativeShortcutRoom(client, ns, { kind: 'loro_doc', id });
          await commitDocUpdates(client, ns, id, [update]);
        },
        waitForRemote: async () => false,
      });
    const first = await replay();
    expect(first).toMatchObject({ refused: [], deferred: [] });
    expect(first?.written).toBeGreaterThanOrEqual(2);
    expect((await replay())?.written).toBe(0);

    const desktop = await open(client);
    expect(desktop.store.get('sc-1')).toMatchObject({ operation: 'save' });
    await desktop.runtime.flush();
    expect(desktop.store.get('sc-1')?.operation).toBeNull();
    const index = Flock.fromFile(
      (await client.exportFlockRaw(ns, { kind: 'flock', id: INDEX })).bytes
    );
    expect([...index.scan()].some((row) => JSON.stringify(row.value).includes('review'))).toBe(
      true
    );
  });

  it('hands every room back on write-back; merging twice creates nothing twice', async () => {
    const { connection } = await setup();
    const desktop = await open(connection.client);
    await desktop.runtime.save({ value: shortcut('sc-1', 'review'), base: null });
    await desktop.runtime.save({ value: shortcut('sc-2', 'ship'), base: null });
    await desktop.runtime.flush();
    const ledger = `shortcut-local:${ns}:member`;
    for (const room of [
      { kind: 'flock' as const, id: INDEX },
      { kind: 'flock' as const, id: ledger },
      { kind: 'loro_doc' as const, id: `${ns}:shortcut:sc-1` },
      { kind: 'loro_doc' as const, id: `${ns}:shortcut:sc-2` },
      { kind: 'loro_doc' as const, id: 'shortcut-working:sc-1' },
    ])
      await recordNativeShortcutRoom(connection.client, ns, room);
    await desktop.store.save({ value: shortcut('sc-3', 'draft'), base: null });

    const dir = await mkdtemp(join(tmpdir(), 'lody-shortcut-handoff-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    expect(await writeNativeShortcutHandoffs(connection.client, ns, dir)).toEqual(['member']);
    const handoff = await readNativeShortcutHandoff(dir, ns, 'member');
    expect(handoff).not.toBeNull();
    expect(await readNativeShortcutHandoff(dir, ns, 'someone-else')).toBeNull();

    const legacy = await LoroRepo.create({});
    cleanups.push(() => legacy.destroy());
    await mergeShortcutHandoffRooms(legacy, handoff!);
    await mergeShortcutHandoffRooms(legacy, handoff!);
    const store = await LocalShortcutStore.open({
      repo: legacy,
      workspaceId: ns,
      userId: 'member',
    });
    expect(
      store
        .list()
        .map((record) => record.entry.slug)
        .sort()
    ).toEqual(['draft', 'review', 'ship']);
    expect(store.get('sc-3')?.operation).toBe('save');
    const catalog = await legacy.acquireFlockDoc(INDEX);
    const published = [...catalog.flock.scan()].filter((row) => row.value !== undefined);
    expect(published).toHaveLength(new Set(published.map((row) => JSON.stringify(row.key))).size);
    await catalog.release();

    expect(await removeNativeShortcutHandoff(dir, ns, 'member', '0'.repeat(64))).toBe(false);
    expect(await readNativeShortcutHandoff(dir, ns, 'member')).not.toBeNull();
    expect(await removeNativeShortcutHandoff(dir, ns, 'member', handoff!.digest)).toBe(true);
    expect(await readNativeShortcutHandoff(dir, ns, 'member')).toBeNull();
  });
});

describe('natively owned Today pages', () => {
  const pageId = getTodayDocId('local:member', '2026-12-05' as TodayDate);
  /** One device's renderer: a replica through the engine, with the editor's outline and undo. */
  const open = async (client: RepoClient) => {
    const repo = await LoroRepo.create({
      externalDocs: createNativeDocs(client, ns, isNativeDocId),
    });
    cleanups.push(() => repo.destroy());
    const { doc } = await repo.openPersistedDoc(pageId);
    const outline = openTodayOutline(doc);
    const undo = createTodayPageUndo(doc, { setTimer: () => () => {} });
    cleanups.push(async () => {
      undo.dispose();
      outline.dispose();
    });
    const texts = () => outline.getAllNodes().map((node) => node.text);
    const type = (index: number, at: number, value: string) => {
      const node = outline.getAllNodes()[index]!;
      undo.editText(outline.getText(node.id)!, (text) => text.insert(at, value));
      undo.endGroup();
    };
    return { repo, doc, outline, undo, texts, type, save: () => repo.persistDocNow(pageId, doc) };
  };
  const until = async (check: () => boolean) => {
    while (!check()) await new Promise((resolve) => setImmediate(resolve));
  };

  it('undoes only this device’s edits while another device edits the same page', async () => {
    const { dataDir, connection } = await setup();
    const a = await open(connection.client);
    a.undo.structural(() => a.outline.insertFirst('plan'));
    await a.save();
    const b = await open(await peer(dataDir));
    await until(() => b.texts()[0] === 'plan');

    a.type(0, 4, ' A');
    b.type(0, 0, 'B ');
    await Promise.all([a.save(), b.save()]);
    await until(() => a.texts()[0] === 'B plan A' && b.texts()[0] === 'B plan A');

    expect(a.undo.undo()).toBe(true);
    expect(a.texts()[0]).toBe('B plan');
    await a.save();
    await until(() => b.texts()[0] === 'B plan');
    expect(a.undo.redo()).toBe(true);
    expect(a.texts()[0]).toBe('B plan A');
    await a.save();
    await until(() => b.texts()[0] === 'B plan A');
    expect(b.undo.undo()).toBe(true);
    expect(b.texts()[0]).toBe('plan A');
  });

  it('merges concurrent edits of one line from two devices', async () => {
    const { dataDir, connection } = await setup();
    const a = await open(connection.client);
    a.undo.structural(() => a.outline.insertFirst('base'));
    await a.save();
    const b = await open(await peer(dataDir));
    await until(() => b.texts()[0] === 'base');
    a.type(0, 0, 'a-');
    b.type(0, 4, '-b');
    a.undo.structural(() => a.outline.split(a.outline.getAllNodes()[0]!.id, 6));
    await Promise.all([a.save(), b.save()]);
    await until(() => JSON.stringify(a.doc.toJSON()) === JSON.stringify(b.doc.toJSON()));
    expect(a.texts().join('|')).toContain('a-base');
    expect(a.texts().join('')).toContain('-b');
  });

  it('keeps an edit made while the host is down and commits it once the host is back', async () => {
    const { dataDir, connection } = await setup();
    const a = await open(connection.client);
    a.undo.structural(() => a.outline.insertFirst('online'));
    await a.save();
    const reconnected = new Promise<void>((resolve) => {
      const stop = connection.client.onConnectionStateChange((state) => {
        if (state === 'connected') {
          stop();
          resolve();
        }
      });
    });
    await killHost(dataDir, 'SIGKILL');
    a.type(0, 6, ' offline');
    await expect(a.save()).rejects.toThrow();
    expect(a.texts()[0]).toBe('online offline');
    await reconnected;
    await a.repo.flush();
    const stored = LoroDoc.fromSnapshot(
      (await connection.client.exportLoroRaw(ns, { kind: 'loro_doc', id: pageId })).bytes
    );
    expect(openTodayOutline(stored).getAllNodes()[0]?.text).toBe('online offline');
    const b = await open(await peer(dataDir));
    expect(b.texts()).toEqual(['online offline']);
  });

  it('requires route_tail, room_expiry, and sync_rooms_pull_only and supports expiry + Today routing on 0.2.0-next.3', async () => {
    expect(REQUIRED_NATIVE_ENGINE_CAPABILITIES).toEqual(
      expect.arrayContaining(['route_tail', 'room_expiry', 'sync_rooms_pull_only'])
    );
    const { dataDir, connection } = await setup();
    const endpoint = await readEngineEndpoint(dataDir);
    expect(engineSatisfies(endpoint, REQUIRED_NATIVE_ENGINE_CAPABILITIES)).toBe(true);
    for (const omitted of ['route_tail', 'room_expiry', 'sync_rooms_pull_only']) {
      expect(
        engineSatisfies(
          {
            ...endpoint,
            capabilities: endpoint.capabilities.filter((cap) => cap !== omitted),
          },
          REQUIRED_NATIVE_ENGINE_CAPABILITIES
        )
      ).toBe(false);
    }
    expect(await nativeRoutesTodayPages(connection.client)).toBe(true);
    const fiRoom = { kind: 'flock' as const, id: `${ns}:fi:s-expiry` };
    await connection.client.createRoom(ns, fiRoom, 'plaintext');
    expect(await setNativeRoomExpiry(connection.client, ns, fiRoom, 60_000)).toBe(true);
  });

  it('coalesces concurrent same-turn cold pulls with pullOnly and passes pullOnly in pullNativeRooms', async () => {
    const calls: Array<{
      namespace: string;
      rooms: readonly { kind: string; id: string }[];
      remoteId: string | undefined;
      options: { pullOnly?: boolean } | undefined;
    }> = [];
    const fakeClient = {
      syncRooms: async (
        namespace: string,
        rooms: readonly { kind: string; id: string }[],
        remoteId?: string,
        options?: { pullOnly?: boolean }
      ) => {
        calls.push({ namespace, rooms, remoteId, options });
        return { pulledRooms: rooms.length, pushedRows: 0, blockedRooms: 0 };
      },
    } as unknown as RepoClient;
    setNativeNamespaceRemote(fakeClient, ns, 'remote-1');
    const r1 = { kind: 'loro_doc' as const, id: 'session-a' };
    const r2 = { kind: 'loro_doc' as const, id: 'session-b' };
    const r3 = { kind: 'loro_doc' as const, id: 'session-c' };
    await Promise.all([
      syncNativeColdRooms(fakeClient, ns, [r1], { once: true }),
      syncNativeColdRooms(fakeClient, ns, [r2, r1], { once: true }),
      syncNativeColdRooms(fakeClient, ns, [r3], { once: true }),
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.options).toEqual({ pullOnly: true });
    expect(calls[0]!.rooms.map((r) => r.id).sort()).toEqual([
      'session-a',
      'session-b',
      'session-c',
    ]);
    await syncNativeColdRooms(fakeClient, ns, [r1, r2], { once: true });
    expect(calls).toHaveLength(1);
    expect(await pullNativeRooms(fakeClient, ns, [r1])).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.options).toEqual({ pullOnly: true });
  });

  it('projects legacy 2-element whole-row metadata beneath 3-element overrides in snapshots, deltas, and fresh reads', async () => {
    const { connection } = await setup();
    const legacyNs = 'ws-meta-legacy-row';
    await connection.client.createRoom(legacyNs, META_ROOM, 'plaintext');
    await connection.client.flockBatch(legacyNs, META_ROOM, [
      { op: 'put', key: ['e', 'session-legacy-parent'], value: true },
      {
        op: 'put',
        key: ['m', 'session-legacy-parent'],
        value: {
          machineId: 'machine-legacy',
          userId: 'user-legacy',
          isArchived: false,
          title: 'Legacy Title',
        },
      },
      { op: 'put', key: ['m', 'session-legacy-parent', 'title'], value: 'Updated Title' },
    ]);

    const meta = createNativeWorkspaceMeta(connection.client, legacyNs, notCommitted);
    cleanups.push(() => meta.close());

    type MetaUpdate = Parameters<Parameters<typeof meta.open>[0]>[0];
    const updates: MetaUpdate[] = [];
    const { snapshot, unsubscribe } = await meta.open((update) => {
      updates.push(update);
    });
    cleanups.push(async () => unsubscribe());

    const parent = snapshot.docs.find((doc) => doc.docId === 'session-legacy-parent');
    expect(parent?.meta).toEqual({
      machineId: 'machine-legacy',
      userId: 'user-legacy',
      isArchived: false,
      title: 'Updated Title',
    });

    const fresh = await meta.readDocFresh('session-legacy-parent');
    expect(fresh?.meta).toEqual(parent?.meta);

    // Per-field archive followed by a late legacy 2-element delta must keep isArchived: true.
    await meta.commit({
      kind: 'upsert-doc',
      docId: 'session-legacy-parent',
      patch: { isArchived: true },
    });
    await connection.client.flockBatch(legacyNs, META_ROOM, [
      {
        op: 'put',
        key: ['m', 'session-legacy-parent'],
        value: {
          machineId: 'machine-legacy',
          userId: 'user-legacy',
          isArchived: false,
          createdAt: '2026-01-01T00:00:00Z',
        },
      },
    ]);
    await vi.waitFor(() => {
      const latest = [...updates]
        .reverse()
        .find(
          (u) =>
            u.kind === 'changes' &&
            u.changes.docs.some(
              (d) =>
                d.docId === 'session-legacy-parent' && d.meta.createdAt === '2026-01-01T00:00:00Z'
            )
        );
      expect(latest).toBeDefined();
      if (latest?.kind === 'changes') {
        const doc = latest.changes.docs.find((d) => d.docId === 'session-legacy-parent');
        expect(doc?.meta.isArchived).toBe(true);
        expect(doc?.meta.machineId).toBe('machine-legacy');
      }
    });
  });
});
