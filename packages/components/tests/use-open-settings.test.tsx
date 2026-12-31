// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MachineId } from '@lody/shared';
import {
  currentWorkspaceSlugAtom,
  settingsActionIntentAtom,
  settingsActiveTabAtom,
  settingsDialogOpenAtom,
  settingsMachineOwnerFilterAtom,
  settingsSelectedMachineIdAtom,
  settingsSelectedProjectKeyAtom,
} from '../src/atoms';
import { useOpenSettings } from '../src/hooks/use-open-settings';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const navigate = vi.hoisted(() => vi.fn());
vi.mock('@tanstack/react-router', () => ({
  useRouter: () => ({ navigate }),
}));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => false }));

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
    container?.remove();
    root = undefined;
    container = undefined;
    document.body.replaceChildren();
  });

  async function renderProbe() {
    const store = createStore();
    store.set(currentWorkspaceSlugAtom, 'workspace');
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root?.render(
        <Provider store={store}>
          <Probe />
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
});
