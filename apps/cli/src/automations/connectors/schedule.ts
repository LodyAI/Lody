import {
  SCHEDULE_MISFIRE_GRACE_MS,
  formatConnectorTriggerSummary,
  isTimedScheduleTrigger,
  nextScheduleSlot,
  validateScheduleTrigger,
  type NormalizedTriggerEvent,
  type ScheduleTriggerConfig,
} from '@lody/shared';
import type { ConnectorPluginRuntime } from './types';

export interface ScheduleConnectorCursor {
  /** Timestamp (ms) from which this schedule became active (never fires before this). */
  activeFrom: number;
  /** Most recent slot timestamp (ms) that was either fired or skipped past misfire grace. */
  lastSlotMs: number;
}

/**
 * Built-in Bot-native Schedule connector plugin.
 *
 * Reuses the exact portable `ScheduleTrigger` model (`cron`, `interval`, `once`,
 * `manual` + IANA `timeZone`) and DST-safe `nextScheduleSlot` calculator from
 * `@lody/shared`, while running inside `BotTriggerService`'s botId-bound isolated
 * background context pipeline:
 * - Survives Bot conversation resets seamlessly (bound to `botId`, never `sessionId`).
 * - Executes each run in a fresh one-shot hidden `trigger` context (`ephemeralContext: true`)
 *   that archives immediately on settlement, keeping the user's primary Bot chat clean.
 * - Uses `getNextPollAt` to sleep directly until the next due slot (zero wasted polling ticks).
 */
export const scheduleConnectorPlugin: ConnectorPluginRuntime<
  ScheduleTriggerConfig,
  ScheduleConnectorCursor
> = {
  pluginId: 'schedule',
  deliveryMode: 'poll',
  ephemeralContext: true,

  validateConfig(config) {
    validateScheduleTrigger(config.trigger);
  },

  async checkAuth() {
    return { status: 'builtin' };
  },

  seedCursor(_config, now) {
    return {
      activeFrom: now,
      lastSlotMs: now - 1,
    };
  },

  getNextPollAt(config, prevCursor, now) {
    if (!isTimedScheduleTrigger(config.trigger)) return null;
    const cursor = prevCursor ?? this.seedCursor(config, now);
    const activeFrom = Number.isFinite(cursor.activeFrom) ? cursor.activeFrom : now;
    const lastSlotMs = Number.isFinite(cursor.lastSlotMs) ? cursor.lastSlotMs : activeFrom - 1;
    const nextSlot = nextScheduleSlot(config.trigger, activeFrom, lastSlotMs);
    return nextSlot ?? null;
  },

  async pollDelta(_ctx, config, prevCursor, now, options) {
    validateScheduleTrigger(config.trigger);
    const cursor: ScheduleConnectorCursor = prevCursor
      ? {
          activeFrom: Number.isFinite(prevCursor.activeFrom) ? prevCursor.activeFrom : now,
          lastSlotMs: Number.isFinite(prevCursor.lastSlotMs) ? prevCursor.lastSlotMs : now - 1,
        }
      : this.seedCursor(config, now);

    const summary = formatConnectorTriggerSummary(config);

    if (options?.forceManual) {
      const event: NormalizedTriggerEvent = {
        dedupKey: `schedule:manual:${now}`,
        eventKind: 'schedule.manual',
        occurredAt: now,
        title: `Manual run · ${summary}`,
        subjectKey: `run:manual:${now}`,
      };
      return { events: [event], nextCursor: cursor };
    }

    if (!isTimedScheduleTrigger(config.trigger)) {
      return { events: [], nextCursor: cursor };
    }

    // Advance through any due slots up to `now`. If multiple slots elapsed while
    // offline, catch up to the latest slot and fire it at most once if it is
    // within `SCHEDULE_MISFIRE_GRACE_MS` (matches Schedule's `run_once` policy).
    let latestDueSlot: number | undefined;
    let probeAfter = cursor.lastSlotMs;
    const MAX_CATCHUP_STEPS = 512;
    for (let step = 0; step < MAX_CATCHUP_STEPS; step += 1) {
      const candidate = nextScheduleSlot(config.trigger, cursor.activeFrom, probeAfter);
      if (candidate === undefined || candidate > now) break;
      latestDueSlot = candidate;
      probeAfter = candidate;
    }

    if (latestDueSlot === undefined) {
      return { events: [], nextCursor: cursor };
    }

    const nextCursor: ScheduleConnectorCursor = {
      activeFrom: cursor.activeFrom,
      lastSlotMs: latestDueSlot,
    };

    if (now - latestDueSlot > SCHEDULE_MISFIRE_GRACE_MS) {
      return { events: [], nextCursor };
    }

    const event: NormalizedTriggerEvent = {
      dedupKey: `schedule:${latestDueSlot}`,
      eventKind: 'schedule.fired',
      occurredAt: latestDueSlot,
      title: `Scheduled run · ${summary}`,
      subjectKey: `run:${latestDueSlot}`,
    };
    return { events: [event], nextCursor };
  },
};
