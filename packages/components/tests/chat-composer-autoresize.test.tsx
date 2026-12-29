// @vitest-environment jsdom

import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/components/mentions/mention-session-source', async (importOriginal) => ({
  ...(await importOriginal()),
  useSessionMentionItems: () => [],
}));

// Agent Roles read the visible-machine index, which needs the authenticated
// Convex context; the same reason the session source above is stubbed.
vi.mock('../src/components/mentions/mention-agent-role-source', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useAgentRoleMentionItems: () => [],
}));

import { ChatComposer } from '../src/components/chat/chat-composer';
import { initI18n } from '../src/i18n';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('ChatComposer auto resize', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(async () => {
    await initI18n('en');
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }))
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('grows through 11 rows and becomes internally scrollable after that', async () => {
    const promptRef = createRef<HTMLElement>();
    const renderComposer = (promptValue: string) => (
      <ChatComposer
        variant="session"
        promptRef={promptRef}
        promptValue={promptValue}
        onPromptChange={() => undefined}
        promptRows={2}
        primaryAction={null}
        autoResize
        maxRows={11}
      />
    );

    await act(async () => root.render(renderComposer('one line')));

    const textarea = promptRef.current;
    expect(textarea?.hasAttribute('data-composer-editor')).toBe(true);
    textarea!.style.lineHeight = '24px';
    // The editor's paragraph lays out at its full content height.
    let scrollHeight = 240;
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(
      function (this: HTMLElement) {
        return this.parentElement?.hasAttribute('data-composer-editor') ? scrollHeight : 0;
      }
    );

    await act(async () => root.render(renderComposer('ten\n'.repeat(10))));

    expect(textarea?.style.height).toBe('240px');
    expect(textarea?.style.overflowY).toBe('hidden');

    scrollHeight = 288;
    await act(async () => root.render(renderComposer('twelve\n'.repeat(12))));

    const computed = getComputedStyle(textarea!);
    const elevenRowsHeight =
      24 * 11 +
      Number.parseFloat(computed.paddingTop || '0') +
      Number.parseFloat(computed.paddingBottom || '0');
    expect(textarea?.style.height).toBe(`${elevenRowsHeight}px`);
    expect(textarea?.style.overflowY).toBe('auto');

    scrollHeight = 72;
    await act(async () => root.render(renderComposer('three\nlines\nhere')));
    expect(textarea?.style.height).toBe('72px');
    expect(textarea?.style.overflowY).toBe('hidden');
    // Measuring leaves no clone behind.
    expect(document.querySelectorAll('textarea')).toHaveLength(0);

    // Cleared (e.g. after sending): back to the two-row minimum, whatever the
    // wrapped placeholder would report as scrollHeight.
    scrollHeight = 480;
    await act(async () => root.render(renderComposer('')));
    const twoRowsHeight =
      24 * 2 +
      Number.parseFloat(computed.paddingTop || '0') +
      Number.parseFloat(computed.paddingBottom || '0');
    expect(textarea?.style.height).toBe(`${twoRowsHeight}px`);
    expect(textarea?.style.overflowY).toBe('hidden');
  });

  it('grows an empty composer to hold a wrapped prompt suggestion, within maxRows', async () => {
    const promptRef = createRef<HTMLElement>();
    let suggestionHeight = 72;
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(
      function (this: HTMLElement) {
        return this.hasAttribute('data-prompt-suggestion') ? suggestionHeight : 0;
      }
    );
    const renderComposer = (promptSuggestion: string | null, maxRows = 11) => (
      <ChatComposer
        variant="session"
        promptRef={promptRef}
        promptValue=""
        onPromptChange={() => undefined}
        promptSuggestion={promptSuggestion}
        promptRows={2}
        primaryAction={null}
        autoResize
        maxRows={maxRows}
      />
    );

    await act(async () => root.render(renderComposer(null)));
    const textarea = promptRef.current!;
    textarea.style.lineHeight = '24px';
    await act(async () => root.render(renderComposer(null, 10)));
    const computed = getComputedStyle(textarea);
    const padding =
      Number.parseFloat(computed.paddingTop || '0') +
      Number.parseFloat(computed.paddingBottom || '0');
    expect(textarea.style.height).toBe(`${24 * 2 + padding}px`);

    await act(async () => root.render(renderComposer('a suggestion wrapped to three lines', 10)));
    expect(textarea.style.height).toBe(`${72 + padding}px`);
    expect(textarea.style.overflowY).toBe('hidden');

    // Never past the composer's own maximum.
    suggestionHeight = 480;
    await act(async () => root.render(renderComposer('a much longer suggestion', 10)));
    expect(textarea.style.height).toBe(`${24 * 10 + padding}px`);

    // Hiding the suggestion returns the empty box to its row minimum.
    await act(async () => root.render(renderComposer(null, 10)));
    expect(textarea.style.height).toBe(`${24 * 2 + padding}px`);
  });

  it('skips redundant rAF re-measurement on non-overflow plain typing, suppresses inner focus ring, and re-measures on width resize', async () => {
    const callbacks = new Map<Element, Set<ResizeObserverCallback>>();
    class FakeResizeObserver {
      private cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
      }
      observe(target: Element) {
        let listeners = callbacks.get(target);
        if (!listeners) {
          listeners = new Set();
          callbacks.set(target, listeners);
        }
        listeners.add(this.cb);
      }
      unobserve(target: Element) {
        callbacks.get(target)?.delete(this.cb);
      }
      disconnect() {
        for (const listeners of callbacks.values()) {
          listeners.delete(this.cb);
        }
      }
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    const rafCallbacks: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    const promptRef = createRef<HTMLElement>();
    let scrollHeight = 72;
    let measureCount = 0;
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(
      function (this: HTMLElement) {
        if (this.parentElement?.hasAttribute('data-composer-editor')) {
          measureCount += 1;
          return scrollHeight;
        }
        return 0;
      }
    );

    const renderComposer = (promptValue: string) => (
      <ChatComposer
        variant="session"
        promptRef={promptRef}
        promptValue={promptValue}
        onPromptChange={() => undefined}
        promptRows={2}
        primaryAction={null}
        autoResize
        maxRows={11}
      />
    );

    await act(async () => root.render(renderComposer('hello')));
    const textarea = promptRef.current!;
    textarea.style.lineHeight = '24px';
    expect(textarea.hasAttribute('data-no-focus-ring')).toBe(true);

    measureCount = 0;
    rafCallbacks.length = 0;
    await act(async () => root.render(renderComposer('hello world')));
    expect(measureCount).toBe(1);
    expect(rafCallbacks).toHaveLength(0);

    // Width change observed via ResizeObserver re-measures wrapped content.
    const resizeListeners = callbacks.get(textarea);
    expect(resizeListeners?.size).toBeGreaterThan(0);
    const fireResize = (width: number, time: number) => {
      for (const listener of resizeListeners ?? []) {
        listener([{ contentRect: { width } } as ResizeObserverEntry], {} as ResizeObserver);
      }
      while (rafCallbacks.length > 0) rafCallbacks.shift()?.(time);
    };
    scrollHeight = 120;
    await act(async () => {
      // Initial observation records baseline width; second observation triggers resize.
      fireResize(500, 0);
      fireResize(320, 16);
    });
    expect(textarea.style.height).toBe('120px');
  });
});
