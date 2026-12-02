import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionHistoryInput, SessionId } from '@lody/shared';
import type { Logger } from '@/utils/logger';

import {
  DEFAULT_TURN_HISTORY_GATE_TIMEOUT_MS,
  TurnHistoryGate,
  type TurnHistoryGateOpenReason,
} from './turn-history-gate';

const sessionId = 'session-1' as SessionId;
const userTurnId = 'user-turn-1';

const logger = {
  debug: () => {},
  trace: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
} as unknown as Logger;

function userEntry(id: string): SessionHistoryInput {
  return {
    id,
    role: 'user',
    timestamp: '2026-07-03T00:00:00.000Z',
    read: undefined,
    userId: 'user-1',
    fileDiff: [],
    items: [] as unknown as SessionHistoryInput['items'],
  };
}

function assistantEntry(id: string): SessionHistoryInput {
  return { ...userEntry(id), role: 'assistant', userId: undefined };
}

/** Minimal fake of the session doc surface the gate consumes. */
function createFakeDoc(initialHistory: SessionHistoryInput[] = []) {
  let history = initialHistory;
  const listeners = new Set<() => void>();
  const unsubscribed: Array<() => void> = [];
  return {
    setHistory(next: SessionHistoryInput[]) {
      history = next;
      for (const listener of [...listeners]) {
        listener();
      }
    },
    get subscriberCount() {
      return listeners.size;
    },
    unsubscribed,
    readHistory: () => Promise.resolve(history),
    subscribeHistory: (listener: () => void) => {
      listeners.add(listener);
      const unsubscribe = () => {
        listeners.delete(listener);
      };
      unsubscribed.push(unsubscribe);
      return unsubscribe;
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
}

describe('TurnHistoryGate', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('alreadyOpen() resolves immediately and never runs hooks', async () => {
    const gate = TurnHistoryGate.alreadyOpen();
    expect(gate.isOpen).toBe(true);
    await expect(gate.waitUntilOpen()).resolves.toBeUndefined();
  });

  it('opens immediately when the user turn entry is already local', async () => {
    const doc = createFakeDoc([userEntry(userTurnId)]);
    const reasons: TurnHistoryGateOpenReason[] = [];
    const gate = TurnHistoryGate.waitForUserTurn({
      logger,
      sessionId,
      userTurnId,
      readHistory: doc.readHistory,
      subscribeHistory: doc.subscribeHistory,
      onBeforeOpen: async (reason) => {
        reasons.push(reason);
      },
    });
    await flushMicrotasks();
    expect(gate.isOpen).toBe(true);
    expect(reasons).toEqual(['user-turn-synced']);
    await expect(gate.waitUntilOpen()).resolves.toBeUndefined();
    expect(doc.subscriberCount).toBe(0);
  });

  it('stays pending until the user turn entry syncs, then releases waiters after onBeforeOpen', async () => {
    // An assistant entry for a DIFFERENT turn must not satisfy the gate.
    const doc = createFakeDoc([assistantEntry('assistant:old-turn')]);
    const order: string[] = [];
    const gate = TurnHistoryGate.waitForUserTurn({
      logger,
      sessionId,
      userTurnId,
      readHistory: doc.readHistory,
      subscribeHistory: doc.subscribeHistory,
      onBeforeOpen: async () => {
        order.push('hook');
      },
    });
    const waiter = gate.waitUntilOpen().then(() => {
      order.push('waiter');
    });
    await flushMicrotasks();
    expect(gate.isOpen).toBe(false);

    // A history change without the entry does not open the gate.
    doc.setHistory([assistantEntry('assistant:old-turn'), userEntry('some-other-turn')]);
    await flushMicrotasks();
    expect(gate.isOpen).toBe(false);

    doc.setHistory([userEntry('some-other-turn'), userEntry(userTurnId)]);
    await flushMicrotasks();
    await waiter;
    expect(gate.isOpen).toBe(true);
    expect(order).toEqual(['hook', 'waiter']);
    expect(doc.subscriberCount).toBe(0);
  });

  it.each([false, true])(
    'keeps a signal-aware assistant write after timeout unless disposed (dispose=%s)',
    async (dispose) => {
      let completeRead: () => void = () => {};
      const read = new Promise<void>((resolve) => {
        completeRead = resolve;
      });
      const entries: string[] = [];
      const gate = TurnHistoryGate.waitForUserTurn({
        logger,
        sessionId,
        userTurnId,
        hasUserTurn: async () => false,
        subscribeHistory: () => undefined,
        timeoutMs: 1_000,
        onBeforeOpen: async (_reason, signal) => {
          await read;
          if (!signal.aborted) entries.push('assistant:with-author-and-model');
        },
      });
      await vi.advanceTimersByTimeAsync(1_000);
      await gate.waitUntilOpen();
      expect(entries).toEqual([]);
      if (dispose) gate.dispose();
      completeRead();
      await flushMicrotasks();
      expect(entries).toEqual(dispose ? [] : ['assistant:with-author-and-model']);
      gate.dispose();
    }
  );

  it('opens on timeout when the entry never syncs (bounded degradation)', async () => {
    const doc = createFakeDoc([]);
    const reasons: TurnHistoryGateOpenReason[] = [];
    const gate = TurnHistoryGate.waitForUserTurn({
      logger,
      sessionId,
      userTurnId,
      readHistory: doc.readHistory,
      subscribeHistory: doc.subscribeHistory,
      onBeforeOpen: async (reason) => {
        reasons.push(reason);
      },
    });
    await flushMicrotasks();
    expect(gate.isOpen).toBe(false);

    await vi.advanceTimersByTimeAsync(DEFAULT_TURN_HISTORY_GATE_TIMEOUT_MS);
    await flushMicrotasks();
    expect(gate.isOpen).toBe(true);
    // The assistant entry is still created on timeout so downstream writes
    // have a target — only the ordering guarantee is degraded.
    expect(reasons).toEqual(['timeout']);
    await expect(gate.waitUntilOpen()).resolves.toBeUndefined();
  });

  it('respects a custom timeout', async () => {
    const doc = createFakeDoc([]);
    const gate = TurnHistoryGate.waitForUserTurn({
      logger,
      sessionId,
      userTurnId,
      readHistory: doc.readHistory,
      subscribeHistory: doc.subscribeHistory,
      timeoutMs: 5_000,
    });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(gate.isOpen).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(gate.isOpen).toBe(true);
  });

  it('dispose releases waiters without running onBeforeOpen', async () => {
    const doc = createFakeDoc([]);
    const reasons: TurnHistoryGateOpenReason[] = [];
    const gate = TurnHistoryGate.waitForUserTurn({
      logger,
      sessionId,
      userTurnId,
      readHistory: doc.readHistory,
      subscribeHistory: doc.subscribeHistory,
      onBeforeOpen: async (reason) => {
        reasons.push(reason);
      },
    });
    const waiter = gate.waitUntilOpen();
    gate.dispose();
    await flushMicrotasks();
    await waiter;
    expect(gate.isOpen).toBe(true);
    expect(reasons).toEqual([]);
    expect(doc.subscriberCount).toBe(0);
    // A late sync after dispose must not run the hook either.
    doc.setHistory([userEntry(userTurnId)]);
    await flushMicrotasks();
    expect(reasons).toEqual([]);
  });

  it.each(['dispose', 'deadline'] as const)(
    'releases a stalled pre-open write on %s without affecting another gate',
    async (release) => {
      const doc = createFakeDoc([userEntry(userTurnId)]);
      let enter: () => void = () => {};
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      let complete: () => void = () => {};
      const pending = new Promise<void>((resolve) => {
        complete = resolve;
      });
      const writes: string[] = [];
      const gate = TurnHistoryGate.waitForUserTurn({
        logger,
        sessionId,
        userTurnId,
        readHistory: doc.readHistory,
        subscribeHistory: doc.subscribeHistory,
        onBeforeOpen: async (_reason, signal) => {
          enter();
          await pending;
          if (!signal.aborted) writes.push('old-turn');
        },
      });
      await entered;
      expect(gate.isOpen).toBe(false);
      if (release === 'dispose') gate.dispose();
      else await vi.advanceTimersByTimeAsync(DEFAULT_TURN_HISTORY_GATE_TIMEOUT_MS);
      await gate.waitUntilOpen();
      expect(gate.isOpen).toBe(true);
      expect(doc.subscriberCount).toBe(0);
      // The next gate is independent while the old write is still unresolved.
      const nextDoc = createFakeDoc([]);
      const next = TurnHistoryGate.waitForUserTurn({
        logger,
        sessionId,
        userTurnId: 'next',
        readHistory: nextDoc.readHistory,
        subscribeHistory: nextDoc.subscribeHistory,
      });
      complete();
      await flushMicrotasks();
      expect(writes).toEqual(release === 'dispose' ? [] : ['old-turn']);
      expect(next.isOpen).toBe(false);
      nextDoc.setHistory([userEntry('next')]);
      await next.waitUntilOpen();
      gate.dispose();
    }
  );

  it('the deadline releases even when the timeout callback itself never returns', async () => {
    const doc = createFakeDoc([]);
    let complete: () => void = () => {};
    const pending = new Promise<void>((resolve) => {
      complete = resolve;
    });
    const gate = TurnHistoryGate.waitForUserTurn({
      logger,
      sessionId,
      userTurnId,
      readHistory: doc.readHistory,
      subscribeHistory: doc.subscribeHistory,
      onBeforeOpen: () => pending,
    });
    await vi.advanceTimersByTimeAsync(DEFAULT_TURN_HISTORY_GATE_TIMEOUT_MS);
    await gate.waitUntilOpen();
    expect(gate.isOpen).toBe(true);
    complete();
  });

  it('broken subscription cleanup and diagnostics cannot prevent release', async () => {
    const unavailable = () => {
      throw new Error('closed document or diagnostic sink');
    };
    const gate = TurnHistoryGate.waitForUserTurn({
      logger: { ...logger, debug: unavailable, warn: unavailable, error: unavailable },
      sessionId,
      userTurnId,
      hasUserTurn: async () => false,
      subscribeHistory: () => unavailable,
    });
    gate.dispose();
    await gate.waitUntilOpen();
    expect(gate.isOpen).toBe(true);
  });

  it('still opens when onBeforeOpen throws (fail open)', async () => {
    const doc = createFakeDoc([userEntry(userTurnId)]);
    const gate = TurnHistoryGate.waitForUserTurn({
      logger,
      sessionId,
      userTurnId,
      readHistory: doc.readHistory,
      subscribeHistory: doc.subscribeHistory,
      onBeforeOpen: async () => {
        throw new Error('boom');
      },
    });
    await flushMicrotasks();
    expect(gate.isOpen).toBe(true);
    await expect(gate.waitUntilOpen()).resolves.toBeUndefined();
  });

  it('survives readHistory failures and opens once a later check succeeds', async () => {
    let failNext = true;
    const doc = createFakeDoc([]);
    const gate = TurnHistoryGate.waitForUserTurn({
      logger,
      sessionId,
      userTurnId,
      readHistory: () => {
        if (failNext) {
          failNext = false;
          return Promise.reject(new Error('doc unavailable'));
        }
        return doc.readHistory();
      },
      subscribeHistory: doc.subscribeHistory,
    });
    await flushMicrotasks();
    expect(gate.isOpen).toBe(false);

    doc.setHistory([userEntry(userTurnId)]);
    await flushMicrotasks();
    expect(gate.isOpen).toBe(true);
  });

  it('coalesces overlapping checks and re-reads after a mid-check change', async () => {
    let resolveRead: ((history: SessionHistoryInput[]) => void) | null = null;
    const reads: number[] = [];
    const listeners = new Set<() => void>();
    const gate = TurnHistoryGate.waitForUserTurn({
      logger,
      sessionId,
      userTurnId,
      readHistory: () => {
        reads.push(reads.length);
        return new Promise<SessionHistoryInput[]>((resolve) => {
          resolveRead = resolve;
        });
      },
      subscribeHistory: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });
    await flushMicrotasks();
    expect(reads.length).toBe(1);

    // Notifications while a read is in flight coalesce into one follow-up read.
    for (const listener of [...listeners]) listener();
    for (const listener of [...listeners]) listener();
    await flushMicrotasks();
    expect(reads.length).toBe(1);

    // First read misses; the coalesced re-check runs and finds the entry.
    const firstResolve = resolveRead as unknown as (history: SessionHistoryInput[]) => void;
    firstResolve([]);
    await flushMicrotasks();
    expect(reads.length).toBe(2);
    const secondResolve = resolveRead as unknown as (history: SessionHistoryInput[]) => void;
    secondResolve([userEntry(userTurnId)]);
    await flushMicrotasks();
    expect(gate.isOpen).toBe(true);
  });

  it('relies on the timeout when no doc subscription is available', async () => {
    const gate = TurnHistoryGate.waitForUserTurn({
      logger,
      sessionId,
      userTurnId,
      readHistory: () => Promise.resolve([]),
      subscribeHistory: () => undefined,
      timeoutMs: 1_000,
    });
    await flushMicrotasks();
    expect(gate.isOpen).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    await flushMicrotasks();
    expect(gate.isOpen).toBe(true);
  });

  it('retries triggerCatchUp with bounded exponential backoff until user turn arrives and cancels on open or dispose', async () => {
    const doc = createFakeDoc([]);
    const catchUpTimes: number[] = [];
    let aborted = false;
    const gate = TurnHistoryGate.waitForUserTurn({
      logger,
      sessionId,
      userTurnId,
      readHistory: doc.readHistory,
      subscribeHistory: doc.subscribeHistory,
      catchUpBaseDelayMs: 100,
      catchUpMaxDelayMs: 400,
      random: () => 0.5,
      triggerCatchUp: async (signal) => {
        signal.addEventListener('abort', () => {
          aborted = true;
        });
        catchUpTimes.push(Date.now());
        if (catchUpTimes.length === 3) {
          doc.setHistory([userEntry(userTurnId)]);
        }
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();
    expect(catchUpTimes).toHaveLength(1);
    expect(gate.isOpen).toBe(false);

    await vi.advanceTimersByTimeAsync(100);
    await flushMicrotasks();
    expect(catchUpTimes).toHaveLength(2);
    expect(gate.isOpen).toBe(false);

    await vi.advanceTimersByTimeAsync(200);
    await flushMicrotasks();
    expect(catchUpTimes).toHaveLength(3);
    expect(gate.isOpen).toBe(true);
    expect(aborted).toBe(true);

    await vi.advanceTimersByTimeAsync(10_000);
    await flushMicrotasks();
    expect(catchUpTimes).toHaveLength(3);
  });

  it('starts triggerCatchUp backoff even when the initial hasUserTurn probe throws', async () => {
    const doc = createFakeDoc([]);
    let firstProbe = true;
    let catchUpCalls = 0;
    const gate = TurnHistoryGate.waitForUserTurn({
      logger,
      sessionId,
      userTurnId,
      hasUserTurn: async () => {
        if (firstProbe) {
          firstProbe = false;
          throw new Error('transient read error');
        }
        return (await doc.readHistory()).some((entry) => entry.id === userTurnId);
      },
      subscribeHistory: doc.subscribeHistory,
      catchUpBaseDelayMs: 100,
      catchUpMaxDelayMs: 400,
      random: () => 0.5,
      triggerCatchUp: async () => {
        catchUpCalls += 1;
        if (catchUpCalls === 2) {
          doc.setHistory([userEntry(userTurnId)]);
        }
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();
    expect(catchUpCalls).toBe(1);
    expect(gate.isOpen).toBe(false);

    await vi.advanceTimersByTimeAsync(100);
    await flushMicrotasks();
    expect(catchUpCalls).toBe(2);
    expect(gate.isOpen).toBe(true);
  });
});
