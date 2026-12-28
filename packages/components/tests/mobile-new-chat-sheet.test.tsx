// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// use-gesture picks its touch device at import time; jsdom exposes no `ontouchstart`.
const runtime = vi.hoisted(() => {
  Object.assign(window, { ontouchstart: null });
  return { native: true };
});

vi.mock('../src/lib/native-platform', () => ({
  isNativeAppShell: () => runtime.native,
  isNativeIOSAppShell: () => runtime.native,
}));

import {
  MOBILE_NEW_CHAT_SLIDE_MS,
  MobileNewChatSheet,
} from '../src/components/mobile/mobile-new-chat-sheet';
import { MobileNewChatProjectSheet } from '../src/components/mobile/mobile-new-chat-project-sheet';
import { initI18n } from '../src/i18n';
import { dispatchMobileBack } from '../src/lib/mobile-back-navigation';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let onOpenChange: ReturnType<typeof vi.fn<(open: boolean) => void>>;

function renderSheet() {
  act(() =>
    root.render(
      <MobileNewChatSheet
        open
        onOpenChange={onOpenChange}
        labels={{ backAriaLabel: 'Back' }}
        targetNode="New chat"
        summary={<button type="button">Project</button>}
        composer={<textarea aria-label="Message" />}
      />
    )
  );
}

function projectButton(): HTMLButtonElement {
  return [...container.querySelectorAll('button')].find(
    (button) => button.textContent === 'Project'
  )!;
}

function panel(): HTMLElement {
  return container.querySelector<HTMLElement>('[data-mobile-new-chat-panel]')!;
}

function touch(type: string, target: Element, x: number, y = 300) {
  const point = { identifier: 1, target, clientX: x, clientY: y };
  const ended = type === 'touchend' || type === 'touchcancel';
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, {
    touches: ended ? [] : [point],
    targetTouches: ended ? [] : [point],
    changedTouches: [point],
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

function swipe(target: Element, fromX: number, toX: number) {
  touch('touchstart', target, fromX);
  const steps = 4;
  for (let step = 1; step <= steps; step += 1) {
    touch('touchmove', target, fromX + ((toX - fromX) * step) / steps);
  }
  touch('touchend', target, toX);
}

beforeEach(() => {
  vi.useFakeTimers();
  runtime.native = true;
  onOpenChange = vi.fn<(open: boolean) => void>();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('MobileNewChatProjectSheet', () => {
  it('restores project results and search focus after clearing a filter', async () => {
    await initI18n('en');
    await act(async () => {
      root.render(
        <MobileNewChatProjectSheet
          open
          onOpenChange={onOpenChange}
          machines={[]}
          selectedMachineId={null}
          onMachineChange={vi.fn()}
          localProjects={[]}
          repositories={[{ fullName: 'example/mobile' }]}
          selection={{ kind: 'none' }}
          onSelect={vi.fn()}
          onAddLocalProject={vi.fn()}
          onConnectGitHub={vi.fn()}
        />
      );
    });
    const input = document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        input,
        'missing'
      );
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(document.body.textContent).not.toContain('example/mobile');
    act(() => document.querySelector<HTMLButtonElement>('button[aria-label="Clear"]')!.click());
    expect(input.value).toBe('');
    expect(document.activeElement).toBe(input);
    expect(document.body.textContent).toContain('example/mobile');
  });
});

describe('MobileNewChatSheet', () => {
  it('follows a native left-edge swipe and closes once it passes the threshold', () => {
    renderSheet();
    const target = projectButton();

    touch('touchstart', target, 10);
    const move = touch('touchmove', target, 70);
    expect(move.defaultPrevented).toBe(true);
    // The page follows the finger (less use-gesture's 1px intent threshold).
    expect(panel().style.transform).toMatch(/^translate3d\((59|60)px, 0, 0\)$/);
    touch('touchmove', target, 170);
    touch('touchend', target, 170);

    expect(panel().style.transform).toBe('translate3d(100%, 0, 0)');
    act(() => {
      vi.advanceTimersByTime(MOBILE_NEW_CHAT_SLIDE_MS);
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('slides out to the right on Android system back and snaps back if an edge touch is canceled', () => {
    renderSheet();
    const target = projectButton();

    touch('touchstart', target, 10);
    touch('touchmove', target, 120);
    touch('touchcancel', target, 120);
    expect(panel().style.transform).toBe('translate3d(0px, 0, 0)');
    act(() => {
      vi.advanceTimersByTime(MOBILE_NEW_CHAT_SLIDE_MS);
    });
    expect(onOpenChange).not.toHaveBeenCalled();

    let handled = false;
    act(() => {
      handled = dispatchMobileBack();
    });
    expect(handled).toBe(true);
    expect(panel().style.transform).toBe('translate3d(100%, 0, 0)');
    act(() => {
      vi.advanceTimersByTime(MOBILE_NEW_CHAT_SLIDE_MS);
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('leaves swipes from the composer, mid-screen, or on web to the content', () => {
    renderSheet();
    swipe(container.querySelector('textarea')!, 10, 200);
    swipe(projectButton(), 120, 320);
    act(() => {
      vi.runAllTimers();
    });
    expect(panel().style.transform).toBe('');
    expect(onOpenChange).not.toHaveBeenCalled();

    act(() => root.unmount());
    root = createRoot(container);
    runtime.native = false;
    renderSheet();
    swipe(projectButton(), 10, 200);
    act(() => {
      vi.runAllTimers();
    });
    expect(panel().style.transform).toBe('');
    expect(onOpenChange).not.toHaveBeenCalled();
  });
});
