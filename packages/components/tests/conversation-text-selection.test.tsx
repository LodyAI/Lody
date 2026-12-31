import { formatMessageQuote, type MessageTextSpan, type SessionHistory } from '@lody/shared';
import { createHistoryWriter } from '@lody/shared/history-writer';
// @vitest-environment jsdom
import { act, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { renderToString } from 'katex';
import {
  formatMessageQuoteExcerpt,
  selectedMessageMarkdown,
} from '../src/components/ai-gui/message-quote-markdown';
import {
  captureQuoteSource,
  highlightQuoteSources,
} from '../src/components/ai-gui/quote-draft-highlight';
import { MessageQuoteAction } from '../src/components/ai-gui/message-quote-action';
import {
  applyQuoteSourceHighlight,
  findQuoteRangesInRoots,
  findQuoteSourceInMessages,
  resolveQuoteSource,
  resolveQuoteSourceFromView,
} from '../src/components/ai-gui/message-quote-navigation';
import { QuoteSourceNavigatorProvider } from '../src/components/ai-gui/quote-source-context';
import { MessageTextWithChips } from '../src/components/mentions/message-text-chips';
import { ChatShareCard } from '../src/components/share-card/chat-share-card';
import { useConversationStreamItems } from '../src/hooks/use-conversation-stream-items';
import type { ConversationView } from '../src/lib/conversation-view';
import {
  NativeTextSelectionHoldContext,
  useConversationTextSelection,
  useSelectionStableValue,
  type SelectableConversationRow,
} from '../src/hooks/use-conversation-text-selection';
import {
  flushReaderChanges,
  buildFixtureHistory,
  buildSessionDoc,
  createManualIdle,
  FIXTURE_SESSION_ID,
  openReaderView,
  reimport,
} from './conversation-view-fixtures';

let root: Root;
let host: HTMLDivElement;
let viewport: HTMLDivElement;
let dispose: (() => void) | undefined;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  viewport = document.createElement('div');
  host.append(viewport);
  document.body.append(host);
  root = createRoot(viewport);
});
afterEach(() => {
  act(() => root.unmount());
  document.getSelection()?.removeAllRanges();
  dispose?.();
  dispose = undefined;
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const noop = () => {};
let state: ReturnType<typeof useConversationTextSelection<string>>;
function StableText({ text }: { text: string }) {
  return <span>{useSelectionStableValue(text)}</span>;
}
function Probe({
  rows,
  view,
  text = 'original prose',
}: {
  rows: SelectableConversationRow[];
  view?: ConversationView;
  text?: string;
}) {
  const active = useRef(false);
  const virtualizer = useRef(null);
  const [error, setError] = useState('');
  state = useConversationTextSelection({
    sessionId: 'selection-test',
    view,
    rows,
    viewport,
    virtualizer,
    leadingRowCount: 1,
    activeRef: active,
    captureTurn: (id) => id,
    onChange: noop,
    onRelease: noop,
    onCopyUnavailable: () => setError('copy incomplete'),
  });
  return (
    <>
      {rows.map((row) => (
        <div key={row.key} data-conversation-row-key={row.key}>
          <NativeTextSelectionHoldContext.Provider value={state.holds.has(row.turnId)}>
            <StableText text={row.key + ' ' + text} />
          </NativeTextSelectionHoldContext.Provider>
        </div>
      ))}
      <output>{error}</output>
    </>
  );
}
function select(from: number, to = from) {
  const elements = viewport.querySelectorAll('[data-conversation-row-key] > span');
  const first = elements[from]!.firstChild!;
  const last = elements[to]!.firstChild!;
  document.getSelection()!.setBaseAndExtent(first, 0, last, last.textContent!.length);
  document.dispatchEvent(new Event('selectionchange'));
}
const row = (key: string, turnIndex: number, ready = true): SelectableConversationRow => ({
  key,
  turnId: key,
  turnIndex,
  ready,
});

it('retains the complete interval after pointerup and holds prose until selection clears', async () => {
  const rows = [row('a', 0), row('b', 1), row('c', 2)];
  await act(async () => root.render(<Probe rows={rows} />));
  const originalNode = viewport.querySelector('span')!.firstChild;
  await act(async () => {
    viewport.querySelector('span')!.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    select(0, 2);
    document.dispatchEvent(new Event('pointerup'));
  });
  expect(state.keepMounted).toEqual([1, 2, 3]);
  await act(async () => root.render(<Probe rows={rows} text="updated prose" />));
  expect(document.getSelection()!.toString()).toBe(
    'a original proseb original prosec original prose'
  );
  expect(viewport.querySelector('span')!.firstChild).toBe(originalNode);
  await act(async () => {
    document.getSelection()!.removeAllRanges();
    document.dispatchEvent(new Event('selectionchange'));
  });
  expect(state.keepMounted).toEqual([]);
  expect(state.activeRef.current).toBe(false);
  expect(viewport.textContent).toContain('updated prose');
});

it('copies and retains local input without inventing history, and releases it on removal', async () => {
  const doc = reimport(buildSessionDoc([]));
  const view = await openReaderView(doc, { sessionId: FIXTURE_SESSION_ID });
  dispose = () => {
    view.dispose();
    doc.free();
  };
  const rows = [{ ...row('local-input', -1), local: true }];
  await act(async () => root.render(<Probe rows={rows} view={view} />));
  await act(async () => select(0));
  const copy = new Event('copy', { bubbles: true, cancelable: true });
  await act(async () => viewport.dispatchEvent(copy));
  expect(copy.defaultPrevented).toBe(false);
  expect(document.getSelection()!.toString()).toContain('local-input original prose');
  expect(state.keepMounted).toEqual([1]);
  expect(state.holds.has('local-input')).toBe(true);
  expect(state.holds.get('local-input')).toBeUndefined();
  expect(view.turnCount).toBe(0);
  await act(async () => root.render(<Probe rows={[]} view={view} />));
  expect(state.keepMounted).toEqual([]);
  expect(document.getSelection()!.isCollapsed).toBe(true);
});

it('releases a cancelled touch candidate when scrolling produces no native selection', async () => {
  const rows = [row('a', 0)];
  await act(async () => root.render(<Probe rows={rows} />));
  await act(async () => {
    viewport.querySelector('span')!.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    document.dispatchEvent(new Event('pointercancel'));
    viewport.dispatchEvent(new Event('scroll'));
  });
  expect(state.keepMounted).toEqual([]);
  expect(state.activeRef.current).toBe(false);
  await act(async () => root.render(<Probe rows={rows} text="live update" />));
  expect(viewport.textContent).toContain('live update');
});

it('does not retain or freeze streaming prose on plain pointerdown or nested-swipe pointercancel', async () => {
  const rows = [row('a', 0)];
  await act(async () => root.render(<Probe rows={rows} />));

  // Ordinary pointerdown without starting a text selection must not freeze prose.
  await act(async () => {
    viewport.querySelector('span')!.dispatchEvent(new Event('pointerdown', { bubbles: true }));
  });
  expect(state.keepMounted).toEqual([]);
  expect(state.activeRef.current).toBe(false);
  await act(async () => root.render(<Probe rows={rows} text="mid-press stream" />));
  expect(viewport.textContent).toContain('mid-press stream');

  // Even if selectstart fired before pointercancel (e.g. aborted touch / nested
  // horizontal swipe where the outer viewport never scrolls), pointercancel
  // releases immediately when no native selection range exists.
  await act(async () => {
    viewport.querySelector('span')!.dispatchEvent(new Event('selectstart', { bubbles: true }));
  });
  expect(state.keepMounted).toEqual([1]);
  expect(state.activeRef.current).toBe(true);

  await act(async () => {
    document.dispatchEvent(new Event('pointercancel'));
  });
  expect(state.keepMounted).toEqual([]);
  expect(state.activeRef.current).toBe(false);
  await act(async () => root.render(<Probe rows={rows} text="resumed stream" />));
  expect(viewport.textContent).toContain('resumed stream');
});

it('clearSelection collapses an active viewport selection synchronously and ignores outside selections', async () => {
  const rows = [row('a', 0), row('b', 1)];
  await act(async () => root.render(<Probe rows={rows} />));
  await act(async () => select(0, 1));
  expect(state.activeRef.current).toBe(true);
  expect(state.keepMounted).toEqual([1, 2]);

  await act(async () => state.clearSelection());
  expect(state.activeRef.current).toBe(false);
  expect(state.keepMounted).toEqual([]);
  expect(document.getSelection()!.isCollapsed).toBe(true);

  const outside = document.createElement('div');
  outside.textContent = 'composer selection';
  document.body.appendChild(outside);
  try {
    document
      .getSelection()!
      .setBaseAndExtent(outside.firstChild!, 0, outside.firstChild!, outside.textContent.length);
    await act(async () => state.clearSelection());
    expect(document.getSelection()!.toString()).toBe('composer selection');
  } finally {
    document.getSelection()!.removeAllRanges();
    outside.remove();
  }
});

it('keeps a selected turn pinned and its node in place when a later turn lands', async () => {
  const doc = reimport(buildSessionDoc(buildFixtureHistory(20)));
  const view = await openReaderView(doc, {
    sessionId: FIXTURE_SESSION_ID,
    maxHydrated: 1,
    tailKeep: 0,
    scheduleIdle: createManualIdle().scheduleIdle,
    yieldToEventLoop: () => Promise.resolve(),
  });
  const writer = createHistoryWriter(doc);
  dispose = () => {
    view.dispose();
    doc.free();
  };
  const [selected, landed] = buildFixtureHistory(1).map((entry, i) => ({
    ...entry,
    id: i === 0 ? 'selected-turn' : 'landed-turn',
  }));
  writer.append(selected!);
  await flushReaderChanges();
  const rows = [row(selected!.id, view.indexOf(selected!.id))];
  await act(async () => root.render(<Probe rows={rows} view={view} />));
  await act(async () => select(0));
  const anchor = document.getSelection()!.anchorNode;
  await act(async () => {
    writer.append(landed!);
    await flushReaderChanges();
  });
  await act(async () => root.render(<Probe rows={rows} view={view} />));
  expect(view.indexOf(landed!.id)).toBe(view.turnCount - 1);
  const distant = view.acquireRange(0, 10);
  await distant.ready;
  expect(view.isHydrated(view.indexOf(selected!.id))).toBe(true);
  expect(document.getSelection()!.anchorNode).toBe(anchor);
  expect(anchor!.isConnected).toBe(true);
  await act(async () => {
    document.getSelection()!.removeAllRanges();
    document.dispatchEvent(new Event('selectionchange'));
  });
  expect(view.isHydrated(view.indexOf(selected!.id))).toBe(false);
  distant.release();
});

it('keeps selected stream bodies rendered after the reading window moves, then releases them', async () => {
  const doc = reimport(buildSessionDoc(buildFixtureHistory(100)));
  const idle = createManualIdle();
  const view = await openReaderView(doc, {
    sessionId: FIXTURE_SESSION_ID,
    maxHydrated: 8,
    tailKeep: 2,
    scheduleIdle: idle.scheduleIdle,
    yieldToEventLoop: () => Promise.resolve(),
  });
  dispose = () => view.dispose();
  let stream!: ReturnType<typeof useConversationStreamItems>;
  function StreamProbe() {
    stream = useConversationStreamItems(view, FIXTURE_SESSION_ID);
    const activeRef = useRef(false);
    const virtualizer = useRef(null);
    const rows = stream.items.flatMap((item) =>
      item.type === 'empty'
        ? []
        : [
            {
              key: item.type === 'message' ? item.message.id : item.row.id,
              turnId: item.type === 'message' ? item.message.id : item.row.id,
              turnIndex: item.turnIndex,
              ready: item.type === 'message',
            },
          ]
    );
    useConversationTextSelection({
      sessionId: FIXTURE_SESSION_ID,
      view,
      rows,
      viewport,
      virtualizer,
      activeRef,
      leadingRowCount: 0,
      captureTurn: (id) => id,
      onChange: stream.onRetainedTurnIdsChange,
      onRelease: noop,
      onCopyUnavailable: noop,
    });
    return (
      <>
        {rows.map((itemRow) => (
          <div key={itemRow.key} data-conversation-row-key={itemRow.key}>
            <span>{itemRow.ready ? `body:${itemRow.turnId}` : 'placeholder'}</span>
          </div>
        ))}
      </>
    );
  }
  async function flushStreamFrame() {
    await act(async () => {
      await flushReaderChanges();
      vi.advanceTimersToNextFrame();
    });
  }

  await act(async () => root.render(<StreamProbe />));
  await flushStreamFrame();
  await act(async () => stream.onVisibleTurnRangeChange({ from: 20, to: 28 }));
  await flushStreamFrame();
  await act(async () => select(21));
  const before = viewport.querySelector('[data-conversation-row-key="a-10"] span')!.firstChild;
  expect(document.getSelection()!.toString()).toBe('body:a-10');
  await act(async () => stream.onVisibleTurnRangeChange({ from: 100, to: 108 }));
  await flushStreamFrame();
  expect(document.getSelection()!.toString()).toBe('body:a-10');
  expect(viewport.querySelector('[data-conversation-row-key="a-10"] span')!.firstChild).toBe(
    before
  );
  await act(async () => {
    document.getSelection()!.removeAllRanges();
    document.dispatchEvent(new Event('selectionchange'));
  });
  await flushStreamFrame();
  expect(viewport.querySelector('[data-conversation-row-key="a-10"]')!.textContent).toBe(
    'placeholder'
  );
});

it('keeps formatting and link targets across selected text regions', () => {
  const area = document.createElement('div');
  area.innerHTML = `<div data-message-quote-text><p>Before <strong>important</strong> <a href="https://example.com/path">guide</a></p><ul><li>first</li><li>second</li></ul></div><div data-message-quote-text><p>After <em>emphasis</em></p></div>`;
  host.append(area);
  const first = area.querySelector('strong')!.firstChild!;
  const last = area.querySelector('em')!.firstChild!;
  const range = document.createRange();
  range.setStart(first, 3);
  range.setEnd(last, 4);
  expect(selectedMessageMarkdown(range, area)).toBe(
    '**ortant** [guide](https://example.com/path)\n\n* first\n* second\n\nAfter *emph*'
  );
});

it('retains code lines, table structure and selected math source', () => {
  const area = document.createElement('div');
  area.innerHTML = `<div data-message-quote-text><div data-streamdown="code-block" data-language="ts"><div data-streamdown="code-block-toolbar">TypeScript<button>Copy</button></div><pre><code><span data-markdown-code-line>const a = 1;</span><span data-markdown-code-line>const b = 2;</span></code></pre></div><table><thead><tr><th>Name</th><th>Value</th></tr></thead><tbody><tr><td>A</td><td>B</td></tr></tbody></table><p>${renderToString('\\frac{x}{2}', { output: 'htmlAndMathml' })}</p></div>`;
  host.append(area);
  const range = document.createRange();
  range.selectNodeContents(area.querySelector('[data-message-quote-text]')!);
  const markdown = selectedMessageMarkdown(range, area);
  expect(markdown).toContain('```ts\nconst a = 1;\nconst b = 2;\n```');
  expect(markdown).toContain('| Name | Value |');
  expect(markdown).toContain('| A    | B     |');
  expect(markdown).toContain('$\\frac{x}{2}$');
  expect(markdown).not.toContain('TypeScript');
  const secondLine = area.querySelectorAll('[data-markdown-code-line]')[1]!.firstChild!;
  range.setStart(secondLine, 0);
  range.setEnd(secondLine, 7);
  expect(selectedMessageMarkdown(range, area)).toBe('```ts\nconst b\n```');
});

it('preserves numbered list positions and expands a partial formula selection', () => {
  const area = document.createElement('div');
  area.innerHTML = `<div data-message-quote-text><ol start="4"><li>first</li><li>second</li></ol><p>${renderToString('\\frac{x}{2}', { output: 'htmlAndMathml' })}</p></div>`;
  host.append(area);
  const range = document.createRange();
  const second = area.querySelectorAll('li')[1]!.firstChild!;
  range.setStart(second, 0);
  range.setEnd(second, second.textContent!.length);
  expect(selectedMessageMarkdown(range, area)).toBe('5. second');
  const mathText = area.querySelector('.katex-html .mord')!.firstChild!;
  range.selectNodeContents(mathText);
  expect(selectedMessageMarkdown(range, area)).toBe('$\\frac{x}{2}$');
});

it('strips markdown boundaries from quote excerpts and truncates at word boundaries', () => {
  expect(formatMessageQuoteExcerpt('| cell |\n| ---- |')).toBe('cell');
  expect(formatMessageQuoteExcerpt('| Name | Value |\n| --- | --- |\n| Alpha | Beta |')).toBe(
    'Name Value Alpha Beta'
  );
  expect(formatMessageQuoteExcerpt('2. Second item')).toBe('Second item');
  expect(formatMessageQuoteExcerpt('- First\n- Second')).toBe('First Second');
  expect(formatMessageQuoteExcerpt('## Heading\n\n> **Bold** [guide](https://example.com)')).toBe(
    'Heading Bold guide'
  );
  expect(formatMessageQuoteExcerpt('```ts\nconst stable = true;\n```')).toBe(
    'const stable = true;'
  );
  expect(formatMessageQuoteExcerpt('Selecting text and scrolling')).toBe(
    'Selecting text and scrolling'
  );
  expect(formatMessageQuoteExcerpt('Keep the reading position stable while selecting text.')).toBe(
    'Keep the reading position...'
  );
  expect(formatMessageQuoteExcerpt('supercalifragilisticexpialidociouslongunbreakabletoken')).toBe(
    'supercalifragilisticexpialido...'
  );
});

function createQuoteSelectionFixture() {
  const area = document.createElement('div');
  area.innerHTML =
    '<div data-conversation-row-key="r1" data-conversation-turn-id="t1" data-virtual-index="0"><div data-message-quote-text><p>Selected passage for quoting</p></div></div>';
  host.append(area);
  area.getBoundingClientRect = () =>
    ({
      left: 0,
      right: 400,
      top: 0,
      bottom: 600,
      width: 400,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect;
  const textNode = area.querySelector('p')!.firstChild!;
  const rangeRect = {
    left: 40,
    right: 220,
    top: 120,
    bottom: 140,
    width: 180,
    height: 20,
    x: 40,
    y: 120,
    toJSON: () => ({}),
  } as DOMRect;
  const getClientRectsSpy = vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue({
    0: rangeRect,
    length: 1,
    item: (index: number) => (index === 0 ? rangeRect : null),
    [Symbol.iterator]: function* () {
      yield rangeRect;
    },
  } as unknown as DOMRectList);
  const selectPassage = () => {
    document.getSelection()!.setBaseAndExtent(textNode, 0, textNode, textNode.textContent!.length);
    document.dispatchEvent(new Event('selectionchange'));
  };
  return {
    area,
    selectPassage,
    restore: () => {
      getClientRectsSpy.mockRestore();
      area.remove();
    },
  };
}

it('docks the quote action at the bottom of the message area on touch browsers to avoid the OS selection menu', async () => {
  const previousMatchMedia = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query === '(pointer: coarse)',
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
  const fixture = createQuoteSelectionFixture();
  const quoted: string[] = [];
  try {
    await act(async () =>
      root.render(
        <MessageQuoteAction
          root={fixture.area}
          enabled
          onQuote={(text) => {
            quoted.push(text);
            return true;
          }}
        />
      )
    );
    await act(async () => {
      fixture.selectPassage();
      vi.advanceTimersByTime(32);
    });
    const floating = document.body.querySelector<HTMLElement>('[data-message-quote-action]');
    expect(floating).toBeTruthy();
    expect(floating?.dataset.messageQuoteLayout).toBe('docked');
    // Selection is at top=120..140; docked pill sits near the bottom of the 600px message area.
    expect(parseFloat(floating!.style.top)).toBeGreaterThan(500);

    await act(async () => {
      floating!.querySelector('button')!.click();
    });
    expect(quoted).toEqual(['Selected passage for quoting']);
    expect(document.body.querySelector('[data-message-quote-action]')).toBeNull();
  } finally {
    fixture.restore();
    window.matchMedia = previousMatchMedia;
  }
});

it('delegates quoting to the Capacitor iOS native selection menu and hides the web floating button', async () => {
  const win = window as Window & {
    webkit?: {
      messageHandlers?: {
        lodySelectionMenu?: { postMessage: (msg: { active: boolean; label: string }) => void };
      };
    };
  };
  const previousWebkit = win.webkit;
  const messages: Array<{ active: boolean; label: string }> = [];
  win.webkit = {
    messageHandlers: {
      lodySelectionMenu: {
        postMessage: (msg) => messages.push(msg),
      },
    },
  };
  const fixture = createQuoteSelectionFixture();
  const quoted: string[] = [];
  try {
    await act(async () =>
      root.render(
        <MessageQuoteAction
          root={fixture.area}
          enabled
          onQuote={(text) => {
            quoted.push(text);
            return true;
          }}
        />
      )
    );
    await act(async () => {
      fixture.selectPassage();
      vi.advanceTimersByTime(32);
    });
    expect(document.body.querySelector('[data-message-quote-action]')).toBeNull();
    expect(messages.at(-1)).toEqual({ active: true, label: 'Quote' });

    await act(async () => {
      window.dispatchEvent(new CustomEvent('lody:selection-quote'));
    });
    expect(quoted).toEqual(['Selected passage for quoting']);
    expect(messages.at(-1)).toEqual({ active: false, label: '' });
  } finally {
    fixture.restore();
    if (previousWebkit === undefined) delete win.webkit;
    else win.webkit = previousWebkit;
  }
});

it('delegates quoting to the Capacitor Android ActionMode bridge and hides the web floating button', async () => {
  const win = window as Window & {
    LodySelectionMenu?: { setAction: (active: boolean, label: string) => void };
  };
  const previousBridge = win.LodySelectionMenu;
  const calls: Array<{ active: boolean; label: string }> = [];
  win.LodySelectionMenu = {
    setAction: (active, label) => calls.push({ active, label }),
  };
  const fixture = createQuoteSelectionFixture();
  const quoted: string[] = [];
  try {
    await act(async () =>
      root.render(
        <MessageQuoteAction
          root={fixture.area}
          enabled
          onQuote={(text) => {
            quoted.push(text);
            return true;
          }}
        />
      )
    );
    await act(async () => {
      fixture.selectPassage();
      vi.advanceTimersByTime(32);
    });
    expect(document.body.querySelector('[data-message-quote-action]')).toBeNull();
    expect(calls.at(-1)).toEqual({ active: true, label: 'Quote' });

    await act(async () => {
      window.dispatchEvent(new CustomEvent('lody:selection-quote'));
    });
    expect(quoted).toEqual(['Selected passage for quoting']);
    expect(calls.at(-1)).toEqual({ active: false, label: '' });
  } finally {
    fixture.restore();
    if (previousBridge === undefined) delete win.LodySelectionMenu;
    else win.LodySelectionMenu = previousBridge;
  }
});

it('arms the native selection menu on pointerdown before long-press completes and clears on non-quoteable targets', async () => {
  const win = window as Window & {
    webkit?: {
      messageHandlers?: {
        lodySelectionMenu?: { postMessage: (msg: { active: boolean; label: string }) => void };
      };
    };
  };
  const previousWebkit = win.webkit;
  const messages: Array<{ active: boolean; label: string }> = [];
  win.webkit = {
    messageHandlers: {
      lodySelectionMenu: {
        postMessage: (msg) => messages.push(msg),
      },
    },
  };
  const fixture = createQuoteSelectionFixture();
  const textarea = document.createElement('textarea');
  host.append(textarea);
  const quoted: string[] = [];
  try {
    await act(async () =>
      root.render(
        <MessageQuoteAction
          root={fixture.area}
          enabled
          onQuote={(text) => {
            quoted.push(text);
            return true;
          }}
        />
      )
    );

    // Touch down inside quoteable text immediately arms the native menu before pointerup / rAF.
    const paragraph = fixture.area.querySelector('p')!;
    await act(async () => {
      paragraph.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    expect(messages.at(-1)).toEqual({ active: true, label: 'Quote' });

    // Selection established while finger is still down syncs synchronously and can be quoted immediately.
    await act(async () => {
      fixture.selectPassage();
      window.dispatchEvent(new CustomEvent('lody:selection-quote'));
    });
    expect(quoted).toEqual(['Selected passage for quoting']);
    expect(messages.at(-1)).toEqual({ active: false, label: '' });

    // Re-arming then tapping inside a textarea clears the native menu so composer edits never show Quote.
    await act(async () => {
      paragraph.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    expect(messages.at(-1)).toEqual({ active: true, label: 'Quote' });
    await act(async () => {
      textarea.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    expect(messages.at(-1)).toEqual({ active: false, label: '' });
  } finally {
    textarea.remove();
    fixture.restore();
    if (previousWebkit === undefined) delete win.webkit;
    else win.webkit = previousWebkit;
  }
});

it('prevents an inactive or unmounting MessageQuoteAction instance from clearing another active instance', async () => {
  const win = window as Window & {
    webkit?: {
      messageHandlers?: {
        lodySelectionMenu?: { postMessage: (msg: { active: boolean; label: string }) => void };
      };
    };
  };
  const previousWebkit = win.webkit;
  const messages: Array<{ active: boolean; label: string }> = [];
  win.webkit = {
    messageHandlers: {
      lodySelectionMenu: {
        postMessage: (msg) => messages.push(msg),
      },
    },
  };
  const activeFixture = createQuoteSelectionFixture();
  const inactiveArea = document.createElement('div');
  host.append(inactiveArea);
  const activeQuoted: string[] = [];
  const inactiveQuoted: string[] = [];
  try {
    await act(async () =>
      root.render(
        <>
          <MessageQuoteAction
            root={activeFixture.area}
            enabled
            onQuote={(text) => {
              activeQuoted.push(text);
              return true;
            }}
          />
          <MessageQuoteAction
            root={inactiveArea}
            enabled={false}
            onQuote={(text) => {
              inactiveQuoted.push(text);
              return true;
            }}
          />
        </>
      )
    );

    await act(async () => {
      activeFixture.selectPassage();
    });
    expect(messages.at(-1)).toEqual({ active: true, label: 'Quote' });
    const countBeforeUnmount = messages.length;

    // Unmounting the inactive instance must not publish active: false or disturb the active owner.
    await act(async () =>
      root.render(
        <MessageQuoteAction
          root={activeFixture.area}
          enabled
          onQuote={(text) => {
            activeQuoted.push(text);
            return true;
          }}
        />
      )
    );
    expect(messages.length).toBe(countBeforeUnmount);

    await act(async () => {
      window.dispatchEvent(new CustomEvent('lody:selection-quote'));
    });
    expect(activeQuoted).toEqual(['Selected passage for quoting']);
    expect(inactiveQuoted).toEqual([]);
  } finally {
    inactiveArea.remove();
    activeFixture.restore();
    if (previousWebkit === undefined) delete win.webkit;
    else win.webkit = previousWebkit;
  }
});

it('accepts a continuous selection across process chrome rows within one turn', async () => {
  const area = document.createElement('div');
  area.innerHTML = [
    '<div data-conversation-row-key="r0" data-conversation-turn-id="t1" data-virtual-index="0"><div data-message-quote-text><p>First narration passage</p></div></div>',
    '<div data-conversation-row-key="r1" data-conversation-turn-id="t1" data-virtual-index="1"><div><span>Ran 67 commands · read 3 files</span></div></div>',
    '<div data-conversation-row-key="r2" data-conversation-turn-id="t1" data-virtual-index="2"><div data-message-quote-text><p>Second narration passage</p></div></div>',
  ].join('');
  host.append(area);
  area.getBoundingClientRect = () =>
    ({
      left: 0,
      right: 400,
      top: 0,
      bottom: 600,
      width: 400,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect;
  const rangeRect = {
    left: 40,
    right: 220,
    top: 120,
    bottom: 140,
    width: 180,
    height: 20,
    x: 40,
    y: 120,
    toJSON: () => ({}),
  } as DOMRect;
  const getClientRectsSpy = vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue({
    0: rangeRect,
    length: 1,
    item: (index: number) => (index === 0 ? rangeRect : null),
    [Symbol.iterator]: function* () {
      yield rangeRect;
    },
  } as unknown as DOMRectList);
  const quoted: string[] = [];
  try {
    await act(async () =>
      root.render(
        <MessageQuoteAction
          root={area}
          enabled
          onQuote={(text) => {
            quoted.push(text);
            return true;
          }}
        />
      )
    );
    const start = area.querySelectorAll('p')[0]!.firstChild!;
    const end = area.querySelectorAll('p')[1]!.firstChild!;
    await act(async () => {
      document.getSelection()!.setBaseAndExtent(start, 0, end, end.textContent!.length);
      document.dispatchEvent(new Event('selectionchange'));
      vi.advanceTimersByTime(32);
    });
    // Same turn with all rows mounted: the action is a plain Quote, not "Quote passages separately".
    const action = document.body.querySelector<HTMLElement>('[data-message-quote-action] button');
    expect(action?.textContent).not.toContain('separately');
    await act(async () => {
      action!.click();
    });
    expect(quoted).toEqual(['First narration passage\n\nSecond narration passage']);
  } finally {
    getClientRectsSpy.mockRestore();
    area.remove();
  }
});
it('locates quote sources in reverse order, handles multi-row turns, and skips earlier user quote spans', () => {
  const repeatedQuote = formatMessageQuote('Keep the reading position stable.');
  const messages = [
    {
      id: 'a-1',
      turnIndex: 0,
      role: 'assistant',
      items: [
        { type: 'text' as const, text: 'First answer: Keep the reading position stable.' },
        { type: 'text' as const, text: 'Second paragraph in the same turn.' },
      ],
    },
    {
      id: 'u-1',
      turnIndex: 1,
      role: 'user',
      items: [
        {
          type: 'text' as const,
          text: `${repeatedQuote} Earlier question about stability`,
          spans: [
            {
              start: 0,
              end: repeatedQuote.length,
              kind: 'message_quote' as const,
              label: '[Keep the reading position...]',
              quoteVersion: 1 as const,
            },
          ],
        },
      ],
    },
    {
      id: 'a-2',
      turnIndex: 2,
      role: 'assistant',
      items: [
        {
          type: 'text' as const,
          text: 'Use **strict validation** with [the guide](https://example.com).',
        },
      ],
    },
    {
      id: 'u-2',
      turnIndex: 3,
      role: 'user',
      items: [{ type: 'text' as const, text: 'Follow-up turn' }],
    },
  ];

  expect(findQuoteSourceInMessages(messages, 'Keep the reading position stable.', 'u-2')).toEqual({
    messageId: 'a-1',
    turnIndex: 0,
    itemIndices: [0],
    blockId: 'message:a-1:item:0:text',
  });

  expect(
    findQuoteSourceInMessages(
      messages,
      'Keep the reading position stable.\n\nSecond paragraph in the same turn.',
      'u-2'
    )
  ).toEqual({
    messageId: 'a-1',
    turnIndex: 0,
    itemIndices: [0, 1],
    blockId: 'message:a-1:item:0:text',
  });

  expect(findQuoteSourceInMessages(messages, 'strict validation with the guide', 'u-2')).toEqual({
    messageId: 'a-2',
    turnIndex: 2,
    itemIndices: [0],
    blockId: 'message:a-2:item:0:text',
  });

  expect(findQuoteSourceInMessages(messages, 'Earlier question about stability', 'u-2')).toEqual({
    messageId: 'u-1',
    turnIndex: 1,
    itemIndices: [0],
    blockId: 'message:u-1:item:0:text',
  });

  expect(findQuoteSourceInMessages(messages, 'Does not exist anywhere', 'u-2')).toBeNull();
});

it('finds DOM ranges across formatted blocks and clears transient quote highlights after fading', () => {
  const row1 = document.createElement('div');
  row1.innerHTML = `<p>Before <strong>strict validation</strong> <a href="https://example.com">guide</a></p><div data-streamdown="code-block"><div data-streamdown="code-block-toolbar">TS<button>Copy</button></div><pre><code><span data-markdown-code-line>const ok = true;</span></code></pre></div>`;
  const row2 = document.createElement('div');
  row2.innerHTML = `<p>Trailing line in row two.</p>`;
  host.append(row1, row2);

  const ranges = findQuoteRangesInRoots(
    [row1, row2],
    '**strict validation** [guide](https://example.com)\n\n```ts\nconst ok = true;\n```\n\nTrailing line'
  );
  expect(ranges).toHaveLength(2);
  expect(ranges[0]!.toString()).toContain('strict validation');
  expect(ranges[0]!.toString()).toContain('const ok = true;');
  expect(ranges[1]!.toString()).toBe('Trailing line');

  const mixedRoot = document.createElement('div');
  mixedRoot.innerHTML =
    '<p><button type="button" data-message-quote-chip="">Check src/router.ts</button> Check <button type="button"><span>src/router.ts</span></button> now.</p>';
  host.append(mixedRoot);
  const fileLinkRanges = findQuoteRangesInRoots([mixedRoot], 'Check src/router.ts now.');
  expect(fileLinkRanges).toHaveLength(1);
  expect(fileLinkRanges[0]!.toString()).toBe('Check src/router.ts now.');

  const { matched } = applyQuoteSourceHighlight([row1], 'strict validation', {
    holdMs: 1_000,
    fadeMs: 300,
  });
  expect(matched?.toString()).toBe('strict validation');
  expect(row1.dataset.quoteSourceHighlight).toBe('block');

  act(() => {
    vi.advanceTimersByTime(1_000);
  });
  expect(row1.dataset.quoteSourceHighlight).toBe('block-fade');

  act(() => {
    vi.advanceTimersByTime(300);
  });
  expect(row1.dataset.quoteSourceHighlight).toBeUndefined();
});

it('keeps draft quote highlights on their exact source through re-renders, and owns only its own', async () => {
  const highlights = new Map<string, Set<Range>>();
  vi.stubGlobal('CSS', { highlights, escape: (value: string) => value });
  vi.stubGlobal('Highlight', class extends Set<Range> {});
  const painted = () =>
    Array.from(highlights.get('lody-quote-draft') ?? [], (range) => range.toString());
  const settle = async () => {
    await Promise.resolve(); // MutationObserver delivery
    vi.advanceTimersByTime(32);
  };
  const block = (id: string, html: string) =>
    `<div data-message-quote-text=""><div data-search-block-id="message:${id}:text">${html}</div></div>`;
  const paragraphText = (text: string) =>
    [...viewport.querySelector('p')!.childNodes].find((node) => node.nodeValue === text)!;
  const select = (from: Node, start: number, to: Node, end: number) => {
    const range = document.createRange();
    range.setStart(from, start);
    range.setEnd(to, end);
    return range;
  };
  const capture = (range: Range) => captureQuoteSource(range, viewport)!;
  const other = document.createElement('div');
  host.append(other);
  viewport.innerHTML =
    block('m:item:0', '<p>same <b>same</b> tail</p>') + block('m:item:1', '<p>same</p>');
  // An open copy of the same message, such as a fork, in another pane.
  other.innerHTML = viewport.innerHTML;

  const bold = viewport.querySelector('b')!;
  const quote = capture(select(bold.firstChild!, 0, bold.nextSibling!, 5));
  const second = capture(select(bold.firstChild!, 0, bold.firstChild!, 4));
  const across = capture(
    select(bold.nextSibling!, 1, viewport.querySelectorAll('p')[1]!.firstChild!, 4)
  );
  expect(across).toEqual({
    messageId: 'm',
    passages: [
      { itemIndex: 0, start: 8, text: 'tail' },
      { itemIndex: 1, start: 0, text: 'same' },
    ],
  });

  const clearBoth = highlightQuoteSources(viewport, [quote, second]);
  expect(painted()).toEqual(['same', ' tail', 'same']);
  for (const range of highlights.get('lody-quote-draft')!)
    expect(viewport.contains(range.startContainer)).toBe(true);
  clearBoth();
  const clearSecond = highlightQuoteSources(viewport, [second]);
  expect(painted()).toEqual(['same']);

  // Re-tokenized text keeps the second copy, and streamed text after it is ignored.
  const paragraph = viewport.querySelector('p')!;
  paragraph.innerHTML = 'sa<i>me</i>\n<mark>sa</mark>me tail, streamed same';
  await settle();
  expect(painted().join('')).toBe('same');
  expect(paragraph.querySelector('mark')!.firstChild).toBe(
    [...highlights.get('lody-quote-draft')!][0]!.startContainer
  );
  // The position no longer matches and the text is ambiguous: show nothing.
  paragraph.textContent = 'changed same and same';
  await settle();
  expect(painted()).toEqual([]);
  // The row unmounts and returns.
  viewport.replaceChildren();
  await settle();
  viewport.innerHTML = block('m:item:0', '<p>same <b>same</b> tail</p>');
  await settle();
  expect(painted()).toEqual(['same']);
  clearSecond();
  expect(highlights.size).toBe(0);

  // A formula is one mark, shared by the quotes that cover it.
  viewport.innerHTML = block('m:item:0', `<p>so ${renderToString('\\frac{a}{b}')} holds</p>`);
  const [before, after] = [paragraphText('so '), paragraphText(' holds')];
  const wide = capture(select(before, 0, after, 6));
  const narrow = capture(select(before, 3, after, 0));
  const formula = viewport.querySelector('.katex')!;
  const marked = () => formula.hasAttribute('data-quote-draft-formula');
  const clearFormula = highlightQuoteSources(viewport, [wide, narrow]);
  expect(painted()).toEqual(['so ', ' holds']);
  expect(marked()).toBe(true);
  clearFormula();
  const clearNarrow = highlightQuoteSources(viewport, [narrow]);
  expect(painted()).toEqual([]);
  expect(marked()).toBe(true);
  clearNarrow();
  expect(marked()).toBe(false);
});

it('navigates to quote origin on chip click instead of inline expansion, and falls back to a dialog when missing', () => {
  const quote = formatMessageQuote('**Important** detail from earlier');
  const text = `${quote} Why is this needed?`;
  const spans: MessageTextSpan[] = [
    {
      start: 0,
      end: quote.length,
      kind: 'message_quote',
      label: '[Important detail from earlier]',
      target: 'q-1',
      quoteVersion: 1,
    },
  ];

  let navigated: { snapshot: string; fromMessageId?: string } | null = null;
  let shouldFind = true;
  act(() => {
    root.render(
      <QuoteSourceNavigatorProvider
        navigator={(req) => {
          navigated = req;
          return shouldFind;
        }}
      >
        <div data-bubble="">
          <MessageTextWithChips text={text} spans={spans} messageId="user-2" />
        </div>
      </QuoteSourceNavigatorProvider>
    );
  });

  const bubble = viewport.querySelector('[data-bubble]')!;
  const chip = bubble.querySelector('button')!;
  expect(chip.hasAttribute('data-message-quote-chip')).toBe(true);
  expect(chip.textContent).toContain('Important detail from earlier');

  act(() => {
    chip.click();
  });
  expect(navigated).toEqual({
    snapshot: '**Important** detail from earlier',
    fromMessageId: 'user-2',
  });
  expect(bubble.textContent).not.toContain('**Important**');
  expect(document.querySelector('[data-quote-fallback-snapshot]')).toBeNull();

  shouldFind = false;
  act(() => {
    chip.click();
  });
  expect(bubble.textContent).not.toContain('**Important**');
  const fallback = document.querySelector('[data-quote-fallback-snapshot]');
  expect(fallback).not.toBeNull();
  expect(fallback!.querySelector('strong')?.textContent).toBe('Important');
  expect(fallback!.textContent).toContain('detail from earlier');
});

it('renders quoted markdown blocks and static mention labels in ChatShareCard without wire tags', () => {
  const quote = formatMessageQuote(
    '**Critical** step\n\n- Check `validateToken()` in `src/router.ts`'
  );
  const roleExpanded = '[Agent Role: Reviewer (agentRoleId: role-1)]';
  const pastedBlob = 'Full pasted log line kept expanded in static export.';
  const text = `${quote}\n\nPlease ask ${roleExpanded} about @src/router.ts\n\n${pastedBlob}`;
  const roleStart = text.indexOf(roleExpanded);
  const fileStart = text.indexOf('@src/router.ts');
  const pastedStart = text.indexOf(pastedBlob);

  const spans: MessageTextSpan[] = [
    {
      start: 0,
      end: quote.length,
      kind: 'message_quote',
      label: '[Critical step Check]',
      target: 'q-share',
      quoteVersion: 1,
    },
    {
      start: roleStart,
      end: roleStart + roleExpanded.length,
      kind: 'agent_role',
      label: '@Reviewer',
      target: 'role-1',
      mark: '🔍',
    },
    {
      start: fileStart,
      end: fileStart + '@src/router.ts'.length,
      kind: 'file',
      label: '@src/router.ts',
      target: 'src/router.ts',
    },
    {
      start: pastedStart,
      end: pastedStart + pastedBlob.length,
      kind: 'pasted_text',
      label: '[Pasted 52 chars]',
      target: 'p-1',
    },
  ];

  act(() => {
    root.render(
      <ChatShareCard
        messages={[{ id: 'u-share', role: 'user', text, spans }]}
        destination="post"
        mat={0}
        theme="light"
        backdrop="none"
      />
    );
  });

  expect(viewport.textContent).not.toContain('<message-quote>');
  expect(viewport.textContent).not.toContain('Quoted message (context):');
  expect(viewport.textContent).not.toContain('agentRoleId');
  const quoteBlock = viewport.querySelector('[data-share-quote-block]');
  expect(quoteBlock).not.toBeNull();
  expect(quoteBlock!.querySelector('strong')?.textContent).toBe('Critical');
  expect(quoteBlock!.querySelector('code')?.textContent).toBe('validateToken()');
  expect(quoteBlock!.querySelector('ul li')?.textContent).toContain('src/router.ts');
  const roleChip = viewport.querySelector('[data-share-mention-kind="agent_role"]');
  expect(roleChip?.tagName).toBe('SPAN');
  expect(roleChip?.textContent).toContain('Reviewer');
  const fileChip = viewport.querySelector('[data-share-mention-kind="file"]');
  expect(fileChip?.tagName).toBe('SPAN');
  expect(fileChip?.textContent).toContain('@src/router.ts');
  expect(viewport.textContent).toContain(pastedBlob);
  expect(viewport.querySelector('[data-message-quote-chip]')).toBeNull();
});

it('resolves evicted quote sources in bounded reverse batches respecting loadedFrom and full-turn item indices', async () => {
  const turns = Array.from({ length: 100 }, (_, i) => ({
    id: `t-${i}`,
    role: (i % 2 === 0 ? 'assistant' : 'user') as 'assistant' | 'user',
    items:
      i === 25
        ? [{ type: 'text' as const, text: 'Repeated guidance phrase' }]
        : i === 55
          ? [
              { type: 'thought' as const, text: 'Internal reasoning' },
              { type: 'tool_call' as const, toolCallId: 'tc-1', title: 'Read file' },
              { type: 'text' as const, text: 'Repeated guidance phrase' },
            ]
          : [{ type: 'text' as const, text: `Turn ${i} body` }],
    timestamp: String(i),
    read: true,
  }));

  const hydrated = new Set<number>([25, 90, 91, 92, 93, 94, 95, 96, 97, 98, 99]);
  const detachedBatches: number[][] = [];
  const detachedItemTypes: Array<readonly string[] | undefined> = [];
  const acquiredRanges: Array<[number, number]> = [];
  let releasedLeases = 0;

  const makeView = (withDetached: boolean): ConversationView => ({
    sessionId: 'sess-paged' as ConversationView['sessionId'],
    turnCount: turns.length,
    version: 1,
    structureVersion: 1,
    lastUpdateAt: null,
    ready: Promise.resolve(),
    loadedFrom: 20,
    index: (i) =>
      i >= 20 && i < turns.length
        ? {
            id: turns[i]!.id,
            role: turns[i]!.role,
            timestamp: String(i),
            itemCount: turns[i]!.items.length,
          }
        : undefined,
    indexOf: (id) => turns.findIndex((t, idx) => idx >= 20 && t.id === id),
    readAll: async () => turns as unknown as SessionHistory[],
    readMetadata: async () => [],
    turn: (i) => (i >= 20 && hydrated.has(i) ? (turns[i] as unknown as SessionHistory) : undefined),
    isHydrated: (i) => i >= 20 && hydrated.has(i),
    acquireRange: (from, to) => {
      acquiredRanges.push([from, to]);
      for (let i = from; i < to; i += 1) hydrated.add(i);
      return {
        ready: Promise.resolve(),
        release: () => {
          releasedLeases += 1;
        },
      };
    },
    ...(withDetached
      ? {
          readDetached: async (positions, opts) => {
            detachedBatches.push([...positions]);
            detachedItemTypes.push(opts?.itemTypes);
            const bodies = new Map<string, SessionHistory>();
            for (const pos of positions) {
              const turn = turns[pos]!;
              const filtered = opts?.itemTypes
                ? {
                    ...turn,
                    items: turn.items.filter((item) => opts.itemTypes!.includes(item.type)),
                  }
                : turn;
              bodies.set(turn.id, filtered as unknown as SessionHistory);
            }
            return { bodies, stale: false };
          },
        }
      : {}),
    subscribe: () => () => {},
    dispose: () => {},
  });

  const view = makeView(true);
  const found = await resolveQuoteSourceFromView(view, 'Repeated guidance phrase', {
    fromMessageId: 't-99',
    batchSize: 20,
  });
  expect(found.status).toBe('found');
  if (found.status === 'found') {
    expect(found.match).toEqual({
      messageId: 't-55',
      turnIndex: 55,
      itemIndices: [2],
      blockId: 'message:t-55:item:2:text',
    });
    found.lease?.release();
  }
  expect(detachedBatches.every((batch) => batch.length <= 20)).toBe(true);
  expect(detachedBatches.flat().every((pos) => pos >= 20)).toBe(true);
  expect(detachedItemTypes).toEqual([['text'], ['text']]);
  expect(acquiredRanges).toEqual([[54, 57]]);
  expect(releasedLeases).toBe(1);

  const syncFound = resolveQuoteSourceFromView(view, 'Turn 94 body', {
    fromMessageId: 't-99',
  });
  expect('then' in syncFound).toBe(false);
  expect(syncFound).toMatchObject({
    status: 'found',
    match: { messageId: 't-94', turnIndex: 94, itemIndices: [0] },
  });

  // The recorded origin wins over a nearer copy of the same text, loaded or not.
  const request = (messageId: string) => ({
    snapshot: 'Repeated guidance phrase',
    source: {
      messageId,
      passages: [{ itemIndex: 0, start: 0, text: 'Repeatedguidancephrase' }] as const,
    },
  });
  const originMatch = { messageId: 't-25', turnIndex: 25, itemIndices: [0] };
  expect(resolveQuoteSource(view, request('t-25'))).toMatchObject({
    status: 'found',
    match: originMatch,
  });
  hydrated.delete(25);
  const unread = await resolveQuoteSource(view, request('t-25'));
  expect(unread).toMatchObject({ status: 'found', match: originMatch });
  if (unread.status === 'found') unread.lease?.release();
  // An origin the conversation no longer has leaves the search by text.
  const gone = await resolveQuoteSource(view, request('deleted'));
  expect(gone).toMatchObject({ status: 'found', match: { messageId: 't-55' } });
  if (gone.status === 'found') gone.lease?.release();

  for (let i = 20; i < 100; i += 1) hydrated.add(i);
  const syncMissing = resolveQuoteSourceFromView(view, 'Never existed anywhere', {
    fromMessageId: 't-99',
  });
  expect('then' in syncMissing).toBe(false);
  expect(syncMissing).toEqual({ status: 'not-found' });

  hydrated.clear();
  for (let i = 90; i < 100; i += 1) hydrated.add(i);
  acquiredRanges.length = 0;
  releasedLeases = 0;
  let cancelled = false;
  const fallbackView = makeView(false);
  const origAcquire = fallbackView.acquireRange;
  fallbackView.acquireRange = (from, to) => {
    const lease = origAcquire(from, to);
    if (from === 54 && to === 57) cancelled = true;
    return lease;
  };
  const cancelledResult = await resolveQuoteSourceFromView(
    fallbackView,
    'Repeated guidance phrase',
    {
      fromMessageId: 't-99',
      batchSize: 20,
      isCancelled: () => cancelled,
    }
  );
  expect(cancelledResult).toEqual({ status: 'cancelled' });
  expect(acquiredRanges.every(([from, to]) => to - from <= 20 && from >= 20)).toBe(true);
  expect(releasedLeases).toBe(acquiredRanges.length);
});

it('prevents an older quote highlight timer from clearing a newer highlight on the same root', () => {
  const rootEl = document.createElement('div');
  rootEl.innerHTML = '<p>Alpha passage and Beta passage</p>';
  host.append(rootEl);

  applyQuoteSourceHighlight([rootEl], 'Alpha passage', { holdMs: 500, fadeMs: 200 });
  expect(rootEl.dataset.quoteSourceHighlight).toBe('block');

  act(() => {
    vi.advanceTimersByTime(300);
  });
  const second = applyQuoteSourceHighlight([rootEl], 'Beta passage', {
    holdMs: 1_000,
    fadeMs: 200,
  });
  expect(rootEl.dataset.quoteSourceHighlight).toBe('block');

  act(() => {
    vi.advanceTimersByTime(500);
  });
  expect(rootEl.dataset.quoteSourceHighlight).toBe('block');

  second.clear();
  expect(rootEl.dataset.quoteSourceHighlight).toBeUndefined();
});

it('uses view.jumpToAnchor fast path in resolveQuoteSource before falling back to acquireDirectory', async () => {
  const targetTurn = {
    id: 'older-a-2',
    role: 'assistant' as const,
    timestamp: '2026-12-01T00:00:00.000Z',
    items: [{ type: 'text' as const, text: 'Anchored passage' }],
  };
  let loaded = false;
  let jumpCalls = 0;
  let acquireDirectoryCalls = 0;
  const view = {
    sessionId: 'sess-anchor' as import('@lody/shared').SessionId,
    get turnCount() {
      return loaded ? 1 : 0;
    },
    version: 1,
    structureVersion: 1,
    lastUpdateAt: null,
    ready: Promise.resolve(),
    loadedFrom: 0,
    index: (i: number) =>
      loaded && i === 0
        ? { id: targetTurn.id, role: targetTurn.role, timestamp: targetTurn.timestamp }
        : undefined,
    indexOf: (id: string) => (loaded && id === targetTurn.id ? 0 : -1),
    readAll: async () => [targetTurn],
    readMetadata: async () => [],
    turn: (i: number) => (loaded && i === 0 ? targetTurn : undefined),
    isHydrated: (i: number) => loaded && i === 0,
    acquireRange: () => ({ ready: Promise.resolve(), release: () => {} }),
    jumpToAnchor: async (turnId: string) => {
      jumpCalls += 1;
      if (turnId === targetTurn.id) {
        loaded = true;
        return true;
      }
      return false;
    },
    acquireDirectory: () => {
      acquireDirectoryCalls += 1;
      return { ready: Promise.resolve(), release: () => {} };
    },
    subscribe: () => () => {},
    dispose: () => {},
  };

  const found = await resolveQuoteSource(view, {
    snapshot: 'Anchored passage',
    source: {
      messageId: targetTurn.id,
      passages: [{ itemIndex: 0, start: 0, end: 'Anchored passage'.length }],
    },
  });
  expect(found).toMatchObject({ status: 'found', match: { messageId: targetTurn.id } });
  expect(jumpCalls).toBe(1);
  expect(acquireDirectoryCalls).toBe(0);

  // When jumpToAnchor cannot locate the turn, fall back to acquireDirectory.
  const missing = await resolveQuoteSource(view, {
    snapshot: 'Missing passage',
    source: {
      messageId: 'missing-id',
      passages: [{ itemIndex: 0, start: 0, end: 7 }],
    },
  });
  expect(missing).toEqual({ status: 'not-found' });
  expect(jumpCalls).toBe(2);
  expect(acquireDirectoryCalls).toBe(1);
});
