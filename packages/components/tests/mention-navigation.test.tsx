// @vitest-environment jsdom
import * as stylex from '@stylexjs/stylex';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { __resetPlatformCacheForTests } from '../src/lib/commands/platform';
import {
  Mention,
  MentionContent,
  MentionInput,
  MentionItem,
  useMentionContext,
} from '../src/ui/mention';
import type { ItemData, Mention as MentionRange } from '../src/ui/mention/mention-root';
import { composerIn, type ComposerTestHandle } from './composer-test-utils';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

/** Written out so the test asserts the compiled StyleX rules rather than importing mentionSurface. */
const referenceFade = stylex.keyframes({
  from: { opacity: 0 },
  to: { opacity: 1 },
});
const referenceMobileRise = stylex.keyframes({
  from: { opacity: 0, transform: 'translateY(4px)' },
  to: { opacity: 1, transform: 'none' },
});
const referenceMobileMotion = stylex.create({
  guarded: {
    animationName: {
      default: referenceFade,
      '@media (prefers-reduced-motion: no-preference)': referenceMobileRise,
    },
  },
  unconditionalRise: {
    animationName: referenceMobileRise,
  },
});

type ItemSpec = {
  value: string;
  label?: string;
  insertText?: string;
  navigateText?: string;
  onMentionNavigate?: () => void;
  kind?: ItemData['kind'];
};

const latest: {
  inputValue: string;
  mentions: readonly MentionRange[];
  values: readonly string[];
  open: boolean;
  onMentionAdd:
    | ((value: string, triggerIndex: number, options?: { commit?: boolean }) => void)
    | null;
} = { inputValue: '', mentions: [], values: [], open: false, onMentionAdd: null };

function Probe() {
  const context = useMentionContext('Probe');
  latest.inputValue = context.inputValue;
  latest.mentions = context.mentions;
  latest.values = context.value;
  latest.open = context.open;
  latest.onMentionAdd = context.onMentionAdd;
  return null;
}

function Harness({
  items,
  initialValue,
  withChips = false,
  isReadonly = false,
}: {
  items: ItemSpec[];
  initialValue: string;
  withChips?: boolean;
  isReadonly?: boolean;
}) {
  const [value, setValue] = React.useState(initialValue);
  const [mentions, setMentions] = React.useState<MentionRange[]>([]);
  const [selected, setSelected] = React.useState<string[]>([]);

  return (
    <Mention
      defaultOpen
      inputValue={value}
      onInputValueChange={setValue}
      mentions={mentions}
      onMentionsChange={setMentions}
      value={selected}
      onValueChange={setSelected}
      getMentionChip={withChips ? () => ({}) : undefined}
      onFilter={(options) => options}
      autoCloseOnEmpty={false}
      readonly={isReadonly}
    >
      <Probe />
      <MentionInput value={value} onChange={() => {}} />
      {items.map((item) => (
        <MentionItem
          key={item.value}
          value={item.value}
          label={item.label ?? item.value}
          insertText={item.insertText}
          navigateText={item.navigateText}
          onMentionNavigate={item.onMentionNavigate}
          kind={item.kind}
        >
          {item.value}
        </MentionItem>
      ))}
    </Mention>
  );
}

describe('Mention navigation and insertion', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;
  let originalRequestAnimationFrame: typeof requestAnimationFrame | undefined;

  beforeEach(() => {
    originalRequestAnimationFrame = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = ((callback) => {
      callback(0);
      return 0;
    }) as typeof requestAnimationFrame;

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    latest.onMentionAdd = null;
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
    }
    root = undefined;
    container?.remove();
    container = undefined;
    if (originalRequestAnimationFrame) {
      globalThis.requestAnimationFrame = originalRequestAnimationFrame;
    } else {
      delete (
        globalThis as typeof globalThis & { requestAnimationFrame?: typeof requestAnimationFrame }
      ).requestAnimationFrame;
    }
    originalRequestAnimationFrame = undefined;
    vi.unstubAllGlobals();
    __resetPlatformCacheForTests();
  });

  function setPlatform(os: 'darwin' | 'linux') {
    vi.stubGlobal('__LODY_PLATFORM__', { os });
    __resetPlatformCacheForTests();
  }

  function render(
    items: ItemSpec[],
    initialValue: string,
    caret = initialValue.length,
    withChips = false,
    isReadonly = false
  ) {
    act(() => {
      root?.render(
        <Harness
          items={items}
          initialValue={initialValue}
          withChips={withChips}
          isReadonly={isReadonly}
        />
      );
    });
    const input = composerIn(container!);
    input.setSelectionRange(caret, caret);
    input.focus();
    return input;
  }

  function commit(value: string, triggerIndex: number, options?: { commit?: boolean }) {
    act(() => {
      latest.onMentionAdd?.(value, triggerIndex, options);
    });
  }

  function pressKey(input: ComposerTestHandle, key: string, init?: KeyboardEventInit) {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
    act(() => {
      input.dispatchEvent(event);
    });
    return event;
  }

  it('commits a navigation item through insertText when commit is requested', () => {
    render([{ value: 'src/', navigateText: '@src/', insertText: '@src', kind: 'dir' }], '@src/');

    commit('src/', 0, { commit: true });

    expect(latest.inputValue).toBe('@src ');
    expect(latest.mentions).toEqual([{ value: 'src/', start: 0, end: 4, kind: 'dir' }]);
  });

  it('pops a category prefix back to the bare trigger on Backspace', () => {
    const input = render([{ value: 'issue', navigateText: '@issue:' }], '@issue:');

    const event = pressKey(input, 'Backspace');

    expect(event.defaultPrevented).toBe(true);
    expect(latest.inputValue).toBe('@');
  });

  it('pops a category prefix back to the bare trigger on ArrowLeft', () => {
    const input = render([{ value: 'issue', navigateText: '@issue:' }], '@issue:');

    const event = pressKey(input, 'ArrowLeft');

    expect(event.defaultPrevented).toBe(true);
    expect(latest.inputValue).toBe('@');
  });

  it.each([
    { key: 'b', boundary: 'end' },
    { key: 'f', boundary: 'start' },
  ])('macOS Ctrl+$key crosses a committed file mention from its $boundary', ({ key, boundary }) => {
    setPlatform('darwin');
    const input = render([{ value: 'src/file.ts', insertText: '@src/file.ts', kind: 'file' }], '@');
    commit('src/file.ts', 0);
    const mention = latest.mentions[0]!;
    const start = boundary === 'end' ? mention.end : mention.start;

    act(() => input.setSelectionRange(start, start));
    const keydown = pressKey(input, key, { ctrlKey: true });

    expect(keydown.defaultPrevented).toBe(true);
    expect(input.selectionStart).toBe(boundary === 'end' ? mention.start : mention.end);
    expect(latest.inputValue).toBe('@src/file.ts ');
  });

  it.each([
    { key: 'ArrowLeft', boundary: 'end' },
    { key: 'ArrowRight', boundary: 'start' },
  ])('$key crosses a committed file mention instead of snapping back', ({ key, boundary }) => {
    const input = render([{ value: 'src/file.ts', insertText: '@src/file.ts', kind: 'file' }], '@');
    commit('src/file.ts', 0);
    const mention = latest.mentions[0]!;
    const start = boundary === 'end' ? mention.end : mention.start;

    act(() => input.setSelectionRange(start, start));
    const keydown = pressKey(input, key);

    expect(keydown.defaultPrevented).toBe(true);
    expect(input.selectionStart).toBe(boundary === 'end' ? mention.start : mention.end);
  });

  it('leaves Backspace alone inside a path drill-down', () => {
    // `@src/` is a path, not a `<namespace>:` prefix: Backspace must keep
    // deleting one character so the user can walk back up a level at a time.
    const input = render([{ value: 'src/', navigateText: '@src/' }], '@src/');

    pressKey(input, 'Backspace');

    // The editor deletes the character itself; the primitive must not pop the
    // path back to the bare trigger the way it pops a namespace.
    expect(latest.inputValue).toBe('@src/');
  });

  it('descends into the highlighted navigation item on Tab', () => {
    const input = render([{ value: 'issue', label: 'Issues', navigateText: '@issue:' }], '@');

    const event = pressKey(input, 'Tab');

    expect(event.defaultPrevented).toBe(true);
    expect(latest.inputValue).toBe('@issue:');
    expect(latest.mentions).toEqual([]);
  });

  it('commits the highlighted non-navigation item on Tab', () => {
    const input = render([{ value: '3312', insertText: '#3312', kind: 'issue' }], '@');

    const event = pressKey(input, 'Tab');

    expect(event.defaultPrevented).toBe(true);
    expect(latest.inputValue).toBe('#3312 ');
    expect(latest.mentions).toEqual([{ value: '3312', start: 0, end: 5, kind: 'issue' }]);
  });

  it('leaves Shift+Tab alone so it does not commit the highlighted item', () => {
    const input = render([{ value: '3312', insertText: '#3312', kind: 'issue' }], '@');

    const event = pressKey(input, 'Tab', { shiftKey: true });

    expect(event.defaultPrevented).toBe(false);
    expect(latest.inputValue).toBe('@');
    expect(latest.mentions).toEqual([]);
  });

  it('snaps a caret inside a session mention to a boundary before editing', () => {
    const input = render([{ value: 'sess_1', insertText: '@fix-ci', kind: 'session' }], '@');
    commit('sess_1', 0);

    input.setSelectionRange(3, 3);
    act(() => {
      input.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(input.selectionStart).toBe(0);

    input.edit(`X${input.value}`, 1);

    expect(latest.inputValue).toBe('X@fix-ci ');
    expect(latest.mentions).toEqual([{ value: 'sess_1', start: 1, end: 8, kind: 'session' }]);
  });

  it('keeps a readonly caret out of a committed mention', () => {
    const items = [{ value: 'plan', insertText: '/plan', kind: 'command' }];
    const input = render(items, '/', 1, true, true);
    commit('plan', 0);

    input.setSelectionRange(2, 2);
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Home', bubbles: true }));
    });

    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(0);
  });
});

function classesFor(style: stylex.StyleXStyles): string[] {
  return (stylex.props(style).className ?? '').split(' ').filter(Boolean);
}

function setupMobileMentionRoot() {
  let root!: Root;
  let container!: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('matchMedia', () => ({
      matches: true,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  return {
    render: (element: React.ReactNode) => act(async () => root.render(element)),
    container: () => container,
  };
}

describe('touch selection of prepared mentions', () => {
  const host = setupMobileMentionRoot();

  it.each([
    { docked: true, outcome: 'success' },
    { docked: false, outcome: 'success' },
    { docked: true, outcome: 'failure' },
    { docked: true, outcome: 'dismiss' },
  ])('prepares after touch focus ($docked, $outcome)', async ({ docked, outcome }) => {
    let finish!: (result: { text: string; mentions: MentionRange[] } | null) => void;
    const body = new Promise<{ text: string; mentions: MentionRange[] } | null>((resolve) => {
      finish = resolve;
    });
    let signal: AbortSignal | undefined;
    function Composer() {
      const [value, setValue] = React.useState('/review');
      const [loading, setLoading] = React.useState(false);
      return (
        <Mention
          defaultOpen
          trigger="/"
          inputValue={value}
          onInputValueChange={setValue}
          autoCloseOnEmpty={false}
        >
          <MentionInput value={value} onChange={() => {}} />
          <MentionContent dockedOnMobile={docked}>
            <MentionItem
              value="shortcut"
              disabled={loading}
              onMentionPrepare={(request) => {
                signal = request.signal;
                setLoading(true);
                return body;
              }}
            >
              <svg>
                <path data-testid="shortcut-icon" />
              </svg>
              Review
            </MentionItem>
          </MentionContent>
        </Mention>
      );
    }
    await host.render(<Composer />);
    const composer = composerIn(host.container());
    const input = composer.element;
    composer.focus();
    composer.setSelectionRange(7, 7);
    await act(() => vi.advanceTimersByTime(0));
    const icon = document.querySelector('[data-testid="shortcut-icon"]')!;
    const down = new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 });
    Object.defineProperty(down, 'pointerType', { value: 'touch' });
    await act(() => icon.dispatchEvent(down));
    // WebKit blurs before click, then exposes a transient zero caret to the
    // focus handler even though the saved insertion point is still at the end.
    act(() => input.blur());
    const focus = input.focus.bind(input);
    vi.spyOn(input, 'focus').mockImplementation(() => {
      composer.setSelectionRange(0, 0);
      focus();
    });
    await act(async () => icon.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(signal).toBeDefined();
    expect(signal?.aborted).toBe(false);
    expect(composer.value).toBe('/review');
    expect(input.getAttribute('aria-expanded')).toBe('true');
    if (outcome === 'dismiss') {
      await act(() =>
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      );
      expect(signal?.aborted).toBe(true);
    }
    await act(async () =>
      finish(outcome === 'failure' ? null : { text: 'Review this change', mentions: [] })
    );
    if (outcome !== 'success') {
      expect(composer.value).toBe('/review');
      if (outcome === 'failure') expect(input.getAttribute('aria-expanded')).toBe('true');
      return;
    }
    expect(composer.value).toBe('Review this change');
    expect(composer.selectionStart).toBe('Review this change'.length);
    expect(input.getAttribute('aria-expanded')).toBe('false');
  });
});

describe('Mention surface reduced-motion', () => {
  const host = setupMobileMentionRoot();

  it('guards docked mobile surface rise animation under prefers-reduced-motion: no-preference', async () => {
    await host.render(
      <Mention defaultOpen trigger="/" inputValue="/review" autoCloseOnEmpty={false}>
        <MentionInput value="/review" onChange={() => {}} />
        <MentionContent dockedOnMobile>
          <MentionItem value="shortcut">Review</MentionItem>
        </MentionContent>
      </Mention>
    );
    await act(() => vi.advanceTimersByTime(0));

    const surface = document.querySelector('[role="listbox"]');
    expect(surface).not.toBeNull();
    expect(surface!.getAttribute('data-slot')).toBeNull();
    const surfaceClasses = [...surface!.classList];
    expect(surfaceClasses).toEqual(
      expect.arrayContaining(classesFor(referenceMobileMotion.guarded))
    );
    for (const className of classesFor(referenceMobileMotion.unconditionalRise)) {
      expect(surfaceClasses).not.toContain(className);
    }
  });

  it('omits spatial CSS rise and transform motion on desktop surface under prefers-reduced-motion: reduce', async () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('prefers-reduced-motion: reduce'),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }));
    try {
      await host.render(
        <Mention defaultOpen trigger="/" inputValue="/review" autoCloseOnEmpty={false}>
          <MentionInput value="/review" onChange={() => {}} />
          <MentionContent dockedOnMobile={false}>
            <MentionItem value="shortcut">Review</MentionItem>
          </MentionContent>
        </Mention>
      );
      await act(() => vi.advanceTimersByTime(0));

      const positioner = document.querySelector('[role="listbox"]');
      const surface = document.querySelector<HTMLElement>('[data-slot="mention-surface"]');
      expect(positioner?.getAttribute('data-slot')).toBe('mention-content');
      expect(surface).not.toBeNull();
      for (const className of classesFor(referenceMobileMotion.unconditionalRise)) {
        expect([...positioner!.classList]).not.toContain(className);
        expect([...surface!.classList]).not.toContain(className);
      }
      expect(surface!.style.transform).toBe('');
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });
});
