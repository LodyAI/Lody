// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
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
vi.mock('@/lib/toast', () => ({ toast: { success: () => {}, error: () => {} } }));
import {
  MachinePairingDialog,
  type MachinePairingDialogProps,
} from '../src/components/chat/machine-pairing-dialog';
import { initI18n } from '../src/i18n';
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
  const windows = [...document.querySelectorAll('button')].find(
    (button) => button.textContent === 'Windows (PowerShell)'
  );
  expect(windows).toBeDefined();
  await act(async () => windows?.click());
  expect(document.body.textContent).toContain('windows-secret');
  expect(document.body.textContent).not.toContain('unix-secret');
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
