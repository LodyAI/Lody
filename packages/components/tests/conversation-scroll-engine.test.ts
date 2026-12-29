import { describe, expect, it } from 'vitest';
import {
  decideOriginShift,
  IDLE_INPUT,
  IDLE_TOUCH_ADAPTER,
  isShrinkGapNear,
  shouldAbsorbPendingShift,
  stepTouchAdapter,
  type InputState,
  type TouchAdapterEvent,
  type TouchAdapterState,
} from '../src/lib/conversation-scroll/input-state';
import { UNCACHED } from '../src/lib/conversation-scroll/keyed-layout/cache';
import { ScrollSim, turnRows, type SimRow } from './support/scroll-engine-sim';

/**
 * Model tests of the conversation scroll engine's transaction logic
 * (`src/lib/conversation-scroll/controller.ts`), driven by a simulator with
 * the browser semantics the scroll-engine note requires. Every scenario checks
 * the invariants that matter to a reader: the viewport is covered by rows, a
 * following reader stays at the bottom, a reading position does not move under
 * the reader, and new output does not displace the reading position.
 */

const V = 600;

function expectHealthy(sim: ScrollSim) {
  expect(sim.covered()).toBe(true);
  if (sim.controller.mode === 'follow') {
    expect(Math.abs(sim.readScrollTop() - sim.maxTop())).toBeLessThanOrEqual(1);
  }
}

const expand = (rows: SimRow[], key: string, parts: number, height: number): SimRow[] =>
  rows.flatMap((row) =>
    row.key === key
      ? Array.from({ length: parts }, (_, part) => ({
          ...row,
          key: `${key}.${part}`,
          itemIndex: part,
          placeholder: false,
          height,
          estimate: 60,
        }))
      : [row]
  );

it('keeps the last reply visible when earlier estimates change during a streamed insertion before the footer', () => {
  const rows = turnRows(
    100,
    () => 100,
    () => 100
  );
  const sim = new ScrollSim(rows, V);
  sim.render();
  sim.settle();
  const prior = sim.maxTop();
  const footer = rows.at(-1)!;
  const next = rows.slice(0, -1).map((row, i) => (i === 0 ? { ...row, estimate: 350 } : row));
  sim.render([...next, { ...footer, key: 'streaming', height: 100 }, footer]);
  sim.settle();
  expect(sim.maxTop()).toBe(prior + 350);
  expect(sim.screenTop(footer.key)).not.toBeNull();
  expectHealthy(sim);
});

describe('native touch layout growth', () => {
  function readingFling() {
    const sim = new ScrollSim(
      turnRows(
        80,
        () => 100,
        () => 100
      ),
      V
    );
    sim.setContentShift = (shift: number) => {
      sim.contentTop = 24 - shift;
    };
    sim.render();
    sim.settle();
    sim.task(() => sim.controller.jumpToIndex(40));
    sim.settle();
    sim.controller.setTouchActive(true);
    sim.controller.release('touch-up');
    sim.nativeScroll(sim.top - 120);
    sim.frame();
    sim.controller.setTouchActive(false, true);
    sim.writes = [];
    return sim;
  }

  it('keeps native offsets and reading lines during repeated growth, then absorbs the shift at scrollend', () => {
    const sim = readingFling();
    for (let step = 0; step < 4; step++) {
      const top = sim.readScrollTop();
      const line = sim.screenTop('t40');
      sim.render(sim.rows.map((row, i) => (i === 35 ? { ...row, height: row.height + 80 } : row)));
      sim.settle();
      expect(sim.readScrollTop()).toBe(top);
      expect(sim.screenTop('t40')).toBe(line);
      expect(sim.writes).toEqual([]);
      expectHealthy(sim);
      sim.nativeScroll(top - 40);
      sim.frame();
    }
    const line = sim.screenTop('t40');
    const top = sim.readScrollTop();
    sim.task(() => sim.controller.onScrollEnd());
    sim.settle();
    expect(sim.contentTop).toBe(24);
    expect(sim.readScrollTop()).toBe(top + 320);
    expect(sim.screenTop('t40')).toBe(line);
    expectHealthy(sim);
  });
  it('keeps an existing shift when another touch catches the fling before moving', () => {
    const sim = readingFling();
    sim.render(sim.rows.map((row, i) => (i === 35 ? { ...row, height: 300 } : row)));
    sim.settle();
    const top = sim.readScrollTop();
    const line = sim.screenTop('t40');
    sim.controller.setTouchActive(true);
    sim.render(sim.rows.map((row, i) => (i === 35 ? { ...row, height: 400 } : row)));
    sim.settle();
    expect(sim.readScrollTop()).toBe(top);
    expect(sim.screenTop('t40')).toBe(line);
    expect(sim.writes).toEqual([]);
    sim.task(() => sim.controller.onScrollEnd());
    expect(sim.readScrollTop()).toBe(top);
    sim.task(() => sim.controller.setTouchActive(false, false));
    sim.settle();
    expect(sim.contentTop).toBe(24);
    expect(sim.screenTop('t40')).toBe(line);
    expectHealthy(sim);
  });

  it('does not shift for a touch without confirmed conversation movement', () => {
    const sim = new ScrollSim(
      turnRows(
        80,
        () => 100,
        () => 100
      ),
      V
    );
    sim.setContentShift = (shift) => {
      sim.contentTop = 24 - shift;
    };
    sim.render();
    sim.settle();
    sim.task(() => sim.controller.jumpToIndex(40));
    sim.settle();
    sim.controller.setTouchActive(true);
    sim.controller.setTouchActive(false, true);
    const top = sim.readScrollTop();
    const line = sim.screenTop('t40');
    sim.render(sim.rows.map((row, i) => (i === 35 ? { ...row, height: 300 } : row)));
    sim.settle();
    expect(sim.contentTop).toBe(24);
    expect(sim.readScrollTop()).toBe(top + 200);
    expect(sim.screenTop('t40')).toBe(line);
    expectHealthy(sim);
  });

  it.each(['top', 'jump', 'follow', 'cancel', 'hide'])(
    'absorbs a pending shift at %s without leaving a blank viewport',
    (action) => {
      const sim = readingFling();
      sim.render(sim.rows.map((row, i) => (i === 35 ? { ...row, height: 300 } : row)));
      sim.settle();
      expect(sim.contentTop).toBe(-176);
      if (action === 'top') {
        sim.nativeScroll(0);
        sim.frame();
        sim.settle();
        expect(sim.contentTop).toBe(-176);
        sim.task(() => sim.controller.onScrollEnd());
      }
      if (action === 'jump') sim.task(() => sim.controller.jumpToIndex(20));
      if (action === 'follow') sim.task(() => sim.controller.scrollToBottom());
      if (action === 'cancel') sim.task(() => sim.controller.setTouchActive(false, false));
      if (action === 'hide') {
        sim.setHidden(true);
        sim.setHidden(false);
      }
      sim.settle();
      expect(sim.contentTop).toBe(24);
      if (action === 'top') expect(sim.readScrollTop()).toBe(200);
      if (action === 'jump') expect(sim.screenTop('t20')).toBe(0);
      if (action === 'follow') expect(sim.controller.mode).toBe('follow');
      expectHealthy(sim);
    }
  );

  /** A shrink shift leaves empty space above the first row; the reader must never see it. */
  const gapVisible = (sim: ScrollSim) =>
    sim.contentTop > 24 && sim.readScrollTop() < sim.contentTop;

  it('keeps native offsets and reading lines when rows above shrink, then absorbs the shift at scrollend', () => {
    const sim = readingFling();
    const top = sim.readScrollTop();
    const line = sim.screenTop('t40');
    sim.render(sim.rows.map((row, i) => (i === 35 ? { ...row, height: 40 } : row)));
    sim.settle();
    expect(sim.writes).toEqual([]);
    expect(sim.readScrollTop()).toBe(top);
    expect(sim.screenTop('t40')).toBe(line);
    expect(sim.contentTop).toBe(84);
    expect(gapVisible(sim)).toBe(false);
    expectHealthy(sim);
    sim.task(() => sim.controller.onScrollEnd());
    sim.settle();
    expect(sim.contentTop).toBe(24);
    expect(sim.readScrollTop()).toBe(top - 60);
    expect(sim.screenTop('t40')).toBe(line);
    expectHealthy(sim);
  });

  it('nets growth and shrinkage during one fling without writing the native offset', () => {
    const sim = readingFling();
    const top = sim.readScrollTop();
    const line = sim.screenTop('t40');
    sim.render(sim.rows.map((row, i) => (i === 35 ? { ...row, height: 300 } : row)));
    sim.settle();
    sim.render(sim.rows.map((row, i) => (i === 35 ? { ...row, height: 150 } : row)));
    sim.settle();
    sim.render(sim.rows.map((row, i) => (i === 36 ? { ...row, height: 20 } : row)));
    sim.settle();
    expect(sim.writes).toEqual([]);
    expect(sim.readScrollTop()).toBe(top);
    expect(sim.screenTop('t40')).toBe(line);
    expect(sim.contentTop).toBe(54);
    expectHealthy(sim);
    sim.task(() => sim.controller.onScrollEnd());
    sim.settle();
    expect(sim.contentTop).toBe(24);
    expect(sim.readScrollTop()).toBe(top - 30);
    expect(sim.screenTop('t40')).toBe(line);
    expectHealthy(sim);
  });

  it('keeps an upward fling through over-estimated history alive until it nears the top', () => {
    const sim = new ScrollSim(
      turnRows(
        80,
        () => 200,
        () => 300
      ),
      V
    );
    sim.setContentShift = (shift: number) => {
      sim.contentTop = 24 - shift;
    };
    sim.render();
    sim.settle();
    sim.task(() => sim.controller.jumpToIndex(70));
    sim.settle();
    sim.controller.setTouchActive(true);
    sim.controller.release('touch-up');
    sim.nativeScroll(sim.top - 120);
    sim.frame();
    sim.controller.setTouchActive(false, true);
    sim.settle();
    sim.writes = [];
    let shrunk = false;
    while (sim.readScrollTop() > 0) {
      const top = sim.readScrollTop();
      const key = [...sim.mounted.keys()].find((k) => {
        const y = sim.screenTop(k)!;
        return y >= 0 && y < V;
      })!;
      const y = sim.screenTop(key)!;
      sim.nativeScroll(top - 150);
      sim.settle();
      expect(gapVisible(sim)).toBe(false);
      expectHealthy(sim);
      if (sim.writes.length > 0) {
        expect(sim.contentTop).toBe(24);
        expect(sim.readScrollTop()).toBeLessThanOrEqual(800 + 150);
        break;
      }
      if (sim.contentTop > 24) shrunk = true;
      expect(sim.screenTop(key)).toBe(y + (top - sim.readScrollTop()));
    }
    expect(shrunk).toBe(true);
    expect(sim.writes.length).toBeLessThanOrEqual(1);
    sim.task(() => sim.controller.onScrollEnd());
    sim.settle();
    expect(sim.contentTop).toBe(24);
    expectHealthy(sim);
  });

  it('absorbs a shrink shift before its gap can enter the viewport', () => {
    const sim = readingFling();
    sim.render(sim.rows.map((row, i) => (i === 35 ? { ...row, height: 40 } : row)));
    sim.settle();
    expect(sim.contentTop).toBe(84);
    sim.nativeScroll(84 + 300);
    sim.frame();
    sim.settle();
    expect(sim.contentTop).toBe(24);
    expect(sim.readScrollTop()).toBe(84 + 300 - 60);
    expect(gapVisible(sim)).toBe(false);
    expectHealthy(sim);
  });

  it('writes a shrink immediately when its gap would open near the top', () => {
    const sim = new ScrollSim(
      turnRows(
        80,
        () => 100,
        () => 100
      ),
      V
    );
    sim.setContentShift = (shift: number) => {
      sim.contentTop = 24 - shift;
    };
    sim.render();
    sim.settle();
    sim.task(() => sim.controller.jumpToIndex(6));
    sim.settle();
    sim.controller.setTouchActive(true);
    sim.controller.release('touch-up');
    sim.nativeScroll(sim.top - 20);
    sim.frame();
    sim.controller.setTouchActive(false, true);
    sim.writes = [];
    const top = sim.readScrollTop();
    const line = sim.screenTop('t6');
    sim.render(sim.rows.map((row, i) => (i === 2 ? { ...row, height: 40 } : row)));
    sim.settle();
    expect(sim.contentTop).toBe(24);
    expect(sim.readScrollTop()).toBe(top - 60);
    expect(sim.screenTop('t6')).toBe(line);
    expect(gapVisible(sim)).toBe(false);
    expectHealthy(sim);
  });
});

describe('iOS touch shifts: scenarios ported from TanStack Virtual (virtual-core ios-deferral, prepend-hold)', () => {
  const rows = () =>
    turnRows(
      80,
      () => 100,
      () => 100
    );
  const touchSim = (initial: SimRow[], shift = true) => {
    const sim = new ScrollSim(initial, V);
    if (shift)
      sim.setContentShift = (px: number) => {
        sim.contentTop = 24 - px;
      };
    sim.render();
    sim.settle();
    return sim;
  };
  const drag = (sim: ScrollSim, to: number) => {
    sim.controller.setTouchActive(true);
    sim.controller.release('touch-up');
    sim.nativeScroll(to);
    sim.frame();
    sim.settle();
  };
  const lift = (sim: ScrollSim) => {
    sim.controller.setTouchActive(false, true);
    sim.settle();
  };
  const fling = (sim: ScrollSim, to: number) => {
    sim.nativeScroll(to);
    sim.frame();
    sim.settle();
  };
  const bounce = (sim: ScrollSim, elastic: number) => {
    sim.elasticOffset = elastic;
    sim.task(() => sim.controller.onScrollEvent());
    sim.settle();
  };
  const scrollEnd = (sim: ScrollSim) => {
    sim.task(() => sim.controller.onScrollEnd());
    sim.settle();
  };
  const resize = (sim: ScrollSim, key: string, height: number) => {
    sim.render(sim.rows.map((row) => (row.key === key ? { ...row, height } : row)));
    sim.settle();
  };

  it('holds a change made while the finger still drags until the gesture ends', () => {
    const sim = touchSim(rows());
    sim.task(() => sim.controller.jumpToIndex(40));
    sim.settle();
    drag(sim, sim.top - 10);
    sim.writes = [];
    const line = sim.screenTop('t40');
    resize(sim, 't35', 150);
    expect(sim.writes).toEqual([]);
    expect(sim.screenTop('t40')).toBe(line);
    lift(sim);
    scrollEnd(sim);
    expect(sim.writes).toEqual([{ kind: 'by', value: 50 }]);
    expect(sim.contentTop).toBe(24);
    expect(sim.screenTop('t40')).toBe(line);
    expectHealthy(sim);
  });

  it.each([40, 160])(
    'holds a row resized to %ipx above a reader near the end without moving the end',
    (height) => {
      const sim = touchSim(rows());
      drag(sim, sim.maxTop() - 50);
      lift(sim);
      sim.writes = [];
      const top = sim.readScrollTop();
      const range = sim.readScrollHeight();
      const line = sim.screenTop('t79');
      resize(sim, 't70', height);
      expect(sim.writes).toEqual([]);
      expect(sim.readScrollTop()).toBe(top);
      expect(sim.readScrollHeight()).toBe(range);
      expect(sim.screenTop('t79')).toBe(line);
      scrollEnd(sim);
      expect(sim.writes).toHaveLength(1);
      expect(sim.readScrollTop()).toBe(top + height - 100);
      expect(sim.screenTop('t79')).toBe(line);
      expectHealthy(sim);
    }
  );

  it('absorbs where a reverse fling ended and lands where immediate compensation lands', () => {
    const run = (shift: boolean) => {
      const sim = touchSim(rows(), shift);
      sim.task(() => sim.controller.jumpToIndex(40));
      sim.settle();
      drag(sim, sim.top - 10);
      resize(sim, 't35', 150);
      lift(sim);
      fling(sim, sim.top - 1010);
      return sim;
    };
    const held = run(true);
    const written = run(false);
    const line = held.screenTop('t31');
    scrollEnd(held);
    scrollEnd(written);
    expect(held.screenTop('t31')).toBe(line);
    expect(held.contentTop).toBe(24);
    expect(held.readScrollTop()).toBe(written.readScrollTop());
    expect(held.screenTop('t31')).toBe(written.screenTop('t31'));
    expectHealthy(held);
  });

  it.each([1, 2])(
    'holds %i history prepends during a momentum bounce at the top and writes once in bounds',
    (prepends) => {
      const base = rows().map((row) => ({ ...row, turnIndex: row.turnIndex + 24 }));
      const page = (prefix: string, first: number) =>
        turnRows(
          12,
          () => 100,
          () => 100,
          prefix
        ).map((row) => ({ ...row, turnIndex: row.turnIndex + first }));
      const held = touchSim(base);
      const control = touchSim(base);
      const both = (step: (sim: ScrollSim) => void) => {
        step(held);
        step(control);
        expect(held.screenTop('t0')).toBe(control.screenTop('t0'));
        expect(held.covered()).toBe(true);
      };
      both((sim) => {
        sim.task(() => sim.controller.jumpToIndex(1));
        sim.settle();
      });
      both((sim) => drag(sim, 60));
      both(lift);
      held.writes = [];
      both((sim) => fling(sim, 10));
      both((sim) => fling(sim, 0));
      both((sim) => bounce(sim, -17));
      both((sim) => bounce(sim, -113));
      held.render([...page('p', 12), ...held.rows]);
      held.settle();
      if (prepends === 2) {
        both((sim) => bounce(sim, -91));
        held.render([...page('q', 0), ...held.rows]);
        held.settle();
      }
      expect(held.writes).toEqual([]);
      expect(held.screenTop('t0')).toBe(control.screenTop('t0'));
      both((sim) => bounce(sim, -40));
      both((sim) => bounce(sim, 0));
      expect(held.writes).toEqual([]);
      both(scrollEnd);
      expect(held.writes).toEqual([{ kind: 'by', value: prepends * 1200 }]);
      expect(held.readScrollTop()).toBe(prepends * 1200);
      expect(control.readScrollTop()).toBe(0);
      expectHealthy(held);
    }
  );

  it.each(['top', 'bottom'] as const)(
    'keeps a shift through scrollend while overscrolled at the %s, then absorbs it in bounds',
    (edge) => {
      const sim = touchSim(rows());
      if (edge === 'top') {
        sim.task(() => sim.controller.jumpToIndex(3));
        sim.settle();
        drag(sim, sim.top - 20);
      } else {
        drag(sim, sim.maxTop() - 50);
      }
      lift(sim);
      sim.writes = [];
      resize(sim, edge === 'top' ? 't0' : 't70', 150);
      const edgeTop = edge === 'top' ? 0 : sim.maxTop();
      fling(sim, edgeTop);
      const line = sim.screenTop(edge === 'top' ? 't3' : 't79');
      bounce(sim, edge === 'top' ? -25 : 25);
      scrollEnd(sim);
      expect(sim.writes).toEqual([]);
      expect(sim.contentTop).toBe(-26);
      bounce(sim, 0);
      expect(sim.writes).toHaveLength(1);
      expect(sim.contentTop).toBe(24);
      expect(sim.readScrollTop()).toBe(edgeTop + 50);
      expect(sim.screenTop(edge === 'top' ? 't3' : 't79')).toBe(line);
      expectHealthy(sim);
    }
  );
});

describe('following', () => {
  it('keeps the bottom as a pending message appears after the activity row and is then committed', () => {
    const activity: SimRow = {
      key: 'activity',
      turnId: null,
      turnIndex: -1,
      fixed: 'agent-activity',
      height: 36,
      estimate: 36,
    };
    const trailing = (height: number): SimRow => ({
      key: 'trailing',
      turnId: null,
      turnIndex: -1,
      fixed: 'trailing',
      height,
      estimate: 0,
    });
    const turns = turnRows(40, () => 120);
    const sim = new ScrollSim([...turns, activity, trailing(0)], V);
    sim.render();
    sim.settle();
    expectHealthy(sim);

    // The pending message shows in the trailing row, then the history commits
    // it as a turn and the trailing row empties again.
    sim.render([...turns, activity, trailing(140)]);
    sim.settle();
    expect(sim.controller.mode).toBe('follow');
    expectHealthy(sim);
    sim.render([
      ...turns,
      ...turnRows(
        1,
        () => 140,
        () => 88,
        'sent'
      ),
      activity,
      trailing(0),
    ]);
    sim.settle();
    expect(sim.controller.mode).toBe('follow');
    expectHealthy(sim);
  });

  it('keeps the bottom when the viewport grows and clamps (composer shrinking)', () => {
    const sim = new ScrollSim(
      turnRows(50, () => 100),
      V
    );
    sim.render();
    sim.settle();
    sim.resizeViewport(V + 120);
    sim.settle();
    expect(sim.controller.mode).toBe('follow');
    expectHealthy(sim);
    sim.resizeViewport(V - 80);
    sim.settle();
    expect(sim.controller.mode).toBe('follow');
    expectHealthy(sim);
  });
});

describe('manual disclosures', () => {
  const header: SimRow = {
    key: 'tool-header',
    turnId: 'tool-turn',
    turnIndex: 20,
    itemIndex: 0,
    height: 32,
    estimate: 32,
  };
  const prefix = turnRows(
    20,
    () => 100,
    () => 100
  );
  const tail = turnRows(
    3,
    () => 100,
    () => 100,
    'tail'
  );
  const rows = (expanded: boolean) => [
    ...prefix,
    { ...header, height: expanded ? 832 : 32 },
    ...tail,
  ];
  const screenY = (sim: ScrollSim) => sim.contentTop + 2000 - sim.readScrollTop();
  const setup = () => {
    const sim = new ScrollSim(rows(false), V);
    sim.render();
    sim.settle();
    return sim;
  };

  it('holds the clicked header when expanding from follow and while later output grows', () => {
    const sim = setup();
    const before = screenY(sim);
    sim.task(() => sim.controller.preserveDisclosure(header.key, 0));
    sim.render(rows(true));
    sim.settle();
    expect(sim.controller.mode).toBe('read');
    expect(screenY(sim)).toBe(before);
    sim.render([
      ...rows(true),
      ...turnRows(
        2,
        () => 200,
        () => 200,
        'new-output'
      ),
    ]);
    sim.settle();
    expect(screenY(sim)).toBe(before);
    expectHealthy(sim);
  });

  it('does not let the previous downward scroll end resume following after a toggle', () => {
    const sim = setup();
    sim.task(() => sim.controller.release('reader-up'));
    sim.nativeScroll(sim.readScrollTop() - 100);
    sim.settle();
    sim.controller.onReaderInput(false);
    sim.nativeScroll(sim.maxTop());
    sim.settle();
    sim.task(() => sim.controller.preserveDisclosure(header.key, 0));
    sim.task(() => sim.controller.onScrollEnd());
    expect(sim.controller.mode).toBe('read');
    const before = screenY(sim);
    sim.render(rows(true));
    sim.settle();
    expect(screenY(sim)).toBe(before);
    expectHealthy(sim);
  });

  it('reserves bounded space when a collapse near the end would clamp away the header', () => {
    const sim = setup();
    sim.task(() => sim.controller.preserveDisclosure(header.key, 0));
    sim.render(rows(true));
    sim.settle();
    sim.controller.onReaderInput(false);
    sim.nativeScroll(sim.readScrollTop() + screenY(sim) - 20);
    sim.settle();
    expect(screenY(sim)).toBe(20);
    sim.task(() => sim.controller.preserveDisclosure(header.key, 0));
    sim.render(rows(false));
    sim.settle();
    expect(screenY(sim)).toBe(20);
    expect(sim.replyRoom).toBeGreaterThan(0);
    expect(sim.replyRoom).toBeLessThanOrEqual(V);
    expect(sim.disclosureSpace).toBe(true);
    // A small upward scroll shrinks disclosure reply room without stripping its
    // disclosure tag while non-zero space still remains (keeping the escape FAB visible).
    sim.controller.onReaderInput(true);
    sim.nativeScroll(sim.readScrollTop() - 100);
    sim.settle();
    expect(sim.replyRoom).toBeGreaterThan(0);
    expect(sim.replyRoom).toBeLessThan(224);
    expect(sim.disclosureSpace).toBe(true);
    sim.task(() => sim.controller.scrollToBottom());
    sim.settle();
    expect(sim.replyRoom).toBe(0);
    expect(sim.disclosureSpace).toBe(false);
    expect(sim.controller.mode).toBe('follow');
    expectHealthy(sim);
  });

  it('scrollToBottom while suppressed reaches the real bottom, clears disclosure reply room, and settles in read mode', () => {
    const sim = setup();
    sim.task(() => sim.controller.preserveDisclosure(header.key, 0));
    sim.render(rows(true));
    sim.settle();
    sim.controller.onReaderInput(false);
    sim.nativeScroll(sim.readScrollTop() + screenY(sim) - 20);
    sim.settle();
    sim.task(() => sim.controller.preserveDisclosure(header.key, 0));
    sim.render(rows(false));
    sim.settle();
    expect(sim.replyRoom).toBeGreaterThan(0);
    expect(sim.disclosureSpace).toBe(true);

    // Explicit scrollToBottom while suppressed (e.g. multi-select mode) must still
    // scroll to the real bottom and drop disclosure reply room instead of no-oping.
    sim.suppressed = true;
    sim.task(() => sim.controller.scrollToBottom());
    sim.settle();
    expect(sim.replyRoom).toBe(0);
    expect(sim.disclosureSpace).toBe(false);
    expect(sim.readScrollTop()).toBe(sim.maxTop());
    expect(sim.controller.mode).toBe('read');
    const settledTop = sim.readScrollTop();

    // Subsequent streaming growth must not pull the suppressed reader downward.
    sim.render([
      ...rows(false),
      { key: 'late', turnId: 'late', turnIndex: 31, height: 240, estimate: 240 },
    ]);
    sim.settle();
    expect(sim.readScrollTop()).toBe(settledTop);
    expect(sim.controller.mode).toBe('read');
    expectHealthy(sim);
  });

  it.each([false, true])(
    'only reveals a mobile preview when details are entirely outside (hidden=%s)',
    (hidden) => {
      const sim = setup();
      sim.controller.onReaderInput(true);
      if (hidden) sim.nativeScroll(sim.readScrollTop() - (V - screenY(sim) - 32));
      sim.settle();
      const before = screenY(sim);
      sim.task(() => sim.controller.preserveDisclosure(header.key, 0, 32));
      sim.render(rows(true));
      sim.settle();
      expect(screenY(sim)).toBe(hidden ? before - 96 : before);
      expect(sim.controller.mode).toBe('read');
      expectHealthy(sim);
    }
  );

  it.each([0, 36])(
    'anchors an unmounted scrolled-past sticky header at targetScreenY=%s on collapse',
    (targetScreenY) => {
      const detailRows = Array.from({ length: 40 }, (_, i) => ({
        key: `detail-${i}`,
        turnId: 't-disclose',
        turnIndex: 20,
        itemIndex: i + 1,
        itemIdentity: `detail:${i}`,
        firstItemIndex: null,
        placeholder: false,
        fixed: null,
        height: 80,
      }));
      const expandedRows = [...prefix, header, ...detailRows, ...tail];
      const collapsedRows = [...prefix, header, ...tail];
      const sim = new ScrollSim(expandedRows, V);
      sim.render();
      sim.settle();
      // Scroll deep into the expanded body so the header row is far past overscan and unmounted.
      sim.controller.onReaderInput(true);
      sim.nativeScroll(sim.contentTop + 2000 + 2200);
      sim.settle();
      expect(sim.controller.plan().keys).not.toContain(header.key);
      expect(screenY(sim)).toBeLessThan(-1000);

      sim.task(() => sim.controller.preserveDisclosure(header.key, 0, undefined, targetScreenY));
      sim.render(collapsedRows);
      sim.settle();

      expect(sim.controller.mode).toBe('read');
      expect(sim.controller.plan().keys).toContain(header.key);
      expect(screenY(sim)).toBe(targetScreenY);
      expectHealthy(sim);
    }
  );
});

describe('reading', () => {
  it('keeps the row under the reader in place when rows above change size or expand', () => {
    let rows = turnRows(
      80,
      () => 100,
      () => 100
    );
    const sim = new ScrollSim(rows, V);
    sim.render();
    sim.settle();
    sim.task(() => sim.controller.release('wheel-up'));
    sim.nativeScroll(4000);
    sim.settle();
    const key = 't40';
    const before = sim.screenTop(key);
    expect(before).not.toBeNull();

    rows = rows.map((row, i) => (i < 30 ? { ...row, height: row.height + 37 } : row));
    sim.render(rows);
    sim.settle();
    expect(sim.screenTop(key)).toBe(before);

    sim.render(expand(rows, 't10', 9, 140));
    sim.settle();
    expect(sim.screenTop(key)).toBe(before);
    expectHealthy(sim);
  });

  it('keeps and covers reader movement that lands between a sample and a relative write', () => {
    let rows = turnRows(80, () => 100);
    const sim = new ScrollSim(rows, V);
    sim.render();
    sim.settle();
    sim.task(() => sim.controller.release('wheel-up'));
    sim.nativeScroll(4000);
    sim.settle();

    // The reader's fling moves 1500px while the compensation is written.
    const original = sim.scrollBy.bind(sim);
    sim.scrollBy = (delta: number) => {
      sim.scrollBy = original;
      original(delta + 1500);
    };
    rows = rows.map((row, i) => (i < 20 ? { ...row, height: row.height + 50 } : row));
    sim.render(rows);
    expect(sim.covered()).toBe(true);
    sim.settle();
    expectHealthy(sim);
    // A later event reporting the same offset changes nothing.
    const top = sim.readScrollTop();
    sim.task(() => sim.controller.onScrollEvent());
    expect(sim.readScrollTop()).toBe(top);
    expect(sim.covered()).toBe(true);
  });

  // Ten 100px turns, the placeholder of turn t10 (60px, keyed by its turn id,
  // like the product's), then ten more turns.
  const aroundPlaceholder = (): SimRow[] => [
    ...turnRows(
      10,
      () => 100,
      () => 100
    ),
    { key: 't10', turnId: 't10', turnIndex: 10, placeholder: true, height: 60, estimate: 60 },
    ...turnRows(
      10,
      () => 100,
      () => 100
    ).map((row, i) => ({
      ...row,
      key: `t${i + 11}`,
      turnId: `t${i + 11}`,
      turnIndex: i + 11,
    })),
  ];

  it('lets the reader rest inside a placeholder, then keeps the offset when its turn hydrates under the same key', () => {
    let rows = aroundPlaceholder();
    const sim = new ScrollSim(rows, 300);
    sim.render();
    sim.settle();
    sim.task(() => sim.controller.release('wheel-up'));
    sim.writes = [];
    // 30px into the placeholder (content top 24 + ten 100px rows).
    sim.nativeScroll(1054);
    sim.settle();
    expect(sim.writes).toEqual([]);
    expect(sim.readScrollTop()).toBe(1054);

    // A user turn hydrates into one taller row with the same key.
    rows = rows.map((row) =>
      row.key === 't10' ? { ...row, placeholder: false, height: 200, estimate: 60 } : row
    );
    sim.render(rows);
    sim.settle();
    expect(sim.screenTop('t10')).toBe(-30);
    expectHealthy(sim);
  });

  it('lands on the first row of a turn that hydrates into rows with new keys', () => {
    const rows = aroundPlaceholder();
    const sim = new ScrollSim(rows, 300);
    sim.render();
    sim.settle();
    sim.task(() => sim.controller.release('wheel-up'));
    sim.nativeScroll(1054);
    sim.settle();

    sim.render(expand(rows, 't10', 3, 100));
    sim.settle();
    expect(sim.screenTop('t10.0')).toBe(0);
    expectHealthy(sim);
  });

  it('gets its offset back when the row it read is evicted to a placeholder and hydrates again', () => {
    let rows = aroundPlaceholder().map((row) =>
      row.key === 't10' ? { ...row, placeholder: false, height: 200, estimate: 60 } : row
    );
    const sim = new ScrollSim(rows, 300);
    sim.render();
    sim.settle();
    sim.task(() => sim.controller.release('wheel-up'));
    sim.nativeScroll(1024 + 150);
    sim.settle();
    expect(sim.screenTop('t10')).toBe(-150);

    // Evicted: the placeholder is shorter than the offset, which clamps to it.
    rows = rows.map((row) => (row.key === 't10' ? { ...row, placeholder: true, height: 60 } : row));
    sim.render(rows);
    sim.settle();
    expect(sim.screenTop('t10')).toBe(-60);

    rows = rows.map((row) =>
      row.key === 't10' ? { ...row, placeholder: false, height: 200 } : row
    );
    sim.render(rows);
    sim.settle();
    expect(sim.screenTop('t10')).toBe(-150);
    expectHealthy(sim);
  });

  it('moves the row under the reader by exactly each wheel step through mixed hydrated and placeholder turns', () => {
    // Every third turn is a placeholder; hydrated rows are taller than their
    // estimates, so rows are measured (and compensated) as they come into view.
    const rows: SimRow[] = Array.from({ length: 120 }, (_, i) =>
      i % 3 === 1
        ? {
            key: `t${i}`,
            turnId: `t${i}`,
            turnIndex: i,
            placeholder: true,
            height: 88,
            estimate: 88,
          }
        : {
            key: `t${i}`,
            turnId: `t${i}`,
            turnIndex: i,
            height: 120 + (i % 5) * 45,
            estimate: 60,
          }
    );
    const sim = new ScrollSim(rows, V);
    sim.render();
    sim.settle();
    sim.task(() => sim.controller.release('wheel-up'));
    const step = 173;
    for (let i = 0; i < 60 && sim.readScrollTop() > step; i++) {
      const y = sim.readScrollTop();
      const [key, top] = [...sim.mounted].findLast(([, rowTop]) => rowTop <= y - sim.contentTop)!;
      const before = sim.contentTop + top - y;
      sim.nativeScroll(y - step);
      sim.settle();
      expect(sim.screenTop(key)).toBe(before + step);
      expectHealthy(sim);
    }
  });

  // Rows streamed in while the reader was above were never mounted, so the
  // bottom a fast fling runs into is estimated and too short. The compositor
  // stops the fling at that stale bottom while the engine has already grown
  // the range behind it, so the scroll lands short of the new bottom.
  const flingIntoStaleBottom = () => {
    const sim = new ScrollSim(
      turnRows(40, () => 100),
      V
    );
    sim.render();
    sim.settle();
    sim.task(() => sim.controller.release('wheel-up'));
    sim.nativeScroll(sim.maxTop() - 2000);
    sim.settle();
    const streamed = turnRows(
      6,
      () => 300,
      () => 60,
      'late'
    ).map((row, i) => ({ ...row, turnIndex: 40 + i }));
    sim.render([...sim.rows, ...streamed]);
    sim.settle();
    const wall = sim.maxTop();
    sim.controller.setTouchActive(true);
    sim.controller.setTouchActive(false);
    // The fling's first steps mount and measure the streamed rows...
    sim.nativeScroll(wall - 700);
    sim.settle();
    expect(sim.maxTop()).toBeGreaterThan(wall + 1000);
    return { sim, wall };
  };

  it('follows again when a fast downward fling stops at the bottom it was scrolling toward', () => {
    const { sim, wall } = flingIntoStaleBottom();
    // ...and the fling dies against the range the compositor last saw.
    sim.nativeScroll(wall);
    sim.settle();
    sim.task(() => sim.controller.onScrollEnd());
    sim.settle();
    expect(sim.controller.mode).toBe('follow');
    expect(sim.readScrollTop()).toBe(sim.maxTop());
    expectHealthy(sim);
  });

  it('keeps reading when a downward scroll comes to rest anywhere else', () => {
    const { sim, wall } = flingIntoStaleBottom();
    sim.nativeScroll(wall - 300);
    sim.settle();
    sim.task(() => sim.controller.onScrollEnd());
    sim.settle();
    expect(sim.controller.mode).toBe('read');
    expect(sim.readScrollTop()).toBe(wall - 300);
  });
});

describe('commands', () => {
  it('lands a jump that arrives while a transaction is still in flight', () => {
    let rows = turnRows(
      200,
      (i) => 60 + (i % 5) * 30,
      () => 50
    );
    const sim = new ScrollSim(rows, V);
    sim.render();
    sim.settle();
    // A size change starts a transaction whose commit is still pending when an
    // outline jump arrives in the same task.
    rows = rows.map((row, i) => (i === 190 ? { ...row, height: row.height + 40 } : row));
    sim.rows = rows;
    sim.task(() => {
      sim.controller.onRowsResized([{ key: 't190', height: rows[190]!.height }]);
      sim.controller.jumpToIndex(20);
    });
    sim.settle();
    expect(sim.screenTop('t20')).toBe(0);
    expect(sim.controller.mode).toBe('read');
    expectHealthy(sim);
  });

  it('keeps a jumped row at the top while the rows around it hydrate into several rows', () => {
    let rows = turnRows(
      200,
      () => 100,
      () => 60
    );
    const sim = new ScrollSim(rows, V);
    sim.render();
    sim.settle();
    sim.task(() => sim.controller.jumpToIndex(100));
    sim.settle();
    expect(sim.screenTop('t100')).toBe(0);
    // Placeholder turns on both sides become several rows, one after another.
    for (const key of ['t95', 't98', 't99', 't103', 't90']) {
      rows = expand(rows, key, 4, 80);
      sim.render(rows);
      sim.settle();
      expect(sim.screenTop('t100')).toBe(0);
    }
    expectHealthy(sim);
  });

  it('holds a sent message below 100px of context with reply room, then follows once the reply fills it', () => {
    let rows = turnRows(30, () => 100);
    const sim = new ScrollSim(rows, V);
    sim.render();
    sim.settle();
    rows = [
      ...rows,
      ...turnRows(
        1,
        () => 80,
        () => 80,
        'sent'
      ),
    ];
    sim.render(rows);
    sim.settle();
    sim.task(() => sim.controller.anchorToRow(rows.length - 1));
    sim.settle();
    expect(sim.controller.mode).toBe('sent');
    expect(sim.screenTop('sent0')).toBe(sim.contentTop + 100);
    expect(sim.replyRoom).toBe(V - sim.contentTop - sim.paddingBottom - 100 - 80);
    expect(sim.disclosureSpace).toBe(false);
    expect(sim.screenTop('t29') + 100).toBe(sim.contentTop + 100);

    const reply: SimRow = {
      key: 'reply',
      turnId: 'reply',
      turnIndex: 31,
      height: 50,
      estimate: 50,
    };
    rows = [...rows, reply];
    for (let height = 50; height < 900; height += 90) {
      rows = rows.map((row) => (row.key === 'reply' ? { ...row, height } : row));
      sim.render(rows);
      sim.settle();
      if (sim.controller.mode === 'sent') {
        expect(sim.screenTop('sent0')).toBe(sim.contentTop + 100);
      }
    }
    expect(sim.controller.mode).toBe('follow');
    expect(sim.replyRoom).toBe(0);
    expectHealthy(sim);
  });

  it('releases a sent message to read instead of pulling downward when suppressed as the reply fills reply room', () => {
    let rows = turnRows(30, () => 100);
    const sim = new ScrollSim(rows, V);
    sim.render();
    sim.settle();
    rows = [
      ...rows,
      ...turnRows(
        1,
        () => 80,
        () => 80,
        'sent'
      ),
    ];
    sim.render(rows);
    sim.settle();
    sim.task(() => sim.controller.anchorToRow(rows.length - 1));
    sim.settle();
    expect(sim.controller.mode).toBe('sent');
    const anchoredTop = sim.readScrollTop();

    sim.suppressed = true;
    const reply: SimRow = {
      key: 'reply',
      turnId: 'reply',
      turnIndex: 31,
      height: 120,
      estimate: 120,
    };
    rows = [...rows, reply];
    sim.render(rows);
    sim.settle();
    expect(sim.readScrollTop()).toBe(anchoredTop);

    // Growing the reply past the reserved room must not pull the suppressed reader down.
    rows = rows.map((row) => (row.key === 'reply' ? { ...row, height: 700 } : row));
    sim.render(rows);
    sim.settle();
    expect(sim.controller.mode).toBe('read');
    expect(sim.replyRoom).toBe(0);
    expect(sim.readScrollTop()).toBe(anchoredTop);
    expectHealthy(sim);
  });

  it.each([true, false])(
    'clamps send context to the start (reduced motion: %s)',
    (reducedMotion) => {
      for (const previousHeight of [0, 60]) {
        const rows =
          previousHeight === 0
            ? turnRows(1, () => 80)
            : turnRows(2, (i) => (i === 0 ? previousHeight : 80));
        const sim = new ScrollSim(rows, V);
        sim.reducedMotion = reducedMotion;
        sim.render();
        sim.settle();
        sim.task(() => sim.controller.anchorToRow(rows.length - 1));
        sim.settle();
        expect(sim.readScrollTop()).toBe(0);
        expect(sim.screenTop(rows[rows.length - 1]!.key)).toBe(sim.contentTop + previousHeight);
        expect(sim.replyRoom).toBe(V - sim.contentTop - sim.paddingBottom - previousHeight - 80);
        expectHealthy(sim);
      }
    }
  );

  it.each([500, 900])(
    'shows the end of a %spx sent message that cannot fit below context',
    (height) => {
      const rows = [
        ...turnRows(30, () => 100),
        ...turnRows(
          1,
          () => height,
          () => height,
          'sent'
        ),
      ];
      const sim = new ScrollSim(rows, V);
      sim.render();
      sim.settle();
      sim.task(() => sim.controller.anchorToRow(rows.length - 1));
      sim.settle();
      expect(sim.controller.mode).toBe('follow');
      expect(sim.replyRoom).toBe(0);
      expect(sim.screenTop('sent0') + height).toBe(V - sim.paddingBottom);
      expectHealthy(sim);
    }
  );
});

describe('onScroll must not re-enter a cycle (React #185)', () => {
  it('keeps an anchor on a creation record that its hydrated neighbour groups away', () => {
    // Consecutive creation records c0, c1 share c0's row only while c0 is
    // hydrated, and the hydration window follows each reported offset.
    const rowsFor = (grouped: boolean): SimRow[] => [
      ...turnRows(20, () => 300),
      grouped
        ? {
            key: 'c0',
            turnId: 'c0',
            turnIndex: 20,
            groupTurnIds: ['c1'],
            height: 160,
            estimate: 60,
          }
        : { key: 'c0', turnId: 'c0', turnIndex: 20, placeholder: true, height: 60, estimate: 60 },
      ...(grouped ? [] : [{ key: 'c1', turnId: 'c1', turnIndex: 21, height: 100, estimate: 60 }]),
      ...turnRows(18, () => 300, undefined, 'u').map((row) => ({
        ...row,
        turnIndex: row.turnIndex + 22,
      })),
    ];
    let grouped = false;
    const sim: ScrollSim = new ScrollSim(rowsFor(grouped), V, {
      // A recorded turn index can be out of date; the production report fell
      // back from the missing row to a turn ~9000px away.
      savedState: {
        formatVersion: 1,
        intent: {
          kind: 'read',
          anchor: {
            kind: 'turn',
            turnId: 'c1',
            turnIndex: 3,
            rowKey: 'c1',
            item: null,
            offsetPx: 0,
          },
          screenY: 0,
        },
        sizes: null,
      },
      callbacks: {
        onScroll: (offset) => {
          const top = sim.rows[sim.controller.findItemIndex(offset - sim.contentTop)]!;
          const next = Math.abs(top.turnIndex - 20) <= 4;
          if (next === grouped) return;
          grouped = next;
          sim.render(rowsFor(grouped));
        },
      },
    });
    sim.render();
    sim.settle();
    expect(grouped).toBe(true);
    expect(sim.screenTop('c0')).toBe(0);
    expectHealthy(sim);
  });
});

describe('hidden viewport', () => {
  // An inactive tab stays mounted under `display: none` and keeps committing
  // as its conversation streams. Reporting its offset 0 to the view once fed a
  // synchronous render loop (React #185).
  function observe(sim: ScrollSim) {
    const seen = { scrolls: [] as number[], transactions: 0 };
    sim.controller.setCallbacks({
      onScroll: (offset) => seen.scrolls.push(offset),
      onDiagnostic: () => {
        seen.transactions += 1;
      },
    });
    return seen;
  }

  it('reports nothing while hidden and shows again at the reading position, whatever changed above it', () => {
    let rows = turnRows(
      60,
      () => 100,
      () => 100
    );
    const sim = new ScrollSim(rows, V);
    sim.render();
    sim.settle();
    sim.task(() => sim.controller.jumpToIndex(30));
    sim.settle();
    const seen = observe(sim);
    const writes = sim.writes.length;

    sim.setHidden(true);
    rows = expand(rows, 't5', 14, 100);
    sim.render(rows);
    sim.settle();
    rows = [...rows, ...turnRows(3, () => 200, undefined, 'n')];
    sim.render(rows);
    sim.settle();
    expect(seen).toEqual({ scrolls: [], transactions: 0 });
    expect(sim.writes.length).toBe(writes);
    expect(sim.controller.mode).toBe('read');

    sim.setHidden(false);
    sim.settle();
    expectHealthy(sim);
    expect(sim.screenTop('t30')).toBe(0);
    expect(seen.scrolls.at(-1)).toBe(sim.readScrollTop());
  });
});

describe('momentum diagnostics', () => {
  it('keeps the reading anchor when a viewport clamp ends an active downward sequence', () => {
    const sim = new ScrollSim(
      turnRows(
        40,
        () => 100,
        () => 100
      ),
      V
    );
    sim.render();
    sim.settle();
    sim.task(() => sim.controller.jumpToIndex(30));
    sim.settle();
    sim.controller.setTouchActive(true);
    sim.controller.setTouchActive(false);
    const reading = sim.maxTop() - 80;
    sim.nativeScroll(reading);
    sim.settle();
    // Browser scroll steps sample the clamp before its resize delivery.
    sim.viewport = V + 120;
    sim.frame();
    sim.task(() => sim.controller.onViewportResized());
    sim.task(() => sim.controller.onScrollEnd());
    sim.resizeViewport(V);
    sim.settle();
    expect(sim.controller.mode).toBe('read');
    expect(sim.readScrollTop()).toBe(reading);
    expectHealthy(sim);
  });

  it('waits for the native fling to finish before closing a near-bottom gap', () => {
    const sim = new ScrollSim(
      turnRows(
        40,
        () => 100,
        () => 100
      ),
      V
    );
    sim.render();
    sim.settle();
    sim.controller.release('touch-up');
    sim.nativeScroll(sim.maxTop() - 100);
    sim.settle();
    sim.controller.setTouchActive(true);
    sim.controller.setTouchActive(false);
    sim.writes = [];
    sim.nativeScroll(sim.maxTop() - 3);
    sim.settle();
    // Output and parent commits at this position must not interrupt the fling.
    sim.render();
    sim.settle();
    expect(sim.controller.mode).toBe('read');
    expect(sim.readScrollTop()).toBe(sim.maxTop() - 3);
    expect(sim.writes).toEqual([]);
    sim.task(() => sim.controller.onScrollEnd());
    sim.settle();
    expect(sim.controller.mode).toBe('follow');
    expect(sim.readScrollTop()).toBe(sim.maxTop());
    expectHealthy(sim);
  });

  it('ignores elastic overshoot and rebound without losing native input', () => {
    const sim = new ScrollSim(
      turnRows(
        40,
        () => 100,
        () => 100
      ),
      V
    );
    sim.render();
    sim.settle();
    sim.controller.release('touch-up');
    sim.nativeScroll(sim.maxTop() - 100);
    sim.settle();
    sim.controller.setTouchActive(true);
    sim.controller.setTouchActive(false);
    sim.nativeScroll(sim.maxTop());
    sim.settle();
    expect(sim.controller.mode).toBe('follow');
    sim.writes = [];
    for (const sample of [24, 18, 12, 6, 0]) {
      sim.elasticOffset = sample;
      sim.task(() => sim.controller.onScrollEvent());
      sim.render();
      sim.settle();
      expect(sim.controller.mode).toBe('follow');
      expect(sim.controller.scrollOffset).toBe(sim.maxTop());
    }
    expect(sim.writes).toEqual([]);
    // Input survives the automatic edge transition until scrollend.
    sim.nativeScroll(sim.maxTop() - 60);
    sim.settle();
    expect(sim.controller.mode).toBe('read');
    expect(sim.readScrollTop()).toBe(sim.maxTop() - 60);
    expectHealthy(sim);
  });

  it.each([0, 40])(
    'compensates %ipx row growth above an elastic read anchor without drifting it',
    (growth) => {
      const sim = new ScrollSim(
        turnRows(
          40,
          () => 100,
          () => 100
        ),
        V
      );
      sim.render();
      sim.settle();
      sim.controller.release('reader-up');
      const before = sim.readScrollTop();
      const anchor = sim.controller.currentIntent;
      const rowTop = sim.screenTop('t35');
      sim.elasticOffset = 24;
      // Growth above the reading anchor needs compensation. Additional
      // growth below it leaves room for an incorrect +24px write to escape clamp.
      sim.rows[33]!.height += growth;
      sim.rows[39]!.height += 100;
      sim.task(() =>
        sim.controller.onRowsResized([
          { key: 't33', height: 100 + growth },
          { key: 't39', height: 200 },
        ])
      );
      sim.settle();
      expect(sim.readScrollTop()).toBe(before + growth);
      expect(sim.screenTop('t35')).toBe(rowTop);
      expect(sim.controller.currentIntent).toEqual(anchor);
      expectHealthy(sim);
    }
  );

  it('preserves the top reading anchor when content inset changes during negative overscroll', () => {
    const sim = new ScrollSim(
      turnRows(
        40,
        () => 100,
        () => 100
      ),
      V
    );
    sim.render();
    sim.settle();
    sim.controller.release('reader-up');
    sim.nativeScroll(0);
    sim.settle();
    const anchor = sim.controller.currentIntent;
    const rowTop = sim.screenTop('t0');
    sim.elasticOffset = -24;
    sim.contentTop += 40;
    sim.task(() => sim.controller.onViewportResized());
    sim.settle();
    expect(sim.readScrollTop()).toBe(40);
    expect(sim.screenTop('t0')).toBe(rowTop);
    expect(sim.controller.currentIntent).toEqual(anchor);
    expectHealthy(sim);
  });
});

describe('session switch & restore', () => {
  it('persists replyRoom and disclosureSpace across unmount and remount', () => {
    const initialRows: SimRow[] = [
      ...turnRows(
        20,
        () => 100,
        () => 100
      ),
      { key: 'user-3', turnId: 'u3', turnIndex: 20, height: 80, estimate: 80 },
      { key: 'thought-3', turnId: 'a3', turnIndex: 21, height: 40, estimate: 40 },
    ];
    const sim = new ScrollSim(initialRows, V);
    sim.render();
    sim.settle();

    sim.task(() => sim.controller.anchorToRow(20));
    sim.settle();
    const headerBefore = sim.screenTop('thought-3')!;
    expect(sim.replyRoom).toBeGreaterThan(0);

    sim.task(() => sim.controller.preserveDisclosure('thought-3', 0));
    sim.settle();
    expect(sim.controller.mode).toBe('read');
    expect(sim.screenTop('thought-3')).toBe(headerBefore);
    expect(sim.replyRoom).toBeGreaterThan(0);

    const saved = sim.controller.savedState();
    expect(saved.intent.kind).toBe('read');
    if (saved.intent.kind === 'read') {
      expect(saved.intent.replyRoom).toBeGreaterThan(0);
      expect(saved.intent.disclosureSpace).toBe(true);
    }

    const remountShort = new ScrollSim(
      initialRows.map((row) => ({ ...row })),
      V,
      { savedState: saved }
    );
    remountShort.render();
    expect(remountShort.screenTop('thought-3')).toBe(headerBefore);
    expect(remountShort.replyRoom).toBeGreaterThan(0);
    expectHealthy(remountShort);

    const grownRows: SimRow[] = [
      ...initialRows.map((row) => ({ ...row })),
      { key: 'thought-3-detail', turnId: 'a3', turnIndex: 21, height: 900, estimate: 120 },
    ];
    const remountGrown = new ScrollSim(grownRows, V, { savedState: saved });
    remountGrown.render();
    expect(remountGrown.screenTop('thought-3')).toBe(headerBefore);
    expect(remountGrown.replyRoom).toBe(0);
    expectHealthy(remountGrown);
  });

  it('aligns a fallback disclosure anchor to the viewport top instead of subtracting the old screenY', () => {
    const rows: SimRow[] = [
      ...turnRows(
        20,
        () => 100,
        () => 100
      ),
      { key: 'a3-worked', turnId: 'a3', turnIndex: 20, height: 40, estimate: 40 },
      { key: 'a3-thought', turnId: 'a3', turnIndex: 20, height: 40, estimate: 40 },
      { key: 'a3-answer', turnId: 'a3', turnIndex: 20, height: 700, estimate: 700 },
    ];
    const sim = new ScrollSim(rows, V);
    sim.render();
    sim.settle();

    sim.controller.release('reader-up');
    const thoughtOffset = sim.controller.getItemOffset(21);
    sim.nativeScroll(sim.contentTop + thoughtOffset - 500);
    sim.settle();
    expect(sim.screenTop('a3-thought')).toBe(500);

    sim.task(() => sim.controller.preserveDisclosure('a3-thought', 0));
    sim.settle();
    const saved = sim.controller.savedState();

    const foldedRows = rows.filter((row) => row.key !== 'a3-thought').map((row) => ({ ...row }));
    const remount = new ScrollSim(foldedRows, V, { savedState: saved });
    remount.render();
    expect(remount.screenTop('a3-worked')).toBe(0);
    expectHealthy(remount);
  });

  it.each([false, true])('brings a point inside a tall row to the top (smooth: %s)', (smooth) => {
    const sim = new ScrollSim(
      turnRows(
        30,
        (i) => (i === 10 ? 3 * V : 100),
        () => 100
      ),
      V
    );
    sim.render();
    sim.settle();
    // The row is measured once it is on screen.
    sim.task(() => sim.controller.jumpToIndex(10));
    sim.settle();
    sim.task(() => sim.controller.jumpToRow('t10', 2 * V, smooth));
    sim.settle();
    expect(sim.screenTop('t10')).toBe(-2 * V);
    // A point above the row leaves room over its first line.
    sim.task(() => sim.controller.jumpToRow('t10', -150, smooth));
    sim.settle();
    expect(sim.screenTop('t10')).toBe(150);
    expectHealthy(sim);
  });

  it('re-measures same-key rows synchronously on remount when restored sizes went stale', () => {
    const rows = turnRows(
      30,
      () => 100,
      () => 100
    );
    const sim = new ScrollSim(rows, V, { layoutVersion: '800|md' });
    sim.render();
    sim.settle();
    sim.task(() => sim.controller.jumpToIndex(15, false));
    sim.settle();
    expect(sim.screenTop('t15')).toBe(0);
    const saved = sim.controller.savedState();

    const updatedRows = rows.map((row) => ({ ...row }));
    updatedRows[14]!.height = 400;
    updatedRows[15]!.height = 300;

    const remount = new ScrollSim(updatedRows, V, { savedState: saved });
    remount.render();
    expect(remount.controller.getItemSize(14)).toBe(400);
    expect(remount.controller.getItemSize(15)).toBe(300);
    expect(remount.screenTop('t15')).toBe(0);
    expectHealthy(remount);
  });

  it('re-measures same-key rows synchronously on reshow after a hidden tab grows', () => {
    const rows = turnRows(
      30,
      () => 100,
      () => 100
    );
    const sim = new ScrollSim(rows, V, { layoutVersion: '800|md' });
    sim.render();
    sim.settle();
    sim.task(() => sim.controller.jumpToIndex(15, false));
    sim.settle();
    expect(sim.screenTop('t15')).toBe(0);

    sim.setHidden(true);
    sim.rows[14]!.height = 350;
    sim.rows[15]!.height = 260;

    sim.setHidden(false);
    expect(sim.controller.getItemSize(14)).toBe(350);
    expect(sim.controller.getItemSize(15)).toBe(260);
    expect(sim.screenTop('t15')).toBe(0);
    expectHealthy(sim);
  });

  it('preserves disclosure screenY and offsetPx when an item re-indexes under the same itemIdentity', () => {
    const rows: SimRow[] = [
      ...turnRows(
        20,
        () => 100,
        () => 100
      ),
      {
        key: 'a3-tool-old',
        turnId: 'a3',
        turnIndex: 20,
        itemIndex: 0,
        itemIdentity: 'tool-call-1',
        height: 80,
        estimate: 80,
      },
      { key: 'a3-tail', turnId: 'a3', turnIndex: 20, itemIndex: 1, height: 700, estimate: 700 },
    ];
    const sim = new ScrollSim(rows, V);
    sim.render();
    sim.settle();

    sim.controller.release('reader-up');
    sim.nativeScroll(sim.contentTop + sim.controller.getItemOffset(20) - 240);
    sim.settle();
    sim.task(() => sim.controller.preserveDisclosure('a3-tool-old', 15));
    sim.settle();
    const saved = sim.controller.savedState();

    const reindexed: SimRow[] = [
      ...turnRows(
        20,
        () => 100,
        () => 100
      ),
      { key: 'a3-thought', turnId: 'a3', turnIndex: 20, itemIndex: 0, height: 60, estimate: 60 },
      {
        key: 'a3-tool-new',
        turnId: 'a3',
        turnIndex: 20,
        itemIndex: 1,
        itemIdentity: 'tool-call-1',
        height: 80,
        estimate: 80,
      },
      { key: 'a3-tail', turnId: 'a3', turnIndex: 20, itemIndex: 2, height: 700, estimate: 700 },
    ];
    const remount = new ScrollSim(reindexed, V, { savedState: saved });
    remount.render();
    expect(remount.screenTop('a3-tool-new')).toBe(240);
    expectHealthy(remount);
  });

  it('preserves offscreen cached sizes in snapshot when layoutVersion matches and drops them when it changes', () => {
    const rows = turnRows(
      40,
      (i) => (i === 0 ? 137 : 100),
      () => 60
    );
    const first = new ScrollSim(rows, V, { layoutVersion: '800|md' });
    first.render();
    first.settle();
    first.task(() => first.controller.jumpToIndex(0, false));
    first.settle();
    expect(first.controller.getItemSize(0)).toBe(137);
    first.task(() => first.controller.jumpToIndex(30, false));
    first.settle();
    const saved = first.controller.savedState();
    expect(saved.sizes?.sizes[0]).toBe(137);

    const sameWidth = new ScrollSim(
      rows.map((row) => ({ ...row })),
      V,
      { savedState: saved }
    );
    sameWidth.render();
    expect(sameWidth.mounted.has('t0')).toBe(false);
    expect(sameWidth.controller.savedState().sizes?.sizes[0]).toBe(137);

    sameWidth.controller.setLayoutVersion('1000|md');
    expect(sameWidth.controller.savedState().sizes?.sizes[0]).toBe(UNCACHED);
  });
});

describe('unread entry anchor', () => {
  it('aligns the target user row to contentTop on initial open and stays stationary while the reply streams below', () => {
    const rows = turnRows(
      30,
      (i) => (i === 29 ? 1200 : 100),
      () => 80
    );
    const sim = new ScrollSim(rows, V, {
      entryAnchor: { token: 1, rowKey: 't28', synced: true },
    });
    sim.contentTop = 80;
    sim.render();
    sim.settle();

    expect(sim.controller.mode).toBe('read');
    expect(sim.controller.isSticky).toBe(false);
    expect(sim.screenTop('t28')).toBe(80);
    expectHealthy(sim);

    sim.render(rows.map((row) => (row.key === 't29' ? { ...row, height: 1800 } : row)));
    sim.settle();
    expect(sim.controller.mode).toBe('read');
    expect(sim.screenTop('t28')).toBe(80);
    expectHealthy(sim);
  });

  it('clamps a short unread reply naturally without blank room and keeps the user row stationary as streaming grows', () => {
    const rows = turnRows(
      20,
      (i) => (i === 19 ? 150 : 100),
      () => 100
    );
    const sim = new ScrollSim(rows, V, {
      entryAnchor: { token: 1, rowKey: 't18', synced: true },
    });
    sim.contentTop = 24;
    sim.render();
    sim.settle();

    expect(sim.controller.mode).toBe('read');
    expect(sim.replyRoom).toBe(0);
    expect(sim.readScrollTop()).toBe(sim.maxTop());
    const settledUserTop = sim.screenTop('t18');
    expect(settledUserTop).toBeGreaterThan(24);
    expectHealthy(sim);

    sim.render(rows.map((row) => (row.key === 't19' ? { ...row, height: 900 } : row)));
    sim.settle();
    expect(sim.screenTop('t18')).toBe(settledUserTop);
    expectHealthy(sim);
  });

  it('re-targets once when live sync delivers a newer user turn, unless the reader interacted first', () => {
    const cached = turnRows(
      20,
      (i) => (i === 19 ? 900 : 100),
      () => 100
    );
    const sim = new ScrollSim(cached, V, {
      entryAnchor: { token: 1, rowKey: 't18', synced: false },
    });
    sim.render();
    sim.settle();
    expect(sim.screenTop('t18')).toBe(sim.contentTop);

    const live: SimRow[] = [
      ...cached,
      { key: 't20', turnId: 't20', turnIndex: 20, height: 100, estimate: 100 },
      { key: 't21', turnId: 't21', turnIndex: 21, height: 1100, estimate: 100 },
    ];
    sim.entryAnchor = { token: 1, rowKey: 't20', synced: true };
    sim.render(live);
    sim.settle();
    expect(sim.screenTop('t20')).toBe(sim.contentTop);
    expectHealthy(sim);

    const simInteracted = new ScrollSim(cached, V, {
      entryAnchor: { token: 1, rowKey: 't18', synced: false },
    });
    simInteracted.render();
    simInteracted.settle();
    simInteracted.controller.onReaderInput(true);
    simInteracted.nativeScroll(simInteracted.top - 300);
    simInteracted.frame();
    const readerOffset = simInteracted.readScrollTop();

    simInteracted.entryAnchor = { token: 1, rowKey: 't20', synced: true };
    simInteracted.render(live);
    simInteracted.settle();
    expect(simInteracted.readScrollTop()).toBe(readerOffset);
    expectHealthy(simInteracted);
  });

  it('overrides stale savedState intent on unread entry while keeping cached sizes, and anchors hidden tabs on reshow', () => {
    const rows = turnRows(
      30,
      (i) => (i === 29 ? 1000 : 100),
      () => 60
    );
    const first = new ScrollSim(rows, V);
    first.render();
    first.settle();
    first.task(() => first.controller.jumpToIndex(5, false));
    first.settle();
    const saved = first.controller.savedState();

    const reopened = new ScrollSim(rows, V, {
      savedState: saved,
      entryAnchor: { token: 1, rowKey: 't28', synced: true },
    });
    reopened.render();
    reopened.settle();
    expect(reopened.screenTop('t28')).toBe(reopened.contentTop);
    expectHealthy(reopened);

    reopened.setHidden(true);
    const grown: SimRow[] = [
      ...rows,
      { key: 't30', turnId: 't30', turnIndex: 30, height: 100, estimate: 100 },
      { key: 't31', turnId: 't31', turnIndex: 31, height: 1000, estimate: 100 },
    ];
    reopened.rows = grown;
    reopened.entryAnchor = { token: 2, rowKey: 't30', synced: true };
    reopened.setHidden(false);
    reopened.settle();
    expect(reopened.screenTop('t30')).toBe(reopened.contentTop);
    expectHealthy(reopened);
  });

  it('falls back to bottom follow when an unread conversation has no user row', () => {
    const rows = turnRows(
      15,
      () => 120,
      () => 100
    );
    const sim = new ScrollSim(rows, V, {
      entryAnchor: { token: 1, rowKey: null, synced: true },
    });
    sim.render();
    sim.settle();
    expect(sim.controller.mode).toBe('follow');
    expect(sim.controller.isSticky).toBe(true);
    expectHealthy(sim);
  });

  it('mode=follow supersedes stale scrolled-up savedState on mount and reshow without breaking later upward scroll', () => {
    const rows = turnRows(
      30,
      () => 120,
      () => 100
    );
    const first = new ScrollSim(rows, V);
    first.render();
    first.settle();
    first.task(() => first.controller.jumpToIndex(3, false));
    first.settle();
    expect(first.controller.mode).toBe('read');
    const saved = first.controller.savedState();

    // Fresh mount with mode='follow' supersedes stale read savedState and opens at the bottom.
    const reopened = new ScrollSim(rows, V, {
      savedState: saved,
      entryAnchor: { token: 1, rowKey: null, synced: false, mode: 'follow' },
    });
    reopened.render();
    reopened.settle();
    expect(reopened.controller.mode).toBe('follow');
    expect(reopened.controller.isSticky).toBe(true);
    expect(reopened.readScrollTop()).toBe(reopened.maxTop());
    expectHealthy(reopened);

    // Once settled, manual upward scroll stays in read mode even after synced flips true.
    reopened.task(() => reopened.controller.jumpToIndex(4, false));
    reopened.settle();
    expect(reopened.controller.mode).toBe('read');
    reopened.entryAnchor = { token: 1, rowKey: null, synced: true, mode: 'follow' };
    reopened.render();
    reopened.settle();
    expect(reopened.controller.mode).toBe('read');

    // Hiding and reshowing with a newer unread token jumps straight back to bottom follow.
    reopened.setHidden(true);
    reopened.rows = [
      ...rows,
      { key: 't30', turnId: 't30', turnIndex: 30, height: 140, estimate: 100 },
    ];
    reopened.entryAnchor = { token: 2, rowKey: null, synced: true, mode: 'follow' };
    reopened.setHidden(false);
    reopened.settle();
    expect(reopened.controller.mode).toBe('follow');
    expect(reopened.controller.isSticky).toBe(true);
    expect(reopened.readScrollTop()).toBe(reopened.maxTop());
    expectHealthy(reopened);
  });

  it('mode=follow with preserveReadIntent follows on cold open or follow state, but preserves explicit read anchors across remount and reshow', () => {
    const rows = turnRows(
      30,
      () => 120,
      () => 100
    );

    // Cold open (no saved state) opens at the bottom in follow mode.
    const cold = new ScrollSim(rows, V, {
      entryAnchor: {
        token: 1,
        rowKey: null,
        synced: false,
        mode: 'follow',
        preserveReadIntent: true,
      },
    });
    cold.render();
    cold.settle();
    expect(cold.controller.mode).toBe('follow');
    expect(cold.controller.isSticky).toBe(true);
    expect(cold.readScrollTop()).toBe(cold.maxTop());
    expectHealthy(cold);

    // Reader explicitly scrolls up to row 3, then switches away (unmount).
    cold.task(() => cold.controller.jumpToIndex(3, false));
    cold.settle();
    expect(cold.controller.mode).toBe('read');
    const savedReadTop = cold.screenTop('t3');
    const saved = cold.controller.savedState();

    // Remount with unread working entry (preserveReadIntent) keeps the saved read anchor.
    const remounted = new ScrollSim(rows, V, {
      savedState: saved,
      entryAnchor: {
        token: 1,
        rowKey: null,
        synced: true,
        mode: 'follow',
        preserveReadIntent: true,
      },
    });
    remounted.render();
    remounted.settle();
    expect(remounted.controller.mode).toBe('read');
    expect(remounted.controller.isSticky).toBe(false);
    expect(remounted.screenTop('t3')).toBe(savedReadTop);
    expectHealthy(remounted);

    // Hidden tab reshow while in read mode also preserves the in-memory read anchor.
    remounted.setHidden(true);
    remounted.rows = [
      ...rows,
      { key: 't30', turnId: 't30', turnIndex: 30, height: 140, estimate: 100 },
    ];
    remounted.entryAnchor = {
      token: 2,
      rowKey: null,
      synced: true,
      mode: 'follow',
      preserveReadIntent: true,
    };
    remounted.setHidden(false);
    remounted.settle();
    expect(remounted.controller.mode).toBe('read');
    expect(remounted.controller.isSticky).toBe(false);
    expect(remounted.screenTop('t3')).toBe(savedReadTop);
    expectHealthy(remounted);

    // Once the reader returns to follow, a subsequent unread working reshow stays at the bottom.
    remounted.task(() => remounted.controller.scrollToBottom());
    remounted.settle();
    expect(remounted.controller.mode).toBe('follow');
    remounted.setHidden(true);
    remounted.rows = [
      ...remounted.rows,
      { key: 't31', turnId: 't31', turnIndex: 31, height: 160, estimate: 100 },
    ];
    remounted.entryAnchor = {
      token: 3,
      rowKey: null,
      synced: true,
      mode: 'follow',
      preserveReadIntent: true,
    };
    remounted.setHidden(false);
    remounted.settle();
    expect(remounted.controller.mode).toBe('follow');
    expect(remounted.controller.isSticky).toBe(true);
    expect(remounted.readScrollTop()).toBe(remounted.maxTop());
    expectHealthy(remounted);
  });

  it('rearms follow when scrollend fires before pointer release at the bottom of a scrollbar drag', () => {
    const rows = turnRows(
      30,
      () => 120,
      () => 100
    );
    const sim = new ScrollSim(rows, V);
    sim.render();
    sim.settle();
    sim.task(() => sim.controller.jumpToIndex(5, false));
    sim.settle();
    expect(sim.controller.mode).toBe('read');

    sim.controller.setPointerHeld(true);
    // Stop 2px shy of maxTop (within REARM_DISTANCE_PX, outside the 0.5px immediate edge).
    const nearBottom = sim.maxTop() - 2;
    sim.nativeScroll(nearBottom);
    sim.frame();
    // Browser fires scrollend while the pointer is still held at rest on the thumb.
    sim.controller.onScrollEnd();
    expect(sim.controller.mode).toBe('read');

    // Releasing the thumb completes the gesture and rearms follow immediately.
    sim.task(() => sim.controller.setPointerHeld(false));
    sim.settle();
    expect(sim.controller.mode).toBe('follow');
    expect(sim.controller.isSticky).toBe(true);
    expect(sim.readScrollTop()).toBe(sim.maxTop());
    expectHealthy(sim);
  });

  it('places jumpToIndex at the requested screenY clearance and rearms follow within 20px of bottom', () => {
    const rows = turnRows(
      30,
      () => 100,
      () => 100
    );
    const sim = new ScrollSim(rows, V);
    sim.contentTop = 80;
    sim.render();
    sim.settle();

    sim.task(() => sim.controller.jumpToIndex(10, false, 80));
    sim.settle();
    expect(sim.controller.mode).toBe('read');
    expect(sim.screenTop('t10')).toBe(80);
    expect(sim.readScrollTop()).toBe(1000);

    // Scrolling back down within the relaxed 20px rearm window re-arms follow on scrollend.
    sim.controller.onReaderInput(false);
    sim.nativeScroll(sim.maxTop() - 16);
    sim.frame();
    sim.task(() => sim.controller.onScrollEnd());
    sim.settle();
    expect(sim.controller.mode).toBe('follow');
    expect(sim.controller.isSticky).toBe(true);
    expectHealthy(sim);
  });
});

describe('mobile upward-scroll stall prevention & formal state-machine verification', () => {
  const touchSim = (initial: SimRow[]) => {
    const sim = new ScrollSim(initial, V);
    sim.setContentShift = (px: number) => {
      sim.contentTop = 24 - px;
    };
    sim.render();
    sim.settle();
    return sim;
  };

  it('absorbs a positive shift immediately when a new touch starts at physical zero in bounds', () => {
    const sim = touchSim(
      turnRows(
        80,
        () => 100,
        () => 100
      )
    );
    sim.task(() => sim.controller.jumpToIndex(15));
    sim.settle();
    sim.controller.setTouchActive(true);
    sim.controller.release('touch-up');
    sim.nativeScroll(sim.top - 100);
    sim.frame();
    sim.controller.setTouchActive(false, true);
    sim.render(sim.rows.map((row, i) => (i >= 7 && i < 12 ? { ...row, height: 400 } : row)));
    sim.settle();
    expect(sim.contentTop).toBe(24 - 1500);
    sim.nativeScroll(0);
    sim.frame();
    sim.settle();
    expect(sim.readScrollTop()).toBe(0);
    expect(sim.contentTop).toBe(24 - 1500);
    const lineBefore = sim.screenTop('t15');
    sim.task(() => sim.controller.setTouchActive(true));
    sim.settle();
    expect(sim.contentTop).toBe(24);
    expect(sim.readScrollTop()).toBe(1500);
    expect(sim.screenTop('t15')).toBe(lineBefore);
    sim.nativeScroll(sim.readScrollTop() - 300);
    sim.settle();
    expect(sim.readScrollTop()).toBe(1200);
    expectHealthy(sim);
  });

  it('absorbs a positive shift when continuous touch-dragging reaches physical zero in bounds', () => {
    const sim = touchSim(
      turnRows(
        80,
        () => 100,
        () => 100
      )
    );
    sim.task(() => sim.controller.jumpToIndex(10));
    sim.settle();
    sim.controller.setTouchActive(true);
    sim.controller.release('touch-up');
    sim.nativeScroll(sim.top - 100);
    sim.frame();
    sim.render(sim.rows.map((row, i) => (i < 4 ? { ...row, height: 300 } : row)));
    sim.settle();
    expect(sim.contentTop).toBe(24 - 800);
    sim.nativeScroll(0);
    sim.frame();
    sim.settle();
    expect(sim.contentTop).toBe(24);
    expect(sim.readScrollTop()).toBe(800);
    expectHealthy(sim);
  });

  it('does not treat an unabsorbed shift in idle in-bounds state as settled on commit', () => {
    const sim = touchSim(
      turnRows(
        80,
        () => 100,
        () => 100
      )
    );
    sim.task(() => sim.controller.jumpToIndex(3));
    sim.settle();
    sim.controller.setTouchActive(true);
    sim.controller.release('touch-up');
    sim.nativeScroll(sim.top - 20);
    sim.frame();
    sim.controller.setTouchActive(false, true);
    sim.render(sim.rows.map((row, i) => (i === 0 ? { ...row, height: 300 } : row)));
    sim.settle();
    sim.nativeScroll(0);
    sim.frame();
    sim.settle();
    sim.elasticOffset = -20;
    sim.task(() => sim.controller.onScrollEnd());
    sim.settle();
    expect(sim.contentTop).toBe(24 - 200);
    sim.elasticOffset = 0;
    sim.render();
    sim.settle();
    expect(sim.contentTop).toBe(24);
    expect(sim.readScrollTop()).toBe(200);
    expectHealthy(sim);
  });

  it('never double-applies relative scrollBy when writePhase requests a coverage commit', () => {
    const rows = turnRows(
      80,
      () => 100,
      () => 100
    );
    const sim = new ScrollSim(rows, V);
    sim.render();
    sim.settle();
    sim.task(() => sim.controller.jumpToIndex(50));
    sim.settle();
    const targetRowTop = sim.screenTop('t50');
    const expanded = rows.map((row, i) => (i < 25 ? { ...row, height: 220 } : row));
    sim.render(expanded);
    sim.settle();
    expect(sim.screenTop('t50')).toBe(targetRowTop);
    expectHealthy(sim);
  });

  it('exhaustively model-checks safety, liveness without scrollend, and unconditional upward progress', () => {
    const STEP = 400;
    const BASE_TOP = 0;
    const OVERSCAN = 800;
    const TOTAL = 3200;
    const VIEWPORT = 400;
    const MAX_UNSHIFTED = TOTAL - VIEWPORT;
    const SHIFT_BOUND = 800;

    type Elastic = 'none' | 'top' | 'bottom';
    interface ModelState {
      readonly touch: TouchAdapterState;
      readonly input: InputState;
      readonly logicalPos: number;
      readonly shift: number;
      readonly elastic: Elastic;
      readonly intent: 'read' | 'follow';
      readonly pendingOwnScroll: boolean;
      readonly nativeScrollEnd: boolean;
    }

    const maxPhys = (shift: number) => Math.max(0, MAX_UNSHIFTED - shift);
    const physOf = (s: ModelState) =>
      Math.min(maxPhys(s.shift), Math.max(0, s.logicalPos - s.shift));
    const rawOf = (s: ModelState) => {
      const p = physOf(s);
      if (s.elastic === 'top') return p - 20;
      if (s.elastic === 'bottom') return p + 20;
      return p;
    };

    const serialize = (s: ModelState): string => {
      const touchKey =
        s.touch.kind === 'idle'
          ? 'I'
          : s.touch.kind === 'dragging'
            ? `D:${s.touch.scrolled ? 1 : 0}`
            : s.touch.kind === 'momentum-tail'
              ? `M:${s.touch.awaitingFirstScroll ? 1 : 0}:${s.touch.sampledTop}`
              : 'L';
      const inputKey =
        s.input.kind === 'idle'
          ? 'I'
          : s.input.kind === 'touch-dragging'
            ? `D:${s.input.gesture ? 1 : 0}`
            : s.input.kind === 'touch-momentum'
              ? `M:${s.input.gesture ? 1 : 0}`
              : s.input.kind;
      return [
        touchKey,
        inputKey,
        s.logicalPos,
        s.shift,
        s.elastic,
        s.intent,
        s.pendingOwnScroll ? 1 : 0,
        s.nativeScrollEnd ? 1 : 0,
      ].join('|');
    };

    const applyWritePhase = (
      state: ModelState,
      reason: 'commit' | 'origin-settle' | 'origin-boundary' | 'scroll-to-bottom',
      deltaAbove: number
    ): { next: ModelState; wrote: boolean } => {
      const p = physOf(state);
      const raw = rawOf(state);
      const isNav = reason === 'scroll-to-bottom';
      const isRelative = state.intent === 'read' && !isNav;
      const targetBefore = isNav
        ? maxPhys(state.shift)
        : Math.min(maxPhys(state.shift), Math.max(0, p + deltaAbove));
      const action = decideOriginShift({
        supportsShift: true,
        currentShift: state.shift,
        baseContentTop: BASE_TOP,
        overscan: OVERSCAN,
        input: state.input,
        intentKind: state.intent,
        isGliding: false,
        isNavigationReason: isNav,
        isRelativeTx: isRelative,
        rawSampled: raw,
        logicalSampled: p,
        target: targetBefore,
      });

      if (state.elastic !== 'none' && isRelative && action.kind === 'absorb') {
        throw new Error(`Safety P3 violated: absorbed shift during elastic=${state.elastic}`);
      }

      if (action.kind === 'absorb') {
        const absorbedLogical = Math.min(MAX_UNSHIFTED, Math.max(0, p + state.shift + deltaAbove));
        return {
          next: {
            ...state,
            shift: 0,
            logicalPos: isNav ? MAX_UNSHIFTED : absorbedLogical,
            elastic: 'none',
            pendingOwnScroll: true,
          },
          wrote: true,
        };
      }
      if (action.kind === 'shift') {
        const nextShift = Math.max(-SHIFT_BOUND, Math.min(SHIFT_BOUND, state.shift + action.delta));
        const clampedLogical = Math.min(MAX_UNSHIFTED, Math.max(0, p + nextShift));
        return {
          next: {
            ...state,
            shift: nextShift,
            logicalPos: clampedLogical,
          },
          wrote: false,
        };
      }
      const wrote = Math.abs(targetBefore - p) >= 0.5;
      const nextLogical = isNav
        ? MAX_UNSHIFTED
        : Math.min(MAX_UNSHIFTED, Math.max(0, targetBefore + state.shift));
      return {
        next: {
          ...state,
          logicalPos: nextLogical,
          elastic: wrote ? 'none' : state.elastic,
          pendingOwnScroll: state.pendingOwnScroll || wrote,
        },
        wrote,
      };
    };

    const runTouchEvent = (state: ModelState, event: TouchAdapterEvent): ModelState => {
      const { state: nextTouch, effects } = stepTouchAdapter(state.touch, event, () => 1);
      let cur: ModelState = { ...state, touch: nextTouch };
      for (const eff of effects) {
        switch (eff.type) {
          case 'controller-touch-start': {
            cur = { ...cur, input: { kind: 'touch-dragging', gesture: null } };
            const p = physOf(cur);
            const abs = shouldAbsorbPendingShift(
              p,
              cur.elastic === 'none',
              cur.shift,
              BASE_TOP,
              OVERSCAN,
              cur.input
            );
            if (abs !== 'none') cur = applyWritePhase(cur, abs, 0).next;
            break;
          }
          case 'controller-release-up':
            cur = { ...cur, intent: 'read' };
            break;
          case 'controller-touch-release': {
            if (eff.continuesAfterRelease) {
              const gesture = cur.input.kind === 'touch-dragging' ? cur.input.gesture : null;
              cur = {
                ...cur,
                input: {
                  kind: 'touch-momentum',
                  gesture,
                  stats: { compensations: 0, interruptions: 0 },
                  compensation: 'none',
                },
              };
            } else {
              cur = { ...cur, input: IDLE_INPUT };
              if (cur.shift !== 0) cur = applyWritePhase(cur, 'origin-settle', 0).next;
            }
            break;
          }
          case 'controller-scroll-end': {
            if (cur.input.kind !== 'touch-dragging') {
              cur = { ...cur, input: IDLE_INPUT };
              if (cur.shift !== 0) cur = applyWritePhase(cur, 'origin-settle', 0).next;
            }
            break;
          }
          case 'arm-timer':
          case 'cancel-timer':
            break;
        }
      }
      return cur;
    };

    const applyNativeScroll = (
      state: ModelState,
      nextPhys: number,
      nextElastic: Elastic
    ): ModelState => {
      const clampedPhys = Math.min(maxPhys(state.shift), Math.max(0, nextPhys));
      const raw =
        nextElastic === 'top'
          ? clampedPhys - 20
          : nextElastic === 'bottom'
            ? clampedPhys + 20
            : clampedPhys;
      const moved = clampedPhys !== physOf(state) || nextElastic !== state.elastic;
      let cur = runTouchEvent(state, {
        type: 'scroll',
        scrollTop: raw,
        isOwnWrite: false,
        nowMs: 100,
        nativeScrollEnd: state.nativeScrollEnd,
      });
      if (!moved) {
        const abs = shouldAbsorbPendingShift(
          clampedPhys,
          nextElastic === 'none',
          cur.shift,
          BASE_TOP,
          OVERSCAN,
          cur.input
        );
        if (abs !== 'none') cur = applyWritePhase({ ...cur, elastic: nextElastic }, abs, 0).next;
        return cur;
      }
      const prevPhys = physOf(cur);
      const isReader = cur.input.kind === 'touch-dragging' || cur.input.kind === 'touch-momentum';
      const nextGesture = isReader
        ? { bottoms: [maxPhys(cur.shift)], down: clampedPhys > prevPhys }
        : null;
      const nextInput: InputState =
        cur.input.kind === 'touch-dragging'
          ? { kind: 'touch-dragging', gesture: nextGesture }
          : cur.input.kind === 'touch-momentum'
            ? { ...cur.input, gesture: nextGesture }
            : cur.input;
      let nextIntent = cur.intent;
      if (isReader && clampedPhys < prevPhys && nextIntent !== 'read') nextIntent = 'read';
      if (
        isReader &&
        clampedPhys > prevPhys &&
        nextIntent === 'read' &&
        maxPhys(cur.shift) - clampedPhys < 0.5
      ) {
        nextIntent = 'follow';
      }
      cur = {
        ...cur,
        input: nextInput,
        intent: nextIntent,
        logicalPos: Math.min(MAX_UNSHIFTED, Math.max(0, clampedPhys + cur.shift)),
        elastic: nextElastic,
        pendingOwnScroll: false,
      };
      const abs = shouldAbsorbPendingShift(
        clampedPhys,
        nextElastic === 'none',
        cur.shift,
        BASE_TOP,
        OVERSCAN,
        cur.input
      );
      if (abs !== 'none') cur = applyWritePhase(cur, abs, 0).next;
      else if (cur.intent === 'follow' && Math.abs(maxPhys(cur.shift) - clampedPhys) > 1) {
        cur = applyWritePhase(cur, 'scroll-to-bottom', 0).next;
      }
      return cur;
    };

    const assertSafety = (s: ModelState) => {
      if (s.input.kind === 'touch-momentum') {
        expect(s.touch.kind).toBe('momentum-tail');
      }
      if (s.touch.kind === 'dragging') {
        expect(s.input.kind).toBe('touch-dragging');
      }
      if (s.touch.kind === 'late-fling-window') {
        expect(s.nativeScrollEnd).toBe(false);
        expect(s.input.kind).toBe('idle');
      }
      if (s.elastic === 'none' && s.shift < 0) {
        expect(isShrinkGapNear(physOf(s), s.shift, BASE_TOP, OVERSCAN)).toBe(false);
      }
      const p = physOf(s);
      expect(p).toBeGreaterThanOrEqual(0);
      expect(p).toBeLessThanOrEqual(maxPhys(s.shift));
    };

    for (const nativeScrollEnd of [true, false]) {
      const start: ModelState = {
        touch: IDLE_TOUCH_ADAPTER,
        input: IDLE_INPUT,
        logicalPos: MAX_UNSHIFTED,
        shift: 0,
        elastic: 'none',
        intent: 'follow',
        pendingOwnScroll: false,
        nativeScrollEnd,
      };

      const visited = new Map<string, ModelState>();
      const queue: ModelState[] = [start];
      visited.set(serialize(start), start);

      const enqueue = (next: ModelState) => {
        assertSafety(next);
        const key = serialize(next);
        if (!visited.has(key)) {
          visited.set(key, next);
          queue.push(next);
        }
      };

      while (queue.length > 0) {
        const s = queue.shift()!;
        const p = physOf(s);
        const m = maxPhys(s.shift);

        if (s.touch.kind !== 'dragging') {
          enqueue(runTouchEvent(s, { type: 'touch-start', touch: { id: 1, x: 100, y: 200 } }));
        }
        enqueue(runTouchEvent(s, { type: 'touch-start', touch: null }));

        if (s.touch.kind === 'dragging') {
          enqueue(
            runTouchEvent(s, {
              type: 'touch-move',
              touch: { id: 1, x: 100, y: 260 },
              scrollable: true,
              nestedScrollsUp: false,
              nestedScrollsDown: false,
            })
          );
          enqueue(
            runTouchEvent(s, {
              type: 'touch-move',
              touch: { id: 1, x: 100, y: 140 },
              scrollable: true,
              nestedScrollsUp: false,
              nestedScrollsDown: false,
            })
          );
          enqueue(
            runTouchEvent(s, {
              type: 'touch-end',
              touch: { id: 1, x: 100, y: s.touch.scrolled ? 260 : 200 },
              scrollable: true,
              nestedScrollsUp: false,
              nestedScrollsDown: false,
              controllerSawScroll: s.input.kind === 'touch-dragging' && s.input.gesture !== null,
              scrollTop: rawOf(s),
              nativeScrollEnd,
            })
          );
          enqueue(
            runTouchEvent(s, {
              type: 'touch-cancel',
              controllerSawScroll: s.input.kind === 'touch-dragging' && s.input.gesture !== null,
              scrollTop: rawOf(s),
              nativeScrollEnd,
            })
          );
        }

        if (s.elastic === 'none') {
          if (p >= STEP) enqueue(applyNativeScroll(s, p - STEP, 'none'));
          if (p > 0) enqueue(applyNativeScroll(s, 0, 'none'));
          if (p + STEP <= m) enqueue(applyNativeScroll(s, p + STEP, 'none'));
          if (p === 0) enqueue(applyNativeScroll(s, 0, 'top'));
          if (p === m) enqueue(applyNativeScroll(s, m, 'bottom'));
        } else {
          enqueue(applyNativeScroll(s, p, 'none'));
        }

        if (s.pendingOwnScroll) {
          const afterEcho = runTouchEvent(
            { ...s, pendingOwnScroll: false },
            {
              type: 'scroll',
              scrollTop: rawOf(s),
              isOwnWrite: true,
              nowMs: 100,
              nativeScrollEnd,
            }
          );
          if (s.input.kind === 'idle') {
            expect(afterEcho.input.kind).toBe('idle');
          }
          enqueue(afterEcho);
        }

        enqueue(runTouchEvent(s, { type: 'scroll-end' }));

        if (s.touch.kind === 'momentum-tail') {
          enqueue(
            runTouchEvent(s, {
              type: 'tail-timeout',
              token: s.touch.token,
              scrollTop: rawOf(s),
              nowMs: 250,
              hasPendingShift: s.shift !== 0,
            })
          );
        }

        if (s.shift + STEP <= SHIFT_BOUND) {
          enqueue(applyWritePhase(s, 'commit', STEP).next);
        }
        if (s.shift - STEP >= -SHIFT_BOUND) {
          enqueue(applyWritePhase(s, 'commit', -STEP).next);
        }

        enqueue(runTouchEvent(s, { type: 'cancel-all', notifyControllerCancel: true }));
      }

      expect(visited.size).toBeGreaterThan(200);

      for (const s of visited.values()) {
        if (s.touch.kind === 'dragging') continue;
        let cur = s;
        let settled = false;
        for (let step = 0; step < 8; step++) {
          if (cur.input.kind === 'idle' && cur.shift === 0 && cur.elastic === 'none') {
            settled = true;
            break;
          }
          if (cur.elastic !== 'none') {
            cur = applyNativeScroll(cur, physOf(cur), 'none');
            continue;
          }
          if (cur.pendingOwnScroll) {
            cur = runTouchEvent(
              { ...cur, pendingOwnScroll: false },
              {
                type: 'scroll',
                scrollTop: rawOf(cur),
                isOwnWrite: true,
                nowMs: 100,
                nativeScrollEnd,
              }
            );
            continue;
          }
          if (cur.touch.kind === 'momentum-tail') {
            cur = runTouchEvent(cur, {
              type: 'tail-timeout',
              token: cur.touch.token,
              scrollTop: rawOf(cur),
              nowMs: 300,
              hasPendingShift: cur.shift !== 0,
            });
            continue;
          }
          if (cur.shift !== 0 && cur.input.kind === 'idle') {
            cur = applyWritePhase(cur, 'origin-settle', 0).next;
            continue;
          }
          break;
        }
        expect(settled, `Liveness P6 failed from ${serialize(s)}`).toBe(true);
      }

      for (const s of visited.values()) {
        if (s.elastic !== 'none' || s.logicalPos < STEP) continue;
        let cur = runTouchEvent(s, { type: 'touch-start', touch: { id: 9, x: 100, y: 200 } });
        cur = runTouchEvent(cur, {
          type: 'touch-move',
          touch: { id: 9, x: 100, y: 260 },
          scrollable: true,
          nestedScrollsUp: false,
          nestedScrollsDown: false,
        });
        expect(cur.intent, `Progress P7 failed to release follow from ${serialize(s)}`).toBe(
          'read'
        );
        const runway = physOf(cur);
        expect(
          runway,
          `Progress P7 stuck at physical 0 from ${serialize(s)}`
        ).toBeGreaterThanOrEqual(STEP);
        const afterStep = applyNativeScroll(cur, runway - STEP, 'none');
        expect(
          afterStep.logicalPos,
          `Progress P7 failed to decrease logicalPos from ${serialize(s)}`
        ).toBeLessThan(s.logicalPos);
      }
    }
  });
});
