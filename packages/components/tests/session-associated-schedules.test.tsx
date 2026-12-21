// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  scheduleOwnSessionId,
  type MachineId,
  type PendingScheduledTask,
  type ScheduleRegistryRow,
  type ScheduleRuntimeRow,
  type SessionId,
} from '@lody/shared';
import {
  resolveSessionScheduleSource,
  selectSessionAssociatedSchedules,
  type SessionAssociatedSchedule,
} from '../src/components/sessions/session-associated-schedules';
import { SessionInfoBar } from '../src/components/sessions/session-info-bar';
import { createTestI18n, withTestI18n } from './test-i18n';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const FIXED_NOW = Date.parse('2026-12-18T10:00:00.000Z');
const SESSION_ID = 'session-target-1' as SessionId;
const OTHER_SESSION_ID = 'session-other-2' as SessionId;
const MACHINE_ID = 'machine-1' as MachineId;

const CONTEXT_LESS_PROPS = {
  status: null,
  projectName: null,
  branch: null,
  workspaceLocation: null,
  pr: null,
  diffStat: null,
} as const;

function makeRow(overrides: Partial<ScheduleRegistryRow> = {}): ScheduleRegistryRow {
  return {
    scheduleId: 'sched-1',
    title: 'Daily digest',
    ownerId: 'user-owner',
    machineId: MACHINE_ID,
    enabled: true,
    activationId: 'act-1',
    activeFrom: FIXED_NOW - 60_000,
    trigger: { kind: 'cron', expression: '0 12 * * *', timeZone: 'UTC' },
    destination: { kind: 'existing_session', sessionId: SESSION_ID },
    agentConfigId: 'agent-1',
    createdAt: FIXED_NOW - 120_000,
    updatedAt: FIXED_NOW - 60_000,
    definitionFingerprint: 'fp-1',
    ...overrides,
  };
}

function makeRuntime(
  row: ScheduleRegistryRow,
  overrides: Partial<ScheduleRuntimeRow> = {}
): ScheduleRuntimeRow {
  return {
    scheduleId: row.scheduleId,
    machineId: row.machineId,
    activationId: row.activationId,
    observedDefinitionFingerprint: row.definitionFingerprint,
    updatedAt: FIXED_NOW,
    ...overrides,
  };
}

describe('selectSessionAssociatedSchedules', () => {
  const machines = new Map<MachineId, { timeZone?: string }>([
    [MACHINE_ID, { timeZone: 'Asia/Shanghai' }],
  ]);

  it('includes existing_session and current-epoch own_session targets across owners and excludes others', () => {
    const ownEpoch1Session = scheduleOwnSessionId('sched-own', 1);
    const existing = makeRow({
      scheduleId: 'sched-existing',
      title: 'Collaborator check-in',
      ownerId: 'user-collaborator',
      destination: { kind: 'existing_session', sessionId: ownEpoch1Session },
      trigger: { kind: 'interval', everyMs: 3_600_000, anchorAt: '2026-12-18T10:30:00.000Z' },
    });
    const ownCurrent = makeRow({
      scheduleId: 'sched-own',
      title: 'Own chat task',
      destination: { kind: 'own_session', epoch: 1 },
      trigger: { kind: 'cron', expression: '0 11 * * *', timeZone: 'UTC' },
    });
    const ownBumped = makeRow({
      scheduleId: 'sched-own-bumped',
      title: 'Bumped epoch',
      destination: { kind: 'own_session', epoch: 2 },
    });
    const newSession = makeRow({
      scheduleId: 'sched-new',
      title: 'New chat each run',
      destination: { kind: 'new_session' },
    });
    const otherSession = makeRow({
      scheduleId: 'sched-other',
      title: 'Other chat',
      destination: { kind: 'existing_session', sessionId: OTHER_SESSION_ID },
    });

    const opened: string[] = [];
    const result = selectSessionAssociatedSchedules({
      sessionId: ownEpoch1Session,
      rows: [existing, ownCurrent, ownBumped, newSession, otherSession],
      runtimes: [],
      machines,
      now: FIXED_NOW,
      onOpenSchedule: (id) => opened.push(id),
    });

    expect(result.map((item) => item.scheduleId)).toEqual(['sched-existing', 'sched-own']);
    expect(result[0]?.timeZone).toBe('Asia/Shanghai');
    expect(result[0]?.nextRunAt).toBe(Date.parse('2026-12-18T10:30:00.000Z'));
    expect(result[0]?.recurring).toBe(true);
    expect(result[1]?.timeZone).toBe('UTC');
    expect(result[1]?.nextRunAt).toBe(Date.parse('2026-12-18T11:00:00.000Z'));

    result[1]?.onOpen?.();
    expect(opened).toEqual(['sched-own']);
  });

  it('excludes scheduled messages, paused schedules, manual triggers, and already-dispatched once schedules', () => {
    const scheduledMsg = makeRow({
      scheduleId: 'sched-msg',
      scheduledMessage: true,
      trigger: { kind: 'once', at: '2026-12-18T11:00:00.000Z' },
    });
    const paused = makeRow({
      scheduleId: 'sched-paused',
      enabled: false,
    });
    const manual = makeRow({
      scheduleId: 'sched-manual',
      trigger: { kind: 'manual' },
    });
    const dispatchedOnce = makeRow({
      scheduleId: 'sched-once-done',
      trigger: { kind: 'once', at: '2026-12-18T09:00:00.000Z' },
    });
    const staleRuntimeOnce = makeRow({
      scheduleId: 'sched-once-re-edited',
      title: 'Re-edited once',
      activationId: 'act-2',
      definitionFingerprint: 'fp-2',
      trigger: { kind: 'once', at: '2026-12-18T11:15:00.000Z' },
    });
    const pastDueOfflineOnce = makeRow({
      scheduleId: 'sched-once-past-due',
      title: 'Past due catch-up',
      trigger: { kind: 'once', at: '2026-12-18T09:45:00.000Z' },
    });
    const blockedOnce = makeRow({
      scheduleId: 'sched-once-blocked',
      title: 'Blocked once',
      trigger: { kind: 'once', at: '2026-12-18T09:50:00.000Z' },
    });

    const result = selectSessionAssociatedSchedules({
      sessionId: SESSION_ID,
      rows: [
        scheduledMsg,
        paused,
        manual,
        dispatchedOnce,
        staleRuntimeOnce,
        pastDueOfflineOnce,
        blockedOnce,
      ],
      runtimes: [
        makeRuntime(dispatchedOnce, {
          lastDispatch: {
            scheduledFor: Date.parse('2026-12-18T09:00:00.000Z'),
            dispatchedAt: Date.parse('2026-12-18T09:00:02.000Z'),
            sessionId: SESSION_ID,
          },
        }),
        // Stale runtime from an older activation must NOT match or hide the re-edited once row.
        makeRuntime(staleRuntimeOnce, {
          activationId: 'act-1',
          lastDispatch: {
            scheduledFor: Date.parse('2026-12-18T08:00:00.000Z'),
            dispatchedAt: Date.parse('2026-12-18T08:00:01.000Z'),
            sessionId: SESSION_ID,
          },
        }),
        makeRuntime(blockedOnce, {
          queueState: 'blocked',
          blockedCode: 'machine_offline',
        }),
      ],
      machines,
      now: FIXED_NOW,
    });

    expect(result.map((item) => item.scheduleId)).toEqual([
      'sched-once-past-due',
      'sched-once-blocked',
      'sched-once-re-edited',
    ]);
    expect(result[0]?.recurring).toBe(false);
    expect(result[0]?.nextRunAt).toBe(Date.parse('2026-12-18T09:45:00.000Z'));
    expect(result[1]?.queueState).toBe('blocked');
    expect(result[1]?.blockedCode).toBe('machine_offline');
    expect(result[2]?.nextRunAt).toBe(Date.parse('2026-12-18T11:15:00.000Z'));
  });

  it('prefers finite runtime.nextScheduledAt over client fallback and sorts deterministically', () => {
    const withRuntime = makeRow({
      scheduleId: 'sched-b',
      title: 'Beta',
      trigger: { kind: 'cron', expression: '0 15 * * *', timeZone: 'UTC' },
    });
    const tieAlpha = makeRow({
      scheduleId: 'sched-z',
      title: 'Alpha',
      trigger: { kind: 'once', at: '2026-12-18T10:30:00.000Z' },
    });
    const tieAlphaSecond = makeRow({
      scheduleId: 'sched-a',
      title: 'Alpha',
      trigger: { kind: 'once', at: '2026-12-18T10:30:00.000Z' },
    });

    const result = selectSessionAssociatedSchedules({
      sessionId: SESSION_ID,
      rows: [withRuntime, tieAlpha, tieAlphaSecond],
      runtimes: [
        makeRuntime(withRuntime, {
          nextScheduledAt: Date.parse('2026-12-18T10:15:00.000Z'),
        }),
      ],
      machines,
      now: FIXED_NOW,
    });

    expect(result.map((item) => item.scheduleId)).toEqual(['sched-b', 'sched-a', 'sched-z']);
    expect(result[0]?.nextRunAt).toBe(Date.parse('2026-12-18T10:15:00.000Z'));
  });

  it('deduplicates scheduleSource only when session.scheduleId is covered by associatedSchedules', () => {
    const ownSessionId = scheduleOwnSessionId('sched-own', 1);
    const activeOwn = makeRow({
      scheduleId: 'sched-own',
      title: 'Own recurring task',
      destination: { kind: 'own_session', epoch: 1 },
    });
    const pausedOwn = makeRow({
      scheduleId: 'sched-own',
      title: 'Own recurring task',
      enabled: false,
      destination: { kind: 'own_session', epoch: 1 },
    });
    const bumpedOwn = makeRow({
      scheduleId: 'sched-own',
      title: 'Own recurring task',
      destination: { kind: 'own_session', epoch: 2 },
    });
    const newSessionTask = makeRow({
      scheduleId: 'sched-new',
      title: 'Fresh chat task',
      destination: { kind: 'new_session' },
    });

    const activeAssociated = selectSessionAssociatedSchedules({
      sessionId: ownSessionId,
      rows: [activeOwn],
      runtimes: [],
      machines,
      now: FIXED_NOW,
    });
    expect(
      resolveSessionScheduleSource({
        sessionScheduleId: 'sched-own',
        rows: [activeOwn],
        associatedSchedules: activeAssociated,
        fallbackTitle: 'Scheduled task',
        onOpenSchedule: () => {},
      })
    ).toBeNull();

    for (const [rows, sid, expectedTitle] of [
      [[pausedOwn], 'sched-own', 'Own recurring task'],
      [[bumpedOwn], 'sched-own', 'Own recurring task'],
      [[newSessionTask], 'sched-new', 'Fresh chat task'],
    ] as const) {
      const associated = selectSessionAssociatedSchedules({
        sessionId: ownSessionId,
        rows,
        runtimes: [],
        machines,
        now: FIXED_NOW,
      });
      const source = resolveSessionScheduleSource({
        sessionScheduleId: sid,
        rows,
        associatedSchedules: associated,
        fallbackTitle: 'Scheduled task',
        onOpenSchedule: () => {},
      });
      expect(source?.title).toBe(expectedTitle);
    }
  });
});

describe('SessionInfoBar associatedSchedules', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  it('renders a single associated schedule, ticks adaptively, opens popover, and navigates on click', () => {
    const i18n = createTestI18n({ language: 'en' });
    const onOpen = vi.fn();
    const schedule: SessionAssociatedSchedule = {
      scheduleId: 'sched-1',
      title: 'Morning standup',
      trigger: { kind: 'cron', expression: '0 11 * * *', timeZone: 'UTC' },
      timeZone: 'UTC',
      nextRunAt: FIXED_NOW + 60_000,
      recurring: true,
      onOpen,
    };

    act(() =>
      root.render(
        withTestI18n(
          <SessionInfoBar {...CONTEXT_LESS_PROPS} associatedSchedules={[schedule]} />,
          i18n
        )
      )
    );

    expect(container.textContent).toContain('1m');
    expect(container.textContent).toContain('Morning standup');

    // Inside the 90s fine-grained window, the countdown ticks every second.
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(container.textContent).toContain('50s');

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Scheduled tasks"]'
    );
    expect(trigger).not.toBeNull();
    act(() => trigger!.click());

    const popover = document.body.querySelector('[role="dialog"]');
    expect(popover).not.toBeNull();
    expect(popover!.textContent).toContain('Morning standup');
    expect(popover!.textContent).toContain('Every day at');
    expect(popover!.textContent).toContain('Runs ');

    const rowButton = popover!.querySelector<HTMLButtonElement>(
      'button[aria-label="Morning standup"]'
    );
    expect(rowButton).not.toBeNull();
    act(() => rowButton!.click());

    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  });

  it('omits redundant next-run text for plain once schedules and shows blocked attention details', () => {
    const i18n = createTestI18n({ language: 'en' });
    const onceSchedule: SessionAssociatedSchedule = {
      scheduleId: 'sched-once',
      title: 'Release reminder',
      trigger: { kind: 'once', at: '2026-12-18T12:00:00.000Z' },
      timeZone: 'UTC',
      nextRunAt: Date.parse('2026-12-18T12:00:00.000Z'),
      recurring: false,
    };
    const blockedSchedule: SessionAssociatedSchedule = {
      scheduleId: 'sched-blocked',
      title: 'Blocked runner',
      trigger: { kind: 'cron', expression: '0 9 * * *', timeZone: 'UTC' },
      timeZone: 'UTC',
      nextRunAt: undefined,
      recurring: true,
      queueState: 'blocked',
      blockedCode: 'machine_offline',
    };

    // Blocked-only bar falls back to count as its chip value.
    act(() =>
      root.render(
        withTestI18n(
          <SessionInfoBar {...CONTEXT_LESS_PROPS} associatedSchedules={[blockedSchedule]} />,
          i18n
        )
      )
    );
    expect(container.textContent).toContain('1');
    expect(container.textContent).toContain('Blocked runner');
    expect(container.textContent).toContain('Needs attention');

    act(() =>
      root.render(
        withTestI18n(
          <SessionInfoBar
            {...CONTEXT_LESS_PROPS}
            associatedSchedules={[onceSchedule, blockedSchedule]}
          />,
          i18n
        )
      )
    );
    expect(container.textContent).toContain('2h');
    expect(container.textContent).toContain('2 scheduled tasks');

    act(() =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Scheduled tasks"]')!.click()
    );
    const popover = document.body.querySelector('[role="dialog"]')!;
    expect(popover.textContent).toContain('Release reminder');
    expect(popover.textContent).toContain('Once, on ');
    expect(popover.textContent).not.toContain('Runs ');
    expect(popover.textContent).toContain('Blocked runner');
    expect(popover.textContent).toContain('Needs attention');
  });

  it('promotes ScheduleChip when a schedule is added without stealing focus when nextRunAt updates', () => {
    const i18n = createTestI18n({ language: 'en' });
    const initialSchedule: SessionAssociatedSchedule = {
      scheduleId: 'sched-new',
      title: 'Follow-up check',
      trigger: { kind: 'interval', everyMs: 600_000, anchorAt: '2026-12-18T10:10:00.000Z' },
      timeZone: 'UTC',
      nextRunAt: FIXED_NOW + 600_000,
      recurring: true,
    };

    // Start with context staged and no schedules.
    act(() =>
      root.render(
        withTestI18n(
          <SessionInfoBar
            {...CONTEXT_LESS_PROPS}
            projectName="LodyAI/Lody"
            associatedSchedules={[]}
          />,
          i18n
        )
      )
    );
    expect(container.textContent).toContain('LodyAI/Lody');

    // Adding a schedule immediately promotes ScheduleChip onto the stage.
    act(() =>
      root.render(
        withTestI18n(
          <SessionInfoBar
            {...CONTEXT_LESS_PROPS}
            projectName="LodyAI/Lody"
            associatedSchedules={[initialSchedule]}
          />,
          i18n
        )
      )
    );
    expect(container.textContent).toContain('Follow-up check');

    // User switches back to context stage.
    act(() =>
      container.querySelector<HTMLButtonElement>('button[aria-label="LodyAI/Lody"]')!.click()
    );
    expect(container.querySelector('[role="group"][aria-label="LodyAI/Lody"]')).not.toBeNull();

    // Updating only nextRunAt keeps context on the stage (does not steal focus).
    act(() =>
      root.render(
        withTestI18n(
          <SessionInfoBar
            {...CONTEXT_LESS_PROPS}
            projectName="LodyAI/Lody"
            associatedSchedules={[{ ...initialSchedule, nextRunAt: FIXED_NOW + 540_000 }]}
          />,
          i18n
        )
      )
    );
    expect(container.querySelector('[role="group"][aria-label="LodyAI/Lody"]')).not.toBeNull();
  });

  it('renders both associatedSchedules and in-session PendingScheduledTasks with a separator', () => {
    const i18n = createTestI18n({ language: 'en' });
    const wakeup: PendingScheduledTask = {
      id: 'wakeup-1',
      kind: 'wakeup',
      createdAtMs: FIXED_NOW,
      scheduledForMs: FIXED_NOW + 5 * 60_000,
      summary: 'Check build status',
    };
    const associated: SessionAssociatedSchedule = {
      scheduleId: 'sched-1',
      title: 'Hourly triage',
      trigger: { kind: 'interval', everyMs: 3_600_000, anchorAt: '2026-12-18T11:00:00.000Z' },
      timeZone: 'UTC',
      nextRunAt: FIXED_NOW + 60 * 60_000,
      recurring: true,
    };

    act(() =>
      root.render(
        withTestI18n(
          <SessionInfoBar
            {...CONTEXT_LESS_PROPS}
            scheduledTasks={[wakeup]}
            associatedSchedules={[associated]}
          />,
          i18n
        )
      )
    );

    expect(container.textContent).toContain('5m');
    expect(container.textContent).toContain('2 scheduled tasks');
    expect(container.textContent).toContain('Check build status');

    act(() =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Scheduled tasks"]')!.click()
    );
    const popover = document.body.querySelector('[role="dialog"]')!;
    expect(popover.querySelector('[role="separator"]')).not.toBeNull();
    expect(popover.textContent).toContain('Hourly triage');
    expect(popover.textContent).toContain('Check build status');
  });

  it('renders without duplicate scheduleSource chip for active own_session and handles zh_CN locale safely', () => {
    const zhI18n = createTestI18n({ language: 'zh_CN' });
    const ownSessionId = scheduleOwnSessionId('sched-own', 1);
    const ownRow = makeRow({
      scheduleId: 'sched-own',
      title: '每日巡检',
      destination: { kind: 'own_session', epoch: 1 },
      trigger: { kind: 'cron', expression: '0 9 * * 1-5', timeZone: 'Asia/Shanghai' },
    });
    const associated = selectSessionAssociatedSchedules({
      sessionId: ownSessionId,
      rows: [ownRow],
      runtimes: [],
      machines: new Map([[MACHINE_ID, { timeZone: 'Asia/Shanghai' }]]),
      now: FIXED_NOW,
      onOpenSchedule: () => {},
    });
    const scheduleSource = resolveSessionScheduleSource({
      sessionScheduleId: 'sched-own',
      rows: [ownRow],
      associatedSchedules: associated,
      fallbackTitle: 'Scheduled task',
      onOpenSchedule: () => {},
    });

    expect(() =>
      act(() =>
        root.render(
          withTestI18n(
            <SessionInfoBar
              {...CONTEXT_LESS_PROPS}
              scheduleSource={scheduleSource}
              associatedSchedules={associated}
            />,
            zhI18n
          )
        )
      )
    ).not.toThrow();

    // Only one schedule chip is present (ScheduleSourceChip is deduplicated away).
    expect(container.querySelectorAll('[role="group"]')).toHaveLength(1);
    expect(container.textContent).toContain('每日巡检');

    expect(() =>
      act(() =>
        container.querySelector<HTMLButtonElement>('button[aria-label="Scheduled tasks"]')!.click()
      )
    ).not.toThrow();
    const popover = document.body.querySelector('[role="dialog"]');
    expect(popover?.textContent).toContain('每日巡检');
  });
});
