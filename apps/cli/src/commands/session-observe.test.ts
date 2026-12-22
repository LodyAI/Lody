import { createHistoryWriter } from '@lody/shared/history-writer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LoroDoc } from 'loro-crdt';
import {
  type SessionHistoryInput,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import { createLoroSessionData, type SessionHistoryReader } from '@lody/shared/session-data';
import { Writable } from 'node:stream';
import {
  WorkspaceSessionObserver,
  projectSessionCatalog,
  type WorkspaceObservedSession,
} from './session-observe-workspace';
import type { ObservedSession } from './session-observe';
import {
  SessionObserver,
  hasSettledSessionTurn,
  createSessionObserveWriter,
  resolveObserveSelection,
  type SessionObserveEvent,
} from './session-observe';

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const entry = (id: string, fields: Partial<SessionHistoryInput> = {}): SessionHistoryInput => ({
  id,
  role: 'user',
  timestamp: '2026-10-08T00:00:00.000Z',
  items: [],
  fileDiff: [],
  ...fields,
});

const disposals: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of disposals.splice(0)) await dispose();
});

async function fixture(
  history: SessionHistoryInput[],
  options: {
    reader?: (reader: SessionHistoryReader) => SessionHistoryReader;
    readMeta?: () => Promise<SessionMeta | null>;
    emit?: (event: SessionObserveEvent) => Promise<void>;
    onError?: (error: unknown) => void;
    start?: boolean;
  } = {}
) {
  const doc = new LoroDoc();
  const writer = createHistoryWriter(doc);
  history.forEach((turn) => writer.append(turn));
  const data = createLoroSessionData({ sessionId: 's' as SessionId, doc, writer });
  const meta: SessionMeta = {
    id: 's',
    machineId: 'm',
    userId: 'user',
    createdAt: 'synthetic',
    cliType: 'builtin',
    agentType: 'codex',
  };
  const events: SessionObserveEvent[] = [];
  const errors: unknown[] = [];
  const control = new Set<() => void>();
  const observer = new SessionObserver({
    sessionId: 's' as SessionId,
    history: options.reader?.(data.history) ?? data.history,
    readMeta: options.readMeta ?? (async () => meta),
    fresh: true,
    subscribeControl(listener) {
      control.add(listener);
      return () => {
        control.delete(listener);
      };
    },
    async emit(event) {
      events.push(event);
      await options.emit?.(event);
    },
    onError(error) {
      errors.push(error);
      options.onError?.(error);
    },
  });
  disposals.push(async () => {
    await observer.close();
    data.dispose();
  });
  if (options.start !== false) await observer.start();
  return {
    doc,
    writer,
    data,
    observer,
    events,
    errors,
    meta,
    async update(id: string, fields: Partial<SessionHistoryInput>) {
      writer.updateEntry(id, (turn) => ({ ...turn, ...fields }));
      await observer.flush();
    },
    async metadata(fields: Partial<SessionMeta>) {
      Object.assign(meta, fields);
      control.forEach((notify) => notify());
      await observer.flush();
    },
  };
}

describe('Session observation', () => {
  it('recovers a fast completed turn in its initial snapshot without replaying a completion event', async () => {
    const f = await fixture([
      entry('u', { status: 'handled' }),
      entry('a', {
        role: 'assistant',
        userTurnId: 'u',
        finished: true,
        endedAt: Date.parse('2026-10-08T00:00:01.000Z'),
      }),
    ]);
    expect(f.events).toEqual([
      {
        type: 'snapshot',
        sessionId: 's',
        session: {
          sessionId: 's',
          machineId: 'm',
          archived: false,
          state: 'idle',
          source: 'persisted',
          freshness: 'synced',
          activeTurns: [],
          latestTurn: {
            userTurnId: 'u',
            assistantTurnId: 'a',
            state: 'completed',
            durationMs: 1000,
          },
        },
      },
    ]);
  });

  it('removes deleted tail rows and restores the previous latest turn', async () => {
    const f = await fixture([
      entry('old', { status: 'canceled' }),
      entry('u', { status: 'processing' }),
      entry('a', { role: 'assistant', userTurnId: 'u' }),
    ]);
    f.writer.update((history) => history.slice(0, 1));
    await f.observer.flush();
    expect(f.observer.current?.latestTurn).toEqual({ userTurnId: 'old', state: 'canceled' });
    expect(f.observer.current?.activeTurns).toEqual([]);
    f.writer.update(() => []);
    await f.observer.flush();
    expect(f.observer.current?.latestTurn).toBeUndefined();
    expect(f.observer.current?.state).toBe('idle');
    expect(f.events.filter((event) => event.type === 'turn.finished')).toEqual([]);
  });

  it('uses the first duplicate User and recovers retained copies after structural deletion', async () => {
    const f = await fixture([
      entry('u', { status: 'handled' }),
      entry('a', { role: 'assistant', userTurnId: 'u', finished: true }),
      entry('u', { status: 'processing' }),
    ]);
    expect(f.observer.current?.latestTurn?.state).toBe('completed');
    f.writer.update((history) => history.slice(0, 2));
    await f.observer.flush();
    expect(f.observer.current?.latestTurn?.state).toBe('completed');
    f.writer.update((history) => [history[0]!, history[0]!, history[1]!]);
    await f.observer.flush();
    expect(f.observer.current?.latestTurn?.state).toBe('completed');
    f.writer.update((history) => history.slice(1));
    await f.observer.flush();
    expect(f.observer.current?.latestTurn?.state).toBe('completed');
    expect(f.events.filter((event) => event.type === 'turn.finished')).toEqual([]);
  });

  it('waits for durable User and Assistant evidence even when metadata becomes idle first', async () => {
    const f = await fixture([
      entry('u', { status: 'processing' }),
      entry('a', { role: 'assistant', userTurnId: 'u', finished: false }),
    ]);
    await f.metadata({ status: { type: 'idle' } });
    await f.update('a', { finished: true });
    expect(f.events.filter((event) => event.type === 'turn.finished')).toEqual([]);
    await f.update('u', { status: 'handled' });
    expect(f.events.filter((event) => event.type === 'turn.finished')).toEqual([
      {
        type: 'turn.finished',
        sessionId: 's',
        userTurnId: 'u',
        assistantTurnId: 'a',
        outcome: 'completed',
        durationMs: 0,
      },
    ]);
    expect(f.observer.current?.state).toBe('idle');
  });

  it.each(['latestUserMsgId', 'processingUserMsgId'] as const)(
    'does not settle the previous turn while %s points to missing history',
    async (pointer) => {
      const f = await fixture([
        entry('u1', { status: 'handled' }),
        entry('a1', { role: 'assistant', userTurnId: 'u1', finished: true }),
      ]);
      await f.metadata({ [pointer]: 'u2', status: { type: 'idle' } });
      expect(f.observer.current).toMatchObject({
        state: 'unknown',
        latestTurn: { userTurnId: 'u1', state: 'completed' },
      });
      expect(hasSettledSessionTurn(f.meta, f.observer.current?.latestTurn)).toBe(false);
      f.writer.append(entry('u2', { status: 'processing' }));
      await f.observer.flush();
      expect(f.observer.current?.state).toBe('running');
      await f.update('u2', { status: 'canceled' });
      expect(f.observer.current?.state).toBe('idle');
      expect(f.events.filter((e) => e.type === 'turn.finished')).toEqual([
        { type: 'turn.finished', sessionId: 's', userTurnId: 'u2', outcome: 'canceled' },
      ]);
    }
  );

  it('continues across turns, including failure and cancellation without an Assistant', async () => {
    const f = await fixture([]);
    f.writer.append(entry('u1', { status: 'processing' }));
    await f.observer.flush();
    f.writer.append(entry('u2', { status: 'pending' }));
    f.writer.updateEntry('u1', (turn) => ({ ...turn, status: 'failed' }));
    f.writer.updateEntry('u2', (turn) => ({ ...turn, status: 'canceled' }));
    await f.observer.flush();
    expect(
      f.events.filter((event) => event.type === 'turn.started' || event.type === 'turn.finished')
    ).toEqual([
      { type: 'turn.started', sessionId: 's', userTurnId: 'u1' },
      { type: 'turn.finished', sessionId: 's', userTurnId: 'u1', outcome: 'failed' },
      { type: 'turn.finished', sessionId: 's', userTurnId: 'u2', outcome: 'canceled' },
    ]);
    expect(f.errors).toEqual([]);
  });

  it('reconciles results after connection loss without reporting presence loss as completion', async () => {
    const f = await fixture([
      entry('u', { status: 'processing' }),
      entry('a', { role: 'assistant', userTurnId: 'u' }),
    ]);
    f.observer.setFreshness(false);
    await f.observer.flush();
    await f.update('u', { status: 'handled' });
    await f.update('a', { finished: true });
    expect(f.observer.current?.freshness).toBe('unavailable');
    expect(f.observer.current?.state).toBe('running');
    expect(f.events.filter((e) => e.type === 'turn.finished')).toEqual([]);
    f.observer.setFreshness(true);
    await f.observer.flush();
    expect(f.events.filter((e) => e.type === 'turn.finished')).toHaveLength(1);
    expect(f.observer.current?.latestTurn?.state).toBe('completed');
  });

  it('retires turns deleted while stale after confirmed catch-up', async () => {
    const f = await fixture([
      entry('u', { status: 'processing' }),
      entry('a', { role: 'assistant', userTurnId: 'u' }),
    ]);
    f.observer.setFreshness(false);
    await f.observer.flush();
    f.writer.update(() => []);
    await f.observer.flush();
    expect(f.observer.current?.activeTurns).toHaveLength(1);
    f.observer.setFreshness(true);
    await f.observer.flush();
    expect(f.observer.current).toMatchObject({
      state: 'idle',
      activeTurns: [],
      freshness: 'synced',
    });
    expect(f.observer.current?.latestTurn).toBeUndefined();
    expect(f.events.filter((event) => event.type === 'turn.finished')).toEqual([]);
  });

  it('handles a reopened Assistant and a second completion under the same identities', async () => {
    const f = await fixture([
      entry('u', { status: 'handled' }),
      entry('a', { role: 'assistant', userTurnId: 'u', finished: true }),
    ]);
    await f.update('a', { finished: false });
    await f.update('a', { finished: true });
    expect(
      f.events
        .filter((e) => e.type === 'turn.started' || e.type === 'turn.finished')
        .map((e) => e.type)
    ).toEqual(['turn.started', 'turn.finished']);
  });

  it('captures a change arriving while the initial directory is delayed', async () => {
    const gate = deferred<void>();
    const f = await fixture([entry('u', { status: 'pending' })], {
      start: false,
      reader(reader) {
        return {
          ...reader,
          observe(listener) {
            const observation = reader.observe(listener);
            return {
              ...observation,
              initial: observation.initial.then(async (rows) => {
                await gate.promise;
                return rows;
              }),
            };
          },
        };
      },
    });
    const start = f.observer.start();
    f.writer.updateEntry('u', (turn) => ({ ...turn, status: 'failed' }));
    gate.resolve();
    await start;
    expect(f.observer.current?.latestTurn?.state).toBe('failed');
    expect(f.events.map((e) => e.type)).toEqual(['snapshot']);
  });

  it('fences a delayed stale read when the same turn changes again', async () => {
    const captured = deferred<void>();
    const gate = deferred<void>();
    let delay = false;
    const f = await fixture([entry('u', { status: 'pending' })], {
      reader(reader) {
        return {
          ...reader,
          async readDirectory(from, to) {
            const rows = await reader.readDirectory(from, to);
            if (delay) {
              delay = false;
              captured.resolve();
              await gate.promise;
            }
            return rows;
          },
        };
      },
    });
    delay = true;
    f.writer.updateEntry('u', (turn) => ({ ...turn, status: 'processing' }));
    await captured.promise;
    f.writer.updateEntry('u', (turn) => ({ ...turn, status: 'canceled' }));
    gate.resolve();
    await f.observer.flush();
    expect(f.events.filter((e) => e.type === 'turn.started')).toEqual([]);
    expect(f.observer.current?.latestTurn?.state).toBe('canceled');
  });

  it('distinguishes archive changes from a definitive deletion', async () => {
    let removed = false;
    const meta: SessionMeta = {
      id: 's',
      machineId: 'm',
      createdAt: 'synthetic',
      userId: 'user',
      cliType: 'builtin',
      agentType: 'codex',
    };
    const f = await fixture([], { readMeta: async () => (removed ? null : meta) });
    meta.isArchived = true;
    f.observer.refresh();
    await f.observer.flush();
    expect(f.observer.current?.archived).toBe(true);
    expect(f.events.at(-1)?.type).toBe('session.changed');
    removed = true;
    f.observer.refresh();
    await f.observer.flush();
    expect(f.events.at(-1)).toEqual({ type: 'session.removed', sessionId: 's' });
  });
});

describe('Session observation process boundary', () => {
  it('validates scope and streaming flags before authentication or writes', () => {
    expect(resolveObserveSelection(undefined, {}, 's')).toEqual({ all: false, sessionId: 's' });
    expect(
      resolveObserveSelection(
        undefined,
        { all: true, workspace: 'w', jsonl: true, follow: true },
        'ignored'
      )
    ).toEqual({ all: true });
    expect(() => resolveObserveSelection('s', { follow: true })).toThrow('--jsonl');
    expect(() => resolveObserveSelection('s', { json: true, jsonl: true })).toThrow('either');
    expect(() => resolveObserveSelection('s', { all: true, workspace: 'w' })).toThrow('not both');
    expect(() => resolveObserveSelection(undefined, { all: true })).toThrow('--workspace');
    expect(() =>
      resolveObserveSelection('s', { follow: true, jsonl: true, offline: true })
    ).toThrow('--offline');
  });

  it('releases a pending write on shutdown and rejects an oversized frame', async () => {
    const entered = deferred<void>();
    const output = new Writable({
      write(_chunk, _encoding, _done) {
        entered.resolve();
      },
    });
    const stop = new AbortController();
    const write = createSessionObserveWriter({
      output,
      streamId: 'stream',
      workspaceId: 'w' as WorkspaceId,
      now: () => 100,
      signal: stop.signal,
    });
    const pending = write({ type: 'ready' });
    const rejected = expect(pending).rejects.toThrow('stopped');
    await entered.promise;
    await expect(write({ type: 'error', error: 'x'.repeat(1024 * 1024) })).rejects.toThrow('1 MiB');
    stop.abort();
    await rejected;
    expect(output.listenerCount('error')).toBe(0);
  });
});

describe('Workspace Session observation', () => {
  const meta = (id: string, fields: Partial<SessionMeta> = {}): SessionMeta => ({
    id,
    machineId: 'm',
    userId: 'user',
    createdAt: 'synthetic',
    cliType: 'builtin',
    agentType: 'codex',
    ...fields,
  });

  function workspaceFixture(
    rows: SessionMeta[],
    options: {
      list?: () => Promise<SessionMeta[]>;
      open?: (
        id: SessionId,
        emit: (event: SessionObserveEvent) => Promise<void>,
        onError: (error: unknown) => void
      ) => Promise<WorkspaceObservedSession>;
      emit?: (event: SessionObserveEvent) => Promise<void>;
      follow?: boolean;
    } = {}
  ) {
    const catalog = new Map(rows.map((row) => [row.id as SessionId, row]));
    const events: SessionObserveEvent[] = [];
    const opened = new Map<
      SessionId,
      { current: ObservedSession; emit: (event: SessionObserveEvent) => Promise<void> }
    >();
    const held = new Set<SessionId>();
    const errors: unknown[] = [];
    const reader = new WorkspaceSessionObserver({
      listMetas: options.list ?? (async () => [...catalog.values()]),
      readMeta: async (id) => catalog.get(id) ?? null,
      async open(id, emit, onError) {
        if (options.open) return options.open(id, emit, onError);
        const row = catalog.get(id);
        if (!row) throw new Error('Missing catalog row');
        const current: ObservedSession = {
          ...projectSessionCatalog(row),
          source: 'persisted',
          state: 'running',
        };
        const item = { current, emit };
        opened.set(id, item);
        held.add(id);
        await emit({ type: 'snapshot', sessionId: id, session: current });
        return {
          observer: {
            get current() {
              return item.current;
            },
            refresh() {},
            async flush() {},
          },
          async close() {
            held.delete(id);
          },
        };
      },
      async emit(event) {
        events.push(event);
        await options.emit?.(event);
      },
      onError(error) {
        errors.push(error);
      },
      follow: options.follow !== false,
    });
    disposals.push(() => reader.close());
    return { reader, catalog, events, opened, held, errors };
  }

  it('keeps idle history rooms unopened and releases active rooms only after durable completion', async () => {
    const f = workspaceFixture([
      ...Array.from({ length: 1000 }, (_, i) =>
        meta(`old-${i}`, {
          status: { type: 'idle' },
          latestUserMsgId: `old-u-${i}`,
          lastHandledUserMsgId: `old-u-${i}`,
        })
      ),
      meta('active', { processingUserMsgId: 'u', status: { type: 'running' } }),
    ]);
    await f.reader.start();
    await f.reader.flush();
    expect(f.reader.current).toHaveLength(1001);
    expect([...f.held]).toEqual(['active']);
    expect(f.reader.current.find((s) => s.sessionId === 'old-0')?.source).toBe('metadata');
    const row = f.catalog.get('active' as SessionId);
    if (!row) throw new Error('Missing active row');
    row.status = { type: 'idle' };
    f.reader.refresh('active' as SessionId);
    await f.reader.flush();
    expect(f.held.has('active' as SessionId)).toBe(true);
    const child = f.opened.get('active' as SessionId);
    if (!child) throw new Error('Missing active observer');
    child.current = {
      ...child.current,
      state: 'idle',
      latestTurn: { userTurnId: 'u', state: 'completed' },
    };
    await child.emit({
      type: 'turn.finished',
      sessionId: 'active' as SessionId,
      userTurnId: 'u',
      outcome: 'completed',
    });
    await child.emit({
      type: 'session.changed',
      sessionId: 'active' as SessionId,
      session: child.current,
    });
    await f.reader.flush();
    expect(f.held.size).toBe(0);
    expect(f.reader.current.find((s) => s.sessionId === 'active')?.latestTurn?.state).toBe(
      'completed'
    );
    expect(f.errors).toEqual([]);
  });

  it('holds one real history observer while the next activation precedes its history', async () => {
    let child: Awaited<ReturnType<typeof fixture>> | undefined;
    const held = new Set<SessionId>();
    let opens = 0;
    let closes = 0;
    const f = workspaceFixture(
      [meta('s', { latestUserMsgId: 'u2', lastHandledUserMsgId: 'u1', status: { type: 'idle' } })],
      {
        async open(id, emit) {
          opens += 1;
          held.add(id);
          child = await fixture(
            [
              entry('u1', { status: 'handled' }),
              entry('a1', { role: 'assistant', userTurnId: 'u1', finished: true }),
            ],
            { readMeta: async () => f.catalog.get(id) ?? null, emit }
          );
          const observer = child.observer;
          return {
            observer,
            async close() {
              await observer.close();
              held.delete(id);
              closes += 1;
            },
          };
        },
      }
    );
    await f.reader.start();
    await f.reader.flush();
    expect(f.reader.current[0]).toMatchObject({
      state: 'unknown',
      latestTurn: { userTurnId: 'u1', state: 'completed' },
    });
    // Repeated metadata notifications must not release/reopen the previous result.
    for (let i = 0; i < 3; i++) {
      f.reader.refresh('s' as SessionId);
      await f.reader.flush();
    }
    expect([...held]).toEqual(['s']);
    expect({ opens, closes }).toEqual({ opens: 1, closes: 0 });
    expect(
      f.events.filter((e) => e.type === 'snapshot' && e.session.source === 'persisted')
    ).toHaveLength(1);
    if (!child) throw new Error('Missing history observer');
    child.writer.append(entry('u2', { status: 'processing' }));
    child.writer.append(entry('a2', { role: 'assistant', userTurnId: 'u2', finished: false }));
    await f.reader.flush();
    expect(f.reader.current[0]?.state).toBe('running');
    expect(held.size).toBe(1);
    await child.update('u2', { status: 'handled' });
    await child.update('a2', { finished: true });
    await f.reader.flush();
    expect(f.reader.current[0]).toMatchObject({
      state: 'idle',
      latestTurn: { userTurnId: 'u2', state: 'completed' },
    });
    expect(f.events.filter((e) => e.type === 'turn.finished')).toEqual([
      {
        type: 'turn.finished',
        sessionId: 's',
        userTurnId: 'u2',
        assistantTurnId: 'a2',
        outcome: 'completed',
        durationMs: 0,
      },
    ]);
    expect(held.size).toBe(0);
    expect({ opens, closes }).toEqual({ opens: 1, closes: 1 });
    expect(f.errors).toEqual([]);
  });

  it('releases a real child that sees deletion before the workspace watch', async () => {
    let child: Awaited<ReturnType<typeof fixture>> | undefined;
    const held = new Set<SessionId>();
    const f = workspaceFixture([meta('s', { latestUserMsgId: 'u' })], {
      async open(id, emit) {
        held.add(id);
        child = await fixture([entry('u', { status: 'processing' })], {
          readMeta: async () => f.catalog.get(id) ?? null,
          emit,
        });
        const observer = child.observer;
        return {
          observer,
          async close() {
            await observer.close();
            held.delete(id);
          },
        };
      },
    });
    await f.reader.start();
    await f.reader.flush();
    expect(held.size).toBe(1);
    if (!child) throw new Error('Missing history observer');
    f.catalog.delete('s' as SessionId);
    child.observer.refresh();
    await child.observer.flush();
    await f.reader.flush();
    expect(held.size).toBe(0);
    expect(f.reader.current).toEqual([]);
    f.reader.refresh('s' as SessionId);
    await f.reader.flush();
    expect(f.events.filter((e) => e.type === 'session.removed')).toEqual([
      { type: 'session.removed', sessionId: 's' },
    ]);
    expect(f.errors).toEqual([]);
  });

  it('captures catalog changes during initial enumeration and follows subsequent creation/deletion', async () => {
    const gate = deferred<void>();
    const f = workspaceFixture([meta('one')], {
      list: async () => {
        await gate.promise;
        return [meta('one')];
      },
    });
    const start = f.reader.start();
    f.catalog.set('two' as SessionId, meta('two'));
    f.reader.refresh('two' as SessionId);
    gate.resolve();
    await start;
    await f.reader.flush();
    const ready = f.events.findIndex((e) => e.type === 'ready');
    expect(f.events.slice(0, ready).some((e) => 'sessionId' in e && e.sessionId === 'two')).toBe(
      true
    );
    expect(f.held.has('two' as SessionId)).toBe(true);
    f.catalog.delete('two' as SessionId);
    f.reader.refresh('two' as SessionId);
    await f.reader.flush();
    expect(f.events.filter((e) => e.type === 'session.removed')).toEqual([
      { type: 'session.removed', sessionId: 'two' },
    ]);
    expect(f.held.has('two' as SessionId)).toBe(false);
    expect(f.reader.current.map((s) => s.sessionId)).toEqual(['one']);
  });

  it('reads catalog snapshots without acquiring rooms in one-shot mode', async () => {
    const f = workspaceFixture([meta('running', { status: { type: 'running' } })], {
      follow: false,
    });
    await f.reader.start();
    await f.reader.flush();
    expect(f.reader.current[0]).toMatchObject({
      sessionId: 'running',
      source: 'metadata',
      state: 'unknown',
    });
    expect(f.opened.size).toBe(0);
    expect(f.events.map((e) => e.type)).toEqual(['snapshot', 'ready']);
  });

  it('never bootstraps archived sessions even when metadata carries stale activation pointers', async () => {
    const f = workspaceFixture([
      meta('archived-stale-latest', {
        isArchived: true,
        status: { type: 'idle' },
        latestUserMsgId: 'u2',
        lastHandledUserMsgId: 'u1',
      }),
      meta('archived-stale-proc', {
        isArchived: true,
        status: { type: 'idle' },
        processingUserMsgId: 'u3',
      }),
      meta('active-running', {
        isArchived: false,
        status: { type: 'running' },
        processingUserMsgId: 'u4',
      }),
    ]);
    await f.reader.start();
    await f.reader.flush();
    expect([...f.held]).toEqual(['active-running']);
    expect(f.opened.has('archived-stale-latest' as SessionId)).toBe(false);
    expect(f.opened.has('archived-stale-proc' as SessionId)).toBe(false);
    expect(f.errors).toEqual([]);
  });

  it('isolates per-session HTTP 429 failures with cooldown instead of closing the workspace stream', async () => {
    vi.useFakeTimers();
    disposals.push(async () => {
      vi.useRealTimers();
    });
    const opened: SessionId[] = [];
    const sessionErrors: Array<{ id: SessionId; rateLimited: boolean; retryInMs: number }> = [];
    const events: SessionObserveEvent[] = [];
    const fatalErrors: unknown[] = [];
    const catalog = new Map<SessionId, SessionMeta>([
      ['s1' as SessionId, meta('s1', { status: { type: 'running' }, processingUserMsgId: 'u1' })],
      ['s2' as SessionId, meta('s2', { status: { type: 'running' }, processingUserMsgId: 'u2' })],
      ['s3' as SessionId, meta('s3', { status: { type: 'running' }, processingUserMsgId: 'u3' })],
    ]);
    const reader = new WorkspaceSessionObserver({
      listMetas: async () => [...catalog.values()],
      readMeta: async (id) => catalog.get(id) ?? null,
      async open(id) {
        if (id === 's1' && !sessionErrors.length) {
          throw new Error(
            'Streams sync failed: rate_limited ({"streamsContext":{"originalCode":"rate_limited","status":429}})'
          );
        }
        opened.push(id);
        return {
          observer: {
            current: {
              ...projectSessionCatalog(catalog.get(id)!),
              source: 'persisted',
              state: 'running',
            },
            refresh() {},
            async flush() {},
          },
          async close() {},
        };
      },
      async emit(event) {
        events.push(event);
      },
      onError(error) {
        fatalErrors.push(error);
      },
      onSessionError(id, _error, info) {
        if (info) sessionErrors.push({ id, ...info });
      },
      follow: true,
    });
    disposals.push(() => reader.close());
    await reader.start();
    await reader.flush();
    expect(fatalErrors).toEqual([]);
    expect(sessionErrors).toEqual([{ id: 's1', rateLimited: true, retryInMs: 15_000 }]);
    expect(events.some((e) => e.type === 'ready')).toBe(true);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(opened).toEqual(['s2']);
    await vi.advanceTimersByTimeAsync(1);
    await reader.flush();
    expect(fatalErrors).toEqual([]);
    expect(opened.sort()).toEqual(['s1', 's2', 's3']);
  });

  it('reopens a throttled room to confirm a turn that finished during cooldown', async () => {
    vi.useFakeTimers();
    disposals.push(async () => {
      vi.useRealTimers();
    });
    const id = 's' as SessionId;
    const row = meta(id, {
      latestUserMsgId: 'u',
      processingUserMsgId: 'u',
      status: { type: 'running' },
    });
    let failRoom!: (error: unknown) => void;
    const f = workspaceFixture([row], {
      async open(_id, emit, onError) {
        failRoom = onError;
        const done = row.status?.type === 'idle';
        const { observer } = await fixture(
          [
            entry('u', { status: done ? 'handled' : 'processing' }),
            entry('a', { role: 'assistant', userTurnId: 'u', finished: done }),
          ],
          { readMeta: async () => row, emit, onError }
        );
        return { observer, close: () => observer.close() };
      },
    });
    await f.reader.start();
    await f.reader.flush();
    failRoom(new Error('Streams sync failed: server_error ({"streamsContext":{"status":429}})'));
    row.status = { type: 'idle' };
    row.processingUserMsgId = undefined;
    row.lastHandledUserMsgId = 'u';
    f.reader.refresh(id);
    await f.reader.flush();
    await vi.advanceTimersByTimeAsync(14_999);
    expect(f.reader.current[0]).toMatchObject({ state: 'running', freshness: 'unavailable' });
    await vi.advanceTimersByTimeAsync(1);
    await f.reader.flush();
    expect(f.reader.current[0]).toMatchObject({
      state: 'idle',
      freshness: 'synced',
      latestTurn: { userTurnId: 'u', state: 'completed' },
    });
    expect(f.errors).toEqual([]);
  });

  it('keeps following other sessions when a history read fails during catalog refresh', async () => {
    const id = 's' as SessionId;
    const healthy = 'other' as SessionId;
    const row = meta(id, { processingUserMsgId: 'u' });
    const gate = deferred<void>();
    const reading = deferred<void>();
    let failRead = false;
    let child!: Awaited<ReturnType<typeof fixture>>;
    const f = workspaceFixture([row, meta(healthy)], {
      async open(_id, emit, onError) {
        child = await fixture([entry('u', { status: 'processing' })], {
          readMeta: async () => row,
          emit,
          onError,
          reader: (reader) => ({
            ...reader,
            async readDirectory(from, to) {
              if (!failRead) return reader.readDirectory(from, to);
              reading.resolve();
              await gate.promise;
              throw new Error('history temporarily unavailable');
            },
          }),
        });
        const { observer } = child;
        return {
          observer: {
            get current() {
              return observer.current;
            },
            refresh: () => observer.refresh(),
            flush() {
              if (failRead) gate.resolve();
              return observer.flush();
            },
          },
          close: () => observer.close(),
        };
      },
    });
    await f.reader.start();
    await f.reader.flush();
    failRead = true;
    child.writer.updateEntry('u', (turn) => ({ ...turn, status: 'handled' }));
    await reading.promise;
    f.reader.refresh(id);
    await f.reader.flushCatalog();
    f.catalog.set(healthy, meta(healthy, { title: 'still following' }));
    f.reader.refresh(healthy);
    await f.reader.flush();
    expect(f.errors).toEqual([]);
    expect(f.reader.current[0]).toMatchObject({ state: 'running', freshness: 'unavailable' });
    expect(f.events.at(-1)).toMatchObject({
      sessionId: healthy,
      session: { title: 'still following' },
    });
  });

  it('stops the workspace when writing a child snapshot fails', async () => {
    const broken = new Error('EPIPE');
    const f = workspaceFixture([meta('s', { processingUserMsgId: 'u' })], {
      async emit(event) {
        if (event.type === 'snapshot' && event.session.source === 'persisted') throw broken;
      },
    });
    await f.reader.start();
    await f.reader.flush();
    expect(f.errors).toEqual([broken]);
    expect(f.held.size).toBe(0);
  });
});
