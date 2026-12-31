// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UsageStackedAreaChart } from '@lody/views/usage-stacked-area-chart';
import { StatsSettingsView } from '../src/components/settings/stats-setting-pure';
import { UsageCalendarVisualization } from '../src/components/settings/usage-calendar-visualization';
import type { SettingsUsageTimelineData } from '../src/components/settings/settings-data-cache';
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

function SelectionHarness({ data }: { data: SettingsUsageTimelineData }) {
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
          days: Array.from({ length: 8 }, (_, index) => ({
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
                  inputTokens: 470,
                  outputTokens: 0,
                  cacheReadInputTokens: 0,
                  cacheCreationInputTokens: 0,
                  reasoningOutputTokens: 30,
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

  async function show(data: SettingsUsageTimelineData) {
    await act(async () => root.render(withTestI18n(<SelectionHarness data={data} />, testI18n)));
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
    'separates a quiet %s hour from the full UTC day',
    async (range) => {
      const data = timeline(range);
      data.startMs += 15 * 60_000;
      await show(data);
      await selectRangeCell(range);
      const localTime = createUsageTimelineFormatter('en');
      const readout = container.querySelector('[data-usage-view="hourly"] [aria-live="polite"]')!;
      const end = data.buckets[1]!.bucketStartMs;
      expect(readout.textContent).toBe(
        `${localTime.format(data.startMs)} – ${localTime.format(end)} · 0 workspace.usage.tokens`
      );
      const detail = container.querySelector('[aria-label="workspace.usage.skyline.dayDetail"]')!;
      expect(detail.textContent).toContain('Wed, Sep 30, 2026 · UTC');
      expect(detail.textContent).toContain('workspace.usage.breakdown.reasoning30 · 6%');
      await selectCell(1, range);
      expect(readout.textContent).toContain(localTime.format(end + HOUR_MS));
    }
  );

  it('positions the detail caret relative to the full frame including the token ring', async () => {
    await show(timeline('day'));
    const frame = container.querySelector('[data-usage-view-frame]')!;
    const cell = frame.querySelector<HTMLButtonElement>('[role="gridcell"]')!;
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 0, 800, 300));
    vi.spyOn(cell, 'getBoundingClientRect').mockReturnValue(new DOMRect(248, 0, 20, 148));
    await act(async () => cell.click());
    const detail = container.querySelector('[aria-label="workspace.usage.skyline.dayDetail"]')!;
    expect(detail.previousElementSibling).toHaveProperty('style.left', '218px');
  });

  it('keeps token colors stable across missing categories and different daily shares', async () => {
    const data = timeline('day');
    data.totals.breakdown = {
      inputTokens: 200,
      cacheReadInputTokens: 50,
      cacheCreationInputTokens: 50,
      outputTokens: 100,
      reasoningOutputTokens: 100,
    };
    await show(data);
    await selectRangeCell('day');
    const colors = (selector: string) =>
      [...container.querySelectorAll<HTMLElement>(selector)].map(
        (dot) => dot.style.backgroundColor
      );
    const ring = colors('[data-usage-view-frame] ul li > span[aria-hidden]');
    expect(new Set(ring).size).toBe(4);
    expect(
      colors('[aria-label="workspace.usage.skyline.dayDetail"] ul li > span[aria-hidden]')
    ).toEqual([ring[1], ring[3]]);
  });

  it('rounds token averages and keeps fractional dollar averages', async () => {
    const data = timeline('day');
    data.totals.costUSD = 3;
    await show(data);
    const average = () => container.querySelectorAll('dl dd')[1]!.textContent;
    expect(average()).toBe('21');
    await act(async () =>
      container.querySelectorAll<HTMLButtonElement>('[role="tab"]')[1]!.click()
    );
    expect(average()).toBe('$0.125');
  });

  it('isolates a stacked series on keyboard focus and pointer hover without changing totals', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, 600, 224)
    );
    const values = [
      { id: 'a', label: 'Alpha', value: 30 },
      { id: 'b', label: 'Beta', value: 10 },
    ];
    await act(async () =>
      root.render(
        withTestI18n(
          <UsageStackedAreaChart
            title="Models"
            emptyText="Empty"
            buckets={[
              { label: 'First', values },
              { label: 'Last', values },
            ]}
          />,
          testI18n
        )
      )
    );
    const plot = container.querySelector<HTMLElement>('.recharts-wrapper')!;
    Object.defineProperty(plot, 'offsetWidth', { value: 600 });
    await act(async () => {
      plot.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: 120, clientY: 60 }));
    });
    const tooltip = container.querySelector('.recharts-tooltip-wrapper')!;
    expect(tooltip.textContent).toContain('30 · 75%');
    expect(tooltip.textContent).toContain('10 · 25%');

    const [first, second] = container.querySelectorAll('button');
    const opacity = () =>
      [...container.querySelectorAll('.recharts-area-area')].map((area) =>
        area.getAttribute('opacity')
      );
    expect(opacity()).toEqual(['1', '1']);
    await act(async () => first!.focus());
    expect(opacity()).toEqual(['1', '0.22']);
    await act(async () => second!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })));
    expect(opacity()).toEqual(['0.22', '1']);
    expect(first!.textContent).toContain('60');
    expect(second!.textContent).toContain('20');
    await act(async () => second!.dispatchEvent(new MouseEvent('mouseout', { bubbles: true })));
    expect(opacity()).toEqual(['1', '0.22']);
    await act(async () => first!.blur());
    expect(opacity()).toEqual(['1', '1']);
  });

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
