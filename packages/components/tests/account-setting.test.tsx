// @vitest-environment jsdom
import { QueryClientProvider } from '@tanstack/react-query';
import { unexpectedE2eeWorkspaceOperation } from './fixtures/e2ee-workspaces';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlatformContext } from '@lody/platform/react';
import type { CloudApi, PlatformProvider } from '@lody/platform';
import { createLodyQueryClient } from '../src/lib/query-client';
import { toast } from '../src/lib/toast';
import { TEST_CLOUD_PLATFORM } from './test-platform';

const mocks = vi.hoisted(() => {
  const noop = async () => undefined;
  const organization = (contentMode: 'e2ee' | 'plaintext') => ({
    activeOrganization: {
      id: 'workspace-1',
      name: 'Paid',
      contentMode,
      members: [],
    },
    organizations: [{ id: 'encrypted', contentMode: 'e2ee' }, { id: 'ordinary' }],
    loading: false,
    role: 'owner',
    hasAdminPermission: true,
    deleteOrganization: noop,
    leaveOrganization: noop,
    updateOrganization: noop,
    refetchActiveOrganization: noop,
  });
  return {
    noop,
    // Hooks answer stable values, as their real providers do between renders.
    organizations: {
      e2ee: organization('e2ee'),
      plaintext: organization('plaintext'),
    },
    contentMode: 'e2ee' as 'e2ee' | 'plaintext',
    router: {
      navigate: vi.fn(noop),
    },
    recoverySection: undefined as (() => null) | undefined,
    authClient: {
      organization: {
        listInvitations: async (): Promise<{ data: Array<{ id: string; status: string }> }> => ({
          data: [],
        }),
        delete: vi.fn(),
      },
      deleteUser: vi.fn(),
      listAccounts: undefined as
        | (() => Promise<{
            data?: Array<{ id: string; providerId: string; accountId: string }>;
            error?: { message?: string } | null;
          }>)
        | undefined,
    },
    session: {
      data: { user: { id: 'owner-user' } } as {
        user: { id: string };
        session?: { token?: string | null };
      },
      rawData: null as { session?: { token?: string | null } } | null,
      refetch: noop,
    },
    i18n: { t: (key: string) => key },
    guards: [] as unknown[],
    recoveryCallbacks: [] as Array<(() => void) | undefined>,
    linkedAccountsSnapshots: [] as unknown[],
    cliApiKeysSnapshots: [] as unknown[],
    workspaceSnapshots: [] as unknown[],
    invitationSnapshots: [] as number[],
    inviteSnapshots: [] as boolean[],
    organizationOverride: {} as Record<string, unknown>,
    listWebCliApiKeys: vi.fn<
      (args: {
        authBaseUrl?: string;
        sessionToken: string;
      }) => Promise<{ ok: true; records: unknown[] } | { ok: false; error: string }>
    >(async () => ({ ok: true, records: [] })),
  };
});

vi.mock('@tanstack/react-router', () => ({ useRouter: () => mocks.router }));
vi.mock('react-i18next', () => ({ useTranslation: () => mocks.i18n }));
vi.mock('../src/lib/app-platform', () => ({ useAppCapability: () => true }));
vi.mock('../src/lib/cli-api-key', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/cli-api-key')>()),
  listWebCliApiKeys: (args: { authBaseUrl?: string; sessionToken: string }) =>
    mocks.listWebCliApiKeys(args),
}));
vi.mock('../src/hooks/use-legacy-workspace-query', () => ({
  useLegacyWorkspaceMutation: () => mocks.noop,
}));
vi.mock('../src/providers/convex-provider', () => ({
  useAuthClient: () => mocks.authClient,
  useAuthSignOut: () => mocks.noop,
}));
vi.mock('../src/hooks/useStableSession', () => ({
  useStableSession: () => mocks.session,
}));
vi.mock('../src/hooks/useOrganization', () => ({
  useOrganization: () => ({
    ...mocks.organizations[mocks.contentMode],
    ...mocks.organizationOverride,
  }),
}));
vi.mock('../src/components/settings/e2ee/recovery-host', () => ({
  useE2eeRecoverySection: () => mocks.recoverySection,
}));
vi.mock('../src/components/settings/account-setting-pure', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/components/settings/account-setting-pure')>()),
  AccountSettingsPure: (props: {
    deleteBillingGuard?: unknown;
    onOpenRecovery?: () => void;
    onDeleteAccount: () => Promise<void>;
    linkedAccounts?: unknown;
    cliApiKeys?: unknown;
    loading?: boolean;
    organization: { name: string };
    role: string;
    hasAdminPermission: boolean;
    initialInviteOpen?: boolean;
    pendingInvitations: unknown[];
  }) => {
    mocks.invitationSnapshots.push(props.pendingInvitations.length);
    mocks.workspaceSnapshots.push({
      loading: props.loading,
      name: props.organization.name,
      role: props.role,
      hasAdminPermission: props.hasAdminPermission,
    });
    mocks.inviteSnapshots.push(Boolean(props.initialInviteOpen && props.hasAdminPermission));
    mocks.guards.push(props.deleteBillingGuard ?? null);
    mocks.recoveryCallbacks.push(props.onOpenRecovery);
    mocks.linkedAccountsSnapshots.push(props.linkedAccounts);
    mocks.cliApiKeysSnapshots.push(props.cliApiKeys);
    return (
      <div data-testid="pure-account-settings">
        <button onClick={props.onDeleteAccount}>Delete account</button>
      </div>
    );
  },
}));

import {
  currentWorkspaceSlugAtom,
  settingsActionIntentAtom,
  settingsActiveTabAtom,
  settingsDialogOpenAtom,
  settingsEncryptionSectionAtom,
} from '../src/atoms';
import {
  recordBootRequestResult,
  resetBootRequestFailuresForTests,
} from '../src/lib/boot-request-failures';
import { WorkspaceRouteTargetProvider } from '../src/providers/workspace-route-target';
import { AccountSettingsPreload } from '../src/components/settings/account-settings-preload';
import { AccountSettingsComponent } from '../src/components/settings/account-setting';
import { deriveWorkspaceDeleteBillingGuard } from '../src/components/settings/account-setting-pure';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = Date.UTC(2026, 10, 1);
const overview = {
  effectivePlanTier: 'team',
  entitlementSource: 'stripe_subscription',
  autoRenewAfterGift: false,
  cancelAtPeriodEnd: false,
  giftEndsAt: null,
  currentPeriodEnd: NOW + 86_400_000,
};

const stubCloudPlatform: PlatformProvider = {
  ...TEST_CLOUD_PLATFORM,
  cloudApi: {
    ...TEST_CLOUD_PLATFORM.cloudApi!,
    useQuery: () => undefined,
    useMutation: (() => mocks.noop) as CloudApi['useMutation'],
    useAction: (() => mocks.noop) as CloudApi['useAction'],
  },
};

describe('workspace deletion billing guard', () => {
  it('blocks a live subscription, warns before a scheduled cancellation and ignores free or gifted plans', () => {
    expect(deriveWorkspaceDeleteBillingGuard(undefined, NOW)).toBeNull();
    expect(
      deriveWorkspaceDeleteBillingGuard({ ...overview, effectivePlanTier: 'free' }, NOW)
    ).toBeNull();
    expect(
      deriveWorkspaceDeleteBillingGuard({ ...overview, entitlementSource: 'stripe_gift' }, NOW)
    ).toBeNull();
    expect(deriveWorkspaceDeleteBillingGuard(overview, NOW)).toEqual({
      kind: 'active-subscription',
    });
    expect(
      deriveWorkspaceDeleteBillingGuard({ ...overview, cancelAtPeriodEnd: true }, NOW)
    ).toMatchObject({
      kind: 'cancel-scheduled',
      formattedPeriodEnd: expect.any(String),
    });
    expect(
      deriveWorkspaceDeleteBillingGuard({ ...overview, cancelAtPeriodEnd: true }, NOW, 'zh_CN')
    ).toEqual({
      kind: 'cancel-scheduled',
      formattedPeriodEnd: new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium' }).format(
        new Date(overview.currentPeriodEnd)
      ),
    });
  });
});

describe('account settings', () => {
  let root: Root | undefined;
  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    mocks.guards.length = 0;
    mocks.recoveryCallbacks.length = 0;
    mocks.linkedAccountsSnapshots.length = 0;
    mocks.cliApiKeysSnapshots.length = 0;
    mocks.workspaceSnapshots.length = 0;
    mocks.invitationSnapshots.length = 0;
    resetBootRequestFailuresForTests();
    mocks.inviteSnapshots.length = 0;
    mocks.organizationOverride = {};
    mocks.router.navigate.mockClear();
    mocks.recoverySection = undefined;
    mocks.contentMode = 'e2ee';
    mocks.authClient.listAccounts = undefined;
    mocks.session.data = { user: { id: 'owner-user' } };
    mocks.session.rawData = null;
    mocks.i18n = { t: (key: string) => key };
    mocks.listWebCliApiKeys.mockReset();
    mocks.listWebCliApiKeys.mockResolvedValue({ ok: true, records: [] });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('waits for both deletion services and continues account deletion after a refusal', async () => {
    const encrypted = Promise.withResolvers<{
      workspaceId: string;
      deleted: true;
    }>();
    const remaining = new Set(['account', 'encrypted', 'ordinary']);
    const deleteWorkspace = vi.fn(async ({ workspaceId }: { workspaceId: string }) => {
      const result = await encrypted.promise;
      remaining.delete(workspaceId);
      return result;
    });
    mocks.authClient.organization.delete.mockRejectedValueOnce(new Error('not owner'));
    mocks.authClient.deleteUser.mockImplementationOnce(async () => {
      expect([...remaining]).toEqual(['account', 'ordinary']);
      remaining.delete('account');
      return { error: null };
    });
    const platform: PlatformProvider = {
      ...TEST_CLOUD_PLATFORM,
      e2eeWorkspaces: {
        create: unexpectedE2eeWorkspaceOperation,
        describe: unexpectedE2eeWorkspaceOperation,
        history: unexpectedE2eeWorkspaceOperation,
        deleteWorkspace,
      },
      cloudApi: {
        ...TEST_CLOUD_PLATFORM.cloudApi!,
        useQuery: () => undefined,
        useMutation: () => unexpectedE2eeWorkspaceOperation,
        useAction: () => unexpectedE2eeWorkspaceOperation,
      },
    };
    const container = document.createElement('div');
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <PlatformContext.Provider value={platform}>
          <AccountSettingsComponent surface="account" />
        </PlatformContext.Provider>
      )
    );
    await act(async () => container.querySelector('button')!.click());
    expect(deleteWorkspace).toHaveBeenCalledWith({ workspaceId: 'encrypted' });
    expect(mocks.authClient.organization.delete.mock.calls).toEqual([
      [{ organizationId: 'ordinary' }],
    ]);
    expect(remaining.has('account')).toBe(true);
    await act(async () => encrypted.resolve({ workspaceId: 'encrypted', deleted: true }));
    expect(remaining).toEqual(new Set(['ordinary']));
    expect(mocks.authClient.deleteUser).toHaveBeenCalledWith({});
  });

  it.each(['e2ee', 'plaintext'] as const)(
    'guards deleting a paid %s workspace by its billing overview',
    async (contentMode) => {
      mocks.contentMode = contentMode;
      const cloudApi: CloudApi = {
        ...TEST_CLOUD_PLATFORM.cloudApi!,
        useQuery: ((operation: { name: string }, args: unknown) =>
          operation.name === 'billing:getBillingOverview' &&
          (args as { workspaceId?: string }).workspaceId === 'workspace-1'
            ? overview
            : undefined) as CloudApi['useQuery'],
        useMutation: (() => mocks.noop) as CloudApi['useMutation'],
        useAction: (() => mocks.noop) as CloudApi['useAction'],
      };
      const platform: PlatformProvider = { ...TEST_CLOUD_PLATFORM, cloudApi };
      const container = document.createElement('div');
      root = createRoot(container);
      await act(async () =>
        root!.render(
          <PlatformContext.Provider value={platform}>
            <AccountSettingsComponent surface="workspace" />
          </PlatformContext.Provider>
        )
      );
      expect(mocks.guards.at(-1)).toEqual({ kind: 'active-subscription' });
    }
  );

  it('hides E2EE recovery entry in non-E2EE workspaces and never renders a floating button', async () => {
    mocks.contentMode = 'plaintext';
    mocks.recoverySection = () => null;
    const container = document.createElement('div');
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <PlatformContext.Provider value={stubCloudPlatform}>
          <AccountSettingsComponent surface="account" />
        </PlatformContext.Provider>
      )
    );
    expect(container.children).toHaveLength(1);
    expect(container.firstElementChild?.getAttribute('data-testid')).toBe('pure-account-settings');
    expect(container.textContent).not.toContain('e2ee.recovery.manage');
    expect(mocks.recoveryCallbacks.at(-1)).toBeUndefined();
  });

  it('opens the recovery part of the encryption settings from the account page', async () => {
    mocks.contentMode = 'e2ee';
    mocks.recoverySection = () => null;
    const store = createStore();
    store.set(currentWorkspaceSlugAtom, 'team');
    const container = document.createElement('div');
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <Provider store={store}>
          <PlatformContext.Provider value={stubCloudPlatform}>
            <AccountSettingsComponent surface="account" />
          </PlatformContext.Provider>
        </Provider>
      )
    );
    expect(container.children).toHaveLength(1);
    expect(container.firstElementChild?.getAttribute('data-testid')).toBe('pure-account-settings');
    const onOpenRecovery = mocks.recoveryCallbacks.at(-1);
    expect(onOpenRecovery).toBeTypeOf('function');
    act(() => onOpenRecovery!());
    expect(store.get(settingsDialogOpenAtom)).toBe(true);
    expect(store.get(settingsActiveTabAtom)).toBe('encryption');
    expect(store.get(settingsEncryptionSectionAtom)).toBe('recovery');
  });

  it('withholds the workspace until its list answers, then keeps it through a mutation', async () => {
    mocks.contentMode = 'plaintext';
    root = createRoot(document.createElement('div'));
    const render = () =>
      act(async () =>
        root!.render(
          <PlatformContext.Provider value={stubCloudPlatform}>
            <AccountSettingsComponent surface="workspace" />
          </PlatformContext.Provider>
        )
      );

    // The active workspace may still be the previous one here.
    mocks.organizationOverride = { loading: true, organizationsLoading: true };
    await render();
    expect(mocks.workspaceSnapshots.at(-1)).toMatchObject({
      loading: true,
      name: '',
      hasAdminPermission: false,
    });

    // Leaving or deleting reports `loading` too, with the workspace already known.
    mocks.organizationOverride = { loading: true, organizationsLoading: false };
    await render();
    expect(mocks.workspaceSnapshots.at(-1)).toEqual({
      loading: false,
      name: 'Paid',
      role: 'owner',
      hasAdminPermission: true,
    });
  });

  it('withholds the previous workspace while the route is already on the next one', async () => {
    mocks.contentMode = 'plaintext';
    const container = document.createElement('div');
    root = createRoot(container);
    const renderActive = (active: { id: string; name: string; slug: string }) => {
      mocks.organizationOverride = { activeOrganization: { ...active, members: [] } };
      return act(async () =>
        root!.render(
          <PlatformContext.Provider value={stubCloudPlatform}>
            <WorkspaceRouteTargetProvider slug="next">
              <AccountSettingsComponent surface="workspace" />
            </WorkspaceRouteTargetProvider>
          </PlatformContext.Provider>
        )
      );
    };

    await renderActive({ id: 'workspace-1', name: 'Previous', slug: 'previous' });
    expect(mocks.workspaceSnapshots.at(-1)).toMatchObject({
      loading: true,
      name: '',
      hasAdminPermission: false,
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    await act(async () => recordBootRequestResult('switch_organization', new Error('offline')));
    expect(container.querySelector('[role="alert"] button')).not.toBeNull();

    await renderActive({ id: 'workspace-2', name: 'Next', slug: 'next' });
    expect(mocks.workspaceSnapshots.at(-1)).toMatchObject({
      loading: false,
      name: 'Next',
      hasAdminPermission: true,
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('drops invitations that arrive after the route left their workspace', async () => {
    mocks.contentMode = 'plaintext';
    mocks.organizationOverride = {
      activeOrganization: { id: 'workspace-1', name: 'Previous', slug: 'previous', members: [] },
    };
    const invitations = Promise.withResolvers<{ data: Array<{ id: string; status: string }> }>();
    vi.spyOn(mocks.authClient.organization, 'listInvitations').mockReturnValue(invitations.promise);
    root = createRoot(document.createElement('div'));
    const open = (slug: string) =>
      act(async () =>
        root!.render(
          <PlatformContext.Provider value={stubCloudPlatform}>
            <WorkspaceRouteTargetProvider slug={slug}>
              <AccountSettingsComponent surface="members" />
            </WorkspaceRouteTargetProvider>
          </PlatformContext.Provider>
        )
      );

    await open('previous');
    await open('next');
    await act(async () => invitations.resolve({ data: [{ id: 'invite-1', status: 'pending' }] }));
    expect(mocks.invitationSnapshots.at(-1)).toBe(0);
  });

  it('keeps an invite request until the active workspace has been selected', async () => {
    mocks.contentMode = 'plaintext';
    const store = createStore();
    store.set(settingsActionIntentAtom, {
      id: 1,
      action: { tab: 'people', kind: 'invite-member' },
    });
    const container = document.createElement('div');
    root = createRoot(container);
    const render = () =>
      act(async () =>
        root!.render(
          <Provider store={store}>
            <PlatformContext.Provider value={stubCloudPlatform}>
              <AccountSettingsComponent surface="members" />
            </PlatformContext.Provider>
          </Provider>
        )
      );

    mocks.organizationOverride = { activeOrganization: null, activeOrganizationLoading: true };
    await render();
    expect(container.textContent).not.toContain('settings.account.noOrganization');
    expect(mocks.workspaceSnapshots.at(-1)).toMatchObject({ loading: true });

    mocks.organizationOverride = {};
    await render();
    expect(mocks.inviteSnapshots).toContain(true);
    expect(store.get(settingsActionIntentAtom)).toBeNull();
  });

  it('opens the account page with the values the workspace preload fetched', async () => {
    const listAccounts = vi.fn(async () => ({
      data: [{ id: 'acc-1', providerId: 'github', accountId: 'gh-owner' }],
    }));
    mocks.authClient.listAccounts = listAccounts;
    const queryClient = createLodyQueryClient();
    root = createRoot(document.createElement('div'));
    const render = (open: boolean) =>
      act(async () =>
        root!.render(
          <QueryClientProvider client={queryClient}>
            <PlatformContext.Provider value={stubCloudPlatform}>
              <AccountSettingsPreload />
              {open ? <AccountSettingsComponent surface="account" /> : null}
            </PlatformContext.Provider>
          </QueryClientProvider>
        )
      );

    await render(false);
    expect(listAccounts).toHaveBeenCalledTimes(1);

    await render(true);
    expect(mocks.linkedAccountsSnapshots[0]).toMatchObject([{ id: 'acc-1' }]);
    expect(listAccounts).toHaveBeenCalledTimes(1);
  });

  it('caches linked accounts across remounts and scopes them by userId', async () => {
    const listAccounts = vi.fn(async () => ({
      data:
        mocks.session.data.user.id === 'owner-user'
          ? [{ id: 'acc-1', providerId: 'github', accountId: 'gh-owner' }]
          : [{ id: 'acc-2', providerId: 'google', accountId: 'g-other' }],
    }));
    mocks.authClient.listAccounts = listAccounts;
    const queryClient = createLodyQueryClient();

    const mount = async () => {
      const container = document.createElement('div');
      root = createRoot(container);
      await act(async () =>
        root!.render(
          <QueryClientProvider client={queryClient}>
            <PlatformContext.Provider value={stubCloudPlatform}>
              <AccountSettingsComponent surface="account" />
            </PlatformContext.Provider>
          </QueryClientProvider>
        )
      );
    };

    await mount();
    expect(listAccounts).toHaveBeenCalledTimes(1);
    expect(mocks.linkedAccountsSnapshots.at(-1)).toEqual([
      { id: 'acc-1', providerId: 'github', accountId: 'gh-owner', createdAt: null },
    ]);

    // Remounting for the same user reuses the cached linked accounts with no extra fetch.
    await act(async () => root?.unmount());
    await mount();
    expect(listAccounts).toHaveBeenCalledTimes(1);
    expect(mocks.linkedAccountsSnapshots.at(-1)).toEqual([
      { id: 'acc-1', providerId: 'github', accountId: 'gh-owner', createdAt: null },
    ]);

    // Switching users fetches the new user's linked accounts instead of leaking the old cache.
    await act(async () => root?.unmount());
    mocks.session.data = { user: { id: 'other-user' } };
    await mount();
    expect(listAccounts).toHaveBeenCalledTimes(2);
    expect(mocks.linkedAccountsSnapshots.at(-1)).toEqual([
      { id: 'acc-2', providerId: 'google', accountId: 'g-other', createdAt: null },
    ]);
  });

  it('toasts CLI API key load failure once across locale changes and remounts, and retries on sessionToken rotation', async () => {
    vi.stubEnv('VITE_CONVEX_SITE_URL', 'https://auth.example.test');
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => '');
    mocks.session.rawData = { session: { token: 'token-expired' } };
    mocks.listWebCliApiKeys.mockImplementation(async ({ sessionToken }) => {
      if (sessionToken === 'token-expired') {
        return { ok: false, error: 'unauthorized' };
      }
      return {
        ok: true,
        records: [
          {
            id: 'key-1',
            name: 'Laptop',
            keyStart: 'lody_1234',
            keyPreview: 'lody_1234...',
            note: null,
            source: 'manual',
            createdAt: 1,
            lastRequest: null,
            expiresAt: null,
            enabled: true,
          },
        ],
      };
    });

    const queryClient = createLodyQueryClient();
    const container = document.createElement('div');
    root = createRoot(container);
    const renderCurrent = async () => {
      await act(async () =>
        root!.render(
          <QueryClientProvider client={queryClient}>
            <PlatformContext.Provider value={stubCloudPlatform}>
              <AccountSettingsComponent surface="account" />
            </PlatformContext.Provider>
          </QueryClientProvider>
        )
      );
    };

    await renderCurrent();
    expect(toastError).toHaveBeenCalledTimes(1);

    // Changing locale (`t` function reference) must NOT fire a duplicate error toast.
    mocks.i18n = { t: (key: string) => `zh:${key}` };
    await renderCurrent();
    expect(toastError).toHaveBeenCalledTimes(1);

    // Remounting with the same cached error must NOT fire a duplicate toast while refetching.
    const remountDeferred = Promise.withResolvers<
      { ok: true; records: unknown[] } | { ok: false; error: string }
    >();
    mocks.listWebCliApiKeys.mockImplementationOnce(() => remountDeferred.promise);
    await act(async () => root!.unmount());
    root = createRoot(container);
    await renderCurrent();
    expect(toastError).toHaveBeenCalledTimes(1);

    // Let the remount fetch settle as an error (new failure -> 2nd toast).
    await act(async () => {
      remountDeferred.resolve({ ok: false, error: 'unauthorized' });
      await remountDeferred.promise;
    });
    expect(toastError).toHaveBeenCalledTimes(2);

    // Rotating sessionToken (non-null -> different non-null) while isError triggers refetch and recovers.
    mocks.session.rawData = { session: { token: 'token-fresh' } };
    await renderCurrent();
    expect(mocks.cliApiKeysSnapshots.at(-1)).toMatchObject([{ id: 'key-1', name: 'Laptop' }]);
    expect(toastError).toHaveBeenCalledTimes(2);
  });

  it('retries CLI API keys when sessionToken rotates while an expired-token fetch is in flight', async () => {
    vi.stubEnv('VITE_CONVEX_SITE_URL', 'https://auth.example.test');
    vi.spyOn(toast, 'error').mockImplementation(() => '');
    const inflightExpired = Promise.withResolvers<
      { ok: true; records: unknown[] } | { ok: false; error: string }
    >();
    mocks.session.rawData = { session: { token: 'token-expired-1' } };
    mocks.listWebCliApiKeys.mockImplementation(async ({ sessionToken }) => {
      if (sessionToken === 'token-expired-1') {
        return await inflightExpired.promise;
      }
      return {
        ok: true,
        records: [
          {
            id: 'key-recovered',
            name: 'Recovered',
            keyStart: 'lody_9999',
            keyPreview: 'lody_9999...',
            note: null,
            source: 'manual',
            createdAt: 2,
            lastRequest: null,
            expiresAt: null,
            enabled: true,
          },
        ],
      };
    });

    const queryClient = createLodyQueryClient();
    const container = document.createElement('div');
    root = createRoot(container);
    const renderCurrent = async () => {
      await act(async () =>
        root!.render(
          <QueryClientProvider client={queryClient}>
            <PlatformContext.Provider value={stubCloudPlatform}>
              <AccountSettingsComponent surface="account" />
            </PlatformContext.Provider>
          </QueryClientProvider>
        )
      );
    };

    await renderCurrent();
    // Rotate token while the expired-token request is still pending.
    mocks.session.rawData = { session: { token: 'token-fresh-2' } };
    await renderCurrent();

    // Now the stale request rejects; the hook must detect the rotated token and refetch.
    await act(async () => {
      inflightExpired.resolve({ ok: false, error: 'unauthorized' });
      await inflightExpired.promise;
    });

    expect(mocks.cliApiKeysSnapshots.at(-1)).toMatchObject([
      { id: 'key-recovered', name: 'Recovered' },
    ]);
  });
});
