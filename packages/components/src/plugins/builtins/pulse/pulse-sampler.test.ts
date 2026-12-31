import { describe, expect, it } from 'vitest';
import type { SessionRef, SessionSummary, SessionTurnRecord } from '@lody/plugin-sdk/client';
import { buildWorkspacePulse } from './model';
import { mergeSampledTurns, sampleEntryStale } from './use-pulse-sampler';

function turn(overrides: Partial<SessionTurnRecord> & { turnId: string }): SessionTurnRecord {
  return {
    role: 'assistant',
    previewText: '',
    createdAt: 0,
    finished: true,
    proseMarkdown: '',
    toolCalls: [],
    subagentRuns: [],
    ...overrides,
  };
}

function session(overrides: Partial<SessionSummary> & { sessionId: string }): SessionSummary {
  const { sessionId, ...rest } = overrides;
  return {
    session: { workspaceId: 'ws', machineId: 'm', sessionId } as SessionRef,
    title: sessionId,
    status: 'idle',
    machinePresence: 'online',
    isMine: true,
    userId: 'u',
    archived: false,
    createdAt: 0,
    updatedAt: 0,
    pullRequests: [],
    ...rest,
  };
}

describe('mergeSampledTurns', () => {
  it('keeps turns that aged out of the fetched window instead of dropping them', () => {
    const old = turn({ turnId: 'old', createdAt: 100, endedAt: 200 });
    const shared = turn({ turnId: 'shared', createdAt: 300, endedAt: 400 });
    const cached = [old, shared];
    // Simulate a refetch whose 80-turn window slid: `old` is gone, `shared`
    // refreshed, `new` appended.
    const fresh = [
      turn({ turnId: 'shared', createdAt: 300, endedAt: 450 }),
      turn({ turnId: 'new', createdAt: 500, endedAt: 600 }),
    ];
    const merged = mergeSampledTurns(cached, fresh);
    expect(merged.map((t) => t.turnId)).toEqual(['old', 'shared', 'new']);
    expect(merged[1]!.endedAt).toBe(450);
  });

  it('does not duplicate turns present in both cached and fresh pages', () => {
    const a = turn({ turnId: 'a' });
    const merged = mergeSampledTurns([a], [turn({ turnId: 'a' }), turn({ turnId: 'b' })]);
    expect(merged.map((t) => t.turnId)).toEqual(['a', 'b']);
  });
});

describe('sampleEntryStale', () => {
  const entry = {
    updatedAt: 1000,
    status: 'busy' as const,
    fetchedAt: 10_000,
    turns: [],
  };

  it('refetches active sessions only after the freshness floor', () => {
    const busy = { updatedAt: 2000, status: 'busy' as const };
    expect(sampleEntryStale(entry, busy, 10_000 + 5_000)).toBe(false);
    expect(sampleEntryStale(entry, busy, 10_000 + 15_000)).toBe(true);
  });

  it('refetches idle sessions on any updatedAt change', () => {
    expect(sampleEntryStale(entry, { updatedAt: 2000, status: 'idle' }, 10_000 + 5_000)).toBe(true);
  });

  it('treats unchanged sessions as fresh', () => {
    expect(sampleEntryStale(entry, { updatedAt: 1000, status: 'busy' }, 10_000 + 60_000)).toBe(
      false
    );
  });

  it('treats a missing entry as stale', () => {
    expect(sampleEntryStale(undefined, { updatedAt: 1000, status: 'idle' }, 0)).toBe(true);
  });
});

describe('buildWorkspacePulse daily intensity', () => {
  const nowMs = new Date(2026, 11, 18, 12, 0, 0).getTime();

  function pulseFor(turns: readonly SessionTurnRecord[]) {
    const s = session({ sessionId: 's1', createdAt: nowMs - 40 * 86_400_000, updatedAt: nowMs });
    return buildWorkspacePulse({
      sessions: [s],
      sampledTurnsBySessionId: new Map([['s1', turns]]),
      machines: [],
      projects: [],
      roles: [],
      schedules: [],
      range: '30d',
      nowMs,
    });
  }

  it('merges concurrent turns so a day never exceeds its wall-clock hours', () => {
    const dayStart = new Date(2026, 11, 15, 0, 0, 0).getTime();
    // 13 agents running the same 24h span: raw sum would be 312h.
    const turns = Array.from({ length: 13 }, (_, i) =>
      turn({
        turnId: `t${i}`,
        createdAt: dayStart,
        endedAt: dayStart + 24 * 3_600_000,
      })
    );
    const model = pulseFor(turns);
    const bucket = model.cadence.buckets.find((b) => b.dayStartMs === dayStart);
    expect(bucket).toBeDefined();
    expect(bucket!.agentMs).toBeLessThanOrEqual(24 * 3_600_000);
    expect(bucket!.agentMs).toBe(24 * 3_600_000);
  });

  it('attributes disjoint concurrent turns to the day by merged span, not sum', () => {
    const dayStart = new Date(2026, 11, 15, 0, 0, 0).getTime();
    // Two disjoint 6h blocks plus one overlapping 6h block: merged span 18h,
    // raw sum would be 18h too — use three overlapping pairs instead:
    // two turns 0-12h and one turn 6-18h → merged 18h, raw sum 30h.
    const turns = [
      turn({ turnId: 'a', createdAt: dayStart, endedAt: dayStart + 12 * 3_600_000 }),
      turn({ turnId: 'b', createdAt: dayStart, endedAt: dayStart + 12 * 3_600_000 }),
      turn({
        turnId: 'c',
        createdAt: dayStart + 6 * 3_600_000,
        endedAt: dayStart + 18 * 3_600_000,
      }),
    ];
    const model = pulseFor(turns);
    const bucket = model.cadence.buckets.find((b) => b.dayStartMs === dayStart);
    expect(bucket!.agentMs).toBe(18 * 3_600_000);
  });

  it('splits a turn crossing midnight across both days', () => {
    const dayStart = new Date(2026, 11, 15, 0, 0, 0).getTime();
    const turns = [
      turn({
        turnId: 'x',
        createdAt: dayStart + 20 * 3_600_000, // 20:00 day 15
        endedAt: dayStart + 28 * 3_600_000, // 04:00 day 16
      }),
    ];
    const model = pulseFor(turns);
    const day15 = model.cadence.buckets.find((b) => b.dayStartMs === dayStart);
    const day16 = model.cadence.buckets.find((b) => b.dayStartMs === dayStart + 86_400_000);
    expect(day15!.agentMs).toBe(4 * 3_600_000);
    expect(day16!.agentMs).toBe(4 * 3_600_000);
  });
});
