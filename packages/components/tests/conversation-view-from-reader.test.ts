import { createHistoryWriter } from '@lody/shared/history-writer';
import { writeStoredField } from './conversation-view-fixtures';
import { describe, expect, it, vi } from 'vitest';
import { LoroDoc, type LoroMap } from 'loro-crdt';
import type { SessionHistory } from '@lody/shared';
import {
  resolveSessionAcpRuntimeConfig,
  resolveSessionConversationConfig,
  resolveSessionConversationSourceFence,
} from '@lody/shared';
import {
  createLoroSessionData,
  createRoostDirectoryRow,
  setFieldTo,
  type LoroSessionData,
  type SessionDataChangeListener,
  type SessionDirectoryRow,
  type SessionHistoryReader,
  type SessionTurn,
} from '@lody/shared/session-data';
import {
  createConversationViewFromReader,
  collectConversationConfigSources,
  resolveActiveAssistantTurnIdFromIndex,
  type ConversationView,
} from '../src/lib/conversation-view';
import {
  flushReaderChanges,
  buildFixtureHistory,
  buildSessionDoc,
  createManualIdle,
  FIXTURE_SESSION_ID,
  type ManualIdle,
} from './conversation-view-fixtures';

import { resolveUnstartedTrailingDispatchAtMs } from '../src/lib/session-dispatch-state';

/** Exercise the shipped reader against real Loro storage. */

it('keeps the Stop target available before any transcript bodies load', async () => {
  const history = buildFixtureHistory(2);
  const assistant = history[3]!;
  assistant.finished = false;
  delete assistant.endedAt;
  const pending = { ...history[0]!, id: 'next-prompt', status: 'pending' as const };
  const doc = buildSessionDoc([...history, pending]);
  const data = createLoroSessionData({ doc, sessionId: FIXTURE_SESSION_ID });
  const view = createConversationViewFromReader(data.history, {
    sessionId: FIXTURE_SESSION_ID,
    tailKeep: 0,
    scheduleIdle: () => () => {},
  });
  try {
    await flushReaderChanges();
    expect(view.turn(3)).toBeUndefined();
    expect(view.turn(4)).toBeUndefined();
    expect(resolveUnstartedTrailingDispatchAtMs([view.index(4)!])).toBe(
      Date.parse(pending.timestamp)
    );
    expect(resolveActiveAssistantTurnIdFromIndex(view)).toBe('a-1');
  } finally {
    view.dispose();
  }
});

it('yields to input within a large catch-up hydration batch and cancels the unread remainder', async () => {
  const doc = buildSessionDoc(buildFixtureHistory(10));
  const data = createLoroSessionData({ doc, sessionId: FIXTURE_SESSION_ID });
  let clock = 0;
  let reads = 0;
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const view = createConversationViewFromReader(
    {
      ...data.history,
      readTurnForDisplay(id) {
        reads++;
        clock += 3;
        return data.history.readTurnForDisplay(id);
      },
    },
    {
      sessionId: FIXTURE_SESSION_ID,
      tailKeep: 0,
      scheduleIdle: () => () => {},
      workNow: () => clock,
      workBudgetMs: 4,
      yieldToEventLoop: () => gate,
    }
  );
  try {
    await flushReaderChanges();
    const range = view.acquireRange(0, 8);
    expect(reads).toBe(2);
    // The UI can handle this action before the other six bodies are decoded.
    range.release();
    resume();
    await range.ready;
    expect(reads).toBe(2);
    expect(view.turn(7)).toBeUndefined();
    const next = view.acquireRange(6, 8);
    await next.ready;
    expect(view.turn(7)?.id).toBe('a-3');
    next.release();
  } finally {
    resume();
    view.dispose();
    data.dispose();
    doc.free();
  }
});

type Backend = {
  name: string;
  create(history: SessionHistory[]): { data: LoroSessionData; teardown(): void };
};

const backends: Backend[] = [
  {
    name: 'loro',
    create: (history) => {
      const doc = buildSessionDoc(history);
      const data = createLoroSessionData({ sessionId: FIXTURE_SESSION_ID, doc });
      return { data, teardown: () => doc.free() };
    },
  },
];

it.each(['complete', 'prompt-only', 'absent'] as const)(
  'caches body-independent configuration sources with unchanged results: %s',
  async (configKind) => {
    const history = buildFixtureHistory(3);
    if (configKind === 'complete') {
      history[4]!.inputConfig = {
        ...history[4]!.inputConfig,
        agentRoleId: null,
        mcpServerIds: [],
        configOptionValues: { plan_mode: false },
      };
    } else if (configKind === 'prompt-only') {
      history[4]!.inputConfig = { prompt: 'Synthetic legacy input' };
    } else {
      delete history[4]!.inputConfig;
    }
    const doc = buildSessionDoc(history);
    const data = createLoroSessionData({ sessionId: FIXTURE_SESSION_ID, doc });
    const idle = createManualIdle();
    const view = createConversationViewFromReader(data.history, {
      sessionId: FIXTURE_SESSION_ID,
      tailKeep: 2,
      scheduleIdle: idle.scheduleIdle,
    });
    try {
      await flushReaderChanges();
      idle.runAll();
      await view.ready;
      const sources = collectConversationConfigSources(view, 4);
      expect(collectConversationConfigSources(view, 4)).toBe(sources);
      for (const position of [4, 5]) {
        const turn = view.turn(position)!;
        const source = sources.find((entry) => entry.id === turn.id)!;
        expect(source).toStrictEqual({
          id: turn.id,
          role: turn.role,
          inputConfig: turn.inputConfig,
        });
        expect(source).not.toBe(turn);
      }
      const complete = await data.history.readAll();
      expect(resolveSessionConversationConfig(sources)).toEqual(
        resolveSessionConversationConfig(complete)
      );
      expect(resolveSessionConversationSourceFence(sources)).toEqual(
        resolveSessionConversationSourceFence(complete)
      );
      const runtime = {
        acpSessionId: 'synthetic-agent-session',
        basedOnUserTurnId: 'u-2',
        revision: 1,
        configOptionValues: { plan_mode: false },
      };
      expect(resolveSessionAcpRuntimeConfig(sources, [], runtime)).toEqual(
        resolveSessionAcpRuntimeConfig(complete, [], runtime)
      );

      const modelUpdated = new Promise<void>((resolve) => {
        const unsubscribe = view.subscribe(() => {
          const current = collectConversationConfigSources(view, 4);
          if (resolveSessionConversationConfig(current).modelId === 'updated-model') {
            unsubscribe();
            resolve();
          }
        });
      });
      data.writer.updateEntry('u-2', (entry) => ({
        ...entry,
        inputConfig: { ...entry.inputConfig, modelId: 'updated-model', mcpServerIds: [] },
      }));
      await modelUpdated;
      const updated = collectConversationConfigSources(view, 4);
      expect(updated).not.toBe(sources);
      expect(resolveSessionConversationConfig(updated)).toEqual(
        resolveSessionConversationConfig(await data.history.readAll())
      );
      expect(resolveSessionConversationConfig(updated).modelId).toBe('updated-model');
      expect(collectConversationConfigSources(view, 4)).toBe(updated);
    } finally {
      view.dispose();
      data.dispose();
      doc.free();
    }
  }
);

it('keeps older configuration sources lazy while reusing their index rows', async () => {
  const history = buildFixtureHistory(3);
  history[4]!.inputConfig = { ...history[4]!.inputConfig, agentRoleId: null };
  const doc = buildSessionDoc(history);
  const data = createLoroSessionData({ sessionId: FIXTURE_SESSION_ID, doc });
  const idle = createManualIdle();
  const view = createConversationViewFromReader(data.history, {
    sessionId: FIXTURE_SESSION_ID,
    tailKeep: 2,
    scheduleIdle: idle.scheduleIdle,
  });
  try {
    await flushReaderChanges();
    idle.runAll();
    await view.ready;
    const expected = resolveSessionConversationConfig(await data.history.readAll());
    for (const position of [0, 2]) {
      Object.defineProperty(view.index(position)!, 'inputConfig', {
        get() {
          throw new Error('Older configuration must remain unread');
        },
      });
    }
    const sources = collectConversationConfigSources(view, 4);
    expect(sources[0]).toBe(view.index(0));
    expect(sources[1]).toBe(view.index(2));
    expect(resolveSessionConversationConfig(sources)).toEqual(expected);
    expect(collectConversationConfigSources(view, 4)).toBe(sources);
  } finally {
    view.dispose();
    data.dispose();
    doc.free();
  }
});

it('reveals adjacent reverse pages without replacing retained rows or bodies and keeps edits observable', async () => {
  const history = buildFixtureHistory(60);
  const doc = buildSessionDoc(history);
  const data = createLoroSessionData({ sessionId: FIXTURE_SESSION_ID, doc });
  const page = async (end: number, limit: number) => {
    const start = Math.max(0, end - limit);
    return {
      startPosition: start,
      totalCount: history.length,
      rows: await data.history.readDirectory(start, end),
      hasMoreOlder: start > 0,
      cursor: start > 0 ? String(start) : null,
    };
  };
  const reader: SessionHistoryReader = {
    ...data.history,
    readLatestDirectoryPage: (limit) => page(history.length, limit),
    readOlderDirectoryPage: (cursor, limit) => page(Number(cursor), limit),
    observe(listener) {
      const observation = data.history.observe(listener);
      return { ...observation, initialPage: page(history.length, 40) };
    },
  };
  const idle = createManualIdle();
  const view = createConversationViewFromReader(reader, {
    sessionId: FIXTURE_SESSION_ID,
    tailKeep: 2,
    scheduleIdle: idle.scheduleIdle,
    yieldToEventLoop: () => Promise.resolve(),
  });
  try {
    await flushReaderChanges();
    idle.runAll();
    await view.ready;
    const retained = view.acquireRange(118, 120);
    await retained.ready;
    try {
      const row = view.index(119);
      const body = view.turn(119);
      const changes: { from: number; to: number }[] = [];
      const unsubscribe = view.subscribe((change) => {
        if (change.kind === 'structure') changes.push(change);
      });
      expect(await view.loadOlder?.()).toBe(true);
      expect(view.indexOf('u-20')).toBe(40);
      expect(view.index(119)).toBe(row);
      expect(view.turn(119)).toBe(body);
      expect(await view.loadOlder?.()).toBe(true);
      expect(view.hasMoreOlder).toBe(false);
      expect(changes).toEqual([
        { kind: 'structure', from: 40, to: 80 },
        { kind: 'structure', from: 0, to: 40 },
      ]);
      for (let index = 0; index < history.length; index += 1)
        expect(view.indexOf(history[index]!.id)).toBe(index);
      data.writer.updateEntry('a-59', (entry) => {
        entry.items = [{ type: 'text', text: 'still streaming after reverse paging' }];
        return entry;
      });
      doc.commit();
      await flushReaderChanges();
      expect(view.turn(119)?.items).toEqual([
        { type: 'text', text: 'still streaming after reverse paging' },
      ]);
      unsubscribe();
    } finally {
      retained.release();
    }
  } finally {
    view.dispose();
    data.dispose();
    doc.free();
  }
});

const customUserTurn = (): SessionHistory =>
  ({
    id: 'u-empty-mcp',
    role: 'user',
    timestamp: '2026-01-01T00:00:30.000Z',
    status: 'handled',
    read: true,
    userId: 'user-1',
    fileDiff: [],
    items: [{ type: 'text', text: 'empty selection' }],
    inputConfig: {
      prompt: 'empty selection',
      cliType: 'builtin',
      agentType: 'claude',
      inputBlocks: [{ type: 'text', text: 'empty selection' }],
      agentRoleId: 'role-empty',
      agentRoleRevision: 9,
      mcpServerIds: [],
    },
  }) as unknown as SessionHistory;

/** Fixture history with one user turn carrying an explicit empty MCP selection. */
const fixtureHistory = (rounds: number): SessionHistory[] => {
  const history = buildFixtureHistory(rounds);
  history.splice(3, 0, customUserTurn());
  return history;
};

const openView = (
  backend: Backend,
  rounds: number,
  options: {
    tailKeep?: number;
    maxHydrated?: number;
    hydrateChunkSize?: number;
    hydrateItemBudget?: number;
    now?: () => number;
  } = {}
) => {
  const history = fixtureHistory(rounds);
  const { data, teardown } = backend.create(history);
  const idle = createManualIdle();
  const view = createConversationViewFromReader(data.history, {
    sessionId: FIXTURE_SESSION_ID,
    tailKeep: options.tailKeep ?? 4,
    maxHydrated: options.maxHydrated ?? 6,
    scheduleIdle: idle.scheduleIdle,
    yieldToEventLoop: () => Promise.resolve(),
    hydrateChunkSize: options.hydrateChunkSize ?? 2,
    hydrateItemBudget: options.hydrateItemBudget ?? 10_000,
    ...(options.now ? { now: options.now } : {}),
  });
  // Raw membership/order mutation (not expressible as a domain command): the
  // Loro arm goes through the shared writer, the memory arm through the peer
  // mutation hook. Both produce an observer event, not a command receipt.
  const mutateHistory = (update: (turns: SessionTurn[]) => SessionTurn[]): void => {
    const writer = (
      data as { writer?: { update: (updater: (history: unknown[]) => unknown[]) => void } }
    ).writer;
    if (writer) {
      writer.update((current) => update(current as SessionTurn[]) as unknown[]);
      return;
    }
    throw new Error('fixture requires its Loro writer');
  };
  return { expected: history, idle, view, data, teardown, mutateHistory };
};

/** Drain the manual idle pass until the background pass settles. */
const settle = async (idle: ManualIdle, view: ConversationView) => {
  await vi.waitFor(
    async () => {
      idle.runAll();
      const settled = await Promise.race([
        view.ready.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 20)),
      ]);
      if (!settled) throw new Error('background pass not settled yet');
    },
    { interval: 10, timeout: 10_000 }
  );
};

/** Wait until the initial directory has applied (before any idle pass runs). */
const waitTurns = async (view: ConversationView, count: number) => {
  await vi.waitFor(() => {
    expect(view.turnCount).toBe(count);
  });
};

/** Let queued microtask/macrotask change handling finish. */
const flush = async () => {
  for (let round = 0; round < 12; round += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};

class Deferred {
  resolve!: () => void;
  promise = new Promise<void>((resolve) => {
    this.resolve = resolve;
  });
}

/** A reader wrapper that records reads and can gate or fail turn reads. */
const probeReader = (base: SessionHistoryReader) => {
  const directories: Array<[number, number]> = [];
  const turns: string[] = [];
  const gates = new Map<string, Deferred>();
  let fail = false;
  const reader: SessionHistoryReader = {
    count: () => base.count(),
    readAt: (position) => base.readAt(position),
    readTurn: async (id) => {
      turns.push(id);
      if (fail) throw new Error('synthetic hydration failure');
      const gate = gates.get(id);
      if (gate) await gate.promise;
      return base.readTurn(id);
    },
    readRange: (from, to) => base.readRange(from, to),
    readDirectory: (from, to) => {
      directories.push([from, to]);
      return base.readDirectory(from, to);
    },
    observe: (listener) => base.observe(listener),
  };
  return {
    reader,
    directories,
    turns,
    gate: (id: string) => {
      const deferred = new Deferred();
      gates.set(id, deferred);
      return deferred.promise;
    },
    release: (id: string) => {
      gates.get(id)?.resolve();
      gates.delete(id);
    },
    releaseAll: () => {
      for (const gate of gates.values()) gate.resolve();
      gates.clear();
    },
    setFail: (value: boolean) => {
      fail = value;
    },
  };
};

/** A wrapper that forwards observation and can inject a `reset` signal. */
const resetWrapper = (base: SessionHistoryReader) => {
  let listener: SessionDataChangeListener | null = null;
  const observation = base.observe((change) => listener?.(change));
  const reader: SessionHistoryReader = {
    count: () => base.count(),
    readAt: (position) => base.readAt(position),
    readTurn: (id) => base.readTurn(id),
    readRange: (from, to) => base.readRange(from, to),
    readDirectory: (from, to) => base.readDirectory(from, to),
    observe: (next) => {
      listener = next;
      return observation;
    },
  };
  return {
    reader,
    triggerReset: () => listener?.({ kind: 'structure', from: 0, to: Number.MAX_SAFE_INTEGER }),
  };
};

const scalarsOf = (row: Record<string, unknown>) => ({
  id: row.id,
  role: row.role,
  timestamp: row.timestamp,
  status: row.status,
  finished: row.finished,
  endedAt: row.endedAt,
  sendStatus: row.sendStatus,
  userTurnId: row.userTurnId,
  acpTurnId: row.acpTurnId,
});

describe.each(backends)('createConversationViewFromReader over $name', (backend) => {
  it('exposes send-critical Role/MCP config from directory rows before ready and before body hydration', async () => {
    const harness = openView(backend, 6, { tailKeep: 2 });
    const { view, idle, expected } = harness;
    try {
      await waitTurns(view, expected.length);
      const at = view.indexOf('u-empty-mcp');
      expect(at).toBe(3);
      // Not hydrated (outside the tail) and the background pass has not run.
      expect(view.isHydrated(at)).toBe(false);
      let ready = false;
      void view.ready.then(() => {
        ready = true;
      });
      expect(ready).toBe(false);
      const config = view.index(at)?.inputConfig;
      expect(config).toMatchObject({ agentRoleId: 'role-empty', agentRoleRevision: 9 });
      // The explicit empty MCP selection survives the directory projection.
      expect(config?.mcpServerIds).toEqual([]);
      expect(view.index(0)?.inputConfig).toMatchObject({ modelId: 'sonnet' });
      await settle(idle, view);
      expect(ready).toBe(true);
      // Idle work does not read offscreen bodies for outline previews.
      expect(view.index(at)?.summary).toBeUndefined();
      expect(view.isHydrated(at)).toBe(false);
      const preview = view.acquireRange(at, at + 1);
      await preview.ready;
      expect(view.index(at)?.summary?.headText).toContain('empty selection');
      expect(view.index(at)?.itemCount).toBe(1);
      preview.release();
      view.dispose();
    } finally {
      harness.teardown();
    }
  });

  it('pins by turnId: an insert shifts positions but not another lease, and release frees only its own', async () => {
    const harness = openView(backend, 20, { tailKeep: 2, maxHydrated: 6 });
    const { view, idle, mutateHistory } = harness;
    try {
      await settle(idle, view);
      const directory = view.acquireDirectory!();
      await directory.ready;
      const captured = Array.from({ length: 8 }, (_, i) => view.index(i)!.id);
      const range = view.acquireRange(0, 8);
      await range.ready;
      const overlap = view.acquireRange(0, 4);
      await overlap.ready;
      overlap.release();
      for (let i = 0; i < 8; i += 1) expect(view.isHydrated(i)).toBe(true);

      // A structural insert at the head: every captured id stays hydrated at its
      // NEW position, keyed by turnId rather than the old position.
      mutateHistory((turns) => [{ ...turns[0]!, id: 'u-inserted' } as SessionTurn, ...turns]);
      await flush();
      expect(view.indexOf('u-inserted')).toBe(0);
      expect(view.indexOf('u-0')).toBe(1);
      for (const id of captured) {
        const pos = view.indexOf(id);
        expect(pos).toBeGreaterThanOrEqual(1);
        expect(view.isHydrated(pos)).toBe(true);
      }
      range.release();
      let hydrated = 0;
      for (let i = 0; i < view.turnCount; i += 1) if (view.isHydrated(i)) hydrated += 1;
      expect(hydrated).toBeLessThanOrEqual(6);
      expect(view.isHydrated(view.turnCount - 1)).toBe(true);
      directory.release();
      view.dispose();
    } finally {
      harness.teardown();
    }
  });

  it('releases pins and leaves no phantom row when hydration fails', async () => {
    const harness = openView(backend, 12, { tailKeep: 4 });
    const { idle, data, expected } = harness;
    const probe = probeReader(data.history);
    const probeView = createConversationViewFromReader(probe.reader, {
      sessionId: FIXTURE_SESSION_ID,
      tailKeep: 4,
      maxHydrated: 6,
      scheduleIdle: idle.scheduleIdle,
      yieldToEventLoop: () => Promise.resolve(),
      hydrateChunkSize: 2,
      hydrateItemBudget: 10_000,
    });
    try {
      await settle(idle, probeView);
      probe.setFail(true);
      const failing = probeView.acquireRange(0, 2);
      await expect(failing.ready).rejects.toThrow('synthetic hydration failure');
      expect(probeView.turn(0)).toBeUndefined();
      expect(probeView.index(0)?.id).toBe(expected[0]!.id);
      probe.setFail(false);
      const retried = probeView.acquireRange(0, 2);
      await retried.ready;
      expect(probeView.turn(0)).toEqual(expected[0]);
      retried.release();
      probeView.dispose();
    } finally {
      harness.teardown();
    }
  });

  it('discards a lease response that resolves after a newer structural change', async () => {
    const harness = openView(backend, 12, { tailKeep: 4 });
    const { idle, data } = harness;
    const probe = probeReader(data.history);
    const probeView = createConversationViewFromReader(probe.reader, {
      sessionId: FIXTURE_SESSION_ID,
      tailKeep: 4,
      maxHydrated: 6,
      scheduleIdle: idle.scheduleIdle,
      yieldToEventLoop: () => Promise.resolve(),
      hydrateChunkSize: 2,
      hydrateItemBudget: 10_000,
    });
    try {
      await settle(idle, probeView);
      void probe.gate('u-0');
      const range = probeView.acquireRange(0, 2);
      await flush();
      // A structural change lands while the first chunk's reads are gated.
      await data.commands.appendTurn({
        ...customUserTurn(),
        id: 'u-discard',
      } as unknown as SessionTurn);
      await flush();
      probe.release('u-0');
      await flush();
      await range.ready;
      // The stale response was discarded, then the still-active lease re-read
      // and refilled it with the current body (fc rule: dropping an outdated
      // response must not leave an active lease with a hole).
      expect(probeView.isHydrated(0)).toBe(true);
      expect(probeView.turn(0)?.id).toBe('u-0');
      expect(probeView.turnCount).toBe(harness.expected.length + 1);
      probeView.dispose();
    } finally {
      harness.teardown();
    }
  });

  it("refreshes an unhydrated user turn's send configuration when it changes", async () => {
    const harness = openView(backend, 12, { tailKeep: 2, maxHydrated: 4 });
    const { idle, data } = harness;
    try {
      await settle(idle, harness.view);
      const position = harness.view.indexOf('u-1');
      expect(position).toBeGreaterThanOrEqual(0);
      // Outside every window: the index row is all a caller can read, and the
      // sticky send-config resolver reads exactly this.
      expect(harness.view.isHydrated(position)).toBe(false);
      expect(harness.view.index(position)?.inputConfig?.modelId).toBe('sonnet');

      data.writer.updateEntry('u-1', (entry) => ({
        ...entry,
        inputConfig: {
          ...(entry.inputConfig as Record<string, unknown>),
          modelId: 'opus',
          agentRoleId: 'role-reassigned',
          agentRoleRevision: 42,
          mcpServerIds: [],
        },
      }));
      await flush();

      const row = harness.view.index(position);
      expect(row?.inputConfig?.modelId).toBe('opus');
      expect(row?.inputConfig?.agentRoleId).toBe('role-reassigned');
      expect(row?.inputConfig?.agentRoleRevision).toBe(42);
      expect(row?.inputConfig?.mcpServerIds).toEqual([]);
    } finally {
      harness.view.dispose();
      harness.teardown();
    }
  });

  it('stamps lastUpdateAt from backend changes only, never from opening or hydration', async () => {
    let clock = 1_000;
    const harness = openView(backend, 12, { tailKeep: 4, now: () => clock });
    const { view, idle, data } = harness;
    try {
      await settle(idle, view);
      const older = view.acquireRange(0, 5);
      await older.ready;
      older.release();
      // Opening and hydrating read stored history; nothing arrived yet.
      expect(view.lastUpdateAt).toBeNull();

      clock = 5_000;
      const last = view.turn(view.turnCount - 1)!;
      await data.commands.replaceTurn(last.id, {
        ...(last as unknown as SessionTurn),
        items: [...(last.items ?? []), { type: 'text', text: ' streamed' }],
      } as unknown as SessionTurn);
      await flush();
      expect(view.lastUpdateAt).toBe(5_000);

      clock = 9_000;
      const again = view.acquireRange(4, 8);
      await again.ready;
      again.release();
      expect(view.lastUpdateAt).toBe(5_000);
      view.dispose();
    } finally {
      harness.teardown();
    }
  });
});

/**
 * Regressions pinned by the 8c reader audit. The first two also ran against the
 * previous raw `createConversationViewFromDoc` as a same-document control, so
 * the asserted behavior is "the display cache must not be worse than the raw
 * view", not new product behavior.
 */
describe('createConversationViewFromReader over a paged reader', () => {
  /** A paged backend of `total` turns that serves only bounded pages and turns. */
  const pagedReader = (initial: number) => {
    let total = initial;
    let listener: SessionDataChangeListener | undefined;
    const row = (position: number) => ({
      metadataVersion: 1 as const,
      position,
      state: 'ready' as const,
      turnId: `t-${position}`,
      scalars: { id: `t-${position}`, role: position % 2 ? 'assistant' : 'user', timestamp: '' },
    });
    const page = (end: number, limit: number) => {
      const start = Math.max(0, end - limit);
      return {
        startPosition: start,
        totalCount: total,
        rows: Array.from({ length: end - start }, (_, i) => row(start + i)),
        hasMoreOlder: start > 0,
        cursor: start > 0 ? String(start) : null,
      };
    };
    const turn = (id: string) => ({
      state: 'ready' as const,
      turn: { id, role: 'user', timestamp: '', items: [], fileDiff: [] } as unknown as SessionTurn,
    });
    const reader = {
      count: () => total,
      readAt: (position: number) => turn(`t-${position}`),
      readTurn: (id: string) => turn(id),
      readRange: () => [],
      readDirectory: (from: number, to: number) =>
        Array.from({ length: Math.max(0, Math.min(to, total) - from) }, (_, i) => row(from + i)),
      readAll: () => [],
      readTurnOutput: () => [],
      readLatestDirectoryPage: async (limit: number) => page(total, limit),
      readOlderDirectoryPage: async (cursor: string, limit: number) => page(Number(cursor), limit),
      observe: (next: SessionDataChangeListener) => {
        listener = next;
        return { initial: Promise.resolve([]), unsubscribe() {} };
      },
    } as unknown as SessionHistoryReader;
    return {
      reader,
      append() {
        total += 1;
        listener?.({ kind: 'structure', from: total - 1, to: total });
      },
    };
  };

  it('opens and follows a 50-million-turn history by allocating only the loaded window', async () => {
    const backend = pagedReader(50_000_000);
    const idle = createManualIdle();
    const view = createConversationViewFromReader(backend.reader, {
      sessionId: FIXTURE_SESSION_ID,
      tailKeep: 2,
      scheduleIdle: idle.scheduleIdle,
      yieldToEventLoop: () => Promise.resolve(),
    });
    try {
      await settle(idle, view);
      expect(view.turnCount).toBe(50_000_000);
      expect(view.loadedFrom).toBe(50_000_000 - 40);
      expect(view.index(view.turnCount - 1)?.id).toBe('t-49999999');
      expect(view.isHydrated(view.turnCount - 1)).toBe(true);
      const sentinel = view.index(7)!;
      expect(view.index(7)).toBe(sentinel);
      expect(view.indexOf(sentinel.id)).toBe(7);
      expect(view.indexOf('t-7')).toBe(-1);
      const kept = view.index(view.turnCount - 3);

      backend.append();
      await flush();
      idle.runAll();
      await flush();
      expect(view.turnCount).toBe(50_000_001);
      expect(view.index(50_000_000)?.id).toBe('t-50000000');
      expect(view.index(view.turnCount - 4)).toBe(kept);

      const range = view.acquireRange(0, view.turnCount);
      try {
        await range.ready;
        expect(view.isHydrated(view.loadedFrom!)).toBe(true);
        expect(view.isHydrated(7)).toBe(false);
      } finally {
        range.release();
      }
    } finally {
      view.dispose();
    }
  }, 30_000);
});

describe('createConversationViewFromReader audit regressions', () => {
  const checkpoint = () => new Promise<void>((resolve) => setImmediate(resolve));

  it.each(['rename', 'remove'] as const)(
    're-keys a cached turn when a synchronized peer edits its identity: %s',
    async (edit) => {
      const doc = buildSessionDoc(buildFixtureHistory(3));
      const peer = new LoroDoc();
      peer.import(doc.export({ mode: 'snapshot' }));
      const data = createLoroSessionData({ sessionId: FIXTURE_SESSION_ID, doc });
      const view = createConversationViewFromReader(data.history, {
        sessionId: FIXTURE_SESSION_ID,
        tailKeep: 0,
        scheduleIdle: () => () => {},
        yieldToEventLoop: () => Promise.resolve(),
      });
      try {
        await checkpoint();
        const lease = view.acquireRange(0, 6);
        await lease.ready;
        expect(view.turn(1)?.id).toBe('a-0');
        const sibling = view.turn(0);
        const remoteTurn = peer.getList('history').get(1) as LoroMap;
        if (edit === 'rename') remoteTurn.set('id', 'renamed');
        else remoteTurn.delete('id');
        peer.commit();
        doc.import(peer.export({ mode: 'update', from: doc.version() }));
        await flushReaderChanges();
        await checkpoint();

        expect(view.turnCount).toBe(6);
        expect(view.indexOf('a-0')).toBe(-1);
        expect(view.turn(0)).toBe(sibling);
        expect(view.index(2)?.id).toBe('u-1');
        expect(data.history.readTurn('a-0')).toEqual({ state: 'missing' });
        if (edit === 'rename') {
          expect(view.indexOf('renamed')).toBe(1);
          const renamed = view.acquireRange(1, 2);
          await renamed.ready;
          expect(view.turn(1)?.id).toBe('renamed');
          renamed.release();
        } else {
          expect(view.turn(1)).toBeUndefined();
          expect(data.history.readDirectory(1, 2)).toEqual([{ position: 1, state: 'invalid' }]);
        }
        lease.release();
      } finally {
        view.dispose();
        data.dispose();
        peer.free();
        doc.free();
      }
    }
  );

  it('a mixed structural batch refreshes bodies of surviving hydrated turns', async () => {
    const history = buildFixtureHistory(3);
    const doc = buildSessionDoc(history);
    const data = createLoroSessionData({
      sessionId: FIXTURE_SESSION_ID,
      doc,
    });
    const view = createConversationViewFromReader(data.history, {
      sessionId: FIXTURE_SESSION_ID,
      tailKeep: 0,
      scheduleIdle: () => () => {},
    });
    try {
      await checkpoint();
      await view.acquireRange(0, 6).ready;
      // One commit: an early content change plus a tail append.
      const list = doc.getList('history');
      (list.get(1) as LoroMap).set('finished', false);
      list.push({ ...history[0], id: 'new' } as never);
      doc.commit();
      await flushReaderChanges();
      await checkpoint();
      expect(view.turnCount).toBe(7);
      expect(view.turn(1)?.finished).toBe(false);
    } finally {
      view.dispose();
      doc.free();
    }
  });

  it('an on-demand preview read cannot overwrite a row after a head insertion', async () => {
    const history = buildFixtureHistory(3);
    const doc = buildSessionDoc(history);
    const data = createLoroSessionData({
      sessionId: FIXTURE_SESSION_ID,
      doc,
    });
    let release!: () => void;
    let started!: () => void;
    const blocked = new Promise<void>((resolve) => (release = resolve));
    const entered = new Promise<void>((resolve) => (started = resolve));
    const tasks: Array<(deadline: { timeRemaining(): number }) => void> = [];
    let shouldBlock = true;
    const reader: SessionHistoryReader = {
      ...data.history,
      readTurnForDisplay: async (id) => {
        const value = await data.history.readTurnForDisplay(id);
        if (id === 'a-2' && shouldBlock) {
          shouldBlock = false;
          started();
          await blocked;
        }
        return value;
      },
    };
    const view = createConversationViewFromReader(reader, {
      sessionId: FIXTURE_SESSION_ID,
      tailKeep: 0,
      scheduleIdle: (task) => {
        tasks.push(task);
        return () => {};
      },
    });
    try {
      await checkpoint();
      const preview = view.acquireRange(5, 6);
      void preview.ready.catch(() => {});
      await entered;
      doc.getList('history').insert(0, { ...history[0], id: 'new' } as never);
      doc.commit();
      await flushReaderChanges();
      await checkpoint();
      expect(view.index(5)?.id).toBe('u-2');
      release();
      await checkpoint();
      // The delayed summary for a-2 must not be written through position 5,
      // which now belongs to u-2.
      expect(view.index(5)?.id).toBe('u-2');
    } finally {
      release();
      view.dispose();
      doc.free();
    }
  });

  it('refreshes first, middle, and tail content updates without truncating, and shrinks on tail deletion', async () => {
    const history = buildFixtureHistory(3);
    const doc = buildSessionDoc(history);
    const data = createLoroSessionData({
      sessionId: FIXTURE_SESSION_ID,
      doc,
    });
    const view = createConversationViewFromReader(data.history, {
      sessionId: FIXTURE_SESSION_ID,
      tailKeep: 0,
      scheduleIdle: () => () => {},
    });
    try {
      await checkpoint();
      const allIds = history.map((turn) => turn.id);
      for (const id of ['a-0', 'a-1', 'a-2']) {
        // `turn(a-0)`'s fixture value differs per turn; setting a new value must
        // update only its row and leave the six-row directory intact.
        const result = await writeStoredField(data, id, 'finished', setFieldTo(false));
        expect(result.status).toBe('accepted');
        await checkpoint();
        expect(view.turnCount).toBe(6);
        expect(Array.from({ length: view.turnCount }, (_, i) => view.index(i)?.id)).toEqual(allIds);
      }
      // A real structural shrink: deleting the tail row must reduce the count.
      doc.getList('history').delete(5, 1);
      doc.commit();
      await flushReaderChanges();
      await checkpoint();
      expect(view.turnCount).toBe(5);
      expect(Array.from({ length: view.turnCount }, (_, i) => view.index(i)?.id)).toEqual(
        allIds.slice(0, 5)
      );
    } finally {
      view.dispose();
      doc.free();
    }
  });

  it('a count from a later revision must not truncate rows read before an append', async () => {
    // fc neighbor: the directory and count are one observation, so a structural
    // change between them re-reads instead of pairing old rows with a new length.
    const original = buildFixtureHistory(3);
    const doc = buildSessionDoc(original);
    const data = createLoroSessionData({
      sessionId: FIXTURE_SESSION_ID,
      doc,
    });
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const started = new Promise<void>((resolve) => (entered = resolve));
    let block = true;
    const reader: SessionHistoryReader = {
      ...data.history,
      count: async () => {
        if (block) {
          block = false;
          entered();
          await gate;
        }
        return data.history.count();
      },
    };
    const view = createConversationViewFromReader(reader, {
      sessionId: FIXTURE_SESSION_ID,
      tailKeep: 0,
      scheduleIdle: () => () => {},
    });
    try {
      await checkpoint();
      await writeStoredField(data, 'a-0', 'finished', setFieldTo(false));
      await started;
      doc.getList('history').push({ ...original[0], id: 'new' } as never);
      doc.commit();
      await flushReaderChanges();
      release();
      await checkpoint();
      expect(view.turnCount).toBe(7);
      expect(Array.from({ length: 7 }, (_, i) => view.index(i)?.id)).toEqual([
        ...original.map((turn) => turn.id),
        'new',
      ]);
    } finally {
      release();
      view.dispose();
      doc.free();
    }
  });

  it('an append racing a tail edit re-keys from the edit, keeping the earlier paged rows', async () => {
    const original = buildFixtureHistory(150);
    const doc = buildSessionDoc(original);
    const data = createLoroSessionData({ sessionId: FIXTURE_SESSION_ID, doc });
    let block = false;
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const started = new Promise<void>((resolve) => (entered = resolve));
    const reader: SessionHistoryReader = {
      ...data.history,
      count: async () => {
        if (block) {
          block = false;
          entered();
          await gate;
        }
        return data.history.count();
      },
    };
    const idle = createManualIdle();
    const view = createConversationViewFromReader(reader, {
      sessionId: FIXTURE_SESSION_ID,
      tailKeep: 0,
      scheduleIdle: idle.scheduleIdle,
      yieldToEventLoop: () => Promise.resolve(),
    });
    try {
      await settle(idle, view);
      const directory = view.acquireDirectory!();
      await directory.ready;
      expect(view.loadedFrom).toBe(0);
      const early = Array.from({ length: 200 }, (_, i) => view.index(i));
      const tailId = original[original.length - 1]!.id;
      block = true;
      await writeStoredField(data, tailId, 'finished', setFieldTo(false));
      await started;
      doc.getList('history').push({ ...original[0], id: 'appended' } as never);
      doc.commit();
      await flushReaderChanges();
      release();
      await checkpoint();
      await checkpoint();
      expect(view.turnCount).toBe(original.length + 1);
      expect(view.index(original.length)?.id).toBe('appended');
      expect(Array.from({ length: 200 }, (_, i) => view.index(i))).toEqual(early);
      expect(Array.from({ length: 200 }, (_, i) => view.index(i) === early[i])).not.toContain(
        false
      );
      directory.release();
    } finally {
      release();
      view.dispose();
      doc.free();
    }
  });

  it('announces an append on a loaded paged history from the append, not from the start', async () => {
    const original = buildFixtureHistory(150);
    const doc = buildSessionDoc(original);
    const data = createLoroSessionData({ sessionId: FIXTURE_SESSION_ID, doc });
    const idle = createManualIdle();
    const view = createConversationViewFromReader(data.history, {
      sessionId: FIXTURE_SESSION_ID,
      tailKeep: 0,
      scheduleIdle: idle.scheduleIdle,
      yieldToEventLoop: () => Promise.resolve(),
    });
    try {
      await settle(idle, view);
      const directory = view.acquireDirectory!();
      await directory.ready;
      expect(view.loadedFrom).toBe(0);
      const structures: { from?: number; to?: number }[] = [];
      view.subscribe((change) => {
        if (change.kind === 'structure') structures.push({ from: change.from, to: change.to });
      });
      doc.getList('history').push({ ...original[0], id: 'appended' } as never);
      doc.commit();
      await flushReaderChanges();
      await vi.waitFor(() => expect(view.turnCount).toBe(original.length + 1));
      expect(structures.length).toBeGreaterThan(0);
      for (const change of structures) expect(change.from).toBe(original.length);
      directory.release();
    } finally {
      view.dispose();
      doc.free();
    }
  });

  it('a leased body read is invalidated by a streaming text update with unchanged index scalars', async () => {
    // 71 neighbor: a body-only edit (same item count, same scalars) must
    // invalidate the pending read by the event's identity, not by comparing the
    // shallow directory row.
    const doc = buildSessionDoc(buildFixtureHistory(3));
    const data = createLoroSessionData({
      sessionId: FIXTURE_SESSION_ID,
      doc,
    });
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const started = new Promise<void>((resolve) => (entered = resolve));
    let block = true;
    const reader: SessionHistoryReader = {
      ...data.history,
      readTurnForDisplay: async (id) => {
        const result = await data.history.readTurnForDisplay(id);
        if (id === 'a-2' && block) {
          block = false;
          entered();
          await gate;
        }
        return result;
      },
    };
    const view = createConversationViewFromReader(reader, {
      sessionId: FIXTURE_SESSION_ID,
      tailKeep: 0,
      scheduleIdle: () => () => {},
    });
    try {
      await checkpoint();
      const lease = view.acquireRange(5, 6);
      await started;
      data.writer.updateEntry('a-2', (turn) => {
        turn.items![2] = { type: 'text', text: 'NEW CONTENT' } as never;
        return turn;
      });
      await checkpoint();
      expect(view.index(5)?.finished).toBe(true);
      release();
      await lease.ready;
      await checkpoint();
      expect((view.turn(5)?.items?.[2] as { text?: string } | undefined)?.text).toBe('NEW CONTENT');
      lease.release();
    } finally {
      release();
      view.dispose();
      doc.free();
    }
  });

  it('an active lease still fills after three successive invalidations and then quiescence', async () => {
    // 71 neighbor: no fixed retry cap may silently resolve an unfilled lease.
    const doc = buildSessionDoc(buildFixtureHistory(3));
    const data = createLoroSessionData({
      sessionId: FIXTURE_SESSION_ID,
      doc,
    });
    let writes = 0;
    const reader: SessionHistoryReader = {
      ...data.history,
      readTurnForDisplay: async (id) => {
        const result = await data.history.readTurnForDisplay(id);
        if (id === 'a-2' && writes < 3) {
          writes += 1;
          await writeStoredField(data, 'a-2', 'finished', setFieldTo(writes % 2 === 0));
          await checkpoint();
        }
        return result;
      },
    };
    const view = createConversationViewFromReader(reader, {
      sessionId: FIXTURE_SESSION_ID,
      tailKeep: 0,
      scheduleIdle: () => () => {},
    });
    try {
      await checkpoint();
      const lease = view.acquireRange(5, 6);
      await lease.ready;
      expect(view.turn(5)?.finished).toBe(false);
      lease.release();
    } finally {
      view.dispose();
      doc.free();
    }
  });
});

it('keeps child bodies out of display hydration while full reads and opened run reads remain complete', async () => {
  const doc = new LoroDoc();
  const writer = createHistoryWriter(doc);
  const body = 'CHILD_TRANSCRIPT_BODY '.repeat(1000);
  writer.append({
    id: 'owner',
    role: 'assistant',
    timestamp: 'synthetic',
    items: ['a', 'b'].map((taskId) => ({
      type: 'subagent_task',
      taskId,
      status: 'in_progress',
      run: {
        sessionId: 'root',
        snapshot: {
          state: 'running',
          support: {
            stream: ['text'],
            progress: false,
            cancel: false,
            outputRead: 'none',
          },
        },
        items: [
          { type: 'text', text: body },
          { type: 'text', text: 'Latest ' + taskId },
        ],
      },
    })),
  });
  doc.commit();
  const data = createLoroSessionData({ doc, sessionId: FIXTURE_SESSION_ID, writer });
  const idle = createManualIdle();
  const view = createConversationViewFromReader(data.history, {
    sessionId: FIXTURE_SESSION_ID,
    scheduleIdle: idle.scheduleIdle,
  });
  try {
    await new Promise<void>((resolve) => {
      const unsubscribe = view.subscribe((event) => {
        if (event.kind === 'structure') {
          unsubscribe();
          resolve();
        }
      });
    });
    idle.runAll();
    await view.ready;
    const task = view.turn(0)
      ?.items[0] as import('../src/components/ai-gui/subagent-task-state').SubagentTask;
    expect(task.run?.items).toEqual([{ type: 'text', text: 'Latest a' }]);
    expect(JSON.stringify(view.turn(0))).not.toContain(body);
    const opened = await task.history?.read();
    expect(opened?.items[0]).toEqual({ type: 'text', text: body });
    expect(JSON.stringify(await view.readAll())).toContain(body);
    const changed = new Promise<void>((resolve) => {
      const unsubscribe = view.subscribe(() => {
        const latest = (view.turn(0)?.items[0] as typeof task)?.run?.items[0];
        if (latest?.type === 'text' && latest.text === 'Live next step') {
          unsubscribe();
          resolve();
        }
      });
    });
    writer.updateEntry('owner', (turn) => {
      const first = turn.items?.[0] as typeof task;
      first.run!.items.push({ type: 'text', text: 'Live next step' });
      return turn;
    });
    doc.commit();
    await changed;
    const updated = view.turn(0)?.items[0] as typeof task;
    expect(updated.run?.items).toEqual([{ type: 'text', text: 'Live next step' }]);
    expect((await updated.history?.read())?.items.at(-1)).toEqual({
      type: 'text',
      text: 'Live next step',
    });
    view.dispose();
    expect(await updated.history?.read()).toBeUndefined();
  } finally {
    view.dispose();
    data.dispose();
  }
});

it('commits tail hydration, version bump, and structure events when loadOlder races a structural flush', async () => {
  const doc = buildSessionDoc(buildFixtureHistory(30));
  const data = createLoroSessionData({ doc, sessionId: FIXTURE_SESSION_ID });
  const writer = createHistoryWriter(doc);
  const appendedId = 'race-appended';
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const readForDisplay = data.history.readTurnForDisplay!.bind(data.history);
  let gated = true;
  data.history.readTurnForDisplay = async (turnId) => {
    const result = await readForDisplay(turnId);
    if (turnId === appendedId && gated) {
      gated = false;
      entered.resolve();
      await release.promise;
    }
    return result;
  };
  const idle = createManualIdle();
  const view = createConversationViewFromReader(data.history, {
    sessionId: FIXTURE_SESSION_ID,
    tailKeep: 2,
    maxHydrated: 8,
    scheduleIdle: idle.scheduleIdle,
    yieldToEventLoop: () => Promise.resolve(),
  });
  try {
    await settle(idle, view);
    expect(view.turnCount).toBe(60);
    expect(view.loadedFrom).toBe(20);

    writer.append({
      id: appendedId,
      role: 'assistant',
      timestamp: '2026-01-01T00:00:00Z',
      items: [{ type: 'text', text: 'appended during loadOlder race' }],
      fileDiff: [],
    });
    doc.commit();
    await entered.promise;

    expect(await view.loadOlder!()).toBe(true);
    expect(view.loadedFrom).toBe(0);
    const versionAfterLoadOlder = view.version;
    const structureEvents: Array<{ from: number; to: number }> = [];
    const unsubscribe = view.subscribe((change) => {
      if (change.kind === 'structure') structureEvents.push({ from: change.from, to: change.to });
    });

    release.resolve();
    for (let i = 0; i < 200 && !view.isHydrated(60); i += 1) await Promise.resolve();
    await flush();
    unsubscribe();

    expect(view.isHydrated(60)).toBe(true);
    expect(view.turn(60)?.id).toBe(appendedId);
    expect(view.version).toBeGreaterThan(versionAfterLoadOlder);
    expect(structureEvents.some((event) => event.from <= 60 && event.to >= 61)).toBe(true);
  } finally {
    release.resolve();
    view.dispose();
    data.dispose();
  }
});

it('preserves hydrated survivor replacement and structure events across back-to-back paged flushes', async () => {
  const doc = buildSessionDoc(buildFixtureHistory(25));
  const data = createLoroSessionData({ doc, sessionId: FIXTURE_SESSION_ID });
  const writer = createHistoryWriter(doc);
  const survivorPos = 20;
  const survivorId = (await data.history.readAt(survivorPos)).state === 'ready' ? 'u-10' : '';
  const flush1Tail = 'flush-1-tail';
  const flush2Tail = 'flush-2-tail';
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const readForDisplay = data.history.readTurnForDisplay!.bind(data.history);
  let gated = true;
  data.history.readTurnForDisplay = async (turnId) => {
    const result = await readForDisplay(turnId);
    if (turnId === flush1Tail && gated) {
      gated = false;
      entered.resolve();
      await release.promise;
    }
    return result;
  };
  const idle = createManualIdle();
  const view = createConversationViewFromReader(data.history, {
    sessionId: FIXTURE_SESSION_ID,
    tailKeep: 2,
    maxHydrated: 8,
    scheduleIdle: idle.scheduleIdle,
    yieldToEventLoop: () => Promise.resolve(),
  });
  let pin: ReturnType<ConversationView['acquireRange']> | undefined;
  try {
    await settle(idle, view);
    expect(view.index(survivorPos)?.id).toBe(survivorId);
    pin = view.acquireRange(survivorPos, survivorPos + 1);
    await pin.ready;
    expect(view.isHydrated(survivorPos)).toBe(true);

    const structureEvents: Array<{ from: number; to: number }> = [];
    const unsubscribe = view.subscribe((change) => {
      if (change.kind === 'structure') structureEvents.push({ from: change.from, to: change.to });
    });

    writer.updateEntry(survivorId, (entry) => ({
      ...entry,
      items: [{ type: 'text', text: 'updated-in-flush-1' }],
    }));
    writer.append({
      id: flush1Tail,
      role: 'assistant',
      timestamp: '2026-01-01T00:00:00Z',
      items: [{ type: 'text', text: 'flush 1 tail' }],
      fileDiff: [],
    });
    doc.commit();
    await entered.promise;

    writer.append({
      id: flush2Tail,
      role: 'assistant',
      timestamp: '2026-01-01T00:00:00Z',
      items: [{ type: 'text', text: 'flush 2 tail' }],
      fileDiff: [],
    });
    doc.commit();

    release.resolve();
    for (let i = 0; i < 400 && view.turnCount < 52; i += 1) await Promise.resolve();
    await flush();
    for (
      let i = 0;
      i < 400 &&
      (view.turn(survivorPos)?.items[0] as { text?: string } | undefined)?.text !==
        'updated-in-flush-1';
      i += 1
    ) {
      await Promise.resolve();
    }
    unsubscribe();

    expect(view.turnCount).toBe(52);
    expect(view.turn(survivorPos)?.items[0]).toEqual({
      type: 'text',
      text: 'updated-in-flush-1',
    });
    expect(structureEvents.some((event) => event.from <= survivorPos)).toBe(true);
  } finally {
    release.resolve();
    pin?.release();
    view.dispose();
    data.dispose();
  }
});

it('bumps version and emits changed when initial eager tail hydration finishes after buildInitial', async () => {
  const doc = buildSessionDoc(buildFixtureHistory(3));
  const data = createLoroSessionData({ doc, sessionId: FIXTURE_SESSION_ID });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const readForDisplay = data.history.readTurnForDisplay!.bind(data.history);
  let gated = true;
  data.history.readTurnForDisplay = async (turnId) => {
    if (turnId === 'a-2' && gated) {
      gated = false;
      entered.resolve();
      await release.promise;
    }
    return readForDisplay(turnId);
  };
  const idle = createManualIdle();
  const view = createConversationViewFromReader(data.history, {
    sessionId: FIXTURE_SESSION_ID,
    tailKeep: 2,
    scheduleIdle: idle.scheduleIdle,
    yieldToEventLoop: () => Promise.resolve(),
  });
  try {
    await entered.promise;
    expect(view.directoryReady).toBe(true);
    expect(view.turnCount).toBe(6);
    expect(view.isHydrated(5)).toBe(false);
    const versionBeforeHydration = view.version;
    const changedIds: string[] = [];
    const unsubscribe = view.subscribe((change) => {
      if (change.kind === 'changed') changedIds.push(...change.ids);
    });
    release.resolve();
    for (let i = 0; i < 200 && !view.isHydrated(5); i += 1) await Promise.resolve();
    await flush();
    unsubscribe();
    expect(view.isHydrated(5)).toBe(true);
    expect(view.version).toBeGreaterThan(versionBeforeHydration);
    expect(changedIds).toContain('a-2');
    expect(view.index(5)?.itemCount).toBeGreaterThan(0);
  } finally {
    release.resolve();
    view.dispose();
    data.dispose();
  }
});

it.each(['paged', 'non-paged'] as const)(
  'commits directory updates and retries tail hydration without unhandled rejection on tail read failure (%s)',
  async (mode) => {
    vi.useFakeTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    const doc = buildSessionDoc(buildFixtureHistory(5));
    const data = createLoroSessionData({ doc, sessionId: FIXTURE_SESSION_ID });
    const writer = createHistoryWriter(doc);
    const base = data.history;
    let failTail = false;
    const failingId = 'failing-tail';
    const reader: SessionHistoryReader = {
      count: () => base.count(),
      readAt: (position) => base.readAt(position),
      readTurn: async (turnId) => {
        if (turnId === failingId && failTail) throw new Error('transient tail body error');
        return base.readTurn(turnId);
      },
      readRange: (from, to) => base.readRange(from, to),
      readDirectory: (from, to) => base.readDirectory(from, to),
      ...(mode === 'paged'
        ? {
            readLatestDirectoryPage: (limit: number) => base.readLatestDirectoryPage!(limit),
            readOlderDirectoryPage: (cursor: string, limit: number) =>
              base.readOlderDirectoryPage!(cursor, limit),
          }
        : {}),
      readAll: () => base.readAll(),
      readTurnOutput: (userTurnId) => base.readTurnOutput(userTurnId),
      observe: (listener) => base.observe(listener),
    };
    const idle = createManualIdle();
    const view = createConversationViewFromReader(reader, {
      sessionId: FIXTURE_SESSION_ID,
      tailKeep: 2,
      maxHydrated: 8,
      scheduleIdle: idle.scheduleIdle,
      yieldToEventLoop: () => Promise.resolve(),
    });
    let pin: ReturnType<ConversationView['acquireRange']> | undefined;
    try {
      for (let i = 0; i < 200 && !view.directoryReady; i += 1) await Promise.resolve();
      idle.runAll();
      await view.ready;
      pin = view.acquireRange(2, 3);
      await pin.ready;
      expect(view.isHydrated(2)).toBe(true);

      const versionBefore = view.version;
      const structureEvents: Array<{ from: number; to: number }> = [];
      const unsubscribe = view.subscribe((change) => {
        if (change.kind === 'structure') structureEvents.push({ from: change.from, to: change.to });
      });

      failTail = true;
      writer.updateEntry('u-1', (entry) => ({
        ...entry,
        items: [{ type: 'text', text: 'survivor-refreshed-despite-tail-error' }],
      }));
      writer.append({
        id: failingId,
        role: 'assistant',
        timestamp: '2026-01-01T00:00:00Z',
        items: [{ type: 'text', text: 'recovered tail' }],
        fileDiff: [],
      });
      doc.commit();

      for (let i = 0; i < 200 && structureEvents.length === 0; i += 1) await Promise.resolve();
      unsubscribe();
      expect(unhandled).toEqual([]);
      expect(view.turnCount).toBe(11);
      expect(view.version).toBeGreaterThan(versionBefore);
      expect(structureEvents.length).toBeGreaterThan(0);
      expect(view.turn(2)?.items[0]).toEqual({
        type: 'text',
        text: 'survivor-refreshed-despite-tail-error',
      });
      expect(view.isHydrated(10)).toBe(false);

      failTail = false;
      await vi.advanceTimersByTimeAsync(50);
      idle.runAll();
      for (let i = 0; i < 200 && !view.isHydrated(10); i += 1) await Promise.resolve();
      expect(view.isHydrated(10)).toBe(true);
      expect(view.turn(10)?.id).toBe(failingId);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      pin?.release();
      view.dispose();
      data.dispose();
      vi.useRealTimers();
    }
  }
);

it('recovers full >40-turn history on a non-paged reader after an initial open failure', async () => {
  vi.useFakeTimers();
  const doc = buildSessionDoc(buildFixtureHistory(30));
  const data = createLoroSessionData({ doc, sessionId: FIXTURE_SESSION_ID });
  const base = data.history;
  let failInitial = true;
  const reader: SessionHistoryReader = {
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
          ? ((failInitial = false), Promise.reject(new Error('transient non-paged open failure')))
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
    yieldToEventLoop: () => Promise.resolve(),
  });
  try {
    await view.ready;
    expect(view.directoryReady).toBe(false);
    expect(view.turnCount).toBe(0);

    await vi.advanceTimersByTimeAsync(50);
    for (let i = 0; i < 200 && view.turnCount < 60; i += 1) await Promise.resolve();
    idle.runAll();
    expect(view.directoryReady).toBe(true);
    expect(view.turnCount).toBe(60);
    expect(view.index(59)?.id).toBe('a-29');
  } finally {
    view.dispose();
    data.dispose();
    vi.useRealTimers();
  }
});

it('replays changes queued across observation.initial and eager hydration in FIFO order on a non-paged reader', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  const doc = buildSessionDoc(buildFixtureHistory(2));
  const data = createLoroSessionData({ doc, sessionId: FIXTURE_SESSION_ID });
  const writer = createHistoryWriter(doc);
  const base = data.history;
  const initialGate = Promise.withResolvers<void>();
  const hydrateEntered = Promise.withResolvers<void>();
  const hydrateRelease = Promise.withResolvers<void>();
  let gateHydrate = true;
  const reader: SessionHistoryReader = {
    count: () => base.count(),
    readAt: (position) => base.readAt(position),
    readTurn: async (turnId) => {
      if (turnId === 'a-1' && gateHydrate) {
        gateHydrate = false;
        hydrateEntered.resolve();
        await hydrateRelease.promise;
      }
      return base.readTurn(turnId);
    },
    readRange: (from, to) => base.readRange(from, to),
    readDirectory: (from, to) => base.readDirectory(from, to),
    readAll: () => base.readAll(),
    readTurnOutput: (userTurnId) => base.readTurnOutput(userTurnId),
    observe: (listener) => {
      const obs = base.observe(listener);
      const snapshot = obs.initial;
      return {
        initial: initialGate.promise.then(() => snapshot),
        unsubscribe: obs.unsubscribe,
      };
    },
  };
  const idle = createManualIdle();
  const view = createConversationViewFromReader(reader, {
    sessionId: FIXTURE_SESSION_ID,
    tailKeep: 1,
    scheduleIdle: idle.scheduleIdle,
    yieldToEventLoop: () => Promise.resolve(),
  });
  try {
    doc.getList('history').insert(0, {
      id: 'head-insert',
      role: 'user',
      timestamp: '2026-01-01T00:00:00Z',
      items: [{ type: 'text', text: 'head' }],
      fileDiff: [],
    } as never);
    doc.commit();
    initialGate.resolve();
    await hydrateEntered.promise;

    writer.append({
      id: 'tail-append',
      role: 'assistant',
      timestamp: '2026-01-01T00:00:00Z',
      items: [{ type: 'text', text: 'tail' }],
      fileDiff: [],
    });
    doc.commit();

    hydrateRelease.resolve();
    for (let i = 0; i < 400 && view.turnCount < 6; i += 1) await Promise.resolve();
    await flush();
    expect(unhandled).toEqual([]);
    expect(view.turnCount).toBe(6);
    expect(Array.from({ length: 6 }, (_, i) => view.index(i)?.id)).toEqual([
      'head-insert',
      'u-0',
      'a-0',
      'u-1',
      'a-1',
      'tail-append',
    ]);
  } finally {
    initialGate.resolve();
    hydrateRelease.resolve();
    process.off('unhandledRejection', onUnhandled);
    view.dispose();
    data.dispose();
  }
});

it('truncates ghost turns when a non-paged reader shrinks below a content notification position', async () => {
  const turns = buildFixtureHistory(3).slice(0, 5);
  let live = [...turns];
  let notify: SessionDataChangeListener | undefined;
  const reader: SessionHistoryReader = {
    count: () => live.length,
    readAt: (position) =>
      live[position] ? { state: 'ready', turn: live[position] as never } : { state: 'missing' },
    readTurn: (turnId) => {
      const turn = live.find((entry) => entry.id === turnId);
      return turn ? { state: 'ready', turn: turn as never } : { state: 'missing' };
    },
    readRange: (from, to) =>
      live.slice(from, to).map((turn) => ({ state: 'ready' as const, turn: turn as never })),
    readDirectory: (from, to) =>
      live
        .slice(from, to)
        .map((turn, offset) => createRoostDirectoryRow(from + offset, turn as never)),
    readAll: () => live as never,
    readTurnOutput: () => [],
    observe: (listener) => {
      notify = listener;
      return {
        initial: Promise.resolve(
          live.map((turn, position) => createRoostDirectoryRow(position, turn as never))
        ),
        unsubscribe: () => {
          notify = undefined;
        },
      };
    },
  };
  const idle = createManualIdle();
  const view = createConversationViewFromReader(reader, {
    sessionId: FIXTURE_SESSION_ID,
    tailKeep: 2,
    scheduleIdle: idle.scheduleIdle,
    yieldToEventLoop: () => Promise.resolve(),
  });
  try {
    await settle(idle, view);
    expect(view.turnCount).toBe(5);
    live = live.slice(0, 2);
    notify?.({ kind: 'changed', ids: [turns[4]!.id] });
    for (let i = 0; i < 200 && view.turnCount > 2; i += 1) await Promise.resolve();
    await flush();
    expect(view.turnCount).toBe(2);
    expect(Array.from({ length: view.turnCount }, (_, i) => view.index(i)?.id)).toEqual([
      turns[0]!.id,
      turns[1]!.id,
    ]);
    expect(view.indexOf(turns[3]!.id)).toBe(-1);
  } finally {
    view.dispose();
  }
});

it('holds acquireDirectory behind recovery tail hydration so loadOlder and lease.ready wait for directoryReady', async () => {
  vi.useFakeTimers();
  const doc = buildSessionDoc(buildFixtureHistory(30));
  const data = createLoroSessionData({ doc, sessionId: FIXTURE_SESSION_ID });
  const readLatest = data.history.readLatestDirectoryPage!.bind(data.history);
  const readOlder = data.history.readOlderDirectoryPage!.bind(data.history);
  const readForDisplay = data.history.readTurnForDisplay!.bind(data.history);
  let failInitial = true;
  let olderReads = 0;
  const tailEntered = Promise.withResolvers<void>();
  const tailRelease = Promise.withResolvers<void>();
  let gateTail = true;
  data.history.readLatestDirectoryPage = async (limit) => {
    if (failInitial) {
      failInitial = false;
      throw new Error('initial page failed');
    }
    return readLatest(limit);
  };
  data.history.readOlderDirectoryPage = async (cursor, limit) => {
    olderReads += 1;
    return readOlder(cursor, limit);
  };
  data.history.readTurnForDisplay = async (turnId) => {
    const result = await readForDisplay(turnId);
    if (turnId === 'a-29' && gateTail) {
      gateTail = false;
      tailEntered.resolve();
      await tailRelease.promise;
    }
    return result;
  };
  const idle = createManualIdle();
  const view = createConversationViewFromReader(data.history, {
    sessionId: FIXTURE_SESSION_ID,
    tailKeep: 2,
    maxHydrated: 8,
    scheduleIdle: idle.scheduleIdle,
    yieldToEventLoop: () => Promise.resolve(),
  });
  const lease = view.acquireDirectory!();
  let leaseSettled = false;
  void lease.ready.then(() => {
    leaseSettled = true;
  });
  try {
    await view.ready;
    expect(view.directoryReady).toBe(false);

    await vi.advanceTimersByTimeAsync(50);
    await tailEntered.promise;
    for (let i = 0; i < 30; i += 1) await Promise.resolve();
    expect(view.directoryReady).toBe(false);
    expect(olderReads).toBe(0);
    expect(leaseSettled).toBe(false);

    tailRelease.resolve();
    await lease.ready;
    expect(view.directoryReady).toBe(true);
    expect(view.loadedFrom).toBe(0);
    expect(view.hasMoreOlder).toBe(false);
    expect(olderReads).toBeGreaterThan(0);
    expect(leaseSettled).toBe(true);
  } finally {
    tailRelease.resolve();
    lease.release();
    view.dispose();
    data.dispose();
    vi.useRealTimers();
  }
});

const hexCursor = (n: number) => n.toString(16).padStart(32, '0');

const toCursorRow = (turn: SessionHistory, cursor: string): SessionDirectoryRow =>
  createRoostDirectoryRow(undefined, turn as never, cursor);

function createCursorTestReader(config: {
  getAllTurns: () => readonly SessionHistory[];
  readLatestDirectoryPage: NonNullable<SessionHistoryReader['readLatestDirectoryPage']>;
  readOlderDirectoryPage: NonNullable<SessionHistoryReader['readOlderDirectoryPage']>;
  initialPage: () => ReturnType<NonNullable<SessionHistoryReader['readLatestDirectoryPage']>>;
  forbidDenseReads?: boolean;
  onReadTurns?: (ids: readonly string[]) => void;
}) {
  let notify: SessionDataChangeListener | undefined;
  let countCalls = 0;
  let readDirectoryCalls = 0;
  const findTurn = (id: string) => config.getAllTurns().find((t) => t.id === id);

  const reader: SessionHistoryReader = {
    count: async () => {
      countCalls += 1;
      if (config.forbidDenseReads) throw new Error('ID-addressed Roost view must not call count()');
      return config.getAllTurns().length;
    },
    readAt: async (pos) => {
      if (config.forbidDenseReads)
        throw new Error('ID-addressed Roost view must not call readAt()');
      const found = config.getAllTurns()[pos];
      return found ? { state: 'ready', turn: found as SessionTurn } : { state: 'missing' };
    },
    readDirectory: async (from, to) => {
      readDirectoryCalls += 1;
      if (config.forbidDenseReads) {
        throw new Error('ID-addressed Roost view must not call readDirectory()');
      }
      return config
        .getAllTurns()
        .slice(from, to)
        .map((t, idx) => toCursorRow(t, hexCursor(100 + from + idx)));
    },
    readRange: async (from, to) => {
      if (config.forbidDenseReads) {
        throw new Error('ID-addressed Roost view must not call readRange()');
      }
      return config.getAllTurns().slice(from, to) as SessionTurn[];
    },
    readTurn: async (turnId) => {
      const found = findTurn(turnId);
      return found ? { state: 'ready', turn: found as SessionTurn } : { state: 'missing' };
    },
    readTurns: async (turnIds) => {
      config.onReadTurns?.(turnIds);
      return turnIds.map((id) => {
        const found = findTurn(id);
        return found ? { state: 'ready', turn: found as SessionTurn } : { state: 'missing' };
      });
    },
    readAll: async () => [...config.getAllTurns()] as SessionTurn[],
    readTurnOutput: async () => [],
    readLatestDirectoryPage: config.readLatestDirectoryPage,
    readOlderDirectoryPage: config.readOlderDirectoryPage,
    observe: (listener) => {
      notify = listener;
      const initialPage = Promise.resolve(config.initialPage());
      return {
        initial: initialPage.then((page) => page.rows),
        initialPage,
        unsubscribe: () => {
          notify = undefined;
        },
      };
    },
  };

  return {
    reader,
    notify: (change: Parameters<SessionDataChangeListener>[0]) => notify?.(change),
    get countCalls() {
      return countCalls;
    },
    get readDirectoryCalls() {
      return readDirectoryCalls;
    },
  };
}

it('runs ID/cursor-addressed Roost paging without startPosition, totalCount, sentinels, or count()/readDirectory() calls', async () => {
  const allTurns = buildFixtureHistory(5).map((turn) => ({ ...turn }));
  let olderTurns = allTurns.slice(0, 4);
  let tailTurns = allTurns.slice(4);
  const readTurnsBatches: string[][] = [];

  const harness = createCursorTestReader({
    forbidDenseReads: true,
    getAllTurns: () => [...olderTurns, ...tailTurns],
    onReadTurns: (ids) => readTurnsBatches.push([...ids]),
    readLatestDirectoryPage: async (limit) => {
      const slice = tailTurns.slice(Math.max(0, tailTurns.length - limit));
      const hasMoreOlder = olderTurns.length > 0 || slice.length < tailTurns.length;
      return {
        rows: slice.map((turn, idx) => toCursorRow(turn, hexCursor(100 + idx))),
        hasMoreOlder,
        cursor: hasMoreOlder ? hexCursor(100) : null,
      };
    },
    readOlderDirectoryPage: async (cursor) => {
      expect(cursor).toBe(hexCursor(100));
      return {
        rows: olderTurns.map((turn, idx) => toCursorRow(turn, hexCursor(10 + idx))),
        hasMoreOlder: false,
        cursor: null,
      };
    },
    initialPage: async () => ({
      rows: tailTurns.map((turn, idx) => toCursorRow(turn, hexCursor(100 + idx))),
      hasMoreOlder: true,
      cursor: hexCursor(100),
    }),
  });

  const idle = createManualIdle();
  const view = createConversationViewFromReader(harness.reader, {
    sessionId: FIXTURE_SESSION_ID,
    tailKeep: 2,
    scheduleIdle: idle.scheduleIdle,
    yieldToEventLoop: () => Promise.resolve(),
  });

  try {
    await flushReaderChanges();
    idle.runAll();
    await view.ready;

    expect(view.turnCount).toBe(6);
    expect(view.loadedFrom).toBe(0);
    expect(view.hasMoreOlder).toBe(true);
    expect(view.index(0)?.id).toBe(tailTurns[0]!.id);
    expect(view.index(5)?.id).toBe(tailTurns[5]!.id);
    for (let i = 0; i < view.turnCount; i += 1) {
      expect(view.index(i)?.id.startsWith('unloaded-turn:')).toBe(false);
    }

    const tailId = tailTurns[5]!.id;
    tailTurns[5] = {
      ...tailTurns[5]!,
      items: [{ type: 'text', text: 'streamed delta over roost' }],
    };
    harness.notify({ kind: 'changed', ids: [tailId] });
    await flushReaderChanges();
    expect(view.turn(5)?.items).toEqual([{ type: 'text', text: 'streamed delta over roost' }]);
    expect(readTurnsBatches.some((batch) => batch.includes(tailId))).toBe(true);

    const prevTailBody = view.turn(5);
    const newest = { ...tailTurns[0]!, id: 'peer-turn' };
    tailTurns.push(newest);
    harness.notify({ kind: 'structure', ids: [newest.id] });
    await flushReaderChanges();
    expect(view.turn(5)).toBe(prevTailBody);
    expect(view.turn(6)?.id).toBe(newest.id);
    expect(await view.loadOlder?.()).toBe(true);
    expect(view.turnCount).toBe(11);
    expect(view.hasMoreOlder).toBe(false);
    expect(view.index(0)?.id).toBe(olderTurns[0]!.id);
    expect(view.indexOf(tailId)).toBe(9);
    expect(view.turn(9)).toBe(prevTailBody);

    const lateOffline: SessionHistory = {
      id: 'late-offline-u',
      role: 'user',
      timestamp: '2026-01-01T00:00:15.000Z',
      items: [{ type: 'text', text: 'late offline arrival' }],
      fileDiff: [],
    };
    const removedId = tailTurns[2]!.id;
    tailTurns = [tailTurns[0]!, lateOffline, tailTurns[1]!, ...tailTurns.slice(3)];
    // This id is new, but it arrived in the middle. A suffix read alone
    // cannot apply it or discover the removed turn.
    harness.notify({ kind: 'structure', ids: [lateOffline.id] });
    await flushReaderChanges();
    expect(view.indexOf('late-offline-u')).toBeGreaterThanOrEqual(0);
    expect(view.indexOf(removedId)).toBe(-1);

    expect(harness.countCalls).toBe(0);
    expect(harness.readDirectoryCalls).toBe(0);
  } finally {
    view.dispose();
  }
});

it('preserves oldest retained turn on cursor-addressed live append, keeps loadOlder alive across streaming edits, and skips deduped older pages', async () => {
  const allTurns: SessionHistory[] = Array.from({ length: 40 }, (_, i) => ({
    id: `ca-${String(i).padStart(2, '0')}`,
    role: i % 2 === 0 ? 'user' : 'assistant',
    timestamp: `2026-01-01T00:00:${String(i).padStart(2, '0')}.000Z`,
    items: [{ type: 'text', text: `body-${i}` }],
    fileDiff: [],
  }));
  const olderPrefix: SessionHistory[] = Array.from({ length: 4 }, (_, i) => ({
    id: `ca-old-${i}`,
    role: 'user',
    timestamp: `2025-12-31T23:59:${String(i).padStart(2, '0')}.000Z`,
    items: [{ type: 'text', text: `older-${i}` }],
    fileDiff: [],
  }));
  let releaseOlder: (() => void) | undefined;
  let olderPhase = 0;

  const sharedPages = {
    forbidDenseReads: true,
    getAllTurns: () => [...olderPrefix, ...allTurns],
    readLatestDirectoryPage: async (limit: number) => {
      const slice = allTurns.slice(-limit);
      const hasMore = allTurns.length > slice.length;
      const startIdx = allTurns.length - slice.length;
      return {
        rows: slice.map((t, idx) => toCursorRow(t, hexCursor(100 + startIdx + idx))),
        hasMoreOlder: hasMore,
        cursor: hasMore ? hexCursor(100 + startIdx) : null,
      };
    },
    readOlderDirectoryPage: async (cursor: string, limit: number) => {
      if (cursor === hexCursor(101)) {
        return {
          rows: [toCursorRow(allTurns[0]!, hexCursor(100))],
          hasMoreOlder: false,
          cursor: null,
        };
      }
      if (cursor === 'dedup-start') {
        olderPhase += 1;
        await new Promise<void>((resolve) => {
          releaseOlder = resolve;
        });
        return {
          rows: [toCursorRow(allTurns[0]!, hexCursor(100))],
          hasMoreOlder: true,
          cursor: 'dedup-next',
        };
      }
      if (cursor === 'dedup-next') {
        olderPhase += 1;
        return {
          rows: olderPrefix.slice(-limit).map((t, idx) => toCursorRow(t, hexCursor(10 + idx))),
          hasMoreOlder: false,
          cursor: null,
        };
      }
      return { rows: [], hasMoreOlder: false, cursor: null };
    },
  };

  const harness = createCursorTestReader({
    ...sharedPages,
    initialPage: async () => ({
      rows: allTurns.map((t, idx) => toCursorRow(t, hexCursor(100 + idx))),
      hasMoreOlder: false,
      cursor: null,
    }),
  });

  const idle = createManualIdle();
  const view = createConversationViewFromReader(harness.reader, {
    sessionId: FIXTURE_SESSION_ID,
    tailKeep: 2,
    scheduleIdle: idle.scheduleIdle,
    yieldToEventLoop: () => Promise.resolve(),
  });
  try {
    await flushReaderChanges();
    idle.runAll();
    await view.ready;
    expect(view.turnCount).toBe(40);
    expect(view.hasMoreOlder).toBe(false);
    expect(view.index(0)?.id).toBe('ca-00');

    allTurns.push({
      id: 'ca-40',
      role: 'user',
      timestamp: '2026-01-01T00:00:40.000Z',
      items: [{ type: 'text', text: 'appended-40' }],
      fileDiff: [],
    });
    harness.notify({ kind: 'structure' });
    await flushReaderChanges();
    expect(view.turnCount).toBe(41);
    expect(view.index(0)?.id).toBe('ca-00');
    expect(view.index(40)?.id).toBe('ca-40');
    expect(view.hasMoreOlder).toBe(false);

    const streamHarness = createCursorTestReader({
      ...sharedPages,
      initialPage: async () => ({
        rows: allTurns.slice(0, 6).map((t, idx) => toCursorRow(t, hexCursor(100 + idx))),
        hasMoreOlder: true,
        cursor: 'dedup-start',
      }),
    });
    const streamView = createConversationViewFromReader(streamHarness.reader, {
      sessionId: FIXTURE_SESSION_ID,
      tailKeep: 2,
      scheduleIdle: idle.scheduleIdle,
      yieldToEventLoop: () => Promise.resolve(),
    });
    try {
      await flushReaderChanges();
      idle.runAll();
      await streamView.ready;
      const olderPromise = streamView.loadOlder!();
      await Promise.resolve();
      allTurns[5] = { ...allTurns[5]!, items: [{ type: 'text', text: 'streamed-in-flight' }] };
      streamHarness.notify({ kind: 'changed', ids: [allTurns[5]!.id] });
      await flushReaderChanges();
      releaseOlder?.();
      expect(await olderPromise).toBe(true);
      expect(olderPhase).toBe(2);
      expect(streamView.index(0)?.id).toBe('ca-old-0');
      expect(streamView.turnCount).toBe(10);
      expect(streamView.hasMoreOlder).toBe(false);
    } finally {
      streamView.dispose();
    }
  } finally {
    view.dispose();
  }
});

it('cursor-addressed rebase emits structure on same IDs and same-ID refresh includes evicted turn IDs in changed', async () => {
  vi.useFakeTimers();
  const allTurns: SessionHistory[] = Array.from({ length: 44 }, (_, idx) => ({
    id: `ev-${String(idx).padStart(2, '0')}`,
    role: idx % 2 === 0 ? 'user' : 'assistant',
    timestamp: `2026-01-01T00:00:${String(idx).padStart(2, '0')}.000Z`,
    items: [{ type: 'text', text: `body-${idx}` }],
    fileDiff: [],
  }));
  let failOlderOnce = true;

  const latestWindow = async () => ({
    rows: allTurns.slice(4).map((t, idx) => toCursorRow(t, hexCursor(200 + idx))),
    hasMoreOlder: true,
    cursor: hexCursor(200),
  });
  const harness = createCursorTestReader({
    getAllTurns: () => allTurns,
    readLatestDirectoryPage: latestWindow,
    initialPage: latestWindow,
    readOlderDirectoryPage: async () => {
      if (failOlderOnce) {
        failOlderOnce = false;
        throw new Error('stale older cursor');
      }
      return {
        rows: allTurns.slice(0, 4).map((t, idx) => toCursorRow(t, hexCursor(100 + idx))),
        hasMoreOlder: false,
        cursor: null,
      };
    },
  });

  const idle = createManualIdle();
  const view = createConversationViewFromReader(harness.reader, {
    sessionId: FIXTURE_SESSION_ID,
    tailKeep: 2,
    maxHydrated: 2,
    scheduleIdle: idle.scheduleIdle,
    yieldToEventLoop: () => Promise.resolve(),
  });
  try {
    for (let i = 0; i < 40 && !view.directoryReady; i += 1) await Promise.resolve();
    idle.runAll();
    await view.ready;
    expect(view.turnCount).toBe(40);
    expect(view.isHydrated(0)).toBe(false);

    const events: Array<{ kind: string; ids?: readonly string[] }> = [];
    const unsubscribe = view.subscribe((change) => {
      events.push(
        change.kind === 'changed' ? { kind: 'changed', ids: change.ids } : { kind: change.kind }
      );
    });

    await expect(view.loadOlder!()).rejects.toThrow('stale older cursor');
    await vi.advanceTimersByTimeAsync(100);
    for (let i = 0; i < 40 && !events.some((e) => e.kind === 'structure'); i += 1) {
      await Promise.resolve();
    }
    expect(events.some((e) => e.kind === 'structure')).toBe(true);
    expect(view.hasMoreOlder).toBe(true);

    events.length = 0;
    allTurns[4] = { ...allTurns[4]!, items: [{ type: 'text', text: 'evicted-updated' }] };
    harness.notify({ kind: 'structure' });
    for (
      let i = 0;
      i < 40 && !events.some((e) => e.kind === 'changed' && e.ids?.includes('ev-04'));
      i += 1
    ) {
      await Promise.resolve();
    }
    expect(events).toContainEqual(
      expect.objectContaining({ kind: 'changed', ids: expect.arrayContaining(['ev-04']) })
    );

    events.length = 0;
    allTurns[4] = { ...allTurns[4]!, items: [{ type: 'text', text: 'evicted-mixed-append' }] };
    allTurns.push({
      id: 'ev-44',
      role: 'user',
      timestamp: '2026-01-01T00:00:44.000Z',
      items: [{ type: 'text', text: 'appended-tail' }],
      fileDiff: [],
    });
    harness.notify({ kind: 'structure' });
    for (let i = 0; i < 40 && !events.some((e) => e.kind === 'structure'); i += 1) {
      await Promise.resolve();
    }
    expect(events).toContainEqual(
      expect.objectContaining({ kind: 'changed', ids: expect.arrayContaining(['ev-04']) })
    );
    expect(events.some((e) => e.kind === 'structure')).toBe(true);
    unsubscribe();
  } finally {
    view.dispose();
    vi.useRealTimers();
  }
});

it('shares overlapping Roost body reads until an edit, even if the first range is released', async () => {
  const turns = buildFixtureHistory(2);
  const initialPage = async () => ({
    rows: turns.map((t, i) => toCursorRow(t, hexCursor(i))),
    hasMoreOlder: false,
    cursor: null,
  });
  const batches: string[][] = [];
  const harness = createCursorTestReader({
    getAllTurns: () => turns,
    initialPage,
    readLatestDirectoryPage: initialPage,
    readOlderDirectoryPage: initialPage,
    onReadTurns: (ids) => batches.push([...ids]),
  });
  const release = new Deferred();
  const idle = createManualIdle();
  const view = createConversationViewFromReader(
    {
      ...harness.reader,
      async readTurns(ids) {
        const answer = harness.reader.readTurns!(ids);
        if (ids.includes(turns[0]!.id)) await release.promise;
        return answer;
      },
    },
    {
      sessionId: FIXTURE_SESSION_ID,
      tailKeep: 0,
      scheduleIdle: idle.scheduleIdle,
      yieldToEventLoop: () => Promise.resolve(),
    }
  );
  try {
    await flushReaderChanges();
    idle.runAll();
    await view.ready;
    const first = view.acquireRange(0, 2);
    const second = view.acquireRange(1, 3);
    first.release();
    expect(batches).toEqual([turns.slice(0, 2).map((t) => t.id), [turns[2]!.id]]);

    const edited = { ...turns[1]!, items: [{ type: 'text' as const, text: 'updated by peer' }] };
    turns[1] = edited;
    harness.notify({ kind: 'changed', ids: [edited.id] });
    const latest = view.acquireRange(1, 2);
    await latest.ready;
    expect(view.turn(1)?.items).toEqual(edited.items);
    release.resolve();
    await Promise.all([first.ready, second.ready]);
    expect(view.turn(0)).toBeUndefined();
    expect(view.turn(1)?.items).toEqual(edited.items);
    expect(view.turn(2)?.id).toBe(turns[2]!.id);
    second.release();
    latest.release();
  } finally {
    release.resolve();
    view.dispose();
  }
});

it('hydrates a Roost append without rereading old bodies and batches an ambiguous refresh', async () => {
  const allTurns: SessionHistory[] = Array.from({ length: 12 }, (_, idx) => ({
    id: `batch-${String(idx).padStart(2, '0')}`,
    role: idx % 2 === 0 ? 'user' : 'assistant',
    timestamp: `2026-01-01T00:00:${String(idx).padStart(2, '0')}.000Z`,
    items: [{ type: 'text', text: `turn-${idx}` }],
    fileDiff: [],
  }));
  const latestWindow = async (limit = allTurns.length) => ({
    rows: allTurns.slice(-limit).map((t, idx) => toCursorRow(t, hexCursor(100 + idx))),
    hasMoreOlder: limit < allTurns.length,
    cursor: limit < allTurns.length ? hexCursor(100) : null,
  });
  let beforePageReturns: (() => void) | undefined;
  const harness = createCursorTestReader({
    getAllTurns: () => allTurns,
    readLatestDirectoryPage: async (limit) => {
      const page = await latestWindow(limit);
      beforePageReturns?.();
      return page;
    },
    initialPage: latestWindow,
    readOlderDirectoryPage: async () => ({
      rows: [],
      hasMoreOlder: false,
      cursor: null,
    }),
  });
  const batchCalls: string[][] = [];
  const singleCalls: string[] = [];
  let truncateNextRefresh = false;
  const reader: SessionHistoryReader = {
    ...harness.reader,
    async readAppend(id) {
      const turn = allTurns.at(id === 'wrong-body' ? -2 : -1) as SessionTurn;
      const page = await harness.reader.readLatestDirectoryPage!(2);
      return id === 'peer' ? { page } : { page, turn };
    },
    readTurn: async (id) => {
      singleCalls.push(id);
      return harness.reader.readTurn(id);
    },
    readTurns: async (ids) => {
      batchCalls.push([...ids]);
      if (truncateNextRefresh && ids.includes('batch-00')) {
        truncateNextRefresh = false;
        return harness.reader.readTurns!(ids.slice(1));
      }
      return harness.reader.readTurns!(ids);
    },
  };

  const idle = createManualIdle();
  const view = createConversationViewFromReader(reader, {
    sessionId: FIXTURE_SESSION_ID,
    scheduleIdle: idle.scheduleIdle,
    yieldToEventLoop: () => Promise.resolve(),
  });
  try {
    await flushReaderChanges();
    idle.runAll();
    await view.ready;
    const range = view.acquireRange(0, 12);
    try {
      await range.ready;
      expect(batchCalls.length).toBeGreaterThan(0);
      expect(singleCalls).toEqual([]);
      expect(view.turnCount).toBe(12);
      expect(view.turn(11)?.items).toEqual([{ type: 'text', text: 'turn-11' }]);

      const append = async (id: string, affected?: string[], expected = id) => {
        const applied = new Deferred();
        const from = view.turnCount;
        const unsubscribe = view.subscribe((change) => {
          if (change.kind === 'structure' && change.from === from) applied.resolve();
        });
        batchCalls.length = 0;
        allTurns.push({ ...allTurns[0]!, id, items: [{ type: 'text', text: id }] });
        harness.notify({ kind: 'structure', ids: affected });
        await applied.promise;
        unsubscribe();
        expect(view.turn(from)?.items).toEqual([{ type: 'text', text: expected }]);
        expect(singleCalls).toEqual([]);
      };
      const oldIndex = view.index(0);
      await append('peer', ['peer']);
      expect(view.index(0)).toBe(oldIndex);
      expect(batchCalls).toEqual([['peer']]);

      await append('inline', ['inline']);
      expect(batchCalls).toEqual([]);
      await append('wrong-body', ['wrong-body']);
      expect(batchCalls).toEqual([['wrong-body']]);

      // A body edit may arrive after the page was projected, before even
      // the first structural notification reaches the view's subscribers.
      beforePageReturns = () => {
        beforePageReturns = undefined;
        allTurns[allTurns.length - 1] = {
          ...allTurns.at(-1)!,
          items: [{ type: 'text', text: 'latest edit' }],
        };
        harness.notify({ kind: 'changed', ids: ['edited-during-read'] });
      };
      await append('edited-during-read', ['edited-during-read'], 'latest edit');
      await flushReaderChanges();

      // Metadata cannot distinguish an edit with the same number of items.
      allTurns[0] = { ...allTurns[0]!, items: [{ type: 'text', text: 'edited' }] };
      await append('mixed', ['batch-00', 'mixed']);
      expect(view.turn(0)?.items).toEqual(allTurns[0].items);
      expect(batchCalls).toEqual([['mixed'], allTurns.slice(0, -1).map((t) => t.id)]);

      // An unknown interval while the tail is in flight invalidates even an
      // otherwise matching suffix. A requeued append cannot erase that gap.
      beforePageReturns = () => {
        beforePageReturns = undefined;
        allTurns[1] = { ...allTurns[1]!, items: [{ type: 'text', text: 'concurrent' }] };
        harness.notify({ kind: 'structure' });
      };
      await append('racing', ['racing']);
      expect(view.turn(1)?.items).toEqual(allTurns[1].items);

      // Never associate a truncated reply with the wrong turn. The new row
      // still appears, and a quiet backend can recover without another event.
      vi.useFakeTimers();
      try {
        const previous = view.turn(0);
        allTurns[0] = { ...allTurns[0]!, items: [{ type: 'text', text: 'recovered' }] };
        truncateNextRefresh = true;
        await append('ambiguous');
        expect(view.turn(0)).toBe(previous);
        await vi.advanceTimersByTimeAsync(50);
        expect(view.turn(0)?.items).toEqual(allTurns[0].items);
        expect(view.turn(1)?.id).toBe('batch-01');
      } finally {
        vi.useRealTimers();
      }
    } finally {
      range.release();
    }
  } finally {
    view.dispose();
  }
});

it('defers the initial structure notification until eager tail hydration finishes', async () => {
  const doc = buildSessionDoc(buildFixtureHistory(4));
  const data = createLoroSessionData({ doc, sessionId: FIXTURE_SESSION_ID });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const readForDisplay = data.history.readTurnForDisplay!.bind(data.history);
  let gated = true;
  data.history.readTurnForDisplay = async (turnId) => {
    if (turnId === 'a-3' && gated) {
      gated = false;
      entered.resolve();
      await release.promise;
    }
    return readForDisplay(turnId);
  };
  const idle = createManualIdle();
  const view = createConversationViewFromReader(data.history, {
    sessionId: FIXTURE_SESSION_ID,
    tailKeep: 2,
    scheduleIdle: idle.scheduleIdle,
    yieldToEventLoop: () => Promise.resolve(),
  });
  const notifications: Array<{ kind: string; lastHydrated: boolean }> = [];
  const unsubscribe = view.subscribe((change) => {
    notifications.push({
      kind: change.kind,
      lastHydrated: view.turnCount > 0 && view.isHydrated(view.turnCount - 1),
    });
  });
  try {
    await entered.promise;
    // Directory is built, but no structure event has notified subscribers while
    // the eager tail is still unhydrated (avoiding a placeholder-row flash).
    expect(view.turnCount).toBe(8);
    expect(notifications).toEqual([]);

    release.resolve();
    for (let i = 0; i < 200 && !notifications.some((n) => n.kind === 'structure'); i += 1) {
      await Promise.resolve();
    }
    expect(notifications.some((n) => n.kind === 'structure')).toBe(true);
    expect(notifications.every((n) => n.lastHydrated)).toBe(true);
  } finally {
    release.resolve();
    unsubscribe();
    view.dispose();
    data.dispose();
    doc.free();
  }
});

it('evicts unleased offscreen turns to stay within maxHydratedBytes while preserving leased ranges', async () => {
  const history = buildFixtureHistory(6);
  // Make each turn body large (~4 KiB) with multi-byte UTF-8 characters.
  for (let i = 0; i < history.length; i += 1) {
    history[i]!.items = [{ type: 'text', text: '你'.repeat(1_200) + `-${i}` }];
  }
  const doc = buildSessionDoc(history);
  const data = createLoroSessionData({ doc, sessionId: FIXTURE_SESSION_ID });
  const idle = createManualIdle();
  const view = createConversationViewFromReader(data.history, {
    sessionId: FIXTURE_SESSION_ID,
    maxHydrated: 100, // count budget intentionally high so byte budget drives eviction
    maxHydratedBytes: 9_000, // holds ~2 turns (~3.6 KiB each)
    tailKeep: 0,
    scheduleIdle: idle.scheduleIdle,
    yieldToEventLoop: () => Promise.resolve(),
  });
  try {
    await flushReaderChanges();
    idle.runAll();
    await view.ready;

    // Lease turns 0..2 and keep them pinned.
    const pinned = view.acquireRange(0, 2);
    await pinned.ready;
    expect(view.isHydrated(0)).toBe(true);
    expect(view.isHydrated(1)).toBe(true);

    // Hydrate turns 2..5 and immediately release them. Pinned turns 0..1 stay
    // hydrated while unleased turns are evicted to respect maxHydratedBytes.
    const unpinned = view.acquireRange(2, 5);
    await unpinned.ready;
    expect(view.isHydrated(0)).toBe(true);
    expect(view.isHydrated(1)).toBe(true);
    expect(view.isHydrated(2)).toBe(true);
    expect(view.isHydrated(3)).toBe(true);
    expect(view.isHydrated(4)).toBe(true);

    unpinned.release();
    // Pinned range survives; unpinned older turns are evicted first.
    expect(view.isHydrated(0)).toBe(true);
    expect(view.isHydrated(1)).toBe(true);
    expect(view.isHydrated(2)).toBe(false);
    expect(view.isHydrated(3)).toBe(false);
    expect(view.isHydrated(4)).toBe(false);

    // Once released, the remaining hydrated turns are evicted down to the byte budget.
    pinned.release();
    expect(view.isHydrated(0)).toBe(true);
    expect(view.isHydrated(1)).toBe(true);

    const newer = view.acquireRange(4, 6);
    await newer.ready;
    newer.release();
    expect(view.isHydrated(0)).toBe(false);
    expect(view.isHydrated(1)).toBe(false);
    expect(view.isHydrated(4)).toBe(true);
    expect(view.isHydrated(5)).toBe(true);
  } finally {
    view.dispose();
    data.dispose();
    doc.free();
  }
});

it('clamps directory page requests to reader.maxDirectoryPageLimit and seeks with jumpToAnchor', async () => {
  const turns = buildFixtureHistory(160);
  const olderLimits: number[] = [];
  const latestLimits: number[] = [];
  const anchorCalls: Array<{ turnId: string; limit: number }> = [];
  const makeRow = (entry: SessionHistory): SessionDirectoryRow => ({
    state: 'ready',
    turnId: entry.id,
    scalars: {
      id: entry.id,
      role: entry.role,
      timestamp: entry.timestamp,
    },
  });
  const sliceOlderPage = (cursor: string, limit: number) => {
    const endId = cursor.slice(3);
    const endIndex = turns.findIndex((entry) => entry.id === endId);
    const startIndex = Math.max(0, endIndex - limit);
    const rows = turns.slice(startIndex, endIndex).map(makeRow);
    return {
      rows,
      hasMoreOlder: startIndex > 0,
      cursor: startIndex > 0 ? `id:${rows[0]!.turnId}` : null,
    };
  };

  const reader: SessionHistoryReader = {
    maxDirectoryPageLimit: 128,
    count: async () => turns.length,
    readAt: async () => {
      throw new Error('unexpected readAt');
    },
    readTurn: async (id) => {
      const found = turns.find((entry) => entry.id === id);
      return found ? { state: 'ready', turn: found as SessionTurn } : { state: 'missing' };
    },
    readRange: async () => {
      throw new Error('unexpected readRange');
    },
    readDirectory: async () => {
      throw new Error('unexpected readDirectory');
    },
    readAll: async () => turns,
    readTurnOutput: async () => [],
    readLatestDirectoryPage: async (limit) => {
      latestLimits.push(limit);
      const bounded = Math.min(limit, 128);
      const slice = turns.slice(-bounded);
      return {
        rows: slice.map(makeRow),
        hasMoreOlder: turns.length > slice.length,
        cursor: turns.length > slice.length ? `id:${slice[0]!.id}` : null,
      };
    },
    readOlderDirectoryPage: async (cursor, limit) => {
      olderLimits.push(limit);
      return sliceOlderPage(cursor, limit);
    },
    readAnchorPage: async (turnId, limit) => {
      anchorCalls.push({ turnId, limit });
      const idx = turns.findIndex((entry) => entry.id === turnId);
      if (idx < 0) return null;
      const half = Math.floor(limit / 2);
      const start = Math.max(0, idx - half);
      const end = Math.min(turns.length, start + limit);
      const rows = turns.slice(start, end).map(makeRow);
      return {
        rows,
        hasMoreOlder: start > 0,
        cursor: start > 0 ? `id:${rows[0]!.turnId}` : null,
      };
    },
    observe: () => {
      const initialSlice = turns.slice(-20);
      const initialPage = {
        rows: initialSlice.map(makeRow),
        hasMoreOlder: true,
        cursor: `id:${initialSlice[0]!.id}`,
      };
      return {
        initial: Promise.resolve(initialPage.rows),
        initialPage: Promise.resolve(initialPage),
        unsubscribe: () => {},
      };
    },
  };

  const idle1 = createManualIdle();
  const view = createConversationViewFromReader(reader, {
    sessionId: FIXTURE_SESSION_ID,
    tailKeep: 0,
    maxHydrated: 4,
    scheduleIdle: idle1.scheduleIdle,
    yieldToEventLoop: () => Promise.resolve(),
  });
  try {
    await flushReaderChanges();
    idle1.runAll();
    await view.ready;
    expect(view.turnCount).toBe(20);
    expect(view.indexOf('u-2')).toBe(-1);

    // 1. jumpToAnchor seeks directly to an older turn in 1 call without paging.
    expect(await view.jumpToAnchor?.('non-existent-turn')).toBe(false);
    expect(view.turnCount).toBe(20);
    expect(await view.jumpToAnchor?.('u-2')).toBe(true);
    expect(view.indexOf('u-2')).toBeGreaterThanOrEqual(0);
    expect(olderLimits).toEqual([]);
    expect(anchorCalls).toEqual([
      { turnId: 'non-existent-turn', limit: 40 },
      { turnId: 'u-2', limit: 40 },
    ]);

    // 2. acquireDirectory clamps page sizes to maxDirectoryPageLimit (128).
    const idle2 = createManualIdle();
    const view2 = createConversationViewFromReader(reader, {
      sessionId: FIXTURE_SESSION_ID,
      tailKeep: 0,
      maxHydrated: 4,
      scheduleIdle: idle2.scheduleIdle,
      yieldToEventLoop: () => Promise.resolve(),
    });
    try {
      await flushReaderChanges();
      idle2.runAll();
      await view2.ready;
      const lease = view2.acquireDirectory!();
      await lease.ready;
      lease.release();
      expect(olderLimits.length).toBeGreaterThan(0);
      expect(Math.max(...olderLimits)).toBeLessThanOrEqual(128);
      expect(latestLimits.every((limit) => limit <= 128)).toBe(true);
      expect(view2.turnCount).toBe(turns.length);
    } finally {
      view2.dispose();
    }
  } finally {
    view.dispose();
  }
});

it('propagates read scalar transitions on cursor directory refreshes without re-hydrating', async () => {
  let readFlag = false;
  let notifyChange: (() => void) | null = null;
  let readTurnCalls = 0;
  const makeRow = (): SessionDirectoryRow => ({
    turnId: 'u-1',
    state: 'ready',
    scalars: {
      id: 'u-1',
      role: 'user',
      timestamp: '2027-01-01T00:00:00.000Z',
      read: readFlag,
    },
    itemCount: 1,
    planCount: 0,
  });
  const makePage = () => ({
    rows: [makeRow()],
    hasMoreOlder: false,
    cursor: null,
  });

  const reader: SessionHistoryReader = {
    count: async () => 1,
    readAt: async () => {
      throw new Error('unexpected readAt');
    },
    readTurn: async (id) => {
      readTurnCalls += 1;
      return {
        state: 'ready',
        turn: {
          id,
          role: 'user',
          timestamp: '2027-01-01T00:00:00.000Z',
          read: readFlag,
          items: [{ type: 'text', text: 'queued prompt' }],
        } as SessionTurn,
      };
    },
    readRange: async () => {
      throw new Error('unexpected readRange');
    },
    readDirectory: async () => makePage().rows,
    readAll: async () => [],
    readTurnOutput: async () => [],
    readLatestDirectoryPage: async () => makePage(),
    readOlderDirectoryPage: async () => ({ rows: [], hasMoreOlder: false, cursor: null }),
    observe: (listener) => {
      notifyChange = () => listener({ kind: 'structure' });
      const page = makePage();
      return {
        initial: Promise.resolve(page.rows),
        initialPage: Promise.resolve(page),
        unsubscribe: () => {
          notifyChange = null;
        },
      };
    },
  };

  const idle = createManualIdle();
  const view = createConversationViewFromReader(reader, {
    sessionId: FIXTURE_SESSION_ID,
    tailKeep: 0,
    maxHydrated: 4,
    scheduleIdle: idle.scheduleIdle,
    yieldToEventLoop: () => Promise.resolve(),
  });
  try {
    await flushReaderChanges();
    idle.runAll();
    await view.ready;
    expect(view.index(0)?.read).toBe(false);
    const versionBefore = view.version;

    readFlag = true;
    notifyChange?.();
    await flushReaderChanges();
    idle.runAll();

    expect(view.index(0)?.read).toBe(true);
    expect(view.version).toBeGreaterThan(versionBefore);
    expect(readTurnCalls).toBe(0);
  } finally {
    view.dispose();
  }
});

it('recovers flushDirty when a structure change arrives during flushRetryPending backoff', async () => {
  vi.useFakeTimers();
  try {
    let notifyChange: ((change: { kind: 'structure' }) => void) | null = null;
    let turns = ['t-1', 't-2', 't-3', 't-4'];
    let failNextLatest = true;

    const makePage = (ids: readonly string[]) => ({
      rows: ids.map((id) => ({
        state: 'ready' as const,
        scalars: {
          id,
          role: 'assistant' as const,
          timestamp: '2027-01-01T00:00:00.000Z',
          itemCount: 1,
          toolCallCount: 0,
          thoughtCount: 0,
          planCount: 0,
          fileDiffCount: 0,
          fileDiffAdd: 0,
          fileDiffDel: 0,
          hasError: false,
          hasQueuedMeta: false,
          hasTurnMetadata: false,
          hasUserInput: false,
          finished: true,
        },
        read: true,
      })),
      hasMoreOlder: false,
      cursor: null,
    });

    const reader: SessionHistoryReader = {
      count: async () => turns.length,
      readAt: async () => ({ state: 'missing' }),
      readTurn: async (id) => ({
        state: 'ready',
        turn: {
          id,
          role: 'assistant',
          timestamp: '2027-01-01T00:00:00.000Z',
          items: [{ type: 'text', text: id }],
        } as SessionTurn,
      }),
      readRange: async () => {
        throw new Error('unexpected readRange');
      },
      readDirectory: async () => makePage(turns).rows,
      readAll: async () => [],
      readTurnOutput: async () => [],
      readLatestDirectoryPage: async () => {
        if (failNextLatest) {
          failNextLatest = false;
          throw Object.assign(new Error('stale'), { code: 'stale' });
        }
        return makePage(turns);
      },
      readOlderDirectoryPage: async () => ({ rows: [], hasMoreOlder: false, cursor: null }),
      observe: (listener) => {
        notifyChange = listener;
        const page = makePage(turns);
        return {
          initial: Promise.resolve(page.rows),
          initialPage: Promise.resolve(page),
          unsubscribe: () => {
            notifyChange = null;
          },
        };
      },
    };

    const idle = createManualIdle();
    const view = createConversationViewFromReader(reader, {
      sessionId: FIXTURE_SESSION_ID,
      tailKeep: 0,
      scheduleIdle: idle.scheduleIdle,
      yieldToEventLoop: () => Promise.resolve(),
    });
    const flushMicrotasks = async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    };
    try {
      await flushMicrotasks();
      idle.runAll();
      await view.ready;
      expect(view.turnCount).toBe(4);

      // 1) Structure event triggers readLatest, which fails `stale` and arms flushRetryPending (50ms).
      turns = ['t-1', 't-2', 't-3', 't-4', 't-5'];
      notifyChange?.({ kind: 'structure' });
      await flushMicrotasks();

      // 2) Before the 50ms retry timer fires, another structure event calls flushDirty()
      // while flushRetryPending is true. Without the early-return/settled guard, the
      // async IIFE returns synchronously, runs `finally { activeFlushPromise = undefined }`,
      // and then overwrites `activeFlushPromise` with an already-resolved Promise forever.
      turns = ['t-1', 't-2', 't-3', 't-4', 't-5', 't-6'];
      notifyChange?.({ kind: 'structure' });
      await flushMicrotasks();

      // 3) Advance past the 50ms retry timer; flushDirty MUST recover and show t-5 and t-6.
      await vi.advanceTimersByTimeAsync(100);
      await flushMicrotasks();
      expect(Array.from({ length: view.turnCount }, (_, i) => view.index(i)?.id)).toEqual([
        't-1',
        't-2',
        't-3',
        't-4',
        't-5',
        't-6',
      ]);
    } finally {
      view.dispose();
    }
  } finally {
    vi.useRealTimers();
  }
});
