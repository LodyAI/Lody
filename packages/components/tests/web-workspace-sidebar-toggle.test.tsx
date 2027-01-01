// @vitest-environment jsdom
import React, { act, useLayoutEffect } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStore, Provider, useSetAtom } from 'jotai';

import {
  archiveScopeAtom,
  chatScopeAtom,
  chatsCollapsedAtom,
  githubWorktreesSectionCollapsedAtom,
  localProjectCollapseStateAtom,
  localProjectsSectionCollapseStateAtom,
  pinSectionsCollapsedAtom,
  pinSectionsHiddenAtom,
  pinnedSectionCollapsedAtom,
  repoCollapseStateAtom,
  sidebarCollapsedAtom,
  sidebarHideEmptyProjectsAtom,
  sidebarLastWidthAtom,
  sidebarOrganizeModeAtom,
  sidebarShowBranchNamesAtom,
  sidebarUpdatedBucketCollapseStateAtom,
  sidebarUpdatedShowProjectNamesAtom,
  todayPinnedAtom,
  todayPinnedTargetAtom,
} from '../src/atoms/sidebar-state';
import { botModeBetaEnabledAtom, developerModeEnabledAtom } from '../src/atoms/settings';
import { WORKSPACE_FOCUS_SCOPES } from '../src/atoms/focus-layer';
import { WebWorkspaceLayout } from '../src/components/web-workspace-layout';
import { COMPACT_NAVIGATION_CLOSE_SETTLE_MS } from '../src/components/compact-navigation-dialog';
import { compactDesktopLayoutAtom, syncCompactDesktopLayoutAtom } from '../src/atoms/layout-state';
import { useOpenToday } from '../src/components/today/use-open-today';
import {
  beginSidebarLayoutTransition,
  isSidebarLayoutTransitioning,
  resetSidebarLayoutTransitionForTests,
} from '../src/lib/sidebar-layout-transition';
import { CollapsedSidebarHistoryControls } from '../src/components/sidebar-history-controls';
import { DesktopComposerFooterStrip } from '../src/components/sessions/desktop-composer-footer-strip';
import { WorkingGrid } from '../src/ui/working-grid';

const layout = vi.hoisted(() => ({ compact: false }));
const navigations = vi.hoisted((): unknown[] => []);

vi.mock('@tanstack/react-router', () => ({
  useLocation: ({ select }: { select: (location: { pathname: string }) => string }) =>
    select({ pathname: '/workspace/chat' }),
  useNavigate: () => (options: unknown) => {
    navigations.push(options);
    return Promise.resolve();
  },
}));
vi.mock('../src/hooks/use-keyboard-navigation', () => ({ useKeyboardNavigation: () => {} }));
vi.mock('../src/inbox', () => ({
  WorkspaceInboxProvider: ({ children }: React.PropsWithChildren) => children,
  GlobalInboxIsland: () => null,
}));
vi.mock('../src/hooks/use-mobile', () => ({
  useIsCompactDesktop: () => layout.compact,
  useIsMobile: () => false,
}));
vi.mock('../src/ui/window-drag-region', () => ({ WindowDragStrip: () => null }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../src/components/loro-app-sidebar', () => ({
  LoroAppSidebar: () => (
    <div data-sidebar-identity="">
      <input defaultValue="retained draft" />
      <div data-sidebar-viewport="" />
    </div>
  ),
}));

vi.mock('../src/components/today/today-pinned-column', () => ({
  TodayPinnedColumn: () => <section data-testid="today-column" />,
}));

describe('desktop sidebar toggle', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(() => {
    if (root) flushSync(() => root?.unmount());
    root = undefined;
    container?.remove();
    container = undefined;
    layout.compact = false;
    navigations.length = 0;
    delete window.__LODY_VERTICAL_DIVISION__;
    resetSidebarLayoutTransitionForTests();
  });

  function render(node: React.ReactNode) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    flushSync(() => root?.render(node));
  }

  function columnOrder() {
    return Array.from(
      container!.querySelectorAll('[data-sidebar-identity], [data-testid="today-column"]'),
      (node) => (node.hasAttribute('data-sidebar-identity') ? 'list' : 'today')
    );
  }

  it('keeps pinned Today before the list as the desktop rail collapses and reopens the list', async () => {
    const store = createStore();
    store.set(developerModeEnabledAtom, true);
    store.set(botModeBetaEnabledAtom, true);
    store.set(todayPinnedAtom, false);
    store.set(sidebarCollapsedAtom, false);
    try {
      await act(async () =>
        render(
          <Provider store={store}>
            <WebWorkspaceLayout>
              <button>Content</button>
            </WebWorkspaceLayout>
          </Provider>
        )
      );
      const list = container!.querySelector('[data-sidebar-identity]');
      await act(async () => store.set(todayPinnedAtom, true));
      expect(columnOrder()).toEqual(['today', 'list']);
      const today = container!.querySelector('[data-testid="today-column"]');
      await act(async () => store.set(sidebarCollapsedAtom, true));
      expect(container!.querySelector('[data-testid="today-column"]')).toBe(today);
      await act(async () => store.set(sidebarCollapsedAtom, false));
      expect(columnOrder()).toEqual(['today', 'list']);
      expect(container!.querySelector('[data-testid="today-column"]')).toBe(today);
      await act(async () => store.set(todayPinnedAtom, false));
      expect(columnOrder()).toEqual(['list']);
      expect(container!.querySelector('[data-sidebar-identity]')).toBe(list);
    } finally {
      await act(async () => {
        store.set(botModeBetaEnabledAtom, false);
        store.set(developerModeEnabledAtom, false);
      });
    }
  });

  it('shows the pinned Today column beside the sidebar, never in compact navigation, even with legacy opt-outs', async () => {
    window.localStorage.setItem('lody-experimental-features-enabled', 'false');
    window.localStorage.setItem('lody-today-enabled', 'false');
    try {
      const store = createStore();
      store.set(todayPinnedAtom, true);
      store.set(sidebarCollapsedAtom, false);
      await act(async () =>
        render(
          <Provider store={store}>
            <WebWorkspaceLayout>
              <button>Content</button>
            </WebWorkspaceLayout>
          </Provider>
        )
      );
      expect(columnOrder()).toEqual(['list', 'today']);
      await act(async () => store.set(todayPinnedAtom, false));
      expect(container!.querySelector('[data-testid="today-column"]')).toBeNull();
      await act(async () => store.set(todayPinnedAtom, true));
      layout.compact = true;
      await act(async () =>
        root?.render(
          <Provider store={store}>
            <WebWorkspaceLayout>
              <button>Content</button>
            </WebWorkspaceLayout>
          </Provider>
        )
      );
      expect(container!.querySelector('[data-testid="today-column"]')).toBeNull();
    } finally {
      window.localStorage.removeItem('lody-experimental-features-enabled');
      window.localStorage.removeItem('lody-today-enabled');
    }
  });

  it('opens a Today day in the pinned column without navigating the main area', async () => {
    window.localStorage.setItem('lody-experimental-features-enabled', 'false');
    window.localStorage.setItem('lody-today-enabled', 'false');
    try {
      const store = createStore();
      store.set(todayPinnedAtom, true);
      let openToday: ReturnType<typeof useOpenToday> = () => undefined;
      function Opener() {
        openToday = useOpenToday();
        return null;
      }
      await act(async () =>
        render(
          <Provider store={store}>
            <Opener />
          </Provider>
        )
      );
      const day = { member: 'u1', date: '2026-11-19' };
      act(() => openToday({ workspaceSlug: 'acme', sameWorkspace: true, ...day }));
      expect(store.get(todayPinnedTargetAtom)).toEqual(day);
      expect(navigations).toEqual([]);

      // Another workspace's day, or no room for the column: the Today page opens.
      store.set(todayPinnedTargetAtom, null);
      act(() => openToday({ workspaceSlug: 'other', sameWorkspace: false, ...day }));
      layout.compact = true;
      await act(async () =>
        root?.render(
          <Provider store={store}>
            <Opener />
          </Provider>
        )
      );
      act(() => openToday({ workspaceSlug: 'acme', sameWorkspace: true }));
      expect(store.get(todayPinnedTargetAtom)).toBeNull();
      expect(navigations).toEqual([
        { to: '/$workspaceName/today', params: { workspaceName: 'other' }, search: day },
        { to: '/$workspaceName/today', params: { workspaceName: 'acme' }, search: {} },
      ]);
    } finally {
      window.localStorage.removeItem('lody-experimental-features-enabled');
      window.localStorage.removeItem('lody-today-enabled');
    }
  });

  it('isolates compact navigation from the background content', async () => {
    layout.compact = true;
    const store = createStore();
    store.set(compactDesktopLayoutAtom, true);
    store.set(sidebarCollapsedAtom, false);
    await act(async () =>
      render(
        <Provider store={store}>
          <WebWorkspaceLayout>
            <button>Machine</button>
          </WebWorkspaceLayout>
        </Provider>
      )
    );
    const content = container!.querySelector(
      `[data-focus-scope="${WORKSPACE_FOCUS_SCOPES.content}"]`
    )!;
    expect(content.hasAttribute('inert')).toBe(true);
    expect(document.querySelector('[role="dialog"][aria-modal="true"]')).not.toBeNull();
    await act(async () => store.set(sidebarCollapsedAtom, true));
    expect(content.hasAttribute('inert')).toBe(false);
  });

  it('closes compact navigation on Escape, persists collapse and restores the opener twice', async () => {
    layout.compact = true;
    const store = createStore();
    store.set(compactDesktopLayoutAtom, true);
    store.set(sidebarCollapsedAtom, true);
    await act(async () =>
      render(
        <Provider store={store}>
          <WebWorkspaceLayout>
            <button onClick={() => store.set(sidebarCollapsedAtom, false)}>
              Show navigation sidebar
            </button>
          </WebWorkspaceLayout>
        </Provider>
      )
    );
    const opener = container!.querySelector('button')!;
    for (let repeat = 0; repeat < 2; repeat += 1) {
      await act(async () => {
        opener.focus();
        opener.click();
      });
      const dialog = document.querySelector<HTMLElement>('[role="dialog"][data-state="open"]')!;
      expect(dialog).not.toBeNull();
      await act(async () => {
        dialog.querySelector('input')!.focus();
        document.activeElement!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
        );
      });
      expect(store.get(sidebarCollapsedAtom)).toBe(true);
      expect(document.activeElement).toBe(opener);
    }
  });

  it('releases background isolation when compact navigation becomes a desktop column', async () => {
    layout.compact = true;
    const store = createStore();
    store.set(compactDesktopLayoutAtom, true);
    store.set(sidebarCollapsedAtom, false);
    const node = (
      <Provider store={store}>
        <WebWorkspaceLayout>
          <button>Machine</button>
        </WebWorkspaceLayout>
      </Provider>
    );
    await act(async () => render(node));
    layout.compact = false;
    await act(async () =>
      root!.render(
        <Provider store={store}>
          <WebWorkspaceLayout>
            <button>Machine</button>
          </WebWorkspaceLayout>
        </Provider>
      )
    );
    const content = container!.querySelector(
      `[data-focus-scope="${WORKSPACE_FOCUS_SCOPES.content}"]`
    )!;
    expect(content.hasAttribute('inert')).toBe(false);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(container!.querySelector('[data-sidebar-identity]')).not.toBeNull();
    expect(store.get(sidebarCollapsedAtom)).toBe(false);
  });

  it('mounts a narrow window with its navigation closed and the content usable', async () => {
    layout.compact = true;
    const store = createStore();
    // The persisted preference is an open sidebar, as on a wide window before it narrowed.
    store.set(sidebarCollapsedAtom, false);
    // MainLayout's bridge syncs the viewport into atom state in a layout effect, one
    // commit after the layout first renders.
    function CompactBridge() {
      const sync = useSetAtom(syncCompactDesktopLayoutAtom);
      useLayoutEffect(() => sync(true), [sync]);
      return null;
    }
    const mounted: string[] = [];
    const observer = new MutationObserver(() => {
      if (document.querySelector('[role="dialog"]')) mounted.push('dialog');
    });
    observer.observe(document.body, { childList: true, subtree: true });
    try {
      await act(async () =>
        render(
          <Provider store={store}>
            <WebWorkspaceLayout>
              <button>Machine</button>
            </WebWorkspaceLayout>
            <CompactBridge />
          </Provider>
        )
      );
    } finally {
      observer.disconnect();
    }
    // Mounting open and closing before the opening frame is the exit that never ends.
    expect(mounted).toEqual([]);
    const content = container!.querySelector(
      `[data-focus-scope="${WORKSPACE_FOCUS_SCOPES.content}"]`
    )!;
    expect(content.hasAttribute('inert')).toBe(false);
    expect(store.get(sidebarCollapsedAtom)).toBe(false);
  });

  it('finishes a compact navigation close whose exit transition never ends', async () => {
    layout.compact = true;
    const store = createStore();
    store.set(compactDesktopLayoutAtom, true);
    store.set(sidebarCollapsedAtom, false);
    await act(async () =>
      render(
        <Provider store={store}>
          <WebWorkspaceLayout>
            <button>Machine</button>
          </WebWorkspaceLayout>
        </Provider>
      )
    );
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    // A browser that reports an exit animation which never finishes, as Base UI sees a
    // close that began before the opening frame.
    const disabled = Object.getOwnPropertyDescriptor(globalThis, 'BASE_UI_ANIMATIONS_DISABLED');
    const getAnimations = Element.prototype.getAnimations;
    Object.assign(globalThis, { BASE_UI_ANIMATIONS_DISABLED: false });
    Element.prototype.getAnimations = () =>
      [{ finished: new Promise(() => {}), pending: false, playState: 'running' }] as never;
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'],
    });
    try {
      await act(async () => store.set(sidebarCollapsedAtom, true));
      await act(async () => vi.advanceTimersByTime(100));
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
      await act(async () => vi.advanceTimersByTime(COMPACT_NAVIGATION_CLOSE_SETTLE_MS));
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.querySelector('[inert]')).toBeNull();
    } finally {
      vi.useRealTimers();
      Element.prototype.getAnimations = getAnimations;
      if (disabled) Object.defineProperty(globalThis, 'BASE_UI_ANIMATIONS_DISABLED', disabled);
    }
  });

  it('retains the same sidebar DOM and scroll state across collapse and expand', () => {
    const store = createStore();
    store.set(sidebarCollapsedAtom, false);
    render(
      <Provider store={store}>
        <WebWorkspaceLayout>
          <div data-content="" />
        </WebWorkspaceLayout>
      </Provider>
    );

    const sidebar = container!.querySelector<HTMLElement>('[data-sidebar-identity]')!;
    const wrapper = sidebar.parentElement!;
    const viewport = sidebar.querySelector<HTMLElement>('[data-sidebar-viewport]')!;
    const input = sidebar.querySelector<HTMLInputElement>('input')!;
    viewport.scrollTop = 173;
    input.value = 'unsaved filter';
    input.focus();

    flushSync(() => store.set(sidebarCollapsedAtom, true));
    expect(container!.querySelector('[data-sidebar-identity]')).toBe(sidebar);
    expect(wrapper.getAttribute('aria-hidden')).toBe('true');
    expect(wrapper.hasAttribute('inert')).toBe(true);
    expect(document.activeElement).toBe(
      container!.querySelector(`[data-focus-scope="${WORKSPACE_FOCUS_SCOPES.content}"]`)
    );

    flushSync(() => store.set(sidebarCollapsedAtom, false));
    expect(container!.querySelector('[data-sidebar-identity]')).toBe(sidebar);
    expect(wrapper.getAttribute('aria-hidden')).toBe('false');
    expect(wrapper.hasAttribute('inert')).toBe(false);
    expect(viewport.scrollTop).toBe(173);
    expect(input.value).toBe('unsaved filter');
  });

  it('keeps workspace panes on opposite sides of a changing fold without saving its width', async () => {
    const store = createStore();
    store.set(sidebarCollapsedAtom, false);
    store.set(sidebarLastWidthAtom, 300);
    await act(async () =>
      render(
        <Provider store={store}>
          <WebWorkspaceLayout>
            <div data-content="" />
          </WebWorkspaceLayout>
        </Provider>
      )
    );
    const sidebar = container!.querySelector<HTMLElement>('[data-sidebar-identity]')!;
    const wrapper = sidebar.parentElement!;
    const content = container!.querySelector<HTMLElement>(
      `[data-focus-scope="${WORKSPACE_FOCUS_SCOPES.content}"]`
    )!;
    await act(async () => {
      window.__LODY_VERTICAL_DIVISION__ = { left: 455.5, width: 40, viewportWidth: 867 };
      window.dispatchEvent(new Event('lody:division-change'));
    });
    expect(wrapper.style.width).toBe('455.5px');
    expect(wrapper.style.marginRight).toBe('40px');
    expect(store.get(sidebarLastWidthAtom)).toBe(300);
    await act(async () => store.set(sidebarCollapsedAtom, true));
    expect(wrapper.style.marginRight).toBe('-455.5px');
    expect(content.style.marginLeft).toBe('495.5px');
    await act(async () => {
      window.__LODY_VERTICAL_DIVISION__ = null;
      window.dispatchEvent(new Event('lody:division-change'));
    });
    expect(wrapper.style.width).toBe('');
    expect(content.style.marginLeft).toBe('');
    expect(container!.querySelector('[data-sidebar-identity]')).toBe(sidebar);
  });

  it('persists sidebar collapse and filter state without live-syncing across renderers', async () => {
    const store = createStore();
    const unsubs = [
      store.sub(sidebarCollapsedAtom, () => {}),
      store.sub(sidebarLastWidthAtom, () => {}),
      store.sub(todayPinnedAtom, () => {}),
      store.sub(chatScopeAtom, () => {}),
      store.sub(archiveScopeAtom, () => {}),
      store.sub(sidebarOrganizeModeAtom, () => {}),
      store.sub(sidebarUpdatedShowProjectNamesAtom, () => {}),
      store.sub(sidebarShowBranchNamesAtom, () => {}),
      store.sub(sidebarHideEmptyProjectsAtom, () => {}),
      store.sub(repoCollapseStateAtom, () => {}),
      store.sub(chatsCollapsedAtom, () => {}),
      store.sub(pinnedSectionCollapsedAtom, () => {}),
      store.sub(pinSectionsCollapsedAtom, () => {}),
      store.sub(pinSectionsHiddenAtom, () => {}),
      store.sub(localProjectCollapseStateAtom, () => {}),
      store.sub(localProjectsSectionCollapseStateAtom, () => {}),
      store.sub(githubWorktreesSectionCollapsedAtom, () => {}),
      store.sub(sidebarUpdatedBucketCollapseStateAtom, () => {}),
    ];

    try {
      store.set(sidebarCollapsedAtom, false);
      store.set(sidebarLastWidthAtom, 320);
      store.set(todayPinnedAtom, false);
      store.set(chatScopeAtom, 'team');
      store.set(archiveScopeAtom, 'team');
      store.set(sidebarOrganizeModeAtom, 'workspace');
      store.set(sidebarUpdatedShowProjectNamesAtom, true);
      store.set(sidebarShowBranchNamesAtom, false);
      store.set(sidebarHideEmptyProjectsAtom, true);
      store.set(repoCollapseStateAtom, { 'org/repo': false });
      store.set(chatsCollapsedAtom, false);
      store.set(pinnedSectionCollapsedAtom, false);
      store.set(pinSectionsCollapsedAtom, { sec1: false });
      store.set(pinSectionsHiddenAtom, { sec1: false });
      store.set(localProjectCollapseStateAtom, { 'm1:p1': false });
      store.set(localProjectsSectionCollapseStateAtom, { m1: false });
      store.set(githubWorktreesSectionCollapsedAtom, false);
      store.set(sidebarUpdatedBucketCollapseStateAtom, { all: false });

      await act(async () =>
        render(
          <Provider store={store}>
            <WebWorkspaceLayout>
              <div data-content="" />
            </WebWorkspaceLayout>
          </Provider>
        )
      );

      const sidebar = container!.querySelector<HTMLElement>('[data-sidebar-identity]')!;
      expect(sidebar.parentElement!.getAttribute('aria-hidden')).toBe('false');

      const peerWrites: Array<[string, unknown]> = [
        ['lody-sidebar-collapsed', true],
        ['lody-sidebar-last-width', 260],
        ['lody-today-pinned', true],
        ['lody-sidebar-chat-scope', 'my'],
        ['lody-archive-scope', 'my'],
        ['lody-sidebar-organize-mode', 'status'],
        ['lody-sidebar-updated-show-project-names', false],
        ['lody-sidebar-show-branch-names', true],
        ['lody-sidebar-hide-empty-projects', false],
        ['lody-sidebar-repo-collapse', { 'org/repo': true }],
        ['lody-sidebar-chats-collapsed', true],
        ['lody-sidebar-pinned-section-collapsed', true],
        ['lody-sidebar-pin-sections-collapsed', { sec1: true }],
        ['lody-sidebar-pin-sections-hidden', { sec1: true }],
        ['lody-sidebar-local-project-collapse', { 'm1:p1': true }],
        ['lody-sidebar-local-projects-section-collapse', { m1: true }],
        ['lody-sidebar-github-worktrees-section-collapsed', true],
        ['lody-sidebar-updated-bucket-collapse', { all: true }],
      ];

      await act(async () => {
        for (const [key, value] of peerWrites) {
          const encoded = JSON.stringify(value);
          window.localStorage.setItem(key, encoded);
          window.dispatchEvent(
            new StorageEvent('storage', {
              key,
              newValue: encoded,
              storageArea: window.localStorage,
            })
          );
        }
      });
      expect(sidebar.parentElement!.getAttribute('aria-hidden')).toBe('false');
      expect(store.get(sidebarCollapsedAtom)).toBe(false);
      expect(store.get(sidebarLastWidthAtom)).toBe(320);
      expect(store.get(todayPinnedAtom)).toBe(false);
      expect(store.get(chatScopeAtom)).toBe('team');
      expect(store.get(archiveScopeAtom)).toBe('team');
      expect(store.get(sidebarOrganizeModeAtom)).toBe('workspace');
      expect(store.get(sidebarUpdatedShowProjectNamesAtom)).toBe(true);
      expect(store.get(sidebarShowBranchNamesAtom)).toBe(false);
      expect(store.get(sidebarHideEmptyProjectsAtom)).toBe(true);
      expect(store.get(repoCollapseStateAtom)).toEqual({ 'org/repo': false });
      expect(store.get(chatsCollapsedAtom)).toBe(false);
      expect(store.get(pinnedSectionCollapsedAtom)).toBe(false);
      expect(store.get(pinSectionsCollapsedAtom)).toEqual({ sec1: false });
      expect(store.get(pinSectionsHiddenAtom)).toEqual({ sec1: false });
      expect(store.get(localProjectCollapseStateAtom)).toEqual({ 'm1:p1': false });
      expect(store.get(localProjectsSectionCollapseStateAtom)).toEqual({ m1: false });
      expect(store.get(githubWorktreesSectionCollapsedAtom)).toBe(false);
      expect(store.get(sidebarUpdatedBucketCollapseStateAtom)).toEqual({ all: false });
      const freshStore = createStore();
      const freshUnsubs = [
        freshStore.sub(sidebarCollapsedAtom, () => {}),
        freshStore.sub(chatScopeAtom, () => {}),
        freshStore.sub(sidebarOrganizeModeAtom, () => {}),
        freshStore.sub(repoCollapseStateAtom, () => {}),
        freshStore.sub(chatsCollapsedAtom, () => {}),
        freshStore.sub(sidebarShowBranchNamesAtom, () => {}),
      ];
      try {
        expect(freshStore.get(sidebarCollapsedAtom)).toBe(true);
        expect(freshStore.get(chatScopeAtom)).toBe('my');
        expect(freshStore.get(sidebarOrganizeModeAtom)).toBe('status');
        expect(freshStore.get(repoCollapseStateAtom)).toEqual({ 'org/repo': true });
        expect(freshStore.get(chatsCollapsedAtom)).toBe(true);
        expect(freshStore.get(sidebarShowBranchNamesAtom)).toBe(true);
      } finally {
        for (const unsub of freshUnsubs) unsub();
      }
    } finally {
      for (const unsub of unsubs) unsub();
    }
  });

  it('keeps sidebar marginRight and transform synchronized across repeated expand and collapse cycles', async () => {
    const store = createStore();
    store.set(sidebarLastWidthAtom, 300);
    store.set(sidebarCollapsedAtom, true);
    render(
      <Provider store={store}>
        <WebWorkspaceLayout>
          <div data-content="" />
        </WebWorkspaceLayout>
      </Provider>
    );

    const wrapper =
      container!.querySelector<HTMLElement>('[data-sidebar-identity]')!.parentElement!;
    const dispatchTransformEvent = (
      type: 'transitionstart' | 'transitionend' | 'transitioncancel'
    ) => {
      const event = new Event(type, { bubbles: true });
      Object.defineProperty(event, 'propertyName', { value: 'transform' });
      wrapper.dispatchEvent(event);
    };

    expect(wrapper.style.marginRight).toBe('-300px');
    expect(wrapper.style.transform).toBe('translateX(-300px)');
    expect(wrapper.style.transitionProperty).toBe('transform');

    // Expand → settle → collapse → settle (repeated twice, matching the reported desktop toggle cycle).
    for (let cycle = 0; cycle < 2; cycle += 1) {
      flushSync(() => store.set(sidebarCollapsedAtom, false));
      dispatchTransformEvent('transitionstart');
      expect(wrapper.style.marginRight).toBe('0px');
      expect(wrapper.style.transform).toBe('translateX(0px)');
      expect(isSidebarLayoutTransitioning()).toBe(true);
      dispatchTransformEvent('transitionend');
      expect(isSidebarLayoutTransitioning()).toBe(false);

      flushSync(() => store.set(sidebarCollapsedAtom, true));
      dispatchTransformEvent('transitionstart');
      expect(wrapper.style.marginRight).toBe('-300px');
      expect(wrapper.style.transform).toBe('translateX(-300px)');
      expect(isSidebarLayoutTransitioning()).toBe(true);
      dispatchTransformEvent('transitionend');
      expect(wrapper.style.marginRight).toBe('-300px');
      expect(wrapper.style.transform).toBe('translateX(-300px)');
      expect(isSidebarLayoutTransitioning()).toBe(false);
    }

    // Mid-transition cancellation while opening still lands on the collapsed footprint.
    flushSync(() => store.set(sidebarCollapsedAtom, false));
    dispatchTransformEvent('transitionstart');
    expect(isSidebarLayoutTransitioning()).toBe(true);
    flushSync(() => store.set(sidebarCollapsedAtom, true));
    dispatchTransformEvent('transitioncancel');
    expect(wrapper.style.marginRight).toBe('-300px');
    expect(wrapper.style.transform).toBe('translateX(-300px)');
    expect(isSidebarLayoutTransitioning()).toBe(false);

    // Same invariant holds with the desktop Bot navigation rail active.
    await act(async () => {
      store.set(developerModeEnabledAtom, true);
      store.set(botModeBetaEnabledAtom, true);
    });
    try {
      await act(async () => store.set(sidebarCollapsedAtom, false));
      expect(wrapper.style.marginRight).toBe('0px');
      expect(wrapper.style.transform).toBe('translateX(0px)');
      await act(async () => store.set(sidebarCollapsedAtom, true));
      expect(wrapper.style.marginRight).toBe('-300px');
      expect(wrapper.style.transform).toBe('translateX(-300px)');
    } finally {
      await act(async () => {
        store.set(botModeBetaEnabledAtom, false);
        store.set(developerModeEnabledAtom, false);
      });
    }
  });

  it('signals sidebar layout transition on transform events, pauses WorkingGrid animations, and clears on unmount', () => {
    const store = createStore();
    store.set(sidebarCollapsedAtom, false);

    const gridAnims: Array<{ cancelled: boolean }> = [];
    const nonGridAnims: Array<{ cancelled: boolean }> = [];
    const originalAnimate = Element.prototype.animate;
    const originalIO = globalThis.IntersectionObserver;
    let ioCallback: IntersectionObserverCallback | null = null;

    Element.prototype.animate = function (this: Element) {
      const record = { cancelled: false };
      if (this.closest('[data-working-grid]')) {
        gridAnims.push(record);
      } else {
        nonGridAnims.push(record);
      }
      return {
        cancel() {
          record.cancelled = true;
        },
        finished: Promise.resolve(),
        startTime: 0,
      } as unknown as Animation;
    };
    globalThis.IntersectionObserver = class {
      constructor(cb: IntersectionObserverCallback) {
        ioCallback = cb;
      }
      observe(target: Element) {
        ioCallback?.([{ target, isIntersecting: true } as IntersectionObserverEntry], this);
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof IntersectionObserver;

    const originalRaf = globalThis.requestAnimationFrame;
    const originalCancelRaf = globalThis.cancelAnimationFrame;
    let queuedFrame: FrameRequestCallback | null = null;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      queuedFrame = cb;
      return 1;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = (() => {
      queuedFrame = null;
    }) as typeof cancelAnimationFrame;

    try {
      render(
        <Provider store={store}>
          <WebWorkspaceLayout>
            <WorkingGrid />
          </WebWorkspaceLayout>
        </Provider>
      );

      expect(isSidebarLayoutTransitioning()).toBe(false);
      expect(gridAnims.length).toBeGreaterThan(0);
      expect(gridAnims.every((anim) => !anim.cancelled)).toBe(true);

      const sidebar = container!.querySelector<HTMLElement>('[data-sidebar-identity]')!;
      const wrapper = sidebar.parentElement!;

      flushSync(() => store.set(sidebarCollapsedAtom, true));
      const startEvent = new Event('transitionstart', { bubbles: true });
      Object.defineProperty(startEvent, 'propertyName', { value: 'transform' });
      wrapper.dispatchEvent(startEvent);

      expect(isSidebarLayoutTransitioning()).toBe(true);
      expect(gridAnims.every((anim) => anim.cancelled)).toBe(true);
      expect(nonGridAnims).toHaveLength(0);

      const beforeResume = gridAnims.length;
      const endEvent = new Event('transitionend', { bubbles: true });
      Object.defineProperty(endEvent, 'propertyName', { value: 'transform' });
      wrapper.dispatchEvent(endEvent);
      expect(isSidebarLayoutTransitioning()).toBe(false);

      queuedFrame?.(16);
      expect(gridAnims.length).toBeGreaterThan(beforeResume);
      expect(gridAnims.slice(beforeResume).every((anim) => !anim.cancelled)).toBe(true);

      // Unmounting while a transform transition is active releases the signal immediately.
      const restartEvent = new Event('transitionstart', { bubbles: true });
      Object.defineProperty(restartEvent, 'propertyName', { value: 'transform' });
      wrapper.dispatchEvent(restartEvent);
      expect(isSidebarLayoutTransitioning()).toBe(true);
      flushSync(() => root?.unmount());
      root = undefined;
      expect(isSidebarLayoutTransitioning()).toBe(false);
    } finally {
      Element.prototype.animate = originalAnimate;
      globalThis.IntersectionObserver = originalIO;
      globalThis.requestAnimationFrame = originalRaf;
      globalThis.cancelAnimationFrame = originalCancelRaf;
    }
  });

  it('defers composer footer budget measurements during sidebar transition without re-rendering the enclosing page', () => {
    const store = createStore();
    store.set(todayPinnedAtom, false);
    store.set(sidebarCollapsedAtom, false);

    let resizeCallback: ResizeObserverCallback | null = null;
    const originalRO = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    let pageRenders = 0;
    const observedWidths: number[] = [];

    function MockPage() {
      pageRenders += 1;
      return (
        <div>
          <CollapsedSidebarHistoryControls />
          <DesktopComposerFooterStrip
            enabled
            rowStyle={false}
            controlsStyle={false}
            controls={<span>Run Config</span>}
            renderUsage={(budget) => {
              if (budget) observedWidths.push(budget.containerWidth);
              return <span data-budget-width={budget?.containerWidth ?? 0} />;
            }}
          />
        </div>
      );
    }

    try {
      render(
        <Provider store={store}>
          <MockPage />
        </Provider>
      );

      expect(pageRenders).toBe(1);
      expect(container!.querySelector('button[aria-label="commands.sidebar.toggle"]')).toBeNull();

      // Toggling sidebar visibility updates the leaf controls without re-rendering MockPage.
      flushSync(() => store.set(sidebarCollapsedAtom, true));
      expect(pageRenders).toBe(1);
      expect(
        container!.querySelector('button[aria-label="commands.sidebar.toggle"]')
      ).not.toBeNull();

      // During a sidebar transition, intermediate ResizeObserver frames do not trigger state commits.
      const rowEl = container!.querySelector<HTMLElement>('[data-budget-width]')!.parentElement!;
      let liveWidth = 900;
      rowEl.getBoundingClientRect = () =>
        ({
          width: liveWidth,
          height: 32,
          top: 0,
          left: 0,
          right: liveWidth,
          bottom: 32,
        }) as DOMRect;

      const finishTransition = beginSidebarLayoutTransition(0);
      const countBefore = observedWidths.length;
      for (const stepWidth of [950, 1020, 1100, 1180]) {
        liveWidth = stepWidth;
        flushSync(() => {
          resizeCallback?.(
            [{ contentRect: { width: stepWidth } } as ResizeObserverEntry],
            {} as ResizeObserver
          );
        });
      }
      expect(observedWidths.length).toBe(countBefore);
      expect(pageRenders).toBe(1);

      // Completing the transition performs one final measurement without re-rendering MockPage.
      flushSync(() => finishTransition());
      expect(observedWidths.at(-1)).toBe(1180);
      expect(pageRenders).toBe(1);
    } finally {
      globalThis.ResizeObserver = originalRO;
    }
  });
});
