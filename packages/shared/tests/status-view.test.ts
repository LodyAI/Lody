import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  buildOpenedBySessionTree,
  buildSnoozePresets,
  buildStatusViewLayout,
  computeActivityWatermarkPatch,
  formatSnoozeCountdown,
  planStatusViewCommand,
  resolveStatusViewParentRowId,
  statusViewPatchToMeta,
  statusViewSessionsFromMetas,
  type StatusViewCommand,
  type StatusViewLayout,
  type StatusViewLayoutInput,
  type StatusViewSession,
  type StatusViewState,
  type StatusViewWrite,
} from '../src/status-view';
import type { SessionId } from '../src/ids';
import type { SessionMeta } from '../src/schema';
import { COMMAND_CASES, LAYOUT_CASES, NOW, RANDOM_BYTES } from './status-view-vector-cases';

const LAYOUT_VECTORS = '../src/status-view/vectors/layout.json';
const COMMAND_VECTORS = '../src/status-view/vectors/commands.json';

/** The byte source every consumer builds from `env.randomBytes`. */
const cycling = (bytes: readonly number[]) => {
  let next = 0;
  return () => bytes[next++ % bytes.length]!;
};

const serialize = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

const layoutVectors = () => ({
  version: 1,
  description:
    'buildStatusViewLayout golden vectors: for each case, buildStatusViewLayout(input) must deep-equal expected.',
  cases: LAYOUT_CASES.map((entry) => ({
    ...entry,
    expected: buildStatusViewLayout(entry.input),
  })),
});

const commandVectors = () => {
  const env = { nowMs: NOW, randomBytes: RANDOM_BYTES };
  return {
    version: 1,
    description:
      'planStatusViewCommand golden vectors: randomByte returns env.randomBytes in order, repeating, starting fresh for each case.',
    cases: COMMAND_CASES.map((entry) => ({
      ...entry,
      env,
      expected: planStatusViewCommand(entry.state, entry.command, {
        nowMs: env.nowMs,
        randomByte: cycling(env.randomBytes),
      }),
    })),
  };
};

describe('status view golden vectors', () => {
  it('match the committed layout vectors', async () => {
    await expect(serialize(layoutVectors())).toMatchFileSnapshot(LAYOUT_VECTORS);
  });

  it('match the committed command vectors', async () => {
    await expect(serialize(commandVectors())).toMatchFileSnapshot(COMMAND_VECTORS);
  });

  it('reproduce from the JSON alone, as every other consumer runs them', () => {
    const read = <T>(path: string): T =>
      JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8')) as T;
    const layouts = read<{
      cases: { input: StatusViewLayoutInput; expected: StatusViewLayout }[];
    }>(LAYOUT_VECTORS);
    for (const entry of layouts.cases) {
      expect(buildStatusViewLayout(entry.input)).toEqual(entry.expected);
    }
    const commands = read<{
      cases: {
        state: StatusViewState;
        command: StatusViewCommand;
        env: { nowMs: number; randomBytes: number[] };
        expected: StatusViewWrite[];
      }[];
    }>(COMMAND_VECTORS);
    for (const entry of commands.cases) {
      expect(
        planStatusViewCommand(entry.state, entry.command, {
          nowMs: entry.env.nowMs,
          randomByte: cycling(entry.env.randomBytes),
        })
      ).toEqual(entry.expected);
    }
    expect(layouts.cases.length).toBe(LAYOUT_CASES.length);
    expect(commands.cases.length).toBe(COMMAND_CASES.length);
  });
});

describe('Later countdown and presets', () => {
  it('formats compact countdown units', () => {
    expect(formatSnoozeCountdown(NOW - 1, NOW)).toBeNull();
    expect(formatSnoozeCountdown(NOW + 20_000, NOW)).toBe('<1m');
    expect(formatSnoozeCountdown(NOW + 45 * 60_000, NOW)).toBe('45m');
    expect(formatSnoozeCountdown(NOW + 2 * 3_600_000, NOW)).toBe('2h');
    expect(formatSnoozeCountdown(NOW + 3 * 86_400_000, NOW)).toBe('3d');
  });

  it('offers four future presets with morning anchors at 9:00 local time', () => {
    const presets = buildSnoozePresets(NOW);
    expect(presets.map((preset) => preset.id)).toEqual([
      'oneHour',
      'laterToday',
      'tomorrowMorning',
      'nextWeek',
    ]);
    for (const preset of presets) {
      expect(preset.timestamp).toBeGreaterThan(NOW);
      expect(preset.countdown.length).toBeGreaterThan(0);
    }
    const tomorrow = new Date(presets[2]!.timestamp);
    const nextWeek = new Date(presets[3]!.timestamp);
    expect([tomorrow.getHours(), tomorrow.getMinutes()]).toEqual([9, 0]);
    expect([nextWeek.getDay(), nextWeek.getHours()]).toEqual([1, 9]);
  });
});

describe('logical parent, quiet unread, and watermark planning', () => {
  it('suppresses attached rows even when the parent is outside the layout and preserves standalone unread', () => {
    const child = {
      id: 'child',
      openedBySessionId: 'parent',
      lastMessageAt: NOW,
      unreadMessageAt: NOW,
    } as SessionMeta;
    const detached = { ...child, id: 'detached' as SessionId, parentConversationId: null };
    const sessions = statusViewSessionsFromMetas([child, detached]);
    const layout = buildStatusViewLayout({
      sessions,
      sections: [],
      sectionsLoaded: true,
      canManageSections: true,
      nowMs: NOW,
    });
    expect(layout.focus.find((row) => row.id === child.id)).toMatchObject({
      unread: false,
      activityAt: NOW,
    });
    expect(layout.focus.find((row) => row.id === detached.id)).toMatchObject({ unread: true });
  });

  it('routes quiet unreadMessageAt through buildStatusViewLayout without losing activity or snooze wake', () => {
    const metas: SessionMeta[] = [
      {
        id: 'quiet',
        title: 'Quiet',
        lastMessageAt: NOW,
        unreadMessageAt: null,
        lastReadAt: null,
      } as unknown as SessionMeta,
      {
        id: 'quiet-woken',
        title: 'Quiet woken',
        lastMessageAt: NOW - 5_000,
        unreadMessageAt: null,
        lastReadAt: NOW - 1_000,
        snoozedUntil: NOW - 10,
      } as unknown as SessionMeta,
      {
        id: 'human-prior-unread',
        title: 'Prior human unread',
        lastMessageAt: NOW,
        unreadMessageAt: NOW - 500,
        lastReadAt: NOW - 1_000,
      } as unknown as SessionMeta,
      {
        id: 'legacy-fallback',
        title: 'Legacy',
        lastMessageAt: NOW,
        unreadMessageAt: undefined,
      } as unknown as SessionMeta,
    ];
    const sessions = statusViewSessionsFromMetas(metas);
    expect('unreadMessageAt' in sessions.find((s) => s.id === 'legacy-fallback')!).toBe(false);

    const layout = buildStatusViewLayout({
      sessions,
      sections: [],
      sectionsLoaded: true,
      canManageSections: true,
      nowMs: NOW,
    });
    const byId = new Map(layout.focus.map((row) => [row.id, row]));
    expect(byId.get('quiet')).toMatchObject({ unread: false, activityAt: NOW });
    expect(byId.get('quiet-woken')).toMatchObject({ unread: false, woken: true });
    expect(byId.get('human-prior-unread')).toMatchObject({ unread: true });
    expect(byId.get('legacy-fallback')).toMatchObject({ unread: true });
  });

  it('resolves archived/tab logical ancestors in statusViewSessionsFromMetas and collects collapsed grandchildren', () => {
    const metas: SessionMeta[] = [
      { id: 'root-a' as SessionId, title: 'A', lastMessageAt: NOW } as SessionMeta,
      { id: 'root-b' as SessionId, title: 'B', lastMessageAt: NOW } as SessionMeta,
      {
        id: 'root-b-tab' as SessionId,
        parentSessionId: 'root-b' as SessionId,
        lastMessageAt: NOW,
      } as SessionMeta,
      {
        id: 'archived-mid' as SessionId,
        isArchived: true,
        parentConversationId: 'root-b' as SessionId,
      } as SessionMeta,
      {
        id: 'archived-detached' as SessionId,
        isArchived: true,
        openedBySessionId: 'root-a' as SessionId,
        parentConversationId: null,
      } as SessionMeta,
      {
        id: 'via-archived' as SessionId,
        parentConversationId: 'archived-mid' as SessionId,
        lastMessageAt: NOW,
      } as SessionMeta,
      {
        id: 'via-archived-detached' as SessionId,
        parentConversationId: 'archived-detached' as SessionId,
        lastMessageAt: NOW,
      } as SessionMeta,
      {
        id: 'via-tab' as SessionId,
        parentConversationId: 'root-b-tab' as SessionId,
        lastMessageAt: NOW,
      } as SessionMeta,
      {
        id: 'grandchild' as SessionId,
        parentConversationId: 'via-tab' as SessionId,
        lastMessageAt: NOW,
      } as SessionMeta,
    ];
    const rows = statusViewSessionsFromMetas(metas);
    expect(rows.find((r) => r.id === 'via-archived')?.openedById).toBe('root-b');
    expect(rows.find((r) => r.id === 'via-archived-detached')?.openedById).toBeNull();
    expect(rows.find((r) => r.id === 'via-tab')?.openedById).toBe('root-b');

    const tree = buildOpenedBySessionTree(rows, {
      getId: (r) => r.id,
      getOpenedBySessionId: (r) => r.openedById,
      isCollapsed: (id) => id === 'root-b',
    });
    const rootBNode = tree.find((node) => node.id === 'root-b');
    expect(rootBNode?.expanded).toBe(false);
    if (rootBNode && !rootBNode.expanded) {
      expect(rootBNode.collapsedChildren.map((c) => c.id)).toEqual([
        'via-archived',
        'via-tab',
        'grandchild',
      ]);
    }
    const rootANode = tree.find((node) => node.id === 'root-a');
    expect(rootANode?.expanded).toBe(true);
    expect(rootANode?.collapsedChildren).toBeUndefined();
  });

  it('computes monotonic activity/unread/settle watermarks without clobbering newer activity or future snoozes', () => {
    expect(
      computeActivityWatermarkPatch({ lastMessageAt: 1_000 }, 2_000, { alertUser: false })
    ).toEqual({ lastMessageAt: 2_000, unreadMessageAt: 1_000 });
    expect(
      computeActivityWatermarkPatch({ lastMessageAt: 2_000, unreadMessageAt: null }, 3_000, {
        alertUser: true,
      })
    ).toEqual({ lastMessageAt: 3_000, unreadMessageAt: 3_000 });
    expect(
      computeActivityWatermarkPatch({ lastMessageAt: 4_000, settledAt: 5_000 }, 4_100, {
        alertUser: false,
        settleIfLatest: true,
      })
    ).toEqual({ lastMessageAt: 4_100, unreadMessageAt: 4_000 });
    expect(
      computeActivityWatermarkPatch({ lastMessageAt: 6_000, snoozedUntil: 9_000 }, 5_000, {
        alertUser: false,
        settleIfLatest: true,
      })
    ).toEqual({});
    expect(
      computeActivityWatermarkPatch({ lastMessageAt: 4_000, snoozedUntil: 9_000 }, 5_000, {
        alertUser: false,
        settleIfLatest: true,
      })
    ).toEqual({ lastMessageAt: 5_000, unreadMessageAt: 4_000 });
    expect(
      computeActivityWatermarkPatch(
        { lastMessageAt: 4_000, settledAt: 4_200, focusRestoredAt: 4_500 },
        5_000,
        {
          alertUser: false,
          settleIfLatest: true,
        }
      )
    ).toEqual({ lastMessageAt: 5_000, unreadMessageAt: 4_000 });
  });

  describe('a sub-conversation is placed by its parent', () => {
    const HOUR = 3_600_000;
    const sections = [
      { id: 'mine', name: 'Mine', orderKey: '80' },
      { id: 'other', name: 'Other', orderKey: '8180' },
    ];
    type Overrides = Partial<StatusViewSession>;
    const row = (id: string, overrides: Overrides = {}): StatusViewSession => ({
      ...statusViewSessionsFromMetas([
        { id, lastMessageAt: NOW - HOUR, lastReadAt: NOW } as SessionMeta,
      ])[0]!,
      ...overrides,
    });
    const child = (id: string, overrides: Overrides = {}) =>
      row(id, { openedById: 'parent', ...overrides });
    const stateOf = (sessions: StatusViewSession[]): StatusViewState => ({
      sessions,
      sections,
      sectionsLoaded: true,
      canManageSections: true,
      nowMs: NOW,
    });
    const env = { nowMs: NOW, randomByte: () => 0 };
    const shape = (sessions: StatusViewSession[]) => {
      const layout = buildStatusViewLayout(stateOf(sessions));
      const ids = (rows: StatusViewLayout['focus']) =>
        rows.map((entry) => [entry.id, ...entry.children.map((nested) => nested.id)]);
      return Object.fromEntries(
        [
          ...layout.pinned.map((entry) => [entry.sectionId ?? 'pinned', ids(entry.rows)] as const),
          ['focus', ids(layout.focus)] as const,
          ['later', ids(layout.later)] as const,
          ['settled', ids(layout.settled)] as const,
        ].filter(([, rows]) => rows.length > 0)
      );
    };

    it('names the unsettled parent of settled children and keeps siblings together', () => {
      const settled = (id: string, at: number, overrides: Overrides = {}) =>
        child(id, { settledAt: NOW - at, ...overrides });
      const placeholders = (sessions: StatusViewSession[]) =>
        buildStatusViewLayout(stateOf(sessions)).settled.map((entry) => [
          entry.id,
          entry.placeholderParentId,
        ]);
      const rows = [
        settled('newest', 1),
        row('between', { settledAt: NOW - 2 }),
        settled('oldest', 3),
        child('open'),
        // Nested two deep, it belongs to the row the list shows its parent under.
        settled('grandchild', 4, { openedById: 'open' }),
      ];
      expect(placeholders([row('parent', { isPinned: true }), ...rows])).toEqual([
        ['newest', 'parent'],
        ['oldest', 'parent'],
        ['grandchild', 'parent'],
        ['between', null],
      ]);
      // A settled parent is there itself; one outside the list has nothing to show.
      expect(placeholders([row('parent', { settledAt: NOW }), ...rows]).slice(0, 2)).toEqual([
        ['parent', null],
        ['between', null],
      ]);
      expect(placeholders([settled('orphan', 1)])).toEqual([['orphan', null]]);
    });

    it.each<[string, Overrides, string]>([
      ['a named section', { isPinned: true, pinSectionId: 'mine' }, 'mine'],
      ['Pinned', { isPinned: true }, 'pinned'],
      ['Focus', {}, 'focus'],
      ['Later', { snoozedUntil: NOW + HOUR }, 'later'],
    ])('follows it into %s whatever the child stored', (_, placement, area) => {
      const parent = row('parent', placement);
      expect(
        shape([
          parent,
          child('plain'),
          child('sectioned', { isPinned: true, pinSectionId: 'other' }),
          child('snoozed', { snoozedUntil: NOW + 2 * HOUR }),
          child('working', { isWorking: true }),
          row('grandchild', { openedById: 'plain' }),
        ])
      ).toEqual({
        [area]: [['parent', 'grandchild', 'plain', 'sectioned', 'snoozed', 'working']],
      });
    });

    it('leaves a settled child, or the children of a settled parent, to themselves', () => {
      expect(
        shape([
          row('parent', { isPinned: true, pinSectionId: 'mine' }),
          child('done', { settledAt: NOW }),
          row('under-done', { openedById: 'done' }),
        ])
      ).toEqual({ mine: [['parent']], focus: [['under-done']], settled: [['done']] });
      expect(
        shape([
          row('parent', { settledAt: NOW }),
          child('active'),
          child('snoozed', { snoozedUntil: NOW + HOUR }),
          child('done', { settledAt: NOW }),
        ])
      ).toEqual({ focus: [['active']], later: [['snoozed']], settled: [['parent', 'done']] });
    });

    it('sorts a child without a key of its own where its settled parent stood', () => {
      expect(
        shape([
          row('top', { orderKey: '7F80' }),
          row('parent', { orderKey: '80', settledAt: NOW }),
          child('unkeyed'),
          child('keyed', { orderKey: '8280' }),
          row('bottom', { orderKey: '8180' }),
        ]).focus
      ).toEqual([['top'], ['unkeyed'], ['bottom'], ['keyed']]);
    });

    it.each([
      ['a', ['x', 'a', 'b', 'c', 'below']],
      ['b', ['a', 'x', 'b', 'c', 'below']],
      ['c', ['a', 'b', 'x', 'c', 'below']],
      ['below', ['a', 'b', 'c', 'x', 'below']],
    ])(
      'drops a row in front of %s among children sharing their settled parent’s place',
      (beforeId, order) => {
        const sessions = [
          row('parent', { orderKey: '80', settledAt: NOW }),
          child('a'),
          child('b'),
          child('c'),
          row('below', { orderKey: '8180' }),
          row('x', { orderKey: '8280' }),
        ];
        const writes = planStatusViewCommand(
          stateOf(sessions),
          { type: 'move', sessionId: 'x', to: { area: 'focus' }, beforeId },
          env
        );
        const patches = new Map(
          writes.map((write) =>
            write.type === 'session' ? [write.sessionId, write.patch] : ['', {}]
          )
        );
        const after = sessions.map((session) => ({ ...session, ...patches.get(session.id) }));
        expect(buildStatusViewLayout(stateOf(after)).focus.map((entry) => entry.id)).toEqual(order);
      }
    );

    it('surfaces a child waiting for approval from a snoozed parent until it is answered', () => {
      const parent = row('parent', { snoozedUntil: NOW + HOUR });
      expect(shape([parent, child('asking', { isWaitingPermission: true })])).toEqual({
        focus: [['asking']],
        later: [['parent']],
      });
      expect(shape([parent, child('asking')])).toEqual({ later: [['parent', 'asking']] });
    });

    it('keeps a child whose parent the list does not show, and a cycle, in their own places', () => {
      expect(shape([child('orphan', { isPinned: true, pinSectionId: 'mine' })])).toEqual({
        mine: [['orphan']],
      });
      expect(
        shape([row('a', { openedById: 'b', isPinned: true }), row('b', { openedById: 'a' })])
      ).toEqual({ pinned: [['a']], focus: [['b']] });
    });

    it('moves the whole tree by writing the parent alone', () => {
      const sessions = [row('parent', { orderKey: '80' }), child('child'), row('next')];
      for (const command of [
        {
          type: 'move',
          sessionId: 'parent',
          to: { area: 'pinned', sectionId: 'mine' },
          beforeId: null,
        },
        { type: 'setPinned', sessionId: 'parent', pinned: true },
        { type: 'snooze', sessionId: 'parent', until: NOW + HOUR, includeOpened: true },
      ] satisfies StatusViewCommand[]) {
        const writes = planStatusViewCommand(stateOf(sessions), command, env);
        expect(writes.map((write) => write.type === 'session' && write.sessionId)).toEqual([
          'parent',
        ]);
      }
    });

    it('places no child on its own, except out of Settled', () => {
      const sessions = [row('parent'), child('child'), child('done', { settledAt: NOW })];
      const plan = (command: StatusViewCommand) =>
        planStatusViewCommand(stateOf(sessions), command, env);
      const into = { area: 'pinned', sectionId: 'mine' } as const;
      for (const sessionId of ['child', 'done']) {
        expect(plan({ type: 'setPinned', sessionId, pinned: true })).toEqual([]);
        expect(plan({ type: 'move', sessionId, to: into, beforeId: null })).toEqual([]);
        expect(plan({ type: 'snooze', sessionId, until: NOW + 1, includeOpened: false })).toEqual(
          []
        );
      }
      expect(plan({ type: 'moveToFocus', sessionId: 'child', includeOpened: false })).toEqual([]);
      expect(plan({ type: 'moveToFocus', sessionId: 'done', includeOpened: false })).not.toEqual(
        []
      );
      expect(plan({ type: 'settle', sessionId: 'child', includeOpened: false })).not.toEqual([]);
    });
  });

  it('unpins a pinned session when settled, moves it to Settled, and returns it to Focus with its orderKey on newer activity', () => {
    const sections = [{ id: 'work', name: 'Work', orderKey: '80' }];
    const initialMetas: SessionMeta[] = [
      {
        id: 'pin-work' as SessionId,
        title: 'Work task',
        lastMessageAt: NOW - 10_000,
        lastReadAt: NOW - 10_000,
        isPinned: true,
        pinSectionId: 'work',
        orderKey: '80',
        snoozedUntil: NOW + 60_000,
      } as SessionMeta,
      {
        id: 'focus-other' as SessionId,
        title: 'Other focus',
        lastMessageAt: NOW - 20_000,
        lastReadAt: NOW - 20_000,
        orderKey: '8180',
      } as SessionMeta,
    ];

    const writes = planStatusViewCommand(
      {
        sessions: statusViewSessionsFromMetas(initialMetas),
        sections,
        sectionsLoaded: true,
        canManageSections: true,
        nowMs: NOW,
      },
      { type: 'settle', sessionId: 'pin-work', includeOpened: false },
      { nowMs: NOW, randomByte: () => 0 }
    );
    expect(writes).toEqual([
      {
        type: 'session',
        sessionId: 'pin-work',
        access: 'manage',
        patch: {
          settledAt: NOW,
          snoozedUntil: null,
          isPinned: false,
          pinSectionId: null,
        },
      },
    ]);

    const settledMetas = initialMetas.map((meta) =>
      meta.id === 'pin-work'
        ? {
            ...meta,
            ...statusViewPatchToMeta(writes[0]!.type === 'session' ? writes[0]!.patch : {}),
          }
        : meta
    );
    const settledTarget = settledMetas.find((meta) => meta.id === 'pin-work')!;
    expect(settledTarget.isPinned).toBe(false);
    expect(settledTarget.pinSectionId).toBeUndefined();
    expect(settledTarget.orderKey).toBe('80');
    expect(settledTarget.settledAt).toBe(NOW);
    expect(settledTarget.snoozedUntil).toBeUndefined();

    const settledLayout = buildStatusViewLayout({
      sessions: statusViewSessionsFromMetas(settledMetas),
      sections,
      sectionsLoaded: true,
      canManageSections: true,
      nowMs: NOW,
    });
    expect(settledLayout.pinned.flatMap((section) => section.rows.map((r) => r.id))).toEqual([]);
    expect(settledLayout.settled.map((row) => row.id)).toEqual(['pin-work']);
    expect(settledLayout.focus.map((row) => row.id)).toEqual(['focus-other']);

    const repliedMetas = settledMetas.map((meta) =>
      meta.id === 'pin-work' ? { ...meta, lastMessageAt: NOW + 5_000 } : meta
    );
    const repliedLayout = buildStatusViewLayout({
      sessions: statusViewSessionsFromMetas(repliedMetas),
      sections,
      sectionsLoaded: true,
      canManageSections: true,
      nowMs: NOW + 5_000,
    });
    expect(repliedLayout.pinned.flatMap((section) => section.rows.map((r) => r.id))).toEqual([]);
    expect(repliedLayout.settled.map((row) => row.id)).toEqual([]);
    expect(repliedLayout.focus.map((row) => row.id)).toEqual(['pin-work', 'focus-other']);
  });
});

describe('Settled is an explicit decision', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const row = (id: string, overrides: Partial<StatusViewLayoutInput['sessions'][number]> = {}) => ({
    id,
    title: id,
    lastMessageAt: NOW - 60_000,
    lastReadAt: NOW - 60_000,
    isPinned: false,
    pinSectionId: null,
    orderKey: null,
    snoozedUntil: null,
    settledAt: null,
    focusRestoredAt: null,
    openedById: null,
    isWorking: false,
    isWaitingPermission: false,
    canManage: true,
    canPrefer: true,
    ...overrides,
  });
  const layoutOf = (sessions: StatusViewLayoutInput['sessions']) =>
    buildStatusViewLayout({
      sessions,
      sections: [],
      sectionsLoaded: true,
      canManageSections: true,
      nowMs: NOW,
    });

  it('keeps a conversation quiet for seven days in Focus and marks it idle instead of settling it', () => {
    const layout = layoutOf([
      row('quiet', { lastMessageAt: NOW - 30 * DAY, lastReadAt: NOW - 30 * DAY }),
      row('fresh'),
    ]);
    expect(layout.settled).toEqual([]);
    expect(layout.focus.map((r) => [r.id, r.idle])).toEqual([
      ['fresh', false],
      ['quiet', true],
    ]);
  });

  it('does not mark a working, waiting, restored or settled conversation idle', () => {
    const old = { lastMessageAt: NOW - 30 * DAY, lastReadAt: NOW - 30 * DAY };
    const layout = layoutOf([
      row('working', { ...old, isWorking: true }),
      row('waiting', { ...old, isWaitingPermission: true }),
      row('restored', { ...old, focusRestoredAt: NOW - DAY }),
      row('settled', { ...old, settledAt: NOW - 20 * DAY }),
    ]);
    expect(layout.focus.every((r) => !r.idle)).toBe(true);
    expect(layout.settled.map((r) => [r.id, r.idle])).toEqual([['settled', false]]);
  });

  it('schedules the next change for when a Focus row turns idle', () => {
    const layout = layoutOf([row('soon', { lastMessageAt: NOW - 7 * DAY + 60_000 })]);
    expect(layout.focus[0]?.idle).toBe(false);
    expect(layout.nextChangeAt).toBe(NOW + 60_000);
  });

  it('orders Settled by when each conversation was settled, newest first', () => {
    const layout = layoutOf([
      row('settled-long-ago-recent-activity', {
        lastMessageAt: NOW - DAY,
        settledAt: NOW - DAY + 1,
      }),
      row('settled-just-now-old-activity', { lastMessageAt: NOW - 10 * DAY, settledAt: NOW }),
    ]);
    expect(layout.settled.map((r) => r.id)).toEqual([
      'settled-just-now-old-activity',
      'settled-long-ago-recent-activity',
    ]);
  });
});

describe('one parent rule for every surface', () => {
  type Rec = {
    id: string;
    parentConversationId?: string | null;
    openedBySessionId?: string | null;
    openedByRootSessionId?: string | null;
    parentSessionId?: string | null;
    archived?: boolean;
  };
  const parentOf = (records: Rec[], id: string) => {
    const byId = new Map(records.map((r) => [r.id, r]));
    return resolveStatusViewParentRowId(
      byId.get(id)!,
      (key) => byId.get(key),
      (r) => !r.parentSessionId && !r.archived
    );
  };

  it('prefers a set parentConversationId, and null detaches', () => {
    const records: Rec[] = [
      { id: 'a' },
      { id: 'b' },
      { id: 'moved', openedBySessionId: 'a', parentConversationId: 'b' },
      { id: 'detached', openedBySessionId: 'a', parentConversationId: null },
    ];
    expect(parentOf(records, 'moved')).toBe('b');
    expect(parentOf(records, 'detached')).toBeNull();
  });

  it('maps a Tab opener to the conversation that owns the Tab', () => {
    const records: Rec[] = [
      { id: 'owner' },
      { id: 'tab', parentSessionId: 'owner' },
      { id: 'child', openedBySessionId: 'tab', openedByRootSessionId: 'owner' },
    ];
    expect(parentOf(records, 'child')).toBe('owner');
  });

  it('uses the recorded root when the Tab opener is not known locally', () => {
    const records: Rec[] = [
      { id: 'owner' },
      { id: 'child', openedBySessionId: 'gone-tab', openedByRootSessionId: 'owner' },
    ];
    expect(parentOf(records, 'child')).toBe('owner');
  });

  it('passes over archived ancestors to the nearest kept one', () => {
    const records: Rec[] = [
      { id: 'root' },
      { id: 'archived-mid', openedBySessionId: 'root', archived: true },
      { id: 'child', openedBySessionId: 'archived-mid' },
    ];
    expect(parentOf(records, 'child')).toBe('root');
  });

  it('ends a cycle instead of looping', () => {
    const records: Rec[] = [
      { id: 'x', openedBySessionId: 'y', archived: true },
      { id: 'y', openedBySessionId: 'x', archived: true },
      { id: 'child', openedBySessionId: 'x' },
    ];
    expect(parentOf(records, 'child')).toBeNull();
  });
});
