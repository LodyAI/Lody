// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const clipboard = vi.hoisted(() => ({ text: '' }));
vi.mock('@/lib/clipboard', () => ({
  writeTextToClipboard: async (text: string) => {
    clipboard.text = text;
    return true;
  },
}));
vi.mock('@/hooks/use-convex-error-message', () => ({
  useConvexErrorMessage: () => (_: unknown, fallback: string) => fallback,
}));
const flow = vi.hoisted(() => ({
  workspaceId: 'ws-pairing',
  toasts: [] as string[],
  selected: [] as string[],
}));
vi.mock('@/lib/toast', () => ({
  toast: {
    success: (message: string) => {
      flow.toasts.push(message);
    },
    error: () => {},
  },
}));
vi.mock('@/hooks/use-open-settings', () => ({
  useOpenSettings: () => ({ openSettings: () => {} }),
}));
vi.mock('@/hooks/useOrganization', () => ({
  useOrganization: () => ({
    activeOrganization: { id: 'ws-pairing', members: [{ userId: 'user-1', role: 'owner' }] },
  }),
}));
vi.mock('@/hooks/use-resolved-workspace-scope', () => ({
  useResolvedWorkspaceScope: () => ({ workspaceId: flow.workspaceId, enabled: true }),
}));
vi.mock('@/hooks/use-workspace-feature', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/hooks/use-workspace-feature')>()),
  useLegacyWorkspaceQueryStatus: () => 'allowed',
}));
import { Provider, createStore } from 'jotai';
import type { MachinePairingStatus } from '@lody/shared';
import {
  CLOUD_PLATFORM_CAPABILITIES,
  LOCAL_PLATFORM_CAPABILITIES,
  type CloudApi,
  type PlatformProvider,
} from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import {
  MachinePairingDialog,
  type MachinePairingDialogProps,
} from '../src/components/chat/machine-pairing-dialog';
import {
  MachinePairingHost,
  useMachinePairingEntry,
  usePairedMachineAutoSelect,
} from '../src/components/chat/use-machine-pairing-flow';
import { AddMachineButton } from '../src/components/settings/add-machine-button';
import { authTokenAtom, runtimeAtom } from '../src/atoms/runtime';
import { installCloudHttpPort } from '../src/lib/cloud-http-port';
import { initI18n } from '../src/i18n';
import { TEST_CLOUD_PLATFORM } from './test-platform';
(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
beforeEach(async () => {
  await initI18n('en');
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  clipboard.text = '';
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  document.body.innerHTML = '';
});
it('copies the explicitly selected target-shell command and removes both credentials after pairing is claimed', async () => {
  const props: MachinePairingDialogProps = {
    open: true,
    onOpenChange: () => {},
    requestId: 'synthetic',
    status: 'pending',
    command: 'curl synthetic-shell --auth unix-secret',
    windowsCommand: 'powershell synthetic --auth windows-secret',
    expiresAt: 60000,
    creating: false,
    createError: null,
    onRetry: () => {},
    onCancelRequest: async () => {},
    onConfigureAgents: () => {},
  };
  await act(async () => root.render(<MachinePairingDialog {...props} />));
  expect(document.body.textContent).toContain('unix-secret');
  expect(document.body.textContent).not.toContain('windows-secret');
  const installNotes = () =>
    document.querySelector('[data-testid="machine-pairing-install-notes"]')?.textContent ?? '';
  expect(installNotes()).toContain('Node is bundled');
  expect(installNotes()).toContain('~/.lody');
  const windows = [...document.querySelectorAll('button')].find(
    (button) => button.textContent === 'Windows (PowerShell)'
  );
  expect(windows).toBeDefined();
  await act(async () => windows?.click());
  expect(document.body.textContent).toContain('windows-secret');
  expect(document.body.textContent).not.toContain('unix-secret');
  expect(installNotes()).toContain('%USERPROFILE%\\.lody');
  expect(document.body.textContent?.toLowerCase()).not.toContain('uninstall');
  const copy = document.querySelector<HTMLButtonElement>('[aria-label="Copy command"]');
  await act(async () => copy?.click());
  expect(clipboard.text).toBe(props.windowsCommand);
  await act(async () =>
    root.render(
      <MachinePairingDialog {...props} status="claimed" command={null} windowsCommand={null} />
    )
  );
  expect(document.body.textContent).not.toContain('unix-secret');
  expect(document.body.textContent).not.toContain('windows-secret');
});

const openCloudTab = async () => {
  const cloudTab = [...document.querySelectorAll('[role="tab"]')].find((tab) =>
    tab.textContent?.includes('Cloud')
  ) as HTMLElement | undefined;
  expect(cloudTab).toBeDefined();
  await act(async () => cloudTab?.click());
};

it('lists only the pairing methods the workspace can use', async () => {
  await act(async () =>
    root.render(
      <MachinePairingDialog
        open
        onOpenChange={() => {}}
        requestId="synthetic"
        status="pending"
        command="curl synthetic-shell --auth unix-secret"
        expiresAt={60000}
        creating={false}
        createError={null}
        onRetry={() => {}}
        onCancelRequest={async () => {}}
        onConfigureAgents={() => {}}
      />
    )
  );
  const tabs = [...document.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent);
  expect(tabs).toEqual(['Command line', 'Lody Desktop']);
});

it('provisions a cloud machine from the Cloud · Beta tab and shows 1/1 quota limit when full', async () => {
  const onProvision = vi.fn(
    async ({ displayName, shape }: { displayName: string; shape: 'm-4' | 'm-8' | 'b-16' }) => ({
      id: 'cm-new',
      workspaceId: 'ws-1',
      lodyMachineId: 'cloud-new',
      displayName,
      shape,
      appliedShape: shape,
      lifecycleState: 'ready' as const,
      powerState: 'waking' as const,
      region: 'iad',
      lastWokenAt: null,
      lastError: null,
      createdAt: 1,
      updatedAt: 1,
    })
  );
  const onConfigureAgents = vi.fn();
  const onOpenMachineSettings = vi.fn();

  const props: MachinePairingDialogProps = {
    open: true,
    onOpenChange: () => {},
    requestId: 'synthetic',
    status: 'pending',
    command: 'curl synthetic-shell --auth unix-secret',
    windowsCommand: null,
    expiresAt: 60000,
    creating: false,
    createError: null,
    onRetry: () => {},
    onCancelRequest: async () => {},
    onConfigureAgents: () => {},
    cloudMachineProvision: {
      access: {
        workspaceId: 'ws-1',
        supported: true,
        status: 'active',
        maxMachines: 1,
        activeMachineCount: 0,
        defaultShape: 'm-4',
        allowedShapes: ['m-4', 'm-8', 'b-16'],
        region: 'iad',
        activatedAt: 1,
      },
      onProvision,
      onOpenMachineSettings,
      onConfigureAgents,
    },
  };

  await act(async () => root.render(<MachinePairingDialog {...props} />));
  expect(document.body.textContent).not.toContain('8 vCPU · 16 GB');
  await openCloudTab();

  const shape8Btn = [...document.querySelectorAll('button')].find((button) =>
    button.textContent?.includes('8 vCPU · 16 GB')
  );
  expect(shape8Btn).toBeDefined();
  await act(async () => shape8Btn?.click());

  const addButton = [...document.querySelectorAll('button')].find(
    (button) => button.textContent?.trim() === 'Add Lody Machine'
  );
  expect(addButton).toBeDefined();
  await act(async () => addButton?.click());

  expect(onProvision).toHaveBeenCalledWith({
    displayName: 'Lody Cloud Machine',
    shape: 'm-8',
  });
  expect(document.body.textContent).toContain('Lody Cloud Machine');
  const configureButton = [...document.querySelectorAll('button')].find(
    (button) => button.textContent?.trim() === 'Configure agents'
  );
  expect(configureButton).toBeDefined();
  await act(async () => configureButton?.click());
  expect(onConfigureAgents).toHaveBeenCalledWith('cloud-new');

  await act(async () => root.render(<MachinePairingDialog {...props} open={false} />));
  await act(async () =>
    root.render(
      <MachinePairingDialog
        {...props}
        open
        cloudMachineProvision={{
          ...props.cloudMachineProvision!,
          access: {
            ...props.cloudMachineProvision!.access,
            activeMachineCount: 1,
          },
        }}
      />
    )
  );
  await openCloudTab();
  expect(document.body.textContent).toContain('1/1 cloud machine added');
  const settingsBtn = [...document.querySelectorAll('button')].find((button) =>
    button.textContent?.includes('Settings → Machines')
  );
  expect(settingsBtn).toBeDefined();
  await act(async () => settingsBtn?.click());
  expect(onOpenMachineSettings).toHaveBeenCalledTimes(1);
});

it('auto-selects Cloud tab on defaultTab or provisioning, survives close/reopen, and transitions to connected on ready', async () => {
  const provisioningMachine = {
    id: 'cm-async-1',
    workspaceId: 'ws-1',
    lodyMachineId: 'cloud-async-1',
    displayName: 'Build Cloud',
    shape: 'm-8' as const,
    appliedShape: null,
    lifecycleState: 'provisioning' as const,
    powerState: 'waking' as const,
    provisionStage: 'creating_machine' as const,
    provisionStartedAt: 100,
    region: 'iad',
    lastWokenAt: null,
    lastError: null,
    createdAt: 100,
    updatedAt: 101,
  };
  const onProvision = vi.fn(async () => provisioningMachine);
  const onConfigureAgents = vi.fn();
  const baseAccess = {
    workspaceId: 'ws-1',
    supported: true,
    status: 'active' as const,
    maxMachines: 1,
    activeMachineCount: 0,
    defaultShape: 'm-4' as const,
    allowedShapes: ['m-4' as const, 'm-8' as const],
    region: 'iad',
    activatedAt: 1,
  };
  const baseProps: MachinePairingDialogProps = {
    open: true,
    defaultTab: 'cloud',
    onOpenChange: () => {},
    requestId: 'synthetic',
    status: 'pending',
    command: 'curl synthetic-shell --auth unix-secret',
    windowsCommand: null,
    expiresAt: 60000,
    creating: false,
    createError: null,
    onRetry: () => {},
    onCancelRequest: async () => {},
    onConfigureAgents: () => {},
    cloudMachineProvision: {
      access: baseAccess,
      cloudMachines: [],
      onProvision,
      onOpenMachineSettings: () => {},
      onConfigureAgents,
    },
  };

  await act(async () => root.render(<MachinePairingDialog {...baseProps} />));
  expect(document.body.textContent).toContain('Add Lody Machine');

  const addButton = [...document.querySelectorAll('button')].find(
    (button) => button.textContent?.trim() === 'Add Lody Machine'
  );
  await act(async () => addButton?.click());
  expect(onProvision).toHaveBeenCalledTimes(1);
  expect(document.body.textContent).not.toContain('Machine connected');

  await act(async () => root.render(<MachinePairingDialog {...baseProps} open={false} />));
  await act(async () =>
    root.render(
      <MachinePairingDialog
        {...baseProps}
        defaultTab={undefined}
        open
        cloudMachineProvision={{
          ...baseProps.cloudMachineProvision!,
          access: {
            ...baseAccess,
            activeMachineCount: 1,
            readyMachineCount: 0,
            provisioningMachineCount: 1,
          },
          cloudMachines: [provisioningMachine],
        }}
      />
    )
  );
  expect(document.body.textContent).toContain('Creating Build Cloud…');
  expect(document.body.textContent).toContain('Provisioning compute instance…');
  expect(document.body.textContent).not.toContain('1/1 cloud machine added');

  await act(async () =>
    root.render(
      <MachinePairingDialog
        {...baseProps}
        defaultTab={undefined}
        open
        cloudMachineProvision={{
          ...baseProps.cloudMachineProvision!,
          access: {
            ...baseAccess,
            activeMachineCount: 1,
            readyMachineCount: 1,
            provisioningMachineCount: 0,
          },
          cloudMachines: [
            {
              ...provisioningMachine,
              lifecycleState: 'ready',
              powerState: 'awake',
              appliedShape: 'm-8',
              provisionStage: null,
              updatedAt: 200,
            },
          ],
        }}
      />
    )
  );
  expect(document.body.textContent).toContain('Machine connected');
  expect(document.body.textContent).toContain('Build Cloud');
  const configureBtn = [...document.querySelectorAll('button')].find(
    (button) => button.textContent?.trim() === 'Configure agents'
  );
  await act(async () => configureBtn?.click());
  expect(onConfigureAgents).toHaveBeenCalledWith('cloud-async-1');
});

it('shows Retry creation for failed cloud machines and gates Remove on onRemove presence', async () => {
  const failedMachine = {
    id: 'cm-err-1',
    workspaceId: 'ws-1',
    lodyMachineId: 'cloud-err-1',
    displayName: 'Broken Cloud',
    shape: 'm-8' as const,
    appliedShape: null,
    lifecycleState: 'error' as const,
    powerState: 'unknown' as const,
    provisionStage: null,
    provisionStartedAt: null,
    region: 'iad',
    lastWokenAt: null,
    lastError: 'Daemon failed to start in time.',
    createdAt: 1,
    updatedAt: 2,
  };
  const onProvision = vi.fn(async () => ({
    ...failedMachine,
    lifecycleState: 'provisioning' as const,
  }));
  const onRemove = vi.fn(async () => {});
  const baseProps: MachinePairingDialogProps = {
    open: true,
    defaultTab: 'cloud',
    onOpenChange: () => {},
    requestId: 'synthetic',
    status: 'pending',
    command: 'curl synthetic',
    expiresAt: 60000,
    creating: false,
    createError: null,
    onRetry: () => {},
    onCancelRequest: async () => {},
    onConfigureAgents: () => {},
    cloudMachineProvision: {
      access: {
        workspaceId: 'ws-1',
        supported: true,
        status: 'active',
        maxMachines: 1,
        activeMachineCount: 0,
        defaultShape: 'm-4',
        allowedShapes: ['m-4', 'm-8'],
        region: 'iad',
        activatedAt: 1,
      },
      cloudMachines: [failedMachine],
      onProvision,
      onOpenMachineSettings: () => {},
    },
  };

  await act(async () => root.render(<MachinePairingDialog {...baseProps} />));
  expect(document.body.textContent).toContain('Cloud machine creation failed');
  expect(document.body.textContent).toContain('Daemon failed to start in time.');
  expect(
    [...document.querySelectorAll('button')].some((btn) => btn.textContent?.trim() === 'Remove')
  ).toBe(false);
  const retryBtn = [...document.querySelectorAll('button')].find(
    (btn) => btn.textContent?.trim() === 'Retry creation'
  );
  expect(retryBtn).toBeDefined();
  await act(async () => retryBtn?.click());
  expect(onProvision).toHaveBeenCalledWith({ displayName: 'Broken Cloud', shape: 'm-8' });

  await act(async () =>
    root.render(
      <MachinePairingDialog
        {...baseProps}
        cloudMachineProvision={{ ...baseProps.cloudMachineProvision!, onRemove }}
      />
    )
  );
  const removeBtn = [...document.querySelectorAll('button')].find(
    (btn) => btn.textContent?.trim() === 'Remove'
  );
  expect(removeBtn).toBeDefined();
  await act(async () => removeBtn?.click());
  expect(onRemove).toHaveBeenCalledWith('cloud-err-1');
});

describe('Add machine flow shared by Settings and the new-chat machine menu', () => {
  type ServerRequest = { status: MachinePairingStatus; machineId?: string; machineName?: string };
  let server: Map<string, ServerRequest>;
  let created: Array<{ id: string; workspaceId: string }>;
  let uninstallPort: () => void;
  let store: ReturnType<typeof createStore>;

  const platformWith = (capabilities = CLOUD_PLATFORM_CAPABILITIES): PlatformProvider => ({
    ...TEST_CLOUD_PLATFORM,
    capabilities,
    cloudApi: {
      ...TEST_CLOUD_PLATFORM.cloudApi!,
      useQuery: ((op: { name: string }, args: { requestId?: string } | 'skip') => {
        if (op.name !== 'machinePairing:getRequest' || args === 'skip') return undefined;
        const request = server.get(args.requestId ?? '');
        return request ? { id: args.requestId, ...request } : null;
      }) as CloudApi['useQuery'],
      useQueryState: (() => ({
        data: undefined,
        error: null,
        retry: () => {},
      })) as CloudApi['useQueryState'],
      useMutation: ((op: { name: string }) => async (args: { requestId: string }) => {
        if (op.name === 'machinePairing:cancelRequest') {
          server.set(args.requestId, { status: 'cancelled' });
        }
        return null;
      }) as CloudApi['useMutation'],
      useAction: (() => async () => {
        throw new Error('cloud machine actions are not part of these cases');
      }) as CloudApi['useAction'],
    },
  });

  /** Settings → Machines' entry: present only while the Settings modal is open. */
  function SettingsEntry() {
    const entry = useMachinePairingEntry();
    return (
      <AddMachineButton unavailableReason={entry.unavailableReason} onClick={() => entry.open()} />
    );
  }

  const selectableMachine = () => true;
  const selectMachine = (machineId: string) => {
    flow.selected.push(machineId);
  };

  /** The new-chat machine menu's entry and its auto-select of a paired machine. */
  function LandingEntry() {
    const entry = useMachinePairingEntry();
    usePairedMachineAutoSelect(entry, selectableMachine, selectMachine);
    return (
      <button
        type="button"
        data-testid="landing-add-machine"
        data-request={entry.requestId ?? ''}
        data-status={entry.status ?? ''}
        data-paired={entry.pairedMachineId ?? ''}
        onClick={() => entry.open()}
      >
        landing
      </button>
    );
  }

  const render = async ({
    settingsOpen = true,
    landingOpen = true,
    platform = platformWith(),
  }: { settingsOpen?: boolean; landingOpen?: boolean; platform?: PlatformProvider } = {}) =>
    act(async () =>
      root.render(
        <PlatformContext.Provider value={platform}>
          <Provider store={store}>
            <MachinePairingHost />
            {settingsOpen ? <SettingsEntry /> : null}
            {landingOpen ? <LandingEntry /> : null}
          </Provider>
        </PlatformContext.Provider>
      )
    );
  const settingsAddMachine = () =>
    document.querySelector<HTMLButtonElement>('[data-testid="settings-add-machine"]')!;
  const landing = () =>
    document.querySelector<HTMLButtonElement>('[data-testid="landing-add-machine"]')!;
  const dialogOpen = () => document.querySelector('[role="dialog"]') !== null;
  const closeDialog = async () => {
    const close = [...document.querySelectorAll('button')].find(
      (button) =>
        button.textContent === 'Skip for now' || button.getAttribute('aria-label') === 'Close'
    );
    expect(close).toBeDefined();
    await act(async () => close?.click());
    expect(dialogOpen()).toBe(false);
  };
  const createdIds = () => created.map((request) => request.id);

  beforeEach(() => {
    server = new Map();
    created = [];
    flow.toasts = [];
    flow.selected = [];
    flow.workspaceId = 'ws-pairing';
    store = createStore();
    store.set(authTokenAtom, 'synthetic-session');
    uninstallPort = installCloudHttpPort({
      authBaseUrl: 'https://auth.invalid',
      serverBaseUrl: null,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: { body: string }) => {
        expect(url).toBe('https://auth.invalid/api/cli/machine-pairing/create');
        const { workspaceId } = JSON.parse(init.body) as { workspaceId: string };
        const id = `req-${created.length + 1}`;
        created.push({ id, workspaceId });
        server.set(id, { status: 'pending' });
        return new Response(
          JSON.stringify({
            request: { id, status: 'pending', expiresAt: 30 * 60_000 },
            token: `lody_pair_${id}`,
          }),
          { status: 200 }
        );
      })
    );
  });
  afterEach(() => {
    uninstallPort();
    vi.unstubAllGlobals();
  });

  it('keeps a request started in Settings alive after Settings closes and resumes it from new chat', async () => {
    await render();
    await act(async () => settingsAddMachine().click());
    expect(document.body.textContent).toContain('lody_pair_req-1');
    await closeDialog();

    await render({ settingsOpen: false });
    expect(landing().dataset.request).toBe('req-1');
    expect(landing().dataset.status).toBe('pending');

    await act(async () => landing().click());
    expect(createdIds()).toEqual(['req-1']);
    expect(document.body.textContent).toContain('lody_pair_req-1');
  });

  it('announces a machine that registers after every surface closed, once, and offers it for auto-select', async () => {
    await render();
    await act(async () => settingsAddMachine().click());
    await closeDialog();
    await render({ settingsOpen: false });

    server.set('req-1', { status: 'registered', machineId: 'm-1', machineName: 'build-box' });
    await render({ settingsOpen: false });
    expect(flow.toasts).toEqual(['build-box connected successfully.']);
    expect(landing().dataset.status).toBe('registered');
    expect(landing().dataset.paired).toBe('m-1');
    expect(flow.selected).toEqual(['m-1']);

    await render();
    await render({ settingsOpen: false });
    expect(flow.toasts).toHaveLength(1);
    expect(flow.selected).toEqual(['m-1']);
  });

  it('leaves a later new chat on the machine the user picked after a registration', async () => {
    await render();
    await act(async () => settingsAddMachine().click());
    server.set('req-1', { status: 'registered', machineId: 'm-1', machineName: 'build-box' });
    await render();
    expect(flow.selected).toEqual(['m-1']);
    await closeDialog();

    // The user leaves new chat (picking another machine's project there), then comes back.
    await render({ landingOpen: false });
    await render();
    await render({ landingOpen: false });
    await render();
    expect(landing().dataset.status).toBe('registered');
    expect(flow.selected).toEqual(['m-1']);
  });

  it('does not select a machine that registered while no new chat was open', async () => {
    await render({ landingOpen: false });
    await act(async () => settingsAddMachine().click());
    await closeDialog();
    server.set('req-1', { status: 'registered', machineId: 'm-1', machineName: 'build-box' });
    await render({ landingOpen: false });
    expect(flow.toasts).toEqual(['build-box connected successfully.']);

    await render();
    expect(flow.selected).toEqual([]);
  });

  it('gives a fresh one-time command for the next machine once one has connected', async () => {
    await render();
    await act(async () => settingsAddMachine().click());
    server.set('req-1', { status: 'registered', machineId: 'm-1', machineName: 'build-box' });
    await render();
    expect(document.body.textContent).toContain('Machine connected');
    await closeDialog();
    // The connected view already told the user; no toast follows it.
    expect(flow.toasts).toEqual([]);

    await act(async () => landing().click());
    expect(createdIds()).toEqual(['req-1', 'req-2']);
    expect(document.body.textContent).toContain('lody_pair_req-2');
    expect(document.body.textContent).not.toContain('Machine connected');
  });

  it('resumes a signing-in request and starts a new one after the command expired', async () => {
    await render();
    await act(async () => settingsAddMachine().click());
    server.set('req-1', { status: 'claimed' });
    await render();
    await closeDialog();
    await act(async () => landing().click());
    expect(createdIds()).toEqual(['req-1']);
    expect(document.body.textContent).toContain('Machine is signing in');
    await closeDialog();

    server.set('req-1', { status: 'pending' });
    await render();
    vi.setSystemTime(30 * 60_000 + 1);
    await act(async () => settingsAddMachine().click());
    expect(createdIds()).toEqual(['req-1', 'req-2']);
  });

  it('keeps each workspace on its own request', async () => {
    await render();
    await act(async () => settingsAddMachine().click());
    expect(created).toEqual([{ id: 'req-1', workspaceId: 'ws-pairing' }]);

    flow.workspaceId = 'ws-other';
    await render();
    expect(dialogOpen()).toBe(false);
    expect(landing().dataset.request).toBe('');
    await act(async () => landing().click());
    expect(created[1]).toEqual({ id: 'req-2', workspaceId: 'ws-other' });
    expect(document.body.textContent).toContain('lody_pair_req-2');
    expect(document.body.textContent).not.toContain('lody_pair_req-1');
    await closeDialog();

    flow.workspaceId = 'ws-pairing';
    await render();
    expect(dialogOpen()).toBe(false);
    expect(landing().dataset.request).toBe('req-1');
    await act(async () => landing().click());
    expect(createdIds()).toEqual(['req-1', 'req-2']);
    expect(document.body.textContent).toContain('lody_pair_req-1');
  });

  it('shows recovery guidance and a quick retry action when claimed pairing stalls', async () => {
    await render();
    await act(async () => settingsAddMachine().click());
    server.set('req-1', { status: 'claimed' });
    await render();
    expect(document.body.textContent).toContain('Machine is signing in');
    expect(document.querySelector('[data-testid="machine-pairing-claimed-slow-hint"]')).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(45_000);
    });
    const slowHint = document.querySelector('[data-testid="machine-pairing-claimed-slow-hint"]');
    expect(slowHint?.textContent).toContain('lody daemon restart');

    const createNew = [...document.querySelectorAll('button')].find(
      (button) => button.textContent === 'Create a new request'
    );
    expect(createNew).toBeDefined();
    await act(async () => createNew?.click());
    expect(server.get('req-1')).toEqual({ status: 'cancelled' });
    expect(createdIds()).toEqual(['req-1', 'req-2']);
    expect(document.body.textContent).toContain('lody_pair_req-2');
  });

  it('shows Add machine disabled with the reason on a local-only build', async () => {
    await render({ platform: platformWith(LOCAL_PLATFORM_CAPABILITIES) });
    expect(settingsAddMachine().disabled).toBe(true);
    await act(async () => settingsAddMachine().click());
    expect(created).toEqual([]);
    expect(dialogOpen()).toBe(false);
  });

  it('disables Add machine and skips pairing dialog for E2EE guests', async () => {
    store.set(runtimeAtom, {
      workspaceId: 'ws-pairing',
      contentMode: 'e2ee',
      protectedMemberRole: {
        get: () => 'guest' as const,
        subscribe: () => () => undefined,
      },
    } as never);
    const e2eePlatform: PlatformProvider = {
      ...platformWith(CLOUD_PLATFORM_CAPABILITIES),
      e2eeWorkspaces: {
        runtime: {
          beginRemoteMachinePairing: vi.fn(),
          inspectRemoteMachinePairing: vi.fn(),
          approveRemoteMachinePairing: vi.fn(),
          cancelRemoteMachinePairing: vi.fn(),
        },
      } as never,
    };
    await render({ platform: e2eePlatform });
    expect(settingsAddMachine().disabled).toBe(true);
    await act(async () => settingsAddMachine().click());
    expect(e2eePlatform.e2eeWorkspaces!.runtime!.beginRemoteMachinePairing).not.toHaveBeenCalled();
    expect(dialogOpen()).toBe(false);
  });
});
