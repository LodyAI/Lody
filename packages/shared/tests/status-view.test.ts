import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  buildOpenedBySessionTree,
  buildSnoozePresets,
  buildStatusViewLayout,
  formatSnoozeCountdown,
  planStatusViewCommand,
  statusViewSessionsFromMetas,
  statusViewUnread,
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

describe('logical parent and quiet unread behavior in status view', () => {
  it('suppresses unread when unreadMessageAt is null while still waking on expired snooze', () => {
    expect(
      statusViewUnread({ lastMessageAt: NOW, unreadMessageAt: null, lastReadAt: null }, NOW)
    ).toBe(false);
    expect(
      statusViewUnread(
        {
          lastMessageAt: NOW,
          unreadMessageAt: null,
          lastReadAt: NOW - 1000,
          snoozedUntil: NOW - 10,
        },
        NOW
      )
    ).toBe(true);
    expect(
      statusViewUnread(
        { lastMessageAt: NOW, unreadMessageAt: NOW - 500, lastReadAt: NOW - 1000 },
        NOW
      )
    ).toBe(true);
    expect(
      statusViewUnread(
        { lastMessageAt: NOW, unreadMessageAt: NOW - 500, lastReadAt: NOW - 500 },
        NOW
      )
    ).toBe(false);
    // Legacy metadata without unreadMessageAt still falls back to lastMessageAt.
    expect(statusViewUnread({ lastMessageAt: NOW, lastReadAt: null }, NOW)).toBe(true);
  });

  it('uses parentConversationId over openedBySessionId in statusViewSessionsFromMetas and preserves collapsedChildren', () => {
    const metas: SessionMeta[] = [
      {
        id: 'root-a' as SessionId,
        title: 'A',
        lastMessageAt: NOW,
        createdAt: '2026-01-01T00:00:00Z',
      } as SessionMeta,
      {
        id: 'root-b' as SessionId,
        title: 'B',
        lastMessageAt: NOW,
        createdAt: '2026-01-01T00:00:00Z',
      } as SessionMeta,
      {
        id: 'detached' as SessionId,
        title: 'Detached',
        openedBySessionId: 'root-a' as SessionId,
        parentConversationId: null,
        lastMessageAt: NOW,
        unreadMessageAt: NOW,
      } as SessionMeta,
      {
        id: 'reparented' as SessionId,
        title: 'Reparented',
        openedBySessionId: 'root-a' as SessionId,
        parentConversationId: 'root-b' as SessionId,
        lastMessageAt: NOW,
        unreadMessageAt: null,
      } as SessionMeta,
    ];
    const rows = statusViewSessionsFromMetas(metas);
    expect(rows.find((r) => r.id === 'detached')?.openedById).toBeNull();
    expect(rows.find((r) => r.id === 'reparented')?.openedById).toBe('root-b');
    expect(rows.find((r) => r.id === 'reparented')?.unreadMessageAt).toBeNull();

    const tree = buildOpenedBySessionTree(rows, {
      getId: (r) => r.id,
      getOpenedBySessionId: (r) => r.openedById,
      isCollapsed: (id) => id === 'root-b',
    });
    const rootBNode = tree.find((node) => node.id === 'root-b');
    expect(rootBNode?.expanded).toBe(false);
    expect(rootBNode?.collapsedChildren?.map((c) => c.id)).toEqual(['reparented']);
    expect(tree.some((node) => node.id === 'reparented')).toBe(false);
  });
});
