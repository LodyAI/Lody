// @vitest-environment jsdom

import { act, createElement } from 'react';
import type { ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const routerState = vi.hoisted(() => ({
  workspaceName: 'acme',
  navigateProps: null as Record<string, unknown> | null,
}));
const originalUserAgent = window.navigator.userAgent;
const originalInnerWidth = window.innerWidth;

vi.mock('@tanstack/react-router', () => ({
  createLazyFileRoute: () => (options: { component: () => ReactNode }) => ({
    ...options,
    useParams: () => routerState,
  }),
  Navigate: (props: Record<string, unknown>) => {
    routerState.navigateProps = props;
    return createElement('p', null, `redirect:${String(props.to)}`);
  },
}));

vi.mock('../src/components/settings/keyboard-shortcuts-setting', () => ({
  KeyboardShortcutsSetting: () => createElement('p', null, 'keyboard-shortcuts-setting'),
}));

import { KeyboardShortcutsSettingsRoute } from '../src/routes/$workspaceName/_auth/settings/keyboard-shortcuts.lazy';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('KeyboardShortcutsSettingsRoute', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    // The mobile route requires a mobile identity: a narrow desktop-class
    // window keeps the desktop renderer instead.
    Object.defineProperty(window.navigator, 'userAgent', {
      configurable: true,
      value:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
    });
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      value: 390,
    });
    routerState.navigateProps = null;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    Object.defineProperty(window.navigator, 'userAgent', {
      configurable: true,
      value: originalUserAgent,
    });
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      value: originalInnerWidth,
    });
  });

  it('redirects the mobile settings route back to the category list', () => {
    act(() => root.render(createElement(KeyboardShortcutsSettingsRoute)));

    expect(container.textContent).toBe('redirect:/$workspaceName/settings');
    expect(routerState.navigateProps).toEqual({
      to: '/$workspaceName/settings',
      params: { workspaceName: 'acme' },
      search: expect.any(Function),
      replace: true,
    });
  });

  it('renders the shortcut editor on a narrow desktop-class window', () => {
    Object.defineProperty(window.navigator, 'userAgent', {
      configurable: true,
      value: originalUserAgent,
    });

    act(() => root.render(createElement(KeyboardShortcutsSettingsRoute)));

    expect(container.textContent).toBe('keyboard-shortcuts-setting');
    expect(routerState.navigateProps).toBeNull();
  });
});

describe('KeyboardShortcutsSetting session range and row interactions', () => {
  let root: Root;
  let container: HTMLDivElement;
  let RealKeyboardShortcutsSetting: typeof import('../src/components/settings/keyboard-shortcuts-setting').KeyboardShortcutsSetting;
  let commandRegistry: typeof import('../src/lib/commands').commands;

  beforeAll(async () => {
    const [{ initI18n }, { commands }, { KeyboardShortcutsSetting }] = await Promise.all([
      import('../src/i18n'),
      import('../src/lib/commands'),
      vi.importActual<typeof import('../src/components/settings/keyboard-shortcuts-setting')>(
        '../src/components/settings/keyboard-shortcuts-setting'
      ),
    ]);
    await initI18n('en');
    commandRegistry = commands;
    RealKeyboardShortcutsSetting = KeyboardShortcutsSetting;
  }, 15_000);

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    commandRegistry.resetAllUserKeybindings();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    commandRegistry.resetAllUserKeybindings();
  });

  const registerSessionRangeCommands = () =>
    Array.from({ length: 9 }, (_, index) => {
      const slot = index + 1;
      return commandRegistry.register({
        id: `session.switchToVisible${slot}`,
        title: `Switch to Session ${slot}`,
        category: 'Navigation',
        keybindings: [`Mod+${slot}`],
        run: () => {},
      });
    });

  it('collapses Switch to Session 1..9 into one full-row disclosure trigger and expands on click', async () => {
    const unregisters = registerSessionRangeCommands();
    try {
      await act(async () => root.render(createElement(RealKeyboardShortcutsSetting)));

      const trigger = container.querySelector<HTMLButtonElement>('button[aria-expanded]');
      expect(trigger).not.toBeNull();
      expect(trigger?.getAttribute('aria-expanded')).toBe('false');
      expect(trigger?.textContent).toContain('Switch to Session 1–9');
      expect(trigger?.textContent).toContain('1–9');
      expect(container.querySelector('[role="region"]')).toBeNull();

      await act(async () => trigger!.click());

      expect(trigger?.getAttribute('aria-expanded')).toBe('true');
      const regionId = trigger?.getAttribute('aria-controls');
      expect(regionId).toBeTruthy();
      const region = regionId ? document.getElementById(regionId) : null;
      expect(region).not.toBeNull();
      const childLabels = [...(region?.querySelectorAll('p') ?? [])].map((n) => n.textContent);
      expect(childLabels).toContain('Switch to Session 1');
      expect(childLabels).toContain('Switch to Session 9');

      await act(async () => trigger!.click());
      expect(trigger?.getAttribute('aria-expanded')).toBe('false');
      expect(container.querySelector('[role="region"]')).toBeNull();
    } finally {
      for (const unregister of unregisters) unregister();
    }
  });

  it('auto-expands when custom bindings exist, reports override count, and supports per-row reset', async () => {
    const unregisters = [
      ...registerSessionRangeCommands(),
      commandRegistry.register({
        id: 'sidebar.toggle',
        title: 'Toggle Sidebar',
        category: 'View',
        keybindings: ['Mod+b'],
        run: () => {},
      }),
    ];
    try {
      commandRegistry.setUserKeybindings('session.switchToVisible3', ['Alt+3']);
      commandRegistry.setUserKeybindings('session.switchToVisible9', []);
      commandRegistry.setUserKeybindings('sidebar.toggle', ['Mod+Shift+b']);

      await act(async () => root.render(createElement(RealKeyboardShortcutsSetting)));

      const trigger = container.querySelector<HTMLButtonElement>('button[aria-expanded]');
      expect(trigger?.getAttribute('aria-expanded')).toBe('true');
      expect(trigger?.textContent).toContain('2 customized');

      // Collapsing keeps the override summary visible on the single-line summary row
      // and unmounts the nested region cleanly.
      await act(async () => trigger!.click());
      expect(trigger?.getAttribute('aria-expanded')).toBe('false');
      expect(trigger?.textContent).toContain('2 customized');
      expect(container.querySelector('[role="region"]')).toBeNull();

      // Re-expand and reset the two overridden session rows individually.
      await act(async () => trigger!.click());
      const regionId = trigger?.getAttribute('aria-controls');
      const region = regionId ? document.getElementById(regionId) : null;
      const rangeResetButtons = [
        ...(region?.querySelectorAll<HTMLButtonElement>('button[aria-label="Reset to default"]') ??
          []),
      ];
      expect(rangeResetButtons).toHaveLength(2);

      await act(async () => rangeResetButtons[0]!.click());
      expect(trigger?.textContent).toContain('1 customized');
      // Unrelated customized shortcut stays intact.
      expect(commandRegistry.hasUserOverride('sidebar.toggle')).toBe(true);

      const remainingReset = region?.querySelector<HTMLButtonElement>(
        'button[aria-label="Reset to default"]'
      );
      expect(remainingReset).not.toBeNull();
      await act(async () => remainingReset!.click());

      expect(trigger?.textContent).not.toContain('customized');
      expect(trigger?.textContent).toContain('1–9');
      expect(commandRegistry.hasUserOverride('sidebar.toggle')).toBe(true);
    } finally {
      for (const unregister of unregisters) unregister();
    }
  });

  it('enters and exits recording mode cleanly on Escape without losing row structure', async () => {
    const unregister = commandRegistry.register({
      id: 'palette.toggle',
      title: 'Open Command Palette',
      category: 'View',
      keybindings: ['Mod+k'],
      run: () => {},
    });
    try {
      await act(async () => root.render(createElement(RealKeyboardShortcutsSetting)));

      const editButton = container.querySelector<HTMLButtonElement>(
        'button[title="Click to record a new shortcut"]'
      );
      expect(editButton).not.toBeNull();

      await act(async () => editButton!.click());
      expect(container.textContent).toContain('Press keys…');

      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(container.textContent).not.toContain('Press keys…');
    } finally {
      unregister();
    }
  });
});
