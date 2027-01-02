// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { MachineId, WorkspaceId } from '@lody/shared';
import {
  currentWorkspaceSlugAtom,
  setWorkspaceContextAtom,
  moveDesktopSettingsHistoryAtom,
  navigateDesktopSettingsAtom,
  settingsActionIntentAtom,
  settingsActiveTabAtom,
  settingsDialogOpenAtom,
  settingsEncryptionSectionAtom,
  settingsLocationAtom,
  settingsMachineOwnerFilterAtom,
  settingsSelectedMachineIdAtom,
  settingsSelectedProjectKeyAtom,
  updateDesktopSettingsContextAtom,
} from '../src/atoms';
import { useOpenSettings } from '../src/hooks/use-open-settings';
import { AppCommands } from '../src/components/app-commands';
import { CommandPalette } from '../src/components/commands/command-palette';
import { setCommandPaletteOpen } from '../src/lib/commands';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const navigate = vi.hoisted(() => vi.fn());
vi.mock('@tanstack/react-router', () => ({
  useRouter: () => ({ navigate }),
}));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => false }));
vi.mock('../src/hooks/use-visible-session-metas', () => ({
  useVisibleSessionMetas: () => ({ sessions: [] }),
}));
vi.mock('../src/hooks/use-visible-local-projects', () => ({
  useVisibleLocalProjects: () => ({ projects: [] }),
}));
vi.mock('../src/components/commands/use-conversation-search', () => ({
  useConversationSearch: () => ({ available: false, groups: [] }),
}));

function Probe() {
  const { openSettings } = useOpenSettings();
  return (
    <>
      <button
        type="button"
        data-testid="context"
        onClick={() =>
          openSettings('projects', {
            machineId: 'machine-1' as MachineId,
            projectKey: 'machine-1:project-1',
          })
        }
      />
      <button
        type="button"
        data-testid="add-provider"
        onClick={() => openSettings('agents', { action: { kind: 'add-provider', tab: 'agents' } })}
      />
      <button type="button" data-testid="plain" onClick={() => openSettings('agents')} />
      <button
        type="button"
        data-testid="recovery"
        onClick={() => openSettings('encryption', { encryptionSection: 'recovery' })}
      />
      <button
        type="button"
        data-testid="devices"
        onClick={() => openSettings('encryption', { encryptionSection: 'devices' })}
      />
      <button
        type="button"
        data-testid="owner"
        onClick={() => openSettings('machines', { machineOwnerUserId: 'user-1' })}
      />
      <button
        type="button"
        data-testid="action"
        onClick={() =>
          openSettings('mcp', {
            machineId: 'machine-2' as MachineId,
            action: { kind: 'settings', tab: 'mcp', serverId: 'server-1' },
          })
        }
      />
      <button
        type="button"
        data-testid="action-machine"
        onClick={() =>
          openSettings('agent-roles', {
            action: {
              kind: 'settings',
              tab: 'agent-roles',
              machineId: 'machine-9',
              roleId: 'role-1',
            },
          })
        }
      />
    </>
  );
}

describe('useOpenSettings', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    setCommandPaletteOpen(false);
    vi.unstubAllGlobals();
    container?.remove();
    root = undefined;
    container = undefined;
    document.body.replaceChildren();
  });

  async function renderProbe(extra?: React.ReactNode) {
    const store = createStore();
    store.set(currentWorkspaceSlugAtom, 'workspace');
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root?.render(
        <Provider store={store}>
          <Probe />
          {extra}
        </Provider>
      )
    );
    return store;
  }

  async function click(testId: string) {
    const button = container?.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
    if (!button) throw new Error(`Missing ${testId}`);
    await act(async () => button.click());
  }

  it('resets stale machine and project context on a context-less open', async () => {
    const store = await renderProbe();
    await click('context');
    expect(store.get(settingsSelectedMachineIdAtom)).toBe('machine-1');
    expect(store.get(settingsSelectedProjectKeyAtom)).toBe('machine-1:project-1');

    await click('owner');
    expect(store.get(settingsMachineOwnerFilterAtom)).toBe('user-1');

    await click('plain');
    expect(store.get(settingsSelectedMachineIdAtom)).toBeNull();
    expect(store.get(settingsSelectedProjectKeyAtom)).toBeNull();
    expect(store.get(settingsMachineOwnerFilterAtom)).toBeNull();
  });

  it('opens the desktop dialog on the requested tab and records an action intent', async () => {
    const store = await renderProbe();
    await click('action');

    expect(store.get(settingsDialogOpenAtom)).toBe(true);
    expect(store.get(settingsActiveTabAtom)).toBe('mcp');
    expect(store.get(settingsSelectedMachineIdAtom)).toBe('machine-2');
    expect(store.get(settingsActionIntentAtom)).toMatchObject({
      action: { kind: 'settings', tab: 'mcp', serverId: 'server-1' },
    });
    expect(typeof store.get(settingsActionIntentAtom)?.id).toBe('number');
  });

  it('does not reopen a pending provider form on a later ordinary settings visit', async () => {
    const store = await renderProbe();
    await click('add-provider');
    expect(store.get(settingsActiveTabAtom)).toBe('agents');
    expect(store.get(settingsActionIntentAtom)?.action.kind).toBe('add-provider');
    await click('plain');
    expect(store.get(settingsActionIntentAtom)).toBeNull();
  });

  it('defaults the machine context from the action machine', async () => {
    const store = await renderProbe();
    await click('action-machine');
    expect(store.get(settingsSelectedMachineIdAtom)).toBe('machine-9');
  });

  it('restores the requested Encryption section when navigating within the same tab', async () => {
    const store = await renderProbe();
    await click('recovery');
    await click('devices');
    expect(store.get(settingsEncryptionSectionAtom)).toBe('devices');

    store.set(moveDesktopSettingsHistoryAtom, 'back');
    expect(store.get(settingsActiveTabAtom)).toBe('encryption');
    expect(store.get(settingsEncryptionSectionAtom)).toBe('recovery');

    store.set(moveDesktopSettingsHistoryAtom, 'forward');
    expect(store.get(settingsEncryptionSectionAtom)).toBe('devices');
  });

  it('restores a destination with its context and discards forward history after a new visit', async () => {
    const store = await renderProbe();
    await click('context');
    await click('owner');
    store.set(moveDesktopSettingsHistoryAtom, 'back');
    expect(store.get(settingsActiveTabAtom)).toBe('projects');
    expect(store.get(settingsSelectedProjectKeyAtom)).toBe('machine-1:project-1');
    expect(store.get(settingsMachineOwnerFilterAtom)).toBeNull();

    store.set(moveDesktopSettingsHistoryAtom, 'forward');
    expect(store.get(settingsActiveTabAtom)).toBe('machines');
    expect(store.get(settingsMachineOwnerFilterAtom)).toBe('user-1');

    store.set(moveDesktopSettingsHistoryAtom, 'back');
    await click('plain');
    store.set(moveDesktopSettingsHistoryAtom, 'forward');
    expect(store.get(settingsActiveTabAtom)).toBe('agents');

    store.set(settingsDialogOpenAtom, false);
    await click('plain');
    store.set(moveDesktopSettingsHistoryAtom, 'back');
    expect(store.get(settingsActiveTabAtom)).toBe('agents');
  });

  it('goes to the Machines list when Settings was opened directly on a machine', () => {
    const store = createStore();
    store.set(navigateDesktopSettingsAtom, {
      tab: 'machines',
      machineId: 'machine-1' as MachineId,
    });
    store.set(moveDesktopSettingsHistoryAtom, 'back');
    expect(store.get(settingsActiveTabAtom)).toBe('machines');
    expect(store.get(settingsSelectedMachineIdAtom)).toBeNull();

    store.set(moveDesktopSettingsHistoryAtom, 'forward');
    expect(store.get(settingsSelectedMachineIdAtom)).toBe('machine-1');
  });

  it('restores the location without replaying a handled editor action', async () => {
    const store = await renderProbe();
    await click('plain');
    await click('action');
    store.set(settingsActionIntentAtom, null);
    store.set(moveDesktopSettingsHistoryAtom, 'back');
    store.set(moveDesktopSettingsHistoryAtom, 'forward');
    expect(store.get(settingsActiveTabAtom)).toBe('mcp');
    expect(store.get(settingsSelectedMachineIdAtom)).toBe('machine-2');
    expect(store.get(settingsActionIntentAtom)).toBeNull();
  });

  it('updates the selected machine without adding a history entry', () => {
    const store = createStore();
    store.set(navigateDesktopSettingsAtom, { tab: 'machines' });
    store.set(
      updateDesktopSettingsContextAtom,
      store.get(settingsLocationAtom),
      { machineId: 'local' as MachineId },
      'replace'
    );
    store.set(moveDesktopSettingsHistoryAtom, 'back');
    expect(store.get(settingsSelectedMachineIdAtom)).toBe('local');

    store.set(navigateDesktopSettingsAtom, { tab: 'agents' });
    store.set(
      updateDesktopSettingsContextAtom,
      store.get(settingsLocationAtom),
      { machineId: 'provider-host' as MachineId },
      'replace'
    );
    store.set(moveDesktopSettingsHistoryAtom, 'back');
    expect(store.get(settingsActiveTabAtom)).toBe('machines');
    expect(store.get(settingsSelectedMachineIdAtom)).toBe('local');

    store.set(moveDesktopSettingsHistoryAtom, 'forward');
    expect(store.get(settingsActiveTabAtom)).toBe('agents');
    expect(store.get(settingsSelectedMachineIdAtom)).toBe('provider-host');
  });

  it('clears history and ignores pending machine selections when Settings switches workspaces', async () => {
    const store = await renderProbe();
    await click('context');
    await click('owner');

    await act(() => {
      store.set(setWorkspaceContextAtom, {
        slug: 'workspace',
        workspaceId: 'workspace-id' as WorkspaceId,
      });
    });
    expect(store.get(settingsDialogOpenAtom)).toBe(true);
    expect(store.get(settingsMachineOwnerFilterAtom)).toBe('user-1');

    const origin = store.get(settingsLocationAtom);
    const result = Promise.withResolvers<MachineId>();
    const selection = result.promise.then((machineId) =>
      store.set(updateDesktopSettingsContextAtom, origin, { machineId })
    );

    await act(() => {
      store.set(setWorkspaceContextAtom, { slug: 'another-workspace', workspaceId: null });
    });
    expect(store.get(settingsDialogOpenAtom)).toBe(false);
    expect(store.get(settingsMachineOwnerFilterAtom)).toBeNull();

    store.set(navigateDesktopSettingsAtom, { tab: 'machines' });
    result.resolve('workspace-a-machine' as MachineId);
    await selection;

    expect(store.get(settingsSelectedMachineIdAtom)).toBeNull();
    store.set(moveDesktopSettingsHistoryAtom, 'back');
    expect(store.get(settingsActiveTabAtom)).toBe('machines');
    expect(store.get(settingsMachineOwnerFilterAtom)).toBeNull();
  });

  it('keeps forward history when an earlier visit reports a machine selection', async () => {
    const store = await renderProbe();
    await click('owner');
    const origin = store.get(settingsLocationAtom);
    await click('plain');
    store.set(moveDesktopSettingsHistoryAtom, 'back');
    expect(store.get(settingsActiveTabAtom)).toBe('machines');

    store.set(updateDesktopSettingsContextAtom, origin, {
      machineId: 'late-machine' as MachineId,
    });
    expect(store.get(settingsSelectedMachineIdAtom)).toBeNull();
    store.set(moveDesktopSettingsHistoryAtom, 'forward');
    expect(store.get(settingsActiveTabAtom)).toBe('agents');
  });

  it('starts with empty settings history after returning to an earlier workspace', () => {
    const store = createStore();
    const firstWorkspace = { slug: 'workspace-a', workspaceId: null };
    store.set(setWorkspaceContextAtom, firstWorkspace);
    store.set(navigateDesktopSettingsAtom, {
      tab: 'machines',
      machineId: 'workspace-a-machine' as MachineId,
    });

    store.set(setWorkspaceContextAtom, { slug: 'workspace-b', workspaceId: null });
    store.set(setWorkspaceContextAtom, firstWorkspace);
    expect(store.get(settingsDialogOpenAtom)).toBe(false);
    expect(store.get(settingsSelectedMachineIdAtom)).toBeNull();

    store.set(navigateDesktopSettingsAtom, { tab: 'preferences' });
    store.set(moveDesktopSettingsHistoryAtom, 'back');
    store.set(moveDesktopSettingsHistoryAtom, 'forward');
    expect(store.get(settingsActiveTabAtom)).toBe('preferences');
  });

  it('runs Back and Forward selected from the command palette inside Settings', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
    if (!Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = () => {};
      onTestFinished(() => {
        Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
      });
    }
    const store = await renderProbe(
      <>
        <AppCommands />
        <CommandPalette />
        <div
          role="dialog"
          aria-modal="true"
          data-desktop-settings=""
          ref={(element) => {
            if (element) element.checkVisibility = () => true;
          }}
        />
      </>
    );
    await click('owner');
    await click('plain');

    for (const [id, tab] of [
      ['nav.back', 'machines'],
      ['nav.forward', 'agents'],
    ] as const) {
      await act(() => setCommandPaletteOpen(true));
      const item = document.querySelector<HTMLElement>(`[cmdk-item][data-value="command:${id}"]`);
      expect(item).not.toBeNull();
      const palette = item!.closest<HTMLElement>('[role="dialog"]')!;
      palette.checkVisibility = () => true;
      item!.closest<HTMLElement>('[cmdk-root]')!.checkVisibility = () => true;
      await act(() => item!.click());
      expect(document.querySelector('[cmdk-root]')).toBeNull();
      expect(store.get(settingsActiveTabAtom)).toBe(tab);
    }
  });
});
