/**
 * @vitest-environment jsdom
 */

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionInfoCard, SessionInfoHoverCard } from '../src/components/session-info-hover-card';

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

  it('shows a GitLab project path with the GitLab mark instead of a GitHub owner avatar', async () => {
    await act(async () => {
      root!.render(
        <SessionInfoCard
          kind="gitlab"
          title={TITLE}
          latestMessageAt={null}
          now={new Date(0)}
          repoFullName="acme/platform"
          standalone
        />
      );
    });

    expect(container!.textContent).toContain('acme/platform');
    expect(container!.querySelector('img')).toBeNull();
    expect(container!.querySelector('svg')).not.toBeNull();
    expect(container!.querySelector('.lucide-folder')).toBeNull();
    expect(container!.querySelector('.lucide-github')).toBeNull();
  });

  it('uses the GitLab mark for local rows linked to a GitLab remote instead of requesting a GitHub avatar', async () => {
    await act(async () => {
      root!.render(
        <SessionInfoCard
          kind="local"
          title={TITLE}
          latestMessageAt={null}
          now={new Date(0)}
          repoFullName="corp/platform/svc"
          repoProvider="gitlab"
          folderName="svc"
          standalone
        />
      );
    });

    expect(container!.textContent).toContain('corp/platform/svc');
    expect(container!.querySelector('img')).toBeNull();
    expect(container!.querySelector('svg')).not.toBeNull();
    expect(container!.querySelector('.lucide-folder')).toBeNull();
    expect(container!.querySelector('.lucide-github')).toBeNull();
  });
});
