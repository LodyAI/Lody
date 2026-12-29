// @vitest-environment jsdom

import React, { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import {
  SidebarFilterMenu,
  type SidebarFilterMachine,
} from '../src/components/sidebar-filter-menu';
import { SidebarMachineFilterBar } from '../src/components/sidebar-machine-filter';
import { LoroSidebar } from '../src/components/loro-sidebar';
import { ForceMobileLayoutProvider } from '../src/hooks/use-mobile';
import { initI18n } from '../src/i18n';

describe('SidebarFilterMenu', () => {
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
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
    }
    root = undefined;
    container?.remove();
    container = undefined;
    vi.restoreAllMocks();
  });

  // Base UI defers the menu's portal mount to requestAnimationFrame; wait for
  // two animation frames so opening settles deterministically under load.
  const flushFrame = async () => {
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    );
  };

  async function renderMenu({
    organize = 'workspace' as 'workspace' | 'updated',
    showUpdatedProjectNames = true,
    showBranchNames = false,
    withActions = false,
    hasUnreadItems = true,
  } = {}) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const onShowUpdatedProjectNamesChange = vi.fn();
    const onShowBranchNamesChange = vi.fn();
    const onOrganizeChange = vi.fn();
    const onScopeChange = vi.fn();
    const onMarkAllRead = vi.fn();
    await act(async () => {
      root?.render(
        <SidebarFilterMenu
          organize={organize}
          scope="my"
          onOrganizeChange={onOrganizeChange}
          onScopeChange={onScopeChange}
          showUpdatedProjectNames={showUpdatedProjectNames}
          onShowUpdatedProjectNamesChange={onShowUpdatedProjectNamesChange}
          showBranchNames={showBranchNames}
          onShowBranchNamesChange={onShowBranchNamesChange}
          {...(withActions ? { onMarkAllRead, hasUnreadItems } : null)}
        />
      );
    });
    const trigger = container.querySelector('button[aria-label="Filter sidebar"]');
    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      await flushFrame();
    });
    return {
      trigger,
      onShowUpdatedProjectNamesChange,
      onShowBranchNamesChange,
      onOrganizeChange,
      onScopeChange,
      onMarkAllRead,
    };
  }

  const menuRows = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];

  async function openSubmenu(label: string) {
    const row = menuRows().find((node) => node.textContent?.trim().startsWith(label));
    expect(row).toBeDefined();
    await act(async () => {
      row?.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
      row?.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
      await flushFrame();
    });
    // The submenu rows live in their own portal content, after the root menu's.
    const menus = [...document.querySelectorAll<HTMLElement>('[role="menu"]')];
    return menus.at(-1);
  }

  it('shows the current view and scope as submenu trigger values', async () => {
    await renderMenu();
    const viewRow = menuRows().find((node) => node.textContent?.includes('View'));
    const tasksRow = menuRows().find((node) => node.textContent?.includes('Tasks'));
    expect(viewRow?.textContent).toContain('Project');
    expect(tasksRow?.textContent).toContain('My Tasks');
    // One flat menu: the Actions caption is the only heading, no separator rules.
    expect(document.querySelector('[role="separator"]')).toBeNull();
    expect(document.body.textContent).not.toContain('Details');
  });

  it('switches the view from the submenu and closes the menu', async () => {
    const { trigger, onOrganizeChange } = await renderMenu();
    const submenu = await openSubmenu('View');
    const updatedRow = [...(submenu?.querySelectorAll('[role="menuitemradio"]') ?? [])].find(
      (node) => node.textContent?.includes('Updated')
    );
    expect(updatedRow).toBeDefined();
    await act(async () => {
      (updatedRow as HTMLElement).click();
      await flushFrame();
    });
    expect(onOrganizeChange).toHaveBeenCalledWith('updated');
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');
  });

  it('switches the task scope from the submenu', async () => {
    const { onScopeChange } = await renderMenu();
    const submenu = await openSubmenu('Tasks');
    const allRow = [...(submenu?.querySelectorAll('[role="menuitemradio"]') ?? [])].find((node) =>
      node.textContent?.includes('All Tasks')
    );
    expect(allRow).toBeDefined();
    await act(async () => {
      (allRow as HTMLElement).click();
      await flushFrame();
    });
    expect(onScopeChange).toHaveBeenCalledWith('team');
  });

  it('marks the active view option checked in its submenu', async () => {
    await renderMenu({ organize: 'updated' });
    const submenu = await openSubmenu('View');
    const options = [...(submenu?.querySelectorAll('[role="menuitemradio"]') ?? [])];
    const checked = options.find((node) => node.getAttribute('aria-checked') === 'true');
    expect(checked?.textContent).toContain('Updated');
  });

  it('toggles Show Project on its row and keeps the menu open', async () => {
    const { trigger, onShowUpdatedProjectNamesChange } = await renderMenu({
      organize: 'updated',
      showUpdatedProjectNames: true,
    });
    const row = document.body.querySelector<HTMLElement>('[data-sidebar-filter-project-names]');
    expect(row).not.toBeNull();
    expect(row?.getAttribute('role')).toBe('menuitemcheckbox');
    expect(row?.getAttribute('aria-checked')).toBe('true');
    expect(row?.textContent).toContain('Show Project');

    await act(async () => {
      row?.click();
      await flushFrame();
    });
    expect(onShowUpdatedProjectNamesChange).toHaveBeenCalledWith(false);
    expect(trigger?.getAttribute('aria-expanded')).toBe('true');
  });

  it('keeps the mark-all-read row disabled without a handler', async () => {
    await renderMenu();
    expect(document.body.textContent).toContain('Mark all as read');
    const row = document.body.querySelector<HTMLElement>('[data-sidebar-filter-mark-all-read]');
    expect(row?.hasAttribute('data-disabled')).toBe(true);
  });

  it('groups the mark-all-read row under the Actions caption', async () => {
    await renderMenu({ withActions: true });
    const group = document.body.querySelector<HTMLElement>('[role="group"]');
    expect(group).not.toBeNull();
    expect(group?.textContent).toContain('Actions');
    expect(group?.querySelector('[data-sidebar-filter-mark-all-read]')).not.toBeNull();
  });

  it('marks every unread row read and closes the menu', async () => {
    const { trigger, onMarkAllRead } = await renderMenu({ withActions: true });
    const row = document.body.querySelector<HTMLElement>('[data-sidebar-filter-mark-all-read]');
    expect(row).not.toBeNull();
    expect(row?.hasAttribute('data-disabled')).toBe(false);
    await act(async () => {
      row?.click();
      await flushFrame();
    });
    expect(onMarkAllRead).toHaveBeenCalledTimes(1);
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');
  });

  it('disables Mark all as read when nothing is unread', async () => {
    const { onMarkAllRead } = await renderMenu({ withActions: true, hasUnreadItems: false });
    const row = document.body.querySelector<HTMLElement>('[data-sidebar-filter-mark-all-read]');
    expect(row?.hasAttribute('data-disabled')).toBe(true);
    await act(async () => {
      row?.click();
      await flushFrame();
    });
    expect(onMarkAllRead).not.toHaveBeenCalled();
  });

  it('offers Hide Empty Projects only in the Project view and keeps the menu open', async () => {
    const onHideEmptyProjectsChange = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const renderFilter = async (organize: 'workspace' | 'updated') => {
      await act(async () => {
        root?.render(
          <SidebarFilterMenu
            organize={organize}
            scope="my"
            hideEmptyProjects
            onHideEmptyProjectsChange={onHideEmptyProjectsChange}
            open
          />
        );
        await flushFrame();
      });
    };

    await renderFilter('updated');
    expect(document.body.querySelector('[data-sidebar-filter-hide-empty-projects]')).toBeNull();

    await renderFilter('workspace');
    const row = document.body.querySelector<HTMLElement>(
      '[data-sidebar-filter-hide-empty-projects]'
    );
    expect(row).not.toBeNull();
    expect(row?.getAttribute('aria-checked')).toBe('true');
    await act(async () => {
      row?.click();
      await flushFrame();
    });
    expect(onHideEmptyProjectsChange).toHaveBeenCalledWith(false);
    expect(document.body.querySelector('[data-sidebar-filter-hide-empty-projects]')).not.toBeNull();
  });

  it('toggles Show Branch on its row', async () => {
    const { onShowBranchNamesChange } = await renderMenu({ showBranchNames: false });
    const row = document.body.querySelector<HTMLElement>('[data-sidebar-filter-branch-names]');
    expect(row?.getAttribute('aria-checked')).toBe('false');
    await act(async () => {
      row?.click();
      await flushFrame();
    });
    expect(onShowBranchNamesChange).toHaveBeenCalledWith(true);
  });

  it('forwards Mark all as read to the mobile LoroSidebar footer filter menu', async () => {
    const onMarkAllRead = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <ForceMobileLayoutProvider force>
          <LoroSidebar
            workspaceName="Lody"
            userEmail="user@lody.ai"
            workspaces={[{ id: 'ws', name: 'Lody' }]}
            currentWorkspaceId="ws"
            repoSections={[]}
            chats={[]}
            hasUnreadItems
            onMarkAllRead={onMarkAllRead}
          />
        </ForceMobileLayoutProvider>
      );
    });
    const trigger = container.querySelector('button[aria-label="Filter sidebar"]');
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      await flushFrame();
    });
    const row = document.body.querySelector<HTMLElement>('[data-sidebar-filter-mark-all-read]');
    expect(row?.hasAttribute('data-disabled')).toBe(false);
    await act(async () => {
      row?.click();
      await flushFrame();
    });
    expect(onMarkAllRead).toHaveBeenCalledTimes(1);
  });

  it('hides the Machine submenu for single-machine workspaces and multi-selects machines when two or more exist', async () => {
    const machines: SidebarFilterMachine[] = [
      { machineId: 'm-local', name: 'MacBook Pro', online: true, isCurrentMachine: true },
      { machineId: 'm-studio', name: 'Mac Studio', online: true },
      { machineId: 'm-old', name: 'Linux Box', online: false },
    ];
    const onToggleMachine = vi.fn();
    const onClearMachines = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    // Single machine: entry stays hidden.
    await act(async () => {
      root?.render(
        <SidebarFilterMenu
          organize="status"
          scope="team"
          machines={[machines[0]!]}
          selectedMachineIds={[]}
          onToggleMachine={onToggleMachine}
          onClearMachines={onClearMachines}
          open
        />
      );
      await flushFrame();
    });
    expect(
      menuRows().find((node) => node.textContent?.trim().startsWith('Machine'))
    ).toBeUndefined();

    // Multiple machines: submenu shows current summary, ticks keep menu open, All Machines clears.
    await act(async () => {
      root?.render(
        <SidebarFilterMenu
          organize="status"
          scope="team"
          machines={machines}
          selectedMachineIds={['m-studio']}
          onToggleMachine={onToggleMachine}
          onClearMachines={onClearMachines}
          open
        />
      );
      await flushFrame();
    });
    const trigger = container.querySelector('button[aria-label="Filter sidebar"]');
    expect(trigger?.hasAttribute('data-filter-active')).toBe(true);
    const machineTrigger = menuRows().find((node) =>
      node.textContent?.trim().startsWith('Machine')
    );
    expect(machineTrigger?.textContent).toContain('Mac Studio');

    const submenu = await openSubmenu('Machine');
    const machineCheckboxes = [
      ...(submenu?.querySelectorAll<HTMLElement>('[data-sidebar-filter-machine-row]') ?? []),
    ];
    expect(machineCheckboxes.map((row) => row.textContent)).toEqual([
      'MacBook ProThis device',
      'Mac Studio',
      'Linux BoxOffline',
    ]);
    await act(async () => {
      machineCheckboxes[2]?.click();
      await flushFrame();
    });
    expect(onToggleMachine).toHaveBeenCalledWith('m-old');

    const allRow = [
      ...(submenu?.querySelectorAll<HTMLElement>('[role="menuitemradio"]') ?? []),
    ].find((node) => node.textContent?.includes('All Machines'));
    await act(async () => {
      allRow?.click();
      await flushFrame();
    });
    expect(onClearMachines).toHaveBeenCalledTimes(1);
  });

  it('renders SidebarMachineFilterBar summary, searches options, and clears the filter', async () => {
    const machines: SidebarFilterMachine[] = [
      { machineId: 'm-local', name: 'MacBook Pro', online: true, isCurrentMachine: true },
      { machineId: 'm-studio', name: 'Mac Studio', online: true },
      { machineId: 'm-old', name: 'Linux Box', online: false },
    ];
    const onToggleMachine = vi.fn();
    const onClear = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <SidebarMachineFilterBar
          machines={machines}
          selectedMachineIds={['m-local', 'm-studio', 'm-old']}
          onToggleMachine={onToggleMachine}
          onClear={onClear}
          open
        />
      );
      await flushFrame();
    });
    const bar = container.querySelector('[data-sidebar-machine-filter-bar]');
    expect(bar?.textContent).toContain('MacBook Pro, Mac Studio');
    expect(bar?.textContent).toContain('+1');
    const trigger = bar?.querySelector<HTMLButtonElement>('button');
    expect(trigger?.getAttribute('aria-label')).toContain(
      'Machine: MacBook Pro, Mac Studio, Linux Box'
    );

    const search = document.body.querySelector<HTMLInputElement>('[data-sidebar-machine-search]');
    expect(search).not.toBeNull();
    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value'
    )?.set;
    await act(async () => {
      nativeInputValueSetter?.call(search, 'linux');
      search?.dispatchEvent(new Event('input', { bubbles: true }));
      await flushFrame();
    });
    const visibleOptions = [
      ...document.body.querySelectorAll<HTMLElement>('[data-sidebar-machine-option]'),
    ];
    expect(visibleOptions.map((el) => el.getAttribute('data-sidebar-machine-option'))).toEqual([
      'm-old',
    ]);
    await act(async () => {
      visibleOptions[0]?.click();
      await flushFrame();
    });
    expect(onToggleMachine).toHaveBeenCalledWith('m-old');

    const clearButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Clear machine filter"]'
    );
    await act(async () => {
      clearButton?.click();
    });
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it('summarizes selected team owners on the Tasks trigger instead of showing All Tasks', async () => {
    const members = [
      { userId: 'u-1', name: 'Alice', isCurrentUser: true },
      { userId: 'u-2', name: 'Bob' },
      { userId: 'u-3', name: 'Charlie' },
    ];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const renderTasks = async (scope: 'my' | 'team', selectedMemberIds: string[]) => {
      await act(async () => {
        root?.render(
          <SidebarFilterMenu
            organize="status"
            scope={scope}
            members={members}
            selectedMemberIds={selectedMemberIds}
            open
          />
        );
        await flushFrame();
      });
    };

    await renderTasks('team', ['u-1', 'u-2', 'u-3']);
    const trigger = container.querySelector('button[aria-label="Filter sidebar"]');
    expect(trigger?.hasAttribute('data-filter-active')).toBe(true);
    let tasksRow = menuRows().find((node) => node.textContent?.trim().startsWith('Tasks'));
    expect(tasksRow?.textContent).toContain('Alice, Bob +1');
    expect(tasksRow?.textContent).not.toContain('All Tasks');

    await renderTasks('team', ['u-2']);
    tasksRow = menuRows().find((node) => node.textContent?.trim().startsWith('Tasks'));
    expect(tasksRow?.textContent).toContain('Bob');

    await renderTasks('team', []);
    expect(trigger?.hasAttribute('data-filter-active')).toBe(false);
    tasksRow = menuRows().find((node) => node.textContent?.trim().startsWith('Tasks'));
    expect(tasksRow?.textContent).toContain('All Tasks');

    await renderTasks('my', ['u-2']);
    expect(trigger?.hasAttribute('data-filter-active')).toBe(false);
    tasksRow = menuRows().find((node) => node.textContent?.trim().startsWith('Tasks'));
    expect(tasksRow?.textContent).toContain('My Tasks');
  });
});
