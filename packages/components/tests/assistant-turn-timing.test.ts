import { describe, expect, it } from 'vitest';
import {
  buildAssistantTurnTimingRows,
  formatAssistantTurnOutputTpsNumber,
  formatWorkedDuration,
  LIVE_SYNC_SETTLE_MS,
  MIN_TURN_TPS_DURATION_MS,
  MIN_WORKED_DURATION_MS,
  resolveAssistantTurnOutputTps,
  resolveTurnLiveness,
  resolveTurnSilenceMs,
  TURN_SILENCE_NOTICE_MS,
} from '../src/components/ai-gui/assistant-turn-timing';

const OPENED = '2026-10-15T10:41:02.000Z';
const OPENED_MS = Date.parse(OPENED);
const UNITS = { hour: 'h', minute: 'm', second: 's', separator: ' ' };

describe('buildAssistantTurnTimingRows', () => {
  const updated = { kind: 'updated', sinceMs: 12_000, stale: false } as const;

  it('reports a finished turn as started, ended and its Worked-for duration, without liveness', () => {
    const rows = buildAssistantTurnTimingRows(
      { timestamp: OPENED, endedAt: OPENED_MS + 90_000, permissionWaitMs: 30_000 },
      { liveness: null, nowMs: OPENED_MS + 3_600_000 }
    );
    expect(rows).toEqual([
      { kind: 'started', atMs: OPENED_MS, runningMs: null },
      { kind: 'ended', atMs: OPENED_MS + 90_000 },
      // Same quantity as "Worked for": the permission wait is not work.
      { kind: 'duration', durationMs: 60_000 },
    ]);
  });

  it('shows an unfinished turn nothing is running as only started', () => {
    expect(
      buildAssistantTurnTimingRows(
        { timestamp: OPENED },
        { liveness: null, nowMs: OPENED_MS + 3 * 86_400_000 }
      )
    ).toEqual([{ kind: 'started', atMs: OPENED_MS, runningMs: null }]);
  });
});

describe('resolveTurnLiveness', () => {
  const LIVE_SINCE = OPENED_MS;
  const base = {
    activity: 'working',
    sync: 'live',
    liveSince: LIVE_SINCE,
    lastUpdateAt: LIVE_SINCE + 5_000,
    nowMs: LIVE_SINCE + 17_000,
  } as const;

  it('never dates a catch-up batch: changes before or just after live sync began do not count', () => {
    expect(resolveTurnLiveness({ ...base, lastUpdateAt: LIVE_SINCE - 60_000 })).toEqual({
      kind: 'noUpdateYet',
    });
    expect(
      resolveTurnLiveness({ ...base, lastUpdateAt: LIVE_SINCE + LIVE_SYNC_SETTLE_MS - 1 })
    ).toEqual({ kind: 'noUpdateYet' });
    expect(resolveTurnLiveness({ ...base, lastUpdateAt: null })).toEqual({ kind: 'noUpdateYet' });
  });

  it('uses daemon presence lastOutputAt across switches, catch-up and syncing while keeping newer live stamps', () => {
    const presenceAt = LIVE_SINCE - 90_000;
    expect(
      resolveTurnLiveness({
        ...base,
        sync: 'syncing',
        liveSince: null,
        lastUpdateAt: null,
        presenceLastOutputAt: presenceAt,
        nowMs: LIVE_SINCE,
      })
    ).toEqual({ kind: 'updated', sinceMs: 90_000, stale: true });

    // Catch-up batch cannot mask the real daemon output timestamp.
    expect(
      resolveTurnLiveness({
        ...base,
        lastUpdateAt: LIVE_SINCE + LIVE_SYNC_SETTLE_MS - 1,
        presenceLastOutputAt: presenceAt,
        nowMs: LIVE_SINCE + 2_000,
      })
    ).toEqual({ kind: 'updated', sinceMs: 92_000, stale: true });

    // Newer live output beats an older 30s presence heartbeat.
    expect(
      resolveTurnLiveness({
        ...base,
        presenceLastOutputAt: presenceAt,
      })
    ).toEqual({ kind: 'updated', sinceMs: 12_000, stale: false });

    // Offline and waiting-on-user still take precedence over presenceLastOutputAt.
    expect(
      resolveTurnLiveness({
        ...base,
        sync: 'offline',
        presenceLastOutputAt: presenceAt,
      })
    ).toEqual({ kind: 'offline' });
    expect(
      resolveTurnLiveness({
        ...base,
        activity: 'awaitingUser',
        presenceLastOutputAt: presenceAt,
      })
    ).toEqual({ kind: 'awaitingUser' });
  });
});

describe('resolveTurnSilenceMs', () => {
  it('reports silence only for output received live, past the notice threshold', () => {
    const at = (sinceMs: number) => ({ kind: 'updated', sinceMs, stale: true }) as const;
    expect(resolveTurnSilenceMs(at(TURN_SILENCE_NOTICE_MS - 1))).toBeNull();
    expect(resolveTurnSilenceMs(at(250_000))).toBe(250_000);
    expect(resolveTurnSilenceMs({ kind: 'awaitingUser' })).toBeNull();
    expect(resolveTurnSilenceMs({ kind: 'offline' })).toBeNull();
    expect(resolveTurnSilenceMs({ kind: 'noUpdateYet' })).toBeNull();
  });
});

describe('assistant turn output TPS', () => {
  it('computes average output + reasoning tokens per second and rejects zero-output or sub-second turns', () => {
    expect(
      resolveAssistantTurnOutputTps({ outputTokens: 8_640, reasoningOutputTokens: 2_112 }, 72_000)
    ).toBeCloseTo(149.3333, 3);
    expect(
      resolveAssistantTurnOutputTps(
        { outputTokens: 500, reasoningOutputTokens: 0 },
        MIN_TURN_TPS_DURATION_MS - 1
      )
    ).toBeNull();
    expect(
      resolveAssistantTurnOutputTps({ outputTokens: 0, reasoningOutputTokens: 0 }, 10_000)
    ).toBeNull();
    expect(
      resolveAssistantTurnOutputTps({ outputTokens: 500, reasoningOutputTokens: 0 }, null)
    ).toBeNull();
  });

  it('formats locale-aware rates with a <0.1 floor and no decimals at 1,000+', () => {
    expect(formatAssistantTurnOutputTpsNumber(0.04, 'en')).toBe('<0.1');
    expect(formatAssistantTurnOutputTpsNumber(0.04, 'fr')).toBe('<0,1');
    expect(formatAssistantTurnOutputTpsNumber(149.33, 'en')).toBe('149.3');
    expect(formatAssistantTurnOutputTpsNumber(50, 'zh-CN')).toBe('50');
    expect(formatAssistantTurnOutputTpsNumber(1250.4, 'en')).toBe('1,250');
  });
});

describe('formatWorkedDuration', () => {
  it('suppresses sub-second durations so live and finished labels never print 0s', () => {
    expect(formatWorkedDuration(null, UNITS)).toBe('');
    expect(formatWorkedDuration(-50, UNITS)).toBe('');
    expect(formatWorkedDuration(0, UNITS)).toBe('');
    expect(formatWorkedDuration(MIN_WORKED_DURATION_MS - 1, UNITS)).toBe('');
    expect(formatWorkedDuration(MIN_WORKED_DURATION_MS, UNITS)).toBe('1s');
    expect(formatWorkedDuration(65_000, UNITS)).toBe('1m 05s');
  });
});
