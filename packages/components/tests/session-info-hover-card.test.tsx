/**
 * @vitest-environment jsdom
 */

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionInfoCard, SessionInfoHoverCard } from '../src/components/session-info-hover-card';
import { initI18n } from '../src/i18n';

const TITLE = 'Synthetic session title';

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function pointer(type: string, target: EventTarget, init: MouseEventInit = {}) {
  target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, ...init }));
  if (type === 'pointerover') target.dispatchEvent(new MouseEvent('mouseenter', init));
  if (type === 'pointerout') {
    target.dispatchEvent(new MouseEvent('mouseleave', init));
    document.dispatchEvent(new MouseEvent('mousemove', { clientX: -100, clientY: -100 }));
  }
}

const cardIsOpen = () => document.body.textContent?.includes(TITLE) ?? false;

describe('SessionInfoHoverCard', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    container?.remove();
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('stays shut after a press until the pointer actually moves', async () => {
    await act(async () => {
      root!.render(
        <SessionInfoHoverCard title={TITLE} latestMessageAt={null} now={new Date(0)}>
          <button type="button">row</button>
        </SessionInfoHoverCard>
      );
    });
    const trigger = container!.querySelector('button')!.parentElement!;

    // The first hover warms up, then opens; leaving closes after the grace.
    await act(async () => {
      pointer('pointerover', trigger, { relatedTarget: document.body });
      vi.advanceTimersByTime(700);
    });
    expect(cardIsOpen()).toBe(true);
    await act(async () => {
      pointer('pointerout', trigger, { relatedTarget: document.body });
      vi.advanceTimersByTime(200);
    });
    expect(cardIsOpen()).toBe(false);

    // Cards are warm now, so a hover would open instantly. A press navigates,
    // and the re-rendered row fires another enter under a still pointer.
    await act(async () => {
      pointer('pointerover', trigger, { relatedTarget: document.body });
    });
    expect(cardIsOpen()).toBe(true);
    await act(async () => {
      pointer('pointerdown', trigger, { button: 0, clientX: 10, clientY: 10 });
      pointer('pointerout', trigger, { relatedTarget: document.body });
      pointer('pointerover', trigger, { relatedTarget: document.body });
    });
    expect(cardIsOpen()).toBe(false);

    // A jitter below the tolerance is not a move.
    await act(async () => {
      pointer('pointermove', document, { clientX: 12, clientY: 11 });
      pointer('pointerout', trigger, { relatedTarget: document.body });
      pointer('pointerover', trigger, { relatedTarget: document.body });
    });
    expect(cardIsOpen()).toBe(false);

    // Real movement lifts the suppression: the next hover opens as before.
    await act(async () => {
      pointer('pointermove', document, { clientX: 30, clientY: 40 });
      pointer('pointerout', trigger, { relatedTarget: document.body });
      pointer('pointerover', trigger, { relatedTarget: document.body });
    });
    expect(cardIsOpen()).toBe(true);
  });

  it('keeps the card open while crossing into the popup during close grace, then closes on leave', async () => {
    await act(async () => {
      root!.render(
        <SessionInfoHoverCard title={TITLE} latestMessageAt={null} now={new Date(0)}>
          <button type="button">row</button>
        </SessionInfoHoverCard>
      );
    });
    const trigger = container!.querySelector('button')!.parentElement!;

    // Nothing portalled at rest.
    expect(cardIsOpen()).toBe(false);

    // Open after warmup.
    await act(async () => {
      pointer('pointerover', trigger, { relatedTarget: document.body });
      vi.advanceTimersByTime(700);
    });
    expect(cardIsOpen()).toBe(true);

    // Leave trigger toward the card, then enter the popup before close grace expires.
    const popup = Array.from(document.querySelectorAll<HTMLElement>('*')).find(
      (el) => el.textContent === TITLE && el.children.length === 0
    )!;
    expect(popup).toBeDefined();
    await act(async () => {
      pointer('pointerout', trigger, { relatedTarget: popup });
      vi.advanceTimersByTime(100);
      pointer('pointerover', popup, { relatedTarget: trigger });
      vi.advanceTimersByTime(300);
    });
    expect(cardIsOpen()).toBe(true);

    // Leaving the popup closes after the grace window.
    await act(async () => {
      pointer('pointerout', popup, { relatedTarget: document.body });
      vi.advanceTimersByTime(200);
    });
    expect(cardIsOpen()).toBe(false);
  });
});

describe('SessionInfoCard status row', () => {
  const NOW = new Date('2026-07-13T12:00:00Z');
  const HOUR = 60 * 60_000;
  const DAY = 24 * HOUR;

  beforeEach(async () => {
    await initI18n('en');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    act(() => root?.unmount());
    root = null;
    container?.remove();
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
    await initI18n('en');
  });

  function renderCard(props: Partial<React.ComponentProps<typeof SessionInfoCard>>) {
    act(() => {
      root!.render(
        <SessionInfoCard
          title={TITLE}
          latestMessageAt={NOW.getTime() - HOUR}
          now={NOW}
          {...props}
        />
      );
    });
    return container!.querySelector<HTMLElement>('[data-session-info-status]');
  }

  it('shows Snoozed for same-day and future-date wake-up times', () => {
    const sameDayTarget = NOW.getTime() + 2 * HOUR;
    const sameDay = renderCard({ snoozedUntil: sameDayTarget });
    expect(sameDay?.getAttribute('data-session-info-status')).toBe('snoozed');
    expect(sameDay?.textContent).toContain('Snoozed');
    expect(sameDay?.textContent).toContain('until ');
    const shortSameDay = sameDay?.querySelector('[title]')?.textContent ?? '';

    const futureTarget = NOW.getTime() + 3 * DAY;
    const future = renderCard({ snoozedUntil: futureTarget });
    expect(future?.getAttribute('data-session-info-status')).toBe('snoozed');
    expect(future?.textContent).toContain('Snoozed');
    const shortFuture = future?.querySelector('[title]')?.textContent ?? '';
    expect(shortFuture).not.toBe(shortSameDay);
    expect(shortFuture).toContain('16');
  });

  it('shows Settled with localized relative time when no newer message supersedes it', () => {
    const settled = renderCard({
      latestMessageAt: NOW.getTime() - 5 * HOUR,
      settledAt: NOW.getTime() - 2 * HOUR,
    });
    expect(settled?.getAttribute('data-session-info-status')).toBe('settled');
    expect(settled?.textContent).toContain('Settled');
    expect(settled?.textContent).toContain('2h ago');
    expect(settled?.querySelector('[title]')?.getAttribute('title')).toBeTruthy();
  });

  it('shows woken status for an active expired snooze and omits it once read, faded, restored, superseded, or waiting', () => {
    const woken = renderCard({ snoozedUntil: NOW.getTime() - 1_000 });
    expect(woken?.getAttribute('data-session-info-status')).toBe('woken');
    expect(woken?.textContent).toContain('Returned from snooze');
    expect(
      renderCard({
        snoozedUntil: NOW.getTime() - 1_000,
        lastReadAt: NOW.getTime() - 1_000,
      })
    ).toBeNull();
    expect(
      renderCard({
        snoozedUntil: NOW.getTime() - 1_000,
        focusRestoredAt: NOW.getTime() - 1_000,
      })
    ).toBeNull();
    expect(renderCard({ snoozedUntil: NOW.getTime() - 24 * HOUR })).toBeNull();
    expect(
      renderCard({
        latestMessageAt: NOW.getTime() - HOUR,
        settledAt: NOW.getTime() - 2 * HOUR,
      })
    ).toBeNull();
    expect(
      renderCard({
        snoozedUntil: NOW.getTime() + 2 * HOUR,
        isWaitingPermission: true,
      })
    ).toBeNull();
  });

  it('localizes Snoozed, Woken, and Settled copy in zh_CN', async () => {
    await initI18n('zh_CN');
    const snoozed = renderCard({ snoozedUntil: NOW.getTime() + 2 * HOUR });
    expect(snoozed?.textContent).toContain('已延后');
    expect(snoozed?.textContent).toContain('至 ');

    const woken = renderCard({ snoozedUntil: NOW.getTime() - HOUR });
    expect(woken?.textContent).toContain('延后已到期');

    const settled = renderCard({
      latestMessageAt: NOW.getTime() - 5 * HOUR,
      settledAt: NOW.getTime() - 2 * HOUR,
    });
    expect(settled?.textContent).toContain('已完成');
    expect(settled?.textContent).toContain('2 小时前');
  });
});
