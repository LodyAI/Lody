// @vitest-environment jsdom
import { unexpectedE2eeWorkspaceOperation } from './fixtures/e2ee-workspaces';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Provider, createStore, type Store } from 'jotai';
import { PlatformContext } from '@lody/platform/react';
import { useE2eeWorkspaceRemoval } from '../src/components/pages/e2ee-workspace-removal';
import { TEST_CLOUD_PLATFORM } from './test-platform';
import { getCachedWorkspaceId } from '../src/lib/local-storage-cache';
import { readPreferredWorkspaceSlug, writePreferredWorkspaceSlug } from '../src/lib/workspace';
import { resolveOptimisticWorkspaceRouteGuard } from '../src/lib/workspace-route-guard';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  editSessionRunConfigDraftAtom,
  registerSessionRunConfigDraftLeaseAtom,
  sessionRunConfigDraftsAtom,
  setSessionRunConfigDraftAccountAtom,
} from '../src/atoms/session-run-config-drafts';

vi.mock('@/lib/auth-bootstrap', () => ({
  readAuthBootstrapSnapshot: () => null,
  readBootstrappedCurrentUser: () => null,
  readStoredAuthToken: () => null,
}));

const organizationMocks = vi.hoisted(() => ({
  authClient: null as unknown,
  encryptedWorkspaces: [] as unknown[] | undefined,
  directoryError: null as Error | null,
  refetchActiveOrganization: vi.fn(),
  refetchOrganizations: vi.fn(),
  setActive: vi.fn(),
  deleteOrganization: vi.fn(),
  deleteEncrypted: vi.fn(),
  query: vi.fn(),
  leaveOrganization: vi.fn(),
}));

vi.mock('../src/providers/cloud-platform-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/providers/cloud-platform-api')>()),
  useCloudPlatformClient: () => ({ query: organizationMocks.query }),
  useOptionalCloudPlatformQuery: () => ({
    data: organizationMocks.encryptedWorkspaces,
    error: organizationMocks.directoryError,
  }),
}));

vi.mock('../src/providers/convex-provider', () => ({
  useAuthClient: () => organizationMocks.authClient,
}));

vi.mock('../src/lib/app-platform', () => ({
  isLocalAppPlatform: () => false,
}));

const { StableSessionContext } = await import('../src/hooks/useStableSession');
const { useOrganization } = await import('../src/hooks/useOrganization');
const { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } =
  await import('../src/atoms/workspace-context');
type OrganizationState = ReturnType<typeof useOrganization>;
let latestOrganizationState: OrganizationState | null = null;
let latestGlobalState: OrganizationState | null = null;
let latestRemoval: ReturnType<typeof useE2eeWorkspaceRemoval>;
function GlobalOrganizationProbe() {
  latestRemoval = useE2eeWorkspaceRemoval();
  latestGlobalState = useOrganization();
  return null;
}

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type TestOrganization = {
  id: string;
  slug: string;
  name: string;
  logo: null;
  members?: Array<{ userId: string; role: string }> | null;
};

function createOrganization(id: string, slug: string, name: string): TestOrganization {
  return {
    id,
    slug,
    name,
    logo: null,
    members: [{ userId: 'user-1', role: 'owner' }],
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function editRunConfigDraft(store: Store, workspaceId: string, accountId = 'user-1') {
  store.set(setSessionRunConfigDraftAccountAtom, accountId);
  const lease = store.set(registerSessionRunConfigDraftLeaseAtom, {
    accountId,
    workspaceId,
    sessionId: 'session-1',
    targetKey: 'codex',
  });
  store.set(editSessionRunConfigDraftAtom, {
    lease,
    edit: { type: 'config', configId: 'fast', value: false },
  });
  return lease;
}

function OrganizationProbe({ targetSlug }: { targetSlug: string }) {
  latestOrganizationState = useOrganization({ targetSlug });
  return null;
}

const testPlatform = {
  ...TEST_CLOUD_PLATFORM,
  e2eeWorkspaces: {
    create: unexpectedE2eeWorkspaceOperation,
    describe: unexpectedE2eeWorkspaceOperation,
    history: unexpectedE2eeWorkspaceOperation,
    deleteWorkspace: organizationMocks.deleteEncrypted,
  },
};

function TestApp({
  targetSlug,
  renderVersion,
  store,
  includeGlobal = false,
  remountTarget = false,
  sessionOverrides,
}: {
  remountTarget?: boolean;
  includeGlobal?: boolean;
  targetSlug: string;
  renderVersion: number;
  store: Store;
  sessionOverrides?: Partial<{
    isOptimistic: boolean;
    isPending: boolean;
    isRetrying: boolean;
    error: Error | null;
  }>;
}) {
  void renderVersion;

  return createElement(
    PlatformContext.Provider,
    { value: testPlatform },
    createElement(
      Provider,
      { store },
      createElement(
        StableSessionContext.Provider,
        {
          value: {
            data: { user: { id: 'user-1' } },
            rawData: { user: { id: 'user-1' } },
            bootstrapSnapshot: null,
            hasLocalToken: false,
            hasRawUser: true,
            isOptimistic: sessionOverrides?.isOptimistic ?? false,
            isPending: sessionOverrides?.isPending ?? false,
            isRetrying: sessionOverrides?.isRetrying ?? false,
            error: sessionOverrides?.error ?? null,
            confirmedUnauthenticated: false,
          },
        },
        createElement(OrganizationProbe, {
          targetSlug,
          key: remountTarget ? `first:${targetSlug}` : 'first',
        }),
        createElement(OrganizationProbe, {
          targetSlug,
          key: remountTarget ? `second:${targetSlug}` : 'second',
        }),
        includeGlobal ? createElement(GlobalOrganizationProbe) : null
      )
    )
  );
}

describe('useOrganization setActive dedupe', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;
  let activeOrganization: TestOrganization;
  let store: Store;
  let listVersion = 0;

  beforeEach(() => {
    organizationMocks.encryptedWorkspaces = [];
    organizationMocks.directoryError = null;
    latestOrganizationState = null;
    latestGlobalState = null;
    listVersion = 0;
    activeOrganization = createOrganization('workspace-old', 'old-workspace', 'Old Workspace');
    store = createStore();
    organizationMocks.refetchActiveOrganization.mockReset();
    organizationMocks.refetchOrganizations.mockReset();
    organizationMocks.setActive.mockReset();
    organizationMocks.deleteOrganization.mockReset();
    organizationMocks.leaveOrganization.mockReset();
    organizationMocks.setActive.mockResolvedValue({
      data: createOrganization('workspace-target', 'target-workspace', 'Target Workspace'),
      error: null,
    });
    organizationMocks.authClient = {
      useListOrganizations: () => ({
        data: [
          createOrganization(
            'workspace-target',
            'target-workspace',
            `Target Workspace ${listVersion}`
          ),
          createOrganization('workspace-old', 'old-workspace', `Old Workspace ${listVersion}`),
          createOrganization('workspace-new', 'workspace-new', `New Workspace ${listVersion}`),
        ],
        isPending: false,
        error: null,
        refetch: organizationMocks.refetchOrganizations,
      }),
      useActiveOrganization: () => ({
        data: activeOrganization,
        isPending: false,
        error: null,
        refetch: organizationMocks.refetchActiveOrganization,
      }),
      organization: {
        setActive: organizationMocks.setActive,
        list: async () => ({ data: [activeOrganization], error: null }),
        delete: organizationMocks.deleteOrganization,
        leave: organizationMocks.leaveOrganization,
      },
    };
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
    }
    root = undefined;
    container?.remove();
    container = undefined;
    vi.clearAllMocks();
  });

  async function render(
    targetSlug: string,
    renderVersion: number,
    includeGlobal = false,
    remountTarget = false
  ): Promise<void> {
    if (!container) {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    }

    await act(async () => {
      root?.render(
        createElement(TestApp, { targetSlug, renderVersion, store, includeGlobal, remountTarget })
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
  }

  it('keeps a newly joined encrypted deep link pending instead of redirecting to an existing workspace', async () => {
    const workspaceName = 'cipher-team';
    organizationMocks.encryptedWorkspaces = undefined;
    await render(workspaceName, 0);
    const { activeOrganization, error, organizations, organizationsLoading } =
      latestOrganizationState!;
    expect(
      resolveOptimisticWorkspaceRouteGuard({
        workspaceName,
        organizations,
        activeOrganization,
        error,
      })
    ).not.toBe('redirect');
    expect(organizationsLoading).toBe(true);
    expect(organizations).toBeUndefined();

    organizationMocks.encryptedWorkspaces = [
      {
        id: 'encrypted',
        name: 'Cipher Team',
        slug: workspaceName,
        contentMode: 'e2ee',
        contentModeVersion: 1,
        cryptoOrgId: '11'.repeat(32),
        genesisHash: '11'.repeat(32),
        role: 'member',
        members: [
          {
            id: 'member-key',
            userId: 'user-1',
            role: 'member',
            user: { id: 'user-1', name: 'Synthetic Member', email: 'member@synthetic.test' },
          },
        ],
      },
    ];
    await render(workspaceName, 1);
    expect(latestOrganizationState!.organizationsLoading).toBe(false);
    expect(latestOrganizationState!.activeOrganization).toMatchObject({
      id: 'encrypted',
      members: [{ userId: 'user-1', role: 'member' }],
    });
    expect(
      latestOrganizationState!.organizations?.some((workspace) => workspace.id === 'encrypted')
    ).toBe(true);
    expect(latestOrganizationState!.role).toBe('member');
    expect(store.get(currentWorkspaceIdAtom)).toBe('encrypted');
    expect(organizationMocks.setActive).not.toHaveBeenCalled();
  });
  it('returns global selection to a remounted ordinary URL even if the optional directory fails', async () => {
    organizationMocks.encryptedWorkspaces = [
      {
        id: 'encrypted',
        name: 'Cipher Team',
        slug: 'cipher-team',
        contentMode: 'e2ee',
        contentModeVersion: 1,
        cryptoOrgId: '11'.repeat(32),
        genesisHash: '11'.repeat(32),
        role: 'member',
        members: [
          {
            id: 'member-key',
            userId: 'user-1',
            role: 'member',
            user: { id: 'user-1', name: 'Synthetic Member', email: 'member@synthetic.test' },
          },
        ],
      },
    ];
    await render('cipher-team', 0, true, true);
    expect(latestGlobalState!.activeOrganization?.id).toBe('encrypted');
    organizationMocks.encryptedWorkspaces = undefined;
    organizationMocks.directoryError = new Error('directory unavailable');
    await render('old-workspace', 1, true, true);
    expect(latestOrganizationState!.activeOrganization?.id).toBe('workspace-old');
    expect(latestGlobalState!.activeOrganization?.id).toBe('workspace-old');
    expect(latestOrganizationState!.error).toBeNull();
    expect(store.get(currentWorkspaceIdAtom)).toBe('workspace-old');
  });
  it('isolates an unavailable encrypted directory from a healthy ordinary workspace and fails closed for an unknown encrypted target', async () => {
    organizationMocks.encryptedWorkspaces = undefined;
    await render('old-workspace', 0, true);
    expect(latestOrganizationState!.organizationsLoading).toBe(false);
    expect(latestGlobalState!.organizationsLoading).toBe(false);
    expect(latestOrganizationState!.encryptedDirectoryPending).toBe(true);
    organizationMocks.directoryError = new Error('directory unavailable');
    await render('old-workspace', 1, true);
    expect(latestOrganizationState!.activeOrganization?.id).toBe('workspace-old');
    expect(latestOrganizationState!.error).toBeNull();
    // A failed directory still may hide encrypted workspaces, so the list stays incomplete.
    expect(latestOrganizationState!.encryptedDirectoryPending).toBe(true);
    await render('unknown-encrypted', 2, true);
    expect(latestOrganizationState!.activeOrganization).toBeNull();
    expect(latestOrganizationState!.organizationsError?.message).toContain(
      'Encrypted membership directory'
    );
  });

  it.each([undefined, null])(
    'gates incomplete membership (%s) and recovers after refetch',
    async (members) => {
      await render('old-workspace', 0);
      expect(latestOrganizationState!.hasAdminPermission).toBe(true);

      activeOrganization = { ...activeOrganization, members };
      await render('old-workspace', 1);

      expect(latestOrganizationState!.activeOrganization).toBeNull();
      expect(latestOrganizationState!.role).toBeUndefined();
      expect(latestOrganizationState!.hasAdminPermission).toBe(false);
      expect(latestOrganizationState!.error?.message).toContain('Incomplete organization response');
      expect(organizationMocks.setActive).not.toHaveBeenCalled();

      organizationMocks.refetchActiveOrganization.mockImplementationOnce(() => {
        activeOrganization = createOrganization('workspace-old', 'old-workspace', 'Old Workspace');
      });
      await act(async () => {
        await latestOrganizationState!.refetchActiveOrganization();
      });
      await render('old-workspace', 2);

      expect(latestOrganizationState!.activeOrganization?.id).toBe('workspace-old');
      expect(latestOrganizationState!.role).toBe('owner');
      expect(latestOrganizationState!.hasAdminPermission).toBe(true);
      expect(latestOrganizationState!.error).toBeNull();
    }
  );

  it('can switch away from a previous organization with incomplete membership', async () => {
    activeOrganization = { ...activeOrganization, members: undefined };
    await render('workspace-new', 0);

    expect(latestOrganizationState!.activeOrganization).toBeNull();
    expect(latestOrganizationState!.hasAdminPermission).toBe(false);
    expect(latestOrganizationState!.error).toBeNull();
    expect(organizationMocks.setActive).toHaveBeenCalledWith({ organizationId: 'workspace-new' });

    activeOrganization = createOrganization('workspace-new', 'workspace-new', 'New Workspace');
    await render('workspace-new', 1);
    expect(latestOrganizationState!.activeOrganization?.id).toBe('workspace-new');
    expect(latestOrganizationState!.role).toBe('owner');
  });

  it('reconciles a lost-access deletion against the encrypted directory after a lost reply', async () => {
    await render('old-workspace', 0, true);
    organizationMocks.deleteEncrypted.mockRejectedValueOnce(new Error('lost reply'));
    await act(async () => {
      await expect(latestRemoval!.submit('delete', 'successor-workspace')).rejects.toThrow(
        'lost reply'
      );
    });
    expect(organizationMocks.deleteEncrypted).toHaveBeenCalledWith({
      workspaceId: 'successor-workspace',
    });
    expect(organizationMocks.deleteOrganization).not.toHaveBeenCalled();
    organizationMocks.query.mockImplementationOnce(async (operation) => {
      expect(operation.name).toBe('e2eeMembers:workspaces');
      return [{ id: 'successor-workspace' }];
    });
    await expect(latestRemoval!.listed('successor-workspace')).resolves.toBe(true);
    organizationMocks.query.mockRejectedValueOnce(new Error('offline'));
    await expect(latestRemoval!.listed('successor-workspace')).resolves.toBeNull();
    organizationMocks.query.mockResolvedValueOnce([]);
    await expect(latestRemoval!.listed('successor-workspace')).resolves.toBe(false);
  });

  it('deletes a successor Owner workspace, clears its selection and caches, and activates the fallback', async () => {
    const workspace = {
      ...createOrganization('cipher-id', 'cipher-team', 'Cipher Team'),
      contentMode: 'e2ee',
      role: 'owner',
    };
    organizationMocks.encryptedWorkspaces = [workspace];
    const removedDraft = editRunConfigDraft(store, workspace.id);
    await render(workspace.slug, 0, true);
    expect(latestGlobalState!.activeOrganization?.id).toBe(workspace.id);
    writePreferredWorkspaceSlug(workspace.slug);
    expect(getCachedWorkspaceId(workspace.slug)).toBe(workspace.id);
    organizationMocks.deleteEncrypted.mockImplementationOnce(async ({ workspaceId }) => {
      expect(workspaceId).toBe(workspace.id);
      return { workspaceId, deleted: true };
    });
    organizationMocks.setActive.mockImplementationOnce(async ({ organizationId }) => {
      activeOrganization = createOrganization(organizationId, 'target-workspace', 'Fallback');
      return { data: activeOrganization, error: null };
    });
    await act(async () => {
      await latestGlobalState!.deleteOrganization(workspace.id);
    });
    expect(organizationMocks.deleteOrganization).not.toHaveBeenCalled();
    expect(latestGlobalState!.organizations?.map((org) => org.id)).not.toContain(workspace.id);
    expect(removedDraft.active).toBe(false);
    expect(getCachedWorkspaceId(workspace.slug)).toBeNull();
    expect(readPreferredWorkspaceSlug()).toBeNull();
    expect(store.get(currentWorkspaceIdAtom)).toBe('workspace-target');
    expect(latestGlobalState!.activeOrganization?.id).toBe('workspace-target');
    // A stale directory response must not revive the previous global selection.
    organizationMocks.encryptedWorkspaces = [workspace];
    await render('', 1, true);
    expect(latestGlobalState!.activeOrganization?.id).toBe('workspace-target');
  });

  it('publishes the fallback after delete success when no newer writer intervenes', async () => {
    const removed = editRunConfigDraft(store, 'workspace-old');
    editRunConfigDraft(store, 'workspace-target');
    organizationMocks.deleteOrganization.mockResolvedValueOnce({
      data: { id: 'workspace-old' },
      error: null,
    });
    await render('old-workspace', 0);

    await act(async () => {
      await latestOrganizationState!.deleteOrganization('workspace-old');
    });

    expect(organizationMocks.deleteOrganization).toHaveBeenCalledWith({
      organizationId: 'workspace-old',
    });
    expect(organizationMocks.deleteEncrypted).not.toHaveBeenCalled();
    expect(store.get(currentWorkspaceSlugAtom)).toBe('target-workspace');
    expect(store.get(currentWorkspaceIdAtom)).toBe('workspace-target');
    expect(
      [...store.get(sessionRunConfigDraftsAtom).values()].map(({ scope }) => scope.workspaceId)
    ).toEqual(['workspace-target']);
    expect(removed.active).toBe(false);
  });

  it('rolls back after leave failure when no newer writer intervenes', async () => {
    const lease = editRunConfigDraft(store, 'workspace-old');
    const drafts = store.get(sessionRunConfigDraftsAtom);
    organizationMocks.leaveOrganization.mockResolvedValueOnce({
      data: null,
      error: { message: 'leave failed' },
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await render('old-workspace', 0);

    await act(async () => {
      await latestOrganizationState!.leaveOrganization('workspace-old').catch(() => undefined);
    });

    expect(store.get(currentWorkspaceSlugAtom)).toBe('old-workspace');
    expect(store.get(currentWorkspaceIdAtom)).toBe('workspace-old');
    expect(store.get(sessionRunConfigDraftsAtom)).toBe(drafts);
    expect(lease.active).toBe(true);
  });

  it('does not switch Better Auth or replace identity when delete resolves after navigation', async () => {
    const deferredDelete = createDeferred<{ data: { id: string } | null; error: null }>();
    organizationMocks.deleteOrganization.mockReturnValueOnce(deferredDelete.promise);
    await render('old-workspace', 0);

    let mutation!: Promise<unknown>;
    await act(async () => {
      mutation = latestOrganizationState!.deleteOrganization('workspace-old');
      await Promise.resolve();
    });
    activeOrganization = createOrganization('workspace-new', 'workspace-new', 'New Workspace');
    await render('workspace-new', 1);
    deferredDelete.resolve({ data: { id: 'workspace-old' }, error: null });
    await act(async () => {
      await mutation;
    });

    expect(store.get(currentWorkspaceSlugAtom)).toBe('workspace-new');
    expect(store.get(currentWorkspaceIdAtom)).toBe('workspace-new');
    expect(organizationMocks.setActive).not.toHaveBeenCalledWith({
      organizationId: 'workspace-target',
    });
  });

  it('restores the newer Better Auth target when navigation overtakes an in-flight fallback', async () => {
    const deferredFallback = createDeferred<{
      data: TestOrganization;
      error: null;
    }>();
    organizationMocks.deleteOrganization.mockResolvedValueOnce({
      data: { id: 'workspace-old' },
      error: null,
    });
    await render('old-workspace', 0);

    // Ensure the module-level setActive dedupe does not retain the fallback id
    // from an earlier test.
    await act(async () => {
      await latestOrganizationState!.activateOrganization('workspace-reset');
    });
    organizationMocks.setActive.mockClear();

    let authWorkspaceId = 'workspace-old';
    organizationMocks.setActive.mockImplementation(
      async ({ organizationId }: { organizationId: string }) => {
        if (organizationId === 'workspace-target') {
          const response = await deferredFallback.promise;
          authWorkspaceId = organizationId;
          return response;
        }
        authWorkspaceId = organizationId;
        return {
          data: createOrganization(organizationId, organizationId, organizationId),
          error: null,
        };
      }
    );

    let mutation!: Promise<unknown>;
    await act(async () => {
      mutation = latestOrganizationState!.deleteOrganization('workspace-old');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(organizationMocks.setActive).toHaveBeenCalledWith({
      organizationId: 'workspace-target',
    });

    activeOrganization = createOrganization('workspace-new', 'workspace-new', 'New Workspace');
    await render('workspace-new', 1);
    deferredFallback.resolve({
      data: createOrganization('workspace-target', 'target-workspace', 'Target Workspace'),
      error: null,
    });
    await act(async () => {
      await mutation;
    });

    expect(organizationMocks.setActive).toHaveBeenLastCalledWith({
      organizationId: 'workspace-new',
    });
    expect(authWorkspaceId).toBe('workspace-new');
    expect(store.get(currentWorkspaceSlugAtom)).toBe('workspace-new');
    expect(store.get(currentWorkspaceIdAtom)).toBe('workspace-new');
  });

  it.each(['delete', 'leave'] as const)(
    'retries the newer route after a %s fallback wins and its first restoration fails',
    async (operation) => {
      const deferredFallback = createDeferred<{
        data: TestOrganization;
        error: null;
      }>();
      organizationMocks[
        operation === 'delete' ? 'deleteOrganization' : 'leaveOrganization'
      ].mockResolvedValueOnce({
        data: { id: 'workspace-old' },
        error: null,
      });
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await render('old-workspace', 0);

      // Clear module-level setActive dedupe state left by an earlier test.
      await act(async () => {
        await latestOrganizationState!.activateOrganization('workspace-reset');
      });
      organizationMocks.setActive.mockClear();

      let newerTargetAttempts = 0;
      organizationMocks.setActive.mockImplementation(
        async ({ organizationId }: { organizationId: string }) => {
          if (organizationId === 'workspace-target') {
            const response = await deferredFallback.promise;
            activeOrganization = createOrganization(
              'workspace-target',
              'target-workspace',
              'Target Workspace'
            );
            return response;
          }
          if (organizationId === 'workspace-new') {
            newerTargetAttempts += 1;
            if (newerTargetAttempts === 1) {
              return { data: null, error: { message: 'temporary switch failure' } };
            }
            activeOrganization = createOrganization(
              'workspace-new',
              'workspace-new',
              'New Workspace'
            );
          }
          return {
            data: createOrganization(organizationId, organizationId, organizationId),
            error: null,
          };
        }
      );

      let mutation!: Promise<unknown>;
      await act(async () => {
        mutation =
          operation === 'delete'
            ? latestOrganizationState!.deleteOrganization('workspace-old')
            : latestOrganizationState!.leaveOrganization('workspace-old');
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(organizationMocks.setActive).toHaveBeenCalledWith({
        organizationId: 'workspace-target',
      });

      activeOrganization = createOrganization('workspace-new', 'workspace-new', 'New Workspace');
      await render('workspace-new', 1);
      deferredFallback.resolve({
        data: createOrganization('workspace-target', 'target-workspace', 'Target Workspace'),
        error: null,
      });
      await act(async () => {
        await mutation;
      });

      expect(newerTargetAttempts).toBe(2);
      expect(organizationMocks.refetchActiveOrganization).toHaveBeenCalled();
      expect(organizationMocks.setActive).toHaveBeenLastCalledWith({
        organizationId: 'workspace-new',
      });
      expect(store.get(currentWorkspaceSlugAtom)).toBe('workspace-new');
      expect(store.get(currentWorkspaceIdAtom)).toBe('workspace-new');

      // Once the current route has restored its target, another settled render
      // must not issue a third switch.
      await render('workspace-new', 2);

      expect(newerTargetAttempts).toBe(2);
      expect(organizationMocks.setActive).toHaveBeenLastCalledWith({
        organizationId: 'workspace-new',
      });
      expect(store.get(currentWorkspaceSlugAtom)).toBe('workspace-new');
      expect(store.get(currentWorkspaceIdAtom)).toBe('workspace-new');
    }
  );

  it('keeps a newer navigation identity when leave failure publishes a late rollback', async () => {
    const deferredLeave = createDeferred<{
      data: null;
      error: { message: string };
    }>();
    organizationMocks.leaveOrganization.mockReturnValueOnce(deferredLeave.promise);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await render('old-workspace', 0);

    let mutation!: Promise<unknown>;
    await act(async () => {
      mutation = latestOrganizationState!.leaveOrganization('workspace-old');
      await Promise.resolve();
    });
    activeOrganization = createOrganization('workspace-new', 'workspace-new', 'New Workspace');
    await render('workspace-new', 1);
    deferredLeave.resolve({ data: null, error: { message: 'leave failed' } });
    await act(async () => {
      await mutation.catch(() => undefined);
    });

    expect(store.get(currentWorkspaceSlugAtom)).toBe('workspace-new');
    expect(store.get(currentWorkspaceIdAtom)).toBe('workspace-new');
  });
});

describe('useOrganization list recovery', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;
  let networkUp: boolean;
  let list: { data: TestOrganization[] | null; error: Error | null };

  beforeEach(() => {
    vi.useFakeTimers();
    organizationMocks.encryptedWorkspaces = [];
    latestOrganizationState = null;
    networkUp = false;
    list = { data: null, error: new Error('Failed to fetch') };
    organizationMocks.refetchOrganizations.mockReset();
    organizationMocks.refetchOrganizations.mockImplementation(async () => {
      list = networkUp
        ? {
            data: [createOrganization('workspace-target', 'target-workspace', 'Target')],
            error: null,
          }
        : { data: null, error: new Error('Failed to fetch') };
    });
    const target = createOrganization('workspace-target', 'target-workspace', 'Target');
    organizationMocks.authClient = {
      useListOrganizations: () => ({
        data: list.data,
        isPending: false,
        error: list.error,
        refetch: organizationMocks.refetchOrganizations,
      }),
      useActiveOrganization: () => ({
        data: target,
        isPending: false,
        error: null,
        refetch: organizationMocks.refetchActiveOrganization,
      }),
      organization: { setActive: organizationMocks.setActive },
    };
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
    }
    root = undefined;
    container?.remove();
    container = undefined;
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  async function renderApp(): Promise<void> {
    if (!container) {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    }
    await act(async () => {
      root?.render(
        createElement(TestApp, {
          targetSlug: 'target-workspace',
          renderVersion: 0,
          store: createStore(),
        })
      );
    });
  }

  /** Let scheduled retries fire, then re-render so the hook reads the new list. */
  async function advance(ms: number): Promise<void> {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
    await renderApp();
  }

  it('loads the list once the network returns after the retry burst was spent', async () => {
    await renderApp();
    for (let i = 0; i < 8; i += 1) await advance(5_000);
    expect(latestOrganizationState?.organizations).toBeUndefined();
    expect(latestOrganizationState?.error).not.toBeNull();

    networkUp = true;
    await act(async () => {
      window.dispatchEvent(new Event('online'));
    });
    await advance(5_000);
    await advance(0);

    expect(latestOrganizationState?.organizations?.map((org) => org.slug)).toEqual([
      'target-workspace',
    ]);
    expect(latestOrganizationState?.error).toBeNull();
  });

  it('keeps loading through a first-login active-organization failure until the list resolves', async () => {
    const workspace = createOrganization('workspace-first-login', 'target-workspace', 'Target');
    // Answered before the new session settled; Better Auth only refetches it on setActive.
    let active: { data: TestOrganization | null; error: Error | null } = {
      data: null,
      error: new Error('Unauthorized'),
    };
    organizationMocks.refetchOrganizations.mockImplementation(async () => {
      list = networkUp ? { data: [workspace], error: null } : list;
    });
    organizationMocks.setActive.mockImplementation(async () => {
      active = { data: workspace, error: null };
      return { data: workspace, error: null };
    });
    organizationMocks.authClient = {
      ...(organizationMocks.authClient as object),
      useActiveOrganization: () => ({
        data: active.data,
        isPending: false,
        error: active.error,
        refetch: organizationMocks.refetchActiveOrganization,
      }),
    };

    await renderApp();
    await advance(400);
    expect(latestOrganizationState?.organizationsLoading).toBe(true);
    expect(latestOrganizationState?.error).toBeNull();

    networkUp = true;
    await advance(5_000);
    await advance(0);

    expect(latestOrganizationState?.organizations?.map((org) => org.slug)).toEqual([
      'target-workspace',
    ]);
    expect(latestOrganizationState?.activeOrganization?.id).toBe('workspace-first-login');
    expect(latestOrganizationState?.error).toBeNull();
  });

  it('waits for an in-flight null-data refetch without burning retries into a transient error', async () => {
    const workspace = createOrganization('workspace-in-flight', 'target-workspace', 'Target');
    let state: {
      data: TestOrganization[] | null;
      isPending: boolean;
      isRefetching: boolean;
      error: Error | null;
    } = {
      data: null,
      isPending: false,
      isRefetching: true,
      error: null,
    };
    organizationMocks.authClient = {
      ...(organizationMocks.authClient as object),
      useListOrganizations: () => ({
        ...state,
        refetch: organizationMocks.refetchOrganizations,
      }),
    };

    await renderApp();
    for (let i = 0; i < 8; i += 1) await advance(50);

    expect(latestOrganizationState?.organizationsLoading).toBe(true);
    expect(latestOrganizationState?.organizations).toBeUndefined();
    expect(latestOrganizationState?.organizationsError).toBeNull();
    expect(latestOrganizationState?.error).toBeNull();

    state = { data: [workspace], isPending: false, isRefetching: false, error: null };
    await renderApp();
    expect(latestOrganizationState?.organizationsLoading).toBe(false);
    expect(latestOrganizationState?.organizations?.map((org) => org.id)).toEqual([
      'workspace-in-flight',
    ]);
    expect(latestOrganizationState?.error).toBeNull();

    // Background refetch after data is loaded must not clear organizations back to undefined.
    state = { data: [workspace], isPending: false, isRefetching: true, error: null };
    await renderApp();
    expect(latestOrganizationState?.organizations?.map((org) => org.id)).toEqual([
      'workspace-in-flight',
    ]);
  });

  it('keeps loading during an optimistic or pending session without burning retries, and preserves loaded lists during session retry', async () => {
    const workspace = createOrganization('workspace-ready', 'target-workspace', 'Target');
    let data: TestOrganization[] | null = null;
    let sessionOverrides: {
      isOptimistic?: boolean;
      isPending?: boolean;
      isRetrying?: boolean;
    } = { isOptimistic: true };
    organizationMocks.authClient = {
      ...(organizationMocks.authClient as object),
      useListOrganizations: () => ({
        data,
        isPending: false,
        isRefetching: false,
        error: null,
        refetch: organizationMocks.refetchOrganizations,
      }),
    };

    const renderWithSession = async () => {
      if (!container) {
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
      }
      await act(async () => {
        root?.render(
          createElement(TestApp, {
            targetSlug: 'target-workspace',
            renderVersion: 0,
            store: createStore(),
            sessionOverrides,
          })
        );
      });
    };

    await renderWithSession();
    for (let i = 0; i < 8; i += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      await renderWithSession();
    }
    expect(latestOrganizationState?.organizationsLoading).toBe(true);
    expect(latestOrganizationState?.organizationsError).toBeNull();
    expect(latestOrganizationState?.error).toBeNull();

    data = [workspace];
    sessionOverrides = { isRetrying: true };
    await renderWithSession();
    expect(latestOrganizationState?.organizations?.map((org) => org.id)).toEqual([
      'workspace-ready',
    ]);
  });

  it('surfaces organizationsError when an optimistic session settles with a terminal sessionError', async () => {
    const workspace = createOrganization('workspace-recovered', 'target-workspace', 'Target');
    let data: TestOrganization[] | null = null;
    let listError: Error | null = new Error('503 Service Unavailable');
    let sessionOverrides: {
      isOptimistic?: boolean;
      error?: Error | null;
    } = { isOptimistic: true, error: new Error('503 Service Unavailable') };
    const store = createStore();
    organizationMocks.authClient = {
      ...(organizationMocks.authClient as object),
      useListOrganizations: () => ({
        data,
        isPending: false,
        isRefetching: false,
        error: listError,
        refetch: organizationMocks.refetchOrganizations,
      }),
    };

    const renderWithSession = async () => {
      if (!container) {
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
      }
      await act(async () => {
        root?.render(
          createElement(TestApp, {
            targetSlug: 'target-workspace',
            renderVersion: 0,
            store,
            sessionOverrides,
          })
        );
      });
    };

    await renderWithSession();
    for (let i = 0; i < 6; i += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      await renderWithSession();
    }

    expect(latestOrganizationState?.organizationsLoading).toBe(false);
    expect(latestOrganizationState?.organizationsError).toBeInstanceOf(Error);
    expect(latestOrganizationState?.organizationsError?.message).toBe('503 Service Unavailable');

    // Coming back online triggers the recovery listener and resolves the list.
    data = [workspace];
    listError = null;
    sessionOverrides = { isOptimistic: false, error: null };
    await act(async () => {
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(5_000);
    });
    await renderWithSession();
    expect(latestOrganizationState?.organizations?.map((org) => org.id)).toEqual([
      'workspace-recovered',
    ]);
    expect(latestOrganizationState?.organizationsError).toBeNull();
  });

  it('prevents a slow ordinary workspace switch from clobbering a newer encrypted workspace selection', async () => {
    const ordinaryB = createOrganization('ordinary-b', 'ordinary-b', 'Ordinary B');
    const encryptedA = {
      id: 'encrypted-a',
      name: 'Encrypted A',
      slug: 'encrypted-a',
      contentMode: 'e2ee' as const,
      contentModeVersion: 1 as const,
      cryptoOrgId: '11'.repeat(32),
      genesisHash: '11'.repeat(32),
      role: 'owner',
      members: [
        {
          id: 'm1',
          userId: 'user-1',
          role: 'owner',
          user: { id: 'user-1', name: 'User', email: 'user@example.com' },
        },
      ],
    };
    let resolveOrdinarySwitch!: (value: { data: TestOrganization; error: null }) => void;
    const ordinarySwitchPromise = new Promise<{ data: TestOrganization; error: null }>(
      (resolve) => {
        resolveOrdinarySwitch = resolve;
      }
    );
    organizationMocks.encryptedWorkspaces = [encryptedA];
    organizationMocks.setActive.mockImplementation(() => ordinarySwitchPromise);
    organizationMocks.authClient = {
      ...(organizationMocks.authClient as object),
      useListOrganizations: () => ({
        data: [ordinaryB],
        isPending: false,
        error: null,
        refetch: organizationMocks.refetchOrganizations,
      }),
      useActiveOrganization: () => ({
        data: null,
        isPending: false,
        error: null,
        refetch: organizationMocks.refetchActiveOrganization,
      }),
    };

    const raceStore = createStore();
    await act(async () => {
      if (!container) {
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
      }
      root?.render(createElement(TestApp, { targetSlug: '', renderVersion: 0, store: raceStore }));
    });
    // Start switching to ordinary B (in-flight async), then immediately switch to encrypted A.
    const ordinarySwitch = latestOrganizationState!.activateOrganization('ordinary-b');
    await act(async () => {
      await latestOrganizationState!.activateOrganization('encrypted-a');
    });
    expect(latestOrganizationState?.activeOrganization?.id).toBe('encrypted-a');

    // Now the stale ordinary B switch resolves; it must NOT clear the encrypted A selection.
    await act(async () => {
      resolveOrdinarySwitch({ data: ordinaryB, error: null });
      await ordinarySwitch;
    });
    expect(latestOrganizationState?.activeOrganization?.id).toBe('encrypted-a');
  });

  it('ignores null entries in ordinary and encrypted organization lists without throwing', async () => {
    const ordinaryA = createOrganization('ordinary-a', 'ordinary-a', 'Ordinary A');
    organizationMocks.encryptedWorkspaces = [null];
    organizationMocks.authClient = {
      ...(organizationMocks.authClient as object),
      useListOrganizations: () => ({
        data: [null, ordinaryA],
        isPending: false,
        error: null,
        refetch: organizationMocks.refetchOrganizations,
      }),
      useActiveOrganization: () => ({
        data: ordinaryA,
        isPending: false,
        error: null,
        refetch: organizationMocks.refetchActiveOrganization,
      }),
    };

    const store = createStore();
    await act(async () => {
      if (!container) {
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
      }
      root?.render(createElement(TestApp, { targetSlug: 'ordinary-a', renderVersion: 0, store }));
    });
    expect(latestOrganizationState?.organizations?.map((org) => org.id)).toEqual(['ordinary-a']);
  });

  it('drops null and malformed items from organization lists without crashing render', async () => {
    const validOrg = createOrganization('workspace-valid', 'valid-workspace', 'Valid Workspace');
    organizationMocks.authClient = {
      ...(organizationMocks.authClient as object),
      useListOrganizations: () => ({
        data: [null, { slug: 'missing-id' }, validOrg, undefined] as unknown[],
        isPending: false,
        error: null,
        refetch: organizationMocks.refetchOrganizations,
      }),
      useActiveOrganization: () => ({
        data: validOrg,
        isPending: false,
        error: null,
        refetch: organizationMocks.refetchActiveOrganization,
      }),
    };

    const localStore = createStore();
    await act(async () => {
      if (!container) {
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
      }
      root?.render(
        createElement(TestApp, {
          targetSlug: 'valid-workspace',
          renderVersion: 1,
          store: localStore,
        })
      );
    });
    expect(latestOrganizationState?.organizations).toEqual([validOrg]);
    expect(latestOrganizationState?.activeOrganization?.id).toBe('workspace-valid');
    expect(latestOrganizationState?.error).toBeNull();
  });

  it('degrades malformed activeOrganization payloads into an explicit error instead of crashing', async () => {
    const validOrg = createOrganization('workspace-valid', 'valid-workspace', 'Valid Workspace');
    organizationMocks.authClient = {
      ...(organizationMocks.authClient as object),
      useListOrganizations: () => ({
        data: [validOrg],
        isPending: false,
        error: null,
        refetch: organizationMocks.refetchOrganizations,
      }),
      useActiveOrganization: () => ({
        data: { slug: 'broken-without-id' } as unknown,
        isPending: false,
        error: null,
        refetch: organizationMocks.refetchActiveOrganization,
      }),
    };

    const localStore = createStore();
    await act(async () => {
      if (!container) {
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
      }
      root?.render(
        createElement(TestApp, {
          targetSlug: 'valid-workspace',
          renderVersion: 1,
          store: localStore,
        })
      );
    });
    expect(latestOrganizationState?.activeOrganization).toBeNull();
    expect(latestOrganizationState?.error).toBeInstanceOf(Error);
  });
});

describe('runtime external boundary decoding across auth, cloud, and IPC', () => {
  it('preserves verified account id when display name is empty (e.g. Apple Sign-In) and still fails closed without account id', async () => {
    const { safeNormalizeCurrentUserFromSessionUser } = await import('../src/lib/current-user');

    expect(
      safeNormalizeCurrentUserFromSessionUser({
        id: 'user-apple-1',
        email: 'apple.user@privaterelay.appleid.com',
        name: '',
      })
    ).toEqual({
      id: 'user-apple-1',
      email: 'apple.user@privaterelay.appleid.com',
      name: 'User',
      image: undefined,
    });

    expect(
      safeNormalizeCurrentUserFromSessionUser({
        id: 'user-apple-2',
        email: 'member@example.com',
        name: '   ',
      })
    ).toEqual({
      id: 'user-apple-2',
      email: 'member@example.com',
      name: 'User',
      image: undefined,
    });

    expect(
      safeNormalizeCurrentUserFromSessionUser({
        id: '',
        email: 'missing-id@example.com',
        name: 'Has Name',
      })
    ).toBeNull();

    expect(
      safeNormalizeCurrentUserFromSessionUser({
        email: 'no-id@example.com',
        name: 'Has Name',
      })
    ).toBeNull();
  });

  it('filters null organization items and rejects malformed single objects in cloudOperations decoders', async () => {
    const { cloudOperations } = await import('../src/lib/cloud-api-operations');

    const membersDecoded = cloudOperations.workspaceMembers.list.decode!([
      null,
      { userId: 'u-1', name: 'Alice', image: null },
      { userId: '' },
    ]);
    expect(membersDecoded.ok).toBe(true);
    if (membersDecoded.ok) {
      expect(membersDecoded.data).toEqual([{ userId: 'u-1', name: 'Alice', image: null }]);
    }

    const badAccess = cloudOperations.auth.getWorkspaceAccessBySlug.decode!({
      status: 'member',
    });
    expect(badAccess.ok).toBe(false);

    const goodAccess = cloudOperations.auth.getWorkspaceAccessBySlug.decode!({
      status: 'member',
      organizationId: 'org-1',
    });
    expect(goodAccess).toEqual({
      ok: true,
      data: { status: 'member', organizationId: 'org-1' },
    });
  });

  it('drops malformed IPC push payloads in onIpcEvent', async () => {
    const { onIpcEvent } = await import('../src/lib/electron-ipc-client');
    let listener: ((payload: unknown) => void) | undefined;
    const prevIpc = window.ipc;
    window.ipc = {
      invoke: async () => undefined,
      send: () => {},
      on: (_channel, fn) => {
        listener = fn;
        return () => {};
      },
    };
    const received: unknown[] = [];
    try {
      const stop = onIpcEvent('auth.loginState', (state) => {
        received.push(state);
      });
      listener?.({ phase: 'authenticated', revision: 'not-a-number' });
      expect(received).toEqual([]);
      const validState = {
        revision: 1,
        attemptId: null,
        phase: 'idle',
        session: null,
        error: null,
        errorDetail: null,
      };
      listener?.(validState);
      expect(received).toEqual([validState]);
      stop();
    } finally {
      window.ipc = prevIpc;
    }
  });

  it('refetches the organization list after createOrganization succeeds so navigating immediately sees the new workspace', async () => {
    const createMock = vi.fn().mockResolvedValue({
      data: createOrganization('org-new', 'new-workspace', 'New Workspace'),
      error: null,
    });
    organizationMocks.refetchOrganizations.mockResolvedValue(undefined);
    organizationMocks.setActive.mockResolvedValue({ data: null, error: null });
    organizationMocks.authClient = {
      useListOrganizations: () => ({
        data: [createOrganization('org-1', 'old-workspace', 'Old Workspace')],
        isPending: false,
        isRefetching: false,
        error: null,
        refetch: organizationMocks.refetchOrganizations,
      }),
      useActiveOrganization: () => ({
        data: createOrganization('org-1', 'old-workspace', 'Old Workspace'),
        isPending: false,
        isRefetching: false,
        error: null,
        refetch: organizationMocks.refetchActiveOrganization,
      }),
      organization: {
        create: createMock,
        setActive: organizationMocks.setActive,
      },
    };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    const store: Store = createStore();
    let captured: OrganizationState | null = null;
    function Probe() {
      captured = useOrganization();
      return null;
    }
    try {
      await act(async () => {
        root.render(
          createElement(
            Provider,
            { store },
            createElement(
              PlatformContext.Provider,
              { value: TEST_CLOUD_PLATFORM },
              createElement(
                StableSessionContext.Provider,
                {
                  value: {
                    data: { user: { id: 'user-1', email: 'u@example.invalid', name: 'U' } },
                    isPending: false,
                    isRetrying: false,
                    isOptimistic: false,
                    error: null,
                    confirmedUnauthenticated: false,
                    loginReplaced: false,
                    hasLocalToken: true,
                    refetch: async () => undefined,
                  } as never,
                },
                createElement(Probe)
              )
            )
          )
        );
      });
      await act(async () => {
        await captured!.createOrganization('New Workspace', 'new-workspace');
      });
      expect(createMock).toHaveBeenCalledTimes(1);
      expect(organizationMocks.refetchOrganizations).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });
});
