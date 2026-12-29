// @vitest-environment jsdom
import { act, createElement, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import {
  resolveCornerSlotPlacement,
  useLandingCornerSlotPlacement,
} from '../src/components/chat/use-landing-corner-slot';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Geometry mirrored from the real landing at common pane shapes: a 296×156
 * card, the centered 768px composer box with its send button ~30px from its
 * right edge, resting 16px from the pane corner.
 */
const CARD = { width: 296, height: 156 };

function geometry(paneWidth: number, paneHeight: number) {
  const composerWidth = Math.min(768, paneWidth);
  const composerRight = (paneWidth + composerWidth) / 2;
  return {
    pane: { top: 0, right: paneWidth, bottom: paneHeight },
    composer: { top: paneHeight - 140, right: composerRight },
    card: CARD,
  };
}

describe('resolveCornerSlotPlacement', () => {
  it('rests at the bottom inset when the composer leaves collision-free horizontal room', () => {
    // 1512px pane: resting card left edge 1200, composer right edge 1140.
    expect(resolveCornerSlotPlacement(geometry(1512, 900))).toEqual({ mode: 'bottom', bottom: 16 });
  });

  it('lifts above the composer instead of covering its footer on laptop-width panes', () => {
    // 1152px pane (sidebar open on a 1440px window): resting would overlap the
    // composer horizontally; the card rides 16px above the composer's top edge.
    const placement = resolveCornerSlotPlacement(geometry(1152, 800));
    expect(placement).toEqual({ mode: 'lifted', bottom: 800 - 660 + 16 });
  });

  it('never lands on the composer when lifted — bottom edge clears its top edge', () => {
    for (const [w, h] of [
      [1050, 800],
      [1152, 800],
      [1280, 633],
      [1400, 700],
    ] as const) {
      const g = geometry(w, h);
      const placement = resolveCornerSlotPlacement(g);
      if (placement.mode !== 'lifted') continue;
      const cardBottom = g.pane.bottom - placement.bottom;
      expect(cardBottom).toBeLessThan(g.composer.top);
    }
  });

  it('hides when the pane is too short to hold the card above the composer', () => {
    // A 300px-tall pane with the composer pinned near the bottom leaves under
    // 120px above it — less than the card's 156px height plus the 16px gap.
    expect(resolveCornerSlotPlacement(geometry(1200, 300))).toEqual({ mode: 'hidden' });
    // Sanity: 8px taller than the exact fit boundary still fits.
    expect(resolveCornerSlotPlacement(geometry(1200, 500)).mode).not.toBe('hidden');
  });

  it('hides when the card renders at zero width (CSS container query already yielded)', () => {
    const g = geometry(1024, 800);
    expect(resolveCornerSlotPlacement({ ...g, card: { width: 0, height: 156 } })).toEqual({
      mode: 'hidden',
    });
  });
});
describe('useLandingCornerSlotPlacement', () => {
  it('shows a card that arrives after the pane was measured without one', () => {
    const observed = new Map<Element, () => void>();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly notify: () => void) {}
        observe = (element: Element) => observed.set(element, this.notify);
        disconnect = () => observed.clear();
      }
    );
    vi.stubGlobal('requestAnimationFrame', (run: () => void) => (run(), 0));
    const host = document.createElement('div');
    const rects: Record<string, DOMRect> = {
      screen: new DOMRect(0, 0, 1152, 800),
      composer: new DOMRect(192, 660, 768, 140),
      slot: new DOMRect(1136, 784, 0, 0),
    };
    const place = (name: string) => (element: HTMLElement | null) => {
      if (element) element.getBoundingClientRect = () => rects[name]!;
    };
    function Landing() {
      const screen = useRef<HTMLDivElement | null>(null);
      const placement = useLandingCornerSlotPlacement(screen);
      return createElement(
        'div',
        {
          ref: (node: HTMLDivElement | null) => (
            place('screen')(node),
            void (screen.current = node)
          ),
        },
        createElement('div', { 'data-lody-composer-box': '', ref: place('composer') }),
        createElement(
          'div',
          { 'data-testid': 'chat-landing-corner-slot', ref: place('slot') },
          placement.mode
        )
      );
    }
    const root = createRoot(host);
    act(() => root.render(createElement(Landing)));
    const slot = host.querySelector('[data-testid="chat-landing-corner-slot"]')!;
    expect(slot.textContent).toBe('hidden');

    rects.slot = new DOMRect(840, 628, 296, 156);
    act(() => observed.get(slot)?.());
    expect(slot.textContent).toBe('lifted');
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });
});
