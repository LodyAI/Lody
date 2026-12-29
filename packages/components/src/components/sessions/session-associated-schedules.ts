import {
  isTimedScheduleTrigger,
  nextScheduleSlot,
  scheduleOwnSessionId,
  type MachineId,
  type ScheduleRegistryRow,
  type ScheduleRuntimeRow,
  type ScheduleTrigger,
} from '@lody/shared';
import { triggerTimeZone } from '../schedules/schedule-format';
import { indexScheduleRuntimes } from '../schedules/schedule-runtime';

export type SessionAssociatedSchedule = {
  scheduleId: string;
  title: string;
  trigger: ScheduleTrigger;
  timeZone: string;
  nextRunAt: number | undefined;
  recurring: boolean;
  queueState?: ScheduleRuntimeRow['queueState'];
  blockedCode?: ScheduleRuntimeRow['blockedCode'];
  onOpen?: () => void;
};

export type SelectSessionAssociatedSchedulesParams = {
  sessionId: string;
  rows: readonly ScheduleRegistryRow[];
  runtimes: readonly ScheduleRuntimeRow[];
  machines: ReadonlyMap<MachineId, { readonly timeZone?: string }>;
  now: number;
  onOpenSchedule?: (scheduleId: string) => void;
};

function resolveNextRunAt(
  row: ScheduleRegistryRow,
  runtime: ScheduleRuntimeRow | undefined,
  now: number
): number | undefined {
  if (typeof runtime?.nextScheduledAt === 'number' && Number.isFinite(runtime.nextScheduledAt)) {
    return runtime.nextScheduledAt;
  }
  if (row.trigger.kind === 'once') {
    const parsed = Date.parse(row.trigger.at);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  try {
    const next = nextScheduleSlot(row.trigger, row.activeFrom, now);
    return typeof next === 'number' && Number.isFinite(next) ? next : undefined;
  } catch {
    return undefined;
  }
}

export function selectSessionAssociatedSchedules({
  sessionId,
  rows,
  runtimes,
  machines,
  now,
  onOpenSchedule,
}: SelectSessionAssociatedSchedulesParams): SessionAssociatedSchedule[] {
  const runtimeOf = indexScheduleRuntimes(runtimes);
  const result: SessionAssociatedSchedule[] = [];

  for (const row of rows) {
    if (row.scheduledMessage) continue;
    if (row.enabled !== true) continue;
    if (!isTimedScheduleTrigger(row.trigger)) continue;

    const targetsSession =
      (row.destination.kind === 'existing_session' && row.destination.sessionId === sessionId) ||
      (row.destination.kind === 'own_session' &&
        scheduleOwnSessionId(row.scheduleId, row.destination.epoch) === sessionId);
    if (!targetsSession) continue;

    const runtime = runtimeOf(row);
    if (row.trigger.kind === 'once' && runtime?.lastDispatch) continue;

    const timeZone = triggerTimeZone(
      row.trigger,
      machines.get(row.machineId as MachineId)?.timeZone
    );
    const nextRunAt = resolveNextRunAt(row, runtime, now);

    result.push({
      scheduleId: row.scheduleId,
      title: row.title,
      trigger: row.trigger,
      timeZone,
      nextRunAt,
      recurring: row.trigger.kind !== 'once',
      queueState: runtime?.queueState,
      blockedCode: runtime?.blockedCode,
      onOpen: onOpenSchedule ? () => onOpenSchedule(row.scheduleId) : undefined,
    });
  }

  result.sort((a, b) => {
    const aNext = a.nextRunAt ?? Infinity;
    const bNext = b.nextRunAt ?? Infinity;
    if (aNext !== bNext) return aNext - bNext;
    return a.title.localeCompare(b.title) || a.scheduleId.localeCompare(b.scheduleId);
  });

  return result;
}

export function resolveSessionScheduleSource({
  sessionScheduleId,
  rows,
  associatedSchedules,
  fallbackTitle,
  onOpenSchedule,
}: {
  sessionScheduleId: string | undefined;
  rows: readonly ScheduleRegistryRow[];
  associatedSchedules: readonly Pick<SessionAssociatedSchedule, 'scheduleId'>[];
  fallbackTitle: string;
  onOpenSchedule: (scheduleId: string) => void;
}): { title: string; onOpen: () => void } | null {
  if (!sessionScheduleId) return null;
  if (associatedSchedules.some((item) => item.scheduleId === sessionScheduleId)) {
    return null;
  }
  return {
    title: rows.find((row) => row.scheduleId === sessionScheduleId)?.title ?? fallbackTitle,
    onOpen: () => onOpenSchedule(sessionScheduleId),
  };
}
