// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore, Provider } from 'jotai';
import type {
  CloudMachineShape,
  CloudMachineSummary,
  CloudMachineWorkspaceAccess,
} from '@lody/cloud-api';
import type { MachineId } from '@lody/shared';
import {
  cloudMachinesBetaEnabledAtom,
  developerModeEnabledAtom,
  settingsDialogOpenAtom,
} from '../src/atoms/settings';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '../src/atoms/workspace-context';
import { initI18n } from '../src/i18n';
import { TestCloudPlatformProvider } from './test-platform';

const cloudAccess = vi.hoisted(() => ({
  current: {
    workspaceId: 'ws-1',
    supported: true,
    status: 'active',
    maxMachines: 3,
    activeMachineCount: 1,
    defaultShape: 'm-4',
    allowedShapes: ['m-4', 'm-8', 'b-16'],
    region: 'iad',
    activatedAt: 1,
  } as CloudMachineWorkspaceAccess,
}));

vi.mock('../src/hooks/use-workspace-cloud-machines', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/hooks/use-workspace-cloud-machines')>()),
  useCloudMachineDeveloperAccess: () => ({
    access: cloudAccess.current,
    error: null,
    retry: () => {},
    isLoading: false,
  }),
  useWorkspaceCloudMachines: () => ({
    machines: [],
    machinesById: new Map(),
    alwaysOnlineMachineIds: new Set(),
    wakingMachineIds: new Set(),
  }),
}));

vi.mock('@lody/platform/react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@lody/platform/react')>()),
  useCloudMutation: () => vi.fn(),
  useCloudAction: () => vi.fn(),
}));

vi.mock('@tanstack/react-router', () => ({
  useRouter: () => ({ navigate: vi.fn() }),
}));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => false }));

import { CloudMachineCreateDialog } from '../src/components/settings/cloud-machine-create-dialog';
import { CloudMachinesBetaPanel } from '../src/components/settings/cloud-machines-beta-panel';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function access(overrides: Partial<CloudMachineWorkspaceAccess> = {}): CloudMachineWorkspaceAccess {
  return {
    workspaceId: 'ws-1',
    supported: true,
    status: 'active',
    maxMachines: 3,
    activeMachineCount: 1,
    defaultShape: 'm-4',
    allowedShapes: ['m-4', 'm-8', 'b-16'],
    region: 'iad',
    activatedAt: 1,
    ...overrides,
  };
}

function machine(overrides: Partial<CloudMachineSummary> = {}): CloudMachineSummary {
  return {
    id: 'cm-new',
    workspaceId: 'ws-1',
    lodyMachineId: 'cloud-new',
    displayName: 'Build Cloud',
    shape: 'm-8',
    appliedShape: 'm-8',
    lifecycleState: 'ready',
    powerState: 'waking',
    region: 'iad',
    lastWokenAt: null,
    lastError: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function setInputValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function buttonWithText(text: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.textContent?.trim() === text
  );
}

describe('CloudMachineCreateDialog', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(async () => {
    await initI18n('en');
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
    document.body.replaceChildren();
  });

  function renderDialog({
    accessValue = access(),
    onProvision = vi.fn(async () => machine()),
    onConfigureAgents = vi.fn(),
    onOpenMachine = vi.fn(),
  }: {
    accessValue?: CloudMachineWorkspaceAccess;
    onProvision?: (args: {
      displayName: string;
      shape: CloudMachineShape;
    }) => Promise<CloudMachineSummary>;
    onConfigureAgents?: (machineId: MachineId) => void;
    onOpenMachine?: (machineId: MachineId) => void;
  } = {}) {
    function Host() {
      const [open, setOpen] = useState(true);
      return (
        <CloudMachineCreateDialog
          open={open}
          onOpenChange={setOpen}
          access={accessValue}
          onProvision={onProvision}
          onConfigureAgents={onConfigureAgents}
          onOpenMachine={onOpenMachine}
        />
      );
    }
    return act(async () => root?.render(<Host />));
  }

  async function submitForm(name?: string) {
    if (name !== undefined) {
      const input = document.querySelector<HTMLInputElement>(
        'input[placeholder="Lody Cloud Machine"]'
      );
      expect(input).toBeTruthy();
      await act(async () => setInputValue(input!, name));
    }
    const shape = buttonWithText('8 vCPU · 16 GB');
    expect(shape).toBeTruthy();
    await act(async () => shape?.click());
    const add = buttonWithText('Add Lody Machine');
    expect(add).toBeTruthy();
    await act(async () => add?.click());
    await act(async () => {});
  }

  it('submits the trimmed name and selected shape', async () => {
    const onProvision = vi.fn(async () => machine());
    await renderDialog({ onProvision });
    await submitForm('  Build Cloud  ');
    expect(onProvision).toHaveBeenCalledWith({ displayName: 'Build Cloud', shape: 'm-8' });
  });

  it('disables a shape outside the workspace allowance', async () => {
    await renderDialog({ accessValue: access({ allowedShapes: ['m-4'] }) });
    expect(buttonWithText('8 vCPU · 16 GB')?.disabled).toBe(true);
    expect(buttonWithText('4 vCPU · 8 GB')?.disabled).toBe(false);
  });

  it('shows the mapped inline error after provisioning rejects', async () => {
    await renderDialog({
      onProvision: vi.fn(async () => {
        throw new Error('cloud capacity exhausted');
      }),
    });
    await submitForm();
    expect(document.body.textContent).toContain('cloud capacity exhausted');
    expect(document.body.textContent).not.toContain('Machine connected');
  });

  it('shows the connected state and Configure agents reports the new machine id', async () => {
    const onConfigureAgents = vi.fn();
    await renderDialog({ onConfigureAgents });
    await submitForm('Build Cloud');
    expect(document.body.textContent).toContain('Machine connected');
    const configure = buttonWithText('Configure agents');
    expect(configure).toBeTruthy();
    await act(async () => configure?.click());
    expect(onConfigureAgents).toHaveBeenCalledWith('cloud-new');
  });

  it('Open machine reports the new machine id', async () => {
    const onOpenMachine = vi.fn();
    await renderDialog({ onOpenMachine });
    await submitForm('Build Cloud');
    const openMachine = buttonWithText('Open machine');
    expect(openMachine).toBeTruthy();
    await act(async () => openMachine?.click());
    expect(onOpenMachine).toHaveBeenCalledWith('cloud-new');
  });

  it('shows the quota limit instead of the form when full', async () => {
    await renderDialog({ accessValue: access({ activeMachineCount: 3, maxMachines: 3 }) });
    expect(document.body.textContent).toContain('3/3 cloud machine added');
    expect(document.querySelector('input[placeholder="Lody Cloud Machine"]')).toBeNull();
    expect(buttonWithText('Add Lody Machine')).toBeUndefined();
  });
});

describe('CloudMachinesBetaPanel create entry', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(async () => {
    await initI18n('en');
    cloudAccess.current = { ...cloudAccess.current, activeMachineCount: 1, status: 'active' };
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
    document.body.replaceChildren();
  });

  it('opens the create dialog in place and leaves Settings open', async () => {
    const store = createStore();
    store.set(settingsDialogOpenAtom, true);
    store.set(developerModeEnabledAtom, true);
    store.set(cloudMachinesBetaEnabledAtom, true);
    store.set(currentWorkspaceIdAtom, 'ws-1' as never);
    store.set(currentWorkspaceSlugAtom, 'acme');
    await act(async () =>
      root?.render(
        <TestCloudPlatformProvider>
          <Provider store={store}>
            <CloudMachinesBetaPanel />
          </Provider>
        </TestCloudPlatformProvider>
      )
    );
    const create = buttonWithText('Create cloud machine');
    expect(create).toBeTruthy();
    await act(async () => create?.click());
    expect(document.querySelector('input[placeholder="Lody Cloud Machine"]')).not.toBeNull();
    expect(store.get(settingsDialogOpenAtom)).toBe(true);
  });
});
