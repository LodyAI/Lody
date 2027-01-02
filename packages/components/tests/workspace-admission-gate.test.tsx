// @vitest-environment jsdom
import {
  createRootRoute,
  createRoute,
  createRouter,
  createMemoryHistory,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { runtimeInitializingAtom } from '../src/atoms/control-connection';

import React, { act } from 'react';
import { JSDOM } from 'jsdom';
import { createRoot, type Root } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import type {
  E2eeWorkspaceRuntime,
  E2eeRuntimeStatus,
  PlatformE2eeWorkspaces,
  PlatformProvider,
} from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import { createStaticStore, createStore as createPlatformStore } from '@lody/platform';
import type { WorkspacesState } from '@lody/platform';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const navigation = vi.hoisted(() => ({ calls: [] as unknown[] }));
vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<typeof import('@tanstack/react-router')>()),
  useNavigate: () => (options: unknown) => {
    navigation.calls.push(options);
    return Promise.resolve();
  },
}));

import { WorkspaceAdmissionGate } from '../src/components/workspace-admission-gate';
import { currentWorkspaceIdAtom, userAtom } from '../src/atoms';
import type { WorkspaceId } from '@lody/shared';

import { workspaceContentModeAtom } from '../src/atoms/workspace-content-mode';
import {
  runtimeAtom,
  workspaceModeAdmissionRetryAtom,
  workspaceRuntimeInitFailureAtom,
  type WorkspaceRuntimeInitFailure,
} from '../src/atoms/runtime';
import { initI18n } from '../src/i18n';
import {
  readWorkspaceModeEvidence,
  recoverE2eeWorkspaceIdentity,
  retainWorkspaceModeProof,
  savePendingE2eeWorkspace,
} from '../src/lib/e2ee-workspace-storage';
import { TEST_CLOUD_PLATFORM } from './test-platform';

const platform: PlatformProvider = {
  ...TEST_CLOUD_PLATFORM,
  e2eeWorkspaces: {} as PlatformE2eeWorkspaces,
};

describe('WorkspaceAdmissionGate', () => {
  let root: Root;
  let container: HTMLDivElement;
  let store: ReturnType<typeof createStore>;

  const render = () =>
    act(async () => {
      root.render(
        <React.StrictMode>
          <PlatformContext.Provider value={platform}>
            <Provider store={store}>
              <WorkspaceAdmissionGate workspaceName="alpha">
                <div>workspace content</div>
              </WorkspaceAdmissionGate>
            </Provider>
          </PlatformContext.Provider>
        </React.StrictMode>
      );
    });
  const fail = (failure: Omit<WorkspaceRuntimeInitFailure, 'workspaceSlug'>) =>
    store.set(workspaceRuntimeInitFailureAtom, { workspaceSlug: 'alpha', ...failure });
  const text = () => container.textContent ?? '';

  beforeEach(async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    await initI18n('en');
    localStorage.clear();
    Object.assign(platform.e2eeWorkspaces!, { runtime: undefined });
    Object.assign(platform, { identity: TEST_CLOUD_PLATFORM.identity });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    store = createStore();
    store.set(userAtom, { id: 'account' } as never);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it.each([
    { paired: false, saved: false, path: '/workspace/e2ee/encrypted', shows: 'Pair this desktop' },
    { paired: false, saved: true, path: '/workspace/create', shows: 'Unfinished workspaces' },
    { paired: true, saved: false, path: '/alpha/chat', shows: 'encrypted chat' },
  ])(
    'routes encrypted admission by runtime and saved creation (paired=$paired, saved=$saved)',
    async ({ paired, saved, path, shows }) => {
      if (saved)
        savePendingE2eeWorkspace(localStorage, {
          accountId: 'account',
          requestId: 'request-1',
          name: 'Alpha',
          slug: 'alpha',
        });
      Object.assign(platform.e2eeWorkspaces!, { runtime: native() });
      const mode = {
        accountId: 'account',
        workspaceSlug: 'alpha',
        workspaceId: 'encrypted',
        descriptor: {
          workspaceId: 'encrypted',
          contentMode: 'e2ee' as const,
          contentModeVersion: 1 as const,
          activation: 'control-only' as const,
          genesisHash: 'ab'.repeat(32),
          cryptoOrgId: 'ab'.repeat(32),
        },
      };
      store.set(workspaceContentModeAtom, mode);
      store.set(runtimeInitializingAtom, false);
      if (paired)
        store.set(runtimeAtom, {
          accountId: 'account',
          workspaceSlug: 'alpha',
          workspaceId: 'encrypted',
          contentMode: 'e2ee',
        } as never);
      const rootRoute = createRootRoute({ component: Outlet });
      const router = createRouter({
        history: createMemoryHistory({ initialEntries: ['/alpha/chat'] }),
        routeTree: rootRoute.addChildren([
          createRoute({
            getParentRoute: () => rootRoute,
            path: '/alpha/chat',
            component: () => (
              <WorkspaceAdmissionGate workspaceName="alpha">
                <div>encrypted chat</div>
              </WorkspaceAdmissionGate>
            ),
          }),
          createRoute({
            getParentRoute: () => rootRoute,
            path: '/workspace/e2ee/$workspaceId',
            component: () => <div>Pair this desktop</div>,
          }),
          createRoute({
            getParentRoute: () => rootRoute,
            path: '/workspace/create',
            component: () => <div>Unfinished workspaces</div>,
          }),
        ]),
      });
      await act(async () => {
        await router.load();
        root.render(
          <PlatformContext.Provider value={platform}>
            <Provider store={store}>
              <RouterProvider router={router} />
            </Provider>
          </PlatformContext.Provider>
        );
      });
      expect(router.state.location.pathname).toBe(path);
      expect(text()).toContain(shows);
    }
  );

  it('explains terminal member removal and offers a way back to workspaces', async () => {
    navigation.calls.length = 0;
    fail({ errorType: 'e2ee_member_removed' });
    await render();
    expect(text()).toContain('Workspace access removed');
    expect(text()).toContain('Rejoining requires a new invitation');
    expect(text()).not.toContain('workspace content');
    const button = container.querySelector('button');
    expect(button?.textContent).toBe('Back to workspaces');
    await act(async () => button!.click());
    expect(navigation.calls).toEqual([
      { to: '/workspace/create', search: { allowExisting: true } },
    ]);
  });

  it('explains a revoked device and offers to pair it again from the workspace control page', async () => {
    navigation.calls.length = 0;
    fail({ errorType: 'e2ee_device_revoked', workspaceId: 'workspace-1' });
    await render();
    expect(text()).toContain('This device was removed from the workspace');
    expect(text()).not.toContain('Rejoining requires a new invitation');
    expect(text()).not.toContain('workspace content');
    const button = container.querySelector('button');
    expect(button?.textContent).toBe('Pair this device again');
    await act(async () => button!.click());
    expect(navigation.calls).toEqual([
      {
        to: '/workspace/e2ee/$workspaceId',
        params: { workspaceId: 'workspace-1' },
        search: { blocked: true },
      },
    ]);
  });

  it('explains an encrypted workspace this device cannot open offline instead of routing to control', async () => {
    navigation.calls.length = 0;
    fail({ errorType: 'PersonalHostError', awaitingLogin: true });
    await render();
    expect(text()).toContain("can't open offline on this device");
    expect(text()).toContain('Connect to the internet');
    expect(text()).not.toContain('workspace content');
    expect(navigation.calls).toEqual([]);
    const before = store.get(workspaceModeAdmissionRetryAtom);
    await act(async () => container.querySelector('button')!.click());
    expect(store.get(workspaceModeAdmissionRetryAtom)).toBe(before + 1);
  });

  it('renders an ordinary workspace under a provisional verdict without mentioning encryption', async () => {
    store.set(workspaceContentModeAtom, {
      accountId: 'account',
      workspaceSlug: 'alpha',
      workspaceId: null,
      descriptor: null,
    });
    await render();
    expect(text()).toBe('workspace content');
  });
  it('retries an ordinary workspace after deleting its unreadable optional proof without native access', async () => {
    const key = 'lody-workspace-mode-proof:account:ordinary';
    localStorage.setItem(key, '{broken proof');
    Object.assign(platform.e2eeWorkspaces!, {
      runtime: {
        account: async () => {
          throw new Error('ordinary retry must not query native identity');
        },
        status: async () => {
          throw new Error('e2ee_not_open');
        },
      },
    });
    fail({
      errorType: 'E2eeLocalEvidenceCorruptError',
      modeAdmission: { knownEncrypted: false, workspaceId: 'ordinary' },
    });
    await render();
    const retry = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Retry'
    );
    await act(async () => retry?.click());
    expect(localStorage.getItem(key)).toBeNull();
    expect(store.get(workspaceModeAdmissionRetryAtom)).toBe(1);
    expect(text()).not.toMatch(/encrypt|mode|pair/i);
  });

  const hash = 'ab'.repeat(32);
  const pin = 'lody-e2ee-genesis-pin:account:encrypted';
  const known = 'lody-e2ee-known-mode:account:encrypted';
  const native = (status = { workspaceId: 'encrypted', genesisHash: hash } as E2eeRuntimeStatus) =>
    ({
      account: async () => ({ userId: 'account', source: 'offline' }),
      readIdentity: async () => ({
        workspaceId: status.workspaceId,
        genesisHash: status.genesisHash,
      }),
    }) as E2eeWorkspaceRuntime;
  const retry = () =>
    act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'Retry')
        ?.click();
    });

  it('restores unreadable markers from native verified identity and archives their exact bytes before retry', async () => {
    Object.assign(platform.e2eeWorkspaces!, { runtime: native() });
    localStorage.setItem(pin, 'broken pin');
    localStorage.setItem(known, 'broken marker');
    fail({
      errorType: 'E2eeLocalEvidenceCorruptError',
      modeAdmission: { knownEncrypted: true, workspaceId: 'encrypted' },
    });
    await render();
    await retry();
    expect(store.get(workspaceModeAdmissionRetryAtom)).toBe(1);
    expect(readWorkspaceModeEvidence(localStorage, 'account', 'encrypted').encrypted).toBe(true);
    expect(localStorage.getItem(pin)).toBe(hash);
    expect(localStorage.getItem(known)).toBe(hash);
    const originals = Object.keys(localStorage)
      .filter((key) => key.startsWith('lody-e2ee-evidence-archive:'))
      .map((key) => JSON.parse(localStorage.getItem(key)!));
    expect(originals).toEqual(
      expect.arrayContaining([
        { key: pin, raw: 'broken pin' },
        { key: known, raw: 'broken marker' },
      ])
    );
  });

  it('recovers with native offline identity after the renderer account snapshot expires', async () => {
    store.set(userAtom, null);
    Object.assign(platform, {
      identity: { ...platform.identity, session: createStaticStore({ status: 'loading' }) },
    });
    Object.assign(platform.e2eeWorkspaces!, { runtime: native() });
    localStorage.setItem(pin, 'broken pin');
    fail({
      errorType: 'E2eeLocalEvidenceCorruptError',
      modeAdmission: { knownEncrypted: true, workspaceId: 'encrypted' },
    });
    await render();
    await retry();
    expect(localStorage.getItem(pin)).toBe(hash);
    expect(store.get(workspaceModeAdmissionRetryAtom)).toBe(1);
  });

  it.each(['missing-native', 'conflict'])(
    'guides identity recheck instead of replacing evidence for %s',
    async (condition) => {
      localStorage.setItem(pin, 'broken pin');
      if (condition === 'conflict') {
        localStorage.setItem(known, 'cd'.repeat(32));
        Object.assign(platform.e2eeWorkspaces!, { runtime: native() });
      }
      fail({
        errorType: 'E2eeLocalEvidenceCorruptError',
        modeAdmission: { knownEncrypted: true, workspaceId: 'encrypted' },
      });
      await render();
      await retry();
      expect(store.get(workspaceModeAdmissionRetryAtom)).toBe(0);
      expect(text()).toContain('pair');
      expect(localStorage.getItem(pin)).toBe('broken pin');
      expect(
        Object.keys(localStorage).some((key) => key.startsWith('lody-e2ee-evidence-archive:'))
      ).toBe(false);
    }
  );

  it('rejects a different readable mode proof and an account switch during native recovery', async () => {
    retainWorkspaceModeProof(localStorage, 'account', 'alpha', {
      workspaceId: 'encrypted',
      contentMode: 'plaintext',
      contentModeVersion: 1,
    });
    localStorage.setItem(pin, 'broken pin');
    const recover = (runtime = native()) =>
      recoverE2eeWorkspaceIdentity({
        storage: localStorage,
        accountId: 'account',
        workspaceId: 'encrypted',
        runtime,
        isCurrent: () => true,
      });
    await expect(recover()).rejects.toThrow('conflicts');
    expect(localStorage.getItem(pin)).toBe('broken pin');
    localStorage.removeItem('lody-workspace-mode-proof:account:encrypted');
    let accountId = 'account';
    await expect(
      recover({
        ...native(),
        account: async () => ({ userId: accountId, source: 'offline' }),
        readIdentity: async () => {
          accountId = 'other';
          return { workspaceId: 'encrypted', genesisHash: hash } as E2eeRuntimeStatus;
        },
      })
    ).rejects.toThrow('checked again');
    expect(localStorage.getItem(pin)).toBe('broken pin');
  });

  it('keeps damaged originals when archive storage is full', async () => {
    const dom = new JSDOM('', { url: 'https://quota.test', storageQuota: 180 });
    const storage = dom.window.localStorage;
    storage.setItem(pin, 'broken pin');
    storage.setItem('filler', 'x'.repeat(100));
    await expect(
      recoverE2eeWorkspaceIdentity({
        storage,
        accountId: 'account',
        workspaceId: 'encrypted',
        runtime: native(),
        isCurrent: () => true,
      })
    ).rejects.toThrow();
    expect(storage.getItem(pin)).toBe('broken pin');
    dom.window.close();
  });

  it('fails closed with WebAssembly and Lockdown Mode guidance when WebAssembly is unavailable', async () => {
    fail({
      errorType: 'E2eeWebAssemblyUnavailableError',
      workspaceId: 'encrypted',
      modeAdmission: { knownEncrypted: true, workspaceId: 'encrypted' },
    });
    await render();
    const gate = container.querySelector('[data-testid="workspace-wasm-unavailable"]');
    expect(gate).not.toBeNull();
    expect(gate!.textContent).toContain('WebAssembly is required for encrypted workspaces');
    expect(gate!.textContent).toContain('Lockdown Mode');
    expect(gate!.textContent).toContain('native iOS');
  });

  it('explains blocked browser storage and hides Retry on SecurityError', async () => {
    fail({ errorType: 'SecurityError' });
    await render();
    const gate = container.querySelector('[data-testid="workspace-storage-blocked"]');
    expect(gate).not.toBeNull();
    expect(gate!.textContent).toContain('Browser storage is blocked');
    expect(gate!.textContent).not.toContain('Retry');
    const buttons = [...container.querySelectorAll('button')].map((b) => b.textContent);
    expect(buttons).toEqual(['Back to workspaces']);
  });

  it('keeps mounted layout across ordinary workspace switch only when local ordinary proof matches currentWorkspaceIdAtom', async () => {
    let mounts = 0;
    function LayoutProbe() {
      React.useEffect(() => {
        mounts += 1;
      }, []);
      return <div>mounted layout</div>;
    }
    const renderWorkspace = (slug: string) =>
      act(async () => {
        root.render(
          <PlatformContext.Provider value={platform}>
            <Provider store={store}>
              <WorkspaceAdmissionGate workspaceName={slug}>
                <LayoutProbe />
              </WorkspaceAdmissionGate>
            </Provider>
          </PlatformContext.Provider>
        );
      });

    store.set(currentWorkspaceIdAtom, 'ws-alpha' as WorkspaceId);
    store.set(workspaceContentModeAtom, {
      accountId: 'account',
      workspaceSlug: 'alpha',
      workspaceId: 'ws-alpha',
      descriptor: { workspaceId: 'ws-alpha', contentMode: 'plaintext', contentModeVersion: 1 },
    });
    await renderWorkspace('alpha');
    expect(mounts).toBe(1);
    expect(text()).toContain('mounted layout');

    retainWorkspaceModeProof(localStorage, 'account', 'beta', {
      workspaceId: 'ws-beta',
      contentMode: 'plaintext',
      contentModeVersion: 1,
    });
    // Switch to beta with matching currentWorkspaceIdAtom while mode still holds alpha.
    store.set(currentWorkspaceIdAtom, 'ws-beta' as WorkspaceId);
    await renderWorkspace('beta');
    expect(mounts).toBe(1);
    expect(text()).toContain('mounted layout');

    // Without matching currentWorkspaceIdAtom (e.g. unverified gamma), gate waits and unmounts.
    store.set(currentWorkspaceIdAtom, 'ws-gamma' as WorkspaceId);
    await renderWorkspace('gamma');
    expect(text()).not.toContain('mounted layout');
  });

  it('forces cachedOrdinaryMode=false and unmounts layout when leaving an admitted E2EE workspace', async () => {
    let mounts = 0;
    function LayoutProbe() {
      React.useEffect(() => {
        mounts += 1;
      }, []);
      return <div>mounted layout</div>;
    }
    const renderWorkspace = (slug: string) =>
      act(async () => {
        root.render(
          <PlatformContext.Provider value={platform}>
            <Provider store={store}>
              <WorkspaceAdmissionGate workspaceName={slug}>
                <LayoutProbe />
              </WorkspaceAdmissionGate>
            </Provider>
          </PlatformContext.Provider>
        );
      });

    retainWorkspaceModeProof(localStorage, 'account', 'beta', {
      workspaceId: 'ws-beta',
      contentMode: 'plaintext',
      contentModeVersion: 1,
    });

    store.set(currentWorkspaceIdAtom, 'ws-secret' as WorkspaceId);
    store.set(workspaceContentModeAtom, {
      accountId: 'account',
      workspaceSlug: 'secret',
      workspaceId: 'ws-secret',
      descriptor: {
        workspaceId: 'ws-secret',
        contentMode: 'e2ee',
        contentModeVersion: 1,
        activation: 'control-only',
        genesisHash: hash,
        cryptoOrgId: hash,
      },
    });
    store.set(runtimeAtom, {
      accountId: 'account',
      workspaceSlug: 'secret',
      workspaceId: 'ws-secret',
      contentMode: 'e2ee',
    } as never);
    await renderWorkspace('secret');
    expect(mounts).toBe(1);
    expect(text()).toContain('mounted layout');

    // Switching directly from E2EE to ordinary beta must fail-closed (unmount), even with valid proof.
    store.set(currentWorkspaceIdAtom, 'ws-beta' as WorkspaceId);
    await renderWorkspace('beta');
    expect(text()).not.toContain('mounted layout');

    // Even after RuntimeProvider clears mode & runtime to null mid-transition, remain fail-closed until beta mode arrives.
    store.set(workspaceContentModeAtom, null);
    store.set(runtimeAtom, null);
    await renderWorkspace('beta');
    expect(text()).not.toContain('mounted layout');

    // Once beta's ordinary mode verdict arrives, layout mounts fresh.
    store.set(workspaceContentModeAtom, {
      accountId: 'account',
      workspaceSlug: 'beta',
      workspaceId: 'ws-beta',
      descriptor: { workspaceId: 'ws-beta', contentMode: 'plaintext', contentModeVersion: 1 },
    });
    await renderWorkspace('beta');
    expect(mounts).toBe(2);
    expect(text()).toContain('mounted layout');
  });

  it('reactively invalidates cached ordinary mode when platform.workspaces.state lists the workspace as encrypted', async () => {
    const workspacesStore = createPlatformStore<WorkspacesState>({
      status: 'ready',
      workspaces: [{ id: 'ws-beta', name: 'Beta', slug: 'beta', role: 'member' }],
      activeWorkspaceId: 'ws-beta',
    });
    const reactivePlatform: PlatformProvider = {
      ...platform,
      workspaces: {
        ...platform.workspaces,
        state: workspacesStore,
      },
    };

    retainWorkspaceModeProof(localStorage, 'account', 'beta', {
      workspaceId: 'ws-beta',
      contentMode: 'plaintext',
      contentModeVersion: 1,
    });
    store.set(currentWorkspaceIdAtom, 'ws-beta' as WorkspaceId);
    store.set(workspaceContentModeAtom, null);

    await act(async () => {
      root.render(
        <PlatformContext.Provider value={reactivePlatform}>
          <Provider store={store}>
            <WorkspaceAdmissionGate workspaceName="beta">
              <div>mounted layout</div>
            </WorkspaceAdmissionGate>
          </Provider>
        </PlatformContext.Provider>
      );
    });
    expect(text()).toContain('mounted layout');

    await act(async () => {
      workspacesStore.set({
        status: 'ready',
        workspaces: [
          { id: 'ws-beta', name: 'Beta', slug: 'beta', role: 'member', contentMode: 'e2ee' },
        ],
        activeWorkspaceId: 'ws-beta',
      });
    });
    expect(text()).not.toContain('mounted layout');
  });
});
