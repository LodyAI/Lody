import { describe, expect, it } from 'vitest';
import {
  ROOST_MESSAGE_STATE_FORMAT,
  applyRoostMessageState,
  applyRoostPermissionResponses,
  collectPendingPermissionRequestIds,
  createRoostDirectoryRow,
  createRoostHistoryReader,
  parseRoostPermissionResponse,
  projectRoostEntry,
  projectRoostSegments,
  readLatestTurn,
  pageVisibleTranscript,
  type SessionHistoryDirectoryPage,
  type SessionHistoryReader,
  type SessionTurn,
  type RoostHistoryChange,
  type RoostHistoryPort,
  type RoostHistorySegment,
} from '../src/session-data';

const user = (businessId = 'user-1'): RoostHistorySegment => ({
  businessId,
  segmentId: 'primary',
  sealed: true,
  content: {
    role: 'user',
    timestamp: '2026-10-03T00:00:00.000Z',
    items: [{ type: 'text', text: 'hello' }],
    status: 'handled',
    inputConfig: { modeId: 'default', prompt: 'must stay out of directory' },
  },
});

const assistant = (segmentId: string, content: Record<string, unknown>): RoostHistorySegment => ({
  businessId: 'assistant-1',
  segmentId,
  sealed: segmentId !== 'primary',
  content: {
    role: 'assistant',
    timestamp: '2026-10-03T00:00:01.000Z',
    userTurnId: 'user-1',
    ...content,
  },
});

class FakeRoostPort implements RoostHistoryPort {
  segments: RoostHistorySegment[];
  reads = 0;
  private readonly listeners = new Set<(change: RoostHistoryChange) => void>();

  constructor(segments: RoostHistorySegment[]) {
    this.segments = segments;
  }

  readProjectedMessages(): Promise<readonly RoostHistorySegment[]> {
    this.reads += 1;
    return Promise.resolve(this.segments.map((segment) => ({ ...segment })));
  }

  observe(listener: (change: RoostHistoryChange) => void) {
    this.listeners.add(listener);
    const initial = Promise.resolve(this.segments.map((segment) => ({ ...segment })));
    return {
      initial,
      unsubscribe: () => this.listeners.delete(listener),
    };
  }

  emit(change: RoostHistoryChange): void {
    for (const listener of this.listeners) listener(change);
  }
}

describe('Roost logical history projection', () => {
  it('groups successor segments into one logical turn without mutating the primary', () => {
    const segments = [
      user(),
      assistant('primary', { items: [{ type: 'text', text: 'first' }], finished: false }),
      assistant('late-output', { items: [{ type: 'text', text: 'late' }], finished: true }),
    ];

    const entries = projectRoostSegments(segments);

    expect(entries).toHaveLength(2);
    expect(entries[1]).toMatchObject({
      id: 'assistant-1',
      role: 'assistant',
      userTurnId: 'user-1',
      finished: true,
    });
    expect(entries[1]?.items).toEqual([
      { type: 'text', text: 'first' },
      { type: 'text', text: 'late' },
    ]);
    expect(segments[1]?.content).toMatchObject({ finished: false });
  });
});

describe('latest-turn directory paging', () => {
  const pagedReader = async (segments: RoostHistorySegment[]): Promise<SessionHistoryReader> => {
    const reader = createRoostHistoryReader(new FakeRoostPort(segments));
    const totalCount = await reader.count();
    const directory = reader.readDirectory.bind(reader);
    const page = async (end: number, limit: number): Promise<SessionHistoryDirectoryPage> => {
      const startPosition = Math.max(0, end - limit);
      return {
        startPosition,
        totalCount,
        rows: await directory(startPosition, end),
        hasMoreOlder: startPosition > 0,
        cursor: startPosition > 0 ? String(startPosition) : null,
      };
    };
    return {
      ...reader,
      count: () => {
        throw new Error('Whole-directory reads are unavailable');
      },
      readDirectory: () => {
        throw new Error('Whole-directory reads are unavailable');
      },
      readLatestDirectoryPage: (limit) => page(totalCount, limit),
      readOlderDirectoryPage: (cursor, limit) => page(Number(cursor), limit),
    };
  };
  const middle = () =>
    Array.from({ length: 81 }, (_, index) => ({
      ...assistant('primary', { finished: true }),
      businessId: `middle-${index}`,
    }));

  it.each([true, false])(
    'finds the latest readable match across pages when the newest body is ready=%s',
    async (ready) => {
      const reader = await pagedReader([user('earlier'), ...middle(), user('latest')]);
      const readTurn = reader.readTurn.bind(reader);
      reader.readTurn = (id) => (!ready && id === 'latest' ? { state: 'missing' } : readTurn(id));
      expect(await readLatestTurn(reader, 'user')).toMatchObject({
        id: ready ? 'latest' : 'earlier',
        role: 'user',
        items: [{ type: 'text', text: 'hello' }],
      });
    }
  );

  it('reports no matching turn only after exhausting pages and preserves page failures', async () => {
    const reader = await pagedReader(middle());
    expect(await readLatestTurn(reader, 'user')).toBeUndefined();
    reader.readOlderDirectoryPage = async () => {
      throw new Error('History page is unavailable');
    };
    await expect(readLatestTurn(reader, 'user')).rejects.toThrow('History page is unavailable');
  });
});

describe('Roost message state and multi-author permission projection', () => {
  const primaryTurnId = '0123456789abcdef0123456789abcdef';

  it('applies lody-message-state v1 patches with Unicode scalar offsets and copy-on-write sharing', () => {
    const untouchedMeta = { nested: ['keep'] };
    const primary = {
      id: 'turn-1',
      role: 'assistant',
      timestamp: '2026-11-01T00:00:00.000Z',
      meta: untouchedMeta,
      status: 'streaming',
      items: [
        { type: 'text', text: 'a🙂bc🚀d' },
        { type: 'text', text: 'drop-me' },
      ],
    };
    const projected = applyRoostMessageState(primary, primaryTurnId, {
      format: ROOST_MESSAGE_STATE_FORMAT,
      version: 1,
      primaryTurnId,
      patches: [
        {
          kind: 'spliceText',
          path: [{ key: 'items' }, { index: 0 }, { key: 'text' }],
          index: 2,
          delete: 2,
          text: 'XY',
        },
        {
          kind: 'appendText',
          path: [{ key: 'items' }, { index: 0 }, { key: 'text' }],
          text: '!',
        },
        {
          kind: 'spliceArray',
          path: [{ key: 'items' }],
          index: 1,
          delete: 1,
          valuesJson: JSON.stringify([{ type: 'text', text: 'added' }]),
        },
        { kind: 'remove', path: [{ key: 'status' }] },
        { kind: 'set', path: [{ key: 'finished' }], contentJson: 'true' },
      ],
    }) as Record<string, unknown>;

    expect(projected).toEqual({
      id: 'turn-1',
      role: 'assistant',
      timestamp: '2026-11-01T00:00:00.000Z',
      meta: untouchedMeta,
      finished: true,
      items: [
        { type: 'text', text: 'a🙂XY🚀d!' },
        { type: 'text', text: 'added' },
      ],
    });
    expect(projected.meta).toBe(untouchedMeta);
    expect(primary.items[0]?.text).toBe('a🙂bc🚀d');
    expect(primary.status).toBe('streaming');
  });

  it('rejects prototype-polluting keys and skips corrupt state records in non-strict projection', () => {
    const primary = {
      id: 'turn-1',
      role: 'user',
      timestamp: '2026-11-01T00:00:00.000Z',
      status: 'pending',
      items: [{ type: 'text', text: 'hi' }],
    };
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      expect(() =>
        applyRoostMessageState(primary, primaryTurnId, {
          format: ROOST_MESSAGE_STATE_FORMAT,
          version: 1,
          primaryTurnId,
          patches: [
            { kind: 'set', path: [{ key }, { key: 'polluted' }], contentJson: 'true' },
          ],
        })
      ).toThrow();
    }
    const ownProto = applyRoostMessageState(primary, primaryTurnId, {
      format: ROOST_MESSAGE_STATE_FORMAT,
      version: 1,
      primaryTurnId,
      patches: [{ kind: 'set', path: [{ key: '__proto__' }], contentJson: '{"polluted":true}' }],
    }) as Record<string, unknown>;
    expect(Object.hasOwn(ownProto, '__proto__')).toBe(true);
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);

    const validEarlier = {
      format: ROOST_MESSAGE_STATE_FORMAT,
      version: 1,
      primaryTurnId,
      patches: [{ kind: 'set', path: [{ key: 'status' }], contentJson: '"handled"' }],
    };
    const corruptLater = {
      format: ROOST_MESSAGE_STATE_FORMAT,
      version: 1,
      primaryTurnId: 'ffffffffffffffffffffffffffffffff',
      patches: [{ kind: 'set', path: [{ key: 'status' }], contentJson: '"rejected"' }],
    };
    expect(
      projectRoostEntry(primary, primaryTurnId, [validEarlier, corruptLater], undefined, {
        businessId: 'turn-1',
        strictState: false,
      })
    ).toMatchObject({ id: 'turn-1', status: 'handled' });

    const missingFieldsLegacy = { id: 'turn-1', status: 'corrupt' };
    const roleFlipLegacy = {
      id: 'turn-1',
      role: 'assistant',
      timestamp: '2026-11-01T00:00:00.000Z',
    };
    const removeTimestampDelta = {
      format: ROOST_MESSAGE_STATE_FORMAT,
      version: 1,
      primaryTurnId,
      patches: [{ kind: 'remove', path: [{ key: 'timestamp' }] }],
    };
    expect(
      projectRoostEntry(
        primary,
        primaryTurnId,
        [validEarlier, missingFieldsLegacy, roleFlipLegacy, removeTimestampDelta],
        undefined,
        { businessId: 'turn-1', strictState: false }
      )
    ).toMatchObject({ id: 'turn-1', role: 'user', status: 'handled' });
  });

  it('overlays earliest sealed valid permission_response without overriding authoritative outcomes', async () => {
    const assistantEntry = {
      id: 'assistant-perm',
      role: 'assistant',
      timestamp: '2026-11-01T00:00:01.000Z',
      userTurnId: 'user-1',
      items: [
        {
          type: 'tool_call',
          toolCallId: 'tc-pending',
          title: 'Run shell',
          permissionRequest: { requestId: 'req-1', options: [] },
        },
        {
          type: 'tool_call',
          toolCallId: 'tc-adopted',
          title: 'Write file',
          permissionRequest: {
            requestId: 'req-2',
            options: [],
            outcome: { outcome: 'cancelled' },
          },
        },
      ],
    };

    expect(collectPendingPermissionRequestIds(assistantEntry)).toEqual(['req-1']);
    expect(
      parseRoostPermissionResponse(
        'req-1',
        { assistantBusinessId: 'assistant-perm', outcome: { outcome: 'cancelled' } },
        false
      )
    ).toBeUndefined();

    const firstValid = parseRoostPermissionResponse(
      'req-1',
      {
        assistantBusinessId: 'assistant-perm',
        outcome: { outcome: 'selected', optionId: 'allow-once' },
      },
      true
    )!;
    const secondCompeting = parseRoostPermissionResponse(
      'req-1',
      { assistantBusinessId: 'assistant-perm', outcome: { outcome: 'cancelled' } },
      true
    )!;
    const overrideAttempt = parseRoostPermissionResponse(
      'req-2',
      {
        assistantBusinessId: 'assistant-perm',
        outcome: { outcome: 'selected', optionId: 'allow-always' },
      },
      true
    )!;

    const projected = applyRoostPermissionResponses(assistantEntry, [
      {
        requestId: 'req-1',
        assistantBusinessId: 'assistant-perm',
        outcome: { outcome: 'cancelled' },
        sealed: false,
      },
      firstValid,
      secondCompeting,
      overrideAttempt,
    ]);

    expect(projected.items[0]?.permissionRequest?.outcome).toEqual({
      outcome: 'selected',
      optionId: 'allow-once',
    });
    expect(projected.items[1]?.permissionRequest?.outcome).toEqual({ outcome: 'cancelled' });

    const { E2EE_INTENT_KIND, encodeE2eeIntentRecord } =
      await import('../src/e2ee-execution-intent');
    const kind4Intent = encodeE2eeIntentRecord({
      kind: E2EE_INTENT_KIND.permissionResponse,
      signerDeviceId: new Uint8Array(32).fill(1),
      ledgerPosition: 0,
      ledgerHead: new Uint8Array(32).fill(2),
      signature: new Uint8Array(96).fill(3),
    });
    const protoBypassOutcome = JSON.parse(
      `{"outcome":"cancelled","__proto__":{"e2eeIntent":"${kind4Intent}"}}`
    ) as unknown;
    expect(
      parseRoostPermissionResponse(
        'req-1',
        { assistantBusinessId: 'assistant-perm', outcome: protoBypassOutcome },
        true
      )
    ).toBeUndefined();
    const afterProtoBypass = applyRoostPermissionResponses(
      assistantEntry,
      [
        {
          requestId: 'req-1',
          assistantBusinessId: 'assistant-perm',
          outcome: protoBypassOutcome as never,
          sealed: true,
        },
      ],
      { requireE2eeIntent: true }
    );
    expect(afterProtoBypass.items[0]?.permissionRequest?.outcome).toBeUndefined();
  });
});

describe('cursor-addressed visible transcript paging', () => {
  const makeCursorReader = (turns: readonly SessionTurn[]) => {
    const cursors = turns.map((_, idx) => idx.toString(16).padStart(32, '0'));
    const byId = new Map(turns.map((turn) => [turn.id, turn]));
    const indexByCursor = new Map(cursors.map((cursor, idx) => [cursor, idx]));
    const makePage = (start: number, end: number): SessionHistoryDirectoryPage => ({
      rows: turns
        .slice(start, end)
        .map((turn, offset) => createRoostDirectoryRow(undefined, turn, cursors[start + offset])),
      hasMoreOlder: start > 0,
      cursor: start > 0 ? cursors[start]! : null,
      hasMoreNewer: end < turns.length,
      forwardCursor: end > start ? cursors[end - 1]! : null,
    });
    let batchReadCalls = 0;
    const reader: SessionHistoryReader = {
      count: () => {
        throw new Error('count() must not be called in cursor mode');
      },
      readAt: () => {
        throw new Error('readAt() must not be called in cursor mode');
      },
      readDirectory: () => {
        throw new Error('readDirectory() must not be called in cursor mode');
      },
      readRange: () => {
        throw new Error('readRange() must not be called in cursor mode');
      },
      readTurn: (id) => {
        const turn = byId.get(id);
        return turn ? { state: 'ready', turn } : { state: 'missing' };
      },
      readTurns: (ids) => {
        batchReadCalls += 1;
        return ids.map((id) => {
          const turn = byId.get(id);
          return turn ? { state: 'ready', turn } : { state: 'missing' };
        });
      },
      readLatestDirectoryPage: (limit) => makePage(Math.max(0, turns.length - limit), turns.length),
      readOlderDirectoryPage: (cursor, limit) => {
        const end = indexByCursor.get(cursor) ?? 0;
        return makePage(Math.max(0, end - limit), end);
      },
      readOldestDirectoryPage: (limit) => makePage(0, Math.min(turns.length, limit)),
      readNewerDirectoryPage: (cursor, limit) => {
        const idx = indexByCursor.get(cursor);
        const start = idx === undefined ? turns.length : idx + 1;
        return makePage(start, Math.min(turns.length, start + limit));
      },
      readAll: () => [...turns],
      readTurnOutput: () => [],
      observe: () => ({ initial: Promise.resolve([]), unsubscribe: () => {} }),
    };
    return { reader, cursors, getBatchReadCalls: () => batchReadCalls };
  };

  it('pages backward and forward by opaque cursors while skipping hidden turns without calling count()', async () => {
    const turns: SessionTurn[] = [
      { id: 'v1', role: 'user', timestamp: '2026-11-01T00:00:00Z', items: [{ type: 'text', text: 'one' }] },
      { id: 'h1', role: 'assistant', timestamp: '2026-11-01T00:00:01Z', items: [] },
      { id: 'v2', role: 'assistant', timestamp: '2026-11-01T00:00:02Z', items: [{ type: 'text', text: 'two' }] },
      { id: 'v3', role: 'user', timestamp: '2026-11-01T00:00:03Z', items: [{ type: 'text', text: 'three' }] },
      { id: 'h2', role: 'assistant', timestamp: '2026-11-01T00:00:04Z', items: [] },
    ];
    const isVisible = (turn: SessionTurn) => (turn.items?.length ?? 0) > 0;
    const { reader, cursors, getBatchReadCalls } = makeCursorReader(turns);

    const latest = await pageVisibleTranscript(reader, { limit: 2, isVisible });
    expect(latest.turns.map((t) => t.id)).toEqual(['v2', 'v3']);
    expect(latest.cursors).toEqual([cursors[2], cursors[3]]);
    expect(latest.hasMore).toBe(true);
    expect(latest.nextCursor).toBe(cursors[2]);

    const older = await pageVisibleTranscript(reader, {
      limit: 2,
      cursor: latest.nextCursor,
      isVisible,
    });
    expect(older.turns.map((t) => t.id)).toEqual(['v1']);
    expect(older.hasMore).toBe(false);
    expect(older.nextCursor).toBeUndefined();

    const forward1 = await pageVisibleTranscript(reader, {
      limit: 2,
      direction: 'forward',
      isVisible,
    });
    expect(forward1.turns.map((t) => t.id)).toEqual(['v1', 'v2']);
    expect(forward1.hasMore).toBe(true);
    expect(forward1.nextCursor).toBe(cursors[2]);

    const forward2 = await pageVisibleTranscript(reader, {
      limit: 2,
      direction: 'forward',
      cursor: forward1.nextCursor,
      isVisible,
    });
    expect(forward2.turns.map((t) => t.id)).toEqual(['v3']);
    expect(forward2.hasMore).toBe(false);
    expect(forward2.nextCursor).toBe(cursors[4]);
    expect(getBatchReadCalls()).toBeGreaterThan(0);
  });
});
