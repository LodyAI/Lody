// @vitest-environment jsdom

import { getDefaultStore } from 'jotai';
import { createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { createLocalPlatformProvider, createStaticStore } from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import {
  MobileHomeOnboarding,
  MobileHomeScreen,
} from '../src/components/mobile/mobile-home-screen';
import { MobileWorkspaceSwitcherSheet } from '../src/components/mobile/mobile-workspace-switcher-sheet';
import { developerModeEnabledAtom, rustDaemonBetaEnabledAtom } from '../src/atoms/settings';
import en from '../../../locales/en.json';
import { createTestI18n, withTestI18n } from './test-i18n';
import { initI18n } from '../src/i18n';
import { buildDaemonInstallCommands } from '../src/lib/daemon-installation';

describe('mobile-home-onboarding', () => {
  describe('MobileHomeOnboarding first-run guide', () => {
    let root: Root | undefined;
    let container: HTMLDivElement | undefined;

    afterEach(() => {
      if (root) {
        flushSync(() => {
          root?.unmount();
        });
      }
      root = undefined;
      container?.remove();
      container = undefined;
      vi.restoreAllMocks();
      Reflect.deleteProperty(navigator, 'clipboard');
      Reflect.deleteProperty(navigator, 'share');
    });

    function renderOnboarding(props: Parameters<typeof MobileHomeOnboarding>[0]) {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);

      flushSync(() => {
        root?.render(createElement(MobileHomeOnboarding, props));
      });
    }

    function click(element: Element) {
      flushSync(() => {
        element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
    }

    async function settleMicrotasks() {
      await new Promise((resolve) => setTimeout(resolve, 0));
      flushSync(() => {});
    }

    function findButton(text: string) {
      return Array.from(container?.querySelectorAll('button') ?? []).find((button) =>
        button.textContent?.includes(text)
      );
    }

    it('guides through the command path, the desktop path, and the follow-up steps', () => {
      renderOnboarding({ labels: {} });

      const text = container?.textContent ?? '';
      // The one-command path is the headline: the official installer, never npx.
      expect(text).toContain(buildDaemonInstallCommands().command);
      expect(text).not.toContain('npx');
      // The "what happens next" preview keeps the three follow-up steps.
      expect(container?.querySelectorAll('ol li')).toHaveLength(3);
      // The phone never links out to the download page — the desktop path
      // only ever copies or shares the link for the computer.
      expect(container?.querySelector('a[href]')).toBeNull();
    });

    it('keeps the standard install command for first-run onboarding even with the Rust daemon switch on', () => {
      // This command carries no credential: the installed daemon prints a sign-in link, which the
      // Rust daemon does not do, so the machine would never come online.
      const store = getDefaultStore();
      try {
        store.set(developerModeEnabledAtom, true);
        store.set(rustDaemonBetaEnabledAtom, true);
        renderOnboarding({ labels: {} });
        expect(container?.textContent).toContain(buildDaemonInstallCommands().command);
        expect(container?.textContent).not.toContain('--runtime');
      } finally {
        store.set(developerModeEnabledAtom, false);
        store.set(rustDaemonBetaEnabledAtom, false);
      }
    });

    it('copies the install command to the clipboard from the command pill', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText },
        configurable: true,
      });

      renderOnboarding({ labels: {} });
      const button = container?.querySelector<HTMLButtonElement>('button[data-copied]');
      expect(button).not.toBeNull();

      click(button!);
      await settleMicrotasks();

      expect(writeText).toHaveBeenCalledWith(buildDaemonInstallCommands().command);
      // The icon swaps Copy → Check; there is no "Copied" text label.
      const copied = container?.querySelector('button[data-copied="true"]');
      expect(copied).not.toBeNull();
      expect(copied?.querySelector('svg.lucide-check')).not.toBeNull();
    });
  });
});

describe('mobile-session-list-scroll-layer', () => {
  describe('mobile session list scrollbar layer', () => {
    let root: Root | undefined;
    let container: HTMLDivElement | undefined;

    beforeEach(async () => {
      await initI18n('en');
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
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
      delete window.__LODY_HORIZONTAL_DIVISION__;
      document.documentElement.style.removeProperty('--native-keyboard-height');
    });

    function render(node: ReactNode) {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      flushSync(() => root?.render(node));
    }

    function expectScrollbarStackingBoundary() {
      const scrollRegion = container?.querySelector('[data-mobile-session-list-scroll-region]');
      expect(scrollRegion).not.toBeNull();
      expect(scrollRegion?.classList).toContain('relative');
      expect(scrollRegion?.classList).toContain('z-0');
      expect(scrollRegion?.classList).toContain('overflow-y-auto');
    }

    it('keeps whole groups on opposite sides of a horizontal fold without duplicating rows', () => {
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
        function (this: HTMLElement) {
          const top = this.hasAttribute('data-horizontal-fold-home-body') ? 135 : 0;
          return {
            top,
            bottom: 951,
            left: 0,
            right: 669,
            width: 669,
            height: 951 - top,
            x: 0,
            y: top,
            toJSON: () => ({}),
          };
        }
      );
      window.__LODY_HORIZONTAL_DIVISION__ = { top: 455.5, height: 40, viewportHeight: 951 };
      const selected: string[] = [];
      render(
        <MobileHomeScreen
          workspace={{ id: 'workspace', name: 'Workspace' }}
          machines={[]}
          selectedTab="chat"
          localProjects={[]}
          githubRepositories={[]}
          chats={Array.from({ length: 8 }, (_, i) => ({
            id: `${i}`,
            title: `Chat ${i}`,
            isPinned: i < 2,
            openedByRowSessionId: i === 1 ? '0' : null,
          }))}
          onChatSelect={(id) => selected.push(id)}
        />
      );
      const shortcuts = container!.querySelector<HTMLElement>('[data-horizontal-fold-upper-list]')!;
      const fullList = container!.querySelector<HTMLElement>(
        '[data-mobile-session-list-scroll-region]'
      )!;
      expect(shortcuts).not.toBeNull();
      expect(shortcuts.style.flexBasis).toBe('320.5px');
      expect(shortcuts.textContent).toContain('Chat 0');
      expect(shortcuts.textContent).toContain('Chat 1');
      expect(fullList.textContent).not.toContain('Chat 0');
      expect(fullList.textContent).not.toContain('Chat 1');
      const showMore = Array.from(fullList.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Show more')
      )!;
      flushSync(() => showMore.click());
      expect(fullList.textContent).toContain('Chat 7');
      const firstChat = Array.from(shortcuts.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Chat 0')
      )!;
      flushSync(() => firstChat.click());
      expect(selected).toEqual(['0']);
      flushSync(() => {
        document.documentElement.style.setProperty('--native-keyboard-height', '380px');
        window.dispatchEvent(new Event('lody:keyboard-resize'));
      });
      expect(container!.querySelector('[data-horizontal-fold-upper-list]')).toBeNull();
      expect(fullList.textContent).toContain('Chat 7');
    });

    it('shares archive selection across panels and keeps it when unfolded', () => {
      vi.useFakeTimers();
      try {
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
          function (this: HTMLElement) {
            const top = this.hasAttribute('data-horizontal-fold-home-body') ? 135 : 0;
            return {
              top,
              bottom: 951,
              left: 0,
              right: 669,
              width: 669,
              height: 951 - top,
              x: 0,
              y: top,
              toJSON: () => ({}),
            };
          }
        );
        window.__LODY_HORIZONTAL_DIVISION__ = { top: 455.5, height: 40, viewportHeight: 951 };
        const deleted = vi.fn();
        render(
          <MobileHomeScreen
            workspace={{ id: 'workspace', name: 'Workspace' }}
            machines={[]}
            selectedTab="chat"
            localProjects={[]}
            githubRepositories={[]}
            showArchived
            onChatPermanentDelete={deleted}
            chats={Array.from({ length: 8 }, (_, i) => ({
              id: `${i}`,
              title: `Archive ${i}`,
              projectKey: i < 2 ? 'proj-a' : 'proj-b',
              projectLabel: i < 2 ? 'Alpha' : 'Beta',
            }))}
          />
        );
        const upper = container!.querySelector<HTMLElement>(
          '[data-horizontal-fold-archive-upper]'
        )!;
        const lower = container!.querySelector<HTMLElement>(
          '[data-mobile-session-list-scroll-region]'
        )!;
        expect(upper.textContent).toContain('Archive 0');
        expect(lower.textContent).not.toContain('Archive 0');
        expect(lower.textContent).toContain('Archive 2');
        const row = upper.querySelector<HTMLElement>('.mobile-project-conversation-row')!;
        flushSync(() =>
          row.dispatchEvent(
            new MouseEvent('pointerdown', { bubbles: true, clientX: 8, clientY: 8 })
          )
        );
        flushSync(() => vi.advanceTimersByTime(600));
        const selectAll = [...upper.querySelectorAll('button')].find((button) =>
          button.textContent?.includes('已选 1')
        )!;
        expect(selectAll).toBeTruthy();
        flushSync(() => selectAll.click());
        expect(upper.textContent).toContain('已选 8');
        expect(lower.textContent).toContain('Archive 7');
        flushSync(() => {
          document.documentElement.style.setProperty('--native-keyboard-height', '380px');
          window.dispatchEvent(new Event('lody:keyboard-resize'));
        });
        expect(container!.querySelector('[data-horizontal-fold-archive-upper]')).toBeNull();
        expect(container!.textContent).toContain('已选 8');
        flushSync(() => {
          document.documentElement.style.removeProperty('--native-keyboard-height');
          window.dispatchEvent(new Event('lody:keyboard-resize'));
        });
        expect(
          container!.querySelector('[data-horizontal-fold-archive-upper]')?.textContent
        ).toContain('已选 8');
        flushSync(() => {
          delete window.__LODY_HORIZONTAL_DIVISION__;
          window.dispatchEvent(new Event('lody:division-change'));
        });
        expect(container!.querySelector('[data-horizontal-fold-archive-upper]')).toBeNull();
        expect(container!.textContent).toContain('已选 8');
        expect(container!.textContent).toContain('Archive 7');
        expect(deleted).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

describe('mobile-home-header-layout', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(async () => {
    await initI18n('en');
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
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
    vi.stubGlobal(
      'ResizeObserver',
      class ResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
  });

  afterEach(() => {
    if (root) {
      flushSync(() => root?.unmount());
    }
    root = undefined;
    container?.remove();
    container = undefined;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function render(node: ReactNode) {
    if (!container) {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    }
    flushSync(() => root?.render(node));
  }

  it('caps header trailing buttons to Today and Settings and bounds status pill inside the middle slot', () => {
    vi.useFakeTimers();
    const baseProps = {
      workspace: { id: 'ws-1', name: 'Lody' },
      machines: [],
      selectedTab: 'chat' as const,
      localProjects: [],
      githubRepositories: [],
      chats: [{ id: 'c1', title: 'First chat' }],
      onWorkspaceMenuOpen: vi.fn(),
      onTodayOpen: vi.fn(),
      onSettingsOpen: vi.fn(),
      onShowArchivedToggle: vi.fn(),
      onAddLocalProject: vi.fn(),
      onAddGitHubRepository: vi.fn(),
      labels: {
        todayEntry: 'Today',
        settingsTab: 'Settings',
        archiveToggleLabel: 'Archived',
        filterBarToggleLabel: 'Filters',
        addProjectMenu: 'Add project',
        connectionBanner: { reconnecting: 'Reconnecting…' },
      },
    };

    render(<MobileHomeScreen {...baseProps} connectionUiState="online" />);

    const trailing = container!.querySelector('[data-mobile-home-header-trailing]')!;
    const trailingButtons = Array.from(trailing.querySelectorAll('button')).map((b) =>
      b.getAttribute('aria-label')
    );
    expect(trailingButtons).toEqual(['Today', 'Settings']);
    expect(container!.querySelector('[data-mobile-home-status-overlay]')).toBeNull();

    render(<MobileHomeScreen {...baseProps} connectionUiState="reconnecting" />);
    // Search fades out first; status pill waits for HEADER_SEARCH_EXIT_MS before mounting.
    expect(container!.querySelector('[data-mobile-home-status-overlay]')).toBeNull();
    flushSync(() => {
      vi.advanceTimersByTime(150);
    });

    const center = container!.querySelector('[data-mobile-home-header-center]')!;
    const statusOverlay = center.querySelector('[data-mobile-home-status-overlay]');
    expect(statusOverlay).not.toBeNull();
    expect(statusOverlay?.textContent).toContain('Reconnecting…');
    expect(trailing.contains(statusOverlay)).toBe(false);
  });

  it('moves Archive into the Chat filter bar and shows a one-tap exit chip when archived is active', () => {
    const onShowArchivedToggle = vi.fn();
    const baseProps = {
      workspace: { id: 'ws-1', name: 'Lody' },
      machines: [],
      selectedTab: 'chat' as const,
      localProjects: [],
      githubRepositories: [],
      chats: [{ id: 'c1', title: 'First chat' }],
      onShowArchivedToggle,
      labels: {
        archiveToggleLabel: 'Archived',
        filterBarToggleLabel: 'Filters',
      },
    };

    render(<MobileHomeScreen {...baseProps} showArchived={false} />);

    // Archive is not in the top header.
    const header = container!.querySelector('header')!;
    expect(header.querySelector('button[aria-label="Archived"]')).toBeNull();

    // Opening the Chat filter bar reveals the Archived toggle pill.
    const filterToggle = container!.querySelector<HTMLButtonElement>(
      'button[aria-label="Filters"]'
    )!;
    expect(filterToggle).not.toBeNull();
    flushSync(() => filterToggle.click());

    const archivePill = Array.from(container!.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Archived'
    )!;
    expect(archivePill).not.toBeNull();
    expect(archivePill.getAttribute('aria-pressed')).toBe('false');
    flushSync(() => archivePill.click());
    expect(onShowArchivedToggle).toHaveBeenCalledTimes(1);

    // Close the filter bar and switch to archived mode: a one-tap active Archive chip stays reachable.
    flushSync(() => filterToggle.click());
    render(<MobileHomeScreen {...baseProps} showArchived />);
    const activeExit = container!.querySelector<HTMLButtonElement>(
      'button[aria-label="Archived"][aria-pressed="true"]'
    )!;
    expect(activeExit).not.toBeNull();
    expect(header.contains(activeExit)).toBe(false);
    flushSync(() => activeExit.click());
    expect(onShowArchivedToggle).toHaveBeenCalledTimes(2);
  });

  it('shows the first steps where the chats will be, until there is one', () => {
    const baseProps = {
      workspace: { id: 'ws-1', name: 'Acme' },
      machines: [{ id: 'm1', name: 'lin-desktop', isOnline: true }],
      selectedTab: 'chat' as const,
      localProjects: [],
      githubRepositories: [],
      chats: [],
      firstTask: <p data-first-task />,
    };
    const shows = (props: Partial<Parameters<typeof MobileHomeScreen>[0]>) => {
      render(<MobileHomeScreen {...baseProps} {...props} />);
      return container!.querySelector('[data-first-task]') !== null;
    };
    expect(shows({})).toBe(true);
    // The guide to a first machine comes before them.
    expect(shows({ machines: [] })).toBe(false);
    expect(shows({ chats: [{ id: 'c1', title: 'First chat' }] })).toBe(false);
    // An empty archive or filter says so itself.
    expect(shows({ showArchived: true })).toBe(false);
    expect(shows({ hasActiveChatFilters: true })).toBe(false);
  });

  it('places Add project on the Projects sub-tab row instead of the top header', () => {
    render(
      <MobileHomeScreen
        workspace={{ id: 'ws-1', name: 'Lody' }}
        machines={[]}
        selectedTab="projects"
        selectedProjectsSubTab="local"
        localProjects={[]}
        githubRepositories={[]}
        chats={[]}
        onTodayOpen={vi.fn()}
        onSettingsOpen={vi.fn()}
        onAddLocalProject={vi.fn()}
        onAddGitHubRepository={vi.fn()}
        labels={{
          todayEntry: 'Today',
          settingsTab: 'Settings',
          addProjectMenu: 'Add project',
        }}
      />
    );

    const header = container!.querySelector('header')!;
    expect(header.querySelector('button[aria-label="Add project"]')).toBeNull();
    const addProjectButton = container!.querySelector<HTMLButtonElement>(
      'button[aria-label="Add project"]'
    );
    expect(addProjectButton).not.toBeNull();
    expect(header.contains(addProjectButton)).toBe(false);
  });

  it('lets other devices in from the workspace sheet and says which workspace is not open here', () => {
    const i18n = createTestI18n({ language: 'en' });
    i18n.addResourceBundle('en', 'translation', en);
    const onOpenChange = vi.fn();
    const onSelect = vi.fn();
    const onAddPhone = vi.fn();
    const onAddComputer = vi.fn();
    const platform = createLocalPlatformProvider({
      session: createStaticStore({ status: 'loading' }),
      workspaces: createStaticStore({ status: 'loading' }),
    });
    const show = (canAdd: boolean) =>
      render(
        withTestI18n(
          <PlatformContext.Provider value={platform}>
            <MobileWorkspaceSwitcherSheet
              open
              onOpenChange={onOpenChange}
              workspaces={[
                { id: 'ws-1', name: 'Personal', isActive: true },
                { id: 'ws-2', name: 'Cipher', encrypted: true },
              ]}
              unopened={[{ workspaceId: 'ws-2' }]}
              onSelect={onSelect}
              onAddPhone={canAdd ? onAddPhone : undefined}
              onAddComputer={canAdd ? onAddComputer : undefined}
            />
          </PlatformContext.Provider>,
          i18n
        )
      );
    const button = (label: string) =>
      Array.from(document.body.querySelectorAll('button')).find((b) =>
        b.textContent?.includes(label)
      );

    show(true);
    flushSync(() => button('Add a phone')!.click());
    expect(onAddPhone).toHaveBeenCalledTimes(1);
    flushSync(() => button('Add a computer')!.click());
    expect(onAddComputer).toHaveBeenCalledTimes(1);
    expect(button('Personal')!.textContent).not.toContain('Not open on this phone yet');
    expect(button('Cipher')!.textContent).toContain('Not open on this phone yet');
    // Its page is where the way in is.
    flushSync(() => button('Cipher')!.click());
    expect(onSelect).toHaveBeenCalledWith('ws-2');
    expect(onOpenChange.mock.calls).toEqual([[false], [false], [false]]);
    show(false);
    expect(button('Add a phone')).toBeUndefined();
    expect(button('Add a computer')).toBeUndefined();
  });

  it('uses default i18n action copy and renders the encrypted mark only on encrypted workspaces', () => {
    const i18n = createTestI18n({ language: 'en' });
    i18n.addResourceBundle('en', 'translation', en);
    const onOpenChange = vi.fn();
    const onCreateWorkspace = vi.fn();
    render(
      withTestI18n(
        <MobileWorkspaceSwitcherSheet
          open
          onOpenChange={onOpenChange}
          workspaces={[
            { id: 'ws-plain', name: 'Lody', isActive: true },
            { id: 'ws-e2ee', name: 'Cipher Lab', encrypted: true },
          ]}
          onSelect={vi.fn()}
          onAddPhone={vi.fn()}
          onAddComputer={vi.fn()}
          onCreateWorkspace={onCreateWorkspace}
          onInviteMembers={vi.fn()}
        />,
        i18n
      )
    );

    const buttons = Array.from(document.body.querySelectorAll('button'));
    const labels = buttons.map((b) => b.textContent?.trim());
    const createIdx = labels.indexOf('Create workspace');
    expect(labels.slice(createIdx - 2, createIdx + 2)).toEqual([
      'Add a phone',
      'Add a computer',
      'Create workspace',
      'Invite members',
    ]);

    const plainRow = buttons.find((b) => b.textContent?.includes('Lody'))!;
    const encryptedRow = buttons.find((b) => b.textContent?.includes('Cipher Lab'))!;
    expect(plainRow.querySelector('[role="img"]')).toBeNull();
    expect(encryptedRow.querySelector('[role="img"]')).not.toBeNull();

    flushSync(() => buttons[createIdx]!.click());
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onCreateWorkspace).toHaveBeenCalledTimes(1);
  });
});
