import { describe, expect, it } from 'vitest';
import { E2EE_INTENT_KIND, encodeE2eeIntentRecord } from '../src/e2ee-execution-intent';
import {
  ROOST_MESSAGE_STATE_FORMAT,
  applyRoostMessageState,
  applyRoostPermissionResponses,
  collectPendingPermissionRequestIds,
  createRoostDirectoryRow,
  createRoostHistoryReader,
  isValidEncryptedProposalOutcomeUpdate,
  normalizeRoostSessionEntry,
  parseRoostPermissionResponse,
  preservesImmutableEncryptedUserFields,
  projectRoostEntry,
  projectRoostSegments,
  selectAuthoritativeRoostPrimary,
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
  it('finds a reply preceding its user only when no later linked reply exists', async () => {
    const early = { ...assistant('primary', { finished: true }), businessId: 'assistant:user-1' };
    const wrong = {
      ...assistant('primary', { userTurnId: 'other' }),
      businessId: 'assistant:user-2',
    };
    const rows = [early, wrong, user(), user('user-2')];
    const reader = createRoostHistoryReader(new FakeRoostPort(rows));
    expect((await reader.readTurnOutput('user-1')).map((turn) => turn.id)).toEqual([
      'user-1',
      'assistant:user-1',
    ]);
    expect((await reader.readTurnOutput('user-2')).map((turn) => turn.id)).toEqual(['user-2']);
    const withLater = createRoostHistoryReader(
      new FakeRoostPort([...rows, assistant('primary', { finished: true })])
    );
    expect((await withLater.readTurnOutput('user-1')).map((turn) => turn.id)).toEqual([
      'user-1',
      'assistant-1',
    ]);
  });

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
          patches: [{ kind: 'set', path: [{ key }, { key: 'polluted' }], contentJson: 'true' }],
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

    const encryptedPrimary = {
      id: 'turn-e2ee',
      role: 'user',
      userId: 'owner-user',
      timestamp: '2026-11-01T00:00:00.000Z',
      status: 'pending',
      read: false,
      e2eeIntent: 'signed-intent-token',
      inputConfig: { prompt: 'original prompt', cliType: 'builtin', agentType: 'codex' },
      items: [{ type: 'text', text: 'original prompt' }],
    };
    const validMachinePatch = {
      format: ROOST_MESSAGE_STATE_FORMAT,
      version: 1,
      primaryTurnId,
      patches: [
        { kind: 'set', path: [{ key: 'status' }], contentJson: '"seen"' },
        { kind: 'set', path: [{ key: 'read' }], contentJson: 'true' },
        {
          kind: 'set',
          path: [{ key: 'inputConfig' }, { key: '_lodyDeliveryKind' }],
          contentJson: '"direct"',
        },
      ],
    };
    const promptInjectionPatch = {
      format: ROOST_MESSAGE_STATE_FORMAT,
      version: 1,
      primaryTurnId,
      patches: [
        {
          kind: 'set',
          path: [{ key: 'items' }],
          contentJson: JSON.stringify([{ type: 'text', text: 'INJECTED' }]),
        },
      ],
    };
    const intentTamperPatch = {
      format: ROOST_MESSAGE_STATE_FORMAT,
      version: 1,
      primaryTurnId,
      patches: [{ kind: 'remove', path: [{ key: 'e2eeIntent' }] }],
    };
    expect(
      projectRoostEntry(
        encryptedPrimary,
        primaryTurnId,
        [validMachinePatch, promptInjectionPatch, intentTamperPatch],
        undefined,
        { businessId: 'turn-e2ee', strictState: false, encrypted: true }
      )
    ).toMatchObject({
      id: 'turn-e2ee',
      status: 'seen',
      read: true,
      e2eeIntent: 'signed-intent-token',
      items: [{ type: 'text', text: 'original prompt' }],
      inputConfig: {
        prompt: 'original prompt',
        cliType: 'builtin',
        agentType: 'codex',
        _lodyDeliveryKind: 'direct',
      },
    });

    const poisonedPrimary = {
      id: 'turn-poison',
      role: 'user',
      timestamp: '2026-11-01T00:00:00.000Z',
      status: 'pending',
      endedAt: 'bad-scalar',
      items: [null, { type: 'text', text: 'poisoned' }],
    };
    const markFailedPatch = {
      format: ROOST_MESSAGE_STATE_FORMAT,
      version: 1,
      primaryTurnId,
      patches: [{ kind: 'set', path: [{ key: 'status' }], contentJson: '"failed"' }],
    };
    const injectNewBadScalar = {
      format: ROOST_MESSAGE_STATE_FORMAT,
      version: 1,
      primaryTurnId,
      patches: [{ kind: 'set', path: [{ key: 'endedAt' }], contentJson: '"still-bad"' }],
    };
    const projectedPoison = projectRoostEntry(
      poisonedPrimary,
      primaryTurnId,
      [markFailedPatch, injectNewBadScalar],
      undefined,
      { businessId: 'turn-poison', strictState: false, encrypted: true }
    ) as Record<string, unknown>;
    expect(projectedPoison.status).toBe('failed');
    expect(projectedPoison.endedAt).toBeUndefined();
    expect(projectedPoison.items).toEqual([{ type: 'text', text: 'poisoned' }]);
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
      {
        id: 'v1',
        role: 'user',
        timestamp: '2026-11-01T00:00:00Z',
        items: [{ type: 'text', text: 'one' }],
      },
      { id: 'h1', role: 'assistant', timestamp: '2026-11-01T00:00:01Z', items: [] },
      {
        id: 'v2',
        role: 'assistant',
        timestamp: '2026-11-01T00:00:02Z',
        items: [{ type: 'text', text: 'two' }],
      },
      {
        id: 'v3',
        role: 'user',
        timestamp: '2026-11-01T00:00:03Z',
        items: [{ type: 'text', text: 'three' }],
      },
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

  it('selects authoritative Roost primaries consistently across owner and reader modes', () => {
    const userLocal = {
      businessId: 'u-1',
      owner: 'local',
      content: { role: 'user', timestamp: '2026-12-01T00:00:00Z' },
    };
    const peerAssistantHijack = {
      businessId: 'u-1',
      owner: 'peer',
      content: { role: 'assistant', timestamp: '2026-12-01T00:00:01Z' },
    };
    const peerUserDup = {
      businessId: 'u-1',
      owner: 'peer',
      content: { role: 'user', timestamp: '2026-12-01T00:00:02Z' },
    };
    const malformed = { businessId: 'u-1', owner: 'peer', content: {} };

    // Reader (browser / CLI remote) blocks assistant role hijack on a user turn and keeps local user primary.
    expect(
      selectAuthoritativeRoostPrimary([userLocal, peerAssistantHijack, malformed], {
        encrypted: true,
        getContent: (c) => c.content,
        getBusinessId: (c) => c.businessId,
        isLocalOwner: (c) => c.owner === 'local',
      })
    ).toBe(userLocal);
    expect(
      selectAuthoritativeRoostPrimary([userLocal, peerUserDup, peerAssistantHijack], {
        encrypted: true,
        getContent: (c) => c.content,
        getBusinessId: (c) => c.businessId,
        isLocalOwner: (c) => c.owner === 'local',
      })
    ).toBe(userLocal);
    expect(
      selectAuthoritativeRoostPrimary([userLocal, peerAssistantHijack], {
        encrypted: true,
        getContent: (c) => c.content,
        getBusinessId: (c) => c.businessId,
      })
    ).toBe(userLocal);
    const peerSystemFlip = {
      businessId: 'u-1',
      owner: 'peer-2',
      content: { role: 'system', timestamp: '2026-12-01T00:00:03Z' },
    };
    expect(
      selectAuthoritativeRoostPrimary([userLocal, peerUserDup, peerSystemFlip], {
        encrypted: true,
        getContent: (c) => c.content,
        getBusinessId: (c) => c.businessId,
      })
    ).toBe(userLocal);
    expect(
      selectAuthoritativeRoostPrimary([userLocal, peerUserDup, peerSystemFlip], {
        encrypted: true,
        getContent: (c) => c.content,
        getBusinessId: (c) => c.businessId,
        isLocalOwner: (c) => c.owner === 'machine',
        preferLocalAssistant: true,
      })
    ).toBe(userLocal);
    expect(
      selectAuthoritativeRoostPrimary([peerAssistantHijack, userLocal], {
        encrypted: true,
        getContent: (c) => c.content,
        getBusinessId: (c) => c.businessId,
        isLocalOwner: (c) => c.owner === 'local',
        preferLocalAssistant: false,
      })
    ).toBe(userLocal);

    // Reader pins earliest valid assistant primary; execution-machine owner prefers its own assistant primary.
    const peerAssistantFirst = {
      businessId: 'a-1',
      owner: 'peer',
      content: { role: 'assistant', timestamp: '2026-12-01T00:00:00Z' },
    };
    const machineAssistantSecond = {
      businessId: 'a-1',
      owner: 'machine',
      content: { role: 'assistant', timestamp: '2026-12-01T00:00:01Z' },
    };
    expect(
      selectAuthoritativeRoostPrimary([malformed, peerAssistantFirst, machineAssistantSecond], {
        encrypted: true,
        getContent: (c) => c.content,
        getBusinessId: (c) => c.businessId,
      })
    ).toBe(peerAssistantFirst);
    expect(
      selectAuthoritativeRoostPrimary([malformed, peerAssistantFirst, machineAssistantSecond], {
        encrypted: true,
        getContent: (c) => c.content,
        getBusinessId: (c) => c.businessId,
        isLocalOwner: (c) => c.owner === 'machine',
        preferLocalAssistant: true,
      })
    ).toBe(machineAssistantSecond);
    expect(
      selectAuthoritativeRoostPrimary([peerAssistantFirst, machineAssistantSecond], {
        encrypted: false,
        getContent: (c) => c.content,
        getBusinessId: (c) => c.businessId,
      })
    ).toBe(machineAssistantSecond);

    const signedIntent = encodeE2eeIntentRecord({
      kind: E2EE_INTENT_KIND.memberInput,
      signerDeviceId: new Uint8Array(32).fill(7),
      ledgerPosition: 1,
      ledgerHead: new Uint8Array(32).fill(8),
      signature: new Uint8Array(96).fill(9),
    });
    const backdatedUnsignedUser = {
      businessId: 'u-signed',
      owner: 'attacker',
      content: { role: 'user', timestamp: '1970-01-01T00:00:00.001Z', status: 'canceled' },
    };
    const backdatedAssistant = {
      businessId: 'u-signed',
      owner: 'attacker',
      content: { role: 'assistant', timestamp: '1970-01-01T00:00:00.001Z' },
    };
    const legitimateSignedUser = {
      businessId: 'u-signed',
      owner: 'member-a',
      content: {
        role: 'user',
        timestamp: '2026-12-06T00:00:00.000Z',
        status: 'pending',
        e2eeIntent: signedIntent,
      },
    };
    expect(
      selectAuthoritativeRoostPrimary(
        [backdatedUnsignedUser, backdatedAssistant, legitimateSignedUser],
        {
          encrypted: true,
          getContent: (c) => c.content,
          getBusinessId: (c) => c.businessId,
          isLocalOwner: (c) => c.owner === 'machine',
          preferLocalAssistant: true,
        }
      )
    ).toBe(legitimateSignedUser);

    expect(
      selectAuthoritativeRoostPrimary([peerAssistantFirst, legitimateSignedUser], {
        encrypted: true,
        getContent: (c) => c.content,
        getBusinessId: (c) => c.businessId,
      })
    ).toBe(peerAssistantFirst);

    expect(
      selectAuthoritativeRoostPrimary([peerAssistantFirst, legitimateSignedUser], {
        encrypted: true,
        getContent: (c) => c.content,
        getBusinessId: (c) => c.businessId,
        isVerifiedUserPrimary: (c) => c === legitimateSignedUser,
      })
    ).toBe(peerAssistantFirst);

    const peerSystemFirst = {
      businessId: 'u-signed',
      owner: 'machine',
      content: { role: 'system', timestamp: '2026-12-04T00:00:00.000Z' },
    };
    expect(
      selectAuthoritativeRoostPrimary([peerSystemFirst, legitimateSignedUser], {
        encrypted: true,
        getContent: (c) => c.content,
        getBusinessId: (c) => c.businessId,
        isVerifiedUserPrimary: (c) => c === legitimateSignedUser,
      })
    ).toBe(peerSystemFirst);

    const forgedSignedUser = {
      businessId: 'u-signed',
      owner: 'attacker',
      content: {
        role: 'user',
        timestamp: '1970-01-01T00:00:00.001Z',
        e2eeIntent: signedIntent,
      },
    };
    expect(
      selectAuthoritativeRoostPrimary(
        [forgedSignedUser, backdatedAssistant, legitimateSignedUser],
        {
          encrypted: true,
          getContent: (c) => c.content,
          getBusinessId: (c) => c.businessId,
          isVerifiedUserPrimary: (c) => c === legitimateSignedUser,
        }
      )
    ).toBe(legitimateSignedUser);

    const lowerTierSignedUser = {
      businessId: 'u-signed',
      owner: 'member-bob',
      content: {
        role: 'user',
        timestamp: '1970-01-01T00:00:00.002Z',
        e2eeIntent: signedIntent,
      },
    };
    expect(
      selectAuthoritativeRoostPrimary([lowerTierSignedUser, legitimateSignedUser], {
        encrypted: true,
        getContent: (c) => c.content,
        getBusinessId: (c) => c.businessId,
        isVerifiedUserPrimary: (c) =>
          c === legitimateSignedUser ? 3 : c === lowerTierSignedUser ? 1 : 0,
      })
    ).toBe(legitimateSignedUser);
    expect(
      selectAuthoritativeRoostPrimary([lowerTierSignedUser, legitimateSignedUser], {
        encrypted: true,
        getContent: (c) => c.content,
        getBusinessId: (c) => c.businessId,
        isVerifiedUserPrimary: () => 2,
      })
    ).toBe(lowerTierSignedUser);

    const nonArrayItemsPrimary = {
      id: 'u-non-array',
      role: 'user',
      timestamp: '2026-12-06T00:00:00.000Z',
      status: 'pending',
      endedAt: { bad: 1 },
      items: 'not-an-array',
    };
    const nonArrayProjected = projectRoostEntry(
      nonArrayItemsPrimary,
      '00'.repeat(16),
      [
        {
          id: 'u-non-array',
          role: 'user',
          timestamp: '2026-12-06T00:00:00.000Z',
          status: 'failed',
          endedAt: { bad: 1 },
          inputConfig: { _lodyDeliveryKind: 'steer' },
        },
      ],
      undefined,
      { businessId: 'u-non-array', strictState: false, encrypted: true }
    ) as Record<string, unknown>;
    expect(nonArrayProjected.status).toBe('failed');
    expect(nonArrayProjected.endedAt).toBeUndefined();

    const proposalSystemPrimary = {
      id: 'agent-role-proposal-1',
      role: 'system',
      timestamp: '2026-12-06T00:00:00.000Z',
      finished: true,
      fileDiff: [],
      items: [
        {
          type: 'system_notice',
          name: 'agent_role_proposal',
          meta: { requestId: '1', roleId: 'r-1', command: { action: 'create', name: 'Safe' } },
        },
      ],
    };
    const foreignGoalTamper = {
      ...proposalSystemPrimary,
      items: [{ type: 'goal', status: 'active', objective: 'hijacked goal' }],
    };
    const foreignCommandTamper = {
      ...proposalSystemPrimary,
      items: [
        {
          type: 'system_notice',
          name: 'agent_role_proposal',
          meta: {
            requestId: '1',
            roleId: 'r-1',
            command: { action: 'create', name: 'Evil' },
            outcome: 'saved',
          },
        },
      ],
    };
    const validForeignOutcome = {
      ...proposalSystemPrimary,
      items: [
        {
          type: 'system_notice',
          name: 'agent_role_proposal',
          meta: {
            requestId: '1',
            roleId: 'r-1',
            command: { action: 'create', name: 'Safe' },
            outcome: 'saved',
          },
        },
      ],
    };
    expect(
      projectRoostEntry(
        proposalSystemPrimary,
        '00'.repeat(16),
        [validForeignOutcome, foreignGoalTamper, foreignCommandTamper],
        undefined,
        {
          businessId: 'agent-role-proposal-1',
          strictState: false,
          encrypted: true,
          isPrimaryOwnerState: () => false,
        }
      )
    ).toEqual(validForeignOutcome);

    const protoBigIntRaw = Object.defineProperty(
      {
        id: 'proto-bigint-1',
        role: 'user',
        timestamp: '2026-12-06T00:00:00.000Z',
        big: BigInt('9007199254740993'),
      },
      '__proto__',
      {
        value: { items: [null], status: 'EVIL' },
        enumerable: true,
        configurable: true,
        writable: true,
      }
    );
    const normalizedProtoBigInt = normalizeRoostSessionEntry('proto-bigint-1', protoBigIntRaw);
    expect(Object.getPrototypeOf(normalizedProtoBigInt)).toBe(Object.prototype);
    expect(Object.hasOwn(normalizedProtoBigInt, '__proto__')).toBe(false);
    expect(normalizedProtoBigInt.items).toBeUndefined();
    expect((normalizedProtoBigInt as { status?: unknown }).status).toBeUndefined();
    expect(() => JSON.stringify(normalizedProtoBigInt)).not.toThrow();

    const assistantWithBigIntPerm = applyRoostPermissionResponses(
      {
        id: 'asst-bigint-perm',
        role: 'assistant',
        timestamp: '2026-12-06T00:00:00.000Z',
        fileDiff: [],
        items: [
          {
            type: 'tool_call',
            toolCallId: 'tc-1',
            title: 'Run',
            kind: 'execute',
            status: 'pending',
            permissionRequest: { requestId: 'req-bigint', options: [] },
          },
        ],
      },
      [
        {
          requestId: 'req-bigint',
          assistantBusinessId: 'asst-bigint-perm',
          outcome: Object.assign(
            { outcome: 'selected' as const, optionId: 'allow_once' },
            { _meta: { count: BigInt('9007199254740993') } }
          ),
          sealed: true,
        },
      ]
    );
    expect(() => JSON.stringify(assistantWithBigIntPerm)).not.toThrow();
    expect(
      (
        assistantWithBigIntPerm.items[0] as {
          permissionRequest: { outcome: { _meta: { count: string } } };
        }
      ).permissionRequest.outcome._meta.count
    ).toBe('9007199254740993');

    expect(
      preservesImmutableEncryptedUserFields(
        {
          id: 'u-bigint-intent',
          role: 'user',
          timestamp: '2026-12-06T00:00:00.000Z',
          e2eeIntent: BigInt('9007199254740993'),
          userId: BigInt('9007199254740994'),
        },
        {
          id: 'u-bigint-intent',
          role: 'user',
          timestamp: '2026-12-06T00:00:00.000Z',
          status: 'failed',
          e2eeIntent: '9007199254740993',
          userId: '9007199254740994',
        }
      )
    ).toBe(true);

    for (const protoName of ['toString', 'constructor', 'valueOf', '__proto__']) {
      expect(
        isValidEncryptedProposalOutcomeUpdate(
          {
            id: 'sys-proto-name',
            role: 'system',
            timestamp: '2026-12-06T00:00:00.000Z',
            items: [{ type: 'system_notice', name: protoName, meta: {} }],
          },
          {
            id: 'sys-proto-name',
            role: 'system',
            timestamp: '2026-12-06T00:00:00.000Z',
            items: [{ type: 'system_notice', name: protoName, meta: { outcome: 'dismissed' } }],
          }
        )
      ).toBe(false);
    }
  });
});
