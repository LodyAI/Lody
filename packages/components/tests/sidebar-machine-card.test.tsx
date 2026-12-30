// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getLodyMachinePresenceKey,
  getServerNow,
  type LodyPresenceInstanceId,
  type MachineId,
} from '@lody/shared';
import { lodyPresenceStatesAtom, lodyPresenceSyncStateAtom } from '../src/atoms/presence';
import {
  SIDEBAR_MACHINE_MENU_BOUNDS,
  SidebarMachineMenuContent,
  SidebarMachineOfflinePill,
  type SidebarMachineInfo,
} from '../src/components/sidebar-machine-card';
import { SidebarSectionHeader } from '../src/components/sidebar-row-shared';
import { SidebarSectionMenu, SidebarSectionReadItem } from '../src/components/sidebar-section-menu';
import { ContextMenu } from '../src/ui/armed-overlays';
import { initI18n } from '../src/i18n';

const mockOpenSettings = vi.fn();

vi.mock('@/hooks/use-open-settings', () => ({
  useOpenSettings: () => ({ openSettings: mockOpenSettings }),
}));

const machineId = 'machine-sidebar-card' as MachineId;
const instanceId = 'instance-sidebar-card' as LodyPresenceInstanceId;

describe('sidebar machine group', () => {
  let container: HTMLDivElement;
  let root: Root;
  let store: ReturnType<typeof createStore>;

  beforeEach(async () => {
    await initI18n('en');
    mockOpenSettings.mockReset();
    store = createStore();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  const render = async (node: React.ReactNode) => {
    await act(async () => {
      root.render(<Provider store={store}>{node}</Provider>);
    });
  };

  it('marks only a known-offline machine, never one whose status is still unknown', async () => {
    await render(<SidebarMachineOfflinePill machineId={machineId} />);
    // Presence not synced yet: the machine must not flash "Offline".
    expect(container.textContent).toBe('');

    await act(async () => store.set(lodyPresenceSyncStateAtom, 'synced'));
    expect(container.textContent).toBe('Offline');

    // A fresh heartbeat: online is the resting state and shows nothing.
    await act(async () =>
      store.set(lodyPresenceStatesAtom, {
        [getLodyMachinePresenceKey(machineId, instanceId)]: {
          kind: 'machine',
          machineId,
          instanceId,
          updatedAt: getServerNow(),
        },
      })
    );
    expect(container.textContent).toBe('');
  });

  it('shows machine summary and actions inside the section menu instead of on hover', async () => {
    store.set(lodyPresenceSyncStateAtom, 'synced');
    store.set(lodyPresenceStatesAtom, {
      [getLodyMachinePresenceKey(machineId, instanceId)]: {
        kind: 'machine',
        machineId,
        instanceId,
        updatedAt: getServerNow(),
      },
    });
    const onMarkRead = vi.fn();
    const machine: SidebarMachineInfo = {
      machineId,
      name: 'Ark.local',
      isOwn: true,
      isCurrent: true,
      os: 'darwin',
      projectCount: 5,
    };

    await render(
      <SidebarSectionHeader
        label="Ark"
        collapsed={false}
        onToggleCollapsed={() => undefined}
        toggleLabel="Toggle Ark"
        menu={
          <SidebarSectionMenu
            onMarkSectionRead={onMarkRead}
            getUnreadIds={() => ['session-1']}
            leading={<SidebarMachineMenuContent machine={machine} />}
            {...SIDEBAR_MACHINE_MENU_BOUNDS}
          />
        }
      />
    );

    const openMenuNode = () => document.body.querySelector<HTMLElement>('[role="menu"]');
    expect(openMenuNode()).toBeNull();

    // Opening the section menu reveals the structured machine details and actions.
    const menuTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Section actions"]'
    );
    expect(menuTrigger).not.toBeNull();
    await act(async () => {
      menuTrigger?.click();
    });

    const menu = openMenuNode();
    expect(menu).not.toBeNull();
    expect(menu?.textContent).toContain('Ark.local');
    expect(menu?.textContent).toContain('Online');
    expect(menu?.textContent).toContain('You');
    expect(menu?.textContent).toContain('This device');
    expect(menu?.textContent).toContain('macOS');
    expect(menu?.textContent).toContain('5 projects');

    const settingsItem = Array.from(
      menu?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []
    ).find((item) => item.textContent?.includes('Machine settings'));
    expect(settingsItem).toBeDefined();
    await act(async () => {
      settingsItem?.click();
    });
    expect(mockOpenSettings).toHaveBeenCalledWith('machines', { machineId });
  });

  it('opens the same machine summary and actions on header context menu', async () => {
    store.set(lodyPresenceSyncStateAtom, 'synced');
    const onMarkRead = vi.fn();
    const machine: SidebarMachineInfo = {
      machineId,
      name: 'Studio.local',
      isOwn: true,
      isCurrent: false,
      os: 'linux',
      projectCount: 1,
    };

    await render(
      <ContextMenu.Root>
        <ContextMenu.Trigger>
          <SidebarSectionHeader
            label="Studio"
            collapsed={false}
            onToggleCollapsed={() => undefined}
            toggleLabel="Toggle Studio"
          />
        </ContextMenu.Trigger>
        <ContextMenu.Content {...SIDEBAR_MACHINE_MENU_BOUNDS}>
          <SidebarMachineMenuContent machine={machine} contextMenu />
          <SidebarSectionReadItem
            onMarkSectionRead={onMarkRead}
            getUnreadIds={() => []}
            contextMenu
          />
        </ContextMenu.Content>
      </ContextMenu.Root>
    );

    const toggle = container.querySelector<HTMLElement>('[aria-label="Toggle Studio"]');
    await act(async () => {
      toggle?.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 80, clientY: 24 })
      );
    });

    const menu = document.body.querySelector<HTMLElement>('[role="menu"]');
    expect(menu).not.toBeNull();
    expect(menu?.textContent).toContain('Studio.local');
    expect(menu?.textContent).toContain('Offline');
    expect(menu?.textContent).toContain('Linux');
    expect(menu?.textContent).toContain('1 project');
    expect(menu?.textContent).toContain('Machine settings');
  });

  it('ignores contextmenu events bubbling from a portalled section dropdown menu', async () => {
    store.set(lodyPresenceSyncStateAtom, 'synced');
    const machine: SidebarMachineInfo = {
      machineId,
      name: 'Ark.local',
      isOwn: true,
      isCurrent: true,
      os: 'darwin',
      projectCount: 2,
    };

    await render(
      <ContextMenu.Root>
        <ContextMenu.Trigger>
          <SidebarSectionHeader
            label="Ark"
            collapsed={false}
            onToggleCollapsed={() => undefined}
            toggleLabel="Toggle Ark"
            menu={
              <SidebarSectionMenu
                onMarkSectionRead={() => undefined}
                getUnreadIds={() => []}
                leading={<SidebarMachineMenuContent machine={machine} />}
                {...SIDEBAR_MACHINE_MENU_BOUNDS}
              />
            }
          />
        </ContextMenu.Trigger>
        <ContextMenu.Content {...SIDEBAR_MACHINE_MENU_BOUNDS}>
          <SidebarMachineMenuContent machine={machine} contextMenu />
        </ContextMenu.Content>
      </ContextMenu.Root>
    );

    const menuTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Section actions"]'
    );
    await act(async () => {
      menuTrigger?.click();
    });

    const openMenusBefore = document.body.querySelectorAll('[role="menu"]');
    expect(openMenusBefore.length).toBe(1);

    await act(async () => {
      openMenusBefore[0]?.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 80, clientY: 24 })
      );
    });

    // Right-clicking inside the portalled dropdown must not stack the header context menu on top.
    expect(document.body.querySelectorAll('[role="menu"]').length).toBe(1);
  });

  it("draws the hidden Sessions' status on a folded section header only", async () => {
    const activity = { waiting: 1, working: 3, unread: 0 };
    await render(
      <SidebarSectionHeader
        label="Repositories"
        collapsed={false}
        activity={activity}
        onToggleCollapsed={() => undefined}
      />
    );
    // Expanded: its rows are on screen and carry their own marks.
    expect(container.querySelector('[data-sidebar-group-activity]')).toBeNull();

    await render(
      <SidebarSectionHeader
        label="Repositories"
        collapsed
        activity={activity}
        onToggleCollapsed={() => undefined}
      />
    );
    const mark = container.querySelector('[data-sidebar-group-activity]');
    // Waiting outranks working, exactly as on a row.
    expect(mark?.querySelector('.lucide-hand')).not.toBeNull();
    expect(mark?.querySelector('[data-working-grid]')).toBeNull();
    expect(mark?.getAttribute('aria-label')).toBe('1 waiting for approval · 3 working');

    // Folded while everything is read: nothing to say.
    await render(
      <SidebarSectionHeader
        label="Repositories"
        collapsed={false}
        onToggleCollapsed={() => undefined}
      />
    );
    await render(
      <SidebarSectionHeader
        label="Repositories"
        collapsed
        activity={{ waiting: 0, working: 0, unread: 0 }}
        onToggleCollapsed={() => undefined}
      />
    );
    expect(container.querySelector('[data-session-row-indicator]')).toBeNull();
  });

  it('overlays a desktop section menu over the folded activity mark and keeps mark clicks toggling', async () => {
    const onToggleCollapsed = vi.fn();
    await render(
      <SidebarSectionHeader
        label="Ops"
        collapsed
        activity={{ failed: 0, waiting: 0, working: 0, sending: 0, unread: 2 }}
        menu={<button type="button">Section actions</button>}
        onToggleCollapsed={onToggleCollapsed}
      />
    );

    const menuButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Section actions'
    );
    const mark = container.querySelector('[data-sidebar-group-activity]');
    expect(menuButton).toBeDefined();
    expect(mark).not.toBeNull();
    expect(mark?.closest('[role="button"]')).toBeNull();
    expect(mark?.closest('.group\\/section-menu')).toBe(
      menuButton?.closest('.group\\/section-menu')
    );

    await act(async () => {
      mark?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onToggleCollapsed).toHaveBeenCalledOnce();
  });
});
