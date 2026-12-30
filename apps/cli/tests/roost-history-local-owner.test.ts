import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { Identity } from '@loro-dev/roost';
import { fromApplicationJson } from '@loro-dev/roost/lody-history';
import { createRoostHistoryReader, type SessionEntry } from '@lody/shared/session-data';
import {
  RoostDispatchIndex,
  inspectHistoryEntry,
  type RoostDispatchRow,
} from '../src/session/roost-dispatch-index';
import { dispatchEntry } from '../src/session/session-dispatch-history';
import { createRoostReadPort } from '../src/session/roost-history-port';
import { RoostNativeClient } from '@loro-dev/roost-node';
import { reportRoostHistoryFailure } from '../src/session/roost-history-diagnostics';
import {
  loadRoostOwnerLegacy,
  roostIdentityDatabasePath,
} from '../src/session/roost-writer-identity';

function readStoredSeedHex(dbPath: string): string {
  const db = new Database(roostIdentityDatabasePath(dbPath), { readonly: true });
  try {
    return (db.prepare('SELECT seedHex FROM writer_identity').get() as { seedHex: string }).seedHex;
  } finally {
    db.close();
  }
}

describe('application-managed Roost writer identity', () => {
  it('persists a replica identity and reopens sealed, branched history without a credential store', async () => {
    const { RoostHistoryGeneration } = await import('../src/session/roost-history-generation');
    const directory = await mkdtemp(join(tmpdir(), 'lody-roost-identity-'));
    const dbPath = join(directory, 'history.db');
    let client: RoostNativeClient | undefined;
    try {
      const { ownerId: owner } = await loadRoostOwnerLegacy(dbPath);
      client = new RoostNativeClient({
        dbPath,
        owner,
        allowedOwners: [owner],
        clockMs: 1_700_000_000_000n,
        maxQueuedRequests: 16,
        maxQueuedBytes: 8 * 1024 * 1024,
      });
      await client.ready;
      const generation = new RoostHistoryGeneration(client, owner, 'shared-session');
      await generation.replace(
        [
          {
            id: 'member-a-input',
            role: 'user',
            userId: 'member-a',
            author: { v: 1, kind: 'human', userId: 'member-a' },
            timestamp: '2026-10-11T00:00:00.000Z',
            items: [{ type: 'text', text: 'Synthetic first member input' }],
            finished: true,
          },
          {
            id: 'member-b-input',
            role: 'user',
            userId: 'member-b',
            author: { v: 1, kind: 'human', userId: 'member-b' },
            timestamp: '2026-10-11T00:00:01.000Z',
            items: [{ type: 'text', text: 'Synthetic second member input' }],
            finished: true,
          },
        ],
        'synthetic-branch'
      );
      const before = await generation.history.readVisiblePrimaries();
      expect(before).toHaveLength(2);
      await client.close();
      client = undefined;

      const { ownerId: restored } = await loadRoostOwnerLegacy(dbPath);
      expect(restored).toEqual(owner);
      // The stored seed signed wire v1. Every frame publishes its owner, so only the derived
      // public key may leave the identity database.
      const storedSeed = readStoredSeedHex(dbPath);
      expect(Buffer.from(restored).toString('hex')).not.toBe(storedSeed);
      expect(restored).toEqual(Identity.fromLegacySeed(Buffer.from(storedSeed, 'hex')).owner());
      client = new RoostNativeClient({
        dbPath,
        owner: restored,
        allowedOwners: [owner],
        clockMs: 1_700_000_000_000n,
        maxQueuedRequests: 16,
        maxQueuedBytes: 8 * 1024 * 1024,
      });
      await client.ready;
      const reopened = new RoostHistoryGeneration(client, owner, 'shared-session');
      await reopened.resolve();
      const after = await reopened.history.readVisiblePrimaries();
      expect(after.map((item) => item.primary.businessId)).toEqual(
        before.map((item) => item.primary.businessId)
      );
      const port = createRoostReadPort(reopened.history, () => ({
        initial: port.readProjectedMessages(),
        unsubscribe: () => {},
      }));
      const reader = createRoostHistoryReader(port);
      expect((await reader.readAll()).map(({ userId, author }) => ({ userId, author }))).toEqual([
        { userId: 'member-a', author: { v: 1, kind: 'human', userId: 'member-a' } },
        { userId: 'member-b', author: { v: 1, kind: 'human', userId: 'member-b' } },
      ]);
      if (process.platform !== 'win32') {
        expect((await stat(roostIdentityDatabasePath(dbPath))).mode & 0o777).toBe(0o600);
      }
    } finally {
      await client?.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('serializes first enrollment across independent workers and isolates different replicas', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'lody-roost-identity-race-'));
    const dbPath = join(directory, 'history.db');
    const moduleUrl = new URL('../src/session/roost-writer-identity.ts', import.meta.url).href;
    const tsxUrl = import.meta.resolve('tsx/esm/api');
    const workers = Array.from(
      { length: 3 },
      () =>
        new Worker(
          new URL(
            `data:text/javascript,${encodeURIComponent(`
              import { once } from 'node:events';
              import { parentPort, workerData } from 'node:worker_threads';
              import { tsImport } from ${JSON.stringify(tsxUrl)};
              const { loadRoostOwnerLegacy } = await tsImport(workerData.moduleUrl, {
                parentURL: workerData.moduleUrl,
                tsconfig: false,
              });
              const start = once(parentPort, 'message');
              parentPort.postMessage({ kind: 'ready' });
              await start;
              const { ownerId: owner } = await loadRoostOwnerLegacy(workerData.dbPath);
              parentPort.postMessage({ kind: 'owner', value: Buffer.from(owner).toString('hex') });
              parentPort.close();
            `)}`
          ),
          { workerData: { dbPath, moduleUrl }, execArgv: [] }
        )
    );
    try {
      await Promise.all(workers.map((worker) => once(worker, 'message')));
      const results = workers.map((worker) => once(worker, 'message'));
      for (const worker of workers) worker.postMessage('start');
      const owners = (await Promise.all(results)).map(([message]) => message.value as string);
      const restored = await loadRoostOwnerLegacy(dbPath);
      expect(owners).toEqual(Array(3).fill(Buffer.from(restored.ownerId).toString('hex')));
      const another = await loadRoostOwnerLegacy(join(directory, 'another.db'));
      expect(another.ownerId).not.toEqual(restored.ownerId);
    } finally {
      await Promise.all(workers.map((worker) => worker.terminate()));
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(['missing-row', 'damaged-seed', 'wrong-owner', 'future-version'] as const)(
    'refuses %s without replacing the saved identity or exposing signing material',
    async (damage) => {
      const directory = await mkdtemp(join(tmpdir(), 'lody-roost-identity-invalid-'));
      const dbPath = join(directory, 'history.db');
      try {
        await loadRoostOwnerLegacy(dbPath);
        const seedHex = readStoredSeedHex(dbPath);
        const filename = roostIdentityDatabasePath(dbPath);
        const db = new Database(filename);
        try {
          if (damage === 'missing-row') db.exec('DELETE FROM writer_identity');
          if (damage === 'damaged-seed') db.exec("UPDATE writer_identity SET seedHex = 'invalid'");
          if (damage === 'wrong-owner')
            db.prepare('UPDATE writer_identity SET ownerHex = ?').run('00'.repeat(32));
          if (damage === 'future-version') db.exec('UPDATE writer_identity SET version = 2');
        } finally {
          db.close();
        }
        const before = await readFile(filename);
        const error = await loadRoostOwnerLegacy(dbPath).catch((failure: unknown) => failure);
        expect(error).toMatchObject({ code: 'identityInvalid' });
        const records: unknown[] = [];
        const diagnostic = reportRoostHistoryFailure(
          error,
          { stage: 'initialize' },
          {
            error: (_label: unknown, record: unknown) => records.push(record),
          }
        );
        expect(diagnostic.code).toBe('identityInvalid');
        expect(diagnostic.message).toContain('diagnostic=');
        expect(JSON.stringify(records)).not.toContain(seedHex);
        expect(diagnostic.message).not.toContain(directory);
        expect(await readFile(filename)).toEqual(before);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  );

  it('refuses legacy history and identity replacement, while retaining the original database', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'lody-roost-identity-legacy-'));
    const dbPath = join(directory, 'history.db');
    try {
      const old = new RoostNativeClient({
        dbPath,
        owner: Identity.fromLegacySeed(new Uint8Array(32).fill(13)).owner(),
        allowedOwners: [Identity.fromLegacySeed(new Uint8Array(32).fill(13)).owner()],
        clockMs: 1_700_000_000_000n,
        maxQueuedRequests: 16,
        maxQueuedBytes: 8 * 1024 * 1024,
      });
      try {
        await old.ready;
        await old.stream('synthetic-legacy').create([], '{}');
      } finally {
        await old.close();
      }
      const before = await readFile(dbPath);
      await expect(loadRoostOwnerLegacy(dbPath)).rejects.toMatchObject({
        code: 'identityMissing',
      });
      expect(await readFile(dbPath)).toEqual(before);
      const freshPath = join(directory, 'fresh.db');
      const { ownerId: owner } = await loadRoostOwnerLegacy(freshPath);
      await expect(
        loadRoostOwnerLegacy(freshPath, new Uint8Array(32).fill(23))
      ).rejects.toMatchObject({ code: 'identityConflict' });
      expect(await loadRoostOwnerLegacy(freshPath)).toEqual({ ownerId: owner });
      await writeFile(freshPath, 'synthetic existing history');
      await rm(roostIdentityDatabasePath(freshPath));
      await expect(loadRoostOwnerLegacy(freshPath)).rejects.toMatchObject({
        code: 'identityMissing',
      });
      expect(await readFile(freshPath, 'utf8')).toBe('synthetic existing history');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('reports storage failure without creating a replacement writer', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'lody-roost-identity-storage-'));
    try {
      const blocked = join(directory, 'not-a-directory');
      await writeFile(blocked, 'synthetic blocked application data');
      await expect(loadRoostOwnerLegacy(join(blocked, 'history.db'))).rejects.toMatchObject({
        code: 'identityStorage',
      });
      expect(await readFile(blocked, 'utf8')).toBe('synthetic blocked application data');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('local Roost owner adapter', () => {
  const workerClient = (workerUrl: URL) =>
    new RoostNativeClient({
      dbPath: join(tmpdir(), 'synthetic-roost-worker.db'),
      owner: Identity.fromLegacySeed(new Uint8Array(32).fill(7)).owner(),
      allowedOwners: [],
      maxQueuedRequests: 4,
      maxQueuedBytes: 1024 * 1024,
      workerUrl,
    });
  const workerSource = (body: string) =>
    new URL(
      `data:text/javascript,${encodeURIComponent(
        `import { parentPort } from 'node:worker_threads'; ${body}`
      )}`
    );

  it('retains the original Worker initialization exception and its cause', async () => {
    const client = workerClient(
      workerSource(
        `throw new Error('synthetic Worker startup failure', { cause: new Error('synthetic missing dependency') });`
      )
    );
    try {
      await expect(client.ready).rejects.toMatchObject({
        code: 'workerFailed',
        cause: {
          message: 'synthetic Worker startup failure',
          cause: { message: 'synthetic missing dependency' },
        },
      });
      await client.exited;
      expect(client.failure?.cause).toMatchObject({ message: 'synthetic Worker startup failure' });
      expect(Object.keys(client.failure ?? {})).not.toContain('cause');
    } finally {
      await client.close().catch(() => undefined);
    }
  });

  it('keeps a real binding-load fault instead of reducing it to nativeUnavailable', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'lody-roost-load-fault-'));
    const workerUrl = new URL('worker.mjs', import.meta.resolve('@loro-dev/roost-node'));
    await writeFile(join(directory, 'worker.mjs'), await readFile(workerUrl));
    await writeFile(
      join(directory, 'binding.cjs'),
      `throw new Error('synthetic binding load failure', { cause: new Error('synthetic missing library') });`
    );
    const client = workerClient(pathToFileURL(join(directory, 'worker.mjs')));
    try {
      await expect(client.ready).rejects.toMatchObject({
        code: 'nativeUnavailable',
        cause: {
          message: 'synthetic binding load failure',
          cause: { message: 'synthetic missing library' },
        },
      });
    } finally {
      await client.close().catch(() => undefined);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(['throw', 'exit'] as const)(
    'preserves dispatched and queued outcomes after a Worker %s',
    async (kind) => {
      const client = workerClient(
        workerSource(`
      parentPort.postMessage({ kind: 'ready', owner: '00'.repeat(32) });
      parentPort.on('message', () => {
        ${kind === 'throw' ? "throw new Error('synthetic write failure');" : 'process.exit(23);'}
      });
    `)
      );
      try {
        await client.ready;
        const stream = client.stream('synthetic-history');
        const outcomes = await Promise.allSettled([
          stream.create([], '{}'),
          stream.latestTurnHeaders(1n),
        ]);
        const failed = outcomes.map((outcome) => {
          expect(outcome.status).toBe('rejected');
          if (outcome.status !== 'rejected') throw new Error('Worker failure was lost');
          return outcome.reason as Error;
        });
        expect(failed[0]).toMatchObject({ code: 'unknownOutcome' });
        expect(failed[1]).toMatchObject({ code: 'notDispatched' });
        const records: unknown[] = [];
        const logger = {
          error: (_label: unknown, record: unknown) => {
            records.push(record);
          },
        };
        const failure = reportRoostHistoryFailure(failed[0], { stage: 'write' }, logger);
        const queued = reportRoostHistoryFailure(failed[1], { stage: 'write' }, logger);
        expect(failure.diagnosticId).toBe(queued.diagnosticId);
        expect(failure.message).toContain('diagnostic=');
        expect(failure.message).not.toContain('synthetic write failure');
        expect(JSON.stringify(records)).toContain(
          kind === 'throw' ? 'synthetic write failure' : 'code 23'
        );
        await expect(stream.latestTurnHeaders(1n)).rejects.toMatchObject({
          code: 'closed',
          cause: { code: kind === 'throw' ? 'workerFailed' : 'workerExited' },
        });
        expect((await client.exited).code).toBe(kind === 'exit' ? 23 : 1);
      } finally {
        await client.close().catch(() => undefined);
      }
    }
  );

  it('projects physical successor segments into one logical Lody turn', async () => {
    const { NodeLodyHistory } = await import('@loro-dev/roost/lody-history');
    const directory = await mkdtemp(join(tmpdir(), 'lody-roost-local-'));
    const seed = new Uint8Array(32).fill(7);
    const identity = Identity.fromLegacySeed(seed);
    const client = new RoostNativeClient({
      dbPath: join(directory, 'history.db'),
      owner: Identity.fromLegacySeed(seed).owner(),
      allowedOwners: [identity.owner()],
      clockMs: 1_700_000_000_000n,
      maxQueuedRequests: 16,
      maxQueuedBytes: 8 * 1024 * 1024,
    });

    try {
      await client.ready;
      const history = new NodeLodyHistory(client.stream('lody-adapter'), identity.owner());
      const accept = (businessId: string, segmentId: string, content: unknown) =>
        history.accept({
          kind: 'message' as const,
          businessId,
          segmentId,
          parents: [],
          content: fromApplicationJson(content),
        });

      await accept('user-1', 'primary', {
        role: 'user',
        timestamp: '2026-10-03T00:00:00.000Z',
        items: [{ type: 'text', text: 'hello' }],
      });
      await accept('assistant-1', 'primary', {
        role: 'assistant',
        timestamp: '2026-10-03T00:00:01.000Z',
        userTurnId: 'user-1',
        items: [{ type: 'text', text: 'first' }],
        finished: false,
      });
      await accept('assistant-1', 'late-output', {
        items: [{ type: 'text', text: 'late' }],
        finished: true,
      });

      const port = createRoostReadPort(history, () => ({
        initial: port.readProjectedMessages(),
        unsubscribe: () => {},
      }));
      const physical = await port.readProjectedMessages();
      const reader = createRoostHistoryReader(port);
      const logical = await reader.readAll();

      expect(physical).toHaveLength(3);
      expect(logical).toHaveLength(2);
      expect(logical[1]).toMatchObject({
        id: 'assistant-1',
        role: 'assistant',
        finished: true,
      });
      expect(logical[1]?.items).toEqual([
        { type: 'text', text: 'first' },
        { type: 'text', text: 'late' },
      ]);
    } finally {
      await client.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 30000);
});

describe('legacy Rust turn record read-only projection', () => {
  async function withLegacySessionFixture(options: {
    readonly workspaceId: string;
    readonly sessionId: string;
    readonly seed: (args: {
      readonly streamId: string;
      readonly owner: Uint8Array;
      readonly client: RoostNativeClient;
    }) => Promise<void>;
    readonly run: (args: {
      readonly dbPath: string;
      readonly streamId: string;
      readonly owner: Uint8Array;
      readonly services: Awaited<
        ReturnType<
          (typeof import('../src/session/roost-node-session'))['createRoostNodeSessionServices']
        >
      >;
    }) => Promise<void>;
  }) {
    const [
      { LoroRepo },
      { getLoroSessionHistoryStreamId, getSessionRoomId, SessionStatusFactory },
      { SessionDocument },
      { createRoostNodeSessionServices },
    ] = await Promise.all([
      import('loro-repo'),
      import('@lody/shared'),
      import('../src/lib/loro/doc'),
      import('../src/session/roost-node-session'),
    ]);
    const directory = await mkdtemp(join(tmpdir(), 'lody-roost-legacy-rust-'));
    const dbPath = join(directory, 'history.sqlite3');
    const workspaceId = options.workspaceId as import('@lody/shared').WorkspaceId;
    const sessionId = options.sessionId as import('@lody/shared').SessionId;
    const streamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
    const { ownerId: owner } = await loadRoostOwnerLegacy(dbPath);
    const writer = new RoostNativeClient({
      dbPath,
      owner,
      allowedOwners: 'any',
      clockMs: 1_700_000_000_000n,
      maxQueuedRequests: 16,
      maxQueuedBytes: 8 * 1024 * 1024,
    });
    try {
      await writer.ready;
      await options.seed({ streamId, owner, client: writer });
    } finally {
      await writer.close();
    }

    const repo = await LoroRepo.create({});
    const roomId = getSessionRoomId(sessionId);
    await repo.upsertDocMeta(roomId, {
      id: sessionId,
      historyBackend: 'roost',
      userId: 'local:0123456789abcdef0123456789abcdef',
      machineId: 'local-machine',
      status: SessionStatusFactory.idle(),
    });
    const doc = new SessionDocument(
      repo,
      sessionId,
      (room) => repo.unloadDoc(room),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      workspaceId
    );
    doc.handle = await repo.openPersistedDoc(roomId);
    doc.composeSessionData(doc.handle.doc, undefined, { historyBackend: 'roost' });
    const services = await createRoostNodeSessionServices(doc, { dbPath });
    try {
      await options.run({ dbPath, streamId, owner, services });
    } finally {
      await services.dispose?.();
      await doc.destroy({ preserveStatus: true });
      await repo.destroy();
      await rm(directory, { recursive: true, force: true });
    }
  }

  it('projects a local legacy Rust turn into two processed messages across read and paging APIs without rewriting raw frames', async () => {
    const [
      { NodeLodyHistory },
      {
        MessageAuthorSchema,
        HistoryWriteError,
        isSessionHistoryPendingForDispatch,
        isSessionHistoryStatusAwaitingStart,
      },
      { dispatchEntry, isDispatchCandidate },
      { LEGACY_RUST_DEFAULT_TIMESTAMP },
    ] = await Promise.all([
      import('@loro-dev/roost/lody-history'),
      import('@lody/shared'),
      import('../src/session/session-dispatch-history'),
      import('../src/session/roost-legacy-rust-projection'),
    ]);

    const turnId = 'rust-turn-1';
    const rawPrimary = {
      id: turnId,
      lodyTurnId: turnId,
      authorUserId: 'local:0123456789abcdef0123456789abcdef',
      userPrompt: 'Hello from standalone Rust inbox',
      assistantBlocks: [
        { kind: 'text', text: 'Working on it' },
        {
          kind: 'tool_call',
          tool_call_id: 'tc-1',
          title: 'Exec command',
          status: 'completed',
          tool_kind: 'execute',
          tool_name: 'exec_command',
          raw_input: { command: 'echo hi' },
          locations: [],
        },
        {
          kind: 'permission_request',
          request_id: 'req-1',
          tool_call_id: 'tc-1',
          resolved_option_id: 'allow_once',
        },
      ],
      outcome: 'finished',
    };
    let turnHex = '';
    let initialCursor = 0n;

    await withLegacySessionFixture({
      workspaceId: 'lw_0123456789abcdef0123456789abcdef',
      sessionId: 'sess-legacy-rust-1',
      seed: async ({ streamId, owner, client }) => {
        const history = new NodeLodyHistory(client.stream(streamId), owner);
        const accepted = await history.accept(
          {
            kind: 'message',
            businessId: turnId,
            segmentId: 'primary',
            parents: [],
            content: fromApplicationJson(rawPrimary),
          },
          { seal: true }
        );
        turnHex = Buffer.from(accepted.turnId).toString('hex');
        initialCursor = await history.observedEventCursor();
      },
      run: async ({ dbPath, streamId, owner, services }) => {
        const history = services.sessionData.history;
        const fullReadSpy = vi.spyOn(NodeLodyHistory.prototype, 'readVisiblePrimaries');
        try {
          expect(await history.count()).toBe(2);

          // Directory and backward/forward pagination at limit=1 must not full-load.
          const dir = await history.readDirectory(0, 10);
          expect(dir.map((row) => row.turnId)).toEqual([turnId, `assistant:${turnId}`]);

          const back1 = await history.readLatestDirectoryPage!(1);
          expect(back1.rows.map((row) => row.turnId)).toEqual([`assistant:${turnId}`]);
          expect(back1.hasMoreOlder).toBe(true);
          expect(back1.cursor).toBe(`legacy-assistant:${turnHex}`);
          const back2 = await history.readOlderDirectoryPage!(back1.cursor!, 1);
          expect(back2.rows.map((row) => row.turnId)).toEqual([turnId]);
          expect(back2.hasMoreOlder).toBe(false);
          expect(back2.cursor).toBeNull();

          const fwd1 = await history.readOldestDirectoryPage!(1);
          expect(fwd1.rows.map((row) => row.turnId)).toEqual([turnId]);
          expect(fwd1.hasMoreOlder).toBe(false);
          expect(fwd1.hasMoreNewer).toBe(true);
          expect(fwd1.forwardCursor).toBe(turnHex);
          const fwd2 = await history.readNewerDirectoryPage!(fwd1.forwardCursor!, 1);
          expect(fwd2.rows.map((row) => row.turnId)).toEqual([`assistant:${turnId}`]);
          expect(fwd2.hasMoreOlder).toBe(true);
          expect(fwd2.hasMoreNewer).toBe(false);
          expect(fwd2.forwardCursor).toBeNull();

          // Point/order/latest-user reads must not full-load.
          expect(await history.compareTurnOrder!(turnId, `assistant:${turnId}`)).toBe(-1);
          expect(await history.compareTurnOrder!(`assistant:${turnId}`, turnId)).toBe(1);
          expect(await services.readLatestUserId!()).toBe('local:0123456789abcdef0123456789abcdef');
          expect(fullReadSpy).not.toHaveBeenCalled();

          // readAll is allowed to perform a full read and returns exact projected shapes.
          const all = await history.readAll();
          expect(all).toHaveLength(2);
          const [userEntry, assistantEntry] = all;
          expect(userEntry).toEqual({
            id: turnId,
            role: 'user',
            status: 'handled',
            timestamp: LEGACY_RUST_DEFAULT_TIMESTAMP,
            userId: 'local:0123456789abcdef0123456789abcdef',
            author: {
              v: 1,
              kind: 'human',
              userId: 'local:0123456789abcdef0123456789abcdef',
            },
            items: [{ type: 'text', text: 'Hello from standalone Rust inbox' }],
            fileDiff: [],
          });
          expect(() => MessageAuthorSchema.parse(userEntry!.author)).not.toThrow();
          expect(assistantEntry).toEqual({
            id: `assistant:${turnId}`,
            userTurnId: turnId,
            role: 'assistant',
            timestamp: LEGACY_RUST_DEFAULT_TIMESTAMP,
            finished: true,
            items: [
              { type: 'text', text: 'Working on it' },
              {
                type: 'tool_call',
                toolCallId: 'tc-1',
                title: 'Exec command',
                status: 'completed',
              },
            ],
            fileDiff: [],
          });
          expect(await history.readAt(0)).toEqual({ state: 'ready', turn: userEntry });
          expect(await history.readAt(1)).toEqual({ state: 'ready', turn: assistantEntry });
          expect(await history.readAt(2)).toEqual({ state: 'missing' });
          expect(await history.readRange(0, 2)).toEqual([
            { state: 'ready', turn: userEntry },
            { state: 'ready', turn: assistantEntry },
          ]);
          expect(await history.readTurn(turnId)).toEqual({ state: 'ready', turn: userEntry });
          expect(await history.readTurn(`assistant:${turnId}`)).toEqual({
            state: 'ready',
            turn: assistantEntry,
          });
          expect(await history.readTurns!([`assistant:${turnId}`, turnId, 'missing'])).toEqual([
            { state: 'ready', turn: assistantEntry },
            { state: 'ready', turn: userEntry },
            { state: 'missing' },
          ]);
          expect(await history.readTurnOutput!(turnId)).toEqual([
            expect.objectContaining({ id: turnId, role: 'user' }),
            assistantEntry,
          ]);
          expect(isSessionHistoryPendingForDispatch(userEntry)).toBe(false);
          expect(isSessionHistoryStatusAwaitingStart(userEntry!.status)).toBe(false);
          expect(isDispatchCandidate(dispatchEntry(userEntry!))).toBe(false);
          expect(await services.readDispatchHistory!([])).toEqual([]);

          const queryRows = await services.readHistoryQuery!();
          expect(queryRows.map((row) => row.id)).toEqual([turnId, `assistant:${turnId}`]);
          expect(await services.readHistorySelection!(() => [1])).toEqual([assistantEntry]);
          expect(
            await services.foldHistory!(
              () => [] as string[],
              (ids, entry) => ids.push(entry.id)
            )
          ).toEqual([turnId, `assistant:${turnId}`]);

          // Read-only protection: never rewrite the legacy record or synthetic row.
          services.agentWrites.markTurnSeen(turnId);
          services.agentWrites.markTurnSeen(`assistant:${turnId}`);
          await services.flushLocalWrites?.();
          await expect(
            services.sessionData.commands.replaceTurn(turnId, {
              ...userEntry!,
              items: [{ type: 'text', text: 'mutated' }],
            })
          ).rejects.toBeInstanceOf(HistoryWriteError);
        } finally {
          fullReadSpy.mockRestore();
        }

        // Verify the raw Roost v1 frame and event cursor are completely untouched
        const verifier = new RoostNativeClient({
          dbPath,
          owner,
          allowedOwners: 'any',
          clockMs: 1_700_000_000_000n,
          maxQueuedRequests: 16,
          maxQueuedBytes: 8 * 1024 * 1024,
        });
        try {
          await verifier.ready;
          const rawHistory = new NodeLodyHistory(verifier.stream(streamId), owner);
          expect(await rawHistory.observedEventCursor()).toBe(initialCursor);
          const stored = await rawHistory.readVisibleByBusinessId(turnId);
          expect(stored).toHaveLength(1);
          expect(stored[0]!.primary.sealed).toBe(true);
          expect(stored[0]!.states).toHaveLength(0);
          const rawRead = await verifier.stream(streamId).readTurn(stored[0]!.primary.turnId);
          expect(rawRead.kind).toBe('found');
          if (rawRead.kind !== 'found') throw new Error('Expected raw legacy Roost frame');
          const parsed = JSON.parse(rawRead.turn.contentJson) as {
            content?: Record<string, unknown>;
          };
          expect(parsed.content).toEqual(rawPrimary);
          expect('role' in (parsed.content ?? {})).toBe(false);
        } finally {
          await verifier.close();
        }
      },
    });
  }, 30000);

  it('maps unknown outcome to delivery_unknown and honors lody-message-state v1 updates', async () => {
    const [
      { NodeLodyHistory },
      { isSessionHistoryPendingForDispatch, isSessionHistoryStatusAwaitingStart },
      { createRoostMessageState },
      { dispatchEntry, isDispatchCandidate },
    ] = await Promise.all([
      import('@loro-dev/roost/lody-history'),
      import('@lody/shared'),
      import('../src/session/roost-message-state'),
      import('../src/session/session-dispatch-history'),
    ]);

    const unknownPrimary = {
      id: 'rust-unknown',
      lodyTurnId: 'rust-unknown',
      authorUserId: null,
      userPrompt: 'Unconfirmed input',
      assistantBlocks: [],
      outcome: null,
    };
    const stateBase = {
      id: 'rust-updated',
      lodyTurnId: 'rust-updated',
      authorUserId: 'local:0123456789abcdef0123456789abcdef',
      userPrompt: 'Will finish via state segment',
      assistantBlocks: [],
      outcome: null,
    };
    const stateTarget = {
      ...stateBase,
      assistantBlocks: [{ kind: 'text', text: 'Completed via state delta' }],
      outcome: 'finished',
    };
    const canceledPrimary = {
      id: 'rust-canceled',
      lodyTurnId: 'rust-canceled',
      authorUserId: null,
      userPrompt: 'Canceled turn',
      assistantBlocks: [],
      outcome: 'canceled',
    };
    const failedPrimary = {
      id: 'rust-failed',
      lodyTurnId: 'rust-failed',
      authorUserId: null,
      userPrompt: 'Failed turn',
      assistantBlocks: [],
      outcome: 'failed',
    };

    await withLegacySessionFixture({
      workspaceId: 'lw_abcdef0123456789abcdef0123456789',
      sessionId: 'sess-legacy-rust-states',
      seed: async ({ streamId, owner, client }) => {
        const history = new NodeLodyHistory(client.stream(streamId), owner);
        await history.accept(
          {
            kind: 'message',
            businessId: unknownPrimary.id,
            segmentId: 'primary',
            parents: [],
            content: fromApplicationJson(unknownPrimary),
          },
          { seal: true }
        );
        const updated = await history.accept(
          {
            kind: 'message',
            businessId: stateBase.id,
            segmentId: 'primary',
            parents: [],
            content: fromApplicationJson(stateBase),
          },
          { seal: true }
        );
        const updatedHeader = await client.stream(streamId).readTurnHeader(updated.turnId);
        const stateParents =
          updatedHeader.kind === 'found' && updatedHeader.turn.sealed
            ? [{ id: updated.turnId, hash: updatedHeader.turn.sealed }]
            : [];
        const stateContent = createRoostMessageState(
          stateBase,
          Buffer.from(updated.turnId).toString('hex'),
          stateTarget
        );
        await history.acceptState({
          businessId: stateBase.id,
          primaryTurnId: updated.turnId,
          content: fromApplicationJson(stateContent),
          parents: stateParents,
          seal: true,
        });
        await history.accept(
          {
            kind: 'message',
            businessId: canceledPrimary.id,
            segmentId: 'primary',
            parents: [],
            content: fromApplicationJson(canceledPrimary),
          },
          { seal: true }
        );
        await history.accept(
          {
            kind: 'message',
            businessId: failedPrimary.id,
            segmentId: 'primary',
            parents: [],
            content: fromApplicationJson(failedPrimary),
          },
          { seal: true }
        );
      },
      run: async ({ services }) => {
        const all = await services.sessionData.history.readAll();
        expect(all.map((entry) => [entry.id, entry.role, entry.status, entry.finished])).toEqual([
          ['rust-unknown', 'user', 'delivery_unknown', undefined],
          ['rust-updated', 'user', 'handled', undefined],
          ['assistant:rust-updated', 'assistant', undefined, true],
          ['rust-canceled', 'user', 'canceled', undefined],
          ['rust-failed', 'user', 'failed', undefined],
        ]);
        expect(all[2]!.items).toEqual([{ type: 'text', text: 'Completed via state delta' }]);
        for (const entry of all) {
          expect(isSessionHistoryPendingForDispatch(entry)).toBe(false);
          expect(isSessionHistoryStatusAwaitingStart(entry.status)).toBe(false);
          expect(isDispatchCandidate(dispatchEntry(entry))).toBe(false);
        }
        expect(await services.readDispatchHistory!([])).toEqual([]);
      },
    });
  }, 30000);

  it('scopes compatibility to local workspaces, rejects malformed records, and preserves normal Node entries', async () => {
    const { NodeLodyHistory } = await import('@loro-dev/roost/lody-history');
    const validLegacy = {
      id: 'rust-valid',
      lodyTurnId: 'rust-valid',
      authorUserId: null,
      userPrompt: 'valid legacy',
      assistantBlocks: [],
      outcome: 'finished',
    };

    // Non-local workspace must ignore legacy Rust records completely.
    await withLegacySessionFixture({
      workspaceId: 'ws-non-local-workspace',
      sessionId: 'sess-legacy-rust-cloud',
      seed: async ({ streamId, owner, client }) => {
        const history = new NodeLodyHistory(client.stream(streamId), owner);
        await history.accept(
          {
            kind: 'message',
            businessId: validLegacy.id,
            segmentId: 'primary',
            parents: [],
            content: fromApplicationJson(validLegacy),
          },
          { seal: true }
        );
      },
      run: async ({ services }) => {
        expect(await services.sessionData.history.readAll()).toEqual([]);
        expect(await services.sessionData.history.count()).toBe(0);
      },
    });

    // Mixed local stream: reject malformed records, keep normal Node entries,
    // and avoid synthesizing a duplicate when a real assistant:<id> entry exists.
    await withLegacySessionFixture({
      workspaceId: 'lw_fedcba9876543210fedcba9876543210',
      sessionId: 'sess-legacy-rust-mixed',
      seed: async ({ streamId, owner, client }) => {
        const history = new NodeLodyHistory(client.stream(streamId), owner);
        await history.accept(
          {
            kind: 'message',
            businessId: 'bad-extra-key',
            segmentId: 'primary',
            parents: [],
            content: fromApplicationJson({
              id: 'bad-extra-key',
              lodyTurnId: 'bad-extra-key',
              userPrompt: 'nope',
              assistantBlocks: [],
              outcome: 'finished',
              unexpected: true,
            }),
          },
          { seal: true }
        );
        await history.accept(
          {
            kind: 'message',
            businessId: 'bad-id-mismatch',
            segmentId: 'primary',
            parents: [],
            content: fromApplicationJson({
              id: 'bad-id-mismatch',
              lodyTurnId: 'other-id',
              userPrompt: 'nope',
              assistantBlocks: [],
              outcome: 'finished',
            }),
          },
          { seal: true }
        );
        await history.accept(
          {
            kind: 'message',
            businessId: 'bad-block',
            segmentId: 'primary',
            parents: [],
            content: fromApplicationJson({
              id: 'bad-block',
              lodyTurnId: 'bad-block',
              userPrompt: 'nope',
              assistantBlocks: [{ kind: 'mystery', data: 1 }],
              outcome: 'finished',
            }),
          },
          { seal: true }
        );
        await history.accept(
          {
            kind: 'message',
            businessId: validLegacy.id,
            segmentId: 'primary',
            parents: [],
            content: fromApplicationJson(validLegacy),
          },
          { seal: true }
        );
        await history.accept(
          {
            kind: 'message',
            businessId: `assistant:${validLegacy.id}`,
            segmentId: 'primary',
            parents: [],
            content: fromApplicationJson({
              id: `assistant:${validLegacy.id}`,
              role: 'assistant',
              userTurnId: validLegacy.id,
              timestamp: '2026-10-03T00:00:01.000Z',
              finished: true,
              items: [{ type: 'text', text: 'Real Node assistant entry' }],
            }),
          },
          { seal: true }
        );
      },
      run: async ({ services }) => {
        const all = await services.sessionData.history.readAll();
        expect(all.map((entry) => entry.id)).toEqual([
          validLegacy.id,
          `assistant:${validLegacy.id}`,
        ]);
        expect(all[1]!.items).toEqual([{ type: 'text', text: 'Real Node assistant entry' }]);
        expect(all[1]!.timestamp).toBe('2026-10-03T00:00:01.000Z');
      },
    });
  }, 30000);

  const pageCases = [
    {
      name: 'mixed pages without a checkpoint',
      workspaceId: 'lw_11112222333344445555666677778888',
      sessionId: 'sess-legacy-rust-multipage',
      physicalCount: 45,
      expandedLegacyIndices: new Set([0, 4, 5, 40, 44]),
      canceledLegacyIndex: 12,
      writeStaleCheckpoint: false,
    },
    {
      name: 'older compact records omitted by a checkpoint at the current cursor',
      workspaceId: 'lw_22223333444455556666777788889999',
      sessionId: 'sess-legacy-rust-stale-checkpoint',
      physicalCount: 43,
      expandedLegacyIndices: new Set([0, 1]),
      canceledLegacyIndex: -1,
      writeStaleCheckpoint: true,
    },
  ];
  const verifyPages = async (testCase: (typeof pageCases)[number]) => {
    const {
      workspaceId,
      sessionId,
      physicalCount,
      expandedLegacyIndices,
      canceledLegacyIndex,
      writeStaleCheckpoint,
    } = testCase;
    const { NodeLodyHistory } = await import('@loro-dev/roost/lody-history');
    const expectedIds: string[] = [];
    const rawById = new Map<string, Record<string, unknown>>();
    let initialCursor = 0n;

    await withLegacySessionFixture({
      workspaceId,
      sessionId,
      seed: async ({ streamId, owner, client }) => {
        const stream = client.stream(streamId);
        const history = new NodeLodyHistory(stream, owner);
        const standardRows: RoostDispatchRow[] = [];
        for (let i = 0; i < physicalCount; i += 1) {
          const id = `mp-${String(i).padStart(2, '0')}`;
          if (expandedLegacyIndices.has(i)) {
            const payload = {
              id,
              lodyTurnId: id,
              authorUserId: 'local:0123456789abcdef0123456789abcdef',
              userPrompt: `legacy prompt ${i}`,
              assistantBlocks: [{ kind: 'text', text: `legacy reply ${i}` }],
              outcome: 'finished',
            };
            rawById.set(id, payload);
            expectedIds.push(id, `assistant:${id}`);
            await history.accept(
              {
                kind: 'message',
                businessId: id,
                segmentId: 'primary',
                parents: [],
                content: fromApplicationJson(payload),
              },
              { seal: true }
            );
          } else if (i === canceledLegacyIndex) {
            const payload = {
              id,
              lodyTurnId: id,
              authorUserId: null,
              userPrompt: `canceled legacy ${i}`,
              assistantBlocks: [],
              outcome: 'canceled',
            };
            rawById.set(id, payload);
            expectedIds.push(id);
            await history.accept(
              {
                kind: 'message',
                businessId: id,
                segmentId: 'primary',
                parents: [],
                content: fromApplicationJson(payload),
              },
              { seal: true }
            );
          } else {
            const isUser = i % 2 === 0;
            const entry: SessionEntry = {
              id,
              role: isUser ? 'user' : 'assistant',
              timestamp: `2026-10-03T00:00:${String(i).padStart(2, '0')}.000Z`,
              ...(isUser ? { status: 'handled' as const } : { finished: true }),
              items: [{ type: 'text', text: `node entry ${i}` }],
              fileDiff: [],
            };
            expectedIds.push(id);
            const accepted = await history.accept(
              {
                kind: 'message',
                businessId: id,
                segmentId: 'primary',
                parents: [],
                content: fromApplicationJson(entry),
              },
              { seal: true }
            );
            if (writeStaleCheckpoint) {
              standardRows.push({
                position: standardRows.length,
                entry: dispatchEntry(entry),
                inspection: inspectHistoryEntry(entry),
                segments: [
                  { turnId: Buffer.from(accepted.turnId).toString('hex'), segmentId: 'primary' },
                ],
              });
            }
          }
        }
        initialCursor = await history.observedEventCursor();
        if (writeStaleCheckpoint) {
          // Old Node excluded records with no role from the dispatch index.
          await new RoostDispatchIndex(stream).rebuild(
            initialCursor,
            standardRows.length,
            (async function* () {
              yield standardRows;
            })(),
            async () => {}
          );
        }
      },
      run: async ({ dbPath, streamId, owner, services }) => {
        const history = services.sessionData.history;
        const fullReadSpy = vi.spyOn(NodeLodyHistory.prototype, 'readVisiblePrimaries');
        try {
          expect(await history.count()).toBe(expectedIds.length);

          // Backward traversal: tail -> older pages at limit=7 (crosses physical & legacy boundaries)
          const backPages: string[][] = [];
          let backPage = await history.readLatestDirectoryPage!(7);
          for (let step = 0; step < expectedIds.length; step += 1) {
            expect(backPage.rows.length).toBeGreaterThan(0);
            expect(backPage.rows.length).toBeLessThanOrEqual(7);
            backPages.unshift(backPage.rows.map((row) => row.turnId!));
            if (!backPage.hasMoreOlder) {
              expect(backPage.cursor).toBeNull();
              break;
            }
            expect(backPage.rows).toHaveLength(7);
            expect(backPage.cursor).toBeTruthy();
            backPage = await history.readOlderDirectoryPage!(backPage.cursor!, 7);
          }
          expect(backPage.hasMoreOlder).toBe(false);
          expect(backPages.flat()).toEqual(expectedIds);

          // Forward traversal: oldest -> newer pages at limit=7
          const fwdIds: string[] = [];
          let fwdPage = await history.readOldestDirectoryPage!(7);
          expect(fwdPage.hasMoreOlder).toBe(false);
          expect(fwdPage.cursor).toBeNull();
          for (let step = 0; step < expectedIds.length; step += 1) {
            expect(fwdPage.rows.length).toBeGreaterThan(0);
            expect(fwdPage.rows.length).toBeLessThanOrEqual(7);
            fwdIds.push(...fwdPage.rows.map((row) => row.turnId!));
            if (!fwdPage.hasMoreNewer) {
              expect(fwdPage.forwardCursor).toBeNull();
              break;
            }
            expect(fwdPage.rows).toHaveLength(7);
            expect(fwdPage.forwardCursor).toBeTruthy();
            fwdPage = await history.readNewerDirectoryPage!(fwdPage.forwardCursor!, 7);
            expect(fwdPage.hasMoreOlder).toBe(true);
            expect(fwdPage.cursor).toBeTruthy();
          }
          expect(fwdPage.hasMoreNewer).toBe(false);
          expect(fwdIds).toEqual(expectedIds);
          if (writeStaleCheckpoint) {
            expect((await history.readTurn('mp-00')).state).toBe('ready');
            expect((await history.readTurn('assistant:mp-00')).state).toBe('ready');
          }
          expect(fullReadSpy).not.toHaveBeenCalled();
        } finally {
          fullReadSpy.mockRestore();
        }

        // Verify physical frames and event cursor remain untouched.
        const verifier = new RoostNativeClient({
          dbPath,
          owner,
          allowedOwners: 'any',
          clockMs: 1_700_000_000_000n,
          maxQueuedRequests: 16,
          maxQueuedBytes: 8 * 1024 * 1024,
        });
        try {
          await verifier.ready;
          const rawHistory = new NodeLodyHistory(verifier.stream(streamId), owner);
          expect(await rawHistory.observedEventCursor()).toBe(initialCursor);
          expect(await rawHistory.countVisiblePrimaries()).toBe(physicalCount);
          const stored = await rawHistory.readVisibleByBusinessId('mp-00');
          expect(stored).toHaveLength(1);
          expect(stored[0]!.states).toHaveLength(0);
          const rawRead = await verifier.stream(streamId).readTurn(stored[0]!.primary.turnId);
          expect(rawRead.kind).toBe('found');
          if (rawRead.kind !== 'found') throw new Error('Expected raw legacy frame');
          const parsed = JSON.parse(rawRead.turn.contentJson) as {
            content?: Record<string, unknown>;
          };
          expect(parsed.content).toEqual(rawById.get('mp-00'));
          expect('role' in (parsed.content ?? {})).toBe(false);
        } finally {
          await verifier.close();
        }
      },
    });
  };

  it.each(pageCases)('pages both ways without gaps or rewrites, $name', verifyPages, 30000);
});
