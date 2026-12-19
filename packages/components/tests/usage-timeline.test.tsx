// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StatsSettingsView } from '../src/components/settings/stats-setting-pure';
import { createUsageCalendarModel } from '../src/components/settings/usage-calendar-model';
import { UsageCalendarVisualization } from '../src/components/settings/usage-calendar-visualization';
import { UsageShareCard } from '../src/components/settings/usage-share-card';
import type {
  SettingsUsageCalendarData,
  SettingsUsageTimelineData,
} from '../src/components/settings/settings-data-cache';
import {
  createUsageTimelineFormatter,
  formatUsageTimelineBucketLabel,
  groupUsageWeekBuckets,
} from '../src/components/settings/usage-timeline-bucket-label';
import { createTestI18n, withTestI18n } from './test-i18n';

const testI18n = createTestI18n({ keyLabels: true });

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

function timeline(range: SettingsUsageTimelineData['range']): SettingsUsageTimelineData {
  const hourly = range === 'day' || range === 'week';
  const startMs = Date.UTC(2026, 8, 30, hourly ? 16 : 0);
  const count = range === 'day' ? 24 : range === 'week' ? 168 : 8;
  const bucketSizeMs = hourly ? HOUR_MS : DAY_MS;
  return {
    workspaceId: 'synthetic-workspace',
    range,
    startMs,
    endMs: startMs + count * bucketSizeMs,
    bucketSizeMs,
    totals: { tokens: 500, costUSD: 0 },
    users: {},
    buckets: Array.from({ length: count }, (_, index) => ({
      bucketStartMs: startMs + index * bucketSizeMs,
      bucketLabel: 'untrusted display label',
      tokens: index === count - 1 ? 500 : 0,
      costUSD: 0,
      byModel: [{ modelId: 'synthetic-model', tokens: index === count - 1 ? 500 : 0, costUSD: 0 }],
      byUser: [{ userId: 'synthetic-member', tokens: index === count - 1 ? 500 : 0, costUSD: 0 }],
    })),
  };
}

function render(data: SettingsUsageTimelineData): HTMLDivElement {
  const firstDay = Math.floor(data.startMs / DAY_MS) * DAY_MS;
  const container = document.createElement('div');
  container.innerHTML = renderToStaticMarkup(
    withTestI18n(
      <UsageCalendarVisualization
        timeline={data}
        calendar={{
          workspaceId: data.workspaceId,
          timezone: 'UTC',
          startMs: firstDay,
          endMs: data.endMs,
          days: Array.from({ length: 8 }, (_, index) => ({
            dayStartMs: firstDay + index * DAY_MS,
            date: new Date(firstDay + index * DAY_MS).toISOString().slice(0, 10),
            tokens: 0,
            costUSD: 0,
            isFuture: false,
          })),
        }}
      />,
      testI18n
    )
  );
  return container;
}

describe('usage timeline presentation', () => {
  const localTime = createUsageTimelineFormatter('en');

  it('distinguishes incomplete cost from an explicit zero or a legacy response', () => {
    const summary = (costUSD: number, unpricedModels?: string[]) =>
      renderToStaticMarkup(
        withTestI18n(
          <StatsSettingsView
            range="day"
            onRangeChange={() => {}}
            ready
            totals={{ tokens: 500, costUSD, unpricedModels }}
            byModelBuckets={[]}
            byMemberBuckets={[]}
            workspaceId={null}
            loading={false}
          />,
          testI18n
        )
      );
    expect(summary(2, ['new-model'])).toContain('workspace.usage.partialCost');
    expect(summary(0, ['new-model'])).toContain('workspace.usage.noEstimate');
    expect(summary(0, [])).toContain('workspace.usage.cost');
    expect(summary(0)).not.toContain('workspace.usage.noEstimate');
  });

  it('renders the actual local window and bucket-aligned skyline axis', () => {
    const data = timeline('day');
    const container = render(data);
    const cells = [...container.querySelectorAll<HTMLButtonElement>('[role="gridcell"]')];
    expect(cells).toHaveLength(24);
    const windowLabel = `${localTime.format(data.startMs)} – ${localTime.format(data.endMs)}`;
    expect(container.querySelector(`[title="${windowLabel}"]`)).not.toBeNull();
    const axis = cells[0]!.closest('[role="row"]')!.nextElementSibling!.nextElementSibling!;
    const expectedTicks = data.buckets
      .filter((_, index) => index % 3 === 0)
      .map(({ bucketStartMs }) => {
        const date = new Date(bucketStartMs);
        const hour = String(date.getHours()).padStart(2, '0');
        return date.getMinutes() ? `${hour}:${String(date.getMinutes()).padStart(2, '0')}` : hour;
      });
    expect([...axis.children].map((cell) => cell.textContent).filter(Boolean)).toEqual(
      expectedTicks
    );
    const peak = cells[23]!;
    const peakStartMs = data.buckets[23]!.bucketStartMs;
    expect(peak.querySelector('span')!.style.height).toBe('100%');
    expect(peak.title).toBe(
      `${localTime.format(peakStartMs)} – ${localTime.format(data.endMs)} · 500`
    );
    const splitLabel = formatUsageTimelineBucketLabel(data, data.buckets[23]!, localTime);
    expect(container.textContent).toContain(splitLabel);
  });

  it('renders each returned week bucket under its local date and hour', () => {
    const data = timeline('week');
    const container = render(data);
    const peakDate = new Date(data.buckets.at(-1)!.bucketStartMs);
    const peak = container.querySelector<HTMLButtonElement>(
      `[title="${localTime.format(peakDate)} · 500"]`
    );
    expect(peak).not.toBeNull();
    expect(peak?.getAttribute('aria-colindex')).toBe(String(peakDate.getHours() + 1));
    const dates = new Set(
      data.buckets.map(({ bucketStartMs }) => new Date(bucketStartMs).toDateString())
    );
    expect(container.querySelectorAll('[role="row"]')).toHaveLength(dates.size);
    expect(container.querySelectorAll('[role="gridcell"]')).toHaveLength(data.buckets.length);
  });

  it('keeps both buckets in a repeated local hour and both offsets in their labels', () => {
    const timeZone = 'America/Los_Angeles';
    const data = timeline('week');
    const startMs = Date.UTC(2026, 10, 1, 7);
    const buckets = data.buckets.slice(0, 4).map((bucket, index) => ({
      ...bucket,
      bucketStartMs: startMs + index * HOUR_MS,
    }));
    const { rows, labels } = groupUsageWeekBuckets(buckets, timeZone);
    expect(rows.map(({ dateMs }) => dateMs)).toEqual([Date.UTC(2026, 10, 1)]);
    expect(labels.slice(0, 4)).toEqual(['00', '01', '01', '02']);
    expect(rows[0]!.bucketIndexes.slice(0, 4)).toEqual([0, 1, 2, 3]);
    const formatter = createUsageTimelineFormatter('en', timeZone);
    expect(formatter.format(buckets[1]!.bucketStartMs)).toBe('Nov 1, 01:00 GMT-7');
    expect(formatter.format(buckets[2]!.bucketStartMs)).toBe('Nov 1, 01:00 GMT-8');
  });
});

class ControlledResizeObserver {
  static instances: ControlledResizeObserver[] = [];
  target: Element | null = null;
  connected = false;

  constructor(private readonly callback: ResizeObserverCallback) {
    ControlledResizeObserver.instances.push(this);
  }

  observe(target: Element) {
    this.target = target;
    this.connected = true;
  }

  unobserve() {}
  disconnect() {
    this.connected = false;
  }

  deliver() {
    this.callback([], this as unknown as ResizeObserver);
  }
}

function SelectionHarness({
  data,
  calendarDays,
}: {
  data: SettingsUsageTimelineData;
  calendarDays?: SettingsUsageCalendarData['days'];
}) {
  const [selected, setSelected] = useState<number | null>(null);
  return (
    <>
      <output>{selected === null ? 'closed' : selected}</output>
      <UsageCalendarVisualization
        calendar={{
          workspaceId: data.workspaceId,
          timezone: 'UTC',
          startMs: Date.UTC(2026, 8, 30),
          endMs: Date.UTC(2026, 9, 8),
          days:
            calendarDays ??
            Array.from({ length: 8 }, (_, index) => ({
              dayStartMs: Date.UTC(2026, 8, 30) + index * DAY_MS,
              date: new Date(Date.UTC(2026, 8, 30) + index * DAY_MS).toISOString().slice(0, 10),
              tokens: 500,
              costUSD: 1,
              isFuture: false,
            })),
        }}
        timeline={data}
        dayDetail={
          selected === null
            ? undefined
            : {
                workspaceId: data.workspaceId,
                dayStartMs: selected,
                date: new Date(selected).toISOString().slice(0, 10),
                totals: {
                  tokens: 500,
                  costUSD: 1,
                  unpricedModels: ['partial-day-model'],
                  inputTokens: 500,
                  outputTokens: 0,
                  cacheReadInputTokens: 0,
                  cacheCreationInputTokens: 0,
                  reasoningOutputTokens: 0,
                  webSearchRequests: 0,
                },
                byModel: [],
                byUser: [],
                users: {},
              }
        }
        onSelectedDayChange={setSelected}
      />
    </>
  );
}

describe('usage day selection across ranges', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', ControlledResizeObserver);
    ControlledResizeObserver.instances = [];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  async function show(
    data: SettingsUsageTimelineData,
    calendarDays?: SettingsUsageCalendarData['days']
  ) {
    await act(async () =>
      root.render(
        withTestI18n(<SelectionHarness data={data} calendarDays={calendarDays} />, testI18n)
      )
    );
  }

  async function selectCell(index: number, range?: 'day' | 'week') {
    const cells = [...container.querySelectorAll<HTMLButtonElement>('[role="gridcell"]')];
    const cell = cells.filter(
      (item) => !range || (item.title && item.title.includes(' – ') === (range === 'day'))
    )[index]!;
    await act(async () => cell.click());
    return cell;
  }

  async function selectRangeCell(range: SettingsUsageTimelineData['range']) {
    if (range === 'day' || range === 'week') return selectCell(0, range);
    const cell = container.querySelector<HTMLButtonElement>(
      '[role="gridcell"][aria-label*="Sep 30, 2026"]'
    )!;
    expect(cell).not.toBeNull();
    await act(async () => cell.click());
    return cell;
  }

  function selectedObserver(cell: Element) {
    const observer = ControlledResizeObserver.instances.findLast((item) =>
      item.target?.contains(cell)
    );
    expect(observer).toBeDefined();
    return observer!;
  }

  function expectClosed() {
    expect(container.querySelector('output')!.textContent).toBe('closed');
  }

  it.each(['day', 'week'] as const)(
    'does not report zero cost for unpriced %s usage in the chart or range summary',
    async (range) => {
      const data = timeline(range);
      data.totals.unpricedModels = ['synthetic-model'];
      await show(data);
      const controls = container.querySelectorAll<HTMLButtonElement>('[role="tab"]');
      await act(async () => controls[1]!.click());
      const chart = container.querySelector('[data-usage-view-frame]')!;
      expect(chart.textContent).toContain('—workspace.usage.noEstimate');
      expect(container.querySelector('dl')!.textContent).not.toContain('$0');
      expect(
        [...chart.querySelectorAll('[role="gridcell"]')].at(-1)?.getAttribute('aria-label')
      ).toContain('—');
      expect(controls[1]!.textContent).toBe('workspace.usage.cost');

      await show({ ...data, totals: { ...data.totals, unpricedModels: [] } });
      expect(chart.textContent).toContain('$0.00workspace.usage.cost');
      expect(container.querySelector('dl')!.textContent).toContain('$0.00');
      await show({ ...data, totals: { ...data.totals, costUSD: 2 } });
      expect(chart.textContent).toContain('$2.00workspace.usage.partialCost');
    }
  );

  it.each([
    ['week', 'day'],
    ['day', 'week'],
    ['week', 'month'],
    ['day', 'total'],
    ['month', 'day'],
    ['total', 'week'],
  ] as const)('keeps detail closed after %s → %s and an old resize callback', async (from, to) => {
    await show(timeline(from));
    const oldCell = await selectRangeCell(from);
    const observer = selectedObserver(oldCell);
    expect(container.querySelector('output')!.textContent).toBe(String(Date.UTC(2026, 8, 30)));
    await show(timeline(to));
    expectClosed();
    // Real AnimatePresence retains the old cell until its exit completes.
    expect(observer.target!.contains(oldCell)).toBe(true);
    if (from === 'month' || from === 'total') expect(observer.connected).toBe(true);
    if (from === 'month' || from === 'total') {
      await act(async () => oldCell.closest('[dir="rtl"]')!.dispatchEvent(new Event('scroll')));
      expectClosed();
    }
    await act(async () => observer.deliver());
    expectClosed();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expectClosed();
    const exitingDetail = container.querySelector(
      '[aria-label="workspace.usage.skyline.dayDetail"]'
    )!;
    expect(exitingDetail).not.toBeNull();
    await act(async () =>
      exitingDetail.dispatchEvent(new Event('transitionend', { bubbles: true }))
    );
    expect(container.querySelector('[aria-label="workspace.usage.skyline.dayDetail"]')).toBeNull();
    await selectRangeCell(to);
    expect(container.querySelector('output')!.textContent).toBe(String(Date.UTC(2026, 8, 30)));
    expect(
      container.querySelector('[aria-label="workspace.usage.skyline.dayDetail"] p')?.textContent
    ).toBe('Wed, Sep 30, 2026 · UTC');
  });

  it('marks incomplete cost in All time summary and 53-week heatmap cells instead of reporting zero or no usage', async () => {
    const startMs = Date.UTC(2026, 8, 30);
    const makeDay = (index: number, overrides: Partial<SettingsUsageCalendarData['days'][number]>) => ({
      dayStartMs: startMs + index * DAY_MS,
      date: new Date(startMs + index * DAY_MS).toISOString().slice(0, 10),
      tokens: 0,
      costUSD: 0,
      isFuture: false,
      ...overrides,
    });
    const data = timeline('total');
    data.totals.unpricedModels = ['synthetic-model'];

    // Pure unpriced usage: All time summary suppresses $0 and the active day does not read "No usage".
    await show(data, [
      makeDay(0, { tokens: 500, costUSD: 0, costIncomplete: true }),
      makeDay(1, { tokens: 0, costUSD: 0 }),
    ]);
    const controls = container.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    await act(async () => controls[1]!.click());
    expect(container.querySelector('dl')!.textContent).toContain('workspace.usage.noEstimate—');
    expect(container.querySelector('dl')!.textContent).not.toContain('$0');
    const unpricedCell = container.querySelector<HTMLButtonElement>(
      '[role="gridcell"][aria-label*="Sep 30, 2026"]'
    )!;
    const emptyCell = container.querySelector<HTMLButtonElement>(
      '[role="gridcell"][aria-label*="Oct 1, 2026"]'
    )!;
    expect(unpricedCell.getAttribute('aria-label')).toContain('workspace.usage.noEstimate');
    expect(unpricedCell.getAttribute('aria-label')).not.toContain('workspace.usage.skyline.noUsage');
    expect(emptyCell.getAttribute('aria-label')).toContain('workspace.usage.skyline.noUsage');

    // Mixed priced + unpriced usage: All time total and the mixed day label partial cost.
    await show(
      { ...data, totals: { ...data.totals, costUSD: 2 } },
      [
        makeDay(0, { tokens: 500, costUSD: 2, costIncomplete: true }),
        makeDay(1, { tokens: 300, costUSD: 0, costIncomplete: true }),
      ]
    );
    expect(container.querySelector('dl')!.textContent).toContain(
      'workspace.usage.partialCost$2.00'
    );
    expect(
      container
        .querySelector('[role="gridcell"][aria-label*="Sep 30, 2026"]')!
        .getAttribute('aria-label')
    ).toContain('workspace.usage.partialCost');
    expect(
      container
        .querySelector('[role="gridcell"][aria-label*="Oct 1, 2026"]')!
        .getAttribute('aria-label')
    ).toContain('workspace.usage.noEstimate');

    // Fully priced / known free usage: preserves standard total and $0.00.
    await show(
      { ...data, totals: { ...data.totals, costUSD: 0, unpricedModels: [] } },
      [makeDay(0, { tokens: 500, costUSD: 0 })]
    );
    expect(container.querySelector('dl')!.textContent).toContain(
      'workspace.usage.skyline.total$0.00'
    );
  });

  it('suppresses zero secondary cost stats on UsageShareCard when cost coverage is incomplete', () => {
    const startMs = Date.UTC(2026, 8, 30);
    const calendar = createUsageCalendarModel(
      {
        startMs,
        endMs: startMs + DAY_MS,
        days: [
          {
            dayStartMs: startMs,
            date: '2026-09-30',
            tokens: 500,
            costUSD: 0,
            costIncomplete: true,
            isFuture: false,
          },
        ],
      },
      'costUSD'
    );
    const renderCard = (overrides: {
      costIncomplete: boolean;
      total: number;
      average: number;
      peak: number;
      activeCount?: number;
      longestStreak?: number;
    }) =>
      renderToStaticMarkup(
        withTestI18n(
          <UsageShareCard
            aspect="portrait"
            backdrop="none"
            rangeLabel="All time"
            stats={{
              trio: 'daily',
              metric: 'costUSD',
              costIncomplete: overrides.costIncomplete,
              total: overrides.total,
              activeCount: overrides.activeCount ?? 0,
              longestStreak: overrides.longestStreak ?? 0,
              average: overrides.average,
              peak: overrides.peak,
              litDayStartMs: null,
              periodMs: { fromMs: startMs, toMs: startMs + DAY_MS },
            }}
            calendar={calendar}
            graphic={{ kind: 'calendar' }}
            modelSlices={[]}
            memberSlices={[]}
            subject="personal"
          />,
          testI18n
        )
      );

    // Pure unpriced: no $0 anywhere on hero or secondary cells.
    const pureUnpriced = renderCard({ costIncomplete: true, total: 0, average: 0, peak: 0 });
    expect(pureUnpriced).toContain('workspace.usage.noEstimate');
    expect(pureUnpriced).not.toContain('$0');

    // Mixed priced + unpriced where average rounds to $0.00 and peak is 0: secondary cells show — instead of $0.
    const mixedZeroSecondary = renderCard({
      costIncomplete: true,
      total: 2,
      average: 0.0001,
      peak: 0,
    });
    expect(mixedZeroSecondary).toContain('workspace.usage.partialCost');
    expect(mixedZeroSecondary).toContain('$2.00');
    expect(mixedZeroSecondary).not.toContain('$0');

    // Mixed priced + unpriced with positive average/peak keeps known figures under partialCost caption.
    const mixedPositive = renderCard({
      costIncomplete: true,
      total: 10,
      average: 2,
      peak: 6,
      activeCount: 5,
      longestStreak: 3,
    });
    expect(mixedPositive).toContain('workspace.usage.partialCost');
    expect(mixedPositive).toContain('$2.00');
    expect(mixedPositive).toContain('$6.00');

    // Known complete free usage preserves $0.00.
    const freeComplete = renderCard({ costIncomplete: false, total: 0, average: 0, peak: 0 });
    expect(freeComplete).toContain('workspace.usage.cost');
    expect(freeComplete).toContain('$0.00');
  });

  it('marks an incomplete day even when the displayed range has no missing-price signal', async () => {
    await show(timeline('month'));
    await selectRangeCell('month');
    const detail = container.querySelector('[aria-label="workspace.usage.skyline.dayDetail"]')!;
    expect(detail.textContent).toContain('workspace.usage.partialCost');
  });

  it('retains a selected day across 30d ↔ All and rejects a callback for another day', async () => {
    await show(timeline('month'));
    const cell = await selectRangeCell('month');
    const observer = selectedObserver(cell);
    await show(timeline('total'));
    expect(container.querySelector('output')!.textContent).toBe(String(Date.UTC(2026, 8, 30)));
    await show(timeline('month'));
    expect(container.querySelector('output')!.textContent).toBe(String(Date.UTC(2026, 8, 30)));
    const other = container.querySelector<HTMLButtonElement>(
      '[role="gridcell"][aria-label*="Oct 1, 2026"]'
    )!;
    await act(async () => other.click());
    await act(async () => observer.deliver());
    expect(container.querySelector('output')!.textContent).toBe(String(Date.UTC(2026, 9, 1)));
    expect(
      container.querySelector('[aria-label="workspace.usage.skyline.dayDetail"] p')!.textContent
    ).toBe('Thu, Oct 1, 2026 · UTC');
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="common.close"]')!.click()
    );
    await act(async () => selectedObserver(other).deliver());
    expectClosed();
  });
});
