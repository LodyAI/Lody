// @vitest-environment jsdom
import { unexpectedE2eeWorkspaceOperation } from './fixtures/e2ee-workspaces';
import { runtimeAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import { createCloudSessionAccess } from '@/providers/cloud-session-access';

import { getDefaultStore } from 'jotai';
import type { WorkspaceId } from '@lody/shared';
import { userAtom, currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '@/atoms';
import { workspaceContentModeAtom } from '@/atoms/workspace-content-mode';
import { postHogPrivacy, setTelemetryRouteTarget } from '@/lib/posthog-privacy';
import { setElectronIpcBridgeOverride } from '@/lib/electron-ipc-client';
import { act, createElement, useEffect, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { ConvexError } from 'convex/values';
import {
  defineCloudQuery,
  defineCloudAction,
  defineCloudMutation,
  definePublicCloudQuery,
} from '@lody/platform';
import { cloudPlatformApi, useCloudPlatformClient } from '@/providers/cloud-platform-api';
import type { AuthenticatedConvexContextValue } from '@/hooks/use-authenticated-convex';
import type {
  PlatformProvider,
  E2eeRuntimeFactory,
  PlatformSessionState,
  E2eeWorkspacePrepared,
  E2eeWorkspacePrepareInput,
  E2eeWorkspaceRuntime,
  PlatformE2eeWorkspaces,
} from '@lody/platform';
import { usePlatform, usePlatformSession } from '@lody/platform/react';

const fixture = vi.hoisted(() => ({
  session: {} as Record<string, unknown>,
  organization: {} as Record<string, unknown>,
  electron: false,
  usePreload: false,
  invoke: async (_channel: string, ..._args: unknown[]): Promise<unknown> => {
    throw new Error('unexpected IPC invocation');
  },
  native: undefined as
    | {
        e2ee: E2eeWorkspaceRuntime & {
          prepareCreation: (input: E2eeWorkspacePrepareInput) => Promise<E2eeWorkspacePrepared>;
        };
      }
    | undefined,
  cloudClient: {
    watchQuery: (_reference: FunctionReference<'query'>, _args: unknown) => ({
      onUpdate: (_changed: () => void) => () => {},
      localQueryResult: (): unknown => undefined,
    }),
    query: async (_reference: FunctionReference<'query'>, _args: unknown): Promise<unknown> => {
      throw new Error('unexpected query');
    },
    mutation: async (
      _reference: FunctionReference<'mutation'>,
      _args: unknown
    ): Promise<unknown> => {
      throw new Error('unexpected mutation');
    },
    action: async (_reference: FunctionReference<'action'>, _args: unknown): Promise<unknown> => {
      throw new Error('unexpected action');
    },
  },
}));

vi.mock('jotai', async (importOriginal) => ({
  ...(await importOriginal<typeof import('jotai')>()),
  useAtomValue: () => false,
}));
vi.mock('@/atoms', async () => {
  const { atom } = await import('jotai');
  return {
    userAtom: atom(null),
    currentWorkspaceIdAtom: atom(null),
    currentWorkspaceSlugAtom: atom(null),
  };
});
vi.mock('@/atoms/runtime', async () => {
  const { atom } = await import('jotai');
  const runtime = atom(null);
  return { activeWorkspaceRuntimeAtom: runtime, runtimeAtom: runtime };
});
// The way from a device request to its settings needs a router and every settings atom.
vi.mock('@/hooks/use-open-settings', () => ({
  useOpenSettings: () => ({ openSettings: () => {} }),
}));
vi.mock('@/atoms/local-probe', () => ({ localAgentEnabledAtom: 'local-agent' }));
vi.mock('@/lib/electron', () => ({ isElectronRenderer: () => fixture.electron }));
vi.mock('@/lib/electron-ipc-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/electron-ipc-client')>();
  return {
    ...actual,
    getIpcServices: () => (fixture.usePreload ? actual.getIpcServices() : fixture.native),
  };
});
// Match preload's app-local Electron dependency; keep the real bridge and policy.
vi.mock('../../../apps/electron/node_modules/electron', () => ({
  ipcRenderer: {
    on: () => {},
    invoke: (channel: string, ...args: unknown[]) => fixture.invoke(channel, ...args),
  },
}));
vi.mock('@/hooks/useStableSession', () => ({ useStableSession: () => fixture.session }));
vi.mock('@/hooks/useOrganization', () => ({ useOrganization: () => fixture.organization }));
vi.mock('@/providers/convex-provider', () => ({ useAuthSignOut: () => async () => {} }));
vi.mock('convex/react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('convex/react')>()),
  useConvex: () => fixture.cloudClient,
  useAction: (reference: FunctionReference<'action'>) => (args: unknown) =>
    fixture.cloudClient.action(reference, args),
  useMutation: (reference: FunctionReference<'mutation'>) => (args: unknown) =>
    fixture.cloudClient.mutation(reference, args),
}));
vi.mock('@/hooks/use-recoverable-convex-query', () => ({
  usePublicConvexQuery: () => undefined,
  useRecoverableConvexQuery: () => undefined,
}));
vi.mock('@/providers/cloud-github-token-port', () => ({ createCloudGitHubTokenPort: () => ({}) }));
vi.mock('@/lib/github-token-port', () => ({ installGitHubTokenPort: () => () => {} }));
vi.mock('@/lib/cloud-http-port', () => ({ installCloudHttpPort: () => () => {} }));

import { ipcBridge } from '../../../apps/electron/src/preload/ipc-bridge';

import { initI18n } from '@/i18n';
import { MachineSharingController } from '@/components/settings/e2ee/machine-sharing-settings';
import { CloudPlatformProvider as CloudProvider } from '@/providers/cloud-platform-provider';
import { useE2eeDeviceRequests } from '@/components/pages/e2ee-device-requests';
import { AuthenticatedConvexContext } from '@/hooks/use-authenticated-convex';
import {
  E2EE_WORKSPACE_ACTION_TIMEOUT_MS,
  E2eeActionTimeoutError,
  createCloudE2eeWorkspaces,
} from '@/providers/cloud-e2ee-workspaces';
import { useE2eeAccountId } from '@/lib/e2ee-account';
import {
  clearAuthBootstrapSnapshot,
  readAuthBootstrapSnapshot,
  writeAuthBootstrapSnapshot,
  writeStoredAuthToken,
} from '@/lib/auth-bootstrap';
import { authorizePlaintextAttachmentUpload } from '@/lib/attachment-workspace-access';
import { retainWorkspaceModeProof } from '@/lib/e2ee-workspace-storage';

function CloudPlatformProvider({
  children,
  createE2eeRuntime,
}: {
  children?: ReactNode;
  createE2eeRuntime?: E2eeRuntimeFactory;
}) {
  return (
    <AuthenticatedConvexContext.Provider
      value={{
        authSessionId: 'session-a',
        isAuthenticated: true,
        isLoading: false,
        isRecovering: false,
        confirmedUnauthenticated: false,
        claimAutomaticCommand: () => true,
        requestAuthRecovery: () => {},
      }}
    >
      <CloudProvider {...{ createE2eeRuntime }}>{children}</CloudProvider>
    </AuthenticatedConvexContext.Provider>
  );
}

/** What better-auth hands back on a refetch: equal data in new objects. */
function refetch(workspaceName: string) {
  const user = { id: 'user-a', email: 'a@example.com', name: 'A', image: null };
  fixture.session = { data: { user }, isPending: false, isRetrying: false, isOptimistic: false };
  // `createOrganization` closes over the refetched `user`, so it is new too.
  fixture.organization = {
    organizations: [{ id: 'workspace-a', name: 'A', slug: 'a' }],
    activeOrganization: { id: 'workspace-a' },
    role: 'owner',
    organizationsError: null,
    error: null,
    activateOrganization: async () => {},
    refetchActiveOrganization: async () => {},
    refetchOrganizations: async () => {},
    updateOrganization: async () => null,
    createOrganization: async () => ({ id: 'workspace-new', name: workspaceName, slug: null }),
  };
}

describe('CloudPlatformProvider', () => {
  let container: HTMLDivElement;
  let root: Root;
  const seen: PlatformProvider[] = [];
  function Probe() {
    seen.push(usePlatform());
    return null;
  }
  const render = (createE2eeRuntime?: E2eeRuntimeFactory) =>
    act(() =>
      root.render(createElement(CloudPlatformProvider, { createE2eeRuntime }, createElement(Probe)))
    );

  beforeEach(() => {
    seen.length = 0;
    fixture.electron = false;
    fixture.usePreload = false;
    fixture.invoke = async () => {
      throw new Error('unexpected IPC invocation');
    };
    delete window.ipc;
    fixture.native = undefined;
    fixture.cloudClient.query = async () => {
      throw new Error('unexpected query');
    };
    fixture.cloudClient.action = async () => {
      throw new Error('unexpected action');
    };
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    localStorage.clear();
    delete window.ipc;
  });

  it('keeps standalone anonymous login independent of an injected runtime factory', async () => {
    fixture.session = { data: null, isPending: false };
    const factory: E2eeRuntimeFactory = () => {
      throw new Error('anonymous host acquisition');
    };
    await act(async () =>
      root.render(
        createElement(CloudProvider, { createE2eeRuntime: factory }, createElement(Probe))
      )
    );
    expect(seen.at(-1)!.identity.session.get()).toEqual({ status: 'unauthenticated' });
    expect(seen.at(-1)!.e2eeWorkspaces!.runtime).toBeUndefined();
  });

  it('tolerates a session payload whose user is null during sign-in without throwing', async () => {
    fixture.session = {
      data: { user: null as unknown as { id: string; email: string; name: string; image: null } },
      isPending: false,
      isRetrying: false,
      isOptimistic: false,
    };
    await render();
    expect(seen.at(-1)!.identity.session.get()).toEqual({ status: 'unauthenticated' });

    refetch('A');
    await render();
    expect(seen.at(-1)!.identity.session.get()).toMatchObject({
      status: 'authenticated',
      user: { id: 'user-a' },
    });
  });

  it('accepts deletion only after the dedicated action confirms the requested workspace', async () => {
    refetch('A');
    await render();
    const request = { workspaceId: 'workspace-a' };
    let receipt = { ...request, deleted: true };
    fixture.cloudClient.action = async (reference, args) => {
      expect(getFunctionName(reference)).toBe('e2eeWorkspaces:deleteWorkspace');
      expect(args).toEqual(request);
      return receipt;
    };
    const port = seen.at(-1)!.e2eeWorkspaces!;
    await expect(port.deleteWorkspace(request)).resolves.toEqual(receipt);
    receipt = { ...request, deleted: false };
    await expect(port.deleteWorkspace(request)).rejects.toThrow('e2ee_deletion_receipt_mismatch');
    receipt = { workspaceId: 'workspace-b', deleted: true };
    await expect(port.deleteWorkspace(request)).rejects.toThrow('e2ee_deletion_receipt_mismatch');
  });

  it('subscribes to only the scoped ledger head, delivers cached state and fences late values', async () => {
    refetch('A');
    const initial = {
      workspaceId: 'workspace-a',
      genesisHash: '11'.repeat(32),
      checkpoint: { length: 1, headHash: '11'.repeat(32) },
    };
    let value: unknown = initial;
    let changed!: () => void;
    let active = false;
    const originalWatch = fixture.cloudClient.watchQuery;
    fixture.cloudClient.watchQuery = (reference, args) => {
      expect(getFunctionName(reference)).toBe('e2eeWorkspaces:ledgerHead');
      expect(args).toEqual({ workspaceId: 'workspace-a' });
      return {
        onUpdate: (callback) => {
          changed = callback;
          active = true;
          return () => {
            active = false;
          };
        },
        localQueryResult: () => {
          if (value instanceof Error) throw value;
          return value;
        },
      };
    };
    try {
      await render();
      const observed: unknown[] = [];
      const errors: unknown[] = [];
      const stop = seen.at(-1)!.e2eeWorkspaces!.subscribeLedgerHead!(
        { workspaceId: 'workspace-a' },
        (head) => observed.push(head),
        (error) => errors.push(error)
      );
      expect(active).toBe(true);
      expect(observed).toEqual([initial]);
      value = { ...initial, checkpoint: { length: 2, headHash: '22'.repeat(32) } };
      changed();
      expect(observed).toHaveLength(2);
      value = { ...initial, workspaceId: 'other-workspace' };
      changed();
      expect(observed).toHaveLength(2);
      value = new Error('subscription unavailable');
      changed();
      expect(errors).toEqual([value]);
      refetch('Other account');
      (fixture.session.data as { user: { id: string } }).user.id = 'account-other';
      await render();
      value = initial;
      changed();
      expect(observed).toHaveLength(2);
      stop();
      expect(active).toBe(false);
      changed();
      expect(observed).toHaveLength(2);
    } finally {
      fixture.cloudClient.watchQuery = originalWatch;
    }
  });

  it('keeps owner removal semantics paired with the active Electron bridge across switches', async () => {
    fixture.electron = true;
    fixture.usePreload = true;
    window.ipc = ipcBridge;
    refetch('Encrypted');
    const tsMembers = new Set(['workspace-a/guest']);
    const rustMembers = new Set(tsMembers);
    const bridgeFor =
      (members: Set<string>) =>
      async (channel: string, ...args: unknown[]) => {
        if (channel === 'e2ee.removeMember') members.delete(args.join('/'));
      };
    fixture.invoke = bridgeFor(tsMembers);
    const runtime = () => seen.at(-1)!.e2eeWorkspaces!.runtime!;
    try {
      await render();
      expect(runtime().ownerRemovalRotatesKey).toBeFalsy();
      setElectronIpcBridgeOverride({
        ownerRemovalRotatesKey: true,
        invoke: bridgeFor(rustMembers),
      });
      await render();
      expect(runtime().ownerRemovalRotatesKey).toBe(true);
      await runtime().removeMember!('workspace-a', 'guest');
      expect(rustMembers.size).toBe(0);
      expect(tsMembers.size).toBe(1);
      setElectronIpcBridgeOverride(null);
      await render();
      expect(runtime().ownerRemovalRotatesKey).toBeFalsy();
      await runtime().removeMember!('workspace-a', 'guest');
      expect(tsMembers.size).toBe(0);
    } finally {
      setElectronIpcBridgeOverride(null);
    }
  });

  it('keeps Electron IPC as the runtime owner when a browser factory is supplied', async () => {
    fixture.electron = true;
    refetch('A');
    const binding = { workspaceId: 'workspace-a', genesisHash: '11'.repeat(32) };
    fixture.native = { e2ee: { readIdentity: async () => binding } } as never;
    const factory: E2eeRuntimeFactory = () => {
      throw new Error('browser factory must not own Electron');
    };
    await render(factory);
    expect(
      await seen.at(-1)!.e2eeWorkspaces!.runtime!.readIdentity!({
        workspaceId: 'workspace-a',
        accountId: 'user-a',
      })
    ).toEqual(binding);
  });

  it('admits ordinary session access only after the shared live mode verdict, and fences account switches', async () => {
    refetch('A');
    const atoms = getDefaultStore();
    const previous = {
      runtime: atoms.get(runtimeAtom),
      mode: atoms.get(workspaceContentModeAtom),
      user: atoms.get(userAtom),
      workspace: atoms.get(currentWorkspaceIdAtom),
      slug: atoms.get(currentWorkspaceSlugAtom),
    };
    const rows = [{ machineId: 'private', canManage: true, readSharedSessionIds: ['root'] }];
    fixture.cloudClient.query = async () => rows;
    try {
      atoms.set(userAtom, { id: 'user-a' } as never);
      atoms.set(currentWorkspaceIdAtom, 'workspace-a' as WorkspaceId);
      atoms.set(currentWorkspaceSlugAtom, 'a');
      atoms.set(runtimeAtom, {
        workspaceId: 'workspace-a',
        workspaceSlug: 'a',
        accountId: 'user-a',
        contentMode: 'plaintext',
      } as WorkspaceRuntime);
      atoms.set(workspaceContentModeAtom, null);
      await render();
      const access = seen.at(-1)!.sessionAccess!;
      await expect(access.list('workspace-a')).rejects.toMatchObject({
        code: 'legacy_workspace_admission_pending',
      });
      atoms.set(workspaceContentModeAtom, {
        accountId: 'user-a',
        workspaceId: 'workspace-a',
        workspaceSlug: 'a',
        descriptor: { workspaceId: 'workspace-a', contentMode: 'plaintext', contentModeVersion: 1 },
      });
      await expect(access.list('workspace-a')).resolves.toEqual(rows);
      atoms.set(userAtom, { id: 'different-account' } as never);
      await expect(access.read('workspace-a', 'private')).rejects.toThrow(
        'session_access_scope_changed'
      );
    } finally {
      atoms.set(runtimeAtom, previous.runtime);
      atoms.set(workspaceContentModeAtom, previous.mode);
      atoms.set(userAtom, previous.user);
      atoms.set(currentWorkspaceIdAtom, previous.workspace);
      atoms.set(currentWorkspaceSlugAtom, previous.slug);
    }
  });

  it('keeps cloud mode control available when the injected factory reports no runtime', async () => {
    refetch('A');
    fixture.cloudClient.query = async () => ({
      workspaceId: 'workspace-a',
      contentMode: 'plaintext',
      contentModeVersion: 1,
    });
    await render(() => undefined);
    expect(seen.at(-1)!.e2eeWorkspaces!.runtime).toBeUndefined();
    expect(await seen.at(-1)!.e2eeWorkspaces!.describe({ workspaceId: 'workspace-a' })).toEqual({
      workspaceId: 'workspace-a',
      contentMode: 'plaintext',
      contentModeVersion: 1,
    });
  });

  it('authorizes telemetry only for the matched, confirmed plaintext scope and closes on switches', () => {
    refetch('Plain');
    const store = getDefaultStore();
    const user = { id: 'user-a', email: 'a@example.com', name: 'A', image: null };
    store.set(userAtom, user);
    store.set(currentWorkspaceSlugAtom, 'a');
    store.set(currentWorkspaceIdAtom, 'workspace-a' as WorkspaceId);
    store.set(workspaceContentModeAtom, {
      accountId: user.id,
      workspaceSlug: 'a',
      workspaceId: 'workspace-a',
      descriptor: null,
    });
    setTelemetryRouteTarget('a', true);
    render();
    expect(postHogPrivacy.isAllowed()).toBe(false);
    act(() =>
      store.set(workspaceContentModeAtom, {
        accountId: user.id,
        workspaceSlug: 'a',
        workspaceId: 'workspace-a',
        descriptor: { workspaceId: 'workspace-a', contentMode: 'plaintext', contentModeVersion: 1 },
      })
    );
    expect(postHogPrivacy.isAllowed()).toBe(true);
    setTelemetryRouteTarget('b', false);
    expect(postHogPrivacy.isAllowed()).toBe(false);
    // A late old-scope answer cannot authorize the pending route.
    act(() =>
      store.set(workspaceContentModeAtom, {
        accountId: user.id,
        workspaceSlug: 'a',
        workspaceId: 'workspace-a',
        descriptor: { workspaceId: 'workspace-a', contentMode: 'plaintext', contentModeVersion: 1 },
      })
    );
    expect(postHogPrivacy.isAllowed()).toBe(false);
    setTelemetryRouteTarget('a', true);
    expect(postHogPrivacy.isAllowed()).toBe(true);
    fixture.organization = {
      ...fixture.organization,
      activeOrganization: { id: 'workspace-a', contentMode: 'e2ee' },
    };
    render();
    expect(postHogPrivacy.isAllowed()).toBe(false);
    refetch('Plain');
    render();
    expect(postHogPrivacy.isAllowed()).toBe(true);
    fixture.session = { ...fixture.session, isRetrying: true };
    render();
    expect(postHogPrivacy.isAllowed()).toBe(false);
    refetch('Plain');
    render();
    expect(postHogPrivacy.isAllowed()).toBe(true);
    act(() => store.set(userAtom, { ...user, id: 'user-b' }));
    expect(postHogPrivacy.isAllowed()).toBe(false);
  });

  it('keeps telemetry closed without authenticated context even with retained plaintext state', () => {
    refetch('Plain');
    const store = getDefaultStore();
    const user = { id: 'user-a', email: 'a@example.com', name: 'A', image: null };
    store.set(userAtom, user);
    store.set(currentWorkspaceSlugAtom, 'a');
    store.set(currentWorkspaceIdAtom, 'workspace-a' as WorkspaceId);
    store.set(workspaceContentModeAtom, {
      accountId: user.id,
      workspaceSlug: 'a',
      workspaceId: 'workspace-a',
      descriptor: { workspaceId: 'workspace-a', contentMode: 'plaintext', contentModeVersion: 1 },
    });
    setTelemetryRouteTarget('a', true);
    act(() => root.render(createElement(CloudProvider, null, createElement(Probe))));
    expect(seen.at(-1)!.identity.session.get()).toMatchObject({ status: 'authenticated' });
    expect(seen.at(-1)!.workspaces.state.get()).toEqual({ status: 'loading' });
    expect(postHogPrivacy.isAllowed()).toBe(false);
  });

  it('publishes workspacesStore error only from organizationsError, not active-org or mutation errors', async () => {
    refetch('A');
    fixture.organization = {
      ...fixture.organization,
      organizationsError: null,
      error: new Error('Failed to switch organization'),
    };
    await render();
    expect(seen.at(-1)!.workspaces.state.get()).toEqual({
      status: 'ready',
      workspaces: [{ id: 'workspace-a', name: 'A', slug: 'a', role: 'owner' }],
      activeWorkspaceId: 'workspace-a',
    });

    fixture.organization = {
      ...fixture.organization,
      organizations: undefined,
      organizationsError: new Error('Failed to load organizations'),
      error: new Error('Failed to load organizations'),
    };
    await render();
    expect(seen.at(-1)!.workspaces.state.get()).toEqual({
      status: 'error',
      message: 'Failed to load organizations',
    });
  });

  it.each(['owner', 'admin'])(
    'does not automatically approve pending email invitations for an authenticated %s',
    async (role) => {
      fixture.electron = true;
      fixture.usePreload = true;
      window.ipc = ipcBridge;
      refetch('Encrypted');
      fixture.organization.organizations = [
        { id: 'workspace-a', name: 'Encrypted', contentMode: 'e2ee', role },
      ];
      const approvals: unknown[][] = [];
      const calls: string[] = [];
      fixture.invoke = async (channel, ...args) => {
        calls.push(channel);
        if (channel === 'e2ee.memberJoinRequests')
          return { items: [{ requestId: 'email-request', source: 'email' }] };
        if (channel === 'e2ee.approveMemberJoin') {
          approvals.push(args);
          return undefined;
        }
        if (channel === 'e2ee.open') return { readerOwner: 'inbox-reader' };
        if (channel === 'e2ee.refresh' || channel === 'e2ee.close') return undefined;
        if (channel === 'e2ee.status') return { deviceKind: 'personal', memberRole: role };
        throw new Error(`unexpected IPC invocation: ${channel}`);
      };
      await render();
      await act(async () => {
        await Promise.resolve();
      });
      expect(approvals).toEqual([]);
      expect(calls).not.toContain('e2ee.approveMemberJoin');
      expect(seen.at(-1)!.workspaces.state.get()).toMatchObject({
        status: 'ready',
        workspaces: [{ id: 'workspace-a', contentMode: 'e2ee' }],
      });
    }
  );

  const policyView = (): import('@lody/platform').E2eeMachineSharingView => ({
    machineId: 'machine-a',
    ownerMembershipId: '11'.repeat(16),
    generation: '22'.repeat(32),
    head: { revision: 1, digest: '33'.repeat(32) },
    sharedWithTeam: false,
    projects: [],
    sessions: [],
    signer: '44'.repeat(32),
    canManage: true,
    needsResign: false,
  });
  function SharingSurface({
    machineId = 'machine-a',
    other = () => {},
  }: {
    machineId?: string;
    other?: () => void;
  }) {
    return createElement(
      'div',
      null,
      createElement('button', { onClick: other }, 'Other setting'),
      createElement(MachineSharingController, {
        key: machineId,
        accountId: 'user-a',
        workspaceId: 'workspace-a',
        machineId,
        runtime: usePlatform().e2eeWorkspaces?.runtime,
        projects: [{ id: 'project-a', name: 'Lody', rootPath: '~/Projects/Lody' }],
      })
    );
  }
  const sharingButton = (label: string) => {
    const button = [...container.querySelectorAll<HTMLElement>('button')].find(
      (item) => item.textContent === label || item.getAttribute('aria-label') === label
    );
    if (!button) throw new Error(`missing sharing button: ${label}`);
    return button;
  };
  const clickSharing = (label: string) =>
    act(async () => {
      sharingButton(label).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  const renderSharing = async (props: Parameters<typeof SharingSurface>[0] = {}) => {
    fixture.electron = true;
    fixture.usePreload = true;
    window.ipc = ipcBridge;
    refetch('Encrypted');
    await initI18n('en');
    await act(async () =>
      root.render(createElement(CloudPlatformProvider, null, createElement(SharingSurface, props)))
    );
  };

  it.each(['pending', 'lost-reply'] as const)(
    'recovers a %s sharing change after remount through real provider and preload with the same request identity',
    async (mode) => {
      let view = policyView();
      const writes: unknown[][] = [];
      fixture.invoke = async (channel, ...args) => {
        if (channel === 'e2ee.readMachineSharing') return view;
        if (channel !== 'e2ee.updateMachineSharing') throw new Error(channel);
        writes.push(args);
        const change = args[4] as import('@lody/platform').E2eeMachineSharingChange;
        expect(args.slice(0, 3)).toEqual(['workspace-a', 'machine-a', view.generation]);
        expect(args[3]).toMatch(/^[0-9a-f]{32}$/);
        if (writes.length === 1) {
          view = { ...view, pendingRequest: { requestId: String(args[3]), change } };
          if (mode === 'lost-reply') throw new Error('synthetic lost reply');
          return { status: 'pending', requestId: args[3] };
        }
        view = {
          ...view,
          sharedWithTeam: true,
          projects: ['project-a'],
          head: { revision: 2, digest: '55'.repeat(32) },
          pendingRequest: undefined,
        };
        return { status: 'saved', requestId: args[3] };
      };
      await renderSharing();
      await clickSharing('Share Lody with the team');
      expect(container.textContent).toContain('Retry change');
      await act(async () => root.render(null));
      await renderSharing();
      expect(container.textContent).toContain('result is not confirmed');
      await clickSharing('Retry change');
      expect(writes).toHaveLength(2);
      expect(writes[1]).toEqual(writes[0]);
      expect(container.textContent).toContain('v2');
      expect(
        container
          .querySelector('[aria-label="Share with the whole team"]')
          ?.getAttribute('aria-checked')
      ).toBe('true');
    }
  );

  it('refreshes a terminal conflict and submits a fresh explicit intent while retaining the requested switch', async () => {
    let view = policyView();
    const writes: unknown[][] = [];
    fixture.invoke = async (channel, ...args) => {
      if (channel === 'e2ee.readMachineSharing') return view;
      writes.push(args);
      if (writes.length === 1) {
        view = { ...view, head: { revision: 8, digest: '88'.repeat(32) } };
        return { status: 'conflict', head: null, requestId: args[3] };
      }
      view = { ...view, sharedWithTeam: true, head: { revision: 9, digest: '99'.repeat(32) } };
      return { status: 'saved', requestId: args[3] };
    };
    await renderSharing();
    await clickSharing('Share with the whole team');
    expect(container.textContent).toContain('Another policy was saved');
    await clickSharing('Retry change');
    expect(writes[1]?.[3]).not.toBe(writes[0]?.[3]);
    expect(writes[1]?.[4]).toEqual(writes[0]?.[4]);
    expect(container.textContent).toContain('v9');
  });

  it.each(['en', 'zh_CN'] as const)(
    'keeps a revoked signer policy effective and re-signs without dropping choices (%s)',
    async (language) => {
      let view = {
        ...policyView(),
        needsResign: true,
        sharedWithTeam: true,
        projects: ['project-a', 'retained-project'],
      };
      fixture.invoke = async (channel, ...args) => {
        if (channel === 'e2ee.readMachineSharing') return view;
        expect(args.slice(0, 3)).toEqual(['workspace-a', 'machine-a', view.generation]);
        expect(args[4]).toEqual({ kind: 'machine', sharedWithTeam: true });
        view = {
          ...view,
          needsResign: false,
          head: { revision: 2, digest: '55'.repeat(32) },
          signer: '66'.repeat(32),
        };
        return { status: 'saved', requestId: args[3] };
      };
      await renderSharing();
      await act(async () => {
        await initI18n(language);
      });
      expect(container.textContent).toContain(
        language === 'en' ? 'Review recommended' : '建议检查'
      );
      expect(container.textContent).toContain(language === 'en' ? 'Effective version' : '生效版本');
      expect(container.textContent).not.toContain(language === 'en' ? 'inactive' : '未生效');
      const toggle = container.querySelector<HTMLButtonElement>(
        '[data-testid=machine-sharing-toggle]'
      )!;
      expect(toggle.getAttribute('aria-checked')).toBe('true');
      expect(toggle.disabled).toBe(false);
      expect(container.textContent).toContain(language === 'en' ? 'Signing device' : '签名设备');
      await clickSharing(language === 'en' ? 'Review and re-sign' : '检查并重新签名');
      expect(container.textContent).toContain('v2');
      expect(container.textContent).toContain('666666666666');
      expect(container.textContent).toContain('retained-project');
      expect(
        container
          .querySelector(
            language === 'en'
              ? '[aria-label="Share Lody with the team"]'
              : '[aria-label="与团队共享 Lody"]'
          )
          ?.getAttribute('aria-checked')
      ).toBe('true');
    }
  );

  it.each(['withdrawn', 'readmitted', 'pending'] as const)(
    'rechecks a stale re-sign surface before writing when the latest policy is %s',
    async (latest) => {
      let view: import('@lody/platform').E2eeMachineSharingView = {
        ...policyView(),
        needsResign: true,
        sharedWithTeam: true,
      };
      const writes: unknown[][] = [];
      fixture.invoke = async (channel, ...args) => {
        if (channel === 'e2ee.readMachineSharing') return view;
        writes.push(args);
        view = {
          ...view,
          pendingRequest: undefined,
          needsResign: false,
          sharedWithTeam: false,
          head: { revision: 3, digest: '88'.repeat(32) },
        };
        return { status: 'saved', requestId: args[3] };
      };
      await renderSharing();
      const pendingChange = { kind: 'machine', sharedWithTeam: false } as const;
      const pendingId = '99'.repeat(16);
      view =
        latest === 'readmitted'
          ? { ...policyView(), generation: '77'.repeat(32), head: null }
          : latest === 'withdrawn'
            ? { ...policyView(), head: { revision: 2, digest: '88'.repeat(32) } }
            : { ...view, pendingRequest: { requestId: pendingId, change: pendingChange } };
      await clickSharing('Review and re-sign');
      expect(writes).toHaveLength(0);
      if (latest === 'pending') {
        expect(container.textContent).toContain('Retry change');
        await clickSharing('Retry change');
        expect(writes).toEqual([
          ['workspace-a', 'machine-a', view.generation, pendingId, pendingChange],
        ]);
        expect(container.textContent).toContain('v3');
      } else {
        expect(container.textContent).not.toContain('Review and re-sign');
        expect(
          container
            .querySelector('[aria-label="Share with the whole team"]')
            ?.getAttribute('aria-checked')
        ).toBe('false');
      }
    }
  );

  it.each(['en', 'zh_CN'] as const)(
    'shows native non-owner refusal as read-only friendly text (%s)',
    async (language) => {
      fixture.invoke = async (channel) => {
        if (channel !== 'e2ee.readMachineSharing')
          throw new Error('read-only UI attempted a write');
        return { ...policyView(), canManage: false, deniedReason: 'e2ee_machine_not_shared' };
      };
      await renderSharing();
      await act(async () => {
        await initI18n(language);
      });
      expect(container.querySelectorAll('[role=switch]')).toHaveLength(0);
      expect(container.textContent).toContain(language === 'en' ? 'Read only' : '只读');
      expect(container.textContent).toContain(language === 'en' ? 'Ask its owner' : '联系所有者');
      expect(container.textContent).not.toContain('e2ee_machine_not_');
    }
  );

  it('discards a pending old-generation intent when the machine rejoins', async () => {
    let view = policyView();
    const writes: unknown[][] = [];
    fixture.invoke = async (channel, ...args) => {
      if (channel === 'e2ee.readMachineSharing') return view;
      writes.push(args);
      view = {
        ...view,
        pendingRequest: {
          requestId: String(args[3]),
          change: args[4] as import('@lody/platform').E2eeMachineSharingChange,
        },
      };
      return { status: 'pending', requestId: args[3] };
    };
    await renderSharing();
    await clickSharing('Share with the whole team');
    view = { ...policyView(), generation: '77'.repeat(32) };
    await clickSharing('Refresh policy');
    expect(container.textContent).toContain('machine has rejoined');
    expect(container.textContent).not.toContain('Retry change');
    expect(writes).toHaveLength(1);
    await clickSharing('Share with the whole team');
    expect(writes[1]?.[2]).toBe(view.generation);
    expect(writes[1]?.[3]).not.toBe(writes[0]?.[3]);
  });

  it('fences a delayed read when the selected machine changes', async () => {
    let finish!: (value: unknown) => void;
    const first = new Promise((resolve) => {
      finish = resolve;
    });
    fixture.invoke = async (_channel, ...args) =>
      args[1] === 'machine-a'
        ? first
        : {
            ...policyView(),
            machineId: 'machine-b',
            head: { revision: 7, digest: '77'.repeat(32) },
          };
    await renderSharing();
    await renderSharing({ machineId: 'machine-b' });
    expect(container.textContent).toContain('v7');
    await act(async () => {
      finish({ ...policyView(), head: { revision: 99, digest: '99'.repeat(32) } });
    });
    expect(container.textContent).toContain('v7');
    expect(container.textContent).not.toContain('v99');
  });

  it('keeps ordinary access unauthenticated while E2EE opens with an expired snapshot and retained bearer after network retries fail', async () => {
    fixture.electron = true;
    refetch('Encrypted');
    writeStoredAuthToken('synthetic-retained-bearer');
    localStorage.setItem(
      'lody:auth-bootstrap',
      JSON.stringify({
        user: { id: 'user-a', name: 'A', email: 'a@example.com', image: null },
        updatedAt: Date.now() - 8 * 24 * 60 * 60 * 1000,
      })
    );
    expect(readAuthBootstrapSnapshot()).toBeNull();
    // Actual useStableSession terminal output after retryable failures exhaust:
    // the old bootstrap is gone, but this is not a confirmed session rejection.
    fixture.session = {
      data: undefined,
      isPending: false,
      isRetrying: false,
      isOptimistic: false,
      error: new Error('synthetic network unavailable'),
      confirmedUnauthenticated: false,
    };
    const acceptedBearers: string[] = [];
    const unused = async (): Promise<never> => {
      throw new Error('unexpected native operation');
    };
    fixture.native = {
      e2ee: {
        account: async (options) => {
          if (options?.token !== 'synthetic-retained-bearer') return null;
          acceptedBearers.push(options.token);
          return { userId: 'user-a', source: 'offline' };
        },
        prepareCreation: unused,
        recordCreated: unused,
        open: unused,
        close: async () => {},
        status: unused,
        ledgerView: unused,
        ingestLedgerRecords: unused,
      },
    };
    function LocalAccount() {
      const accountId = useE2eeAccountId();
      const session = usePlatformSession();
      const ordinaryAccount = useE2eeAccountId(false);
      return createElement('output', null, `${session.status}:${accountId}:${ordinaryAccount}`);
    }
    await act(async () => {
      root.render(createElement(CloudPlatformProvider, null, createElement(LocalAccount)));
    });
    expect(container.textContent).toBe('unauthenticated:user-a:null');
    expect(acceptedBearers.length).toBeGreaterThan(0);

    // A real rejection immediately retires the E2EE identity too. The retained
    // bearer here deliberately remains, so it cannot disguise confirmed logout.
    fixture.session = {
      ...fixture.session,
      error: Object.assign(new Error('synthetic session rejected'), { status: 401 }),
      confirmedUnauthenticated: true,
    };
    const beforeLogout = acceptedBearers.length;
    await act(async () => {
      root.render(createElement(CloudPlatformProvider, null, createElement(LocalAccount)));
    });
    expect(container.textContent).toBe('unauthenticated:null:null');
    expect(acceptedBearers.length).toBe(beforeLogout);
  });

  it.each(['pending', 'failed'] as const)(
    'ends the local account when another tab replaced the login and its check is %s',
    async (check) => {
      const retained = {
        data: { user: { id: 'user-a', email: 'a@example.com', name: 'A', image: null } },
        isPending: false,
        isRetrying: false,
        isOptimistic: true,
        error: null,
        confirmedUnauthenticated: false,
      };
      fixture.session = retained;
      function Session() {
        return createElement('output', null, JSON.stringify(usePlatformSession()));
      }
      const render = () =>
        act(async () =>
          root.render(createElement(CloudPlatformProvider, null, createElement(Session)))
        );
      await render();
      expect(JSON.parse(container.textContent!)).toEqual({
        status: 'loading',
        localAccountId: 'user-a',
      });

      fixture.session = {
        ...retained,
        data: undefined,
        isOptimistic: false,
        isPending: check === 'pending',
        error: check === 'failed' ? new Error('synthetic network unavailable') : null,
        loginReplaced: true,
      };
      await render();
      expect(JSON.parse(container.textContent!)).toEqual({ status: 'unauthenticated' });
    }
  );

  it('admits plaintext attachments during optimistic mobile startup from retained proof or session refetch', async () => {
    const user = { id: 'user-a', email: 'a@example.com', name: 'A', image: null };
    fixture.organization = {
      organizations: [{ id: 'workspace-a', name: 'A', slug: 'a' }],
      activeOrganization: { id: 'workspace-a' },
      role: 'owner',
      error: null,
      activateOrganization: async () => {},
      refetchActiveOrganization: async () => {},
      refetchOrganizations: async () => {},
      updateOrganization: async () => null,
      createOrganization: async () => null,
    };
    fixture.cloudClient.query = async (reference, args) => {
      if (getFunctionName(reference) === 'e2eeWorkspaces:describe') {
        const { workspaceId } = args as { workspaceId: string };
        return { workspaceId, contentMode: 'plaintext', contentModeVersion: 1 };
      }
      throw new Error(`unexpected query ${getFunctionName(reference)}`);
    };
    const refetchReady = Promise.withResolvers<void>();
    fixture.session = {
      data: { user },
      isPending: false,
      isRetrying: false,
      isOptimistic: true,
      confirmedUnauthenticated: false,
      refetch: async () => {
        refetchReady.resolve();
      },
    };
    await act(async () => {
      root.render(createElement(CloudPlatformProvider, null, createElement(Probe)));
    });
    expect(seen.at(-1)!.identity.session.get()).toEqual({
      status: 'loading',
      localAccountId: 'user-a',
    });

    retainWorkspaceModeProof(localStorage, user.id, 'a', {
      workspaceId: 'workspace-cached',
      contentMode: 'plaintext',
      contentModeVersion: 1,
    });
    await expect(
      authorizePlaintextAttachmentUpload('workspace-cached', undefined, user.id)
    ).resolves.toBeUndefined();

    const uncached = authorizePlaintextAttachmentUpload('workspace-a', undefined, user.id);
    await refetchReady.promise;
    fixture.session = { data: { user }, isPending: false, isRetrying: false, isOptimistic: false };
    await act(async () => {
      root.render(createElement(CloudPlatformProvider, null, createElement(Probe)));
    });
    await expect(uncached).resolves.toBeUndefined();

    writeAuthBootstrapSnapshot({ id: user.id, email: user.email, name: user.name });
    try {
      let uncertainRefetchCalls = 0;
      const uncachedUncertainRefetch = Promise.withResolvers<void>();
      fixture.session = {
        data: null,
        error: new Error('network offline'),
        hasLocalToken: true,
        isPending: false,
        isRetrying: false,
        isOptimistic: false,
        confirmedUnauthenticated: false,
        refetch: async () => {
          uncertainRefetchCalls += 1;
          if (uncertainRefetchCalls >= 2) {
            uncachedUncertainRefetch.resolve();
          }
        },
      };
      await act(async () => {
        root.render(createElement(CloudPlatformProvider, null, createElement(Probe)));
      });
      expect(seen.at(-1)!.identity.session.get()).toEqual({
        status: 'unauthenticated',
        uncertain: true,
      });

      await expect(
        authorizePlaintextAttachmentUpload('workspace-cached', undefined, user.id)
      ).resolves.toBeUndefined();

      const uncachedUncertain = authorizePlaintextAttachmentUpload(
        'workspace-uncached',
        undefined,
        user.id
      );
      await uncachedUncertainRefetch.promise;
      fixture.cloudClient.query = async () => ({
        workspaceId: 'workspace-uncached',
        contentMode: 'plaintext',
        contentModeVersion: 1,
      });
      fixture.session = {
        data: { user },
        hasLocalToken: true,
        isPending: false,
        isRetrying: false,
        isOptimistic: false,
        confirmedUnauthenticated: false,
      };
      await act(async () => {
        root.render(createElement(CloudPlatformProvider, null, createElement(Probe)));
      });
      await expect(uncachedUncertain).resolves.toBeUndefined();
    } finally {
      clearAuthBootstrapSnapshot();
    }
  });

  it('keeps children mounted across session hydration, account switch, and sign-out while resetting pairing inbox state', async () => {
    let mounts = 0;
    let unmounts = 0;
    let latestRequestsCount: number | null = null;
    function ChildApp() {
      const [localDraft] = useState(() => `draft-${mounts + 1}`);
      const requests = useE2eeDeviceRequests();
      latestRequestsCount = requests?.count ?? null;
      useEffect(() => {
        mounts += 1;
        return () => {
          unmounts += 1;
        };
      }, []);
      return createElement('div', { 'data-testid': 'child-app' }, localDraft);
    }

    // Start signed-out / hydrating (no user yet).
    fixture.session = { data: null, isPending: true, isRetrying: false, isOptimistic: false };
    await act(async () => {
      root.render(createElement(CloudPlatformProvider, null, createElement(ChildApp)));
    });
    expect(mounts).toBe(1);
    expect(unmounts).toBe(0);
    expect(container.querySelector('[data-testid="child-app"]')?.textContent).toBe('draft-1');
    expect(latestRequestsCount).toBe(0);

    // Session resolves to user-a.
    refetch('Workspace A');
    await act(async () => {
      root.render(createElement(CloudPlatformProvider, null, createElement(ChildApp)));
    });
    expect(mounts).toBe(1);
    expect(unmounts).toBe(0);
    expect(container.querySelector('[data-testid="child-app"]')?.textContent).toBe('draft-1');

    // Switch directly to user-b, then sign out.
    fixture.session = {
      data: { user: { id: 'user-b', email: 'b@example.com', name: 'B', image: null } },
      isPending: false,
      isRetrying: false,
      isOptimistic: false,
    };
    await act(async () => {
      root.render(createElement(CloudPlatformProvider, null, createElement(ChildApp)));
    });
    fixture.session = { data: null, isPending: false, isRetrying: false, isOptimistic: false };
    await act(async () => {
      root.render(createElement(CloudPlatformProvider, null, createElement(ChildApp)));
    });
    expect(mounts).toBe(1);
    expect(unmounts).toBe(0);
    expect(container.querySelector('[data-testid="child-app"]')?.textContent).toBe('draft-1');
  });

  it('lets other devices in only once an encrypted workspace is known to open here', async () => {
    let requests: ReturnType<typeof useE2eeDeviceRequests> = null;
    function Menu() {
      requests = useE2eeDeviceRequests();
      return null;
    }
    const show = () =>
      act(async () => root.render(createElement(CloudPlatformProvider, null, createElement(Menu))));
    fixture.electron = true;
    let opens = false;
    fixture.native = {
      e2ee: {
        readIdentity: async () => {
          if (!opens) throw new Error('unreachable');
          return {};
        },
      },
    } as never;
    refetch('A');
    await show();
    expect(requests).toMatchObject({ count: 0 });
    expect(requests).not.toHaveProperty('addPhone');
    expect(requests).not.toHaveProperty('addComputer');

    fixture.organization = {
      ...fixture.organization,
      organizations: [
        { id: 'w', name: 'Acme', slug: 'acme', contentMode: 'e2ee', genesisHash: '11'.repeat(32) },
      ],
    };
    await show();
    expect(requests).not.toHaveProperty('addPhone');

    opens = true;
    await act(async () => void window.dispatchEvent(new Event('focus')));
    expect(requests).toMatchObject({
      addPhone: expect.any(Function),
      addComputer: expect.any(Function),
    });
    // The app is where the browser would move to.
    expect(requests).not.toHaveProperty('moveToApp');
  });
});

describe('cloud E2EE creation ownership', () => {
  const original: E2eeWorkspacePrepared = {
    accountId: 'user-a',
    requestId: 'request-a',
    name: 'Encrypted',
    slug: 'encrypted',
    genesisRecordHex: '01',
    genesisHashHex: 'ab'.repeat(32),
  };
  const request = {
    accountId: original.accountId,
    name: original.name,
    slug: original.slug,
    requestId: original.requestId,
    genesisRecordHex: original.genesisRecordHex,
    developerMode: true as const,
  };
  const receipt = {
    workspaceId: 'workspace-encrypted',
    name: original.name,
    slug: original.slug,
    contentMode: 'e2ee' as const,
    contentModeVersion: 1 as const,
    cryptoOrgId: original.genesisHashHex,
    genesisHash: original.genesisHashHex,
    activation: 'control-only' as const,
  };
  const authenticated = (): PlatformSessionState => ({
    status: 'authenticated',
    user: { id: 'user-a' },
  });
  const remote: Pick<
    PlatformE2eeWorkspaces,
    'create' | 'deleteWorkspace' | 'describe' | 'history'
  > = {
    deleteWorkspace: unexpectedE2eeWorkspaceOperation,
    create: async () => ({ ...receipt }),
    describe: async () => ({ ...receipt }),
    history: async () => ({
      workspaceId: receipt.workspaceId,
      genesisHash: receipt.genesisHash,
      checkpoint: { headHash: 'cd'.repeat(32), length: 1 },
      startIndex: 0,
      recordsHex: [original.genesisRecordHex],
      nextCursor: null,
    }),
  };

  it('does not offer native creation on an unsupported host or accept unprepared bytes', async () => {
    const port = createCloudE2eeWorkspaces({
      session: authenticated,
      remote,
      refreshWorkspaces: async () => {},
    });
    expect(port.prepareCreation).toBeUndefined();
    await expect(port.create(request)).rejects.toThrow('e2ee_preparation_required');
    await expect(port.describe({ workspaceId: receipt.workspaceId })).resolves.toEqual(receipt);
  });

  it('keeps the pending creation recoverable when the local binding write fails', async () => {
    const bound: string[] = [];
    const port = createCloudE2eeWorkspaces({
      session: authenticated,
      remote,
      prepareCreation: async (input) => ({
        ...original,
        ...input,
        deviceCredentialHash: 'ef'.repeat(32),
      }),
      runtime: {
        recordCreated: async () => {
          bound.push('attempt');
          throw new Error('e2ee_storage_failed');
        },
      } as unknown as E2eeWorkspaceRuntime,
      refreshWorkspaces: async () => {
        bound.push('refresh');
      },
    });
    await port.prepareCreation!(original);
    await expect(
      port.create({
        ...request,
        genesisRecordHex: original.genesisRecordHex,
        deviceCredentialHash: 'ef'.repeat(32),
      })
    ).rejects.toThrow('e2ee_storage_failed');
    expect(bound).toEqual(['attempt']);
  });

  it('preserves explicit legacy admission without inventing a plaintext descriptor', async () => {
    const legacy = { workspaceId: 'legacy-workspace', admission: 'legacy-unclassified' as const };
    const port = createCloudE2eeWorkspaces({
      session: authenticated,
      remote: { ...remote, describe: async () => legacy },
      refreshWorkspaces: async () => {},
    });
    await expect(port.describe({ workspaceId: legacy.workspaceId })).resolves.toEqual(legacy);
    await expect(port.describe({ workspaceId: 'different' })).rejects.toThrow(
      'e2ee_workspace_mode_unavailable'
    );
  });

  it('rejects incomplete or contradictory remote mode receipts', async () => {
    const invalid = [
      { ...receipt, genesisHash: 'invalid' },
      { ...receipt, cryptoOrgId: 'cd'.repeat(32) },
      {
        workspaceId: receipt.workspaceId,
        contentMode: 'plaintext',
        contentModeVersion: 1,
        genesisHash: receipt.genesisHash,
      },
      {
        workspaceId: receipt.workspaceId,
        admission: 'legacy-unclassified',
        contentMode: 'plaintext',
      },
    ];
    for (const value of invalid) {
      const port = createCloudE2eeWorkspaces({
        session: authenticated,
        remote: {
          ...remote,
          describe: async () => value as Awaited<ReturnType<PlatformE2eeWorkspaces['describe']>>,
        },
        refreshWorkspaces: async () => {},
      });
      await expect(port.describe({ workspaceId: receipt.workspaceId })).rejects.toThrow(
        'e2ee_workspace_mode_unavailable'
      );
    }
    // A newer activation or mode version still fails closed, but asks for an update.
    for (const value of [
      { ...receipt, activation: 'enabled' },
      { ...receipt, contentModeVersion: 2 },
    ]) {
      const port = createCloudE2eeWorkspaces({
        session: authenticated,
        remote: {
          ...remote,
          describe: async () => value as Awaited<ReturnType<PlatformE2eeWorkspaces['describe']>>,
        },
        refreshWorkspaces: async () => {},
      });
      await expect(port.describe({ workspaceId: receipt.workspaceId })).rejects.toThrow(
        'e2ee_client_upgrade_required'
      );
    }
  });

  it('retains the original after an uncertain committed result and rejects changing its intent', async () => {
    let committed: typeof receipt | undefined;
    const port = createCloudE2eeWorkspaces({
      session: authenticated,
      prepareCreation: async () => ({ ...original }),
      remote: {
        ...remote,
        create: async () => {
          if (!committed) {
            committed = { ...receipt };
            throw new Error('reply lost');
          }
          return committed;
        },
      },
      refreshWorkspaces: async () => {},
    });
    const result = await port.prepareCreation!(original);
    (result as { genesisRecordHex: string }).genesisRecordHex = 'ff';
    await expect(port.create(request)).rejects.toThrow('reply lost');
    expect(committed).toEqual(receipt);
    await expect(port.create({ ...request, name: 'Different' })).rejects.toThrow(
      'e2ee_preparation_required'
    );
    await expect(port.create(request)).resolves.toEqual(committed);
  });

  it('returns a committed creation when only the workspace list refresh fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const port = createCloudE2eeWorkspaces({
        session: authenticated,
        prepareCreation: async () => ({ ...original }),
        remote,
        refreshWorkspaces: async () => {
          throw new Error('listing unavailable');
        },
      });
      await port.prepareCreation!(original);
      await expect(port.create(request)).resolves.toEqual(receipt);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('does not publish preparation that settles after account ownership changes', async () => {
    let settle!: (value: E2eeWorkspacePrepared) => void;
    const pending = new Promise<E2eeWorkspacePrepared>((resolve) => {
      settle = resolve;
    });
    let session = authenticated();
    const port = createCloudE2eeWorkspaces({
      session: () => session,
      remote,
      prepareCreation: () => pending,
      refreshWorkspaces: async () => {},
    });
    const operation = port.prepareCreation!(original);
    session = { status: 'authenticated', user: { id: 'user-b' } };
    settle(original);
    await expect(operation).rejects.toThrow('e2ee_account_changed');
    await expect(port.create(request)).rejects.toThrow('e2ee_preparation_required');
    session = authenticated();
    await expect(port.create(request)).rejects.toThrow('e2ee_preparation_required');
  });

  it('rejects substituted cloud receipts and cross-workspace history', async () => {
    const port = createCloudE2eeWorkspaces({
      session: authenticated,
      prepareCreation: async () => ({ ...original }),
      refreshWorkspaces: async () => {},
      remote: { ...remote, create: async () => ({ ...receipt, genesisHash: 'ff'.repeat(32) }) },
    });
    await port.prepareCreation!(original);
    await expect(port.create(request)).rejects.toThrow('e2ee_creation_receipt_mismatch');
    await expect(port.history({ workspaceId: 'different' })).rejects.toThrow(
      'e2ee_history_scope_mismatch'
    );
  });
});

describe('cloud E2EE display directory ownership', () => {
  it('binds replies to the live account and strips fields outside the display contract', async () => {
    let session: PlatformSessionState = { status: 'authenticated', user: { id: 'account-a' } };
    const pending = Promise.withResolvers<{
      workspaceId: string;
      profiles: {
        cryptoUserId: string;
        name: string | null;
        image: string | null;
        role?: string;
      }[];
    }>();
    const remote = {
      deleteWorkspace: unexpectedE2eeWorkspaceOperation,
      create: async () => {
        throw new Error('unused');
      },
      describe: async () => {
        throw new Error('unused');
      },
      history: async () => {
        throw new Error('unused');
      },
      memberProfiles: () => pending.promise,
    };
    const port = createCloudE2eeWorkspaces({
      session: () => session,
      remote,
      refreshWorkspaces: async () => {},
    });
    const stale = port.memberProfiles!({ workspaceId: 'workspace' });
    session = { status: 'authenticated', user: { id: 'account-b' } };
    pending.resolve({
      workspaceId: 'workspace',
      profiles: [{ cryptoUserId: '03'.repeat(32), name: 'A', image: null, role: 'owner' }],
    });
    await expect(stale).rejects.toThrow('e2ee_account_changed');
    await expect(port.memberProfiles!({ workspaceId: 'workspace' })).resolves.toEqual({
      workspaceId: 'workspace',
      profiles: [{ cryptoUserId: '03'.repeat(32), name: 'A', image: null }],
    });
    await expect(port.memberProfiles!({ workspaceId: 'another-workspace' })).rejects.toThrow(
      'e2ee_profiles_scope_mismatch'
    );
    session = { status: 'unauthenticated' };
    await expect(port.memberProfiles!({ workspaceId: 'workspace' })).rejects.toThrow(
      'e2ee_account_unavailable'
    );
  });
});

describe('authoritative session access cloud port', () => {
  it('updates ordinary owner grants without changing machine sharing and rejects nonowners', async () => {
    let canManage = true;
    let shared = false;
    const port = createCloudSessionAccess({
      assertScope: () => ({ encrypted: false, accountId: 'owner', token }),
      client: {
        query: async () =>
          [
            { machineId: 'private', canManage, readSharedSessionIds: shared ? ['root'] : [] },
          ] as never,
        mutation: async (_operation, args) => {
          shared = (args as { sharedWithTeam: boolean }).sharedWithTeam;
          return { success: true } as never;
        },
        subscribe: () => () => {},
      },
    });
    const intent = {
      workspaceId: 'workspace',
      machineId: 'private',
      sessionId: 'root',
      level: 'read' as const,
      requestId: 'request',
    };
    await port.set(intent);
    expect(await port.read('workspace', 'private')).toEqual({
      machineId: 'private',
      canManage: true,
      readSharedSessionIds: ['root'],
    });
    canManage = false;
    await expect(port.set({ ...intent, level: null })).rejects.toThrow('session_access_not_owned');
    expect((await port.list('workspace'))[0].readSharedSessionIds).toEqual(['root']);
    canManage = true;
    await port.set({ ...intent, level: null });
    expect((await port.read('workspace', 'private')).readSharedSessionIds).toEqual([]);
  });

  it('treats E2EE versions only as hints and fences a changed account during policy reads', async () => {
    let current = token;
    let complete!: (value: import('@lody/platform').E2eeMachineSharingView) => void;
    const runtime = {
      readMachineSharing: () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    } as unknown as E2eeWorkspaceRuntime;
    const port = createCloudSessionAccess({
      runtime,
      assertScope: () => ({ encrypted: true, accountId: 'owner', token: current }),
      client: {
        query: async () =>
          [{ machineId: 'private', generation: 'generation', revision: 42 }] as never,
        mutation: async () => {
          throw new Error('ordinary writes forbidden');
        },
        subscribe: () => () => {},
      },
    });
    const read = port.read('workspace', 'private');
    current = {};
    complete({
      machineId: 'private',
      sessions: [{ sessionId: 'root', audience: 'team', level: 'read' }],
      canManage: false,
    } as import('@lody/platform').E2eeMachineSharingView);
    await expect(read).rejects.toThrow('session_access_scope_changed');
  });
  const token = {};
});

describe('cloud authentication request lifecycle', () => {
  const pending = defineCloudQuery<Record<string, never>, string[]>(
    'cloudAccount',
    'e2eeAutomaticPairing:pending'
  );
  const grant = defineCloudAction<Record<string, never>, string>(
    'cloudAccount',
    'promptShortcuts:getStreamToken'
  );
  const write = defineCloudMutation<Record<string, never>, string>('cloudAccount', 'test:write');
  const publicQuery = definePublicCloudQuery<Record<string, never>, string[]>(
    'cloudAccount',
    'test:public'
  );
  const authError = () => new ConvexError({ kind: 'lody.auth', code: 'unauthenticated' });
  let root: Root;
  let container: HTMLDivElement;
  let auth: AuthenticatedConvexContextValue;
  let client: ReturnType<typeof useCloudPlatformClient>;
  let action: (args: Record<string, never>) => Promise<string>;
  let mutation: typeof action;
  let result: unknown;
  let reply: unknown;
  let sent: string[];
  let updates: Set<() => void>;
  const recovery = vi.fn();
  let original: typeof fixture.cloudClient;

  function Probe() {
    client = useCloudPlatformClient();
    action = cloudPlatformApi.useAction(grant);
    mutation = cloudPlatformApi.useMutation(write);
    return null;
  }
  const render = () =>
    act(() =>
      root.render(
        <AuthenticatedConvexContext.Provider value={auth}>
          <Probe />
        </AuthenticatedConvexContext.Provider>
      )
    );
  beforeEach(() => {
    recovery.mockReset();
    auth = {
      authSessionId: 'session-a',
      isAuthenticated: true,
      isLoading: false,
      isRecovering: false,
      confirmedUnauthenticated: false,
      claimAutomaticCommand: () => true,
      requestAuthRecovery: recovery,
    };
    sent = [];
    updates = new Set();
    result = ['paired'];
    reply = 'token';
    original = { ...fixture.cloudClient };
    const execute = async (reference: FunctionReference<'action' | 'mutation' | 'query'>) => {
      sent.push(getFunctionName(reference));
      if (reply instanceof Error) throw reply;
      return reply;
    };
    fixture.cloudClient.action = execute;
    fixture.cloudClient.mutation = execute;
    fixture.cloudClient.query = execute;
    fixture.cloudClient.watchQuery = (reference) => ({
      localQueryResult: () => {
        if (result instanceof Error) throw result;
        return result;
      },
      onUpdate: (changed) => {
        sent.push(getFunctionName(reference));
        updates.add(changed);
        return () => {
          updates.delete(changed);
        };
      },
    });
    container = document.createElement('div');
    root = createRoot(container);
    render();
  });
  afterEach(() => {
    act(() => root.unmount());
    Object.assign(fixture.cloudClient, original);
    container.remove();
  });

  it('does not send protected startup requests before server-confirmed authentication', async () => {
    auth = { ...auth, isAuthenticated: false, isLoading: true };
    render();
    const values: string[][] = [];
    const close = client.subscribeValue(
      pending,
      {},
      (value) => values.push(value),
      () => {}
    );
    await expect(action({})).rejects.toMatchObject({ data: { code: 'unauthenticated' } });
    await expect(client.query(pending, {})).rejects.toMatchObject({
      data: { code: 'unauthenticated' },
    });
    expect(sent).toEqual([]);
    auth = { ...auth, isAuthenticated: true, isLoading: false };
    render();
    expect(values).toEqual([['paired']]);
    expect(updates.size).toBe(1);
    close();
  });

  it('pauses failing inbox subscriptions and resumes the same owner after authentication recovers', async () => {
    const identity = client;
    const values: string[][] = [];
    const failures: unknown[] = [];
    const close = client.subscribeValue(
      pending,
      {},
      (value) => values.push(value),
      (error) => failures.push(error)
    );
    result = authError();
    for (const update of [...updates]) update();
    expect(updates.size).toBe(0);
    expect(failures).toEqual([result]);
    expect(recovery).toHaveBeenCalledTimes(1);
    await expect(client.query(pending, {})).rejects.toMatchObject({
      data: { code: 'unauthenticated' },
    });
    expect(sent).toEqual(['e2eeAutomaticPairing:pending']);
    auth = { ...auth, isAuthenticated: false, isRecovering: true };
    render();
    auth = { ...auth, isAuthenticated: true, isRecovering: false };
    render();
    expect(client).toBe(identity);
    expect(updates.size).toBe(1);
    expect(recovery).toHaveBeenCalledTimes(1); // old cached rejection is not a fresh failure
    result = ['recovered'];
    for (const update of [...updates]) update();
    expect(values).toEqual([['paired'], ['recovered']]);
    close();
    expect(updates.size).toBe(0);
  });

  it.each(['action', 'mutation'] as const)(
    'reports rejected %s commands without replaying them during recovery',
    async (kind) => {
      const command = () => (kind === 'action' ? action({}) : mutation({}));
      reply = authError();
      await expect(command()).rejects.toBe(reply);
      await expect(command()).rejects.toMatchObject({ data: { code: 'unauthenticated' } });
      expect(sent).toHaveLength(1);
      expect(recovery).toHaveBeenCalledTimes(1);
      auth = { ...auth, isAuthenticated: false, isRecovering: true };
      render();
      auth = { ...auth, isAuthenticated: true, isRecovering: false };
      render();
      expect(sent).toHaveLength(1);
      reply = 'fresh-token';
      await expect(command()).resolves.toBe('fresh-token');
    }
  );

  it('retires logout subscriptions while keeping intentionally public reads available', async () => {
    const values: string[][] = [];
    const close = client.subscribeValue(
      pending,
      {},
      (value) => values.push(value),
      () => {}
    );
    auth = { ...auth, isAuthenticated: false, confirmedUnauthenticated: true, authSessionId: null };
    render();
    expect(updates.size).toBe(0);
    for (let i = 0; i < 10; i++)
      await expect(client.query(pending, {})).rejects.toBeInstanceOf(ConvexError);
    expect(sent).toEqual(['e2eeAutomaticPairing:pending']);
    reply = ['public'];
    await expect(client.query(publicQuery, {})).resolves.toEqual(['public']);
    auth = {
      ...auth,
      isAuthenticated: true,
      confirmedUnauthenticated: false,
      authSessionId: 'session-b',
    };
    render();
    expect(updates.size).toBe(0);
    expect(values).toEqual([['paired']]);
    close();
  });

  it('keeps subscriptions created during a userless refetch bound to their original session', () => {
    auth = { ...auth, isAuthenticated: false, authSessionId: null };
    render();
    const values: string[][] = [];
    const close = client.subscribeValue(
      pending,
      {},
      (value) => values.push(value),
      () => {}
    );
    auth = { ...auth, isAuthenticated: true, authSessionId: 'session-b' };
    render();
    expect(updates.size).toBe(0);
    expect(values).toEqual([]);
    expect(sent).toEqual([]);
    close();
  });

  it.each(['account replacement', 'provider teardown'] as const)(
    'does not let a late command failure restart auth after %s',
    async (boundary) => {
      let reject!: (error: Error) => void;
      reply = new Promise<string>((_resolve, rejectRequest) => {
        reject = rejectRequest;
      });
      const pendingCommand = action({});
      if (boundary === 'account replacement') {
        auth = { ...auth, authSessionId: 'session-b' };
        render();
      } else {
        act(() => root.unmount());
      }
      const failure = authError();
      reject(failure);
      await expect(pendingCommand).rejects.toBe(failure);
      expect(recovery).not.toHaveBeenCalled();
    }
  );

  it('does not treat permission and server failures as authentication loss', async () => {
    reply = new ConvexError({ code: 'forbidden' });
    await expect(action({})).rejects.toBe(reply);
    reply = 'allowed';
    await expect(action({})).resolves.toBe('allowed');
    expect(recovery).not.toHaveBeenCalled();
  });
});

describe('createCloudE2eeWorkspaces bounded action timeout', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('bounds hung create and deleteWorkspace actions and absorbs late rejections', async () => {
    vi.useFakeTimers();
    const hungCreate = Promise.withResolvers<never>();
    const hungDelete = Promise.withResolvers<never>();
    const hash = 'ab'.repeat(32);
    const port = createCloudE2eeWorkspaces({
      session: () => ({
        status: 'authenticated',
        user: { id: 'account-a', email: 'a@example.com', name: 'A', image: null },
      }),
      prepareCreation: async (input) => ({
        ...input,
        genesisRecordHex: 'aa',
        genesisHashHex: hash,
        deviceCredentialHash: 'ee',
      }),
      remote: {
        create: () => hungCreate.promise,
        deleteWorkspace: () => hungDelete.promise,
        describe: unexpectedE2eeWorkspaceOperation,
        history: unexpectedE2eeWorkspaceOperation,
      },
      refreshWorkspaces: async () => {},
    });

    const prepared = await port.prepareCreation!({
      accountId: 'account-a',
      requestId: 'req-timeout',
      name: 'Private',
      slug: 'private',
    });

    const createAttempt = port.create({
      accountId: 'account-a',
      requestId: 'req-timeout',
      name: 'Private',
      slug: 'private',
      genesisRecordHex: prepared.genesisRecordHex,
      deviceCredentialHash: prepared.deviceCredentialHash,
      developerMode: true,
    });
    const deleteAttempt = port.deleteWorkspace({ workspaceId: 'ws-timeout' });
    // Attach catch handlers before advancing fake timers to avoid transient unhandled rejections.
    const createOutcome = createAttempt.then(
      () => null,
      (error) => error
    );
    const deleteOutcome = deleteAttempt.then(
      () => null,
      (error) => error
    );

    await vi.advanceTimersByTimeAsync(E2EE_WORKSPACE_ACTION_TIMEOUT_MS);

    const [createError, deleteError] = await Promise.all([createOutcome, deleteOutcome]);
    expect(createError).toBeInstanceOf(E2eeActionTimeoutError);
    expect((createError as E2eeActionTimeoutError).code).toBe('e2ee_timeout');
    expect(deleteError).toBeInstanceOf(E2eeActionTimeoutError);
    expect((deleteError as E2eeActionTimeoutError).code).toBe('e2ee_timeout');

    // Late rejections from the half-open transport must not surface as unhandled rejections.
    hungCreate.reject(new Error('late socket close'));
    hungDelete.reject(new Error('late socket close'));
    await Promise.resolve();
  });
});
