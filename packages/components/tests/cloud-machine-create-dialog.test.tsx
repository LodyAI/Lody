// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CloudMachineShape,
  CloudMachineSummary,
  CloudMachineWorkspaceAccess,
} from '@lody/cloud-api';
import type { MachineId } from '@lody/shared';
import { Provider, createStore } from 'jotai';
import { PlatformContext } from '@lody/platform/react';
import type { PlatformProvider } from '@lody/platform';
import type { WorkspaceId } from '@lody/shared';
import { userAtom } from '../src/atoms';
import { setWorkspaceContextAtom } from '../src/atoms/workspace-context';
import { workspaceContentModeAtom } from '../src/atoms/workspace-content-mode';
import { AuthenticatedConvexContext } from '../src/hooks/use-authenticated-convex';
import { useCloudMachineDeveloperAccess } from '../src/hooks/use-workspace-cloud-machines';
import { cloudOperations } from '../src/lib/cloud-api-operations';
import { TEST_CLOUD_PLATFORM } from './test-platform';
import { initI18n } from '../src/i18n';
import {
  CloudMachineCreateDialog,
  useCloudMachineProvision,
  type CloudMachineProvisionPhase,
} from '../src/components/settings/cloud-machine-create-dialog';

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
  }: {
    accessValue?: CloudMachineWorkspaceAccess;
    onProvision?: (args: {
      displayName: string;
      shape: CloudMachineShape;
    }) => Promise<CloudMachineSummary>;
  } = {}) {
    function Host() {
      const [open, setOpen] = useState(true);
      return (
        <CloudMachineCreateDialog
          open={open}
          onOpenChange={setOpen}
          access={accessValue}
          onProvision={onProvision}
          onConfigureAgents={() => {}}
          onOpenMachine={() => {}}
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
    const alert = document.body.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('cloud capacity exhausted');
    expect(document.body.textContent).not.toContain('Machine connected');
  });

  it('shows the creating screen without configure actions for a provisioning machine', async () => {
    const onProvision = vi.fn(async () =>
      machine({ lifecycleState: 'provisioning', provisionStage: 'creating_volume' })
    );
    await renderDialog({ onProvision });
    await submitForm();
    expect(document.body.textContent).toContain('Creating Build Cloud');
    expect(buttonWithText('Configure agents')).toBeUndefined();
    expect(buttonWithText('Open machine')).toBeTruthy();
    expect(buttonWithText('Close')).toBeTruthy();
  });

  it('shows the quota limit instead of the form when full', async () => {
    await renderDialog({ accessValue: access({ activeMachineCount: 3, maxMachines: 3 }) });
    expect(document.body.textContent).toContain('3/3 cloud machine added');
    expect(document.querySelector('input[placeholder="Lody Cloud Machine"]')).toBeNull();
    expect(buttonWithText('Add Lody Machine')).toBeUndefined();
  });
});

describe('useCloudMachineProvision', () => {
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
  });

  function renderProvisionHook(
    onProvision: (args: {
      displayName: string;
      shape: CloudMachineShape;
    }) => Promise<CloudMachineSummary>
  ) {
    const api: {
      phase: CloudMachineProvisionPhase;
      submit: (args: { displayName: string; shape: CloudMachineShape }) => void;
      reset: () => void;
    } = {
      phase: { kind: 'idle' },
      submit: () => {},
      reset: () => {},
    };
    function Probe() {
      const hook = useCloudMachineProvision(onProvision);
      Object.assign(api, hook);
      return null;
    }
    return { api, render: () => act(async () => root?.render(<Probe />)) };
  }

  const args = { displayName: 'Build Cloud', shape: 'm-4' as CloudMachineShape };

  it('moves to connected after a successful provision', async () => {
    const { api, render } = renderProvisionHook(async () => machine());
    await render();
    await act(async () => api.submit(args));
    expect(api.phase).toEqual({ kind: 'connected', machine: machine() });
  });

  it('maps a rejection into the failed phase message', async () => {
    const { api, render } = renderProvisionHook(async () => {
      throw new Error('quota exceeded');
    });
    await render();
    await act(async () => api.submit(args));
    expect(api.phase).toEqual({ kind: 'failed', message: 'quota exceeded' });
  });

  it('drops a late result after reset while provisioning is in flight', async () => {
    let resolveProvision: (machine: CloudMachineSummary) => void = () => {};
    const { api, render } = renderProvisionHook(
      () =>
        new Promise<CloudMachineSummary>((resolve) => {
          resolveProvision = resolve;
        })
    );
    await render();
    await act(async () => api.submit(args));
    expect(api.phase.kind).toBe('provisioning');
    await act(async () => api.reset());
    expect(api.phase.kind).toBe('idle');
    await act(async () => resolveProvision(machine()));
    expect(api.phase.kind).toBe('idle');
  });

  it('ignores a second submit while provisioning', async () => {
    let calls = 0;
    const { api, render } = renderProvisionHook(async () => {
      calls += 1;
      return machine();
    });
    await render();
    await act(async () => {
      api.submit(args);
      api.submit(args);
    });
    expect(calls).toBe(1);
  });
});

describe('useCloudMachineDeveloperAccess', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
  });

  it('skips getWorkspaceAccess during pending admission and in E2EE workspaces, and queries once plaintext is admitted', async () => {
    const calls: Array<{ op: unknown; args: unknown }> = [];
    const platform: PlatformProvider = {
      ...TEST_CLOUD_PLATFORM,
      cloudApi: {
        ...TEST_CLOUD_PLATFORM.cloudApi!,
        useQueryState: (op, args) => {
          calls.push({ op, args });
          return { data: undefined, error: null, retry: () => {} };
        },
      },
    };
    const store = createStore();
    store.set(userAtom, { id: 'user-1' } as never);
    store.set(setWorkspaceContextAtom, {
      workspaceId: 'ws-1' as WorkspaceId,
      slug: 'team',
    });

    function Probe() {
      useCloudMachineDeveloperAccess({ enabled: true, workspaceId: 'ws-1' });
      return null;
    }

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const renderProbe = () =>
      act(async () => {
        root?.render(
          <PlatformContext.Provider value={platform}>
            <Provider store={store}>
              <AuthenticatedConvexContext.Provider
                value={{
                  isAuthenticated: true,
                  isLoading: false,
                  authSessionId: 'sess-1',
                  confirmedUnauthenticated: false,
                  isRecovering: false,
                  claimAutomaticCommand: () => false,
                  requestAuthRecovery: () => {},
                }}
              >
                <Probe />
              </AuthenticatedConvexContext.Provider>
            </Provider>
          </PlatformContext.Provider>
        );
      });

    // Pending admission: descriptor not yet published.
    await renderProbe();
    expect(calls.at(-1)).toEqual({
      op: cloudOperations.cloudMachines.getWorkspaceAccess,
      args: 'skip',
    });

    // E2EE workspace: must remain skipped.
    await act(async () => {
      store.set(workspaceContentModeAtom, {
        accountId: 'user-1',
        workspaceId: 'ws-1',
        workspaceSlug: 'team',
        descriptor: {
          workspaceId: 'ws-1',
          contentMode: 'e2ee',
          contentModeVersion: 1,
          genesisHash: 'a'.repeat(64),
          cryptoOrgId: 'org-1',
          activation: 'control-only',
        },
      } as never);
    });
    expect(calls.at(-1)).toEqual({
      op: cloudOperations.cloudMachines.getWorkspaceAccess,
      args: 'skip',
    });

    // Admitted plaintext workspace: query runs.
    await act(async () => {
      store.set(workspaceContentModeAtom, {
        accountId: 'user-1',
        workspaceId: 'ws-1',
        workspaceSlug: 'team',
        descriptor: {
          workspaceId: 'ws-1',
          contentMode: 'plaintext',
          contentModeVersion: 1,
        },
      } as never);
    });
    expect(calls.at(-1)).toEqual({
      op: cloudOperations.cloudMachines.getWorkspaceAccess,
      args: { workspaceId: 'ws-1' },
    });
  });
});
