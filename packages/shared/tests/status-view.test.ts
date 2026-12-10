import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  buildOpenedBySessionTree,
  buildSnoozePresets,
  buildStatusViewLayout,
  computeActivityWatermarkPatch,
  formatSnoozeCountdown,
  planStatusViewCommand,
  statusViewPatchToMeta,
  statusViewSessionsFromMetas,
  type StatusViewCommand,
  type StatusViewLayout,
  type StatusViewLayoutInput,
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
    expect(byId.get('quiet-woken')).toMatchObject({ unread: true, woken: true });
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
        ? { ...meta, ...statusViewPatchToMeta(writes[0]!.type === 'session' ? writes[0]!.patch : {}) }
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
