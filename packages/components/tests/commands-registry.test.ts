import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { commands } from '../src/lib/commands/registry';
import { __resetPlatformCacheForTests } from '../src/lib/commands/platform';
import {
  enterPreviewFocus,
  exitPreviewFocus,
  isPreviewFocusCaptured,
  leavePreviewFocus,
  resetPreviewFocusCaptureForTest,
} from '../src/lib/commands/preview-focus-capture';

function ev(init: Partial<KeyboardEventInit> & { key: string }): KeyboardEvent {
  let prevented = false;
  const e = {
    key: init.key,
    isComposing: init.isComposing ?? false,
    ctrlKey: init.ctrlKey ?? false,
    metaKey: init.metaKey ?? false,
    altKey: init.altKey ?? false,
    shiftKey: init.shiftKey ?? false,
    get defaultPrevented() {
      return prevented;
    },
    preventDefault() {
      prevented = true;
    },
  };
  return e as unknown as KeyboardEvent;
}

beforeEach(() => {
  __resetPlatformCacheForTests();
  // Force non-mac default to keep Mod = Ctrl in tests.
  vi.stubGlobal('navigator', { platform: 'Linux x86_64', userAgent: '' });
});

afterEach(() => {
  resetPreviewFocusCaptureForTest();
  commands.setShortcutAnalyticsHandler(null);
  for (const cmd of commands.list()) commands.unregister(cmd.id);
  vi.unstubAllGlobals();
  __resetPlatformCacheForTests();
});

describe('CommandRegistry keydown dispatch', () => {
  it('workspace command events follow dispatch policy and end on workspace close', () => {
    const workspace = new AbortController();
    const events: string[] = [];
    let visible = false;
    commands.onInvoked((id) => events.push(id), workspace.signal);
    commands.register({
      id: 'toggle',
      title: 'Toggle',
      keybindings: ['Mod+b'],
      when: () => visible,
      run() {},
    });
    try {
      commands.execute('toggle');
      commands.dispatchKeybinding('Mod+b', ev({ key: 'b', ctrlKey: true }));
      visible = true;
      commands.execute('toggle');
      commands.dispatchKeybinding('Mod+b', ev({ key: 'b', ctrlKey: true }));
    } finally {
      workspace.abort();
    }
    commands.execute('toggle');
    expect(events).toEqual(['toggle', 'toggle']);
  });
  it('most-recently-registered binding wins on collision', () => {
    const earlier = vi.fn();
    const later = vi.fn();
    commands.register({ id: 'a', title: 'A', keybindings: ['Mod+b'], run: earlier });
    commands.register({ id: 'b', title: 'B', keybindings: ['Mod+b'], run: later });
    commands.dispatchKeybinding('Mod+b', ev({ key: 'b', ctrlKey: true }));
    expect(later).toHaveBeenCalledOnce();
    expect(earlier).not.toHaveBeenCalled();
  });

  it('treats Mod and explicit Control as the same collision on non-macOS', () => {
    const earlier = vi.fn();
    const later = vi.fn();
    commands.register({ id: 'a', title: 'A', keybindings: ['Mod+b'], run: earlier });
    commands.register({ id: 'b', title: 'B', keybindings: ['Control+b'], run: later });

    commands.dispatchKeybinding('Mod+b', ev({ key: 'b', ctrlKey: true }));

    expect(later).toHaveBeenCalledOnce();
    expect(earlier).not.toHaveBeenCalled();
  });

  it('respects runtime filter', () => {
    const run = vi.fn();
    commands.register({
      id: 'electron-only',
      title: 'X',
      keybindings: [{ key: 'Mod+b', runtimes: ['electron'] }],
      run,
    });
    commands.dispatchKeybinding('Mod+b', ev({ key: 'b', ctrlKey: true }));
    // Default runtime in tests is 'web' (no __LODY_ELECTRON__).
    expect(run).not.toHaveBeenCalled();
  });

  it('skips when defaultPrevented already', () => {
    const run = vi.fn();
    commands.register({ id: 'k', title: 'K', keybindings: ['Mod+b'], run });
    const event = ev({ key: 'b', ctrlKey: true });
    event.preventDefault();
    commands.dispatchKeybinding('Mod+b', event);
    expect(run).not.toHaveBeenCalled();
  });

  it('leaves a keydown that is still composing in an IME to the input method', () => {
    const run = vi.fn();
    commands.register({ id: 'k', title: 'K', keybindings: ['Mod+Enter'], run });
    const event = ev({ key: 'Enter', ctrlKey: true, isComposing: true });
    commands.dispatchKeybinding('Mod+Enter', event);
    expect(run).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it('skips dispatch entirely while paused (used by the rebinding capture flow)', () => {
    const run = vi.fn();
    commands.register({ id: 'k', title: 'K', keybindings: ['Mod+b'], run });

    commands.setPaused(true);
    expect(commands.isPaused()).toBe(true);
    commands.dispatchKeybinding('Mod+b', ev({ key: 'b', ctrlKey: true }));
    expect(run).not.toHaveBeenCalled();

    commands.setPaused(false);
    commands.dispatchKeybinding('Mod+b', ev({ key: 'b', ctrlKey: true }));
    expect(run).toHaveBeenCalledOnce();
  });
});

/** A stand-in for a DOM subtree. The registry only needs identity + `contains`. */
function fakeNode(children: object[] = []): Node {
  const node = {
    contains(other: Node) {
      return other === (node as unknown as Node) || children.includes(other as object);
    },
  };
  return node as unknown as Node;
}

function evIn(node: Node, init: Partial<KeyboardEventInit> & { key: string }): KeyboardEvent {
  return Object.assign(ev(init), { target: node }) as KeyboardEvent;
}

describe('CommandRegistry key scopes', () => {
  it('gives a focused text scope the key instead of the app command', () => {
    const run = vi.fn();
    commands.register({ id: 'sidebar.toggle', title: 'Toggle', keybindings: ['Mod+b'], run });
    const editor = fakeNode();
    commands.registerKeyScope({ id: 'editor', element: () => editor });

    commands.dispatchKeybinding('Mod+b', evIn(editor, { key: 'b', ctrlKey: true }));

    expect(run).not.toHaveBeenCalled();
  });

  it('leaves the suppressed event unprevented so the editor keymap still sees it', () => {
    // The whole point is handing the key over, not swallowing it. Calling
    // preventDefault here would mean bold never happens either.
    commands.register({
      id: 'sidebar.toggle',
      title: 'Toggle',
      keybindings: ['Mod+b'],
      run: () => {},
    });
    const editor = fakeNode();
    commands.registerKeyScope({ id: 'editor', element: () => editor });

    const event = evIn(editor, { key: 'b', ctrlKey: true });
    commands.dispatchKeybinding('Mod+b', event);

    expect(event.defaultPrevented).toBe(false);
  });

  it('still fires commands that opt into text input', () => {
    const run = vi.fn();
    commands.register({
      id: 'palette.toggle',
      title: 'Palette',
      keybindings: ['Mod+k'],
      allowInTextInput: true,
      run,
    });
    const editor = fakeNode();
    commands.registerKeyScope({ id: 'editor', element: () => editor });

    commands.dispatchKeybinding('Mod+k', evIn(editor, { key: 'k', ctrlKey: true }));

    expect(run).toHaveBeenCalledTimes(1);
  });

  it('does not suppress when the event happened outside the scope', () => {
    const run = vi.fn();
    commands.register({ id: 'sidebar.toggle', title: 'Toggle', keybindings: ['Mod+b'], run });
    const editor = fakeNode();
    commands.registerKeyScope({ id: 'editor', element: () => editor });

    commands.dispatchKeybinding('Mod+b', evIn(fakeNode(), { key: 'b', ctrlKey: true }));

    expect(run).toHaveBeenCalledTimes(1);
  });

  it('suppresses only the listed keys when the scope declares claims', () => {
    const bold = vi.fn();
    const other = vi.fn();
    commands.register({
      id: 'sidebar.toggle',
      title: 'Toggle',
      keybindings: ['Mod+b'],
      run: bold,
    });
    commands.register({ id: 'other', title: 'Other', keybindings: ['Mod+j'], run: other });
    const editor = fakeNode();
    commands.registerKeyScope({ id: 'editor', element: () => editor, claims: ['Mod+b'] });

    commands.dispatchKeybinding('Mod+b', evIn(editor, { key: 'b', ctrlKey: true }));
    commands.dispatchKeybinding('Mod+j', evIn(editor, { key: 'j', ctrlKey: true }));

    expect(bold).not.toHaveBeenCalled();
    expect(other).toHaveBeenCalledTimes(1);
  });

  it('applies to a rebound key, which a per-binding `when` could not', () => {
    // Scope activity is decided by where the event happened, so a user who
    // rebinds the sidebar onto another editor key is still covered.
    const run = vi.fn();
    commands.register({ id: 'sidebar.toggle', title: 'Toggle', keybindings: ['Mod+i'], run });
    const editor = fakeNode();
    commands.registerKeyScope({ id: 'editor', element: () => editor });

    commands.dispatchKeybinding('Mod+i', evIn(editor, { key: 'i', ctrlKey: true }));

    expect(run).not.toHaveBeenCalled();
  });

  it('keeps scopes out of the command list, palette and settings', () => {
    commands.registerKeyScope({ id: 'editor', element: () => fakeNode() });
    expect(commands.list()).toHaveLength(0);
  });
});

describe('preview focus capture', () => {
  it('yields allowInTextInput commands, syncs Electron IPC only for managed-iframe transitions, and separates leave from exit', () => {
    const ipcCalls: Array<[string, unknown[]]> = [];
    let pushExit: ((payload: null) => void) | null = null;
    vi.stubGlobal('window', {
      ipc: {
        invoke: vi.fn(async (channel: string, ...args: unknown[]) => {
          ipcCalls.push([channel, args]);
          return undefined;
        }),
        on: vi.fn((channel: string, listener: (payload: null) => void) => {
          if (channel === 'app.previewFocusExit') pushExit = listener;
          return () => {
            if (pushExit === listener) pushExit = null;
          };
        }),
      },
    });

    const run = vi.fn();
    commands.register({
      id: 'palette.toggle',
      title: 'Palette',
      keybindings: ['Mod+k'],
      allowInTextInput: true,
      run,
    });

    const onNativeExit = vi.fn();
    enterPreviewFocus('native-1', { source: 'native-web-contents', onExit: onNativeExit });
    expect(isPreviewFocusCaptured()).toBe(true);
    expect(ipcCalls).toEqual([]);

    const capturedEvent = ev({ key: 'k', ctrlKey: true });
    commands.dispatchKeybinding('Mod+k', capturedEvent);
    expect(run).not.toHaveBeenCalled();
    expect(capturedEvent.defaultPrevented).toBe(false);

    // leavePreviewFocus clears capture passively without calling onExit.
    leavePreviewFocus('native-1');
    expect(isPreviewFocusCaptured()).toBe(false);
    expect(onNativeExit).not.toHaveBeenCalled();

    // Managed iframe leases sync main IPC only on 0->1 and 1->0 transitions; Electron exit fires onExit.
    const onIframe1Exit = vi.fn();
    const onIframe2Exit = vi.fn();
    enterPreviewFocus('iframe-1', { source: 'managed-iframe', onExit: onIframe1Exit });
    enterPreviewFocus('iframe-2', { source: 'managed-iframe', onExit: onIframe2Exit });
    expect(ipcCalls).toEqual([['app.setPreviewShortcutPassthrough', [true]]]);

    leavePreviewFocus('iframe-1');
    expect(isPreviewFocusCaptured()).toBe(true);
    expect(ipcCalls).toEqual([['app.setPreviewShortcutPassthrough', [true]]]);
    expect(onIframe1Exit).not.toHaveBeenCalled();

    expect(pushExit).not.toBeNull();
    pushExit!(null);
    expect(isPreviewFocusCaptured()).toBe(false);
    expect(onIframe2Exit).toHaveBeenCalledTimes(1);
    expect(ipcCalls).toEqual([
      ['app.setPreviewShortcutPassthrough', [true]],
      ['app.setPreviewShortcutPassthrough', [false]],
    ]);

    // Explicit single-lease exitPreviewFocus restores normal dispatch.
    enterPreviewFocus('iframe-1', { source: 'managed-iframe', onExit: onIframe1Exit });
    exitPreviewFocus('iframe-1');
    expect(onIframe1Exit).toHaveBeenCalledTimes(1);

    const restoredEvent = ev({ key: 'k', ctrlKey: true });
    commands.dispatchKeybinding('Mod+k', restoredEvent);
    expect(run).toHaveBeenCalledTimes(1);
    expect(restoredEvent.defaultPrevented).toBe(true);
  });
});
