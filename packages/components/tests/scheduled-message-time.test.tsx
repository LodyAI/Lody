// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { evaluateSchedule, previewSchedule, type ScheduleDefinition } from '@lody/shared';
import '../src/i18n';
import { ScheduledMessageTimeDialog } from '../src/components/schedules/scheduled-message-time';
import {
  DELAY_STOPS,
  delayPosition,
  delayStopInstant,
} from '../src/components/schedules/schedule-delay-scale';
import {
  parseScheduledRepeat,
  scheduledSendTrigger,
  type ScheduledSendTime,
} from '../src/components/schedules/scheduled-message-repeat';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = Date.parse('2026-12-22T08:07:40.000Z');
const stop = (unit: 'minutes' | 'hours' | 'days', count: number) =>
  DELAY_STOPS.find((entry) => entry.unit === unit && entry.count === count)!;

describe('delay scale', () => {
  it('starts at ten minutes, then steps by the hour for a day and by the day for a week', () => {
    const offsets = DELAY_STOPS.map(
      (entry) => (delayStopInstant(entry, NOW, 'Asia/Shanghai') - NOW) / MINUTE
    );
    expect(offsets).toEqual([
      ...[10, 20, 30, 40, 50],
      ...Array.from({ length: 24 }, (_, index) => (index + 1) * 60),
      ...[2, 3, 4, 5, 6, 7].map((days) => days * 24 * 60),
    ]);
    const positions = DELAY_STOPS.map((entry) => entry.position);
    expect([...new Set(positions)].sort((a, b) => a - b)).toEqual(positions);
  });

  it('keeps the wall time of a day stop when the machine changes its clock', () => {
    // Los Angeles falls back on 2026-11-01, so that day has 25 hours.
    const now = Date.parse('2026-10-31T16:00:00.000Z');
    expect(delayStopInstant(stop('days', 1), now, 'America/Los_Angeles') - now).toBe(25 * HOUR);
    expect(delayStopInstant(stop('hours', 5), now, 'America/Los_Angeles') - now).toBe(5 * HOUR);
  });

  it('shows a typed time between stops and rests at the ends outside them', () => {
    const between = delayPosition(NOW + 60 * HOUR, NOW, 'UTC');
    expect(between).toBeGreaterThan(stop('days', 2).position);
    expect(between).toBeLessThan(stop('days', 3).position);
    expect(delayPosition(NOW + 5 * MINUTE, NOW, 'UTC')).toBe(0);
    expect(delayPosition(NOW + 30 * MINUTE, NOW, 'UTC')).toBe(stop('minutes', 30).position);
    expect(delayPosition(NOW + 400 * HOUR, NOW, 'UTC')).toBe(1000);
    expect(delayPosition(NaN, NOW, 'UTC')).toBe(0);
  });
});

describe('repeating send', () => {
  it('first runs at the chosen time, then at every interval after it', () => {
    const at = new Date(NOW + 5 * HOUR).toISOString();
    const trigger = scheduledSendTrigger(at, { every: 3, unit: 'days' });
    expect(previewSchedule(trigger, NOW, NOW, 3)).toEqual([
      NOW + 5 * HOUR,
      NOW + 77 * HOUR,
      NOW + 149 * HOUR,
    ]);
    const definition = {
      enabled: true,
      trigger,
      activeFrom: NOW,
      misfirePolicy: { kind: 'run_once' },
    } as ScheduleDefinition;
    expect(evaluateSchedule(definition, undefined, NOW + 5 * HOUR - 1).due).toBeUndefined();
    expect(evaluateSchedule(definition, undefined, NOW + 5 * HOUR).due?.disposition).toBe('run');
  });

  it('rejects a persisted interval it does not understand', () => {
    expect(parseScheduledRepeat({ every: 2, unit: 'weeks' })).toEqual({ every: 2, unit: 'weeks' });
    for (const bad of [{ every: 0, unit: 'days' }, { every: 1.5, unit: 'days' }, { every: 1 }, 'x'])
      expect(parseScheduledRepeat(bad)).toBeUndefined();
  });
});

describe('ScheduledMessageTimeDialog', () => {
  let container: HTMLDivElement;
  let root: Root;
  let applied: ScheduledSendTime | null;

  beforeEach(() => {
    container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
    applied = null;
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  function Host({ allowRepeat, initial }: { allowRepeat: boolean; initial: ScheduledSendTime }) {
    const [time] = useState(initial);
    return (
      <ScheduledMessageTimeDialog
        {...time}
        allowRepeat={allowRepeat}
        timeZone="Asia/Shanghai"
        now={NOW}
        onClose={() => {}}
        onApply={(value) => {
          applied = value;
        }}
      />
    );
  }
  const open = (allowRepeat = true, initial = { at: new Date(NOW + HOUR).toISOString() }) =>
    act(async () => root.render(<Host allowRepeat={allowRepeat} initial={initial} />));
  const button = (text: string) =>
    [...document.querySelectorAll('button')].find((node) => node.textContent === text)!;
  const click = (node: HTMLElement) => act(async () => node.click());
  const slider = () => document.querySelector<HTMLInputElement>('input[type="range"]')!;
  const field = () => document.querySelector<HTMLInputElement>('input[type="datetime-local"]')!;

  it('moves the date field and the spoken value with a mark', async () => {
    await open();
    await click(button('3 days'));
    expect(field().value).toBe('2026-12-25T16:07');
    expect(slider().getAttribute('aria-valuetext')).toContain('In 3 days');
    await click(button('Apply'));
    expect(applied).toEqual({ at: new Date(NOW + 72 * HOUR).toISOString() });
  });

  it('goes down to ten minutes at the start of the track', async () => {
    await open();
    await click(button('10 min'));
    expect(slider().value).toBe('0');
    expect(slider().getAttribute('aria-valuetext')).toContain('In 10 minutes');
    await click(button('Apply'));
    expect(applied).toEqual({ at: new Date(NOW + 10 * MINUTE).toISOString() });
  });

  it('applies the interval once Repeat is on, and none after it is off again', async () => {
    await open();
    const repeat = document.querySelector<HTMLElement>('[role="switch"]')!;
    await click(repeat);
    await click(button('Apply'));
    expect(applied?.repeat).toEqual({ every: 1, unit: 'days' });
    await click(repeat);
    await click(button('Apply'));
    expect(applied).not.toHaveProperty('repeat');
  });

  it('offers no Repeat for a message that is already reserved', async () => {
    await open(false);
    expect(document.querySelector('[role="switch"]')).toBeNull();
    expect(slider()).not.toBeNull();
  });
});
