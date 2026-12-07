// @vitest-environment jsdom
import { act, useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { PlatformContext, type CloudApi } from '@lody/platform/react';
import {
  getLodyMachinePresenceKey,
  type AgentConfigId,
  type AgentConfigMeta,
  type LodyPresenceInstanceId,
  type MachineId,
  type MachineViewMeta,
  type ProviderSetupTask,
  type WorkspaceId,
} from '@lody/shared';
import { currentWorkspaceIdAtom } from '../src/atoms';
import { setWorkspaceCloudMachinesAtom } from '../src/atoms/cloud-machines';
import { setLodyPresenceStatesAtom } from '../src/atoms/presence';
import { workspaceContentModeAtom } from '../src/atoms/workspace-content-mode';
import {
  useAutoWakeCloudMachineOnIntent,
  useEnsureCloudMachineAwake,
  useFlushPendingCloudMachineSendWakes,
} from '../src/hooks/use-ensure-cloud-machine-awake';
import { TEST_CLOUD_PLATFORM } from './test-platform';
import {
  MachineDetailPane,
  MachineProvidersSection,
} from '../src/components/settings/machine-detail-pane';

import { initI18n } from '../src/i18n';
import { Tooltip } from '@lody/ui/tooltip';

vi.mock('../src/hooks/use-authenticated-convex', () => ({
  useAuthenticatedConvex: () => ({ requestAuthRecovery: vi.fn() }),
}));

vi.mock('../src/hooks/use-open-settings', () => ({
  useOpenSettings: () => ({ openSettings: vi.fn() }),
}));
vi.mock('../src/components/settings/settings-tabs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/components/settings/settings-tabs')>();
  return { ...actual, useVisibleSettingsTabs: () => [] };
});

const machine: MachineViewMeta = {
  id: 'machine-test' as MachineId,
  name: 'MacBook Pro',
  cliVersion: '0.57.0',
  os: 'macOS',
  sessions: [],
  raceLimits: {},
  ownerUserId: 'user-1',
};

const findRevokeTrigger = (): HTMLButtonElement => {
  const button = document.body.querySelector<HTMLButtonElement>(
    'button[aria-label="Revoke machine access"]'
  );
  if (!button) throw new Error('Expected the header revoke button');
  return button;
};

const findConfirmDialog = (): HTMLElement => {
  const dialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]');
  if (!dialog) throw new Error('Expected the revoke confirm dialog');
  return dialog;
};

const findConfirmButton = (dialog: HTMLElement): HTMLButtonElement => {
  const button = Array.from(dialog.querySelectorAll('button')).find(
    (candidate) => candidate.textContent?.trim() === 'Revoke machine access'
  );
  if (!button) throw new Error('Expected the revoke confirm button');
  return button;
};

const click = async (element: HTMLElement) => {
  await act(async () => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
};

describe('MachineDetailPane revoke machine access', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  const renderPane = async (
    onRevokeCredentials: () => Promise<void>,
    options?: {
      readOnly?: boolean;
      canDelete?: boolean;
      onDelete?: (machine: MachineViewMeta) => Promise<void>;
    }
  ) => {
    await act(async () => {
      root?.render(
        <Tooltip.Provider>
          <MachineDetailPane
            machine={machine}
            readOnly={options?.readOnly}
            configs={[]}
            isOwn
            isLocal
            ownerName={null}
            sharedWithTeam={false}
            canDelete={options?.canDelete ?? false}
            onRename={vi.fn(async () => {})}
            onDelete={options?.onDelete ?? vi.fn(async () => {})}
            onSharedWithTeamChange={vi.fn(async () => {})}
            onAddConfig={vi.fn()}
            onEditConfig={vi.fn()}
            canRevokeCredentials
            onRevokeCredentials={onRevokeCredentials}
          />
        </Tooltip.Provider>
      );
    });
  };

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await initI18n('en');
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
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
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
    }
    root = undefined;
    container?.remove();
    container = undefined;
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('keeps the confirm dialog open when revoking fails', async () => {
    const onRevokeCredentials = vi.fn(async () => {
      throw new Error('auth expired');
    });
    await renderPane(onRevokeCredentials);

    await click(findRevokeTrigger());
    const dialog = findConfirmDialog();
    await click(findConfirmButton(dialog));

    await vi.waitFor(() => expect(onRevokeCredentials).toHaveBeenCalledTimes(1));
    // The rejection must not close the dialog — the machine is still not revoked.
    expect(document.body.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(document.body.textContent).toContain('Revoke machine access?');
  });

  it('removes an offline owned machine from the current workspace after confirmation', async () => {
    const onDelete = vi.fn(async () => {});
    await renderPane(
      vi.fn(async () => {}),
      { canDelete: true, onDelete }
    );

    const removeButton = document.body.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove from workspace"]'
    );
    if (!removeButton) throw new Error('Expected the remove-from-workspace button');
    await click(removeButton);

    const dialog = findConfirmDialog();
    expect(dialog.textContent).toContain('Remove machine from workspace?');
    const confirmButton = Array.from(dialog.querySelectorAll('button')).find(
      (candidate) => candidate.textContent?.trim() === 'Remove'
    );
    if (!confirmButton) throw new Error('Expected the remove confirmation button');
    await click(confirmButton);

    await vi.waitFor(() => expect(onDelete).toHaveBeenCalledWith(machine));
  });

  it('does not expose owner mutations on the workspace Machines surface', async () => {
    await renderPane(
      vi.fn(async () => {}),
      { readOnly: true }
    );

    expect(document.body.querySelector('button[aria-label="Edit machine name"]')).toBeNull();
    expect(
      document.body.querySelector('[aria-label="Share MacBook Pro with the team"]')
    ).toBeNull();
    expect(document.body.querySelector('button[aria-label="Revoke machine access"]')).toBeNull();
    expect(document.body.querySelector('button[aria-label="Remove from workspace"]')).toBeNull();
  });
});

describe('machine fleet filtering', () => {
  it('counts and filters machines by preset and search query across name, os, and owner', async () => {
    const { countMachineFleetFilters, filterMachineFleetItems } =
      await import('../src/components/settings/machine-fleet-filter');
    const items = [
      {
        machine: { ...machine, id: 'm-1' as MachineId, name: 'MacBook-Pro', os: 'macOS 15.2' },
        isOwn: true,
        isOnline: true,
        sharedWithTeam: true,
      },
      {
        machine: {
          ...machine,
          id: 'm-2' as MachineId,
          name: 'loro-beast',
          os: 'Ubuntu 24.04',
          ownerUserId: 'user-2',
        },
        isOwn: false,
        isOnline: true,
        sharedWithTeam: true,
      },
      {
        machine: {
          ...machine,
          id: 'm-3' as MachineId,
          name: 'win-box',
          os: 'Windows 11',
          ownerUserId: 'user-1',
        },
        isOwn: true,
        isOnline: false,
        sharedWithTeam: false,
      },
    ];
    const owners = new Map([
      ['user-1', { id: 'user-1', name: 'Zixuan Chen' }],
      ['user-2', { id: 'user-2', name: 'Bob Smith' }],
    ]);

    expect(countMachineFleetFilters(items)).toEqual({ all: 3, online: 2, mine: 2 });
    expect(
      filterMachineFleetItems(items, { preset: 'online', query: '', ownerByUserId: owners }).map(
        (item) => item.machine.id
      )
    ).toEqual(['m-1', 'm-2']);
    expect(
      filterMachineFleetItems(items, { preset: 'mine', query: '', ownerByUserId: owners }).map(
        (item) => item.machine.id
      )
    ).toEqual(['m-1', 'm-3']);
    expect(
      filterMachineFleetItems(items, { preset: 'all', query: 'bob', ownerByUserId: owners }).map(
        (item) => item.machine.id
      )
    ).toEqual(['m-2']);
    expect(
      filterMachineFleetItems(items, {
        preset: 'all',
        query: 'windows',
        ownerByUserId: owners,
      }).map((item) => item.machine.id)
    ).toEqual(['m-3']);
  });
});

describe('nested MachineDetailPane desktop tabs', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await initI18n('en');
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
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
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
    }
    root = undefined;
    container?.remove();
    container = undefined;
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('renders a single scrollable detail page for owned machines and hides owner controls for teammates', async () => {
    const onBack = vi.fn();
    await act(async () => {
      root?.render(
        <Tooltip.Provider>
          <MachineDetailPane
            mode="devices"
            machine={machine}
            configs={[]}
            isOwn
            isLocal
            ownerName={null}
            sharedWithTeam={false}
            canDelete
            onBack={onBack}
            onRename={vi.fn(async () => {})}
            onDelete={vi.fn(async () => {})}
            onSharedWithTeamChange={vi.fn(async () => {})}
            onAddConfig={vi.fn()}
            onEditConfig={vi.fn()}
            onPing={vi.fn(async () => 18)}
            canRevokeCredentials
            onRevokeCredentials={vi.fn(async () => {})}
            accessContent={<div>Connected Resources Slot</div>}
          />
        </Tooltip.Provider>
      );
    });

    // All sections are directly visible in one continuous scroll without sub-tabs.
    expect(document.body.querySelectorAll('[role="tab"]').length).toBe(0);
    expect(document.body.textContent).toContain('Connected Resources Slot');
    expect(
      document.body.querySelector('button[aria-label="Revoke machine access"]')
    ).not.toBeNull();
    expect(
      document.body.querySelector('button[aria-label="Remove from workspace"]')
    ).not.toBeNull();

    // Re-render as read-only teammate machine: Danger zone and owner controls must not render.
    await act(async () => {
      root?.render(
        <Tooltip.Provider>
          <MachineDetailPane
            mode="devices"
            readOnly
            machine={machine}
            configs={[]}
            isOwn={false}
            isLocal={false}
            ownerName="Bob Smith"
            sharedWithTeam
            canDelete={false}
            onBack={onBack}
            onRename={vi.fn(async () => {})}
            onDelete={vi.fn(async () => {})}
            onAddConfig={vi.fn()}
            onEditConfig={vi.fn()}
          />
        </Tooltip.Provider>
      );
    });
    expect(document.body.querySelector('button[aria-label="Revoke machine access"]')).toBeNull();
    expect(document.body.querySelector('button[aria-label="Remove from workspace"]')).toBeNull();
  });
});

describe('advanced daemon identity restore', () => {
  let root: Root;
  let container: HTMLDivElement;
  beforeEach(async () => {
    await initI18n();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  it.each([false, true])(
    'keeps recovery folded, preserves empty selection and scopes the pairing notice (encrypted=%s)',
    async (encryptedWorkspace) => {
      const { MachineIdentityRestore } =
        await import('../src/components/settings/machine-identity-restore');
      await act(async () =>
        root.render(
          <MachineIdentityRestore
            machine={machine}
            encryptedWorkspace={encryptedWorkspace}
            candidates={[]}
            onRestore={async () => {
              throw new Error('must not run');
            }}
          />
        )
      );
      expect(document.body.textContent).not.toContain('Choose old identity');
      const advanced = Array.from(container.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Advanced settings')
      );
      if (!advanced) throw new Error('Missing advanced recovery trigger');
      await click(advanced);
      const choose = Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === 'Choose old identity'
      );
      if (!choose) throw new Error('Missing recovery action');
      await click(choose);
      const dialog = findConfirmDialog();
      expect(dialog.textContent).toContain('no machine is running with the old identity');
      expect(dialog.textContent).toContain('Current machine name');
      expect(dialog.textContent?.includes('Encrypted workspaces require pairing again.')).toBe(
        encryptedWorkspace
      );
      expect(dialog.textContent).toContain('No other offline machine identities');
      const submit = Array.from(dialog.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('restore and restart')
      );
      expect(submit?.disabled).toBe(true);
    }
  );
});

describe('provider setup rows beside published configs', () => {
  let root: Root;
  let container: HTMLDivElement;
  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await initI18n('en');
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  const config = (id: string, name: string): AgentConfigMeta => ({
    id: id as AgentConfigId,
    name,
    cliType: 'builtin',
    agentType: 'devin',
    machineId: machine.id,
    env: {},
    prompt: '',
  });
  // A setup publishes its config under the setup's own id.
  const setup: ProviderSetupTask = {
    v: 1,
    id: 'devin-setup' as AgentConfigId,
    machineId: machine.id,
    config: config('devin-setup', 'Devin'),
    status: 'queued',
    attempt: 1,
    createdAt: 1,
    updatedAt: 1,
  };
  const setupRowCount = () =>
    (container.textContent ?? '').split('to finish this provider setup.').length - 1;

  it.each(['list', 'card', 'mobile-list'] as const)(
    'removes a setup row that briefly coexisted with its published config (%s)',
    async (view) => {
      const render = (configs: AgentConfigMeta[], setups: ProviderSetupTask[]) =>
        act(async () =>
          root.render(
            <Tooltip.Provider>
              <MachineProvidersSection
                machine={machine}
                configs={configs}
                setups={setups}
                bare={view === 'card'}
                variant={view === 'mobile-list' ? 'mobile-list' : 'default'}
                onAddConfig={vi.fn()}
                onEditConfig={vi.fn()}
              />
            </Tooltip.Provider>
          )
        );
      const published = config('devin-setup', 'Devin');
      await render([config('a', 'A'), published, config('z', 'Zed')], [setup]);
      expect(setupRowCount()).toBe(1);

      await render([config('a', 'A'), published], []);
      expect(setupRowCount()).toBe(0);
      expect(container.querySelectorAll('[data-agent-config-id="devin-setup"]')).toHaveLength(1);
    }
  );
});

describe('E2EE remote machine detail fallback', () => {
  let root: Root;
  let container: HTMLDivElement;
  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await initI18n('en');
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('preserves onBack and renders accessContent when rpc is unavailable on a remote E2EE machine', async () => {
    const store = createStore();
    store.set(currentWorkspaceIdAtom, 'ws-e2ee' as WorkspaceId);
    store.set(workspaceContentModeAtom, {
      accountId: 'user-1',
      workspaceId: 'ws-e2ee',
      workspaceSlug: 'e2ee',
      descriptor: {
        workspaceId: 'ws-e2ee',
        contentMode: 'e2ee',
        activation: 'control-only',
        contentModeVersion: 1,
        genesisHash: 'ef'.repeat(32),
        cryptoOrgId: 'ef'.repeat(32),
      },
    });
    const onBack = vi.fn();
    await act(async () => {
      root.render(
        <Provider store={store}>
          <Tooltip.Provider>
            <MachineDetailPane
              machine={machine}
              mode="devices"
              isLocal={false}
              isOwn
              isOnline={false}
              configs={[]}
              onAddConfig={vi.fn()}
              onEditConfig={vi.fn()}
              onBack={onBack}
              accessContent={<div data-testid="e2ee-machine-sharing-slot">E2EE sharing</div>}
            />
          </Tooltip.Provider>
        </Provider>
      );
    });
    expect(container.querySelector('[data-testid="e2ee-machine-sharing-slot"]')).not.toBeNull();
    const backButton = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Machines')
    );
    expect(backButton).toBeDefined();
    await click(backButton!);
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});

describe('MachineDetailPane Cloud Compute section', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await initI18n('en');
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  const cloudMachineSummary = {
    id: 'cm-1',
    workspaceId: 'ws-1',
    lodyMachineId: machine.id,
    displayName: 'Cloud Box',
    shape: 'm-4' as const,
    appliedShape: 'm-4' as const,
    lifecycleState: 'ready' as const,
    powerState: 'asleep' as const,
    region: 'iad',
    lastWokenAt: null,
    lastError: null,
    createdAt: 1,
    updatedAt: 1,
  };

  it('shows power state to all members while gating compute mutations to controlsEnabled and triggering Wake', async () => {
    const onWakeCloudMachine = vi.fn(async () => {});

    await act(async () => {
      root.render(
        <Tooltip.Provider>
          <MachineDetailPane
            machine={{ ...machine, hostType: 'cloud' }}
            mode="devices"
            configs={[]}
            isOwn={false}
            isLocal={false}
            isOnline
            isRealOnline={false}
            cloudMachine={cloudMachineSummary}
            cloudMachineControlsEnabled={false}
            onAddConfig={vi.fn()}
            onEditConfig={vi.fn()}
            onWakeCloudMachine={onWakeCloudMachine}
          />
        </Tooltip.Provider>
      );
    });

    expect(container.textContent).toContain('Cloud Compute');
    expect(container.textContent).toContain('Sleeping · auto-wakes on use');
    expect(container.textContent).toContain('4 vCPU · 8 GB');
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (btn) => btn.textContent?.trim() === 'Wake'
      )
    ).toBe(false);

    await act(async () => {
      root.render(
        <Tooltip.Provider>
          <MachineDetailPane
            machine={{ ...machine, hostType: 'cloud' }}
            mode="devices"
            configs={[]}
            isOwn={false}
            isLocal={false}
            isOnline
            isRealOnline={false}
            cloudMachine={cloudMachineSummary}
            cloudMachineControlsEnabled
            onAddConfig={vi.fn()}
            onEditConfig={vi.fn()}
            onWakeCloudMachine={onWakeCloudMachine}
          />
        </Tooltip.Provider>
      );
    });

    const wakeButton = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Wake'
    );
    expect(wakeButton).toBeDefined();
    await click(wakeButton!);
    expect(onWakeCloudMachine).toHaveBeenCalledWith(machine.id);
  });

  it('overrides stale isRealOnline heartbeats when backend powerState is asleep or stopping and renders Wake errors', async () => {
    const onWakeCloudMachine = vi.fn(async () => {
      throw new Error('[CONVEX A(cloudMachines:ensureAwake)] Server Error');
    });

    await act(async () => {
      root.render(
        <Tooltip.Provider>
          <MachineDetailPane
            machine={{ ...machine, hostType: 'cloud' }}
            mode="devices"
            configs={[]}
            isOwn={false}
            isLocal={false}
            isOnline
            isRealOnline
            cloudMachine={{ ...cloudMachineSummary, powerState: 'asleep' }}
            cloudMachineControlsEnabled
            onAddConfig={vi.fn()}
            onEditConfig={vi.fn()}
            onWakeCloudMachine={onWakeCloudMachine}
          />
        </Tooltip.Provider>
      );
    });

    expect(container.textContent).toContain('Sleeping · auto-wakes on use');
    const wakeBtnAsleep = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Wake'
    );
    expect(wakeBtnAsleep).toBeDefined();
    await click(wakeBtnAsleep!);
    expect(onWakeCloudMachine).toHaveBeenCalledWith(machine.id);
    expect(container.textContent).toContain('Could not wake cloud machine.');
  });

  it('places Cloud Compute before resource monitor, renders segmented spec buttons, auto-sleep note, and 3-point spec change dialog', async () => {
    const onUpdateCloudMachineSpec = vi.fn(async () => {});
    const onBack = vi.fn();

    await act(async () => {
      root.render(
        <Tooltip.Provider>
          <MachineDetailPane
            machine={{ ...machine, hostType: 'cloud' }}
            mode="devices"
            configs={[]}
            isOwn
            isLocal={false}
            isOnline
            isRealOnline
            onBack={onBack}
            cloudMachine={{ ...cloudMachineSummary, powerState: 'awake' }}
            cloudMachineControlsEnabled
            allowedShapes={['m-4', 'm-8', 'b-16']}
            monitorSessionMetas={[
              {
                id: 's-1' as never,
                machineId: machine.id,
                userId: 'u-1',
                status: { type: 'running' },
                cliType: 'claude',
                agentType: 'claude',
                createdAt: '2026-01-01T00:00:00.000Z',
              },
            ]}
            onAddConfig={vi.fn()}
            onEditConfig={vi.fn()}
            onUpdateCloudMachineSpec={onUpdateCloudMachineSpec}
          />
        </Tooltip.Provider>
      );
    });

    const text = container.textContent ?? '';
    expect(text).toContain('Stays awake while an agent is running');
    const computeHeadingIdx = text.indexOf('Cloud Compute');
    const sessionsResourceIdx = text.indexOf(
      'Resource monitoring is available while the machine is online.'
    );
    expect(computeHeadingIdx).toBeGreaterThanOrEqual(0);
    expect(sessionsResourceIdx).toBeGreaterThan(computeHeadingIdx);

    const button8c = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('8 vCPU · 16 GB')
    );
    expect(button8c).toBeDefined();
    await click(button8c!);

    const dialog = document.body.querySelector('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain('Workspace files stored on disk are preserved.');
    expect(dialog!.textContent).toContain('10–20 second restart');
    expect(dialog!.textContent).toContain('1 active session(s)');

    const confirmBtn = Array.from(dialog!.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Change & Restart')
    );
    expect(confirmBtn).toBeDefined();
    await click(confirmBtn!);
    expect(onUpdateCloudMachineSpec).toHaveBeenCalledWith(machine.id, 'm-8');
  });

  it('overrides stopping state properly', async () => {
    const onWakeCloudMachine = vi.fn(async () => {});
    await act(async () => {
      root.render(
        <Tooltip.Provider>
          <MachineDetailPane
            machine={{ ...machine, hostType: 'cloud' }}
            mode="devices"
            configs={[]}
            isOwn={false}
            isLocal={false}
            isOnline
            isRealOnline
            cloudMachine={{ ...cloudMachineSummary, powerState: 'stopping' }}
            cloudMachineControlsEnabled
            onAddConfig={vi.fn()}
            onEditConfig={vi.fn()}
            onWakeCloudMachine={onWakeCloudMachine}
          />
        </Tooltip.Provider>
      );
    });

    expect(container.textContent).toContain('Stopping…');
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (btn) => btn.textContent?.trim() === 'Wake'
      )
    ).toBe(true);
  });

  it('treats stale powerState awake with isRealOnline false as asleep with Wake button and sanitizes lastError', async () => {
    await act(async () => {
      root.render(
        <Tooltip.Provider>
          <MachineDetailPane
            machine={{ ...machine, hostType: 'cloud' }}
            mode="devices"
            configs={[]}
            isOwn={false}
            isLocal={false}
            isOnline
            isRealOnline={false}
            cloudMachine={{ ...cloudMachineSummary, powerState: 'awake', lastWokenAt: null }}
            cloudMachineControlsEnabled
            onAddConfig={vi.fn()}
            onEditConfig={vi.fn()}
            onWakeCloudMachine={vi.fn(async () => {})}
            onSleepCloudMachine={vi.fn(async () => {})}
          />
        </Tooltip.Provider>
      );
    });

    expect(container.textContent).toContain('Sleeping · auto-wakes on use');
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (btn) => btn.textContent?.trim() === 'Wake'
      )
    ).toBe(true);
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (btn) => btn.textContent?.trim() === 'Sleep now'
      )
    ).toBe(false);

    await act(async () => {
      root.render(
        <Tooltip.Provider>
          <MachineDetailPane
            machine={{ ...machine, hostType: 'cloud' }}
            mode="devices"
            configs={[]}
            isOwn={false}
            isLocal={false}
            isOnline={false}
            isRealOnline={false}
            cloudMachine={{
              ...cloudMachineSummary,
              lifecycleState: 'error',
              lastError: 'internal provider sandbox failed with 500',
            }}
            cloudMachineControlsEnabled
            onAddConfig={vi.fn()}
            onEditConfig={vi.fn()}
            onWakeCloudMachine={vi.fn(async () => {})}
          />
        </Tooltip.Provider>
      );
    });

    expect(container.textContent).toContain(
      'Cloud machine encountered an error. Try waking it again, or remove and recreate it.'
    );
    expect(container.textContent).not.toContain('internal provider sandbox failed');
  });
});

describe('useAutoWakeCloudMachineOnIntent & useEnsureCloudMachineAwake', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await initI18n('en');
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
    container.remove();
  });

  it('wakes once on intent and catalog catch-up without looping on heartbeat expiry, and keeps send callback ref-fresh', async () => {
    const store = createStore();
    const machineId = 'cloud-intent-1' as MachineId;
    const instanceId = 'inst-intent-1' as LodyPresenceInstanceId;
    store.set(currentWorkspaceIdAtom, 'ws-intent' as WorkspaceId);
    store.set(setLodyPresenceStatesAtom, {});

    const actionCalls: unknown[] = [];
    const stableAction = async (args: unknown) => {
      actionCalls.push(args);
      return { status: 'waking', powerState: 'waking' };
    };
    const testCloudApi: CloudApi = {
      ...TEST_CLOUD_PLATFORM.cloudApi!,
      useAction: () => stableAction,
    };
    const capturedCallbacks: Array<
      (
        machineId: MachineId | string | null | undefined,
        options?: { force?: boolean }
      ) => Promise<void>
    > = [];

    function SyncHost() {
      useFlushPendingCloudMachineSendWakes();
      return null;
    }

    function Harness({
      intentKey,
      targetMachineId,
    }: {
      intentKey: string | null;
      targetMachineId: MachineId | null;
    }) {
      useAutoWakeCloudMachineOnIntent({ intentKey, machineId: targetMachineId });
      const ensureAwake = useEnsureCloudMachineAwake();
      useEffect(() => {
        capturedCallbacks.push(ensureAwake);
      }, [ensureAwake]);
      return null;
    }

    const renderHarness = async (
      intentKey: string | null,
      targetMachineId: MachineId | null,
      mountChat = true
    ) => {
      await act(async () => {
        root.render(
          <PlatformContext.Provider value={{ ...TEST_CLOUD_PLATFORM, cloudApi: testCloudApi }}>
            <Provider store={store}>
              <SyncHost />
              {mountChat ? (
                <Harness intentKey={intentKey} targetMachineId={targetMachineId} />
              ) : null}
            </Provider>
          </PlatformContext.Provider>
        );
      });
    };

    await renderHarness('sess-1:cloud-intent-1', machineId);
    expect(actionCalls).toHaveLength(0);

    const cloudSummary = {
      id: 'cm-intent-1',
      workspaceId: 'ws-intent',
      lodyMachineId: machineId,
      displayName: 'Intent Cloud',
      shape: 'm-4' as const,
      appliedShape: 'm-4' as const,
      lifecycleState: 'ready' as const,
      powerState: 'asleep' as const,
      region: 'iad',
      lastWokenAt: null,
      lastError: null,
      createdAt: 1,
      updatedAt: 1,
    };
    await act(async () => {
      store.set(setWorkspaceCloudMachinesAtom, {
        workspaceId: 'ws-intent',
        machines: [cloudSummary],
      });
    });
    expect(actionCalls).toHaveLength(1);

    await act(async () => {
      vi.advanceTimersByTime(10_000);
      store.set(setLodyPresenceStatesAtom, {
        [getLodyMachinePresenceKey(machineId, instanceId)]: {
          kind: 'machine',
          machineId,
          instanceId,
          updatedAt: Date.now(),
        },
      });
      store.set(setWorkspaceCloudMachinesAtom, {
        workspaceId: 'ws-intent',
        machines: [{ ...cloudSummary, powerState: 'awake' }],
      });
    });
    await act(async () => {
      vi.advanceTimersByTime(10_000);
      store.set(setWorkspaceCloudMachinesAtom, {
        workspaceId: 'ws-intent',
        machines: [{ ...cloudSummary, powerState: 'asleep' }],
      });
      store.set(setLodyPresenceStatesAtom, {});
    });
    expect(actionCalls).toHaveLength(1);

    const initialEnsureAwake = capturedCallbacks[0]!;
    expect(capturedCallbacks[capturedCallbacks.length - 1]).toBe(initialEnsureAwake);
    await act(async () => {
      await initialEnsureAwake(machineId, { force: true });
    });
    expect(actionCalls).toHaveLength(2);

    vi.advanceTimersByTime(10_000);
    await renderHarness('sess-2:cloud-intent-1', machineId);
    expect(actionCalls).toHaveLength(3);

    vi.advanceTimersByTime(10_000);
    await act(async () => {
      store.set(setWorkspaceCloudMachinesAtom, {
        workspaceId: 'ws-intent',
        machines: [{ ...cloudSummary, lifecycleState: 'updating_spec' }],
      });
    });
    await renderHarness('sess-3:cloud-intent-1', machineId);
    expect(actionCalls).toHaveLength(3);

    await act(async () => {
      store.set(setWorkspaceCloudMachinesAtom, {
        workspaceId: 'ws-intent',
        machines: [{ ...cloudSummary, lifecycleState: 'ready' }],
      });
    });
    expect(actionCalls).toHaveLength(4);

    vi.advanceTimersByTime(10_000);
    await act(async () => {
      store.set(setWorkspaceCloudMachinesAtom, {
        workspaceId: 'ws-intent',
        machines: [{ ...cloudSummary, lifecycleState: 'updating_spec', powerState: 'asleep' }],
      });
    });
    await act(async () => {
      await initialEnsureAwake(machineId, { reason: 'send' });
    });
    expect(actionCalls).toHaveLength(4);

    await act(async () => {
      store.set(setWorkspaceCloudMachinesAtom, {
        workspaceId: 'ws-intent',
        machines: [{ ...cloudSummary, lifecycleState: 'ready', powerState: 'asleep' }],
      });
    });
    expect(actionCalls).toHaveLength(5);

    vi.advanceTimersByTime(10_000);
    await act(async () => {
      store.set(setWorkspaceCloudMachinesAtom, {
        workspaceId: 'ws-intent',
        machines: [{ ...cloudSummary, lifecycleState: 'updating_spec', powerState: 'asleep' }],
      });
    });
    await act(async () => {
      await initialEnsureAwake(machineId, { reason: 'send' });
    });
    expect(actionCalls).toHaveLength(5);

    await renderHarness(null, null, false);
    await act(async () => {
      store.set(setWorkspaceCloudMachinesAtom, {
        workspaceId: 'ws-intent',
        machines: [{ ...cloudSummary, lifecycleState: 'ready', powerState: 'asleep' }],
      });
    });
    expect(actionCalls).toHaveLength(6);
  });
});
