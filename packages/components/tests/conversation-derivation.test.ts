import { writeStoredField } from './conversation-view-fixtures';
import { openReaderView } from './conversation-view-fixtures';
import { describe, expect, it, vi } from 'vitest';
import { LoroMap, type ContainerID, type LoroList } from 'loro-crdt';
import {
  resolveLatestSessionGoalFromHistory,
  type SessionGoalMessage,
  type SessionHistory,
} from '@lody/shared';
import { createLoroSessionData, type LoroSessionData } from '@lody/shared/session-data';
import {
  createConversationDerivation,
  createConversationViewFromReader,
  type ConversationView,
} from '../src/lib/conversation-view';
import {
  buildFixtureHistory,
  buildSessionDoc,
  createManualIdle,
  FIXTURE_SESSION_ID,
  reimport,
} from './conversation-view-fixtures';

/** Drain microtasks until `done()` or the bound is hit. No timers, no sleeps. */
const drain = async (done: () => boolean, bound = 200): Promise<void> => {
  for (let i = 0; i < bound && !done(); i += 1) await Promise.resolve();
};

const immediate = () => Promise.resolve();

const openView = async (
  rounds: number,
  options: { tailKeep?: number; maxHydrated?: number; hydrateChunkSize?: number } = {}
) => {
  const doc = reimport(buildSessionDoc(buildFixtureHistory(rounds)));
  const idle = createManualIdle();
  const view = await openReaderView(doc, {
    sessionId: FIXTURE_SESSION_ID,
    tailKeep: options.tailKeep ?? 2,
    maxHydrated: options.maxHydrated ?? 4,
    hydrateChunkSize: options.hydrateChunkSize ?? 64,
    hydrateItemBudget: 10_000,
    scheduleIdle: idle.scheduleIdle,
    yieldToEventLoop: immediate,
  });
  return { doc, idle, view };
};

const turnMapAt = (doc: ReturnType<typeof openView>['doc'], index: number): LoroMap => {
  const cid = (doc.getList('history') as LoroList).getShallowValue()[index] as ContainerID;
  return doc.getContainerById(cid) as LoroMap;
};

const countHydrated = (view: ConversationView): number => {
  let hydrated = 0;
  for (let i = 0; i < view.turnCount; i += 1) if (view.isHydrated(i)) hydrated += 1;
  return hydrated;
};

/** One fact per turn: how many file diffs it carries. */
const deriveDiffCount = (turn: { fileDiff?: unknown }) => ({
  diffs: Array.isArray(turn.fileDiff) ? turn.fileDiff.length : 0,
});

describe('createConversationDerivation', () => {
  it('lets a returning conversation paint before its scan and holds hydration while hidden', async () => {
    const { view, idle } = await openView(20, { tailKeep: 0 });
    idle.runAll();
    await view.ready;
    const pending: Array<() => void> = [];
    const derivation = createConversationDerivation(view, deriveDiffCount, {
      yieldToEventLoop: () => new Promise<void>((resolve) => pending.push(resolve)),
    });
    try {
      expect(derivation.facts.size).toBe(0);
      expect(countHydrated(view)).toBe(0);
      derivation.setActive(false);
      pending.shift()!();
      await drain(() => pending.length > 0, 100);
      expect(derivation.facts.size).toBe(0);
      expect(countHydrated(view)).toBe(0);
      derivation.setActive(true);
      for (let i = 0; i < 100 && !derivation.complete; i++) {
        pending.shift()?.();
        await drain(() => pending.length > 0 || derivation.complete, 100);
      }
      expect(derivation.complete).toBe(true);
      expect(derivation.facts.size).toBe(view.turnCount);
      const fact = derivation.facts.get('a-0');
      derivation.setActive(false);
      derivation.setActive(true);
      expect(derivation.facts.get('a-0')).toBe(fact);
      expect(derivation.complete).toBe(true);
      expect(pending).toHaveLength(0);
    } finally {
      derivation.dispose();
      for (const resolve of pending) resolve();
      view.dispose();
    }
  });
  it.each(['loro'] as const)(
    'refreshes evicted goal and diff facts through the shipped reader (%s)',
    async (backend) => {
      const history = buildFixtureHistory(50);
      const goal: SessionGoalMessage = {
        type: 'goal',
        threadId: 'goal-thread',
        objective: 'Finish the task',
        status: 'active',
      };
      history[1]!.items.push(goal);
      const doc = buildSessionDoc(history);
      const data: LoroSessionData =
        backend === 'loro'
          ? createLoroSessionData({ sessionId: FIXTURE_SESSION_ID, doc })
          : (() => {
              throw new Error('unknown fixture backend');
            })();
      const idle = createManualIdle();
      const view = createConversationViewFromReader(data.history, {
        sessionId: FIXTURE_SESSION_ID,
        tailKeep: 2,
        maxHydrated: 4,
        scheduleIdle: idle.scheduleIdle,
        yieldToEventLoop: immediate,
      });
      await drain(() => view.turnCount === history.length, 1000);
      const derivation = createConversationDerivation(
        view,
        (turn) => ({
          goal: resolveLatestSessionGoalFromHistory([turn]),
          ...deriveDiffCount(turn),
        }),
        { chunkSize: 8, yieldToEventLoop: immediate }
      );
      await drain(() => {
        idle.runAll();
        return derivation.complete;
      }, 10000);
      expect(derivation.complete).toBe(true);
      const target = view.indexOf('a-0');
      expect(view.isHydrated(target)).toBe(false);
      expect(derivation.facts.get('a-0')?.goal?.status).toBe('active');
      for (const status of ['paused', 'active', 'cleared'] as const) {
        const eviction = view.acquireRange(20, 28);
        await eviction.ready;
        eviction.release();
        expect(view.isHydrated(target)).toBe(false);
        const result = await data.commands.applyHistoryAction(
          status === 'cleared'
            ? { kind: 'clear-goal', threadId: goal.threadId, updatedAt: 10 }
            : { kind: 'upsert-goal', goal: { ...goal, status }, fallback: history[1]! }
        );
        expect(result.matched).toBe(true);
        await drain(
          () => derivation.complete && derivation.facts.get('a-0')?.goal?.status === status,
          10000
        );
        expect(derivation.facts.get('a-0')?.goal?.status).toBe(status);
      }
      const result = await writeStoredField(data, 'a-0', 'fileDiff', {
        kind: 'set',
        value: [
          { filePath: 'src/new.ts', add: 1, del: 0 },
          { filePath: 'src/another.ts', add: 2, del: 0 },
        ],
      });
      expect(result.status).toBe('accepted');
      await drain(() => derivation.complete && derivation.facts.get('a-0')?.diffs === 2, 10000);
      expect(derivation.facts.get('a-0')?.diffs).toBe(2);
      expect(derivation.facts.size).toBe(history.length);
      derivation.dispose();
      view.dispose();
    }
  );

  it('derives from detached reads that announce nothing and rereads one an edit fenced', async () => {
    const history = buildFixtureHistory(60);
    const doc = buildSessionDoc(history);
    const data = createLoroSessionData({ sessionId: FIXTURE_SESSION_ID, doc });
    const target = 'a-3';
    let entered: () => void = () => {};
    const reached = new Promise<void>((resolve) => (entered = resolve));
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    const readForDisplay = data.history.readTurnForDisplay!.bind(data.history);
    let gated = true;
    data.history.readTurnForDisplay = async (turnId) => {
      const read = structuredClone(await readForDisplay(turnId));
      if (turnId === target && gated) {
        gated = false;
        entered();
        await released;
      }
      return read;
    };
    const idle = createManualIdle();
    const view = createConversationViewFromReader(data.history, {
      sessionId: FIXTURE_SESSION_ID,
      tailKeep: 2,
      maxHydrated: 4,
      scheduleIdle: idle.scheduleIdle,
      yieldToEventLoop: immediate,
    });
    await drain(() => view.turnCount === history.length, 1000);
    const announced = new Set<string>();
    view.subscribe((change) => {
      if (change.kind === 'changed') for (const id of change.ids) announced.add(id);
    });
    const derivation = createConversationDerivation(view, deriveDiffCount, {
      chunkSize: 8,
      yieldToEventLoop: immediate,
      backgroundNotifyMs: 0,
    });
    let atTarget = false;
    void reached.then(() => (atTarget = true));
    await drain(() => {
      idle.runAll();
      return atTarget;
    }, 10000);
    expect(atTarget).toBe(true);
    const edit = await writeStoredField(data, target, 'fileDiff', {
      kind: 'set',
      value: [{ filePath: 'src/edited.ts', add: 1, del: 0 }],
    });
    expect(edit.status).toBe('accepted');
    release();
    await drain(() => {
      idle.runAll();
      return derivation.complete;
    }, 10000);
    expect(derivation.complete).toBe(true);
    expect(derivation.facts.size).toBe(history.length);
    expect(derivation.facts.get(target)?.diffs).toBe(1);
    expect(view.isHydrated(view.indexOf(target))).toBe(false);
    const tail = [history.length - 2, history.length - 1].map((i) => history[i]!.id);
    expect([...announced].filter((id) => id !== target && !tail.includes(id))).toEqual([]);
    derivation.dispose();
    view.dispose();
  });

  it('reads only the item types a fact declares for turns it reads alone', async () => {
    const history = buildFixtureHistory(40);
    const goal: SessionGoalMessage = {
      type: 'goal',
      threadId: 'goal-thread',
      objective: 'Finish the task',
      status: 'active',
    };
    history[3]!.items.push(goal);
    const doc = buildSessionDoc(history);
    const data = createLoroSessionData({ sessionId: FIXTURE_SESSION_ID, doc });
    data.history.readTurnSelectingItems = (turnId, itemTypes) => {
      const read = data.history.readTurn(turnId);
      if (read.state !== 'ready') return read;
      const items = (read.turn.items as { type: string }[]).filter((item) =>
        itemTypes.includes(item.type)
      );
      return { state: 'ready', turn: { ...read.turn, items } as never };
    };
    const idle = createManualIdle();
    const view = createConversationViewFromReader(data.history, {
      sessionId: FIXTURE_SESSION_ID,
      tailKeep: 2,
      maxHydrated: 4,
      scheduleIdle: idle.scheduleIdle,
      yieldToEventLoop: immediate,
    });
    await drain(() => view.turnCount === history.length, 1000);
    const seenTypes = new Set<string>();
    const derive = Object.assign(
      (turn: SessionHistory, row: { id: string }) => {
        if (view.indexOf(row.id) < view.turnCount - 2)
          for (const item of turn.items as { type: string }[]) seenTypes.add(item.type);
        return { goal: resolveLatestSessionGoalFromHistory([turn])?.status ?? null };
      },
      { itemTypes: ['goal'] as const }
    );
    const derivation = createConversationDerivation(view, derive, {
      chunkSize: 8,
      yieldToEventLoop: immediate,
      backgroundNotifyMs: 0,
    });
    await drain(() => {
      idle.runAll();
      return derivation.complete;
    }, 10000);
    expect(derivation.complete).toBe(true);
    expect(derivation.facts.get(history[3]!.id)?.goal).toBe('active');
    expect([...seenTypes]).toEqual(['goal']);
    derivation.dispose();
    view.dispose();
  });

  it('yields detached reads on workBudgetMs and cancels remaining reads when hidden', async () => {
    const history = buildFixtureHistory(15);
    const doc = buildSessionDoc(history);
    const data = createLoroSessionData({ sessionId: FIXTURE_SESSION_ID, doc });
    const readForDisplay = data.history.readTurnForDisplay!.bind(data.history);
    let clock = 0;
    let reads = 0;
    data.history.readTurnForDisplay = (turnId) => {
      reads += 1;
      clock += 10;
      return readForDisplay(turnId);
    };
    const idle = createManualIdle();
    const viewYields: Array<() => void> = [];
    const view = createConversationViewFromReader(data.history, {
      sessionId: FIXTURE_SESSION_ID,
      tailKeep: 0,
      maxHydrated: 4,
      workBudgetMs: 10,
      workNow: () => clock,
      scheduleIdle: idle.scheduleIdle,
      yieldToEventLoop: () => new Promise<void>((resolve) => viewYields.push(resolve)),
    });
    const derivation = createConversationDerivation(view, deriveDiffCount, {
      chunkSize: 8,
      yieldToEventLoop: immediate,
      backgroundNotifyMs: 0,
    });
    try {
      await drain(() => {
        idle.runAll();
        return viewYields.length > 0;
      }, 1000);
      expect(reads).toBe(1);
      expect(derivation.complete).toBe(false);
      derivation.setActive(false);
      viewYields.shift()!();
      await drain(() => viewYields.length > 0, 100);
      expect(reads).toBe(1);
      expect(derivation.complete).toBe(false);
      derivation.setActive(true);
      for (let i = 0; i < 200 && !derivation.complete; i += 1) {
        idle.runAll();
        viewYields.shift()?.();
        await drain(() => viewYields.length > 0 || derivation.complete, 100);
      }
      expect(derivation.complete).toBe(true);
      expect(derivation.facts.size).toBe(history.length);
    } finally {
      derivation.dispose();
      for (const resolve of viewYields) resolve();
      view.dispose();
    }
  });

  it('fences already-hydrated turns in readDetached when evicted and edited mid-batch', async () => {
    const history = buildFixtureHistory(10);
    const doc = buildSessionDoc(history);
    const data = createLoroSessionData({ sessionId: FIXTURE_SESSION_ID, doc });
    const heldTarget = history[history.length - 1]!.id;
    const gatedTarget = history[history.length - 2]!.id;
    let entered: () => void = () => {};
    const reached = new Promise<void>((resolve) => (entered = resolve));
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    const readForDisplay = data.history.readTurnForDisplay!.bind(data.history);
    let gated = true;
    data.history.readTurnForDisplay = async (turnId) => {
      const read = structuredClone(await readForDisplay(turnId));
      if (turnId === gatedTarget && gated) {
        gated = false;
        entered();
        await released;
      }
      return read;
    };
    const idle = createManualIdle();
    const view = createConversationViewFromReader(data.history, {
      sessionId: FIXTURE_SESSION_ID,
      tailKeep: 0,
      maxHydrated: 4,
      scheduleIdle: idle.scheduleIdle,
      yieldToEventLoop: immediate,
    });
    await drain(() => {
      idle.runAll();
      return view.turnCount === history.length;
    }, 1000);
    await view.ready;
    const pin = view.acquireRange(history.length - 1, history.length);
    await pin.ready;
    pin.release();
    expect(view.isHydrated(history.length - 1)).toBe(true);
    expect(view.isHydrated(history.length - 2)).toBe(false);

    const derivation = createConversationDerivation(view, deriveDiffCount, {
      chunkSize: 4,
      yieldToEventLoop: immediate,
      backgroundNotifyMs: 0,
    });
    try {
      let atGate = false;
      void reached.then(() => (atGate = true));
      await drain(() => {
        idle.runAll();
        return atGate;
      }, 1000);
      expect(atGate).toBe(true);
      const evict = view.acquireRange(0, 4);
      await evict.ready;
      evict.release();
      expect(view.isHydrated(history.length - 1)).toBe(false);
      const edit = await writeStoredField(data, heldTarget, 'fileDiff', {
        kind: 'set',
        value: [{ filePath: 'src/held-edited.ts', add: 1, del: 0 }],
      });
      expect(edit.status).toBe('accepted');
      release();
      await drain(() => {
        idle.runAll();
        return derivation.complete;
      }, 10000);
      expect(derivation.complete).toBe(true);
      expect(derivation.facts.size).toBe(history.length);
      expect(derivation.facts.get(heldTarget)?.diffs).toBe(1);
    } finally {
      release();
      derivation.dispose();
      view.dispose();
    }
  });

  it('settles ready, retries idle tail hydration, and completes derivation after a transient idle read failure', async () => {
    vi.useFakeTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    const history = buildFixtureHistory(5);
    const doc = buildSessionDoc(history);
    const data = createLoroSessionData({ sessionId: FIXTURE_SESSION_ID, doc });
    const deferredTarget = history[history.length - 2]!.id;
    const readForDisplay = data.history.readTurnForDisplay!.bind(data.history);
    let failOnce = true;
    data.history.readTurnForDisplay = async (turnId) => {
      if (turnId === deferredTarget && failOnce) {
        failOnce = false;
        throw new Error('transient idle tail failure');
      }
      return readForDisplay(turnId);
    };
    const idle = createManualIdle();
    const view = createConversationViewFromReader(data.history, {
      sessionId: FIXTURE_SESSION_ID,
      tailKeep: 4,
      maxHydrated: 8,
      hydrateItemBudget: 1,
      scheduleIdle: idle.scheduleIdle,
      yieldToEventLoop: immediate,
    });
    const derivation = createConversationDerivation(view, deriveDiffCount, {
      chunkSize: 4,
      yieldToEventLoop: immediate,
      backgroundNotifyMs: 0,
    });
    try {
      await drain(() => view.isHydrated(history.length - 1), 200);
      expect(view.turnCount).toBe(history.length);
      expect(view.isHydrated(history.length - 1)).toBe(true);
      expect(view.isHydrated(history.length - 2)).toBe(false);

      idle.runAll();
      await view.ready;
      await drain(() => derivation.complete, 1000);
      expect(unhandled).toEqual([]);
      expect(derivation.complete).toBe(true);
      expect(derivation.facts.size).toBe(history.length);

      await vi.advanceTimersByTimeAsync(50);
      idle.runAll();
      await drain(() => view.isHydrated(history.length - 2), 200);
      expect(view.isHydrated(history.length - 2)).toBe(true);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      derivation.dispose();
      view.dispose();
      data.dispose();
      vi.useRealTimers();
    }
  });

  it('loads older pages and derives full history when a snapshot imports >40 turns into an empty LoroDoc', async () => {
    const emptyDoc = buildSessionDoc([]);
    const data = createLoroSessionData({ sessionId: FIXTURE_SESSION_ID, doc: emptyDoc });
    const idle = createManualIdle();
    const view = createConversationViewFromReader(data.history, {
      sessionId: FIXTURE_SESSION_ID,
      tailKeep: 2,
      maxHydrated: 4,
      scheduleIdle: idle.scheduleIdle,
      yieldToEventLoop: immediate,
    });
    const derivation = createConversationDerivation(view, deriveDiffCount, {
      chunkSize: 16,
      yieldToEventLoop: immediate,
      backgroundNotifyMs: 0,
    });
    try {
      await drain(() => {
        idle.runAll();
        return derivation.complete;
      }, 1000);
      expect(view.turnCount).toBe(0);
      expect(derivation.complete).toBe(true);
      expect(derivation.facts.size).toBe(0);

      const history = buildFixtureHistory(50);
      history[1]!.fileDiff = [{ filePath: 'src/early.ts', add: 3, del: 0 }];
      const remote = buildSessionDoc(history);
      emptyDoc.import(remote.export({ mode: 'snapshot' }));

      await drain(() => {
        idle.runAll();
        return derivation.complete && view.loadedFrom === 0 && derivation.facts.size === history.length;
      }, 5000);
      expect(view.turnCount).toBe(history.length);
      expect(view.loadedFrom).toBe(0);
      expect(view.hasMoreOlder).toBe(false);
      expect(derivation.complete).toBe(true);
      expect(derivation.facts.size).toBe(history.length);
      expect(derivation.facts.get('a-0')?.diffs).toBe(1);
    } finally {
      derivation.dispose();
      view.dispose();
      data.dispose();
    }
  });

  it('never marks derivation complete before initial directory load succeeds', async () => {
    vi.useFakeTimers();
    const history = buildFixtureHistory(4);
    const doc = buildSessionDoc(history);
    const data = createLoroSessionData({ sessionId: FIXTURE_SESSION_ID, doc });
    const readLatest = data.history.readLatestDirectoryPage!.bind(data.history);
    let failInitial = true;
    data.history.readLatestDirectoryPage = async (limit) => {
      if (failInitial) {
        failInitial = false;
        throw new Error('initial directory read failed');
      }
      return readLatest(limit);
    };
    const idle = createManualIdle();
    const view = createConversationViewFromReader(data.history, {
      sessionId: FIXTURE_SESSION_ID,
      tailKeep: 2,
      maxHydrated: 4,
      scheduleIdle: idle.scheduleIdle,
      yieldToEventLoop: immediate,
    });
    const derivation = createConversationDerivation(view, deriveDiffCount, {
      chunkSize: 4,
      yieldToEventLoop: immediate,
      backgroundNotifyMs: 0,
    });
    try {
      await view.ready;
      await drain(() => false, 30);
      expect(view.directoryReady).toBe(false);
      expect(derivation.complete).toBe(false);
      expect(derivation.facts.size).toBe(0);

      await vi.advanceTimersByTimeAsync(50);
      await drain(() => {
        idle.runAll();
        return derivation.complete;
      }, 1000);
      expect(view.directoryReady).toBe(true);
      expect(derivation.complete).toBe(true);
      expect(derivation.facts.size).toBe(history.length);
    } finally {
      derivation.dispose();
      view.dispose();
      data.dispose();
      vi.useRealTimers();
    }
  });

  it('completes derivation and directory leases after non-paged initial failure on an empty session', async () => {
    vi.useFakeTimers();
    const doc = buildSessionDoc([]);
    const data = createLoroSessionData({ sessionId: FIXTURE_SESSION_ID, doc });
    const base = data.history;
    let failInitial = true;
    const reader: import('@lody/shared/session-data').SessionHistoryReader = {
      count: () => base.count(),
      readAt: (position) => base.readAt(position),
      readTurn: (turnId) => base.readTurn(turnId),
      readRange: (from, to) => base.readRange(from, to),
      readDirectory: (from, to) => base.readDirectory(from, to),
      readAll: () => base.readAll(),
      readTurnOutput: (userTurnId) => base.readTurnOutput(userTurnId),
      observe: (listener) => {
        const obs = base.observe(listener);
        return {
          initial: failInitial
            ? ((failInitial = false), Promise.reject(new Error('empty initial failed')))
            : obs.initial,
          unsubscribe: obs.unsubscribe,
        };
      },
    };
    const idle = createManualIdle();
    const view = createConversationViewFromReader(reader, {
      sessionId: FIXTURE_SESSION_ID,
      tailKeep: 2,
      scheduleIdle: idle.scheduleIdle,
      yieldToEventLoop: immediate,
    });
    const derivation = createConversationDerivation(view, deriveDiffCount, {
      chunkSize: 4,
      yieldToEventLoop: immediate,
      backgroundNotifyMs: 0,
    });
    const lease = view.acquireDirectory!();
    try {
      await view.ready;
      await drain(() => false, 30);
      expect(view.directoryReady).toBe(false);
      expect(derivation.complete).toBe(false);

      await vi.advanceTimersByTimeAsync(50);
      await lease.ready;
      await drain(() => {
        idle.runAll();
        return derivation.complete;
      }, 1000);
      expect(view.directoryReady).toBe(true);
      expect(derivation.complete).toBe(true);
      expect(derivation.facts.size).toBe(0);
    } finally {
      lease.release();
      derivation.dispose();
      view.dispose();
      data.dispose();
      vi.useRealTimers();
    }
  });

  it('does not declare derivation complete with stale or missing facts while a paged shrink awaits tail hydration', async () => {
    const history = buildFixtureHistory(25);
    const doc = buildSessionDoc(history);
    const data = createLoroSessionData({ sessionId: FIXTURE_SESSION_ID, doc });
    const shrinkTailId = history[29]!.id;
    const shrinkEntered = Promise.withResolvers<void>();
    const shrinkRelease = Promise.withResolvers<void>();
    const readForDisplay = data.history.readTurnForDisplay!.bind(data.history);
    let gateShrink = false;
    data.history.readTurnForDisplay = async (turnId) => {
      const result = await readForDisplay(turnId);
      if (turnId === shrinkTailId && gateShrink) {
        gateShrink = false;
        shrinkEntered.resolve();
        await shrinkRelease.promise;
      }
      return result;
    };
    const idle = createManualIdle();
    const view = createConversationViewFromReader(data.history, {
      sessionId: FIXTURE_SESSION_ID,
      tailKeep: 2,
      maxHydrated: 4,
      scheduleIdle: idle.scheduleIdle,
      yieldToEventLoop: immediate,
    });
    const pendingYields: Array<() => void> = [];
    const derivation = createConversationDerivation(view, deriveDiffCount, {
      chunkSize: 40,
      yieldToEventLoop: () => new Promise<void>((resolve) => pendingYields.push(resolve)),
      backgroundNotifyMs: 0,
    });
    const observedCompleteSnapshots: Array<{ size: number; hasRemoved: boolean }> = [];
    const unsubscribe = derivation.subscribe(() => {
      if (derivation.complete) {
        observedCompleteSnapshots.push({
          size: derivation.facts.size,
          hasRemoved: derivation.facts.has(history[49]!.id),
        });
      }
    });
    try {
      await drain(() => {
        idle.runAll();
        return view.turnCount === 50 && pendingYields.length > 0;
      }, 1000);
      await view.ready;
      expect(view.loadedFrom).toBe(10);
      expect(view.hasMoreOlder).toBe(true);
      pendingYields.shift()!();
      await drain(() => pendingYields.length > 0 && derivation.facts.size === 40, 1000);
      expect(derivation.complete).toBe(false);

      gateShrink = true;
      const survivorId = history[20]!.id;
      const survivorMap = turnMapAt(doc, 20);
      survivorMap.set('fileDiff', [{ filePath: 'src/survivor-edit.ts', add: 4, del: 0 }] as never);
      doc.getList('history').delete(30, 20);
      doc.commit();
      await shrinkEntered.promise;

      for (let tick = 0; tick < 5; tick += 1) {
        pendingYields.shift()?.();
        await drain(() => pendingYields.length > 0, 200);
      }
      expect(observedCompleteSnapshots).toEqual([]);
      expect(derivation.complete).toBe(false);

      shrinkRelease.resolve();
      for (let i = 0; i < 100 && !derivation.complete; i += 1) {
        idle.runAll();
        pendingYields.shift()?.();
        await drain(() => pendingYields.length > 0 || derivation.complete, 200);
      }
      expect(derivation.complete).toBe(true);
      expect(derivation.facts.size).toBe(30);
      expect(derivation.facts.has(history[49]!.id)).toBe(false);
      expect(derivation.facts.has(history[0]!.id)).toBe(true);
      expect(derivation.facts.get(survivorId)?.diffs).toBe(1);
      expect(observedCompleteSnapshots.every((s) => s.size === 30 && !s.hasRemoved)).toBe(true);
    } finally {
      unsubscribe();
      shrinkRelease.resolve();
      for (const resolve of pendingYields) resolve();
      derivation.dispose();
      view.dispose();
      data.dispose();
    }
  });

  it('invalidates evicted turn facts on a non-paged same-length mixed structural batch', async () => {
    const history = buildFixtureHistory(3);
    const doc = buildSessionDoc(history);
    const data = createLoroSessionData({ sessionId: FIXTURE_SESSION_ID, doc });
    const base = data.history;
    const reader: import('@lody/shared/session-data').SessionHistoryReader = {
      count: () => base.count(),
      readAt: (position) => base.readAt(position),
      readTurn: (turnId) => base.readTurn(turnId),
      readRange: (from, to) => base.readRange(from, to),
      readDirectory: (from, to) => base.readDirectory(from, to),
      readAll: () => base.readAll(),
      readTurnOutput: (userTurnId) => base.readTurnOutput(userTurnId),
      observe: (listener) => base.observe(listener),
    };
    const idle = createManualIdle();
    const view = createConversationViewFromReader(reader, {
      sessionId: FIXTURE_SESSION_ID,
      tailKeep: 2,
      maxHydrated: 2,
      scheduleIdle: idle.scheduleIdle,
      yieldToEventLoop: immediate,
    });
    const derivation = createConversationDerivation(view, deriveDiffCount, {
      chunkSize: 4,
      yieldToEventLoop: immediate,
      backgroundNotifyMs: 0,
    });
    try {
      await drain(() => {
        idle.runAll();
        return derivation.complete;
      }, 1000);
      expect(view.isHydrated(1)).toBe(false);
      const beforeDiffs = derivation.facts.get('a-0')?.diffs ?? 0;

      turnMapAt(doc, 1).set('fileDiff', [
        { filePath: 'src/evicted-1.ts', add: 2, del: 0 },
        { filePath: 'src/evicted-2.ts', add: 3, del: 0 },
      ] as never);
      turnMapAt(doc, 5).set('id', 'a-2-renamed');
      doc.commit();

      await drain(() => {
        idle.runAll();
        return derivation.complete && derivation.facts.get('a-0')?.diffs === 2;
      }, 2000);
      expect(beforeDiffs).not.toBe(2);
      expect(derivation.complete).toBe(true);
      expect(derivation.facts.get('a-0')?.diffs).toBe(2);
      expect(derivation.facts.has('a-2-renamed')).toBe(true);
    } finally {
      derivation.dispose();
      view.dispose();
      data.dispose();
    }
  });

  it('keeps directoryReady and derivation.complete false during structural fetch retry backoff', async () => {
    vi.useFakeTimers();
    const history = buildFixtureHistory(5);
    const doc = buildSessionDoc(history);
    const data = createLoroSessionData({ sessionId: FIXTURE_SESSION_ID, doc });
    const readLatest = data.history.readLatestDirectoryPage!.bind(data.history);
    let failRefresh = false;
    data.history.readLatestDirectoryPage = async (limit) => {
      if (failRefresh) {
        failRefresh = false;
        throw new Error('transient structural refresh failure');
      }
      return readLatest(limit);
    };
    const idle = createManualIdle();
    const view = createConversationViewFromReader(data.history, {
      sessionId: FIXTURE_SESSION_ID,
      tailKeep: 2,
      maxHydrated: 4,
      scheduleIdle: idle.scheduleIdle,
      yieldToEventLoop: immediate,
    });
    const derivation = createConversationDerivation(view, deriveDiffCount, {
      chunkSize: 4,
      yieldToEventLoop: immediate,
      backgroundNotifyMs: 0,
    });
    try {
      await drain(() => {
        idle.runAll();
        return derivation.complete;
      }, 1000);
      expect(view.directoryReady).toBe(true);
      expect(derivation.complete).toBe(true);
      expect(derivation.facts.size).toBe(10);

      failRefresh = true;
      turnMapAt(doc, 0).set('fileDiff', [
        { filePath: 'src/retry-a.ts', add: 1, del: 0 },
        { filePath: 'src/retry-b.ts', add: 2, del: 0 },
      ] as never);
      doc.getList('history').delete(8, 2);
      doc.commit();

      await drain(() => !view.directoryReady, 100);
      derivation.setActive(false);
      derivation.setActive(true);
      await drain(() => false, 50);
      expect(view.directoryReady).toBe(false);
      expect(derivation.complete).toBe(false);

      await vi.advanceTimersByTimeAsync(50);
      await drain(() => {
        idle.runAll();
        return derivation.complete && view.directoryReady === true;
      }, 1000);
      expect(view.directoryReady).toBe(true);
      expect(derivation.complete).toBe(true);
      expect(derivation.facts.size).toBe(8);
      expect(derivation.facts.has(history[9]!.id)).toBe(false);
      expect(derivation.facts.get(history[0]!.id)?.diffs).toBe(2);
    } finally {
      derivation.dispose();
      view.dispose();
      data.dispose();
      vi.useRealTimers();
    }
  });

  it('keeps directoryReady false and holds acquireDirectory and derivation while structural changes wait in pendingChanges', async () => {
    const history = buildFixtureHistory(2);
    const doc = buildSessionDoc(history);
    const data = createLoroSessionData({ sessionId: FIXTURE_SESSION_ID, doc });
    const tailEntered = Promise.withResolvers<void>();
    const tailRelease = Promise.withResolvers<void>();
    const readForDisplay = data.history.readTurnForDisplay!.bind(data.history);
    let gateFirst = true;
    data.history.readTurnForDisplay = async (turnId) => {
      if (turnId === 'a-1' && gateFirst) {
        gateFirst = false;
        tailEntered.resolve();
        await tailRelease.promise;
      }
      return readForDisplay(turnId);
    };
    const idle = createManualIdle();
    const view = createConversationViewFromReader(data.history, {
      sessionId: FIXTURE_SESSION_ID,
      tailKeep: 2,
      maxHydrated: 8,
      scheduleIdle: idle.scheduleIdle,
      yieldToEventLoop: immediate,
    });
    const lease = view.acquireDirectory!('focus-turn');
    let leaseSettled = false;
    void lease.ready.then(() => {
      leaseSettled = true;
    });
    const derivation = createConversationDerivation(view, deriveDiffCount, {
      chunkSize: 8,
      yieldToEventLoop: immediate,
      backgroundNotifyMs: 0,
    });
    try {
      await tailEntered.promise;
      doc.getList('history').push({
        id: 'focus-turn',
        role: 'assistant',
        timestamp: '2026-01-01T00:00:00Z',
        items: [{ type: 'text', text: 'focused' }],
        fileDiff: [{ filePath: 'src/focus.ts', add: 1, del: 0 }],
      } as never);
      doc.commit();

      idle.runAll();
      await view.ready;
      await drain(() => false, 50);
      expect(view.directoryReady).toBe(false);
      expect(leaseSettled).toBe(false);
      expect(derivation.complete).toBe(false);

      tailRelease.resolve();
      await lease.ready;
      await drain(() => {
        idle.runAll();
        return derivation.complete && view.directoryReady === true;
      }, 1000);
      expect(view.directoryReady).toBe(true);
      expect(view.indexOf('focus-turn')).toBe(4);
      expect(leaseSettled).toBe(true);
      expect(derivation.complete).toBe(true);
      expect(derivation.facts.size).toBe(5);
      expect(derivation.facts.get('focus-turn')?.diffs).toBe(1);
    } finally {
      tailRelease.resolve();
      lease.release();
      derivation.dispose();
      view.dispose();
      data.dispose();
    }
  });
});
