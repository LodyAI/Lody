import { describe, expect, it, vi } from 'vitest';
import type { SessionId } from '@lody/shared';
import type { SessionDataChange } from '@lody/shared/session-data';
import { createConversationViewFromReader } from '@/lib/conversation-view/create-conversation-view-from-reader';
import { isEmptyAssistantIndexRow } from '@/lib/conversation-view/index-row';
import { isMessageContent } from '@/components/ai-gui/message-content-guards';
import { findPendingPermissions } from '@/components/sessions/pending-permission-queue';
import {
  createCanonicalNextHistoryReader,
  type CanonicalHistoryTransport,
  type NextFieldTarget,
  type NextHistoryPage,
  type NextHistoryPageInfo,
  type NextHistorySyncKind,
  type NextHistoryWatchEvent,
  type NextMessageRow,
  type NextRangeResult,
  type NextSessionFactsResult,
  type NextTurnOrdering,
  type NextTurnSummaryDetail,
} from './canonical-next-history-reader';

const SESSION_ID = 'sess-next-1' as SessionId;
const WORKSPACE_ID = 'ws-next-1';

interface SyntheticTurn {
  row: NextMessageRow;
  blocks?: unknown[];
  blocksRaw?: string;
  plan?: unknown[];
  fileDiffs?: unknown[];
  subagentRuns?: Record<string, unknown>;
  fieldChunks?: Record<string, string>;
}

const makeTurnRow = (
  id: string,
  version: number,
  body: string,
  detail: Partial<NextTurnSummaryDetail> & { role: 'user' | 'assistant' | 'system' }
): NextMessageRow => ({
  id,
  version,
  body,
  detail: {
    kind: 'turn',
    itemCount: body.length > 0 ? 1 : 0,
    planCount: 0,
    toolCallCount: 0,
    thoughtCount: 0,
    fileDiffCount: 0,
    fileDiffAdd: 0,
    fileDiffDel: 0,
    ...detail,
  },
});

const defaultInfo = (overrides: Partial<NextHistoryPageInfo> = {}): NextHistoryPageInfo => ({
  before: null,
  after: null,
  consistency: 'live',
  coverage: 'complete',
  sync: 'local',
  ...overrides,
});

function createFakeTransport(initialTurns: SyntheticTurn[]) {
  const turns = [...initialTurns];
  const watchListeners = new Set<(event: NextHistoryWatchEvent) => void>();
  let watchCount = 0;
  let watchCloseCount = 0;
  let revision = 1;
  let syncKind: NextHistorySyncKind = 'local';
  let syncDetail: string | undefined;
  let activeRangeInFlight = 0;
  let maxRangeInFlight = 0;
  let rangeGate: (() => Promise<void>) | null = null;
  let failOptionalFields = false;
  let sessionFacts: NextSessionFactsResult | null = null;
  const pageCalls: Parameters<CanonicalHistoryTransport['readHistoryPage']>[0][] = [];
  const rangeCalls: Parameters<CanonicalHistoryTransport['readRange']>[0][] = [];
  const orderCalls: Parameters<CanonicalHistoryTransport['readTurnOrder']>[0][] = [];
  const factsCalls: Parameters<CanonicalHistoryTransport['readSessionFacts']>[0][] = [];

  const slicePage = (
    at: Parameters<CanonicalHistoryTransport['readHistoryPage']>[0]['at'],
    limit: number
  ): NextHistoryPage => {
    let start = 0;
    let end = turns.length;
    if (at === 'tail') {
      start = Math.max(0, turns.length - limit);
      end = turns.length;
    } else if (at === 'head') {
      start = 0;
      end = Math.min(turns.length, limit);
    } else if ('before' in at) {
      const idx = turns.findIndex((t) => t.row.id === at.before);
      if (idx <= 0) {
        return {
          revision,
          items: [],
          info: defaultInfo({
            before: null,
            after: turns[0]?.row.id ?? null,
            sync: syncKind,
            syncDetail,
          }),
        };
      }
      end = idx;
      start = Math.max(0, end - limit);
    } else if ('after' in at) {
      const idx = turns.findIndex((t) => t.row.id === at.after);
      if (idx < 0 || idx + 1 >= turns.length) {
        return {
          revision,
          items: [],
          info: defaultInfo({
            before: turns[turns.length - 1]?.row.id ?? null,
            after: null,
            sync: syncKind,
            syncDetail,
          }),
        };
      }
      start = idx + 1;
      end = Math.min(turns.length, start + limit);
    } else {
      const targetId = 'anchor' in at ? at.anchor : at.around;
      const idx = turns.findIndex((t) => t.row.id === targetId);
      if (idx < 0) {
        return {
          revision,
          items: [],
          info: defaultInfo({ anchor: { missing: {} }, sync: syncKind, syncDetail }),
        };
      }
      if (limit === 1) {
        start = idx;
        end = idx + 1;
      } else {
        const half = Math.floor(limit / 2);
        start = Math.max(0, idx - half);
        end = Math.min(turns.length, start + limit);
        start = Math.max(0, end - limit);
      }
    }

    const items = turns.slice(start, end).map((t) => t.row);
    const before = start > 0 ? (items[0]?.id ?? null) : null;
    const after = end < turns.length ? (items[items.length - 1]?.id ?? null) : null;
    return {
      revision,
      items,
      info: defaultInfo({
        before,
        after,
        sync: syncKind,
        syncDetail,
        ...(typeof at === 'object' && ('anchor' in at || 'around' in at) ? { anchor: 'hit' } : {}),
      }),
    };
  };

  const resolveFieldData = (turn: SyntheticTurn, field: NextFieldTarget): string => {
    if (field.kind === 'blocks') {
      if (turn.blocksRaw !== undefined) return turn.blocksRaw;
      return JSON.stringify(turn.blocks ?? []);
    }
    if (field.kind === 'plan') return JSON.stringify(turn.plan ?? []);
    if (field.kind === 'fileDiffs') return JSON.stringify(turn.fileDiffs ?? []);
    if (field.kind === 'body') return turn.fieldChunks?.body ?? turn.row.body;
    if (field.kind === 'subagentRun') {
      const run = turn.subagentRuns?.[`${field.sessionId}:${field.runId}`];
      return run ? JSON.stringify(run) : '';
    }
    if (field.kind === 'blockDetail') {
      return turn.fieldChunks?.[`block:${field.itemIndex}:${field.subField}`] ?? '';
    }
    if (field.kind === 'assetBytes') {
      return turn.fieldChunks?.[`asset:${field.assetId}`] ?? '';
    }
    return turn.fieldChunks?.[field.kind] ?? '';
  };

  const emit = (event: NextHistoryWatchEvent) => {
    for (const listener of [...watchListeners]) listener(event);
  };

  const transport: CanonicalHistoryTransport = {
    async watchHistory(params, onEvent) {
      watchCount += 1;
      watchListeners.add(onEvent);
      queueMicrotask(() => {
        if (!watchListeners.has(onEvent)) return;
        onEvent({ kind: 'snapshot', page: slicePage('tail', params.rows) });
      });
      return {
        close() {
          if (watchListeners.delete(onEvent)) watchCloseCount += 1;
        },
      };
    },
    async readHistoryPage(params) {
      pageCalls.push(params);
      return slicePage(params.at, params.rows);
    },
    async readRange(params): Promise<NextRangeResult> {
      rangeCalls.push(params);
      activeRangeInFlight += 1;
      maxRangeInFlight = Math.max(maxRangeInFlight, activeRangeInFlight);
      try {
        if (rangeGate) {
          await rangeGate();
        }
        if (
          failOptionalFields &&
          (params.field.kind === 'plan' || params.field.kind === 'fileDiffs')
        ) {
          throw new Error('optional_detail_unavailable');
        }
        const turn = turns.find((t) => t.row.id === params.id);
        const full = turn ? resolveFieldData(turn, params.field) : '';
        const encoder = new TextEncoder();
        const decoder = new TextDecoder();
        const buf = encoder.encode(full);
        const offset = 'offset' in params.start ? params.start.offset : 0;
        const end = Math.min(buf.length, offset + params.bytes);
        const chunk = decoder.decode(buf.slice(offset, end));
        return {
          scopeId: 1,
          id: params.id,
          version: turn?.row.version ?? params.version,
          start: { offset },
          data: chunk,
          next: end < buf.length ? { offset: end } : null,
        };
      } finally {
        activeRangeInFlight -= 1;
      }
    },
    async readTurnOrder(params): Promise<NextTurnOrdering> {
      orderCalls.push(params);
      const li = turns.findIndex((t) => t.row.id === params.left);
      const ri = turns.findIndex((t) => t.row.id === params.right);
      if (li < 0 || ri < 0) return 'unknown';
      if (li < ri) return 'before';
      if (li > ri) return 'after';
      return 'equal';
    },
    async readSessionFacts(params) {
      factsCalls.push(params);
      return sessionFacts;
    },
  };

  return {
    transport,
    turns,
    pageCalls,
    rangeCalls,
    orderCalls,
    factsCalls,
    get watchCount() {
      return watchCount;
    },
    get watchCloseCount() {
      return watchCloseCount;
    },
    get maxRangeInFlight() {
      return maxRangeInFlight;
    },
    setRangeGate(gate: (() => Promise<void>) | null) {
      rangeGate = gate;
    },
    setFailOptionalFields(fail: boolean) {
      failOptionalFields = fail;
    },
    setSync(kind: NextHistorySyncKind, detail?: string) {
      syncKind = kind;
      syncDetail = detail;
    },
    setSessionFacts(facts: NextSessionFactsResult | null) {
      sessionFacts = facts;
    },
    appendTurn(turn: SyntheticTurn) {
      revision += 1;
      turns.push(turn);
      emit({
        kind: 'append',
        revision,
        items: [turn.row],
        info: defaultInfo({
          before: turns.length > 1 ? turns[0]!.row.id : null,
          after: null,
          sync: syncKind,
          syncDetail,
        }),
      });
    },
    replaceTurn(turn: SyntheticTurn) {
      revision += 1;
      const idx = turns.findIndex((t) => t.row.id === turn.row.id);
      if (idx >= 0) turns[idx] = turn;
      emit({ kind: 'replaceRow', revision, row: turn.row });
    },
    emitReplacePage(page: NextHistoryPage) {
      revision = page.revision;
      emit({ kind: 'replacePage', page });
    },
    emitInvalidated(reason?: string) {
      emit({ kind: 'invalidated', scopeId: 1, reason });
    },
    emitSnapshot(page: NextHistoryPage) {
      emit({ kind: 'snapshot', page });
    },
  };
}

const flushMicrotasks = async (rounds = 8) => {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
};

const runIdleImmediately = (task: (deadline: { timeRemaining(): number }) => void) => {
  let cancelled = false;
  queueMicrotask(() => {
    if (!cancelled) task({ timeRemaining: () => 50 });
  });
  return () => {
    cancelled = true;
  };
};

const makeConversationTurns = (count: number): SyntheticTurn[] =>
  Array.from({ length: count }, (_, idx) => {
    const id = `t-${idx + 1}`;
    const role = idx % 2 === 0 ? 'user' : 'assistant';
    const text = `Turn ${idx + 1} content ${'x'.repeat(24)}`;
    return {
      row: makeTurnRow(id, 1, text, {
        role,
        timestampMs: Date.UTC(2026, 0, 1, 0, 0, idx),
        finished: true,
        status: role === 'user' ? 'handled' : undefined,
        itemCount: 1,
        ...(role === 'user'
          ? {
              userId: 'user-1',
              authorName: 'Alice',
              agentConfigId: 'cfg-1',
              agentRoleId: 'role-1',
              modeId: 'code',
              modelId: 'model-a',
            }
          : {
              userTurnId: `t-${idx}`,
              modelId: 'model-a',
              modelName: 'Model A',
              inputTokens: 100,
              outputTokens: 50,
            }),
      }),
      blocks: [{ type: 'text', text }],
    };
  });

describe('createCanonicalNextHistoryReader', () => {
  it('supports tail cold open, backward loadOlder, and jumpToAnchor in real ConversationView with maxHydratedBytes', async () => {
    const fake = createFakeTransport(makeConversationTurns(100));
    const reader = createCanonicalNextHistoryReader({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      transport: fake.transport,
      maxRows: 64,
      maxBytes: 65_536,
    });
    expect(reader.maxDirectoryPageLimit).toBe(64);

    const view = createConversationViewFromReader(reader, {
      sessionId: SESSION_ID,
      maxHydrated: 10,
      maxHydratedBytes: 4_096,
      tailKeep: 4,
      scheduleIdle: runIdleImmediately,
    });

    await view.ready;
    expect(view.turnCount).toBe(64);
    expect(view.hasMoreOlder).toBe(true);
    expect(view.index(0)?.id).toBe('t-37');
    expect(view.index(view.turnCount - 1)?.id).toBe('t-100');
    expect(view.isHydrated(view.turnCount - 1)).toBe(true);

    // Every directory call stayed bounded; zero full-history scan happened.
    expect(fake.pageCalls.every((call) => call.rows <= 64)).toBe(true);

    // Backward paging prepends older turns using cursor.
    const loaded = await view.loadOlder!();
    expect(loaded).toBe(true);
    expect(view.turnCount).toBe(100);
    expect(view.hasMoreOlder).toBe(false);
    expect(view.index(0)?.id).toBe('t-1');
    expect(fake.pageCalls.some((call) => typeof call.at === 'object' && 'before' in call.at)).toBe(
      true
    );

    // Create a second view starting at tail and jump directly to an unloaded anchor.
    const view2 = createConversationViewFromReader(reader, {
      sessionId: SESSION_ID,
      maxHydrated: 10,
      maxHydratedBytes: 4_096,
      tailKeep: 2,
      scheduleIdle: runIdleImmediately,
    });
    await view2.ready;
    expect(view2.indexOf('t-5')).toBe(-1);

    const jumped = await view2.jumpToAnchor!('t-5');
    expect(jumped).toBe(true);
    expect(view2.indexOf('t-5')).toBeGreaterThanOrEqual(0);
    expect(fake.pageCalls.some((call) => typeof call.at === 'object' && 'anchor' in call.at)).toBe(
      true
    );

    view.dispose();
    view2.dispose();
    // Single shared watch opened across both views and closed after last dispose.
    expect(fake.watchCount).toBe(1);
    expect(fake.watchCloseCount).toBe(1);
  });

  it('preserves and hydrates tool-only and thought-only assistant turns via FieldTarget::Blocks', async () => {
    const fake = createFakeTransport([
      {
        row: makeTurnRow('u-1', 1, 'Run checks', { role: 'user', finished: true, itemCount: 1 }),
        blocks: [{ type: 'text', text: 'Run checks' }],
      },
      {
        row: makeTurnRow('a-tools', 1, '', {
          role: 'assistant',
          userTurnId: 'u-1',
          finished: false,
          // Even when itemCount is 0, toolCallCount > 0 must preserve the turn.
          itemCount: 0,
          toolCallCount: 2,
          thoughtCount: 0,
          hasPendingPermission: true,
        }),
        blocks: [
          { type: 'tool_call', toolCallId: 'tc-1', title: 'Read', status: 'completed' },
          { type: 'tool_call', toolCallId: 'tc-2', title: 'Exec', status: 'pending' },
        ],
      },
      {
        row: makeTurnRow('a-thought', 1, '', {
          role: 'assistant',
          userTurnId: 'u-1',
          finished: false,
          itemCount: 0,
          toolCallCount: 0,
          thoughtCount: 1,
        }),
        blocks: [{ type: 'thought', text: 'Thinking about layout...' }],
      },
    ]);

    const reader = createCanonicalNextHistoryReader({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      transport: fake.transport,
    });
    const view = createConversationViewFromReader(reader, {
      sessionId: SESSION_ID,
      tailKeep: 3,
      scheduleIdle: runIdleImmediately,
    });

    await view.ready;
    expect(view.turnCount).toBe(3);

    const toolRow = view.index(1)!;
    const thoughtRow = view.index(2)!;
    expect(toolRow.id).toBe('a-tools');
    expect(toolRow.finished).toBe(false);
    expect(isEmptyAssistantIndexRow(toolRow)).toBe(false);
    expect(isEmptyAssistantIndexRow(thoughtRow)).toBe(false);

    const hydratedTools = view.turn(1);
    const hydratedThought = view.turn(2);
    expect(hydratedTools?.items).toHaveLength(2);
    expect(hydratedThought?.items).toEqual([{ type: 'thought', text: 'Thinking about layout...' }]);
    expect(fake.rangeCalls.some((c) => c.id === 'a-tools' && c.field.kind === 'blocks')).toBe(true);
    expect(fake.rangeCalls.some((c) => c.id === 'a-thought' && c.field.kind === 'blocks')).toBe(
      true
    );

    view.dispose();
  });

  it('handles streaming append and replaceRow updates without structural reload on replaceRow', async () => {
    const fake = createFakeTransport([
      {
        row: makeTurnRow('u-1', 1, 'Hello', { role: 'user', finished: true }),
        blocks: [{ type: 'text', text: 'Hello' }],
      },
      {
        row: makeTurnRow('a-1', 1, 'Hi', {
          role: 'assistant',
          userTurnId: 'u-1',
          finished: false,
          itemCount: 1,
        }),
        blocks: [{ type: 'text', text: 'Hi' }],
      },
    ]);

    const reader = createCanonicalNextHistoryReader({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      transport: fake.transport,
    });

    const readerEvents: SessionDataChange[] = [];
    const obs = reader.observe((change) => readerEvents.push(change));
    await obs.initialPage;

    const view = createConversationViewFromReader(reader, {
      sessionId: SESSION_ID,
      tailKeep: 4,
      scheduleIdle: runIdleImmediately,
    });
    await view.ready;

    // 1. Streaming replaceRow triggers targeted `{ kind: 'changed', ids }` and bumps version without structureVersion bump.
    const versionBeforeReplace = view.version;
    const structureBeforeReplace = view.structureVersion;
    fake.replaceTurn({
      row: makeTurnRow('a-1', 2, 'Hi there!', {
        role: 'assistant',
        userTurnId: 'u-1',
        finished: true,
        itemCount: 1,
      }),
      blocks: [{ type: 'text', text: 'Hi there!' }],
    });
    await flushMicrotasks(12);

    expect(readerEvents).toContainEqual({ kind: 'changed', ids: ['a-1'] });
    expect(view.version).toBeGreaterThan(versionBeforeReplace);
    expect(view.structureVersion).toBe(structureBeforeReplace);
    expect(view.turn(1)?.items).toEqual([{ type: 'text', text: 'Hi there!' }]);
    expect(view.index(1)?.finished).toBe(true);

    // 2. Streaming append adds new turn via incremental cursor append.
    const pageCallsBeforeAppend = fake.pageCalls.length;
    fake.appendTurn({
      row: makeTurnRow('u-2', 1, 'Next?', { role: 'user', finished: true }),
      blocks: [{ type: 'text', text: 'Next?' }],
    });
    await flushMicrotasks(12);

    expect(view.turnCount).toBe(3);
    expect(view.index(2)?.id).toBe('u-2');
    expect(view.turn(2)?.items).toEqual([{ type: 'text', text: 'Next?' }]);
    // Append only requested the 2-row tail suffix (prev tail + appended row), not the full window.
    expect(fake.pageCalls.slice(pageCallsBeforeAppend).every((call) => call.rows <= 2)).toBe(true);

    // 3. replacePage with identical ordered IDs emits targeted changed ids.
    const versionBeforePage = view.version;
    const structureBeforePage = view.structureVersion;
    fake.emitReplacePage({
      revision: 10,
      items: [
        fake.turns[0]!.row,
        { ...fake.turns[1]!.row, version: 3, body: 'Hi there!!' },
        fake.turns[2]!.row,
      ],
      info: defaultInfo({ before: null, after: null, sync: 'local' }),
    });
    await flushMicrotasks(12);
    expect(readerEvents).toContainEqual({ kind: 'changed', ids: ['a-1'] });
    expect(view.version).toBeGreaterThan(versionBeforePage);
    expect(view.structureVersion).toBe(structureBeforePage);

    // 4. replacePage with changed membership emits structure.
    fake.emitReplacePage({
      revision: 11,
      items: [fake.turns[0]!.row, fake.turns[2]!.row],
      info: defaultInfo({ before: null, after: null, sync: 'local' }),
    });
    await flushMicrotasks(4);
    expect(readerEvents[readerEvents.length - 1]).toEqual({ kind: 'structure' });

    view.dispose();
    obs.unsubscribe();
    expect(fake.watchCloseCount).toBe(1);
  });

  it('routes compareTurnOrder, readSessionFacts, readFieldRange, and readSubagentRun via targeted queries', async () => {
    const longOutput = '0123456789'.repeat(20);
    const fake = createFakeTransport([
      {
        row: makeTurnRow('t-1', 1, 'Start', { role: 'user' }),
        blocks: [{ type: 'text', text: 'Start' }],
      },
      {
        row: makeTurnRow('t-2', 3, 'Middle', {
          role: 'assistant',
          hasSubagentTask: true,
          itemCount: 1,
        }),
        blocks: [
          {
            type: 'subagent_task',
            taskId: 'run-1',
            run: { sessionId: 'child-1', status: 'completed', items: [] },
          },
        ],
        subagentRuns: {
          'child-1:run-1': {
            sessionId: 'child-1',
            status: 'completed',
            items: [{ type: 'text', text: 'Subagent done' }],
          },
        },
        fieldChunks: {
          'block:0:output': longOutput,
        },
      },
    ]);
    fake.setSessionFacts({
      sessionId: SESSION_ID,
      turnCount: 2,
      lastTurnId: 't-2',
      lastUserTurnId: 't-1',
      latestGoal: {
        type: 'goal',
        threadId: 'g-1',
        objective: 'Ship Phase 3B',
        status: 'active',
      },
      latestProposedPlan: {
        key: 'p-1',
        entryId: 't-2',
        turnId: 't-2',
      },
      pendingPermissionIds: ['perm-1'],
      scheduledTaskRefs: [
        {
          turnId: 't-2',
          timestampMs: Date.UTC(2026, 0, 1),
          items: [
            { type: 'tool_call', toolCallId: 'sc-1', title: 'ScheduleWakeup', status: 'completed' },
          ],
        },
      ],
      editedFileCount: 4,
      sync: 'pendingUpload',
      coverage: 'complete',
    });

    const reader = createCanonicalNextHistoryReader({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      transport: fake.transport,
    });

    expect(await reader.compareTurnOrder!('t-1', 't-2')).toBe(-1);
    expect(await reader.compareTurnOrder!('t-2', 't-2')).toBe(0);
    expect(await reader.compareTurnOrder!('t-2', 't-1')).toBe(1);
    expect(await reader.compareTurnOrder!('t-1', 'missing')).toBeNull();

    const facts = await reader.readSessionFacts!();
    expect(facts).toEqual({
      latestGoal: {
        type: 'goal',
        threadId: 'g-1',
        objective: 'Ship Phase 3B',
        status: 'active',
      },
      latestProposedPlan: { key: 'p-1', entryId: 't-2', turnId: 't-2' },
      pendingPermissionIds: ['perm-1'],
      scheduledTaskRefs: [
        {
          turnId: 't-2',
          timestamp: '2026-01-01T00:00:00.000Z',
          items: [
            { type: 'tool_call', toolCallId: 'sc-1', title: 'ScheduleWakeup', status: 'completed' },
          ],
        },
      ],
      editedFileCount: 4,
    });
    expect(reader.getHistorySync()).toEqual({ source: 'streams', phase: 'pending' });

    const slice1 = await reader.readFieldRange!({
      turnId: 't-2',
      field: 'block:0:output',
      offset: 0,
      maxBytes: 50,
    });
    expect(slice1).toEqual({
      turnId: 't-2',
      field: 'block:0:output',
      version: '3',
      startOffset: 0,
      content: longOutput.slice(0, 50),
      nextOffset: 50,
    });
    const slice2 = await reader.readFieldRange!({
      turnId: 't-2',
      field: 'block:0:output',
      offset: slice1!.nextOffset!,
      maxBytes: 200,
      version: slice1!.version,
    });
    expect(slice2?.nextOffset).toBeNull();
    expect(slice2?.content).toBe(longOutput.slice(50));

    expect(await reader.readSubagentRun!('t-2', 'child-1', 'run-1')).toEqual({
      sessionId: 'child-1',
      status: 'completed',
      items: [{ type: 'text', text: 'Subagent done' }],
    });
  });

  it('bounds readTurns concurrency, degrades gracefully on malformed chunks/optional errors, and clamps limits to 128', async () => {
    const turns = makeConversationTurns(20);
    turns[0]!.blocksRaw = '{malformed json';
    turns[0]!.row = makeTurnRow('t-1', 1, 'Fallback body', {
      role: 'assistant',
      itemCount: 1,
      planCount: 1,
      fileDiffCount: 1,
    });
    const fake = createFakeTransport(turns);
    const pendingReleases: (() => void)[] = [];
    fake.setRangeGate(
      () =>
        new Promise<void>((resolve) => {
          pendingReleases.push(resolve);
        })
    );
    fake.setFailOptionalFields(true);

    const reader = createCanonicalNextHistoryReader({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      transport: fake.transport,
      maxRows: 500, // clamped to 128
    });
    expect(reader.maxDirectoryPageLimit).toBe(128);

    await reader.readLatestDirectoryPage!(999);
    expect(fake.pageCalls[0]?.rows).toBe(128);

    const resultsPromise = reader.readTurns!(turns.map((t) => t.row.id));
    let settled = false;
    void resultsPromise.finally(() => {
      settled = true;
    });
    while (!settled) {
      await flushMicrotasks(4);
      while (pendingReleases.length > 0) {
        pendingReleases.shift()!();
      }
      await flushMicrotasks(4);
    }
    const results = await resultsPromise;
    expect(results).toHaveLength(20);
    expect(fake.maxRangeInFlight).toBeLessThanOrEqual(8);
    expect(results[0]).toMatchObject({
      state: 'ready',
      turn: {
        id: 't-1',
        items: [{ type: 'text', text: 'Fallback body' }],
        fileDiff: [],
      },
    });
    // Preserves input order.
    expect(results.map((r) => (r.state === 'ready' ? r.turn.id : null))).toEqual(
      turns.map((t) => t.row.id)
    );
  });

  it('maps sync states including write refusal and poisons reader state on scope/invalidated (Protocol §6.5)', async () => {
    const fake = createFakeTransport(makeConversationTurns(2));
    fake.setSync('failed', 'HTTP 403 write refused');

    const reader = createCanonicalNextHistoryReader({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      transport: fake.transport,
    });
    const syncEvents: string[] = [];
    const unsubSync = reader.subscribeHistorySync(() =>
      syncEvents.push(reader.getHistorySync().phase)
    );

    await reader.readLatestDirectoryPage!(10);
    expect(reader.getHistorySync()).toEqual({
      source: 'streams',
      phase: 'refused',
      httpStatus: 403,
      writeBlocked: true,
    });
    expect(syncEvents).toContain('refused');

    const obsChanges: SessionDataChange[] = [];
    const obs = reader.observe((change) => obsChanges.push(change));
    await obs.initialPage;

    fake.emitInvalidated('grant_revoked');
    expect(reader.isInvalidated()).toBe(true);
    expect(obsChanges).toContainEqual({ kind: 'structure' });
    expect(fake.watchCloseCount).toBe(1);

    // Late pushes after invalidation are ignored.
    const countBeforeLate = obsChanges.length;
    fake.replaceTurn({
      row: makeTurnRow('t-1', 99, 'Late ghost', { role: 'user' }),
      blocks: [{ type: 'text', text: 'Late ghost' }],
    });
    expect(obsChanges).toHaveLength(countBeforeLate);

    // Subsequent reads reject immediately without touching cache or transport.
    await expect(reader.readTurn('t-1')).rejects.toThrow('next_scope_invalidated');
    await expect(reader.readLatestDirectoryPage!(10)).rejects.toThrow('next_scope_invalidated');
    await expect(reader.readSessionFacts!()).rejects.toThrow('next_scope_invalidated');
    await expect(reader.compareTurnOrder!('t-1', 't-2')).rejects.toThrow('next_scope_invalidated');

    unsubSync();
    obs.unsubscribe();
  });

  it('rejects positional methods fail-closed and maps Message/Unavailable row details', async () => {
    const fake = createFakeTransport([
      {
        row: {
          id: 'm-1',
          version: 1,
          body: 'truncated...',
          detail: { kind: 'message', role: 'assistant', turnId: 'u-0', truncated: true },
        },
        fieldChunks: { body: 'full message body' },
      },
      {
        row: {
          id: 'x-1',
          version: 1,
          body: '',
          detail: { kind: 'unavailable' },
        },
      },
    ]);

    const reader = createCanonicalNextHistoryReader({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      transport: fake.transport,
    });

    await expect(reader.count()).rejects.toThrow('remote_session_command_unsupported:count');
    await expect(reader.readAt(0)).rejects.toThrow('remote_session_command_unsupported:readAt');
    await expect(reader.readRange(0, 1)).rejects.toThrow(
      'remote_session_command_unsupported:readRange'
    );
    await expect(reader.readDirectory(0, 1)).rejects.toThrow(
      'remote_session_command_unsupported:readDirectory'
    );
    await expect(reader.readAll()).rejects.toThrow('remote_session_command_unsupported:readAll');
    await expect(reader.readTurnOutput('u-0')).rejects.toThrow(
      'remote_session_command_unsupported:readTurnOutput'
    );

    const page = await reader.readLatestDirectoryPage!(10);
    expect(page.rows[0]).toMatchObject({
      state: 'ready',
      turnId: 'm-1',
      scalars: { id: 'm-1', role: 'assistant', userTurnId: 'u-0' },
      itemCount: 1,
    });
    expect(page.rows[1]).toMatchObject({
      state: 'unavailable',
      turnId: 'x-1',
      reason: 'incomplete',
    });
    expect(await reader.readTurn('x-1')).toEqual({ state: 'unavailable', reason: 'incomplete' });
    expect(await reader.readTurn('m-1')).toMatchObject({
      state: 'ready',
      turn: {
        id: 'm-1',
        items: [{ type: 'text', text: 'full message body' }],
      },
    });
  });

  it('defaults cold watchHistory to 24 rows, normalizes canonical wire blocks/plan/fileDiffs, and bounds total concurrent RPCs', async () => {
    const turns = makeConversationTurns(40);
    turns[39] = {
      row: makeTurnRow('t-40', 2, 'wire body', {
        role: 'assistant',
        timestampMs: Date.UTC(2026, 0, 2),
        itemCount: 4,
        toolCallCount: 1,
        thoughtCount: 1,
        planCount: 1,
        fileDiffCount: 1,
      }),
      blocks: [
        { index: 0, kind: 'markdown', text: 'Hello canonical' },
        { index: 1, kind: 'thought', text: 'Reasoning...' },
        {
          index: 2,
          kind: 'toolCall',
          id: 'tc-wire-1',
          title: 'Read file',
          status: 'completed',
          toolKind: 'read',
        },
        {
          index: 3,
          kind: 'media',
          mediaKind: 'file',
          name: 'steer-note.txt',
          mimeType: 'text/plain',
          sizeBytes: 42,
        },
      ],
      plan: undefined,
      fileDiffs: [{ path: 'src/app.ts', additions: 7, deletions: 2, status: 'modified' }],
    };
    const fake = createFakeTransport(turns);
    const observedWatchRows: number[] = [];
    let totalInFlight = 0;
    let maxTotalInFlight = 0;
    const pendingAnchorReleases: (() => void)[] = [];
    const baseTransport = fake.transport;
    const wrappedTransport: CanonicalHistoryTransport = {
      ...baseTransport,
      watchHistory(params, onEvent) {
        observedWatchRows.push(params.rows);
        return baseTransport.watchHistory(params, onEvent);
      },
      async readHistoryPage(params) {
        totalInFlight += 1;
        maxTotalInFlight = Math.max(maxTotalInFlight, totalInFlight);
        try {
          if (typeof params.at === 'object' && 'anchor' in params.at) {
            await new Promise<void>((resolve) => {
              pendingAnchorReleases.push(resolve);
            });
          }
          return await baseTransport.readHistoryPage(params);
        } finally {
          totalInFlight -= 1;
        }
      },
      async readRange(params) {
        totalInFlight += 1;
        maxTotalInFlight = Math.max(maxTotalInFlight, totalInFlight);
        try {
          if (params.id === 't-40' && params.field.kind === 'plan') {
            return {
              scopeId: 1,
              id: params.id,
              version: params.version,
              start: params.start,
              data: JSON.stringify({ plan: [{ content: 'Step 1', status: 'in_progress' }] }),
              next: null,
            };
          }
          return await baseTransport.readRange(params);
        } finally {
          totalInFlight -= 1;
        }
      },
    };

    const reader = createCanonicalNextHistoryReader({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      transport: wrappedTransport,
    });
    expect(reader.maxDirectoryPageLimit).toBe(128);

    const obs = reader.observe(() => {});
    const initial = await obs.initialPage!;
    expect(observedWatchRows).toEqual([24]);
    expect(initial.rows).toHaveLength(24);
    expect(initial.rows[0]?.turnId).toBe('t-17');
    expect(initial.rows[23]?.turnId).toBe('t-40');

    const hydrated = await reader.readTurn('t-40');
    expect(hydrated).toMatchObject({
      state: 'ready',
      turn: {
        id: 't-40',
        items: [
          { type: 'text', text: 'Hello canonical' },
          { type: 'thought', text: 'Reasoning...' },
          {
            type: 'tool_call',
            toolCallId: 'tc-wire-1',
            title: 'Read file',
            status: 'completed',
            kind: 'read',
          },
          {
            type: 'file',
            fileName: 'steer-note.txt',
            mimeType: 'text/plain',
            sizeBytes: 42,
            transport: 'r2',
          },
        ],
        plan: [{ content: 'Step 1', status: 'in_progress' }],
        fileDiff: [{ filePath: 'src/app.ts', add: 7, del: 2, status: 'modified' }],
      },
    });

    // Fire 16 uncached concurrent readTurn calls + duplicate IDs: total in-flight RPCs must stay <= 8.
    const uncachedIds = Array.from({ length: 16 }, (_, i) => `t-${i + 1}`);
    const batchPromise = Promise.all([
      ...uncachedIds.map((id) => reader.readTurn(id)),
      reader.readTurn('t-1'),
      reader.readTurn('t-1'),
    ]);
    let batchDone = false;
    void batchPromise.finally(() => {
      batchDone = true;
    });
    while (!batchDone) {
      await flushMicrotasks(4);
      while (pendingAnchorReleases.length > 0) {
        pendingAnchorReleases.shift()!();
      }
      await flushMicrotasks(4);
    }
    const batchResults = await batchPromise;
    expect(batchResults).toHaveLength(18);
    expect(maxTotalInFlight).toBeLessThanOrEqual(8);
    expect(
      fake.pageCalls.filter(
        (c) => typeof c.at === 'object' && 'anchor' in c.at && c.at.anchor === 't-1'
      )
    ).toHaveLength(1);

    obs.unsubscribe();
    reader.dispose();
  });

  it('updates cached opaque FNV row versions when a newer hash is numerically smaller and retries once on stale range read', async () => {
    const HIGH_HASH = 3_900_000_001;
    const LOW_HASH = 1_100_000_002;
    const FINAL_HASH = 420_000_003;

    const initialRow: NextMessageRow = {
      id: 'a-hold',
      version: HIGH_HASH,
      body: 'Hold started.',
      detail: {
        kind: 'turn',
        role: 'assistant',
        finished: false,
        itemCount: 1,
        planCount: 0,
        toolCallCount: 0,
        thoughtCount: 0,
        fileDiffCount: 0,
        fileDiffAdd: 0,
        fileDiffDel: 0,
      },
    };
    const updatedRow: NextMessageRow = {
      id: 'a-hold',
      version: LOW_HASH,
      body: 'Hold started. Hold released: tok-1',
      detail: {
        kind: 'turn',
        role: 'assistant',
        finished: true,
        itemCount: 1,
        planCount: 0,
        toolCallCount: 0,
        thoughtCount: 0,
        fileDiffCount: 0,
        fileDiffAdd: 0,
        fileDiffDel: 0,
      },
    };
    const finalRow: NextMessageRow = {
      ...updatedRow,
      version: FINAL_HASH,
      body: 'Hold started. Hold released: tok-final',
    };

    let currentServerRow = initialRow;
    let watchEmit: ((event: NextHistoryWatchEvent) => void) | null = null;
    const requestedVersions: number[] = [];

    const transport: CanonicalHistoryTransport = {
      async watchHistory(_params, onEvent) {
        watchEmit = onEvent;
        onEvent({
          kind: 'snapshot',
          page: {
            revision: 1,
            items: [currentServerRow],
            info: {
              before: null,
              after: null,
              consistency: 'live',
              coverage: 'complete',
              sync: 'local',
            },
          },
        });
        return { close() {} };
      },
      async readHistoryPage() {
        return {
          revision: 3,
          items: [currentServerRow],
          info: {
            before: null,
            after: null,
            consistency: 'live',
            coverage: 'complete',
            sync: 'local',
          },
        };
      },
      async readRange(params) {
        requestedVersions.push(params.version);
        if (params.version !== currentServerRow.version) {
          throw Object.assign(new Error('stale'), { code: 'stale' });
        }
        return {
          scopeId: 1,
          id: params.id,
          version: params.version,
          start: 0,
          data: JSON.stringify([{ kind: 'markdown', index: 0, text: currentServerRow.body }]),
          next: null,
        };
      },
      async readTurnOrder() {
        return 'equal';
      },
      async readSessionFacts() {
        return null;
      },
    };

    const reader = createCanonicalNextHistoryReader({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      transport,
    });
    const obs = reader.observe(() => {});
    await obs.initialPage;

    // 1. Live replacePage transitions row.version from HIGH_HASH -> LOW_HASH (numerically smaller).
    currentServerRow = updatedRow;
    watchEmit!({
      kind: 'replacePage',
      page: {
        revision: 2,
        items: [updatedRow],
        info: {
          before: null,
          after: null,
          consistency: 'live',
          coverage: 'complete',
          sync: 'local',
        },
      },
    });
    const firstHydrate = await reader.readTurn('a-hold');
    expect(requestedVersions).toEqual([LOW_HASH]);
    expect(firstHydrate).toMatchObject({
      state: 'ready',
      turn: {
        id: 'a-hold',
        finished: true,
        items: [{ type: 'text', text: 'Hold started. Hold released: tok-1' }],
      },
    });

    // 2. Concurrent write advances server to FINAL_HASH before readRange lands:
    // reader retries once after evicting stale cached header and hydrates tok-final.
    currentServerRow = finalRow;
    const secondHydrate = await reader.readTurn('a-hold');
    expect(requestedVersions).toEqual([LOW_HASH, LOW_HASH, FINAL_HASH]);
    expect(secondHydrate).toMatchObject({
      state: 'ready',
      turn: {
        id: 'a-hold',
        items: [{ type: 'text', text: 'Hold started. Hold released: tok-final' }],
      },
    });

    obs.unsubscribe();
    reader.dispose();
  });

  it('restores full stable UI parity from Rust canonical wire shapes (permissions, tool details, image_group IDs, subagent runs, unknown blocks, all token counters, non-human authors, and >256 KiB blocks)', async () => {
    const largeToolStdout = 'L'.repeat(280_000);
    const turns: SyntheticTurn[] = [
      {
        row: makeTurnRow('u-bot-1', 11, 'Automated review request', {
          role: 'user',
          timestampMs: Date.UTC(2026, 1, 1, 12, 0, 0),
          authorKind: 'external',
          authorName: 'Dependabot',
          hasTurnMetadata: true,
          itemCount: 1,
        }),
        blocks: [
          {
            index: 0,
            kind: 'markdown',
            text: 'Review @src/app.ts',
            spans: [{ start: 7, end: 18, kind: 'file', path: 'src/app.ts' }],
          },
        ],
        fieldChunks: {
          userInput: JSON.stringify({
            prompt: 'Review @src/app.ts',
            author: {
              v: 1,
              kind: 'external',
              source: 'github',
              label: 'Dependabot',
              eventType: 'pull_request',
            },
            inputConfig: {
              cliType: 'builtin',
              agentType: 'claude',
              mcpServerIds: ['mcp-1'],
            },
          }),
        },
      },
      {
        row: makeTurnRow('a-parity-1', 22, 'Running tool', {
          role: 'assistant',
          userTurnId: 'u-bot-1',
          timestampMs: Date.UTC(2026, 1, 1, 12, 0, 5),
          authorKind: 'agent',
          authorName: 'Reviewer Agent',
          hasTurnMetadata: true,
          hasPendingPermission: true,
          hasSubagentTask: true,
          modelId: 'claude-opus-4-6',
          modelName: 'Claude Opus 4.6',
          inputTokens: 1200,
          outputTokens: 350,
          cacheReadInputTokens: 900,
          cacheCreationInputTokens: 180,
          reasoningOutputTokens: 140,
          itemCount: 8,
          toolCallCount: 1,
          fileDiffCount: 1,
          fileDiffAdd: 12,
          fileDiffDel: 3,
        }),
        blocks: [
          {
            index: 0,
            kind: 'markdown',
            text: 'Checking build',
            messagePhase: 'commentary',
          },
          {
            index: 1,
            kind: 'toolCall',
            id: 'tc-perm-1',
            title: 'Run cargo test',
            status: 'pending',
            toolKind: 'execute',
            toolName: 'Bash',
            activityKind: 'codex_retry',
            startedAtMs: 1700000000200,
            endedAtMs: 1700000000900,
            rawInput: { command: 'cargo test' },
            rawOutput: { exitCode: 0, stdout: largeToolStdout },
            locations: [{ path: 'src/main.rs', line: 42 }],
            content: [
              { type: 'terminal_command', command: 'cargo', args: ['test'] },
              { type: 'terminal_output', output: 'ok', exitStatus: { exitCode: 0 } },
              { type: 'diff', path: 'src/main.rs', oldText: 'a', newText: 'b' },
            ],
            permissionRequest: {
              requestId: 'req-approve-1',
              options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
              _meta: { source: 'acp' },
            },
          },
          {
            index: 2,
            kind: 'permission',
            id: 'req-standalone-2',
            status: 'pending',
            title: 'Confirm deploy',
            toolKind: 'execute',
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
          },
          {
            index: 3,
            kind: 'image_group',
            images: [
              {
                imageId: 'img-real-1',
                fileName: 'before.png',
                mimeType: 'image/png',
                sizeBytes: 1024,
                width: 800,
                height: 600,
              },
              {
                imageId: 'img-real-2',
                fileName: 'after.png',
                mimeType: 'image/png',
                sizeBytes: 2048,
                width: 800,
                height: 600,
              },
            ],
          },
          {
            index: 4,
            kind: 'plan',
            entries: [{ content: 'Run tests', priority: 'high', status: 'in_progress' }],
          },
          {
            index: 5,
            kind: 'system_notice',
            name: 'chat_failed',
            meta: { reason: 'rate_limit', retryable: true },
          },
          {
            index: 6,
            kind: 'subagent_task',
            taskId: 'task-42',
            status: 'completed',
            title: 'Audit diff',
            sessionId: 's-child-42',
            actor: 'reviewer',
            summary: 'All clean',
            run: {
              sessionId: 's-child-42',
              snapshot: { status: 'completed' },
              progress: { completedSteps: 2 },
              items: [{ type: 'text', text: 'Subagent detail' }],
            },
          },
          {
            index: 7,
            kind: 'future_widget_v9',
            block: {
              type: 'future_widget_v9',
              widgetId: 'w-99',
              label: 'Preserved future block',
            },
          },
        ],
        fileDiffs: [
          {
            filePath: 'src/main.rs',
            path: 'src/main.rs',
            add: 12,
            additions: 12,
            del: 3,
            deletions: 3,
            status: 'modified',
          },
        ],
        fieldChunks: {
          userInput: JSON.stringify({
            prompt: null,
            author: {
              v: 1,
              kind: 'agent',
              sessionId: 's-parent',
              turnId: 't-origin',
              name: 'Reviewer Agent',
              brandId: 'claude',
            },
          }),
        },
        subagentRuns: {
          's-child-42:task-42': {
            sessionId: 's-child-42',
            snapshot: { status: 'completed' },
            progress: { completedSteps: 2 },
            items: [{ type: 'text', text: 'X'.repeat(90_000) }],
          },
        },
      },
    ];

    const fake = createFakeTransport(turns);
    const reader = createCanonicalNextHistoryReader({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      transport: fake.transport,
    });
    const obs = reader.observe(() => {});
    await obs.initialPage;

    const userRead = await reader.readTurn('u-bot-1');
    expect(userRead.state).toBe('ready');
    if (userRead.state !== 'ready') throw new Error('expected ready user turn');
    expect(userRead.turn.author).toEqual({
      v: 1,
      kind: 'external',
      source: 'github',
      label: 'Dependabot',
      eventType: 'pull_request',
    });
    expect(userRead.turn.inputConfig).toMatchObject({
      cliType: 'builtin',
      agentType: 'claude',
      mcpServerIds: ['mcp-1'],
    });
    expect(userRead.turn.items?.[0]).toEqual({
      type: 'text',
      text: 'Review @src/app.ts',
      spans: [{ start: 7, end: 18, kind: 'file', path: 'src/app.ts' }],
    });

    const asstRead = await reader.readTurn('a-parity-1');
    expect(asstRead.state).toBe('ready');
    if (asstRead.state !== 'ready') throw new Error('expected ready assistant turn');
    const turn = asstRead.turn;

    // 1. All 5 token counters preserved (cache + reasoning no longer hardcoded to 0).
    expect(turn.tokenUsage).toEqual({
      inputTokens: 1200,
      outputTokens: 350,
      cacheReadInputTokens: 900,
      cacheCreationInputTokens: 180,
      reasoningOutputTokens: 140,
    });

    // 2. Non-human agent author restored on assistant turn.
    expect(turn.author).toEqual({
      v: 1,
      kind: 'agent',
      sessionId: 's-parent',
      turnId: 't-origin',
      name: 'Reviewer Agent',
      brandId: 'claude',
    });

    // 3. Pending permissions visible through real UI findPendingPermissions (both tool_call and standalone).
    const pendingPermissions = findPendingPermissions([turn] as never);
    expect(pendingPermissions.map((p) => p.permission.requestId)).toEqual([
      'req-approve-1',
      'req-standalone-2',
    ]);

    // 4. Rich tool call details survived multi-chunk hydration (>256 KiB JSON).
    const items = turn.items ?? [];
    expect(items).toHaveLength(8);
    expect(items[0]).toEqual({
      type: 'text',
      text: 'Checking build',
      messagePhase: 'commentary',
    });
    expect(items[1]).toMatchObject({
      type: 'tool_call',
      toolCallId: 'tc-perm-1',
      title: 'Run cargo test',
      kind: 'execute',
      status: 'pending',
      toolName: 'Bash',
      activityKind: 'codex_retry',
      rawInput: { command: 'cargo test' },
      locations: [{ path: 'src/main.rs', line: 42 }],
      permissionRequest: { requestId: 'req-approve-1' },
    });
    expect(((items[1] as { rawOutput?: { stdout?: string } }).rawOutput?.stdout ?? '').length).toBe(
      280_000
    );

    // 5. image_group preserved with distinct real imageIds & dimensions, passing isMessageContent.
    expect(isMessageContent(items[3])).toBe(true);
    expect(items[3]).toEqual({
      type: 'image_group',
      images: [
        {
          imageId: 'img-real-1',
          fileName: 'before.png',
          mimeType: 'image/png',
          sizeBytes: 1024,
          width: 800,
          height: 600,
        },
        {
          imageId: 'img-real-2',
          fileName: 'after.png',
          mimeType: 'image/png',
          sizeBytes: 2048,
          width: 800,
          height: 600,
        },
      ],
    });

    // 6. Inline plan, system_notice.meta, subagent_task (with sessionId + run), and unknown block preserved.
    expect(isMessageContent(items[4])).toBe(true);
    expect(items[4]).toEqual({
      type: 'plan',
      entries: [{ content: 'Run tests', priority: 'high', status: 'in_progress' }],
    });
    expect(isMessageContent(items[5])).toBe(true);
    expect(items[5]).toEqual({
      type: 'system_notice',
      name: 'chat_failed',
      meta: { reason: 'rate_limit', retryable: true },
    });
    expect(isMessageContent(items[6])).toBe(true);
    expect(items[6]).toMatchObject({
      type: 'subagent_task',
      taskId: 'task-42',
      sessionId: 's-child-42',
      actor: 'reviewer',
      summary: 'All clean',
      run: {
        sessionId: 's-child-42',
        snapshot: { status: 'completed' },
        items: [{ type: 'text', text: 'Subagent detail' }],
      },
    });
    expect(items[7]).toEqual({
      type: 'future_widget_v9',
      widgetId: 'w-99',
      label: 'Preserved future block',
    });

    // 7. fileDiff restored cleanly without duplicate alias keys.
    expect(turn.fileDiff).toEqual([
      { filePath: 'src/main.rs', add: 12, del: 3, status: 'modified' },
    ]);

    // 8. Multi-chunk readSubagentRun (>64 KiB) assembles intact.
    const fullRun = await reader.readSubagentRun!('a-parity-1', 's-child-42', 'task-42');
    expect(fullRun?.sessionId).toBe('s-child-42');
    expect(((fullRun?.items?.[0] as { text?: string } | undefined)?.text ?? '').length).toBe(
      90_000
    );

    obs.unsubscribe();
    reader.dispose();
  });

  it('prevents stale readHistoryPage from downgrading live watch rows, emits structure for unseen replaceRow, and reconnects after post-snapshot close', async () => {
    vi.useFakeTimers();
    try {
      const streamingRow = makeTurnRow('a-2', 100, 'Hel', {
        role: 'assistant',
        finished: false,
      });
      const finishedRow = makeTurnRow('a-2', 200, 'Hello world', {
        role: 'assistant',
        finished: true,
        endedAtMs: 5_000,
      });
      const unseenRow = makeTurnRow('a-3', 300, 'Brand new', {
        role: 'assistant',
        finished: false,
      });

      let watchCalls = 0;
      const emitters: ((event: NextHistoryWatchEvent) => void)[] = [];
      let resolveStalePage: ((page: NextHistoryPage) => void) | null = null;
      let readPageCalls = 0;

      const transport: CanonicalHistoryTransport = {
        watchHistory: async (_params, onEvent) => {
          watchCalls += 1;
          emitters.push(onEvent);
          const idx = watchCalls;
          queueMicrotask(() => {
            onEvent({
              kind: 'snapshot',
              page: {
                revision: idx * 10,
                items: idx === 1 ? [streamingRow] : [finishedRow, unseenRow],
                info: defaultInfo({ sync: 'local' }),
              },
            });
          });
          return { close: () => {} };
        },
        readHistoryPage: async () => {
          readPageCalls += 1;
          if (readPageCalls === 1) {
            return await new Promise<NextHistoryPage>((resolve) => {
              resolveStalePage = resolve;
            });
          }
          return {
            revision: 99,
            items: [finishedRow],
            info: defaultInfo({ sync: 'local' }),
          };
        },
        readRange: async ({ id, version }) => ({
          scopeId: 1,
          id,
          version,
          start: { offset: 0 },
          data: JSON.stringify([{ type: 'text', text: 'Hello world' }]),
          next: null,
        }),
        readTurnOrder: async () => 'before',
        readSessionFacts: async () => null,
      };

      const reader = createCanonicalNextHistoryReader({
        workspaceId: WORKSPACE_ID,
        sessionId: SESSION_ID,
        transport,
      });
      const changes: SessionDataChange[] = [];
      const obs = reader.observe((change) => changes.push(change));
      await obs.initialPage;

      // Start an in-flight readLatestDirectoryPage while a-2 is still streaming.
      const stalePagePromise = reader.readLatestDirectoryPage!(2);
      await Promise.resolve();

      // Live watch delivers finished: true before the stale RPC resolves.
      emitters[0]!({ kind: 'replaceRow', revision: 11, row: finishedRow });

      // Stale RPC finally resolves with finished: false — must NOT downgrade returned row or rowCache.
      resolveStalePage!({
        revision: 10,
        items: [streamingRow],
        info: defaultInfo({ sync: 'local' }),
      });
      const stalePageResult = await stalePagePromise;
      expect(stalePageResult.rows[0]?.scalars?.finished).toBe(true);
      expect(stalePageResult.rows[0]?.scalars?.endedAt).toBe(5_000);

      const hydrated = await reader.readTurn('a-2');
      expect(hydrated.state).toBe('ready');
      if (hydrated.state === 'ready') {
        expect(hydrated.turn.finished).toBe(true);
      }

      // Unseen replaceRow must emit structure so ConversationView does not drop it.
      changes.length = 0;
      emitters[0]!({ kind: 'replaceRow', revision: 12, row: unseenRow });
      expect(changes).toEqual([{ kind: 'structure', ids: ['a-3'] }]);

      // Post-snapshot close must schedule a reconnect and emit structure on fresh snapshot.
      changes.length = 0;
      emitters[0]!({ kind: 'closed', reason: 'transient_drop' });
      await vi.advanceTimersByTimeAsync(250);
      await Promise.resolve();
      await Promise.resolve();
      expect(watchCalls).toBe(2);
      expect(changes).toContainEqual({ kind: 'structure' });

      obs.unsubscribe();
      reader.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('omits tokenUsage when any required counter is missing instead of fabricating zeroes', async () => {
    const fake = createFakeTransport([
      {
        row: makeTurnRow('a-partial-tokens', 1, 'Done', {
          role: 'assistant',
          inputTokens: 400,
          outputTokens: 150,
        }),
        blocks: [{ index: 0, kind: 'markdown', text: 'Done' }],
      },
      {
        row: makeTurnRow('a-full-tokens', 2, 'Complete', {
          role: 'assistant',
          inputTokens: 400,
          outputTokens: 150,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          reasoningOutputTokens: 0,
        }),
        blocks: [{ index: 0, kind: 'markdown', text: 'Complete' }],
      },
    ]);
    const reader = createCanonicalNextHistoryReader({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      transport: fake.transport,
    });
    const obs = reader.observe(() => {});
    await obs.initialPage;

    const partial = await reader.readTurn('a-partial-tokens');
    expect(partial.state).toBe('ready');
    if (partial.state !== 'ready') throw new Error('expected ready partial turn');
    expect(partial.turn.tokenUsage).toBeUndefined();

    const full = await reader.readTurn('a-full-tokens');
    expect(full.state).toBe('ready');
    if (full.state !== 'ready') throw new Error('expected ready full turn');
    expect(full.turn.tokenUsage).toEqual({
      inputTokens: 400,
      outputTokens: 150,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      reasoningOutputTokens: 0,
    });

    obs.unsubscribe();
    reader.dispose();
  });

  it('recovers from stale watch close during loadOlder pagination without losing pages or duplicating rows', async () => {
    vi.useFakeTimers();
    try {
      const turns = Array.from({ length: 10 }, (_, idx) => ({
        row: makeTurnRow(`t-${idx + 1}`, idx + 1, `msg ${idx + 1}`, {
          role: (idx % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
        }),
        blocks: [{ index: 0, kind: 'markdown', text: `msg ${idx + 1}` }],
      }));
      const fake = createFakeTransport(turns);
      const emitters: ((event: NextHistoryWatchEvent) => void)[] = [];
      let watchCalls = 0;
      const transport: CanonicalHistoryTransport = {
        ...fake.transport,
        async watchHistory(params, onEvent) {
          watchCalls += 1;
          emitters.push(onEvent);
          const page = await fake.transport.readHistoryPage({
            workspaceId: params.workspaceId,
            sessionId: params.sessionId,
            projection: params.projection,
            at: 'tail',
            rows: params.rows,
            bytes: params.bytes,
          });
          queueMicrotask(() => onEvent({ kind: 'snapshot', page }));
          return { close: () => {} };
        },
      };

      const reader = createCanonicalNextHistoryReader({
        workspaceId: WORKSPACE_ID,
        sessionId: SESSION_ID,
        transport,
        initialWatchRows: 4,
        maxRows: 4,
      });
      const view = createConversationViewFromReader(reader, { sessionId: SESSION_ID });
      const viewIds = () =>
        Array.from({ length: view.turnCount }, (_, i) => view.index(i)?.id ?? '');
      await vi.waitFor(() => {
        expect(viewIds()).toEqual(['t-7', 't-8', 't-9', 't-10']);
      });

      // Start paginating older messages while watch emits closed(stale) and t-11 arrives.
      let releaseOlder!: () => void;
      const olderGate = new Promise<void>((resolve) => {
        releaseOlder = resolve;
      });
      const origRead = transport.readHistoryPage.bind(transport);
      transport.readHistoryPage = async (params) => {
        if (typeof params.at === 'object' && 'before' in params.at) {
          await olderGate;
        }
        return await origRead(params);
      };

      const olderPromise = view.loadOlder!();
      fake.turns.push({
        row: makeTurnRow('t-11', 11, 'msg 11 missed', { role: 'user' }),
        blocks: [{ index: 0, kind: 'markdown', text: 'msg 11 missed' }],
      });
      emitters[0]!({ kind: 'closed', reason: 'stale' });
      releaseOlder();
      await olderPromise;

      await vi.advanceTimersByTimeAsync(250);
      await vi.waitFor(() => {
        expect(watchCalls).toBe(2);
        const ids = viewIds();
        expect(ids).toContain('t-11');
        expect(new Set(ids).size).toBe(ids.length);
        // Preserves loaded older turns once refreshed.
        expect(ids).toContain('t-3');
      });

      view.dispose();
      reader.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers from stale watch close right as a new message arrives without losing or duplicating it', async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeTransport([
        {
          row: makeTurnRow('t-1', 1, 'msg 1', { role: 'user' }),
          blocks: [{ index: 0, kind: 'markdown', text: 'msg 1' }],
        },
        {
          row: makeTurnRow('t-2', 2, 'msg 2', { role: 'assistant' }),
          blocks: [{ index: 0, kind: 'markdown', text: 'msg 2' }],
        },
      ]);
      const emitters: ((event: NextHistoryWatchEvent) => void)[] = [];
      let watchCalls = 0;
      const transport: CanonicalHistoryTransport = {
        ...fake.transport,
        async watchHistory(params, onEvent) {
          watchCalls += 1;
          emitters.push(onEvent);
          const page = await fake.transport.readHistoryPage({
            workspaceId: params.workspaceId,
            sessionId: params.sessionId,
            projection: params.projection,
            at: 'tail',
            rows: params.rows,
            bytes: params.bytes,
          });
          queueMicrotask(() => onEvent({ kind: 'snapshot', page }));
          return { close: () => {} };
        },
      };

      const reader = createCanonicalNextHistoryReader({
        workspaceId: WORKSPACE_ID,
        sessionId: SESSION_ID,
        transport,
      });
      const view = createConversationViewFromReader(reader, { sessionId: SESSION_ID });
      const viewIds = () =>
        Array.from({ length: view.turnCount }, (_, i) => view.index(i)?.id ?? '');
      await vi.waitFor(() => {
        expect(viewIds()).toEqual(['t-1', 't-2']);
      });

      fake.turns.push({
        row: makeTurnRow('t-3', 3, 'arrived during stale', { role: 'assistant' }),
        blocks: [{ index: 0, kind: 'markdown', text: 'arrived during stale' }],
      });
      emitters[0]!({ kind: 'closed', reason: 'stale' });

      await vi.advanceTimersByTimeAsync(250);
      await vi.waitFor(() => {
        expect(watchCalls).toBe(2);
        expect(viewIds()).toEqual(['t-1', 't-2', 't-3']);
      });

      view.dispose();
      reader.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers from consecutive stale errors and simultaneous disconnect/stale close, catching up missed turns', async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeTransport([
        {
          row: makeTurnRow('t-1', 1, 'hello', { role: 'user' }),
          blocks: [{ index: 0, kind: 'markdown', text: 'hello' }],
        },
      ]);
      const emitters: ((event: NextHistoryWatchEvent) => void)[] = [];
      let watchCalls = 0;
      const transport: CanonicalHistoryTransport = {
        ...fake.transport,
        async watchHistory(params, onEvent) {
          watchCalls += 1;
          const callNo = watchCalls;
          emitters.push(onEvent);
          if (callNo === 2) {
            throw Object.assign(new Error('stale'), { code: 'stale' });
          }
          const page = await fake.transport.readHistoryPage({
            workspaceId: params.workspaceId,
            sessionId: params.sessionId,
            projection: params.projection,
            at: 'tail',
            rows: params.rows,
            bytes: params.bytes,
          });
          queueMicrotask(() => onEvent({ kind: 'snapshot', page }));
          return { close: () => {} };
        },
      };

      const reader = createCanonicalNextHistoryReader({
        workspaceId: WORKSPACE_ID,
        sessionId: SESSION_ID,
        transport,
      });
      const changes: SessionDataChange[] = [];
      const obs = reader.observe((c) => changes.push(c));
      await obs.initialPage;
      expect(watchCalls).toBe(1);

      // Simultaneous stale + disconnect closes on watch #1 while t-2 arrives.
      fake.turns.push({
        row: makeTurnRow('t-2', 2, 'missed during stale', { role: 'assistant' }),
        blocks: [{ index: 0, kind: 'markdown', text: 'missed during stale' }],
      });
      emitters[0]!({ kind: 'closed', reason: 'stale' });
      emitters[0]!({ kind: 'closed', reason: 'disconnected' });

      // Watch #2 rejects with stale; reader backs off and opens watch #3.
      await vi.advanceTimersByTimeAsync(250);
      expect(watchCalls).toBe(2);

      // Watch #3 succeeds and catches up t-2 without duplicates.
      fake.turns.push({
        row: makeTurnRow('t-3', 3, 'missed during retry', { role: 'user' }),
        blocks: [{ index: 0, kind: 'markdown', text: 'missed during retry' }],
      });
      await vi.advanceTimersByTimeAsync(450);
      expect(watchCalls).toBe(3);
      expect(changes).toContainEqual({ kind: 'structure' });
      const latest = await reader.readLatestDirectoryPage!(10);
      expect(latest.rows.map((r) => r.turnId)).toEqual(['t-1', 't-2', 't-3']);

      obs.unsubscribe();
      reader.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('permanently stops and does not reconnect on unauthorized close or rejected watch open', async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeTransport([
        {
          row: makeTurnRow('t-1', 1, 'initial', { role: 'user' }),
          blocks: [{ index: 0, kind: 'markdown', text: 'initial' }],
        },
      ]);
      const emitters: ((event: NextHistoryWatchEvent) => void)[] = [];
      let watchCalls = 0;
      const transport: CanonicalHistoryTransport = {
        ...fake.transport,
        async watchHistory(params, onEvent) {
          watchCalls += 1;
          emitters.push(onEvent);
          const page = await fake.transport.readHistoryPage({
            workspaceId: params.workspaceId,
            sessionId: params.sessionId,
            projection: params.projection,
            at: 'tail',
            rows: params.rows,
            bytes: params.bytes,
          });
          queueMicrotask(() => onEvent({ kind: 'snapshot', page }));
          return { close: () => {} };
        },
      };

      const reader = createCanonicalNextHistoryReader({
        workspaceId: WORKSPACE_ID,
        sessionId: SESSION_ID,
        transport,
      });
      const obs = reader.observe(() => {});
      await obs.initialPage;
      expect(watchCalls).toBe(1);

      emitters[0]!({ kind: 'closed', reason: 'unauthorized' });
      expect(reader.isInvalidated()).toBe(true);

      await vi.advanceTimersByTimeAsync(10_000);
      expect(watchCalls).toBe(1);

      obs.unsubscribe();
      reader.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('permanently stops when reconnect watchHistory rejects with unauthorized', async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeTransport([
        {
          row: makeTurnRow('t-1', 1, 'initial', { role: 'user' }),
          blocks: [{ index: 0, kind: 'markdown', text: 'initial' }],
        },
      ]);
      const emitters: ((event: NextHistoryWatchEvent) => void)[] = [];
      let watchCalls = 0;
      const transport: CanonicalHistoryTransport = {
        ...fake.transport,
        async watchHistory(params, onEvent) {
          watchCalls += 1;
          emitters.push(onEvent);
          if (watchCalls === 2) {
            throw Object.assign(new Error('unauthorized'), { code: 'unauthorized' });
          }
          const page = await fake.transport.readHistoryPage({
            workspaceId: params.workspaceId,
            sessionId: params.sessionId,
            projection: params.projection,
            at: 'tail',
            rows: params.rows,
            bytes: params.bytes,
          });
          queueMicrotask(() => onEvent({ kind: 'snapshot', page }));
          return { close: () => {} };
        },
      };

      const reader = createCanonicalNextHistoryReader({
        workspaceId: WORKSPACE_ID,
        sessionId: SESSION_ID,
        transport,
      });
      const obs = reader.observe(() => {});
      await obs.initialPage;
      expect(watchCalls).toBe(1);

      emitters[0]!({ kind: 'closed', reason: 'stale' });
      await vi.advanceTimersByTimeAsync(250);
      expect(watchCalls).toBe(2);
      expect(reader.isInvalidated()).toBe(true);

      await vi.advanceTimersByTimeAsync(10_000);
      expect(watchCalls).toBe(2);

      obs.unsubscribe();
      reader.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reconstructs local_attachment blocks instead of turning them into broken r2 media', async () => {
    const fake = createFakeTransport([
      {
        row: makeTurnRow('u-local-att', 1, '', { role: 'user', itemCount: 2 }),
        blocks: [
          {
            index: 0,
            kind: 'media',
            sourceKind: 'local_attachment',
            mediaKind: 'image',
            machineId: 'machine-mac-1',
            name: 'ui.png',
            mimeType: 'image/png',
            sizeBytes: 42000,
          },
          {
            index: 1,
            kind: 'media',
            sourceKind: 'local_attachment',
            mediaKind: 'file',
            machineId: 'machine-mac-1',
            name: 'spec.md',
            mimeType: 'text/markdown',
            sizeBytes: 1200,
          },
        ],
      },
    ]);
    const reader = createCanonicalNextHistoryReader({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      transport: fake.transport,
    });
    const obs = reader.observe(() => {});
    await obs.initialPage;
    const loaded = await reader.readTurn('u-local-att');
    expect(loaded.state).toBe('ready');
    if (loaded.state === 'ready') {
      expect(loaded.turn.items).toEqual([
        {
          type: 'local_attachment',
          kind: 'image',
          machineId: 'machine-mac-1',
          path: '',
          fileName: 'ui.png',
          mimeType: 'image/png',
          sizeBytes: 42000,
        },
        {
          type: 'local_attachment',
          kind: 'file',
          machineId: 'machine-mac-1',
          path: '',
          fileName: 'spec.md',
          mimeType: 'text/markdown',
          sizeBytes: 1200,
        },
      ]);
    }
    obs.unsubscribe();
    reader.dispose();
  });

  it('ignores message-only unauthorized and stale text when structured error codes are absent', async () => {
    vi.useFakeTimers();
    try {
      let watchCalls = 0;
      let rangeCalls = 0;
      const transport: CanonicalHistoryTransport = {
        async watchHistory(_req, onEvent) {
          watchCalls += 1;
          if (watchCalls === 1) {
            onEvent({
              kind: 'snapshot',
              page: {
                revision: 1,
                items: [
                  makeTurnRow('u-msg', 1, 'hello', {
                    role: 'user',
                    truncated: true,
                  }),
                ],
                info: defaultInfo({ before: null, after: null, sync: 'local' }),
              },
            });
            return { close() {} };
          }
          throw new Error('unauthorized revoked token');
        },
        async readHistoryPage() {
          return {
            revision: 1,
            items: [],
            info: defaultInfo({ before: null, after: null, sync: 'local' }),
          };
        },
        async readRange() {
          rangeCalls += 1;
          throw new Error('stale cache hint');
        },
        async readTurnOrder() {
          return 'unknown';
        },
        async readSessionFacts() {
          return null;
        },
      };
      const reader = createCanonicalNextHistoryReader({
        workspaceId: WORKSPACE_ID,
        sessionId: SESSION_ID,
        transport,
      });
      const obs = reader.observe(() => {});
      await obs.initialPage;
      const loaded = await reader.readTurn('u-msg');
      expect(loaded.state).not.toBe('unauthorized');
      expect(rangeCalls).toBe(1);
      obs.unsubscribe();
      reader.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
