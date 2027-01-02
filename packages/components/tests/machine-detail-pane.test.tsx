// @vitest-environment jsdom
import { act, useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, getDefaultStore, Provider } from 'jotai';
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
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom, userAtom } from '../src/atoms';
import {
  cloudMachinesBetaEnabledAtom,
  developerModeEnabledAtom,
  requestMachinePairingDialogAtom,
  settingsDialogOpenAtom,
} from '../src/atoms/settings';
import { setWorkspaceCloudMachinesAtom } from '../src/atoms/cloud-machines';
import { localCliStartingAtom, localProbeResultAtom } from '../src/atoms/local-probe';
import { runtimeAtom, type WorkspaceRuntime } from '../src/atoms/runtime';
import { setDuplicateMachineIdsAtom, setLodyPresenceStatesAtom } from '../src/atoms/presence';
import { workspaceContentModeAtom } from '../src/atoms/workspace-content-mode';
import {
  useEnsureCloudMachineAwake,
  useFlushPendingCloudMachineSendWakes,
} from '../src/hooks/use-ensure-cloud-machine-awake';
import { useWorkspaceCloudMachineProvisionNotifications } from '../src/hooks/use-workspace-cloud-machines';
import { CloudMachinesBetaPanel } from '../src/components/settings/cloud-machines-beta-panel';
import { WorkspaceMachineFleetRow } from '../src/components/settings/workspace-machine-accordion';
import { DesktopMachineMenu } from '../src/components/sessions/desktop-run-config-menu';
import { toast } from '../src/lib/toast';
import { TEST_CLOUD_PLATFORM } from './test-platform';
import {
  MachineDetailPane,
  MachineProvidersSection,
} from '../src/components/settings/machine-detail-pane';
import { MachineExecutionApprovals } from '../src/components/settings/machine-execution-approvals';

import { initI18n } from '../src/i18n';
import { Tooltip } from '@lody/ui/tooltip';

const betaPanelMocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  openSettings: vi.fn(),
  role: 'member' as 'owner' | 'admin' | 'member',
}));

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => betaPanelMocks.navigate,
}));

vi.mock('../src/hooks/use-open-settings', () => ({
  useOpenSettings: () => ({ openSettings: betaPanelMocks.openSettings }),
}));

vi.mock('../src/hooks/useOrganization', () => ({
  useOrganization: () => ({
    activeOrganization: {
      id: 'ws-beta',
      slug: 'acme',
      members: [{ userId: 'user-1', role: betaPanelMocks.role }],
    },
  }),
}));

vi.mock('../src/hooks/useStableSession', () => ({
  useStableSession: () => ({ data: { user: { id: 'user-1' } } }),
}));

vi.mock('../src/hooks/use-authenticated-convex', () => ({
  useAuthenticatedConvex: () => ({ requestAuthRecovery: vi.fn() }),
  useOptionalAuthenticatedConvex: () => ({ isAuthenticated: true, isLoading: false }),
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

  it('warns only while two daemons share this machine ID', async () => {
    const store = getDefaultStore();
    await renderPane(async () => {});
    expect(container!.textContent).not.toContain('Two computers are running Lody');
    await act(async () => store.set(setDuplicateMachineIdsAtom, new Set([machine.id])));
    expect(container!.textContent).toContain('Two computers are running Lody');
    await act(async () => store.set(setDuplicateMachineIdsAtom, new Set<MachineId>()));
    expect(container!.textContent).not.toContain('Two computers are running Lody');
  });

  it('closes the confirm dialog at once and allows another attempt after a failure', async () => {
    let reject!: (error: Error) => void;
    const onRevokeCredentials = vi.fn(
      () =>
        new Promise<void>((_, fail) => {
          reject = fail;
        })
    );
    await renderPane(onRevokeCredentials);

    await click(findRevokeTrigger());
    const dialog = findConfirmDialog();
    await click(findConfirmButton(dialog));

    // The request has not answered yet.
    await vi.waitFor(() => expect(document.body.querySelector('[role="alertdialog"]')).toBeNull());
    expect(findRevokeTrigger().disabled).toBe(true);
    await act(async () => reject(new Error('auth expired')));
    expect(findRevokeTrigger().disabled).toBe(false);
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
  const store = createStore();
  store.set(localProbeResultAtom, { ok: true, machineId: machine.id });
  const current = { ...machine, protocolCapabilities: { machineAgentConfig: 1 } };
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

  it('updates a shared harness from the list without opening the editor or including path overrides', async () => {
    const scoped = createStore();
    const workspaceId = 'ws-runtime' as WorkspaceId;
    const transfer = Promise.withResolvers<void>();
    const requests: string[] = [];
    let reachable = false;
    let installed = false;
    scoped.set(localProbeResultAtom, { ok: true, machineId: machine.id });
    scoped.set(currentWorkspaceIdAtom, workspaceId);
    scoped.set(runtimeAtom, {
      workspaceId,
      getMachineAcpBinaryProgress: () => null,
      subscribeMachineAcpBinaryProgress: () => () => {},
      sendControl: (request: {
        type: string;
        agentType: string;
        machineId: string;
        includeRuntimeUpdate?: true;
      }) => {
        expect(request.machineId).toBe(machine.id);
        expect(request.agentType).toBe('devin');
        if (request.type === 'machine/acp-binary-status')
          expect(request.includeRuntimeUpdate).toBe(true);
        requests.push(request.type);
      },
      waitForMachineAcpBinaryStatusResponse: async () =>
        reachable
          ? {
              success: true,
              status: 'installed',
              version: installed ? '1.2.0' : '1.1.0',
              runtimeUpdate: installed ? undefined : { phase: 'available', targetVersion: '1.2.0' },
            }
          : null,
      waitForMachineAcpBinaryInstallResponse: async () => {
        await transfer.promise;
        installed = true;
        return { success: true };
      },
    } as unknown as WorkspaceRuntime);
    const rows: AgentConfigMeta[] = [
      { ...config('a', 'Work'), usesManagedRuntime: true },
      { ...config('b', 'Personal'), usesManagedRuntime: true },
      config('override', 'Custom binary'),
      { ...config('review', 'Unconfirmed'), usesManagedRuntime: true, needsReview: true },
    ];
    let editorOpened = false;
    await act(async () => {
      root.render(
        <Provider store={scoped}>
          <Tooltip.Provider>
            <MachineProvidersSection
              bare
              machine={{
                ...current,
                protocolCapabilities: { machineAgentConfig: 1, managedRuntimeUpdates: 1 },
              }}
              configs={rows}
              onAddConfig={() => {}}
              onEditConfig={() => {
                editorOpened = true;
              }}
            />
          </Tooltip.Provider>
        </Provider>
      );
    });
    expect(requests).toEqual([]);
    await act(async () => scoped.set(localCliStartingAtom, false));
    const row = (id: string) =>
      container.querySelector<HTMLElement>(`[data-agent-config-id="${id}"]`)!;
    expect(requests).toEqual(['machine/acp-binary-status']);
    for (const id of ['a', 'b']) expect(row(id).textContent).toContain('Could not check');
    const retry = [...row('b').querySelectorAll('button')].find(
      (button) => button.textContent === 'Retry'
    );
    if (!retry) throw new Error('Expected a status retry in the list');
    reachable = true;
    await click(retry);
    for (const id of ['a', 'b']) expect(row(id).textContent).toContain('Devin 1.1.0');
    for (const id of ['override', 'review']) expect(row(id).textContent).not.toContain('1.1.0');
    const update = [...row('a').querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Update to 1.2.0')
    );
    if (!update) throw new Error('Expected an update action in the list');
    await click(update);
    expect(editorOpened).toBe(false);
    for (const id of ['a', 'b']) expect(row(id).textContent).toContain('1.2.0 · Downloading');
    await act(async () => transfer.resolve());
    for (const id of ['a', 'b']) {
      expect(row(id).textContent).toContain('Devin 1.2.0');
      expect(row(id).textContent).not.toContain('Downloading');
    }
    expect(requests).toEqual([
      'machine/acp-binary-status',
      'machine/acp-binary-status',
      'machine/acp-binary-install',
      'machine/acp-binary-status',
    ]);
  });

  it.each(['list', 'card', 'mobile-list'] as const)(
    'removes a setup row that briefly coexisted with its published config (%s)',
    async (view) => {
      const render = (configs: AgentConfigMeta[], setups: ProviderSetupTask[]) =>
        act(async () =>
          root.render(
            <Provider store={store}>
              <Tooltip.Provider>
                <MachineProvidersSection
                  machine={current}
                  configs={configs}
                  setups={setups}
                  bare={view === 'card'}
                  variant={view === 'mobile-list' ? 'mobile-list' : 'default'}
                  onAddConfig={vi.fn()}
                  onEditConfig={vi.fn()}
                />
              </Tooltip.Provider>
            </Provider>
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

  it('shows provisioning progress without power/spec/remove/monitor controls and enforces member vs admin permission matrix on error and ready states', async () => {
    const onRetry = vi.fn(async () => {});
    const onRemove = vi.fn(async () => {});
    const onWake = vi.fn(async () => {});

    await act(async () => {
      root.render(
        <Tooltip.Provider>
          <MachineDetailPane
            machine={{ ...machine, hostType: 'cloud', ownerUserId: 'svc_ws_ws-1' }}
            mode="devices"
            configs={[]}
            isOwn={false}
            isLocal={false}
            isRealOnline={false}
            cloudMachine={{
              ...cloudMachineSummary,
              lifecycleState: 'provisioning',
              powerState: 'waking',
              provisionStage: 'booting_daemon',
            }}
            cloudMachineControlsEnabled
            onAddConfig={vi.fn()}
            onEditConfig={vi.fn()}
            onWakeCloudMachine={onWake}
            onRetryCloudMachineProvision={onRetry}
            onRemoveCloudMachine={onRemove}
          />
        </Tooltip.Provider>
      );
    });

    expect(container.textContent).toContain('Starting Lody daemon…');
    expect(container.textContent).toContain('Usually takes 30–90 seconds');
    expect(container.textContent).not.toContain('Stays awake while an agent is running');
    expect(container.textContent).not.toContain('Resource monitoring');
    expect(
      Array.from(container.querySelectorAll('button')).some((b) =>
        ['Wake', 'Sleep now', 'Remove', 'Retry creation'].includes(b.textContent?.trim() ?? '')
      )
    ).toBe(false);

    const errorCloud = {
      ...cloudMachineSummary,
      lifecycleState: 'error' as const,
      powerState: 'unknown' as const,
      lastError: 'Daemon startup timed out.',
    };

    await act(async () => {
      root.render(
        <Tooltip.Provider>
          <MachineDetailPane
            machine={{ ...machine, hostType: 'cloud', ownerUserId: 'svc_ws_ws-1' }}
            mode="devices"
            configs={[]}
            isOwn={false}
            isLocal={false}
            isRealOnline={false}
            cloudMachine={errorCloud}
            cloudMachineControlsEnabled
            onAddConfig={vi.fn()}
            onEditConfig={vi.fn()}
            onWakeCloudMachine={onWake}
            onRetryCloudMachineProvision={onRetry}
          />
        </Tooltip.Provider>
      );
    });

    expect(container.textContent).toContain('Cloud machine creation failed');
    expect(container.textContent).toContain('Daemon startup timed out.');
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (b) => b.textContent?.trim() === 'Remove'
      )
    ).toBe(false);
    const retryBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Retry creation'
    );
    expect(retryBtn).toBeDefined();
    await click(retryBtn!);
    expect(onRetry).toHaveBeenCalledWith(errorCloud);

    await act(async () => {
      root.render(
        <Tooltip.Provider>
          <MachineDetailPane
            machine={{ ...machine, hostType: 'cloud', ownerUserId: 'svc_ws_ws-1' }}
            mode="devices"
            configs={[]}
            isOwn={false}
            isLocal={false}
            isRealOnline={false}
            cloudMachine={errorCloud}
            cloudMachineControlsEnabled
            onAddConfig={vi.fn()}
            onEditConfig={vi.fn()}
            onWakeCloudMachine={onWake}
            onRetryCloudMachineProvision={onRetry}
            onRemoveCloudMachine={onRemove}
          />
        </Tooltip.Provider>
      );
    });
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (b) => b.textContent?.trim() === 'Remove'
      )
    ).toBe(true);

    await act(async () => {
      root.render(
        <Tooltip.Provider>
          <MachineDetailPane
            machine={{ ...machine, hostType: 'cloud', ownerUserId: 'svc_ws_ws-1' }}
            mode="devices"
            configs={[]}
            isOwn={false}
            isLocal={false}
            isRealOnline={false}
            cloudMachine={{ ...cloudMachineSummary, lifecycleState: 'ready', powerState: 'asleep' }}
            cloudMachineControlsEnabled
            onAddConfig={vi.fn()}
            onEditConfig={vi.fn()}
            onWakeCloudMachine={onWake}
          />
        </Tooltip.Provider>
      );
    });
    expect(
      Array.from(container.querySelectorAll('button')).some((b) => b.textContent?.trim() === 'Wake')
    ).toBe(true);
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (b) =>
          b.textContent?.trim() === 'Sleep now' ||
          b.textContent?.trim() === 'Remove' ||
          b.textContent?.includes('8 vCPU · 16 GB')
      )
    ).toBe(false);
  });

  it('renders disabled provisioning cloud machine placeholder in DesktopMachineMenu', async () => {
    const onChange = vi.fn();
    await act(async () => {
      root.render(
        <Tooltip.Provider>
          <DesktopMachineMenu
            value={null}
            options={[
              {
                value: 'cloud-prov-1' as MachineId,
                label: 'New Cloud Box',
                disabled: true,
                cloud: {
                  shape: 'm-4',
                  region: 'iad',
                  displayState: 'provisioning',
                  provisionStage: 'creating_machine',
                },
              },
            ]}
            onChange={onChange}
          />
        </Tooltip.Provider>
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-machine-trigger"]'
    );
    expect(trigger).not.toBeNull();
    await click(trigger!);

    const option = document.body.querySelector<HTMLElement>('[data-machine-id="cloud-prov-1"]');
    expect(option).not.toBeNull();
    expect(option!.textContent).toContain('New Cloud Box');
    expect(option!.textContent).toContain('Creating…');
    expect(option!.getAttribute('aria-disabled')).toBe('true');
  });

  it('renders inline Error label and provisioning stage in WorkspaceMachineFleetRow subtitle', async () => {
    await act(async () => {
      root.render(
        <Tooltip.Provider>
          <div>
            <WorkspaceMachineFleetRow
              meta={{
                machine: {
                  ...machine,
                  id: 'cloud-err' as MachineId,
                  name: 'Broken Cloud',
                  hostType: 'cloud',
                },
                isOnline: false,
                isLocal: false,
                isPrivate: false,
                owner: null,
                directoryCount: 0,
                agentCount: 0,
                cloudDisplay: {
                  shape: 'm-4',
                  region: 'iad',
                  displayState: 'error',
                  provisionStage: null,
                },
              }}
              isOwn={false}
              onOpen={vi.fn()}
            />
            <WorkspaceMachineFleetRow
              meta={{
                machine: {
                  ...machine,
                  id: 'cloud-prov' as MachineId,
                  name: 'Creating Cloud',
                  hostType: 'cloud',
                },
                isOnline: false,
                isLocal: false,
                isPrivate: false,
                owner: null,
                directoryCount: 0,
                agentCount: 0,
                cloudDisplay: {
                  shape: 'm-8',
                  region: 'iad',
                  displayState: 'provisioning',
                  provisionStage: 'booting_daemon',
                },
              }}
              isOwn={false}
              onOpen={vi.fn()}
            />
          </div>
        </Tooltip.Provider>
      );
    });

    const errRow = container.querySelector<HTMLElement>('[data-settings-machine-id="cloud-err"]');
    expect(errRow).not.toBeNull();
    const errMatches = errRow!.textContent?.match(/Error/g) ?? [];
    expect(errMatches.length).toBeGreaterThanOrEqual(2);

    const provRow = container.querySelector<HTMLElement>('[data-settings-machine-id="cloud-prov"]');
    expect(provRow).not.toBeNull();
    expect(provRow!.textContent).toContain('Starting Lody daemon…');
    expect(provRow!.textContent).toContain('Creating…');
  });
});

describe('useWorkspaceCloudMachineProvisionNotifications', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    await initI18n('en');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('fires ready and error notifications with settings actions and survives transient null auth flickers', async () => {
    const store = createStore();
    const onOpenSettings = vi.fn();
    const successSpy = vi.spyOn(toast, 'success').mockImplementation(() => '');
    const errorSpy = vi.spyOn(toast, 'error').mockImplementation(() => '');

    function Harness() {
      useWorkspaceCloudMachineProvisionNotifications({ onOpenSettings });
      return null;
    }

    const baseCloud = {
      id: 'cm-notify-1',
      workspaceId: 'ws-notify',
      lodyMachineId: 'cloud-notify-1',
      displayName: 'Notify Cloud',
      shape: 'm-4' as const,
      appliedShape: null,
      lifecycleState: 'provisioning' as const,
      powerState: 'waking' as const,
      provisionStage: 'booting_daemon' as const,
      provisionStartedAt: 1,
      region: 'iad',
      lastWokenAt: null,
      lastError: null,
      createdAt: 1,
      updatedAt: 1,
    };

    store.set(setWorkspaceCloudMachinesAtom, {
      workspaceId: 'ws-notify',
      machines: [baseCloud],
    });

    await act(async () => {
      root.render(
        <Provider store={store}>
          <Harness />
        </Provider>
      );
    });
    expect(successSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();

    await act(async () => {
      store.set(setWorkspaceCloudMachinesAtom, {
        workspaceId: null,
        machines: [],
      });
    });

    await act(async () => {
      store.set(setWorkspaceCloudMachinesAtom, {
        workspaceId: 'ws-notify',
        machines: [
          { ...baseCloud, lifecycleState: 'ready', powerState: 'awake', appliedShape: 'm-4' },
        ],
      });
    });
    expect(successSpy).toHaveBeenCalledTimes(1);
    const successOpts = successSpy.mock.calls[0]?.[1] as
      | { action?: { label: string; onClick: () => void } }
      | undefined;
    expect(successOpts?.action?.label).toBe('Configure agents');
    successOpts?.action?.onClick();
    expect(onOpenSettings).toHaveBeenCalledWith('agents', { machineId: 'cloud-notify-1' });

    const secondCloud = {
      ...baseCloud,
      id: 'cm-notify-2',
      lodyMachineId: 'cloud-notify-2',
      displayName: 'Second Cloud',
      lifecycleState: 'provisioning' as const,
    };
    await act(async () => {
      store.set(setWorkspaceCloudMachinesAtom, {
        workspaceId: 'ws-notify',
        machines: [secondCloud],
      });
    });
    await act(async () => {
      store.set(setWorkspaceCloudMachinesAtom, {
        workspaceId: 'ws-notify',
        machines: [{ ...secondCloud, lifecycleState: 'error', lastError: 'Boot timed out.' }],
      });
    });
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const errorOpts = errorSpy.mock.calls[0]?.[1] as
      | { description?: string; action?: { label: string; onClick: () => void } }
      | undefined;
    expect(errorOpts?.description).toBe('Boot timed out.');
    expect(errorOpts?.action?.label).toBe('View & retry');
    errorOpts?.action?.onClick();
    expect(onOpenSettings).toHaveBeenCalledWith('machines', { machineId: 'cloud-notify-2' });
  });
});

describe('CloudMachinesBetaPanel active lifecycle views', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    await initI18n('en');
    betaPanelMocks.navigate.mockReset();
    betaPanelMocks.openSettings.mockReset();
    betaPanelMocks.role = 'member';
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('renders empty, provisioning, error (member vs admin), and ready views without auto-creating', async () => {
    const store = createStore();
    store.set(userAtom, { id: 'user-1' } as never);
    store.set(currentWorkspaceIdAtom, 'ws-beta' as WorkspaceId);
    store.set(currentWorkspaceSlugAtom, 'acme');
    store.set(workspaceContentModeAtom, {
      accountId: 'user-1',
      workspaceId: 'ws-beta',
      workspaceSlug: 'acme',
      descriptor: {
        workspaceId: 'ws-beta',
        contentMode: 'plaintext',
        contentModeVersion: 1,
      },
    });
    store.set(settingsDialogOpenAtom, true);
    store.set(developerModeEnabledAtom, true);
    store.set(cloudMachinesBetaEnabledAtom, true);

    const actionCalls: Array<{ name: string; args: unknown }> = [];
    const activeAccess = {
      workspaceId: 'ws-beta',
      supported: true,
      status: 'active' as const,
      maxMachines: 1,
      activeMachineCount: 0,
      readyMachineCount: 0,
      provisioningMachineCount: 0,
      defaultShape: 'm-4' as const,
      allowedShapes: ['m-4' as const, 'm-8' as const],
      region: 'iad',
      activatedAt: 1,
    };

    const cloudApi: CloudApi = {
      ...TEST_CLOUD_PLATFORM.cloudApi!,
      useQuery: (() => activeAccess) as CloudApi['useQuery'],
      useQueryState: (() => ({
        data: activeAccess,
        error: null,
        retry: vi.fn(),
      })) as CloudApi['useQueryState'],
      useMutation: (() => async () => ({
        ok: true,
        access: activeAccess,
      })) as CloudApi['useMutation'],
      useAction: ((op: { name: string }) => async (args: unknown) => {
        actionCalls.push({ name: op.name, args });
        return {
          machine: {
            id: 'cm-retry',
            workspaceId: 'ws-beta',
            lodyMachineId: 'cloud-retry',
            displayName: 'Alpha Cloud',
            shape: 'm-8',
            appliedShape: null,
            lifecycleState: 'provisioning',
            powerState: 'waking',
            provisionStage: 'creating_volume',
            provisionStartedAt: 10,
            region: 'iad',
            lastWokenAt: null,
            lastError: null,
            createdAt: 10,
            updatedAt: 10,
          },
        };
      }) as CloudApi['useAction'],
    };

    const workspacesSnapshot = {
      status: 'ready' as const,
      workspaces: [{ id: 'ws-beta', name: 'Acme', slug: 'acme', role: 'member' }],
    };

    const platform = {
      ...TEST_CLOUD_PLATFORM,
      cloudApi,
      workspaces: {
        ...TEST_CLOUD_PLATFORM.workspaces,
        state: {
          get: () => workspacesSnapshot,
          subscribe: () => () => {},
        },
      },
    };

    const renderPanel = async () => {
      await act(async () => {
        root.render(
          <PlatformContext.Provider value={platform}>
            <Provider store={store}>
              <CloudMachinesBetaPanel />
            </Provider>
          </PlatformContext.Provider>
        );
      });
    };

    store.set(setWorkspaceCloudMachinesAtom, { workspaceId: 'ws-beta', machines: [] });
    await renderPanel();
    expect(container.textContent).toContain('Quota: 0/1');
    expect(actionCalls).toHaveLength(0);
    const createBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Create cloud machine')
    );
    expect(createBtn).toBeDefined();
    await act(async () => {
      createBtn!.click();
    });
    expect(store.get(requestMachinePairingDialogAtom)).toBe(false);
    expect(store.get(settingsDialogOpenAtom)).toBe(true);
    expect(actionCalls).toHaveLength(0);
    expect(document.body.textContent).toContain('Machine name');

    store.set(setWorkspaceCloudMachinesAtom, {
      workspaceId: 'ws-beta',
      machines: [
        {
          id: 'cm-1',
          workspaceId: 'ws-beta',
          lodyMachineId: 'cloud-1',
          displayName: 'Alpha Cloud',
          shape: 'm-8',
          appliedShape: null,
          lifecycleState: 'provisioning',
          powerState: 'waking',
          provisionStage: 'booting_daemon',
          provisionStartedAt: 1,
          region: 'iad',
          lastWokenAt: null,
          lastError: null,
          createdAt: 1,
          updatedAt: 2,
        },
      ],
    });
    await renderPanel();
    expect(container.textContent).toContain('Creating Alpha Cloud…');
    expect(container.textContent).toContain('Starting Lody daemon…');
    expect(container.textContent).not.toContain('Manage cloud machine');
    expect(container.textContent).not.toContain('Quota: 1/1');

    store.set(setWorkspaceCloudMachinesAtom, {
      workspaceId: 'ws-beta',
      machines: [
        {
          id: 'cm-1',
          workspaceId: 'ws-beta',
          lodyMachineId: 'cloud-1',
          displayName: 'Alpha Cloud',
          shape: 'm-8',
          appliedShape: null,
          lifecycleState: 'error',
          powerState: 'unknown',
          provisionStage: null,
          provisionStartedAt: null,
          region: 'iad',
          lastWokenAt: null,
          lastError: 'Daemon timed out.',
          createdAt: 1,
          updatedAt: 3,
        },
      ],
    });
    await renderPanel();
    expect(container.textContent).toContain('Cloud machine creation failed');
    expect(container.textContent).toContain('Daemon timed out.');
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (b) => b.textContent?.trim() === 'Remove'
      )
    ).toBe(false);
    const retryBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Retry creation'
    );
    expect(retryBtn).toBeDefined();
    await act(async () => {
      retryBtn!.click();
    });
    expect(actionCalls).toEqual([
      {
        name: 'cloudMachines:startProvision',
        args: { workspaceId: 'ws-beta', displayName: 'Alpha Cloud', shape: 'm-8' },
      },
    ]);

    betaPanelMocks.role = 'admin';
    await renderPanel();
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (b) => b.textContent?.trim() === 'Remove'
      )
    ).toBe(true);

    store.set(setWorkspaceCloudMachinesAtom, {
      workspaceId: 'ws-beta',
      machines: [
        {
          id: 'cm-1',
          workspaceId: 'ws-beta',
          lodyMachineId: 'cloud-1',
          displayName: 'Alpha Cloud',
          shape: 'm-8',
          appliedShape: 'm-8',
          lifecycleState: 'ready',
          powerState: 'awake',
          provisionStage: null,
          provisionStartedAt: null,
          region: 'iad',
          lastWokenAt: 5,
          lastError: null,
          createdAt: 1,
          updatedAt: 5,
        },
      ],
    });
    await renderPanel();
    expect(container.textContent).toContain('Manage cloud machine');
  });
});

describe('useEnsureCloudMachineAwake & useFlushPendingCloudMachineSendWakes', () => {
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

  it('keeps sleeping cloud machines asleep until an explicit send or manual wake, keeps the callback ref-fresh, and flushes deferred sends once ready', async () => {
    const store = createStore();
    const machineId = 'cloud-send-1' as MachineId;
    const instanceId = 'inst-send-1' as LodyPresenceInstanceId;
    store.set(currentWorkspaceIdAtom, 'ws-send' as WorkspaceId);
    store.set(setLodyPresenceStatesAtom, {});

    const actionCalls: unknown[] = [];
    const stableAction = async (args: unknown) => {
      actionCalls.push(args);
      return { status: 'waking', powerState: 'waking' };
    };
    const reportMilestone = vi.fn(async () => null);
    const testCloudApi: CloudApi = {
      ...TEST_CLOUD_PLATFORM.cloudApi!,
      useAction: () => stableAction,
      useMutation: (() => reportMilestone) as CloudApi['useMutation'],
    };
    const capturedCallbacks: Array<
      (
        machineId: MachineId | string | null | undefined,
        options?: { reason?: 'send' | 'manual'; force?: boolean }
      ) => Promise<void>
    > = [];

    function SyncHost() {
      useFlushPendingCloudMachineSendWakes();
      return null;
    }

    function Harness() {
      const ensureAwake = useEnsureCloudMachineAwake();
      useEffect(() => {
        capturedCallbacks.push(ensureAwake);
      }, [ensureAwake]);
      return null;
    }

    const renderHarness = async (mountChat = true) => {
      await act(async () => {
        root.render(
          <PlatformContext.Provider value={{ ...TEST_CLOUD_PLATFORM, cloudApi: testCloudApi }}>
            <Provider store={store}>
              <SyncHost />
              {mountChat ? <Harness /> : null}
            </Provider>
          </PlatformContext.Provider>
        );
      });
    };

    await renderHarness();
    expect(actionCalls).toHaveLength(0);

    const cloudSummary = {
      id: 'cm-send-1',
      workspaceId: 'ws-send',
      lodyMachineId: machineId,
      displayName: 'Send Cloud',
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
    // Loading the catalog or observing presence/power transitions never wakes a cloud machine.
    await act(async () => {
      store.set(setWorkspaceCloudMachinesAtom, {
        workspaceId: 'ws-send',
        machines: [cloudSummary],
      });
    });
    expect(actionCalls).toHaveLength(0);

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
        workspaceId: 'ws-send',
        machines: [{ ...cloudSummary, powerState: 'awake' }],
      });
    });

    const initialEnsureAwake = capturedCallbacks[0]!;
    await act(async () => {
      await initialEnsureAwake(machineId, { reason: 'send', skipIfRealOnline: true });
    });
    expect(actionCalls).toHaveLength(0);

    await act(async () => {
      vi.advanceTimersByTime(10_000);
      store.set(setWorkspaceCloudMachinesAtom, {
        workspaceId: 'ws-send',
        machines: [{ ...cloudSummary, powerState: 'asleep' }],
      });
      store.set(setLodyPresenceStatesAtom, {});
    });
    expect(actionCalls).toHaveLength(0);

    expect(capturedCallbacks[capturedCallbacks.length - 1]).toBe(initialEnsureAwake);
    await act(async () => {
      await initialEnsureAwake(machineId, { reason: 'send' });
    });
    expect(actionCalls).toHaveLength(1);

    await act(async () => {
      await initialEnsureAwake(machineId, { reason: 'manual', force: true });
    });
    expect(actionCalls).toHaveLength(2);

    vi.advanceTimersByTime(10_000);
    await act(async () => {
      store.set(setWorkspaceCloudMachinesAtom, {
        workspaceId: 'ws-send',
        machines: [{ ...cloudSummary, lifecycleState: 'updating_spec', powerState: 'asleep' }],
      });
    });
    await act(async () => {
      await initialEnsureAwake(machineId, { reason: 'send' });
    });
    expect(actionCalls).toHaveLength(2);

    await act(async () => {
      store.set(setWorkspaceCloudMachinesAtom, {
        workspaceId: 'ws-send',
        machines: [{ ...cloudSummary, lifecycleState: 'ready', powerState: 'asleep' }],
      });
    });
    expect(actionCalls).toHaveLength(3);

    vi.advanceTimersByTime(10_000);
    await act(async () => {
      store.set(setWorkspaceCloudMachinesAtom, {
        workspaceId: 'ws-send',
        machines: [{ ...cloudSummary, lifecycleState: 'updating_spec', powerState: 'asleep' }],
      });
    });
    await act(async () => {
      await initialEnsureAwake(machineId, { reason: 'send' });
    });
    expect(actionCalls).toHaveLength(3);

    await renderHarness(false);
    await act(async () => {
      store.set(setWorkspaceCloudMachinesAtom, {
        workspaceId: 'ws-send',
        machines: [{ ...cloudSummary, lifecycleState: 'ready', powerState: 'asleep' }],
      });
    });
    expect(actionCalls).toHaveLength(4);
  });
});

describe('MachineExecutionApprovals', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await initI18n('en');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = undefined;
    container?.remove();
    container = undefined;
    document.body.innerHTML = '';
  });

  it('approves awaiting commands, revokes approved items, and reports failures in an alert', async () => {
    let awaiting = [
      {
        hash: 'hash-awaiting',
        id: 'custom-agent',
        kind: 'custom-acp' as const,
        command: '/usr/local/bin/agent',
        args: ['--serve'],
        envNames: ['API_KEY'],
      },
    ];
    let approved = [{ hash: 'hash-approved', id: 'approved-agent', kind: 'custom-acp' as const }];
    let failRevoke = false;
    const operations: Array<{ action: string; hash?: string }> = [];

    const store = createStore();
    store.set(runtimeAtom, {
      contentMode: 'e2ee',
      requestMachineAgentConfig: async (
        _machineId: MachineId,
        operation: { action: string; hash?: string }
      ) => {
        operations.push({ action: operation.action, hash: operation.hash });
        if (operation.action === 'approvals') {
          return { ok: true as const, approvals: { awaiting, approved } };
        }
        if (operation.action === 'approve' && operation.hash === 'hash-awaiting') {
          awaiting = [];
          approved = [
            ...approved,
            { hash: 'hash-awaiting', id: 'custom-agent', kind: 'custom-acp' as const },
          ];
          return { ok: true as const };
        }
        if (operation.action === 'revoke') {
          if (failRevoke) {
            return { ok: false as const, code: 'forbidden' as const, error: 'Not owner' };
          }
          approved = approved.filter((entry) => entry.hash !== operation.hash);
          return { ok: true as const };
        }
        return { ok: true as const };
      },
    } as unknown as WorkspaceRuntime);

    await act(async () => {
      root?.render(
        <Provider store={store}>
          <MachineExecutionApprovals machineId={machine.id} />
        </Provider>
      );
    });

    const section = container?.querySelector('[data-testid="machine-execution-approvals"]');
    expect(section).not.toBeNull();
    expect(section?.querySelector('pre')?.textContent).toBe('/usr/local/bin/agent --serve');
    expect(section?.textContent).toContain('API_KEY');
    expect(section?.textContent).toContain('approved-agent');

    const approveButton = [...(section?.querySelectorAll('button') ?? [])].find(
      (btn) => btn.textContent?.trim() === 'Approve'
    );
    expect(approveButton).toBeDefined();
    await click(approveButton!);

    expect(operations).toContainEqual({ action: 'approve', hash: 'hash-awaiting' });
    expect(section?.querySelector('pre')).toBeNull();

    failRevoke = true;
    const revokeButton = [...(section?.querySelectorAll('button') ?? [])].find(
      (btn) => btn.textContent?.trim() === 'Revoke'
    );
    expect(revokeButton).toBeDefined();
    await click(revokeButton!);

    const alert = section?.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toBeTruthy();
  });

  it('renders a quiet Set up Lody Agent entry in MachineProvidersSection when Lody Agent is not yet configured', async () => {
    const onSetupLodyAgent = vi.fn();
    const scoped = createStore();
    scoped.set(localProbeResultAtom, { ok: true, machineId: machine.id });
    await act(async () => {
      root.render(
        <Provider store={scoped}>
          <Tooltip.Provider>
            <MachineProvidersSection
              machine={{ ...machine, protocolCapabilities: { machineAgentConfig: 1 } }}
              configs={[
                {
                  id: 'claude-1' as AgentConfigId,
                  name: 'Claude Code',
                  cliType: 'builtin',
                  agentType: 'claude',
                  machineId: machine.id,
                  env: {},
                },
              ]}
              onAddConfig={() => {}}
              onEditConfig={() => {}}
              onSetupLodyAgent={onSetupLodyAgent}
            />
          </Tooltip.Provider>
        </Provider>
      );
    });
    const setupButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="machine-providers-setup-lody-agent"]'
    );
    expect(setupButton?.textContent).toContain('Set up Lody Agent');
    await click(setupButton!);
    expect(onSetupLodyAgent).toHaveBeenCalledOnce();
  });
});
