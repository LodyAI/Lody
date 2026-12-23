import { describe, expect, it } from 'vitest';

import {
  HOME_NOW_RECENT_MS,
  HOME_NOW_ROW_HORIZON_MS,
  buildHomeNow,
  homeNowCarriesRow,
  homeNowReason,
  type HomeNowPr,
  type HomeNowRow,
} from '../src/lib/home-now';

import {
  HOME_NOW_ARRANGEMENTS,
  HOME_NOW_COLUMN,
  HOME_NOW_LISTS,
  HOME_NOW_SWITCH_MARGIN,
  homeNowBlockHeight,
  layoutHomeNow,
  solveHomeNowColumn,
  type HomeNowColumn,
  type HomeNowLayout,
} from '../src/lib/home-now-layout';

const NOW = new Date(2026, 9, 16, 10, 0, 0).getTime();
const MINUTE = 60_000;

function row(id: string, overrides: Partial<HomeNowRow> = {}): HomeNowRow {
  return {
    id,
    title: id,
    cliType: 'builtin',
    agentType: 'claude',
    lastAt: NOW - 10 * MINUTE,
    working: false,
    waiting: false,
    unread: false,
    settled: false,
    pr: null,
    ...overrides,
  };
}

const pr = (status: HomeNowPr['status'], ci: HomeNowPr['ci'] = null, ready = false): HomeNowPr => ({
  number: 812,
  status,
  ci,
  ready,
});

const ids = (list: { items: { id: string }[] }) => list.items.map((item) => item.id);

describe('why a session is on the page', () => {
  it('asks the person only when an agent waits on them, before anything else', () => {
    expect(
      homeNowReason(row('a', { waiting: true, working: true, pr: pr('open', 'fail') }), NOW)
    ).toBe('waiting');
  });

  it('leaves a running agent alone even when its CI is red: it may be fixing it', () => {
    expect(homeNowReason(row('a', { working: true, pr: pr('open', 'fail') }), NOW)).toBe('working');
    expect(homeNowReason(row('a', { pr: pr('open', 'fail') }), NOW)).toBe('ciFailed');
  });

  it('puts a failed check ahead of unread output, and unread ahead of a draft', () => {
    expect(homeNowReason(row('a', { unread: true, pr: pr('draft', 'fail') }), NOW)).toBe(
      'ciFailed'
    );
    expect(homeNowReason(row('a', { unread: true, pr: pr('draft', 'pass') }), NOW)).toBe(
      'finished'
    );
    expect(homeNowReason(row('a', { pr: pr('draft', 'pass') }), NOW)).toBe('draft');
  });

  it('tells a pull request ready to merge from one still in review', () => {
    expect(homeNowReason(row('a', { pr: pr('open', 'pass', true) }), NOW)).toBe('readyToMerge');
    expect(homeNowReason(row('a', { pr: pr('open', 'pending') }), NOW)).toBe('openPr');
  });

  it('drops what is done, and quiet sessions once they are old', () => {
    expect(homeNowReason(row('a', { pr: pr('merged', 'pass') }), NOW)).toBeNull();
    expect(homeNowReason(row('a', { pr: pr('closed') }), NOW)).toBeNull();
    expect(homeNowReason(row('a', { lastAt: NOW - HOME_NOW_RECENT_MS }), NOW)).toBe('recent');
    expect(homeNowReason(row('a', { lastAt: NOW - HOME_NOW_RECENT_MS - 1 }), NOW)).toBeNull();
  });
});

describe('a settled session whose pull request is still open', () => {
  it('asks the person to land it, whether open or queued, however long ago it settled', () => {
    const old = NOW - 30 * 24 * 60 * MINUTE;
    expect(homeNowReason(row('a', { settled: true, pr: pr('open', 'pending') }), NOW)).toBe(
      'awaitingMerge'
    );
    expect(homeNowReason(row('a', { settled: true, pr: pr('queued', 'pass') }), NOW)).toBe(
      'awaitingMerge'
    );
    expect(homeNowReason(row('a', { settled: true, pr: pr('open', 'pass', true) }), NOW)).toBe(
      'awaitingMerge'
    );
    expect(
      homeNowReason(row('a', { settled: true, lastAt: old, pr: pr('open', 'pending') }), NOW)
    ).toBe('awaitingMerge');
    expect(buildHomeNow({ rows: [row('a', { settled: true, pr: pr('open') })] }, NOW).attention.items)
      .toMatchObject([{ id: 'a', reason: 'awaitingMerge', prNumber: 812 }]);
  });

  it('is carried past the horizon that drops other quiet sessions', () => {
    const old = NOW - HOME_NOW_ROW_HORIZON_MS - 1;
    expect(homeNowCarriesRow(row('a', { lastAt: old, settled: true, pr: pr('open') }), NOW)).toBe(
      true
    );
    expect(homeNowCarriesRow(row('a', { lastAt: old, settled: true, pr: pr('queued') }), NOW)).toBe(
      true
    );
    expect(homeNowCarriesRow(row('a', { lastAt: old, pr: pr('open') }), NOW)).toBe(false);
    expect(homeNowCarriesRow(row('a', { lastAt: old, settled: true, pr: pr('merged') }), NOW)).toBe(
      false
    );
    expect(homeNowCarriesRow(row('a', { lastAt: old, working: true }), NOW)).toBe(true);
    expect(homeNowCarriesRow(row('a', { lastAt: NOW - HOME_NOW_ROW_HORIZON_MS }), NOW)).toBe(true);
  });

  it('keeps the more specific reason when there is one, and says nothing once the PR is done', () => {
    expect(homeNowReason(row('a', { settled: true, pr: pr('open', 'fail') }), NOW)).toBe('ciFailed');
    expect(homeNowReason(row('a', { settled: true, working: true, pr: pr('open') }), NOW)).toBe(
      'working'
    );
    expect(homeNowReason(row('a', { settled: true, pr: pr('draft') }), NOW)).toBe('draft');
    expect(homeNowReason(row('a', { settled: true, pr: pr('merged') }), NOW)).toBeNull();
    expect(homeNowReason(row('a', { settled: true, pr: pr('closed') }), NOW)).toBeNull();
    expect(homeNowReason(row('a', { pr: pr('open', 'pending') }), NOW)).toBe('openPr');
  });
});

describe('the four lists', () => {
  it('puts every session in exactly one list, ordered by reason and then by recency', () => {
    const model = buildHomeNow(
      {
        rows: [
          row('draft', { pr: pr('draft'), lastAt: NOW - MINUTE }),
          row('ci', { pr: pr('open', 'fail'), lastAt: NOW - 5 * MINUTE }),
          row('waiting-old', { waiting: true, lastAt: NOW - 50 * MINUTE }),
          row('waiting-new', { waiting: true, lastAt: NOW - 2 * MINUTE }),
          row('running', { working: true }),
          row('done', { unread: true }),
          row('ready', { pr: pr('open', 'pass', true), lastAt: NOW - 90 * MINUTE }),
          row('recent', { lastAt: NOW - 3 * MINUTE }),
        ],
      },
      NOW
    );
    expect(ids(model.attention)).toEqual(['waiting-new', 'waiting-old', 'ci', 'draft']);
    expect(ids(model.running)).toEqual(['running']);
    expect(ids(model.finished)).toEqual(['done']);
    // A pull request ready to merge comes before a session that was merely active more recently.
    expect(ids(model.next)).toEqual(['ready', 'recent']);
    expect(model.attention.items[2]).toMatchObject({ reason: 'ciFailed', prNumber: 812 });
  });
});

describe("spending the board's height", () => {
  const totals = (attention: number, running: number, finished: number, next: number) => ({
    attention,
    running,
    finished,
    next,
  });
  const shape = (layout: HomeNowLayout) =>
    layout.columns.map((column) =>
      column.map((block) => (block.kind === 'list' ? `${block.key}:${block.shown}` : block.kind))
    );

  it('draws the arrangement it is given, whatever the others hold', () => {
    // The board starts on the level arrangement; which one it speaks with per state is the
    // dashboard's call (below).
    expect(HOME_NOW_COLUMN).toEqual({ attention: 0, running: 0, finished: 0, next: 1 });
    const sizes = [0, 1, 3, 9, 40];
    const columnOf = (layout: ReturnType<typeof layoutHomeNow>) =>
      Object.fromEntries(
        layout.columns.flatMap((column, index) =>
          column.flatMap((block) => (block.kind === 'list' ? [[block.key, index]] : []))
        )
      );
    for (const hasUsage of [false, true])
      for (const a of sizes)
        for (const r of sizes)
          for (const f of sizes)
            for (const n of sizes) {
              const layout = layoutHomeNow(totals(a, r, f, n), hasUsage);
              // Nothing at all happening is the one case with no lists at all: the board
              // says so in a single card instead.
              if (a + r + f + n === 0) {
                expect(columnOf(layout)).toEqual({});
                continue;
              }
              expect(columnOf(layout)).toEqual(HOME_NOW_COLUMN);
            }
  });

  it('fits every column within the room it is given, and never hides a list to do it', () => {
    const sizes = [0, 1, 3, 9, 40];
    for (const maxRows of [4, 8, 12, 16, 24])
      for (const a of sizes)
        for (const r of sizes)
          for (const f of sizes)
            for (const n of sizes) {
              const given = totals(a, r, f, n);
              const layout = layoutHomeNow(given, true, maxRows);
              const blocks = layout.columns.flat();
              for (const key of HOME_NOW_LISTS) {
                const block = blocks.find((item) => item.kind === 'list' && item.key === key);
                expect(block?.kind === 'list' && block.shown > 0).toBe(given[key] > 0);
                if (block?.kind === 'list') expect(block.shown).toBeLessThanOrEqual(given[key]);
              }
              if (!layout.fits) continue;
              for (const column of layout.columns) {
                const height = column.reduce(
                  (sum, block) => sum + homeNowBlockHeight(block, given),
                  0
                );
                expect(height).toBeLessThanOrEqual(maxRows);
              }
            }
  });

  const gapOf = (given: HomeNowTotals, column: HomeNowColumn) =>
    Math.abs(
      layoutHomeNow(given, true, Infinity, column)
        .columns.map((blocks) =>
          blocks.reduce((sum, block) => sum + homeNowBlockHeight(block, given), 0)
        )
        .reduce((left, right) => left - right)
    );

  it('speaks with the arrangement it had until another is two rows more level', () => {
    // Running joining needs you on the left would leave one row less than the arrangement on
    // screen: one row is rounding, not a reason for a tile to change sides.
    const nearly = totals(2, 5, 0, 5);
    expect(gapOf(nearly, HOME_NOW_COLUMN)).toBe(2);
    expect(gapOf(nearly, { attention: 0, running: 0, finished: 1, next: 1 })).toBe(1);
    expect(solveHomeNowColumn(nearly, true, Infinity, HOME_NOW_COLUMN)).toEqual(HOME_NOW_COLUMN);

    // The day that arrangement was never meant for: ten waiting and six just finished, one worth
    // continuing. Every list but the anchors on the left leaves ten rows; running joining needs
    // you on the left leaves none.
    const mirror = totals(10, 0, 6, 1);
    expect(gapOf(mirror, HOME_NOW_COLUMN)).toBe(10);
    expect(solveHomeNowColumn(mirror, true, Infinity, HOME_NOW_COLUMN)).toEqual({
      attention: 0,
      running: 0,
      finished: 1,
      next: 1,
    });
    expect(gapOf(mirror, { attention: 0, running: 0, finished: 1, next: 1 })).toBe(0);

    // And back again when the day turns: a backlog and a few running sessions put the level one
    // back in front.
    expect(
      solveHomeNowColumn(totals(0, 3, 1, 10), true, Infinity, {
        attention: 0,
        running: 0,
        finished: 1,
        next: 1,
      })
    ).toEqual(HOME_NOW_COLUMN);
  });

  it('never ends more than the switch margin above the best arrangement of that state', () => {
    for (const a of [0, 1, 4, 7])
      for (const r of [0, 1, 3, 5])
        for (const f of [0, 1, 3, 4])
          for (const n of [0, 1, 4, 8]) {
            const given = totals(a, r, f, n);
            const best = Math.min(...HOME_NOW_ARRANGEMENTS.map((column) => gapOf(given, column)));
            for (const previous of HOME_NOW_ARRANGEMENTS) {
              const solved = solveHomeNowColumn(given, true, Infinity, previous);
              expect(HOME_NOW_ARRANGEMENTS).toContainEqual(solved);
              expect(gapOf(given, solved)).toBeLessThanOrEqual(best + HOME_NOW_SWITCH_MARGIN);
            }
          }
  });

  it('solves every state in one or two columns, with or without usage', () => {
    // A new account (nothing going on, no usage) is one quiet column; the dashboard still
    // solves its arrangement on every render, so the solver cannot assume a second column.
    expect(layoutHomeNow(totals(0, 0, 0, 0), false, 20).columns).toHaveLength(1);
    expect(solveHomeNowColumn(totals(0, 0, 0, 0), false, 20)).toEqual(HOME_NOW_COLUMN);
    const sizes = [0, 1, 9, 40];
    for (const hasUsage of [false, true])
      for (const maxRows of [0, 4, 20, Infinity])
        for (const a of sizes)
          for (const r of sizes)
            for (const f of sizes)
              for (const n of sizes) {
                const given = totals(a, r, f, n);
                const columns = hasUsage || a + r + f + n > 0 ? 2 : 1;
                for (const previous of HOME_NOW_ARRANGEMENTS) {
                  const solved = solveHomeNowColumn(given, hasUsage, maxRows, previous);
                  expect(HOME_NOW_ARRANGEMENTS).toContainEqual(solved);
                  expect(layoutHomeNow(given, hasUsage, maxRows, solved).columns).toHaveLength(
                    columns
                  );
                }
              }
  });

  it('says so in one card when nothing is going on', () => {
    // Every list empty: one statement stays beside the usage instead of four empty list tiles.
    expect(shape(layoutHomeNow(totals(0, 0, 0, 0), true))).toEqual([['quiet'], ['usage']]);
    expect(shape(layoutHomeNow(totals(0, 0, 0, 0), false))).toEqual([['quiet']]);
  });
});
