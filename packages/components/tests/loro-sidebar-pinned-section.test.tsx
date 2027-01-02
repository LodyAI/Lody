// @vitest-environment jsdom

import {
  beginShellGeneration,
  endShellGeneration,
  finishShellGeneration,
} from '../src/plugins/shell-generation';
import { RoutedSurface } from '../src/plugins/shell-surfaces';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, useState } from 'react';
import { SessionRow, type SessionSummary } from '@lody/plugin-sdk/client';
import { buildStatusViewTiers } from '@lody/shared';
import { createProductionSurfaces } from '../src/plugins/surface-factory';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';

import { LoroSidebar, type LoroSidebarProps } from '../src/components/loro-sidebar';
import { buildCanonicalSidebarProjection } from '../src/components/sidebar-navigation-model';
import type { NavigationSidebarSource } from '../src/hooks/use-navigation-view';
import { WorkspaceColumns } from '../src/components/workspace-frame';
import { registerBuiltInCommands, unregisterBuiltInCommands } from '../src/lib/commands';
import {
  toStatusViewSession,
  type SidebarUpdatedItem,
} from '../src/components/sidebar-updated-session-list';
import { ForceMobileLayoutProvider } from '../src/hooks/use-mobile';
import { initI18n } from '../src/i18n';
import { moveRowIntoSection } from '../src/components/pinned-rows-dnd';
import {
  armSessionMentionDrag,
  clearSessionMentionDrag,
  getInFlightSessionMentionDragId,
} from '../src/lib/session-mention-drag';
import { endPinnedDropSettle } from '../src/lib/pinned-drop-settle';

const pinnedItem = {
  id: 'pinned-session',
  kind: 'github' as const,
  title: 'Pinned conversation',
  sectionLabel: 'loro-dev/lody',
  repoFullName: 'loro-dev/lody',
  branchName: 'fix/pinned-section',
  latestMessageAt: new Date('2026-07-14T08:00:00.000Z'),
  isPinned: true,
};

const baseProps: LoroSidebarProps = {
  workspaceName: 'Lody',
  userEmail: 'zixuan@loro.dev',
  workspaces: [{ id: 'workspace', name: 'Lody' }],
  currentWorkspaceId: 'workspace',
  repoSections: [],
  chats: [],
  pinnedItems: [pinnedItem],
  updatedSelectedItemId: null,
};

describe('LoroSidebar pinned section', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(async () => {
    await initI18n('en');
    vi.useFakeTimers();
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  });

  afterEach(() => {
    if (root) {
      flushSync(() => root?.unmount());
    }
    root = undefined;
    container?.remove();
    container = undefined;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function renderSidebar(props: Partial<LoroSidebarProps>) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    flushSync(() => {
      root?.render(<LoroSidebar {...baseProps} {...props} />);
    });
  }

  const flushFrame = async () => {
    await vi.advanceTimersByTimeAsync(40);
  };

  const menuItems = () => Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));
  const openSectionMenu = async (label: string) => {
    const header = Array.from(container!.querySelectorAll('[data-sidebar-section-header]')).find(
      (row) => row.textContent?.includes(label)
    );
    const trigger = header?.querySelector<HTMLElement>('button[aria-label="Section actions"]');
    expect(trigger, label).toBeTruthy();
    flushSync(() => {
      trigger!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      trigger!.click();
    });
    await vi.advanceTimersByTimeAsync(0);
    return menuItems();
  };

  it('marks only unread conversations in the folded section, including rows beyond the preview', async () => {
    const now = Date.parse('2026-11-20T00:00:00Z');
    vi.setSystemTime(now);
    const focus = Array.from({ length: 25 }, (_, index) => ({
      ...pinnedItem,
      isPinned: false,
      id: `focus-${index}`,
      hasUnreadMessages: index !== 5,
    }));
    const later = {
      ...pinnedItem,
      isPinned: false,
      id: 'later',
      hasUnreadMessages: true,
      snoozedUntil: now + 60_000,
    };
    const unread = new Set(
      [...focus.filter((row) => row.hasUnreadMessages), later, pinnedItem].map((row) => row.id)
    );
    renderSidebar({
      organizeMode: 'status',
      pinnedItems: [{ ...pinnedItem, hasUnreadMessages: true }],
      updatedItems: [...focus, later],
      updatedBucketsCollapsed: { focus: true },
      onToggleUpdatedBucket: () => {},
      onDropFocusItem: () => {},
      onMarkSectionRead: (ids) => ids.forEach((id) => unread.delete(id)),
      onArchiveSettled: () => {},
    });
    expect(container?.querySelector('[data-sidebar-updated-id="focus-0"]')).toBeNull();
    const items = await openSectionMenu('Focus');
    expect(items.map((item) => item.textContent)).toEqual(['Mark all as read']);
    flushSync(() => items[0]!.click());
    await flushFrame();
    expect([...unread]).toEqual(['later', pinnedItem.id]);
    const pinnedMenu = await openSectionMenu('Pinned');
    flushSync(() => pinnedMenu.find((entry) => entry.textContent === 'Mark all as read')!.click());
    await flushFrame();
    expect([...unread]).toEqual(['later']);
    const laterMenu = await openSectionMenu('Later');
    flushSync(() => laterMenu[0]!.click());
    expect(unread.size).toBe(0);
  });

  it.each([
    ['status', 'Archive conversations older than 30 days', ['old']],
    ['updated', 'Archive conversations older than 7 days', ['old', 'exactly-30', 'week']],
    [
      'workspace',
      'Archive all conversations',
      ['old', 'exactly-30', 'week', 'exactly-7', 'recent'],
    ],
  ] as const)(
    'archives only eligible Settled conversations in %s mode',
    async (organizeMode, action, expected) => {
      const now = Date.parse('2026-11-20T00:00:00Z');
      vi.setSystemTime(now);
      const day = 86_400_000;
      const settled = (id: string, days: number): SidebarUpdatedItem => ({
        ...pinnedItem,
        id,
        isPinned: false,
        title: id,
        latestMessageAt: new Date(now - 90 * day),
        settledAt: now - days * day,
      });
      const rows: SidebarUpdatedItem[] = [
        settled('old', 31),
        settled('exactly-30', 30),
        settled('week', 8),
        settled('exactly-7', 7),
        settled('recent', 1),
        { ...settled('resumed', 31), latestMessageAt: new Date(now) },
        {
          ...settled('read-only', 31),
          sharing: {
            visibility: 'team',
            access: 'read',
            canManage: false,
            machineId: null,
            localProjectId: null,
            machineName: null,
            projectName: null,
          },
        },
      ];
      const archived = new Set<string>();
      renderSidebar({
        organizeMode,
        updatedItems: rows,
        statusTiers: buildStatusViewTiers(rows.map(toStatusViewSession), now),
        updatedBucketsCollapsed: { settled: true },
        onToggleUpdatedBucket: () => {},
        onMarkSectionRead: () => {},
        onArchiveSettled: (targets) => {
          for (const target of targets) {
            expect(target.settledAt).toBe(rows.find((row) => row.id === target.id)?.settledAt);
            archived.add(target.id);
          }
        },
      });
      const items = await openSectionMenu('Settled');
      expect(items.map((item) => item.textContent)).toEqual(['Mark all as read', 'Archive']);
      expect(items[0]?.getAttribute('aria-disabled')).toBe('true');
      flushSync(() => {
        items[1]!.focus();
        items[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      });
      await flushFrame();
      const archiveOptions = menuItems().filter((item) => item.textContent?.startsWith('Archive '));
      expect(archiveOptions.map((item) => item.textContent)).toEqual([
        'Archive conversations older than 30 days',
        'Archive conversations older than 7 days',
        'Archive all conversations',
      ]);
      flushSync(() => archiveOptions.find((item) => item.textContent === action)!.click());
      expect(archived).toEqual(new Set(expected));
    }
  );

  it('keeps plugin navigation alongside a selected view and restores native sessions on disable', () => {
    const controller = new AbortController();
    const entry = {
      workspaceId: 'workspace',
      digest: 'test',
      sourceKey: 'local',
      pluginId: 'sample',
      dev: { machineId: 'm', manifest: {} },
    } as Parameters<typeof createProductionSurfaces>[0];
    const { sidebar } = createProductionSurfaces(
      entry,
      controller.signal,
      {} as Parameters<typeof createProductionSurfaces>[2],
      { url: () => '' }
    );
    const session = {
      title: 'Custom body',
      session: { workspaceId: 'workspace', machineId: 'm', sessionId: 's' },
    } as SessionSummary;
    try {
      sidebar.headerItems.add({ id: 'hub', Component: () => <span>Plugin hub</span> });
      sidebar.sessionRow.decorate({ id: 'badge', trailing: () => <span>Waiting badge</span> });
      sidebar.views.add({
        id: 'focus',
        Component: () => <SessionRow session={session} />,
        title: 'Focus view',
      });
      renderSidebar({});
      expect(container?.textContent).toContain(pinnedItem.title);
      flushSync(() =>
        Array.from(container!.querySelectorAll('button'))
          .find((b) => b.textContent === 'Focus view')!
          .click()
      );
      expect(container?.textContent).toContain('Plugin hub');
      expect(container?.textContent).toContain('Custom body');
      expect(container?.textContent).toContain('Waiting badge');
      expect(container?.textContent).not.toContain(pinnedItem.title);
      flushSync(() => controller.abort());
      expect(container?.textContent).toContain(pinnedItem.title);
      expect(container?.textContent).not.toContain('Plugin hub');
    } finally {
      controller.abort();
    }
  });
  it('rebinds a selected view and open screen to fresh implementations without replay after revocation', () => {
    const controllers: AbortController[] = [];
    const mount = (digest: string, prev?: AbortController) => {
      const c = new AbortController();
      controllers.push(c);
      beginShellGeneration(c.signal, prev?.signal);
      prev?.abort();
      const entry = {
        workspaceId: 'workspace',
        sourceKey: 'local',
        pluginId: 'sample',
        digest,
        dev: { machineId: 'm', manifest: {} },
      } as Parameters<typeof createProductionSurfaces>[0];
      const registry = createProductionSurfaces(
        entry,
        c.signal,
        {} as Parameters<typeof createProductionSurfaces>[2],
        { url: () => '' }
      );
      registry.sidebar.views.add({
        id: 'tree',
        title: 'Agent Tree',
        Component: () => <span>view:{digest}</span>,
      });
      registry.screens.add({
        id: 'detail',
        title: 'Detail',
        Component: ({ params }) => (
          <span>
            screen:{digest}:{params.item}
          </span>
        ),
      });
      finishShellGeneration(c.signal);
      return c;
    };
    const pressed = (name: string) =>
      Array.from(container!.querySelectorAll('button'))
        .find((b) => b.textContent === name)
        ?.getAttribute('aria-pressed');
    try {
      const a = mount('one');
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      flushSync(() =>
        root!.render(
          <>
            <LoroSidebar {...baseProps} />
            <RoutedSurface
              workspaceId="workspace"
              pluginId="sample"
              kind="screen"
              id="detail"
              params={{ item: 'chosen' }}
            />
          </>
        )
      );
      flushSync(() => {
        Array.from(container!.querySelectorAll('button'))
          .find((b) => b.textContent === 'Agent Tree')!
          .click();
      });
      expect(pressed('Agent Tree')).toBe('true');
      let b!: AbortController;
      flushSync(() => {
        b = mount('two', a);
      });
      expect(pressed('Agent Tree')).toBe('true');
      expect(pressed('Default')).toBe('false');
      expect(document.body.textContent).toContain('screen:two:chosen');
      expect(container.textContent).toContain('view:two');
      flushSync(() => {
        endShellGeneration(b.signal);
        b.abort();
        mount('three');
      });
      expect(pressed('Default')).toBe('true');
      expect(pressed('Agent Tree')).toBe('false');
      expect(document.body.textContent).toContain('screen:three:chosen');
    } finally {
      controllers.forEach((c) => {
        endShellGeneration(c.signal);
        c.abort();
      });
    }
  });
  it('offers workspace context actions without switching the selected workspace', async () => {
    const previous = window.__LODY_ELECTRON__;
    window.__LODY_ELECTRON__ = true;
    try {
      let selected = 'workspace';
      renderSidebar({
        workspaces: [
          { id: 'workspace', name: 'Lody', slug: 'lody' },
          { id: 'second', name: 'Second workspace', slug: 'second' },
        ],
        onWorkspaceSelected: (value) => {
          selected = value;
        },
      });
      const trigger = container?.querySelector('[data-workspace-switcher-trigger]');
      flushSync(() => {
        trigger?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      });
      await flushFrame();
      const target = Array.from(
        document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')
      ).find((item) => item.textContent?.includes('Second workspace'));
      expect(target).toBeDefined();
      // The modifier-click hint is not a standing line; it explains itself on
      // the other workspace's row.
      expect(document.body.textContent).not.toContain('click to open in a new window');
      flushSync(() => {
        target?.focus();
      });
      expect(document.body.textContent).toContain('click to open in a new window');
      flushSync(() => {
        target?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, button: 2 }));
      });
      await flushFrame();
      expect(
        Array.from(document.querySelectorAll('[role="menuitem"]')).some(
          (item) => item.textContent === 'Open in new window'
        )
      ).toBe(true);
      expect(selected).toBe('workspace');
      flushSync(() => {
        document.activeElement?.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
        );
      });
      flushSync(() => {
        target?.click();
      });
      expect(selected).toBe('second');
    } finally {
      window.__LODY_ELECTRON__ = previous;
    }
  });

  it.each([
    { os: 'darwin', modifier: { metaKey: true } },
    { os: 'win32', modifier: { ctrlKey: true } },
    { os: 'linux', modifier: { ctrlKey: true } },
  ])('opens a separate workspace window on $os', async ({ os, modifier }) => {
    const previousElectron = window.__LODY_ELECTRON__;
    const previousPlatform = window.__LODY_PLATFORM__;
    const previousIpc = window.ipc;
    const windows: unknown[] = [];
    window.__LODY_ELECTRON__ = true;
    window.__LODY_PLATFORM__ = { os, homeDir: '/home/example' };
    window.ipc = {
      invoke: async (channel, target) => {
        if (channel === 'app.openWindow') windows.push(target);
      },
      on: () => () => {},
      send: () => {},
    };
    try {
      let selected = 'workspace';
      renderSidebar({
        workspaces: [
          { id: 'workspace', name: 'Lody', slug: 'lody' },
          { id: 'second', name: 'Second workspace', slug: 'second' },
        ],
        onWorkspaceSelected: (value) => {
          selected = value;
        },
      });
      flushSync(() => {
        container
          ?.querySelector('[data-workspace-switcher-trigger]')
          ?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      });
      await flushFrame();
      const rows = document.querySelectorAll<HTMLElement>('[role="menuitemradio"]');
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        const click = new MouseEvent('click', {
          bubbles: true,
          cancelable: true,
          ...modifier,
        });
        flushSync(() => row.dispatchEvent(click));
        expect(click.defaultPrevented).toBe(true);
        expect(selected).toBe('workspace');
      }
      expect(windows).toEqual([
        { workspace: 'lody', sessionId: undefined },
        { workspace: 'second', sessionId: undefined },
      ]);
    } finally {
      window.__LODY_ELECTRON__ = previousElectron;
      window.__LODY_PLATFORM__ = previousPlatform;
      window.ipc = previousIpc;
    }
  });

  it('keeps workspace rows selectable in browsers', async () => {
    let selected = 'workspace';
    renderSidebar({
      workspaces: [
        { id: 'workspace', name: 'Lody', slug: 'lody' },
        { id: 'second', name: 'Second workspace', slug: 'second' },
      ],
      onWorkspaceSelected: (value) => {
        selected = value;
      },
    });
    const trigger = container?.querySelector('[data-workspace-switcher-trigger]');
    flushSync(() => {
      trigger?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    });
    await flushFrame();
    const target = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')
    ).find((item) => item.textContent?.includes('Second workspace'));
    expect(target).toBeDefined();
    // `data-disabled` is what the shared menu item styling turns into
    // `pointer-events-none`, so a row carrying it cannot be clicked at all.
    expect(target?.hasAttribute('data-disabled')).toBe(false);
    expect(target?.tagName).toBe('A');
    expect(target?.getAttribute('href')).toBe('/second/chat');
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    flushSync(() => {
      target?.dispatchEvent(click);
    });
    expect(click.defaultPrevented).toBe(true);
    expect(selected).toBe('second');
  });

  it.each([
    { metaKey: true },
    { ctrlKey: true },
    { shiftKey: true },
    { metaKey: true, shiftKey: true },
    { button: 1 },
  ])('preserves native workspace link actions for %j', async (modifiers) => {
    let selected = 'workspace';
    renderSidebar({
      workspaces: [
        { id: 'workspace', name: 'Lody', slug: 'lody' },
        { id: 'second', name: 'Second workspace', slug: 'second' },
      ],
      onWorkspaceSelected: (value) => {
        selected = value;
      },
    });
    flushSync(() => {
      container
        ?.querySelector('[data-workspace-switcher-trigger]')
        ?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    });
    await flushFrame();
    const rows = document.querySelectorAll<HTMLAnchorElement>('a[role="menuitemradio"]');
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      const click = new MouseEvent(modifiers.button === 1 ? 'auxclick' : 'click', {
        bubbles: true,
        cancelable: true,
        ...modifiers,
      });
      // Observe the uncancelled native action without making jsdom navigate.
      let nativeAction = false;
      const observe = (event: Event) => {
        nativeAction = !event.defaultPrevented;
        event.preventDefault();
      };
      window.addEventListener(click.type, observe, { once: true });
      flushSync(() => row.dispatchEvent(click));
      window.removeEventListener(click.type, observe);
      // Capture stops propagation for modified primary clicks; auxiliary clicks
      // reach the native action observer directly.
      expect(nativeAction || !click.defaultPrevented).toBe(true);
      expect(selected).toBe('workspace');
      expect(document.querySelector('a[role="menuitemradio"]')).not.toBeNull();
    }
  });

  it('keeps the current workspace location on ordinary selection', async () => {
    let destination = '/lody/session/current';
    renderSidebar({
      workspaces: [{ id: 'workspace', name: 'Lody', slug: 'lody' }],
      onWorkspaceSelected: () => {
        destination = '/lody/chat';
      },
    });
    flushSync(() => {
      container
        ?.querySelector('[data-workspace-switcher-trigger]')
        ?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    });
    await flushFrame();
    const row = document.querySelector<HTMLAnchorElement>('a[role="menuitemradio"]');
    expect(row).not.toBeNull();
    flushSync(() => row?.click());
    expect(destination).toBe('/lody/session/current');
  });

  it('keeps Help and Settings around the Archive exit while Archive is open', () => {
    let destination = 'archive';
    renderSidebar({
      activeNav: 'archive',
      onHomeClicked: () => {
        destination = 'home';
      },
    });

    const buttons = Array.from(container?.querySelectorAll('button') ?? []);
    expect(buttons.some((button) => button.textContent?.trim() === 'More')).toBe(false);
    const exit = buttons.find((button) => button.textContent?.trim() === 'Leave Archive');
    expect(exit).toBeDefined();
    expect(
      Array.from(exit!.closest('[data-sidebar-footer]')!.querySelectorAll('button'))
        .filter((button) => button.getAttribute('aria-label'))
        .map((button) => button.getAttribute('aria-label'))
    ).toEqual(['Help', 'Leave Archive', 'Settings']);
    expect(exit?.getAttribute('aria-current')).toBe('page');
    // Keep the active Archive icon steady without a hover-swap back arrow.
    expect(exit?.querySelectorAll('svg')).toHaveLength(1);

    // No history to return to in the test window: leaving goes Home.
    flushSync(() => {
      exit?.click();
    });
    expect(destination).toBe('home');
  });

  it('renders pinned conversations before Workspace groups', () => {
    renderSidebar({
      organizeMode: 'workspace',
      sessionListProps: {
        sessions: [
          {
            sessionId: 'regular-session',
            title: 'Regular conversation',
            repoFullName: 'loro-dev/lody',
            branchName: 'fix/regular-session',
            latestMessageAt: new Date('2026-07-14T09:00:00.000Z'),
            addedLines: 0,
            deletedLines: 0,
            isWorking: false,
            hasUnreadMessages: false,
            isOffline: false,
            isWaitingPermission: false,
          },
        ],
        repos: [{ repoFullName: 'loro-dev/lody', collapsed: false }],
      },
    });

    const pinnedRow = container?.querySelector('[data-sidebar-updated-id="pinned-session"]');
    const regularRow = container?.querySelector('[data-sidebar-session-id="regular-session"]');
    expect(pinnedRow).not.toBeNull();
    expect(regularRow).not.toBeNull();
    expect(
      pinnedRow?.compareDocumentPosition(regularRow as Node) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it('ends Workspace mode with Later before Settled after every group', () => {
    const nowMs = Date.parse('2026-07-14T10:00:00.000Z');
    vi.setSystemTime(nowMs);
    const laterItem = {
      id: 'later-session',
      kind: 'github' as const,
      title: 'Snoozed conversation',
      sectionLabel: 'loro-dev/lody',
      subtitle: 'loro-dev/lody',
      repoFullName: 'loro-dev/lody',
      latestMessageAt: new Date('2026-07-14T08:00:00.000Z'),
      snoozedUntil: nowMs + 2 * 3_600_000,
    };
    const laterRow = {
      id: 'later-session',
      tier: 'later' as const,
      children: [],
      activityAt: Date.parse('2026-07-14T08:00:00.000Z'),
      unread: false,
      snoozedUntil: laterItem.snoozedUntil,
      woken: false,
      idle: false,
      canManage: true,
      canPrefer: true,
      followsParent: false,
      placeholderParentId: null,
    };
    const settledItem = {
      id: 'settled-session',
      kind: 'chat' as const,
      title: 'Settled conversation',
      sectionLabel: 'Chats',
      subtitle: 'lody-app',
      latestMessageAt: new Date('2026-07-10T09:00:00.000Z'),
      settledAt: Date.parse('2026-07-11T09:00:00.000Z'),
    };
    const settledRow = {
      id: 'settled-session',
      tier: 'settled' as const,
      children: [],
      activityAt: Date.parse('2026-07-10T09:00:00.000Z'),
      unread: false,
      snoozedUntil: null,
      woken: false,
      idle: false,
      canManage: true,
      canPrefer: true,
      followsParent: false,
      placeholderParentId: null,
    };
    renderSidebar({
      organizeMode: 'workspace',
      updatedItems: [laterItem, settledItem],
      statusTiers: { focus: [], later: [laterRow], settled: [settledRow] },
      statusNow: new Date(nowMs),
      updatedBucketsCollapsed: { later: false, settled: false },
      onToggleUpdatedBucket: vi.fn(),
      sessionListProps: {
        sessions: [
          {
            sessionId: 'regular-session',
            title: 'Regular conversation',
            repoFullName: 'loro-dev/lody',
            branchName: '',
            latestMessageAt: new Date('2026-07-14T09:00:00.000Z'),
            addedLines: 0,
            deletedLines: 0,
            isWorking: false,
            hasUnreadMessages: false,
            isOffline: false,
            isWaitingPermission: false,
          },
        ],
        repos: [{ repoFullName: 'loro-dev/lody', collapsed: false }],
      },
    });
    const regularRow = container?.querySelector('[data-sidebar-session-id="regular-session"]');
    const renderedLaterRow = container?.querySelector('[data-sidebar-updated-id="later-session"]');
    const row = container?.querySelector('[data-sidebar-updated-id="settled-session"]');
    expect(renderedLaterRow?.textContent).toContain('loro-dev/lody');
    expect(renderedLaterRow?.querySelector('[data-snooze-countdown]')?.textContent).toBe('2h');
    expect(row?.textContent).toContain('lody-app');
    expect(
      regularRow?.compareDocumentPosition(renderedLaterRow as Node) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      renderedLaterRow?.compareDocumentPosition(row as Node) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    const headers = Array.from(container!.querySelectorAll('[data-sidebar-section-header]'));
    expect(headers.slice(-2).map((header) => header.textContent)).toEqual(['Later1', 'Settled1']);
  });

  it('does not show the Workspace empty state when only snoozed conversations exist', () => {
    const nowMs = Date.parse('2026-07-14T10:00:00.000Z');
    vi.setSystemTime(nowMs);
    const laterItem = {
      id: 'later-only',
      kind: 'chat' as const,
      title: 'Only snoozed',
      sectionLabel: 'Chats',
      latestMessageAt: new Date('2026-07-14T08:00:00.000Z'),
      snoozedUntil: nowMs + 3_600_000,
    };
    renderSidebar({
      organizeMode: 'workspace',
      pinnedItems: [],
      topContent: undefined,
      updatedItems: [laterItem],
      statusTiers: {
        focus: [],
        later: [
          {
            id: 'later-only',
            tier: 'later',
            children: [],
            activityAt: Date.parse('2026-07-14T08:00:00.000Z'),
            unread: false,
            snoozedUntil: laterItem.snoozedUntil,
            woken: false,
            idle: false,
            canManage: true,
            canPrefer: true,
            followsParent: false,
            placeholderParentId: null,
          },
        ],
        settled: [],
      },
      statusNow: new Date(nowMs),
      sessionListProps: { sessions: [], repos: [] },
    });
    expect(container?.querySelector('[data-sidebar-empty-state]')).toBeNull();
    const headers = Array.from(container!.querySelectorAll('[data-sidebar-section-header]'));
    expect(headers.map((header) => header.textContent)).toEqual(['Later1', 'Settled0']);
  });

  it('keeps the filter reachable when the workspace scope hides every section', () => {
    const onChatScopeChange = vi.fn();
    renderSidebar({
      organizeMode: 'workspace',
      chatScope: 'my',
      pinnedItems: [],
      topContent: undefined,
      onChatScopeChange,
      sessionListProps: {
        sessions: [],
        repos: [],
      },
    });

    expect(container?.querySelectorAll('button[aria-label="Filter sidebar"]')).toHaveLength(1);
    expect(container?.querySelector('[data-sidebar-empty-state="my"]')?.textContent).toContain(
      'No tasks match this view'
    );
    const showAllButton = Array.from(container?.querySelectorAll('button') ?? []).find(
      (button) => button.textContent === 'Show all tasks'
    );
    expect(showAllButton).toBeDefined();
    flushSync(() => showAllButton?.click());
    expect(onChatScopeChange).toHaveBeenCalledWith('team');
  });

  it('gives a genuinely empty All Tasks workspace its own neutral state', () => {
    renderSidebar({
      organizeMode: 'workspace',
      chatScope: 'team',
      pinnedItems: [],
      topContent: undefined,
      sessionListProps: {
        sessions: [],
        repos: [],
      },
    });

    const emptyState = container?.querySelector('[data-sidebar-empty-state="team"]');
    expect(emptyState?.textContent).toContain('No tasks yet');
    expect(emptyState?.textContent).not.toContain('Show all tasks');
  });

  it('renders pinned conversations before the Updated section', () => {
    renderSidebar({
      organizeMode: 'updated',
      updatedItems: [
        {
          id: 'updated-session',
          kind: 'chat',
          title: 'Recently updated conversation',
          sectionLabel: 'Chats',
          latestMessageAt: new Date('2026-07-14T09:00:00.000Z'),
        },
      ],
    });

    const pinnedRow = container?.querySelector('[data-sidebar-updated-id="pinned-session"]');
    const updatedRow = container?.querySelector('[data-sidebar-updated-id="updated-session"]');
    expect(pinnedRow).not.toBeNull();
    expect(updatedRow).not.toBeNull();
    expect(
      pinnedRow?.compareDocumentPosition(updatedRow as Node) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      pinnedRow?.querySelector('[data-sidebar-updated-project="github"]')?.textContent
    ).toContain('loro-dev/lody');
    expect(
      updatedRow?.querySelector('[data-sidebar-updated-project="chat"]')?.textContent
    ).toContain('Chats');
  });

  it('does not show project context on pinned rows in Workspace mode', () => {
    renderSidebar({ organizeMode: 'workspace' });
    const pinnedRow = container?.querySelector('[data-sidebar-updated-id="pinned-session"]');
    expect(pinnedRow).not.toBeNull();
    expect(pinnedRow?.querySelector('[data-sidebar-updated-project]')).toBeNull();
  });

  it('hides project context throughout Updated mode when Project names is off', () => {
    renderSidebar({
      organizeMode: 'updated',
      showUpdatedProjectNames: false,
      updatedItems: [
        {
          id: 'updated-session',
          kind: 'chat',
          title: 'Recently updated conversation',
          sectionLabel: 'Chats',
          latestMessageAt: new Date('2026-07-14T09:00:00.000Z'),
        },
      ],
    });

    expect(container?.querySelector('[data-sidebar-updated-project]')).toBeNull();
  });

  it('collapses pinned conversations and keeps the folded chevron visible', () => {
    const onTogglePinnedSection = vi.fn();
    renderSidebar({
      pinnedSectionCollapsed: true,
      onTogglePinnedSection,
    });

    expect(container?.querySelector('[data-sidebar-updated-id="pinned-session"]')).toBeNull();
    const header = container?.querySelector('[role="button"][aria-expanded="false"]');
    expect(header?.getAttribute('aria-label')).toBe('Pinned');

    header?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onTogglePinnedSection).toHaveBeenCalledOnce();
  });

  it('renders user pin sections after the default one, keeping the manual order of their rows', () => {
    const chat = (id: string, minutesAgo: number) => ({
      id,
      kind: 'chat' as const,
      title: id,
      sectionLabel: 'Chats',
      latestMessageAt: new Date(Date.UTC(2026, 6, 14, 9, 60 - minutesAgo)),
      isPinned: true,
    });
    renderSidebar({
      pinnedItems: [chat('loose', 1), chat('weekly-mirror', 50), chat('deps-bump', 2)],
      pinnedSections: [
        { id: null, name: 'Pinned', items: [chat('loose', 1)] },
        {
          id: 'maintenance',
          name: 'Maintenance',
          // Manual order: the older conversation stays first.
          items: [chat('weekly-mirror', 50), chat('deps-bump', 2)],
        },
        { id: 'empty', name: 'Empty section', items: [] },
      ],
    });

    const sections = Array.from(
      container?.querySelectorAll<HTMLElement>('[data-pin-section]') ?? []
    ).map((section) => [
      section.getAttribute('data-pin-section'),
      Array.from(section.querySelectorAll('[data-sidebar-updated-id]')).map((row) =>
        row.getAttribute('data-sidebar-updated-id')
      ),
    ]);
    expect(sections).toEqual([
      ['default', ['loose']],
      ['maintenance', ['weekly-mirror', 'deps-bump']],
      ['empty', []],
    ]);
    expect(container?.textContent).toContain('Maintenance');
    expect(container?.textContent).toContain('Empty section');
  });

  it('collapses one user section without folding the others', () => {
    const onTogglePinSection = vi.fn();
    renderSidebar({
      pinnedSections: [
        { id: null, name: 'Pinned', items: [pinnedItem] },
        { id: 'maintenance', name: 'Maintenance', items: [] },
      ],
      collapsedPinSectionIds: { maintenance: true },
      onTogglePinSection,
    });
    expect(container?.querySelector('[data-sidebar-updated-id="pinned-session"]')).not.toBeNull();
    const header = container?.querySelector(
      '[data-pin-section="maintenance"] [role="button"][aria-expanded="false"]'
    );
    header?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onTogglePinSection).toHaveBeenCalledWith('maintenance');
  });

  it('hides pin sections on this device and toggles them back from the first header menu', async () => {
    const actions = {
      onDropItem: () => {},
      onMoveSection: () => {},
      onCreateSection: () => {},
      onRenameSection: () => {},
      onDeleteSection: () => {},
    };
    const sections = [
      { id: null, name: 'Pinned', items: [pinnedItem] },
      { id: 'maintenance', name: 'Maintenance', items: [] },
    ];
    function Harness() {
      const [hidden, setHidden] = useState<Record<string, boolean>>({});
      return (
        <LoroSidebar
          {...baseProps}
          pinnedSections={sections}
          pinSectionActions={actions}
          hiddenPinSectionKeys={hidden}
          onSetPinSectionHidden={(key, value) => setHidden((prev) => ({ ...prev, [key]: value }))}
        />
      );
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    flushSync(() => root?.render(<Harness />));
    const renderedSections = () =>
      Array.from(container?.querySelectorAll('[data-pin-section]') ?? []).map((section) =>
        section.getAttribute('data-pin-section')
      );
    const menuItem = (label: string) =>
      Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((item) =>
        item.textContent?.startsWith(label)
      );
    const click = async (target: Element | null | undefined) => {
      flushSync(() => (target as HTMLElement | null | undefined)?.click());
      await flushFrame();
    };
    const headerMenu = () => container?.querySelectorAll('[aria-label="Section actions"]') ?? [];

    const toggle = (label: string) =>
      Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')).find((item) =>
        item.textContent?.startsWith(label)
      );

    await click(headerMenu()[0]);
    await click(menuItem('Visible Sections'));
    expect(toggle('Maintenance')?.getAttribute('aria-checked')).toBe('true');
    await click(toggle('Maintenance'));
    expect(renderedSections()).toEqual(['default']);
    expect(container?.textContent).not.toContain('Maintenance');
    expect(toggle('Maintenance')?.getAttribute('aria-checked')).toBe('false');
    await click(toggle('Pinned'));
    expect(renderedSections()).toEqual([]);
    expect(container?.querySelector('[data-sidebar-updated-id="pinned-session"]')).toBeNull();
    expect(headerMenu()).toHaveLength(1);
    expect(toggle('Pinned')?.getAttribute('aria-checked')).toBe('false');
    await click(toggle('Maintenance'));
    expect(renderedSections()).toEqual(['maintenance']);
    expect(toggle('Maintenance')?.getAttribute('aria-checked')).toBe('true');
    await click(menuItem('Show All'));
    expect(renderedSections()).toEqual(['default', 'maintenance']);
  });

  it('names the rows a scope hides inside an expanded pin section', () => {
    renderSidebar({
      pinnedItems: [pinnedItem],
      pinnedSections: [
        { id: null, name: 'Pinned', items: [pinnedItem] },
        { id: 'maintenance', name: 'Maintenance', items: [] },
      ],
      pinnedHiddenCounts: { default: 1, maintenance: 3 },
    });
    const sections = Array.from(
      container?.querySelectorAll<HTMLElement>('[data-pin-section]') ?? []
    ).map((section) => [
      section.getAttribute('data-pin-section'),
      section.querySelector('[data-pin-section-hidden-count]')?.textContent,
    ]);
    expect(sections).toEqual([
      ['default', '1 session hidden'],
      ['maintenance', '3 sessions hidden'],
    ]);
  });

  it('hides the hidden-row count inside a folded pin section', () => {
    renderSidebar({
      pinnedItems: [pinnedItem],
      pinnedSections: [
        { id: null, name: 'Pinned', items: [pinnedItem] },
        { id: 'maintenance', name: 'Maintenance', items: [] },
      ],
      pinnedHiddenCounts: { maintenance: 3 },
      collapsedPinSectionIds: { maintenance: true },
    });
    expect(container?.querySelector('[data-pin-section-hidden-count]')).toBeNull();
  });

  it('caps pin sections at five roots behind Show more and Show less', () => {
    const onShowMorePinSection = vi.fn();
    const onShowLessPinSection = vi.fn();
    const items = Array.from({ length: 7 }, (_, i) => ({
      ...pinnedItem,
      id: `pin-cap-${i}`,
      title: `Pin ${i}`,
    }));
    renderSidebar({
      pinnedSections: [{ id: null, name: 'Pinned', items }],
      onShowMorePinSection,
      onShowLessPinSection,
    });
    const showMore = container?.querySelector<HTMLButtonElement>(
      '[data-sidebar-updated-show-more="all"]'
    );
    expect(showMore).not.toBeNull();
    expect(container?.querySelector('[data-sidebar-updated-show-less="all"]')).toBeNull();
    expect(container?.textContent).toContain('Pin 4');
    expect(container?.textContent).not.toContain('Pin 5');
    flushSync(() => showMore!.click());
    expect(onShowMorePinSection).toHaveBeenCalledWith('default');

    renderSidebar({
      pinnedSections: [{ id: null, name: 'Pinned', items }],
      pinnedRevealedRows: { default: 5 },
      onShowMorePinSection,
      onShowLessPinSection,
    });
    expect(container?.textContent).toContain('Pin 6');
    const showLess = container?.querySelector<HTMLButtonElement>(
      '[data-sidebar-updated-show-less="all"]'
    );
    expect(showLess).not.toBeNull();
    flushSync(() => showLess!.click());
    expect(onShowLessPinSection).toHaveBeenCalledWith('default');
  });

  it('moves a pinned conversation to another section from its context menu', async () => {
    const onDropItem = vi.fn();
    renderSidebar({
      pinnedSections: [
        { id: null, name: 'Pinned', items: [pinnedItem] },
        { id: 'maintenance', name: 'Maintenance', items: [] },
      ],
      onToggleUpdatedItemPinned: () => {},
      pinSectionActions: {
        onDropItem,
        onMoveSection: () => {},
        onCreateSection: () => {},
        onRenameSection: () => {},
        onDeleteSection: () => {},
      },
    });
    const row = container?.querySelector('[data-sidebar-updated-id="pinned-session"]');
    flushSync(() => {
      row?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, button: 2 }));
    });
    await flushFrame();
    const trigger = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
      (item) => item.textContent === 'Move to Section'
    );
    expect(trigger).toBeDefined();
    flushSync(() => trigger?.click());
    await flushFrame();
    const target = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
      (item) => item.textContent === 'Maintenance'
    );
    expect(target).toBeDefined();
    flushSync(() => target?.click());
    // "Move to Section" puts it at the top of that section.
    expect(onDropItem).toHaveBeenCalledWith('pinned-session', 'maintenance', 0);
  });

  it('keeps rows a pinned root opened at any depth in its section, and allows moving the child', async () => {
    const onDropItem = vi.fn();
    const chat = (id: string, extra: Record<string, unknown> = {}) => ({
      id,
      kind: 'chat' as const,
      title: id,
      sectionLabel: 'Chats',
      latestMessageAt: new Date(Date.UTC(2026, 6, 14, 9, 0)),
      ...extra,
    });
    const root = chat('root', { isPinned: true });
    const child = chat('child', { openedByRowSessionId: 'root' });
    const grandchild = chat('grandchild', { openedByRowSessionId: 'child' });
    renderSidebar({
      pinnedItems: [root, child, grandchild],
      pinnedSections: [
        { id: null, name: 'Pinned', items: [] },
        { id: 'maintenance', name: 'Maintenance', items: [root, child, grandchild] },
      ],
      onToggleUpdatedItemPinned: () => {},
      pinSectionActions: {
        onDropItem,
        onMoveSection: () => {},
        onCreateSection: () => {},
        onRenameSection: () => {},
        onDeleteSection: () => {},
      },
    });

    const section = container?.querySelector('[data-pin-section="maintenance"]');
    expect(
      Array.from(section?.querySelectorAll('[data-sidebar-updated-id]') ?? []).map((row) =>
        row.getAttribute('data-sidebar-updated-id')
      )
    ).toEqual(['root', 'child', 'grandchild']);

    const row = container?.querySelector('[data-sidebar-updated-id="grandchild"]');
    flushSync(() => {
      row?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, button: 2 }));
    });
    await flushFrame();
    const trigger = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
      (item) => item.textContent === 'Move to Section'
    );
    expect(trigger).toBeDefined();
    flushSync(() => trigger?.click());
    await flushFrame();
    const target = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
      (item) => item.textContent === 'Maintenance'
    );
    expect(target).toBeDefined();
    expect(target?.getAttribute('aria-disabled')).not.toBe('true');
    flushSync(() => target?.click());
    expect(onDropItem).toHaveBeenCalledWith('grandchild', 'maintenance', 0);
  });

  it('places Status rows by the clock the layout was planned at', () => {
    const wakeAt = Date.now() + 60 * 60_000;
    renderSidebar({
      organizeMode: 'status',
      updatedItems: [
        {
          id: 'snoozed',
          kind: 'chat',
          title: 'snoozed',
          sectionLabel: 'Chats',
          latestMessageAt: new Date(Date.now() - 60_000),
          snoozedUntil: wakeAt,
        },
      ],
      updatedBucketsCollapsed: { later: false },
      onDropFocusItem: () => {},
      statusNow: new Date(wakeAt + 60_000),
    });

    const focus = container?.querySelector('[data-pin-section="__status_focus__"]');
    expect(focus?.querySelector('[data-sidebar-updated-id="snoozed"]')).not.toBeNull();
  });

  describe('dragging a conversation into a pin section', () => {
    const chat = (id: string) => ({
      id,
      kind: 'chat' as const,
      title: id,
      sectionLabel: 'Chats',
      latestMessageAt: new Date('2026-07-14T08:00:00.000Z'),
      isPinned: true,
    });
    const actions = () => ({
      onDropItem: vi.fn(),
      onMoveSection: vi.fn(),
      onCreateSection: () => {},
      onRenameSection: () => {},
      onDeleteSection: () => {},
    });
    const drag = (
      target: Element | null | undefined,
      type: 'dragover' | 'drop' | 'dragleave',
      clientY = 0
    ) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(event, {
        clientX: 20,
        clientY,
        relatedTarget: null,
        dataTransfer: { dropEffect: 'none', types: [] },
      });
      flushSync(() => target?.dispatchEvent(event));
      return event as Event & { dataTransfer: { dropEffect: string } };
    };

    afterEach(() => {
      clearSessionMentionDrag();
      endPinnedDropSettle();
    });

    /** jsdom has no layout: give each row slot of a section a 40px height on a 41px pitch. */
    const layoutRows = (sectionId: string) => {
      const nodes = container?.querySelectorAll<HTMLElement>(
        `[data-pin-section="${sectionId}"] [data-pin-node]`
      );
      nodes?.forEach((node, index) => {
        Object.defineProperty(node, 'offsetTop', { configurable: true, value: index * 41 });
        Object.defineProperty(node, 'offsetHeight', { configurable: true, value: 40 });
      });
    };
    const node = (id: string) =>
      container?.querySelector<HTMLElement>(`[data-pin-node="${id}"]`) ?? null;
    const shiftOf = (id: string) => {
      const match = /translateY\((-?\d+)px\)/.exec(node(id)?.style.transform ?? '');
      return match ? Number(match[1]) : 0;
    };

    it('opens a gap under the pointer in another section and drops into it', () => {
      const pinSectionActions = actions();
      renderSidebar({
        pinnedSections: [
          { id: null, name: 'Pinned', items: [chat('mover')] },
          { id: 'maintenance', name: 'Maintenance', items: [chat('m1'), chat('m2')] },
        ],
        pinSectionActions,
      });
      layoutRows('maintenance');
      armSessionMentionDrag('mover');
      const target = container?.querySelector('[data-sidebar-updated-id="m2"]');
      // Below m1's middle (20px), above m2's (61px).
      expect(drag(target, 'dragover', 50).defaultPrevented).toBe(true);
      expect(shiftOf('m1')).toBe(0);
      expect(shiftOf('m2')).toBeGreaterThan(0);
      // The section the row left gives back its slot as the target opens one.
      const rowsOf = (sectionId: string) =>
        container?.querySelector<HTMLElement>(`[data-pin-section="${sectionId}"] [data-pin-node]`)
          ?.parentElement;
      expect(Number.parseFloat(rowsOf('default')?.style.marginBottom ?? '0')).toBeLessThan(0);
      expect(Number.parseFloat(rowsOf('maintenance')?.style.paddingBottom ?? '0')).toBeGreaterThan(
        0
      );
      const drop = drag(target, 'drop', 50);
      expect(drop.defaultPrevented).toBe(true);
      expect(pinSectionActions.onDropItem).toHaveBeenCalledWith('mover', 'maintenance', 1);
    });

    it('keeps the gap and a move cursor while the pointer crosses rows inside the section', () => {
      renderSidebar({
        pinnedSections: [
          { id: null, name: 'Pinned', items: [chat('mover')] },
          { id: 'maintenance', name: 'Maintenance', items: [chat('m1'), chat('m2')] },
        ],
        pinSectionActions: actions(),
      });
      layoutRows('maintenance');
      const section = container?.querySelector<HTMLElement>('[data-pin-section="maintenance"]');
      if (section) {
        section.getBoundingClientRect = () => new DOMRect(0, -30, 280, 140);
      }
      armSessionMentionDrag('mover');
      const target = container?.querySelector('[data-sidebar-updated-id="m2"]');
      expect(drag(target, 'dragover', 50).dataTransfer.dropEffect).toBe('move');
      // Chrome reports no relatedTarget when the pointer moves onto a child row.
      drag(target, 'dragleave', 50);
      expect(shiftOf('m2')).toBeGreaterThan(0);
    });

    it('holds the gap until the moved row arrives, then flies it into its slot', () => {
      const props = (ids: string[]): Partial<LoroSidebarProps> => ({
        pinnedSections: [{ id: null, name: 'Pinned', items: ids.map(chat) }],
        pinSectionActions: actions(),
      });
      renderSidebar(props(['a', 'b', 'c']));
      layoutRows('default');
      armSessionMentionDrag('a');
      const target = container?.querySelector('[data-sidebar-updated-id="c"]');
      drag(target, 'dragover', 110);
      drag(target, 'drop', 110);
      // No dragend may follow: the source row can unmount when the drop moves it.
      expect(getInFlightSessionMentionDragId()).toBeNull();
      // The move has not been written yet, so nothing may snap back.
      expect(shiftOf('b')).toBeLessThan(0);
      expect(document.querySelector('[data-pin-drop-flight]')).toBeNull();

      flushSync(() => {
        root?.render(<LoroSidebar {...baseProps} {...props(['b', 'c', 'a'])} />);
      });
      expect(shiftOf('b')).toBe(0);
      expect(shiftOf('c')).toBe(0);
      // The row waits under its flying copy, then takes its place.
      expect(node('a')?.style.opacity).toBe('0');
      const flight = document.querySelector('[data-pin-drop-flight]');
      expect(flight).not.toBeNull();
      flushSync(() => flight?.dispatchEvent(new Event('transitionend', { bubbles: true })));
      expect(document.querySelector('[data-pin-drop-flight]')).toBeNull();
      expect(node('a')?.style.opacity ?? '').toBe('');
    });

    it('gives up waiting for a move that never lands', async () => {
      renderSidebar({
        pinnedSections: [{ id: null, name: 'Pinned', items: [chat('a'), chat('b')] }],
        pinSectionActions: actions(),
      });
      layoutRows('default');
      armSessionMentionDrag('a');
      const target = container?.querySelector('[data-sidebar-updated-id="b"]');
      drag(target, 'dragover', 70);
      drag(target, 'drop', 70);
      expect(node('a')?.style.opacity).toBe('0');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(node('a')?.style.opacity ?? '').toBe('');
      expect(shiftOf('b')).toBe(0);
    });

    it('closes the dragged row’s slot and lets the rows it passes move up', () => {
      const pinSectionActions = actions();
      renderSidebar({
        pinnedSections: [{ id: null, name: 'Pinned', items: [chat('a'), chat('b'), chat('c')] }],
        pinSectionActions,
      });
      layoutRows('default');
      armSessionMentionDrag('a');
      const target = container?.querySelector('[data-sidebar-updated-id="c"]');
      // Past c's middle (102px): the end of the list.
      drag(target, 'dragover', 110);
      expect(node('a')?.style.opacity).toBe('0');
      expect(shiftOf('b')).toBeLessThan(0);
      expect(shiftOf('c')).toBeLessThan(0);
      drag(target, 'drop', 110);
      expect(pinSectionActions.onDropItem).toHaveBeenCalledWith('a', null, 2);
    });

    it('drops at the top of an empty section through its header', () => {
      const pinSectionActions = actions();
      renderSidebar({
        pinnedSections: [
          { id: null, name: 'Pinned', items: [chat('mover')] },
          { id: 'empty', name: 'Empty', items: [] },
        ],
        onTogglePinSection: () => {},
        pinSectionActions,
      });
      armSessionMentionDrag('mover');
      const header = container?.querySelector('[data-pin-section="empty"] [role="button"]');
      drag(header, 'dragover');
      drag(header, 'drop');
      expect(pinSectionActions.onDropItem).toHaveBeenCalledWith('mover', 'empty', 0);
    });

    it('leaves drags that are not conversations alone', () => {
      const pinSectionActions = actions();
      renderSidebar({
        pinnedSections: [{ id: null, name: 'Pinned', items: [chat('a')] }],
        pinSectionActions,
      });
      const row = container?.querySelector('[data-sidebar-updated-id="a"]');
      expect(drag(row, 'dragover').defaultPrevented).toBe(false);
      drag(row, 'drop');
      expect(pinSectionActions.onDropItem).not.toHaveBeenCalled();
    });
  });

  it('folds a draggable section from the keyboard', () => {
    const onTogglePinSection = vi.fn();
    renderSidebar({
      pinnedSections: [
        { id: null, name: 'Pinned', items: [pinnedItem] },
        { id: 'maintenance', name: 'Maintenance', items: [] },
      ],
      onTogglePinSection,
      pinSectionActions: {
        onDropItem: () => {},
        onMoveSection: () => {},
        onCreateSection: () => {},
        onRenameSection: () => {},
        onDeleteSection: () => {},
      },
    });
    const header = container?.querySelector<HTMLElement>(
      '[data-pin-section="maintenance"] [role="button"][aria-expanded]'
    );
    // The drag handle wraps the header but must not add a second button role.
    expect(header?.closest('[data-pin-section-handle]')?.getAttribute('role')).toBeNull();
    flushSync(() =>
      header?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      )
    );
    expect(onTogglePinSection).toHaveBeenCalledWith('maintenance');
  });

  it('drags pinned rows with the pointer and leaves other rows on native drag', () => {
    renderSidebar({
      organizeMode: 'updated',
      pinnedSections: [{ id: null, name: 'Pinned', items: [pinnedItem] }],
      updatedItems: [
        {
          id: 'updated-session',
          kind: 'chat',
          title: 'Recently updated conversation',
          sectionLabel: 'Chats',
          latestMessageAt: new Date('2026-07-14T09:00:00.000Z'),
        },
      ],
      pinSectionActions: {
        onDropItem: () => {},
        onMoveSection: () => {},
        onCreateSection: () => {},
        onRenameSection: () => {},
        onDeleteSection: () => {},
      },
    });
    const pinned = container?.querySelector('[data-sidebar-updated-id="pinned-session"]');
    const updated = container?.querySelector('[data-sidebar-updated-id="updated-session"]');
    expect(pinned?.getAttribute('draggable')).toBe('false');
    expect(pinned?.closest('[data-pin-sortable]')).not.toBeNull();
    expect(updated?.getAttribute('draggable')).toBe('true');
  });

  it('keeps parent+children grouped on parent drag while separating a dragged child', () => {
    const parentPinned: SidebarUpdatedItem = {
      ...pinnedItem,
      id: 'parent-pinned',
      title: 'Parent pinned',
      isPinned: true,
    };
    const childPinned: SidebarUpdatedItem = {
      id: 'child-pinned',
      kind: 'chat',
      title: 'Child under pinned',
      sectionLabel: 'Chats',
      latestMessageAt: new Date('2026-07-14T09:30:00.000Z'),
      openedBySessionId: 'parent-pinned',
      openedByRowSessionId: 'parent-pinned',
    };
    const parentUpdated: SidebarUpdatedItem = {
      id: 'parent-updated',
      kind: 'chat',
      title: 'Parent updated',
      sectionLabel: 'Chats',
      latestMessageAt: new Date('2026-07-14T09:00:00.000Z'),
    };
    const childUpdated: SidebarUpdatedItem = {
      id: 'child-updated',
      kind: 'chat',
      title: 'Child updated',
      sectionLabel: 'Chats',
      latestMessageAt: new Date('2026-07-14T09:10:00.000Z'),
      openedBySessionId: 'parent-updated',
      openedByRowSessionId: 'parent-updated',
    };
    renderSidebar({
      organizeMode: 'updated',
      pinnedSections: [{ id: null, name: 'Pinned', items: [parentPinned, childPinned] }],
      updatedItems: [parentUpdated, childUpdated],
      pinSectionActions: {
        onDropItem: () => {},
        onMoveSection: () => {},
        onCreateSection: () => {},
        onRenameSection: () => {},
        onDeleteSection: () => {},
      },
    });

    const parentSlot = container?.querySelector<HTMLElement>('[data-pin-node="parent-pinned"]');
    const childSlot = container?.querySelector<HTMLElement>('[data-pin-child-node="child-pinned"]');
    expect(parentSlot).not.toBeNull();
    expect(childSlot).not.toBeNull();
    expect(parentSlot?.contains(childSlot!)).toBe(true);

    // Dragging the child hides only the child; the parent slot stays visible.
    act(() => {
      armSessionMentionDrag('child-pinned');
    });
    expect(childSlot?.style.opacity).toBe('0');
    expect(parentSlot?.style.opacity).toBe('');

    // Dragging the parent hides the whole parent+children slot together.
    act(() => {
      armSessionMentionDrag('parent-pinned');
    });
    expect(parentSlot?.style.opacity).toBe('0');

    act(() => {
      clearSessionMentionDrag();
    });

    // Native drag in unpinned lists: parent drag uses the group preview; child drag uses only the child row.
    const updatedGroup = container?.querySelector<HTMLElement>(
      '[data-session-tree-group="parent-updated"]'
    );
    const parentRow = container?.querySelector<HTMLElement>(
      '[data-sidebar-updated-id="parent-updated"]'
    );
    const childRow = container?.querySelector<HTMLElement>(
      '[data-sidebar-updated-id="child-updated"]'
    );
    expect(updatedGroup).not.toBeNull();

    const setDragImage = vi.fn();
    const makeDragStart = () => {
      const event = new Event('dragstart', { bubbles: true, cancelable: true }) as DragEvent;
      Object.defineProperty(event, 'dataTransfer', {
        value: {
          effectAllowed: '',
          setData: () => {},
          setDragImage,
        },
      });
      return event;
    };

    act(() => {
      parentRow?.dispatchEvent(makeDragStart());
    });
    expect(setDragImage).toHaveBeenCalledTimes(1);
    expect(setDragImage.mock.calls[0]?.[0]).toBe(updatedGroup);

    setDragImage.mockClear();
    act(() => {
      childRow?.dispatchEvent(makeDragStart());
    });
    expect(setDragImage).not.toHaveBeenCalled();

    act(() => {
      clearSessionMentionDrag();
    });
  });

  it('starts a new chat from a user section menu, not from the default one', async () => {
    const onNewChat = vi.fn();
    renderSidebar({
      pinnedSections: [
        { id: null, name: 'Pinned', items: [pinnedItem] },
        { id: 'maintenance', name: 'Maintenance', items: [] },
      ],
      pinSectionActions: {
        onDropItem: () => {},
        onMoveSection: () => {},
        onCreateSection: () => {},
        onRenameSection: () => {},
        onDeleteSection: () => {},
        onNewChat,
      },
    });
    const openMenu = async (section: string) => {
      const trigger = container?.querySelector<HTMLElement>(
        `[data-pin-section="${section}"] button[aria-label="Section actions"]`
      );
      expect(trigger).not.toBeNull();
      flushSync(() => {
        trigger?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
        trigger?.click();
      });
      await flushFrame();
      return Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
        (entry) => entry.textContent === 'New Chat in This Section'
      );
    };
    expect(await openMenu('default')).toBeUndefined();
    flushSync(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flushFrame();
    const item = await openMenu('maintenance');
    expect(item).toBeDefined();
    flushSync(() => item?.click());
    expect(onNewChat).toHaveBeenCalledWith('maintenance');
  });

  it('creates an empty section from the Pinned header menu', async () => {
    const onCreateSection = vi.fn();
    renderSidebar({
      pinnedSections: [{ id: null, name: 'Pinned', items: [pinnedItem] }],
      pinSectionActions: {
        onDropItem: () => {},
        onMoveSection: () => {},
        onCreateSection,
        onRenameSection: () => {},
        onDeleteSection: () => {},
      },
    });
    const trigger = container?.querySelector<HTMLElement>(
      '[data-pin-section="default"] button[aria-label="Section actions"]'
    );
    expect(trigger).not.toBeNull();
    flushSync(() => {
      trigger?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      trigger?.click();
    });
    await flushFrame();
    const item = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
      (entry) => entry.textContent === 'New Section…'
    );
    expect(item).toBeDefined();
    flushSync(() => item?.click());
    await flushFrame();
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Section name"]');
    expect(input).not.toBeNull();
    flushSync(() => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setValue?.call(input, 'Routine');
      input?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    flushSync(() => {
      input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flushFrame();
    expect(onCreateSection).toHaveBeenCalledWith('Routine', undefined);
  });

  it('keeps the section menu and folded activity mark in the same end slot', () => {
    const onTogglePinSection = vi.fn();
    const unreadItem = {
      ...pinnedItem,
      id: 'unread-in-ops',
      title: 'Unread ops item',
      hasUnreadMessages: true,
    };
    renderSidebar({
      pinnedSections: [
        { id: null, name: 'Pinned', items: [{ ...pinnedItem, hasUnreadMessages: true }] },
        { id: 'ops', name: 'Ops', items: [unreadItem] },
      ],
      pinnedSectionCollapsed: true,
      collapsedPinSectionIds: { ops: true },
      onTogglePinSection,
      pinSectionActions: {
        onDropItem: () => {},
        onMoveSection: () => {},
        onCreateSection: () => {},
        onRenameSection: () => {},
        onDeleteSection: () => {},
      },
    });

    const opsHeader = container?.querySelector<HTMLElement>(
      '[data-pin-section="ops"] [data-sidebar-section-header]'
    );
    const opsMenuSlot = opsHeader?.querySelector('[data-sidebar-section-menu]');
    const opsMenu = opsMenuSlot?.querySelector('button[aria-label="Section actions"]');
    const opsMark = opsMenuSlot?.querySelector('[data-sidebar-group-activity]');
    expect(opsMenu).not.toBeNull();
    expect(opsMark).not.toBeNull();
    expect(opsMark?.querySelector('[data-session-row-indicator]')).not.toBeNull();

    flushSync(() => {
      opsMark?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onTogglePinSection).toHaveBeenCalledWith('ops');

    const defaultHeader = container?.querySelector<HTMLElement>(
      '[data-pin-section="default"] [data-sidebar-section-header]'
    );
    const defaultMenuSlot = defaultHeader?.querySelector('[data-sidebar-section-menu]');
    const defaultMark = defaultMenuSlot?.querySelector('[data-sidebar-group-activity]');
    const filterButton = defaultHeader?.querySelector('button[aria-label="Filter sidebar"]');
    expect(defaultMark).not.toBeNull();
    expect(filterButton).not.toBeNull();
    expect(
      defaultMenuSlot!.compareDocumentPosition(filterButton!) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it('keeps hook order stable when toggling desktop collapsed state on a mounted sidebar', () => {
    renderSidebar({
      collapsed: false,
      pinnedItems: [pinnedItem],
    });
    expect(container?.querySelector('[data-sidebar-updated-id="pinned-session"]')).not.toBeNull();

    flushSync(() => {
      root?.render(<LoroSidebar {...baseProps} collapsed={true} pinnedItems={[pinnedItem]} />);
    });
    expect(container?.childNodes.length).toBe(0);

    flushSync(() => {
      root?.render(<LoroSidebar {...baseProps} collapsed={false} pinnedItems={[pinnedItem]} />);
    });
    expect(container?.querySelector('[data-sidebar-updated-id="pinned-session"]')).not.toBeNull();
  });

  describe('custom pin section Settle actions in Status view', () => {
    const nowMs = Date.UTC(2026, 6, 14, 12, 0);
    const makeRow = (id: string, extra: Record<string, unknown> = {}) => ({
      id,
      kind: 'chat' as const,
      title: id,
      sectionLabel: 'Chats',
      latestMessageAt: new Date(nowMs - 60_000),
      ...extra,
    });
    const rowOf = (id: string) => {
      const row = container?.querySelector<HTMLElement>(`[data-sidebar-updated-id="${id}"]`);
      expect(row).not.toBeNull();
      return row!;
    };
    const openRowContextMenu = async (id: string) => {
      const row = rowOf(id);
      flushSync(() => {
        row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, button: 2 }));
      });
      await flushFrame();
      return Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    };

    it('replaces hover Archive with one-click Settle and adds menu Settle for all writable sections', async () => {
      const onSettleUpdatedItem = vi.fn();
      const onArchiveUpdatedItem = vi.fn();
      const defaultRow = makeRow('default-pinned', { isPinned: true });
      const activeCustomRow = makeRow('custom-active', {
        isPinned: true,
        snoozedUntil: nowMs + 3_600_000,
      });
      const inactiveCustomRow = makeRow('custom-7d', {
        isPinned: true,
        latestMessageAt: new Date(nowMs - 10 * 86_400_000),
      });
      const settledCustomRow = makeRow('custom-settled', {
        isPinned: true,
        settledAt: nowMs - 1_000,
      });
      const carriedChildRow = makeRow('carried-child', {
        isPinned: false,
        openedByRowSessionId: 'custom-active',
      });
      const readOnlyCustomRow = makeRow('custom-readonly', {
        isPinned: true,
        sharing: { visibility: 'team', access: 'read', canManage: false },
      });

      renderSidebar({
        organizeMode: 'status',
        statusNow: new Date(nowMs),
        pinnedItems: [
          defaultRow,
          activeCustomRow,
          inactiveCustomRow,
          settledCustomRow,
          carriedChildRow,
          readOnlyCustomRow,
        ],
        pinnedSections: [
          { id: null, name: 'Pinned', items: [defaultRow] },
          {
            id: 'maintenance',
            name: 'Maintenance',
            items: [
              activeCustomRow,
              inactiveCustomRow,
              settledCustomRow,
              carriedChildRow,
              readOnlyCustomRow,
            ],
          },
        ],
        onSettleUpdatedItem,
        onArchiveUpdatedItem,
      });

      for (const id of ['custom-active', 'custom-7d', 'custom-settled']) {
        const row = rowOf(id);
        expect(row.querySelector('button[aria-label="Settle"]')).not.toBeNull();
        expect(row.querySelector('button[aria-label="Archive session"]')).toBeNull();
      }
      expect(rowOf('custom-active').querySelector('[data-snooze-countdown]')).toBeNull();

      for (const id of ['default-pinned', 'carried-child']) {
        const row = rowOf(id);
        expect(row.querySelector('button[aria-label="Settle"]')).not.toBeNull();
        expect(row.querySelector('button[aria-label="Archive session"]')).toBeNull();
      }

      const readOnlyRow = rowOf('custom-readonly');
      expect(readOnlyRow.querySelector('button[aria-label="Settle"]')).toBeNull();
      expect(readOnlyRow.querySelector('button[aria-label="Archive session"]')).toBeNull();

      flushSync(() => {
        rowOf('custom-active')
          .querySelector('button[aria-label="Settle"]')
          ?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      });
      expect(onSettleUpdatedItem).toHaveBeenCalledTimes(1);
      expect(onSettleUpdatedItem).toHaveBeenCalledWith('custom-active');
      expect(onArchiveUpdatedItem).not.toHaveBeenCalled();

      const customMenuItems = await openRowContextMenu('custom-settled');
      expect(customMenuItems.map((entry) => entry.textContent)).toContain('Archive Session');
      const settleMenuItem = customMenuItems.find((entry) => entry.textContent === 'Settle');
      expect(settleMenuItem).toBeDefined();
      flushSync(() => settleMenuItem?.click());
      expect(onSettleUpdatedItem).toHaveBeenCalledTimes(2);
      expect(onSettleUpdatedItem).toHaveBeenLastCalledWith('custom-settled');

      await flushFrame();
      const defaultMenuItems = await openRowContextMenu('default-pinned');
      expect(defaultMenuItems.map((entry) => entry.textContent)).toContain('Settle');
      expect(defaultMenuItems.map((entry) => entry.textContent)).toContain('Archive Session');

      flushSync(() => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      await flushFrame();
      const carriedMenuItems = await openRowContextMenu('carried-child');
      expect(carriedMenuItems.map((entry) => entry.textContent)).toContain('Settle');
      expect(carriedMenuItems.map((entry) => entry.textContent)).toContain('Archive Session');
    });

    it('lets a named section return a row to Focus in workspace mode without pinning it', async () => {
      const row = makeRow('named', { isPinned: true });
      renderSidebar({
        organizeMode: 'workspace',
        pinnedItems: [row],
        pinnedSections: [{ id: 'work', name: 'Work', items: [row] }],
        onToggleUpdatedItemPinned: vi.fn(),
        onMoveUpdatedItemToFocus: vi.fn(),
        onSnoozeUpdatedItem: vi.fn(),
        onSettleUpdatedItem: vi.fn(),
      });
      const labels = (await openRowContextMenu('named')).map((entry) => entry.textContent);
      expect(labels).toEqual(
        expect.arrayContaining(['Move to Focus', 'Later', 'Settle', 'Pin Session'])
      );
      expect(labels).not.toContain('Unpin Session');
    });

    it('uses Settle across views and hides hover actions on mobile', async () => {
      const customRow = makeRow('custom-row', { isPinned: true });
      const sharedProps: Partial<LoroSidebarProps> = {
        statusNow: new Date(nowMs),
        pinnedItems: [customRow],
        pinnedSections: [
          { id: null, name: 'Pinned', items: [] },
          { id: 'maintenance', name: 'Maintenance', items: [customRow] },
        ],
        onArchiveUpdatedItem: vi.fn(),
      };

      renderSidebar({ ...sharedProps, organizeMode: 'status', onSettleUpdatedItem: undefined });
      expect(
        rowOf('custom-row').querySelector('button[aria-label="Archive session"]')
      ).not.toBeNull();
      expect(rowOf('custom-row').querySelector('button[aria-label="Settle"]')).toBeNull();

      for (const organizeMode of ['updated', 'workspace'] as const) {
        flushSync(() => {
          root?.render(
            <LoroSidebar
              {...baseProps}
              {...sharedProps}
              organizeMode={organizeMode}
              onSettleUpdatedItem={vi.fn()}
            />
          );
        });
        expect(rowOf('custom-row').querySelector('button[aria-label="Settle"]')).not.toBeNull();
        expect(
          rowOf('custom-row').querySelector('button[aria-label="Archive session"]')
        ).toBeNull();
        const menuItems = await openRowContextMenu('custom-row');
        expect(menuItems.map((entry) => entry.textContent)).toContain('Settle');
        flushSync(() => {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });
        await flushFrame();
      }

      flushSync(() => {
        root?.render(
          <ForceMobileLayoutProvider force>
            <LoroSidebar
              {...baseProps}
              {...sharedProps}
              organizeMode="status"
              onSettleUpdatedItem={vi.fn()}
            />
          </ForceMobileLayoutProvider>
        );
      });
      expect(rowOf('custom-row').querySelector('button[aria-label="Settle"]')).toBeNull();
    });
  });

  describe('Move to Section across sidebar modes and menus', () => {
    const readOnlySharing = {
      visibility: 'team' as const,
      access: 'read' as const,
      canManage: false,
      machineId: null,
      localProjectId: null,
      machineName: null,
      projectName: null,
    };

    const closeMenu = async () => {
      flushSync(() => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      await flushFrame();
    };

    const openSubmenuFromRow = async (
      row: Element,
      via: 'contextmenu' | 'more'
    ): Promise<HTMLElement[]> => {
      if (via === 'more') {
        const button = row.querySelector<HTMLButtonElement>('button[aria-label="More actions"]');
        expect(button).not.toBeNull();
        flushSync(() => {
          button!.click();
        });
      } else {
        flushSync(() => {
          row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, button: 2 }));
        });
      }
      await flushFrame();
      const trigger = menuItems().find((item) => item.textContent === 'Move to Section');
      expect(trigger).toBeDefined();
      flushSync(() => trigger!.click());
      await flushFrame();
      return menuItems();
    };

    it('exposes Move to Section on Status Focus, Later, and Settled rows via right-click and More button, unhiding hidden sections', async () => {
      const nowMs = Date.parse('2026-11-20T00:00:00Z');
      vi.setSystemTime(nowMs);
      const onDropItem = vi.fn();
      const onSetPinSectionHidden = vi.fn();
      const focusItem: SidebarUpdatedItem = {
        ...pinnedItem,
        id: 'focus-row',
        title: 'Focus row',
        isPinned: false,
      };
      const laterItem: SidebarUpdatedItem = {
        ...pinnedItem,
        id: 'later-row',
        title: 'Later row',
        isPinned: false,
        snoozedUntil: nowMs + 3_600_000,
      };
      const settledItem: SidebarUpdatedItem = {
        ...pinnedItem,
        id: 'settled-row',
        title: 'Settled row',
        isPinned: false,
        settledAt: nowMs - 60_000,
      };
      renderSidebar({
        organizeMode: 'status',
        statusNow: new Date(nowMs),
        pinnedItems: [],
        pinnedSections: [
          { id: null, name: 'Pinned', items: [] },
          { id: 'maintenance', name: 'Maintenance', items: [] },
        ],
        hiddenPinSectionKeys: { maintenance: true },
        onSetPinSectionHidden,
        updatedItems: [focusItem, laterItem, settledItem],
        updatedBucketsCollapsed: { focus: false, later: false, settled: false },
        onToggleUpdatedBucket: () => {},
        onDropFocusItem: () => {},
        pinSectionActions: {
          onDropItem,
          onMoveSection: () => {},
          onCreateSection: () => {},
          onRenameSection: () => {},
          onDeleteSection: () => {},
        },
      });

      for (const [id, via] of [
        ['focus-row', 'contextmenu'],
        ['focus-row', 'more'],
        ['later-row', 'contextmenu'],
        ['settled-row', 'more'],
      ] as const) {
        const row = container!.querySelector(`[data-sidebar-updated-id="${id}"]`)!;
        const items = await openSubmenuFromRow(row, via);
        const pinnedTarget = items.find((item) => item.textContent === 'Pinned');
        const customTarget = items.find((item) => item.textContent === 'Maintenance');
        expect(pinnedTarget?.getAttribute('aria-disabled')).not.toBe('true');
        expect(customTarget?.getAttribute('aria-disabled')).not.toBe('true');
        flushSync(() => customTarget!.click());
        await flushFrame();
        expect(onDropItem).toHaveBeenLastCalledWith(id, 'maintenance', 0);
        expect(onSetPinSectionHidden).toHaveBeenLastCalledWith('maintenance', false);
      }
    });

    it('creates a new section and moves a row into it even when no pinned items or sections exist', async () => {
      const onCreateSection = vi.fn();
      const focusItem: SidebarUpdatedItem = {
        ...pinnedItem,
        id: 'solo-row',
        title: 'Solo row',
        isPinned: false,
      };
      renderSidebar({
        organizeMode: 'status',
        pinnedItems: [],
        pinnedSections: [],
        updatedItems: [focusItem],
        updatedBucketsCollapsed: { focus: false },
        onDropFocusItem: () => {},
        pinSectionActions: {
          onDropItem: () => {},
          onMoveSection: () => {},
          onCreateSection,
          onRenameSection: () => {},
          onDeleteSection: () => {},
        },
      });

      const row = container!.querySelector('[data-sidebar-updated-id="solo-row"]')!;
      const items = await openSubmenuFromRow(row, 'more');
      const createItem = items.find((item) => item.textContent === 'New Section…');
      expect(createItem).toBeDefined();
      flushSync(() => createItem!.click());
      await flushFrame();
      const input = document.querySelector<HTMLInputElement>('input[aria-label="Section name"]');
      expect(input).not.toBeNull();
      flushSync(() => {
        const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        setValue?.call(input, 'Inbox');
        input?.dispatchEvent(new Event('input', { bubbles: true }));
      });
      flushSync(() => {
        input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      });
      await flushFrame();
      expect(onCreateSection).toHaveBeenCalledWith('Inbox', 'solo-row');
    });

    it('exposes Move to Section in Updated mode (recency and Settled) and Workspace mode (SessionList and Settled)', async () => {
      const nowMs = Date.parse('2026-11-20T00:00:00Z');
      vi.setSystemTime(nowMs);
      const onDropItem = vi.fn();
      const activeItem: SidebarUpdatedItem = {
        ...pinnedItem,
        id: 'active-row',
        title: 'Active row',
        isPinned: false,
      };
      const settledItem: SidebarUpdatedItem = {
        ...pinnedItem,
        id: 'settled-row',
        title: 'Settled row',
        isPinned: false,
        settledAt: nowMs - 60_000,
      };
      const statusTiers = buildStatusViewTiers(
        [toStatusViewSession(activeItem), toStatusViewSession(settledItem)],
        nowMs
      );
      const sectionActions = {
        onDropItem,
        onMoveSection: () => {},
        onCreateSection: () => {},
        onRenameSection: () => {},
        onDeleteSection: () => {},
      };

      renderSidebar({
        organizeMode: 'updated',
        pinnedItems: [],
        pinnedSections: [
          { id: null, name: 'Pinned', items: [] },
          { id: 'ops', name: 'Ops', items: [] },
        ],
        updatedItems: [activeItem, settledItem],
        statusTiers,
        updatedBucketsCollapsed: { all: false, settled: false },
        pinSectionActions: sectionActions,
      });

      for (const id of ['active-row', 'settled-row']) {
        const row = container!.querySelector(`[data-sidebar-updated-id="${id}"]`)!;
        const items = await openSubmenuFromRow(row, 'contextmenu');
        flushSync(() => items.find((item) => item.textContent === 'Ops')!.click());
        await flushFrame();
        expect(onDropItem).toHaveBeenLastCalledWith(id, 'ops', 0);
      }

      flushSync(() => {
        root?.render(
          <LoroSidebar
            {...baseProps}
            organizeMode="workspace"
            pinnedItems={[]}
            pinnedSections={[
              { id: null, name: 'Pinned', items: [] },
              { id: 'ops', name: 'Ops', items: [] },
            ]}
            updatedItems={[settledItem]}
            statusTiers={statusTiers}
            updatedBucketsCollapsed={{ settled: false }}
            pinSectionActions={sectionActions}
            sessionListProps={{
              repos: [{ repoFullName: 'acme/app', collapsed: false }],
              sessions: [
                {
                  sessionId: 'repo-row',
                  title: 'Repo row',
                  repoFullName: 'acme/app',
                  branchName: 'main',
                  prUrl: null,
                  latestMessageAt: new Date(nowMs),
                  addedLines: 0,
                  deletedLines: 0,
                  isWorking: false,
                  hasUnreadMessages: false,
                  isOffline: false,
                  isWaitingPermission: false,
                },
                {
                  sessionId: 'chat-row',
                  title: 'Chat row',
                  repoFullName: null,
                  branchName: '',
                  prUrl: null,
                  latestMessageAt: new Date(nowMs),
                  addedLines: 0,
                  deletedLines: 0,
                  isWorking: false,
                  hasUnreadMessages: false,
                  isOffline: false,
                  isWaitingPermission: false,
                },
              ],
            }}
          />
        );
      });

      for (const [selector, id] of [
        ['[data-sidebar-session-id="repo-row"]', 'repo-row'],
        ['[data-sidebar-session-id="chat-row"]', 'chat-row'],
        ['[data-sidebar-updated-id="settled-row"]', 'settled-row'],
      ] as const) {
        const row = container!.querySelector(selector)!;
        const items = await openSubmenuFromRow(row, 'contextmenu');
        flushSync(() => items.find((item) => item.textContent === 'Ops')!.click());
        await flushFrame();
        expect(onDropItem).toHaveBeenLastCalledWith(id, 'ops', 0);
      }
    });

    it('hides Move to Section on read-only snoozed or settled rows while keeping it on active read-only rows', async () => {
      const nowMs = Date.parse('2026-11-20T00:00:00Z');
      vi.setSystemTime(nowMs);
      const rows: SidebarUpdatedItem[] = [
        {
          ...pinnedItem,
          id: 'ro-active',
          title: 'RO Active',
          isPinned: false,
          sharing: readOnlySharing,
        },
        {
          ...pinnedItem,
          id: 'ro-snoozed',
          title: 'RO Snoozed',
          isPinned: false,
          snoozedUntil: nowMs + 3_600_000,
          sharing: readOnlySharing,
        },
        {
          ...pinnedItem,
          id: 'ro-settled',
          title: 'RO Settled',
          isPinned: false,
          settledAt: nowMs - 60_000,
          sharing: readOnlySharing,
        },
      ];
      renderSidebar({
        organizeMode: 'status',
        statusNow: new Date(nowMs),
        pinnedItems: [],
        pinnedSections: [
          { id: null, name: 'Pinned', items: [] },
          { id: 'ops', name: 'Ops', items: [] },
        ],
        updatedItems: rows,
        updatedBucketsCollapsed: { focus: false, later: false, settled: false },
        onDropFocusItem: () => {},
        onCopyUpdatedItemUrl: () => {},
        pinSectionActions: {
          onDropItem: () => {},
          onMoveSection: () => {},
          onCreateSection: () => {},
          onRenameSection: () => {},
          onDeleteSection: () => {},
        },
      });

      const activeRow = container!.querySelector('[data-sidebar-updated-id="ro-active"]')!;
      flushSync(() => {
        activeRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, button: 2 }));
      });
      await flushFrame();
      expect(menuItems().map((item) => item.textContent)).toContain('Move to Section');
      await closeMenu();

      for (const id of ['ro-snoozed', 'ro-settled']) {
        const row = container!.querySelector(`[data-sidebar-updated-id="${id}"]`)!;
        flushSync(() => {
          row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, button: 2 }));
        });
        await flushFrame();
        expect(menuItems().map((item) => item.textContent)).not.toContain('Move to Section');
        await closeMenu();
      }
    });

    it('hides customized optional nav entries and offers Hide / Customize context menu actions', async () => {
      const onHideNavItem = vi.fn();
      const onCustomizeSidebarNav = vi.fn();

      renderSidebar({
        onHomeClicked: () => {},
        onBotClicked: () => {},
        onTodayClicked: () => {},
        onPullRequestsClicked: () => {},
        onSchedulesClicked: () => {},
        hiddenNavItems: ['schedules'],
        onHideNavItem,
        onCustomizeSidebarNav,
      });

      const navButton = (label: string) =>
        Array.from(container!.querySelectorAll<HTMLButtonElement>('button')).find((button) =>
          button.textContent?.includes(label)
        );

      expect(navButton('Home')).toBeTruthy();
      expect(navButton('Bot')).toBeTruthy();
      expect(navButton('Today')).toBeTruthy();
      expect(navButton('Pull Requests')).toBeTruthy();
      expect(navButton('Schedules')).toBeUndefined();
      expect(navButton('Search')).toBeTruthy();

      // Right-clicking Pull Requests opens Hide from sidebar + Customize sidebar…
      flushSync(() => {
        navButton('Pull Requests')!.dispatchEvent(
          new MouseEvent('contextmenu', { bubbles: true, button: 2 })
        );
      });
      await flushFrame();
      const prMenu = menuItems();
      expect(prMenu.map((item) => item.textContent)).toEqual([
        'Hide from sidebar',
        'Customize sidebar…',
      ]);
      flushSync(() => {
        prMenu[0]!.click();
      });
      await flushFrame();
      expect(onHideNavItem).toHaveBeenCalledWith('prs');

      // Right-clicking a core item (Search) only shows Customize sidebar… (cannot hide core nav)
      flushSync(() => {
        navButton('Search')!.dispatchEvent(
          new MouseEvent('contextmenu', { bubbles: true, button: 2 })
        );
      });
      await flushFrame();
      const searchMenu = menuItems();
      expect(searchMenu.map((item) => item.textContent)).toEqual(['Customize sidebar…']);
      flushSync(() => {
        searchMenu[0]!.click();
      });
      await flushFrame();
      expect(onCustomizeSidebarNav).toHaveBeenCalledTimes(1);
    });

    it('keeps a direct New chat button in the Sessions list when Bot mode rail is active, hides it on the Bot list, and preserves the + menu', async () => {
      registerBuiltInCommands();
      const railHost = document.createElement('div');
      document.body.appendChild(railHost);
      const onHomeClicked = vi.fn();
      const onCreateBot = vi.fn();
      const onAddProvider = vi.fn();
      const onConnectFolder = vi.fn();
      const onConnectGithub = vi.fn();
      const onInviteClicked = vi.fn();

      const makeRail = (section: 'session' | 'bot'): NonNullable<LoroSidebarProps['rail']> => ({
        container: railHost,
        section,
        sectionIsCurrent: true,
        onSectionClicked: () => {},
        botBadge: 0,
        botList: <div data-testid="bot-list-stub">Bots</div>,
        onCreateBot,
        onAddProvider,
        onConnectFolder,
        onConnectGithub,
      });

      try {
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);

        const renderInFrame = (
          props: Partial<LoroSidebarProps>,
          { shared = true, todayFirst = false }: { shared?: boolean; todayFirst?: boolean } = {}
        ) => {
          flushSync(() => {
            root?.render(
              <WorkspaceColumns shared={shared} mode="list" todayFirst={todayFirst}>
                <LoroSidebar
                  {...baseProps}
                  labels={{ home: 'New chat' }}
                  activeNav="home"
                  onHomeClicked={onHomeClicked}
                  onInviteClicked={onInviteClicked}
                  onTodayClicked={() => {}}
                  onPullRequestsClicked={() => {}}
                  onSchedulesClicked={() => {}}
                  {...props}
                />
              </WorkspaceColumns>
            );
          });
        };

        // 1. Desktop rail mode — Sessions section: standalone New chat button + shortcut + intact + menu.
        renderInFrame({ rail: makeRail('session') });
        const sessionList = container.querySelector('[data-rail-list="session"]');
        expect(sessionList).not.toBeNull();
        const sessionButtons = Array.from(sessionList!.querySelectorAll<HTMLButtonElement>('button'));
        const newChatButton = sessionButtons.find((btn) =>
          btn.textContent?.includes('New chat')
        );
        expect(newChatButton).toBeTruthy();
        expect(newChatButton!.querySelector('[data-sidebar-binding-pill]')).not.toBeNull();
        // Rail-owned entries stay on the rail and do not duplicate inside the Sessions list.
        for (const label of ['Today', 'Pull Requests', 'Schedules', 'Search']) {
          expect(sessionButtons.find((btn) => btn.textContent?.includes(label))).toBeUndefined();
        }
        flushSync(() => {
          newChatButton!.click();
        });
        expect(onHomeClicked).toHaveBeenCalledTimes(1);

        // + menu remains intact in the shared toolbar.
        const createTrigger = container.querySelector<HTMLButtonElement>('[data-rail-create]');
        expect(createTrigger).not.toBeNull();
        flushSync(() => {
          createTrigger!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
          createTrigger!.click();
        });
        await flushFrame();
        expect(menuItems().map((item) => item.textContent)).toEqual(
          expect.arrayContaining([
            'Invite members',
            'Connect folder',
            'Connect a GitHub repository',
            'Create Bot',
            'Add AI provider',
          ])
        );
        expect(menuItems().some((item) => item.textContent?.includes('New chat'))).toBe(true);
        flushSync(() => {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });
        await flushFrame();

        // 2. Desktop rail mode with Pinned Today (header hidden): New chat stays visible and clickable.
        renderInFrame({ rail: makeRail('session') }, { shared: true, todayFirst: true });
        const pinnedTodayNewChat = Array.from(
          container.querySelector('[data-rail-list="session"]')!.querySelectorAll<HTMLButtonElement>(
            'button'
          )
        ).find((btn) => btn.textContent?.includes('New chat'));
        expect(pinnedTodayNewChat).toBeTruthy();
        flushSync(() => {
          pinnedTodayNewChat!.click();
        });
        expect(onHomeClicked).toHaveBeenCalledTimes(2);

        // 3. Compact overlay rail mode (no shared RailHeaderContext): New chat stays visible and clickable.
        renderInFrame({ rail: makeRail('session'), overlay: true }, { shared: false });
        const overlayNewChat = Array.from(
          container.querySelector('[data-rail-list="session"]')!.querySelectorAll<HTMLButtonElement>(
            'button'
          )
        ).find((btn) => btn.textContent?.includes('New chat'));
        expect(overlayNewChat).toBeTruthy();
        flushSync(() => {
          overlayNewChat!.click();
        });
        expect(onHomeClicked).toHaveBeenCalledTimes(3);

        // 4. Desktop rail mode — Bot section: Bot list renders without the Sessions New chat row.
        renderInFrame({ rail: makeRail('bot') });
        const botList = container.querySelector('[data-rail-list="bot"]');
        expect(botList).not.toBeNull();
        expect(botList!.querySelector('[data-testid="bot-list-stub"]')).not.toBeNull();
        expect(
          Array.from(botList!.querySelectorAll<HTMLButtonElement>('button')).find((btn) =>
            btn.textContent?.includes('New chat')
          )
        ).toBeUndefined();
        expect(container.querySelector('[data-rail-create]')).not.toBeNull();
      } finally {
        unregisterBuiltInCommands();
        railHost.remove();
      }
    });
  });
});

describe('pinned row drag planning', () => {
  const order = () => ({ default: ['a', 'b'], maintenance: ['m1', 'm2', 'm3'] });

  it('moves a row into another section at the dropped index', () => {
    expect(moveRowIntoSection(order(), 'a', 'maintenance', 1)).toEqual({
      default: ['b'],
      maintenance: ['m1', 'a', 'm2', 'm3'],
    });
    expect(moveRowIntoSection(order(), 'a', 'maintenance', 3)).toEqual({
      default: ['b'],
      maintenance: ['m1', 'm2', 'm3', 'a'],
    });
  });

  it('reorders within a section, counting the index among the other rows', () => {
    expect(moveRowIntoSection(order(), 'm1', 'maintenance', 2)).toEqual({
      default: ['a', 'b'],
      maintenance: ['m2', 'm3', 'm1'],
    });
  });
});

describe('LoroSidebar canonical navigation projection', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(async () => {
    await initI18n('en');
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  });

  afterEach(() => {
    if (root) {
      flushSync(() => root?.unmount());
    }
    root = undefined;
    container?.remove();
    container = undefined;
    vi.restoreAllMocks();
  });

  it('renders bounded canonical pinned/status rows and triggers Show more when server hasAfter is true', () => {
    const loadMoreRoots = vi.fn(async () => undefined);
    const navSource: NavigationSidebarSource = {
      layoutRevision: 3,
      groups: {
        layoutRevision: 3,
        items: [
          { key: 'pinned', kind: 'pinned', label: 'Pinned', count: 5, countKind: 'atLeast' },
          { key: 'focus', kind: 'focus', label: 'Focus', count: 5, countKind: 'atLeast' },
        ],
        after: null,
        hasAfter: false,
        isLoadingMore: false,
      },
      rootsByGroup: {
        pinned: {
          layoutRevision: 3,
          items: [
            {
              id: 'pin-1',
              kind: 'chat',
              title: 'Canonical Pinned Row',
              groupKey: 'pinned',
              latestMessageAt: 1_700_000_000_000,
              hasChildren: false,
              isPinned: true,
            },
          ],
          after: 'pin-1',
          hasAfter: true,
          isLoadingMore: false,
        },
        focus: {
          layoutRevision: 3,
          items: [
            {
              id: 'focus-1',
              kind: 'chat',
              title: 'Canonical Focus Row',
              groupKey: 'focus',
              latestMessageAt: 1_700_000_000_100,
              hasChildren: false,
              canManage: true,
            },
          ],
          after: 'focus-1',
          hasAfter: true,
          isLoadingMore: false,
        },
      },
      childrenByParent: {},
      expandedGroups: new Set(['pinned', 'focus']),
      expandedParents: new Set(),
      isInvalidated: false,
      isLoading: false,
      error: null,
      setGroupExpanded: () => undefined,
      toggleGroup: () => undefined,
      setParentExpanded: () => undefined,
      toggleParent: () => undefined,
      loadMoreGroups: async () => undefined,
      loadMoreRoots,
      loadMoreChildren: async () => undefined,
      locate: async () => null,
      moveSession: async () => undefined,
      moveSection: async () => undefined,
    };

    const projection = buildCanonicalSidebarProjection(navSource);
    const onShowMorePinSection = (sectionKey: string) => {
      const groupKey = projection.groupKeyByPinSectionKey[sectionKey];
      if (groupKey) void loadMoreRoots(groupKey);
    };
    const onShowMoreUpdatedRows = (bucketKey: string) => {
      const groupKey =
        projection.groupKeyByBucket[bucketKey as keyof typeof projection.groupKeyByBucket];
      if (groupKey) void loadMoreRoots(groupKey);
    };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    flushSync(() => {
      root!.render(
        <LoroSidebar
          {...baseProps}
          organizeMode="status"
          pinnedItems={projection.pinnedItems}
          pinnedSections={projection.pinnedSections}
          pinnedHasMore={projection.pinnedHasMore}
          pinnedRevealedRows={projection.pinnedRevealedRowsOverride}
          onShowMorePinSection={onShowMorePinSection}
          updatedItems={projection.updatedItems}
          statusTiers={projection.statusTiers}
          updatedHasMoreByBucket={projection.updatedHasMoreByBucket}
          updatedRevealedRows={projection.updatedRevealedRowsOverride}
          onShowMoreUpdatedRows={onShowMoreUpdatedRows}
          hasUnreadItems={projection.hasUnread}
        />
      );
    });

    expect(container.textContent).toContain('Canonical Pinned Row');
    expect(container.textContent).toContain('Canonical Focus Row');

    const showMoreButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[data-sidebar-updated-show-more]')
    );
    expect(showMoreButtons.length).toBe(2);
    flushSync(() => {
      showMoreButtons[0]!.click();
      showMoreButtons[1]!.click();
    });
    expect(loadMoreRoots).toHaveBeenCalledWith('pinned');
    expect(loadMoreRoots).toHaveBeenCalledWith('focus');
  });

  it('renders collapsed Later/Settled server counts (exact & atLeast) and never shows empty state in workspace mode', () => {
    const navSource: NavigationSidebarSource = {
      layoutRevision: 4,
      groups: {
        layoutRevision: 4,
        items: [
          {
            key: 'later',
            kind: 'later',
            label: 'Later',
            count: 4,
            countKind: 'exact',
            collapsedByDefault: true,
          },
          {
            key: 'settled',
            kind: 'settled',
            label: 'Settled',
            count: 12,
            countKind: 'atLeast',
            collapsedByDefault: true,
          },
        ],
        after: null,
        hasAfter: false,
        isLoadingMore: false,
      },
      rootsByGroup: {},
      childrenByParent: {},
      expandedGroups: new Set(),
      expandedParents: new Set(),
      isInvalidated: false,
      isLoading: false,
      error: null,
      setGroupExpanded: () => undefined,
      toggleGroup: () => undefined,
      setParentExpanded: () => undefined,
      toggleParent: () => undefined,
      loadMoreGroups: async () => undefined,
      loadMoreRoots: async () => undefined,
      loadMoreChildren: async () => undefined,
      locate: async () => null,
      moveSession: async () => undefined,
      moveSection: async () => undefined,
    };

    const projection = buildCanonicalSidebarProjection(navSource);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    flushSync(() => {
      root!.render(
        <LoroSidebar
          {...baseProps}
          organizeMode="workspace"
          pinnedItems={[]}
          pinnedSections={[]}
          updatedItems={projection.updatedItems}
          statusTiers={projection.statusTiers}
          updatedBucketsCollapsed={{ later: true, settled: true }}
          updatedBucketCounts={projection.bucketCountByKey}
          hasCanonicalSidebarContent={projection.hasAnyGroups}
        />
      );
    });

    expect(container.querySelector('[data-sidebar-empty-state]')).toBeNull();
    expect(container.textContent).toContain('Later');
    expect(container.textContent).toContain('4');
    expect(container.textContent).toContain('Settled');
    expect(container.textContent).toContain('12+');
  });
});
