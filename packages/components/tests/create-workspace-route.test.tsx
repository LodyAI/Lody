// @vitest-environment jsdom

import { act, useReducer } from 'react';
import { AppCompositionContext } from '../src/lib/app-composition';
import { Provider, createStore } from 'jotai';
import { currentWorkspaceIdAtom, userAtom } from '../src/atoms';
import { runtimeAtom } from '../src/atoms/runtime';
import { runtimeInitializingAtom } from '../src/atoms/control-connection';
import { workspaceContentModeAtom } from '../src/atoms/workspace-content-mode';
import { developerModeEnabledAtom, e2eeWorkspaceCreationEnabledAtom } from '../src/atoms/settings';
import { clearAllWorkspaceAccessDeniedForTest } from '../src/lib/workspace-route-guard';
import {
  createRootRoute,
  createRoute,
  createRouter,
  createHashHistory,
  createMemoryHistory,
  useParams,
  Outlet,
  RouterProvider,
  type AnyRouter,
} from '@tanstack/react-router';
import { createRoot, type Root } from 'react-dom/client';
import { ConvexError } from 'convex/values';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlatformE2eeWorkspaces, PlatformSessionState } from '@lody/platform';
import {
  listPendingE2eeWorkspaces,
  readE2eeGenesisPin,
  readWorkspaceModeProof,
  savePendingE2eeWorkspace,
} from '../src/lib/e2ee-workspace-storage';
import { readPreferredWorkspaceSlug, writePreferredWorkspaceSlug } from '../src/lib/workspace';
import { cacheWorkspaceInfo, getCachedWorkspaceId } from '../src/lib/local-storage-cache';
import { captureReferral, REFERRAL_ERROR_KEYS } from '../src/lib/referral-attribution';

const fixture = vi.hoisted(() => ({
  redirect: undefined as string | undefined,
  allowExisting: undefined as boolean | undefined,
  moveFrom: undefined as string | undefined,
  fromRecovery: undefined as string | undefined,
  moves: [] as string[][],
  electron: false,
  opened: [] as string[],
  checkout: vi.fn(async (_request: object): Promise<{ url: string }> => ({ url: '' })),
  mobile: false,
  signedOut: 0,
  router: undefined as AnyRouter | undefined,
  organizations: [] as Array<{ id: string; name: string; slug: string; contentMode?: 'e2ee' }>,
  // The gate subscribes to this list, so it reads one stable snapshot per list.
  listed: { status: 'ready', workspaces: null as object | null },
  activeOrganization: null as {
    id: string;
    name: string;
    slug: string;
    contentMode?: 'e2ee';
  } | null,
  slugAvailable: true,
  slugChecking: false,
  creationEnabled: false,
  cancelPreparation: false,
  convexAuthenticated: true,
  organizationsLoading: false,
  access: undefined as { status: string; organizationId?: string } | undefined,
  liveSession: { isPending: false, isRetrying: false, error: null as Error | null },
  referralLead: false,
  referralFailure: null as Error | null,
  referralListeners: new Set<() => void>(),
  createOrganization: undefined as unknown as (name: string, slug: string) => Promise<unknown>,
  create: undefined as unknown as PlatformE2eeWorkspaces['create'],
  // Synthetic server workspaces that count against the account's allowance.
  serverWorkspaces: new Set<string>(),
}));

vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<object>()),
  createFileRoute: () => (options: unknown) => ({
    options,
    useParams: () => useParams({ strict: false }),
    useSearch: () => ({
      redirect: fixture.redirect,
      allowExisting: fixture.allowExisting,
      moveFrom: fixture.moveFrom,
      fromRecovery: fixture.fromRecovery,
    }),
  }),
  useNavigate: () => fixture.router?.navigate ?? (async () => {}),
  Navigate: () => null,
}));
// Stable references: the page's effects depend on them.
const stable = vi.hoisted(() => ({
  translation: { t: (key: string) => key, i18n: { language: 'en' } },
  session: { status: 'authenticated', user: { id: 'account' } },
  availability: { canCreateFree: true } as {
    canCreateFree: boolean;
    canCreatePaidEncrypted?: true;
  },
  pricing: { monthlyAmountCents: 1000, yearlyAmountCents: 9600, yearlyOfferKey: null },
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => stable.translation,
}));
vi.mock('@/components/boot-navigate', async () => ({
  BootNavigate: (
    await vi.importActual<typeof import('@tanstack/react-router')>('@tanstack/react-router')
  ).Navigate,
}));
vi.mock('@/components/blocking-wait-placeholder', () => ({
  BlockingWaitPlaceholder: () => <div>Waiting for admission</div>,
}));
vi.mock('@/lib/posthog-context', () => ({ usePostHog: () => null }));
type CreationPort = Pick<
  PlatformE2eeWorkspaces,
  'prepareCreation' | 'create' | 'describe' | 'history'
>;
const platform = vi.hoisted((): { e2eeWorkspaces: CreationPort; workspaces: object } => ({
  workspaces: {
    state: {
      get: () => {
        if (fixture.listed.workspaces !== fixture.organizations)
          fixture.listed = { status: 'ready', workspaces: fixture.organizations };
        return fixture.listed;
      },
      subscribe: () => () => {},
    },
  },
  e2eeWorkspaces: {
    prepareCreation: async (input) => {
      if (fixture.cancelPreparation) throw new Error('e2ee_creation_cancelled');
      return {
        ...input,
        genesisRecordHex: 'aa',
        genesisHashHex: 'bb'.repeat(32),
        deviceCredentialHash: 'cc',
      };
    },
    create: (request) => fixture.create(request),
    describe: async () => {
      throw new Error('unused');
    },
    history: async () => {
      throw new Error('unused');
    },
  },
}));
const unusedAction = vi.hoisted(() => async () => {
  throw new Error('unused');
});
vi.mock('@lody/platform/react', async () => {
  const { useSyncExternalStore } = await import('react');
  return {
    usePlatformSession: () => stable.session,
    usePlatform: () => platform,
    useCloudQuery: (operation: { name: string }, args: unknown) => {
      const hasLead = useSyncExternalStore(
        (listener) => {
          fixture.referralListeners.add(listener);
          return () => {
            fixture.referralListeners.delete(listener);
          };
        },
        () => fixture.referralLead
      );
      if (operation.name === 'auth:getWorkspaceAccessBySlug') return fixture.access;
      if (operation.name === 'auth:isWorkspaceSlugAvailable') {
        return args === 'skip' || fixture.slugChecking
          ? undefined
          : { available: fixture.slugAvailable };
      }
      if (operation.name === 'referrals:getCheckoutOffer') {
        return args === 'skip' ? undefined : { discount: hasLead, sendCode: false, bound: false };
      }
      return operation.name === 'billing:getMyNewWorkspacePricing'
        ? stable.pricing
        : stable.availability;
    },
    useCloudMutation: () => async () => {
      if (fixture.referralFailure) throw fixture.referralFailure;
      fixture.referralLead = false;
      for (const listener of fixture.referralListeners) listener();
    },
    useCloudAction: (operation: { name: string }) =>
      operation.name === 'billing:createCheckoutSession' ? fixture.checkout : unusedAction,
  };
});
vi.mock('@/hooks/use-authenticated-convex', () => ({
  useAuthenticatedConvex: () => ({
    isAuthenticated: fixture.convexAuthenticated,
    isLoading: !fixture.convexAuthenticated,
    authSessionId: fixture.convexAuthenticated ? 'session-1' : null,
    confirmedUnauthenticated: false,
    isRecovering: false,
    claimAutomaticCommand: () => true,
    requestAuthRecovery: () => {},
  }),
}));
vi.mock('@/hooks/useStableSession', () => ({
  useStableSession: () => ({
    data: { user: { id: 'account' } },
    hasLocalToken: true,
    ...fixture.liveSession,
  }),
}));
vi.mock('@/hooks/useOrganization', () => ({
  useOrganization: () => ({
    createOrganization: (name: string, slug: string) => fixture.createOrganization(name, slug),
    deleteOrganization: async (id: string, options?: { isEncrypted?: boolean }) => {
      if (!options?.isEncrypted) throw new Error('encrypted workspace requires encrypted deletion');
      if (!fixture.serverWorkspaces.delete(id)) throw new Error('no such workspace');
    },
    organizations: fixture.organizations,
    loading: fixture.organizationsLoading,
    activeOrganization: fixture.activeOrganization,
  }),
}));
vi.mock('@/hooks/use-mobile', () => ({
  useIsMobile: () => fixture.mobile,
  useIsHandheldScanner: () => fixture.mobile,
}));
vi.mock('../src/providers/convex-provider', () => ({
  useAuthSignOut: () => async () => {
    fixture.signedOut += 1;
  },
}));
vi.mock('@/lib/native-platform', () => ({ isNativeAppShell: () => false }));
vi.mock('@/lib/electron', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/electron')>()),
  isElectronRenderer: () => fixture.electron,
}));
vi.mock('@/lib/native-browser', () => ({
  openExternalUrl: async (url: string) => {
    fixture.opened.push(url);
    return fixture.electron;
  },
}));

vi.mock('../src/providers/local-platform-provider', () => ({
  useLocalWorkspaceListing: () => [
    { workspaceId: 'lw_one', name: 'Notes', directory: '/work/Notes', state: 'open' },
  ],
}));
vi.mock('@/components/local-workspaces/start-move', () => ({
  startLocalWorkspaceMove: async (from: string, to: string) => {
    fixture.moves.push([from, to]);
  },
}));

import { Route } from '../src/routes/workspace/create';
import { HomeRoute } from '../src/routes/index';
import { Route as WorkspaceRoute } from '../src/routes/$workspaceName';
import {
  createCloudE2eeWorkspaces,
  E2eeActionTimeoutError,
} from '../src/providers/cloud-e2ee-workspaces';
import {
  E2eeRecoveryHostContext,
  type RecoveryPort,
} from '../src/components/settings/e2ee/recovery-port';
import { syntheticRecoveryPort } from '../src/stories/synthetic-recovery-port';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

const pending = { accountId: 'account', requestId: 'request-1', name: 'Saved', slug: 'saved' };
const defaultPort = platform.e2eeWorkspaces;
let store: ReturnType<typeof createStore>;
let root: Root | undefined;
let container: HTMLDivElement | undefined;
/** Without one, an encrypted workspace opens right after it was created. */
let recovery: RecoveryPort | undefined;

beforeEach(() => {
  localStorage.clear();
  recovery = undefined;
  store = createStore();
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  platform.e2eeWorkspaces = defaultPort;
  stable.session = { status: 'authenticated', user: { id: 'account' } };
  fixture.access = undefined;
  fixture.redirect = undefined;
  fixture.allowExisting = undefined;
  fixture.moveFrom = undefined;
  fixture.fromRecovery = undefined;
  fixture.moves = [];
  fixture.mobile = false;
  fixture.signedOut = 0;
  fixture.router = undefined;
  fixture.organizations = [];
  fixture.activeOrganization = null;
  fixture.creationEnabled = false;
  fixture.slugAvailable = true;
  fixture.slugChecking = false;
  fixture.cancelPreparation = false;
  fixture.convexAuthenticated = true;
  fixture.organizationsLoading = false;
  fixture.liveSession = { isPending: false, isRetrying: false, error: null };
  fixture.referralLead = false;
  fixture.referralFailure = null;
  fixture.serverWorkspaces = new Set();
  stable.availability.canCreateFree = true;
  delete stable.availability.canCreatePaidEncrypted;
  fixture.electron = false;
  fixture.opened = [];
  fixture.checkout.mockReset();
  fixture.createOrganization = vi.fn(async (name: string, slug: string) => ({
    id: 'w',
    name,
    slug,
  }));
  fixture.create = vi.fn(async () => {
    throw new Error('unused');
  });
});
afterEach(() => {
  act(() => root?.unmount());
  vi.restoreAllMocks();
  clearAllWorkspaceAccessDeniedForTest();
  container?.remove();
  root = undefined;
});

const Component = Route.options.component!;
const validateSearch = Route.options.validateSearch as (search: object) => object;
const rerender = () =>
  act(async () =>
    root!.render(
      <Provider store={store}>
        <E2eeRecoveryHostContext.Provider value={recovery ? { port: recovery } : null}>
          <Component />
        </E2eeRecoveryHostContext.Provider>
      </Provider>
    )
  );
async function render() {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  if (fixture.creationEnabled) {
    store.set(developerModeEnabledAtom, true);
    store.set(e2eeWorkspaceCreationEnabledAtom, true);
  }
  await rerender();
}
const input = (id: string) => container!.querySelector<HTMLInputElement>(`#${id}`)!;
const button = (label: string) =>
  [...container!.querySelectorAll('button')].find((item) => item.textContent?.includes(label));
const click = (label: string) => act(async () => button(label)!.click());
const typeInto = (id: string, value: string) =>
  act(async () => {
    const field = input(id);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });

describe('moving a local workspace', () => {
  const encryptedOption = () =>
    container!.querySelector<HTMLButtonElement>('[data-testid="e2ee-workspace-create"]')!;

  it('proposes its name and encryption, and hands the new workspace to the move', async () => {
    fixture.moveFrom = 'lw_one';
    fixture.allowExisting = true;
    fixture.create = vi.fn(async (request) => ({
      workspaceId: 'ws-new',
      name: request.name,
      slug: request.slug,
      contentMode: 'e2ee' as const,
      contentModeVersion: 1 as const,
      genesisHash: 'bb'.repeat(32),
      cryptoOrgId: 'bb'.repeat(32),
      activation: 'control-only' as const,
    }));
    await render();
    expect(input('workspace-name').value).toBe('Notes');
    expect(encryptedOption().getAttribute('aria-checked')).toBe('true');
    await typeInto('workspace-slug', 'notes');
    await click('organization.createWorkspace');
    expect(fixture.createOrganization).not.toHaveBeenCalled();
    expect(fixture.moves).toEqual([['lw_one', 'ws-new']]);
  });

  it('falls back to an ordinary workspace when the server cannot encrypt a paid one', async () => {
    fixture.moveFrom = 'lw_one';
    fixture.allowExisting = true;
    stable.availability.canCreateFree = false;
    await render();
    expect(encryptedOption().getAttribute('aria-checked')).toBe('false');
  });

  describe('without a free workspace left', () => {
    const navigate = vi.fn(async () => {});
    const created = (request: { name: string; slug: string }) => ({
      workspaceId: 'ws-paid',
      name: request.name,
      slug: request.slug,
      contentMode: 'e2ee' as const,
      contentModeVersion: 1 as const,
      genesisHash: 'bb'.repeat(32),
      cryptoOrgId: 'bb'.repeat(32),
      activation: 'control-only' as const,
      checkoutPending: true as const,
    });
    const submit = async () => {
      await render();
      expect(encryptedOption().getAttribute('aria-checked')).toBe('true');
      await typeInto('workspace-slug', 'notes');
      await click('organization.continueToCheckout');
    };
    beforeEach(() => {
      navigate.mockClear();
      fixture.router = { navigate } as unknown as AnyRouter;
      fixture.moveFrom = 'lw_one';
      fixture.allowExisting = true;
      fixture.electron = true;
      stable.availability.canCreateFree = false;
      stable.availability.canCreatePaidEncrypted = true;
      fixture.create = vi.fn(async (request) => created(request));
      fixture.checkout.mockResolvedValue({ url: 'https://checkout.test/pay' });
    });
    const billing = {
      to: '/$workspaceName/settings/billing',
      params: { workspaceName: 'notes' },
      replace: true,
    };

    it('creates an encrypted workspace, opens its checkout and hands it to the move', async () => {
      await submit();
      expect(fixture.create).toHaveBeenCalledWith(expect.objectContaining({ paid: true }));
      expect(fixture.checkout).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceId: 'ws-paid', returnTarget: 'desktop' })
      );
      expect(fixture.opened).toEqual(['https://checkout.test/pay']);
      expect(fixture.moves).toEqual([['lw_one', 'ws-paid']]);
      expect(store.get(currentWorkspaceIdAtom)).toBe('ws-paid');
      expect(navigate).toHaveBeenCalledWith(billing);
    });

    it('opens the billing page when the checkout cannot start', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      fixture.checkout.mockRejectedValue(new Error('payment service unavailable'));
      await submit();
      expect(fixture.opened).toEqual([]);
      expect(navigate).toHaveBeenCalledWith(billing);
    });

    it('asks for a paid workspace again when a lost reply is retried after a reload', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      fixture.create = vi.fn(async () => {
        throw new Error('connection lost');
      });
      await submit();
      expect(listPendingE2eeWorkspaces(localStorage, 'account')).toHaveLength(1);

      fixture.create = vi.fn(async (request) => created(request));
      fixture.allowExisting = false;
      fixture.creationEnabled = true;
      await render();
      expect(fixture.create).toHaveBeenCalledWith(expect.objectContaining({ paid: true }));
      expect(navigate).toHaveBeenCalledWith(billing);
    });

    it('keeps nothing to resume when the referral code is refused, and says why', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      captureReferral(`?ref=${'a'.repeat(32)}`);
      fixture.referralFailure = new ConvexError({ code: Object.keys(REFERRAL_ERROR_KEYS)[0]! });
      await submit();
      expect(fixture.create).not.toHaveBeenCalled();
      expect(container!.textContent).toContain(Object.values(REFERRAL_ERROR_KEYS)[0]);
      expect(listPendingE2eeWorkspaces(localStorage, 'account')).toEqual([]);
    });

    it('explains an earlier unpaid workspace and keeps nothing to resume', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      fixture.create = vi.fn(async () => {
        throw Object.assign(new Error('refused'), {
          data: { code: 'workspace_checkout_already_pending' },
        });
      });
      await submit();
      expect(fixture.checkout).not.toHaveBeenCalled();
      expect(fixture.moves).toEqual([]);
      // Another name would not help, so the message must not suggest one.
      expect(container!.textContent).toContain('e2ee.create.refused');
      expect(Object.keys(localStorage)).toEqual([]);
    });
  });
});

describe('what the user entered survives background account work', () => {
  const encryptedOption = () =>
    container!.querySelector<HTMLButtonElement>('[data-testid="e2ee-workspace-create"]')!;
  const loadingSession = { status: 'loading' } as unknown as typeof stable.session;

  it('keeps the field being typed in while the active workspace loads', async () => {
    fixture.allowExisting = true;
    fixture.organizations = [{ id: 'w', name: 'First', slug: 'first' }];
    await render();
    await typeInto('workspace-name', 'Priv');
    const field = input('workspace-name');
    field.focus();

    fixture.organizationsLoading = true;
    await rerender();
    expect(document.activeElement).toBe(field);
    await typeInto('workspace-name', 'Private');
    fixture.organizationsLoading = false;
    await rerender();
    expect(input('workspace-name')).toBe(field);
    expect(field.value).toBe('Private');
  });

  it('keeps the name and the encrypted choice through a failing session check, and submits only once it recovers', async () => {
    fixture.creationEnabled = true;
    await render();
    await typeInto('workspace-name', 'Private');
    await typeInto('workspace-slug', 'private-team');
    await act(async () => encryptedOption().click());
    const authenticated = stable.session;

    for (const failing of [
      { isPending: false, isRetrying: true, error: null },
      { isPending: false, isRetrying: false, error: new Error('offline') },
    ]) {
      fixture.liveSession = failing;
      stable.session = failing.isRetrying ? loadingSession : authenticated;
      await rerender();
      expect(input('workspace-name').value).toBe('Private');
      expect(encryptedOption().getAttribute('aria-checked')).toBe('true');
      expect(button('organization.createWorkspace')!.disabled).toBe(failing.isRetrying);
    }

    fixture.liveSession = { isPending: false, isRetrying: false, error: null };
    stable.session = authenticated;
    await rerender();
    await click('organization.createWorkspace');
    expect(fixture.create).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Private', slug: 'private-team' })
    );
    expect(fixture.createOrganization).not.toHaveBeenCalled();
  });

  describe('an encrypted workspace whose creation reply arrives during a failing session check', () => {
    const hash = 'bb'.repeat(32);
    const healthy = { isPending: false, isRetrying: false, error: null };
    const retrying = { isPending: false, isRetrying: true, error: null };
    const failed = { isPending: false, isRetrying: false, error: new Error('offline') };
    let requests: string[];
    let reachable: boolean;
    let deliverReply: () => void;
    let navigate: ReturnType<typeof vi.fn>;

    /** As the cloud platform reports it: a retry is `loading`, a final error keeps the user. */
    const sessionCheck = async (next: typeof healthy | typeof failed) => {
      fixture.liveSession = next;
      stable.session = next.isRetrying
        ? loadingSession
        : { status: 'authenticated', user: { id: 'account' } };
      await rerender();
    };

    beforeEach(() => {
      fixture.creationEnabled = true;
      requests = [];
      reachable = true;
      navigate = vi.fn(async () => {});
      fixture.router = { navigate } as unknown as AnyRouter;
      const reply = new Promise<void>((resolve) => {
        deliverReply = resolve;
      });
      // The real account guard reads the same session as the page.
      platform.e2eeWorkspaces = createCloudE2eeWorkspaces({
        session: () => stable.session as PlatformSessionState,
        prepareCreation: async (request) => ({
          ...request,
          genesisRecordHex: 'aa',
          genesisHashHex: hash,
          deviceCredentialHash: 'cc',
        }),
        remote: {
          create: async ({ requestId, name, slug }) => {
            requests.push(requestId);
            if (requests.length === 1) await reply;
            if (!reachable) throw new Error('unreachable');
            return {
              workspaceId: 'ws-committed',
              name,
              slug,
              contentMode: 'e2ee',
              contentModeVersion: 1,
              genesisHash: hash,
              cryptoOrgId: hash,
              activation: 'control-only',
            };
          },
          deleteWorkspace: unusedAction,
          describe: unusedAction,
          history: unusedAction,
        },
        refreshWorkspaces: async () => {},
      });
    });

    const submitEncrypted = async () => {
      await render();
      await typeInto('workspace-name', 'Private');
      await typeInto('workspace-slug', 'private-team');
      await act(async () => encryptedOption().click());
      await click('organization.createWorkspace');
    };
    const expectOpened = (workspaceName = 'private-team') => {
      expect(new Set(requests).size).toBe(1);
      expect(navigate).toHaveBeenCalledExactlyOnceWith({
        to: '/$workspaceName/chat',
        params: { workspaceName },
        replace: true,
      });
      expect(listPendingE2eeWorkspaces(localStorage, 'account')).toEqual([]);
      expect(container!.textContent).not.toContain('e2ee.create.failed');
    };

    it('leaves the new account selection alone when the previous creation replies', async () => {
      await submitEncrypted();
      stable.session = { status: 'authenticated', user: { id: 'another' } };
      await rerender();
      writePreferredWorkspaceSlug('another-team');
      await act(async () => deliverReply());
      expect(readPreferredWorkspaceSlug()).toBe('another-team');
      expect(getCachedWorkspaceId('private-team')).toBeNull();
    });

    it('opens after a submitted creation once the check recovers', async () => {
      await submitEncrypted();
      await sessionCheck(retrying);
      await act(async () => deliverReply());
      expect(navigate).not.toHaveBeenCalled();

      await sessionCheck(healthy);
      expectOpened();
      expect(requests).toHaveLength(2);
    });

    it('opens after a creation resumed on page load once the check recovers', async () => {
      savePendingE2eeWorkspace(localStorage, pending);
      await render();
      await sessionCheck(retrying);
      await act(async () => deliverReply());
      expect(navigate).not.toHaveBeenCalled();

      await sessionCheck(healthy);
      expectOpened(pending.slug);
      expect(requests).toEqual([pending.requestId, pending.requestId]);
    });

    it('opens when the check recovers only after its retries ran out', async () => {
      await submitEncrypted();
      await sessionCheck(retrying);
      await act(async () => deliverReply());
      reachable = false;
      await sessionCheck(failed);
      expect(navigate).not.toHaveBeenCalled();

      reachable = true;
      await sessionCheck(healthy);
      expectOpened();
    });
  });

  it('stays blank after a standard workspace is saved until its page opens', async () => {
    let opened!: () => void;
    const navigate = vi.fn(() => new Promise<void>((resolve) => (opened = resolve)));
    fixture.router = { navigate } as unknown as AnyRouter;
    fixture.allowExisting = true;
    await render();
    await typeInto('workspace-name', 'Plain');
    await typeInto('workspace-slug', 'plain');
    fixture.createOrganization = async (name, slug) => {
      fixture.organizationsLoading = true;
      return { id: 'w', name, slug };
    };
    await click('organization.createWorkspace');
    await rerender();
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(input('workspace-name')).toBeNull();
    await act(async () => opened());
  });

  it('does not show the form to an account that is being sent to its workspace', async () => {
    fixture.organizations = [{ id: 'w', name: 'First', slug: 'first' }];
    await render();
    expect(input('workspace-name')).toBeNull();
    fixture.organizations = [];
    fixture.organizationsLoading = true;
    await rerender();
    expect(input('workspace-name')).toBeNull();
  });
});

describe('create workspace route encrypted creation (zero draft UI + silent reconciliation)', () => {
  const hash = 'bb'.repeat(32);

  it.each([
    { order: ['runtime', 'restart', 'runtime'], denial: 'not_member' },
    { order: ['runtime', 'list', 'server'], denial: 'not_member' },
    { order: ['runtime', 'server', 'list'], denial: 'not_found' },
    { order: ['list', 'runtime', 'server'], denial: 'not_member' },
    { order: ['server', 'runtime', 'list'], denial: 'not_found' },
    { order: [], denial: 'not_member' },
    { order: [], denial: 'not_found' },
  ] as const)(
    'keeps the new workspace through $order and leaves on $denial',
    async ({ order, denial }) => {
      fixture.allowExisting = true;
      store.set(developerModeEnabledAtom, true);
      store.set(e2eeWorkspaceCreationEnabledAtom, true);
      const personal = { id: 'old', slug: 'personal', name: 'Personal' };
      const vault = { id: 'new', slug: 'vault', name: 'Vault', contentMode: 'e2ee' as const };
      fixture.organizations = [personal];
      fixture.activeOrganization = personal;
      writePreferredWorkspaceSlug(personal.slug);
      cacheWorkspaceInfo(vault.slug, 'obsolete', 'Previous holder');
      fixture.create = async ({ name, slug }) => ({
        workspaceId: vault.id,
        name,
        slug,
        contentMode: 'e2ee',
        contentModeVersion: 1,
        genesisHash: hash,
        cryptoOrgId: hash,
        activation: 'control-only',
      });
      store.set(userAtom, { id: 'account' } as never);
      const Guard = WorkspaceRoute.options.component!;
      let refresh!: () => void;
      const rootRoute = createRootRoute({ component: Outlet });
      const workspace = createRoute({
        getParentRoute: () => rootRoute,
        path: '/$workspaceName',
        component: function WorkspaceWithUpdates() {
          const [, update] = useReducer((n) => n + 1, 0);
          refresh = update;
          return <Guard />;
        },
      });
      let router = createRouter({
        history: createMemoryHistory({ initialEntries: ['/workspace/create'] }),
        routeTree: rootRoute.addChildren([
          createRoute({ getParentRoute: () => rootRoute, path: '/', component: HomeRoute }),
          createRoute({
            getParentRoute: () => rootRoute,
            path: '/workspace/create',
            component: Component,
          }),
          workspace.addChildren([
            createRoute({
              getParentRoute: () => workspace,
              path: 'chat',
              component: () => <div>Vault chat</div>,
            }),
          ]),
          createRoute({
            getParentRoute: () => rootRoute,
            path: '/personal/chat',
            component: () => <div>Personal chat</div>,
          }),
        ]),
      });
      container = document.createElement('div');
      document.body.append(container);
      const mount = () =>
        act(async () => {
          fixture.router = router;
          root = createRoot(container!);
          await router.load();
          root!.render(
            <AppCompositionContext.Provider value="cloud">
              <Provider store={store}>
                <RouterProvider router={router} />
              </Provider>
            </AppCompositionContext.Provider>
          );
        });
      await mount();
      await typeInto('workspace-name', vault.name);
      await typeInto('workspace-slug', vault.slug);
      await act(async () =>
        container!
          .querySelector<HTMLButtonElement>('[data-testid="e2ee-workspace-create"]')!
          .click()
      );
      await click('organization.createWorkspace');

      // Supply the runtime's mode verdict from the evidence reachable at mount,
      // before either the list or the access query knows about the creation.
      const target = { accountId: 'account', workspaceSlug: vault.slug };
      const beginAdmission = async (workspaceId: string | null) => {
        expect(router.state.location.pathname).toBe('/vault/chat');
        expect(workspaceId).toBe(vault.id);
        const descriptor =
          workspaceId &&
          readWorkspaceModeProof(localStorage, target.accountId, workspaceId, vault.slug);
        await act(async () => {
          store.set(runtimeInitializingAtom, true);
          store.set(
            workspaceContentModeAtom,
            workspaceId && descriptor
              ? { ...target, workspaceId, descriptor }
              : { ...target, workspaceId: null, descriptor: null }
          );
        });
        expect(container!.textContent).toBe('Waiting for admission');
      };
      await beginAdmission(store.get(currentWorkspaceIdAtom));
      let admitted = false;
      for (const source of order) {
        if (source === 'restart') {
          // Drop the renderer before the directory or membership query catches up.
          act(() => root!.unmount());
          router.history.destroy();
          store = createStore();
          store.set(userAtom, { id: target.accountId } as never);
          router = createRouter({
            history: createMemoryHistory({ initialEntries: ['/'] }),
            routeTree: router.routeTree,
          });
          await mount();
          await beginAdmission(getCachedWorkspaceId(vault.slug));
          admitted = false;
          continue;
        }
        await act(async () => {
          if (source === 'runtime') {
            store.set(runtimeAtom, {
              ...target,
              workspaceId: vault.id,
              contentMode: 'e2ee',
            } as never);
            store.set(runtimeInitializingAtom, false);
            admitted = true;
          } else if (source === 'list') {
            fixture.organizations = [personal, vault];
            fixture.activeOrganization = vault;
          } else {
            fixture.access = { status: 'member', organizationId: vault.id };
          }
          refresh();
        });
        expect(container.textContent).toBe(admitted ? 'Vault chat' : 'Waiting for admission');
      }
      fixture.access =
        denial === 'not_member' ? { status: denial, organizationId: vault.id } : { status: denial };
      await act(async () => refresh());
      if (denial === 'not_member' && admitted) {
        // Whoever had it open reads why it closed, and goes on from there.
        expect(container.textContent).toContain('e2ee.members.removed');
        expect(container.textContent).not.toContain('Vault chat');
        await click('e2ee.lostAccess.back');
      }
      expect(router.state.location.pathname).toBe('/personal/chat');
      expect(container.textContent).toBe('Personal chat');
      expect(readPreferredWorkspaceSlug()).not.toBe(vault.slug);
      router.history.destroy();
    }
  );

  it('does not auto-reconcile or hijack navigation after a timed-out request once the user edits the form', async () => {
    fixture.creationEnabled = true;
    const navigate = vi.fn(async () => {});
    fixture.router = { navigate } as unknown as AnyRouter;
    const seenRequestIds: string[] = [];
    fixture.create = vi.fn(async (request) => {
      seenRequestIds.push(request.requestId);
      if (seenRequestIds.length === 1) throw new E2eeActionTimeoutError('create', 30_000);
      return {
        workspaceId: 'ws-alpha',
        name: request.name,
        slug: request.slug,
        contentMode: 'e2ee' as const,
        contentModeVersion: 1 as const,
        genesisHash: hash,
        cryptoOrgId: hash,
        activation: 'control-only' as const,
      };
    });
    await render();
    await typeInto('workspace-name', 'Alpha');
    await typeInto('workspace-slug', 'alpha');
    await act(async () =>
      container!.querySelector<HTMLButtonElement>('[data-testid="e2ee-workspace-create"]')!.click()
    );
    await click('organization.createWorkspace');
    expect(seenRequestIds).toHaveLength(1);

    // User starts creating Beta instead; session recovery must not auto-resume Alpha.
    await typeInto('workspace-name', 'Beta');
    await typeInto('workspace-slug', 'beta');
    fixture.liveSession = { isPending: false, isRetrying: true, error: null };
    await rerender();
    fixture.liveSession = { isPending: false, isRetrying: false, error: null };
    await rerender();
    expect(seenRequestIds).toHaveLength(1);
    expect(navigate).not.toHaveBeenCalled();
    expect(input('workspace-name').value).toBe('Beta');
    expect(container!.querySelector('[data-testid="e2ee-creation-requests"]')).not.toBeNull();
  });

  it('preserves pending intent on create timeout, unlocks the form, and reuses the same requestId on retry', async () => {
    fixture.creationEnabled = true;
    const seenRequestIds: string[] = [];
    const navigate = vi.fn(async () => {});
    fixture.router = { navigate } as unknown as AnyRouter;
    fixture.create = vi.fn(async (request) => {
      seenRequestIds.push(request.requestId);
      if (seenRequestIds.length === 1) throw new E2eeActionTimeoutError('create', 30_000);
      return {
        workspaceId: 'ws-claimed',
        name: request.name,
        slug: request.slug,
        contentMode: 'e2ee' as const,
        contentModeVersion: 1 as const,
        genesisHash: hash,
        cryptoOrgId: hash,
        activation: 'control-only' as const,
      };
    });
    await render();
    await typeInto('workspace-name', 'Private');
    await typeInto('workspace-slug', 'private-team');
    await act(async () =>
      container!.querySelector<HTMLButtonElement>('[data-testid="e2ee-workspace-create"]')!.click()
    );
    await click('organization.createWorkspace');
    expect(container!.textContent).toContain('e2ee.create.timeout');
    expect(input('workspace-name').disabled).toBe(false);
    const savedAfterTimeout = listPendingE2eeWorkspaces(localStorage, 'account');
    expect(savedAfterTimeout).toHaveLength(1);
    expect(savedAfterTimeout[0]).toMatchObject({
      accountId: 'account',
      name: 'Private',
      slug: 'private-team',
    });

    // Retrying submits the exact same requestId even after the server marks the slug taken and slot full.
    fixture.slugAvailable = false;
    stable.availability.canCreateFree = false;
    await rerender();
    expect(button('organization.createWorkspace')!.disabled).toBe(false);
    await click('organization.createWorkspace');
    expect(seenRequestIds).toEqual([
      savedAfterTimeout[0]!.requestId,
      savedAfterTimeout[0]!.requestId,
    ]);
    expect(listPendingE2eeWorkspaces(localStorage, 'account')).toEqual([]);
    expect(navigate).toHaveBeenCalledWith({
      to: '/$workspaceName/chat',
      params: { workspaceName: 'private-team' },
      replace: true,
    });
  });

  it('returns to the editable form and discards pending intent when device confirmation is cancelled', async () => {
    fixture.creationEnabled = true;
    fixture.cancelPreparation = true;
    writePreferredWorkspaceSlug('personal');
    await render();
    await typeInto('workspace-name', 'Private');
    await typeInto('workspace-slug', 'private-team');
    await act(async () =>
      container!.querySelector<HTMLButtonElement>('[data-testid="e2ee-workspace-create"]')!.click()
    );
    await click('organization.createWorkspace');
    expect(listPendingE2eeWorkspaces(localStorage, 'account')).toEqual([]);
    expect(input('workspace-name').disabled).toBe(false);
    expect(input('workspace-name').value).toBe('Private');
    expect(container!.textContent).not.toContain('e2ee.create.failed');
    expect(readPreferredWorkspaceSlug()).toBe('personal');
    expect(container!.querySelector('[data-testid="e2ee-creation-requests"]')).toBeNull();
    expect(fixture.create).not.toHaveBeenCalled();
    expect(fixture.createOrganization).not.toHaveBeenCalled();
  });

  it('discards pending intent immediately on server refusal and keeps the form editable', async () => {
    fixture.creationEnabled = true;
    fixture.create = vi.fn(async () => {
      throw Object.assign(new Error('not enabled'), {
        data: { code: 'e2ee_creation_not_enabled' },
      });
    });
    await render();
    await typeInto('workspace-name', 'Private');
    await typeInto('workspace-slug', 'private-team');
    await act(async () =>
      container!.querySelector<HTMLButtonElement>('[data-testid="e2ee-workspace-create"]')!.click()
    );
    await click('organization.createWorkspace');
    expect(fixture.create).toHaveBeenCalledTimes(1);
    expect(container!.textContent).toContain('e2ee.create.notEnabled');
    expect(listPendingE2eeWorkspaces(localStorage, 'account')).toEqual([]);
    expect(input('workspace-name').disabled).toBe(false);
    expect(button('e2ee.create.resume')).toBeUndefined();
    expect(container!.querySelector('[data-testid="e2ee-creation-requests"]')).toBeNull();
  });

  it('preserves pending intent on transient/network failure and shows saved requests UI', async () => {
    fixture.creationEnabled = true;
    fixture.create = vi.fn(async () => {
      throw new Error('reply lost');
    });
    await render();
    await typeInto('workspace-name', 'Private');
    await typeInto('workspace-slug', 'private-team');
    await act(async () =>
      container!.querySelector<HTMLButtonElement>('[data-testid="e2ee-workspace-create"]')!.click()
    );
    await click('organization.createWorkspace');
    expect(container!.textContent).toContain('e2ee.create.failed');
    const saved = listPendingE2eeWorkspaces(localStorage, 'account');
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ accountId: 'account', name: 'Private', slug: 'private-team' });
    expect(input('workspace-name').disabled).toBe(false);
    expect(input('workspace-name').value).toBe('Private');
    expect(container!.querySelector('[data-testid="e2ee-creation-requests"]')).not.toBeNull();
    expect(button('e2ee.create.resume')).toBeDefined();
  });

  it('does not hijack navigation when E2EE creation is disabled and lets the user resume or delete saved requests', async () => {
    fixture.creationEnabled = false;
    savePendingE2eeWorkspace(localStorage, pending);
    const navigate = vi.fn(async () => {});
    fixture.router = { navigate } as unknown as AnyRouter;
    fixture.serverWorkspaces.add('ws-reconciled');
    fixture.create = vi.fn(async (request) => ({
      workspaceId: 'ws-reconciled',
      name: request.name,
      slug: request.slug,
      contentMode: 'e2ee' as const,
      contentModeVersion: 1 as const,
      genesisHash: hash,
      cryptoOrgId: hash,
      activation: 'control-only' as const,
    }));
    await render();
    expect(fixture.create).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(container!.querySelector('[data-testid="e2ee-creation-requests"]')).not.toBeNull();
    expect(container!.textContent).toContain(pending.name);

    await click('e2ee.create.resume');
    expect(fixture.create).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: pending.requestId,
        name: pending.name,
        slug: pending.slug,
      })
    );
    expect(store.get(currentWorkspaceIdAtom)).toBe('ws-reconciled');
    expect(readE2eeGenesisPin(localStorage, 'account', 'ws-reconciled')).toBe(hash);
    expect(listPendingE2eeWorkspaces(localStorage, 'account')).toEqual([]);
    expect(navigate).toHaveBeenCalledWith({
      to: '/$workspaceName/chat',
      params: { workspaceName: pending.slug },
      replace: true,
    });
  });

  it('deletes a stuck saved request and its committed workspace when confirmed', async () => {
    fixture.creationEnabled = false;
    savePendingE2eeWorkspace(localStorage, pending);
    fixture.serverWorkspaces.add('ws-stuck');
    fixture.create = vi.fn(async (request) => ({
      workspaceId: 'ws-stuck',
      name: request.name,
      slug: request.slug,
      contentMode: 'e2ee' as const,
      contentModeVersion: 1 as const,
      genesisHash: hash,
      cryptoOrgId: hash,
      activation: 'control-only' as const,
    }));
    await render();
    for (const id of ['more', 'delete'])
      await act(async () =>
        document
          .querySelector<HTMLElement>(`[data-testid="e2ee-creation-${id}-${pending.requestId}"]`)!
          .click()
      );
    const confirmBtn = [...document.body.querySelectorAll('button')].find(
      (b) => b.textContent === 'e2ee.create.deleteConfirmAction'
    );
    expect(confirmBtn).toBeDefined();
    await act(async () => confirmBtn!.click());
    expect(fixture.serverWorkspaces.size).toBe(0);
    expect(listPendingE2eeWorkspaces(localStorage, 'account')).toEqual([]);
    expect(container!.querySelector('[data-testid="e2ee-creation-requests"]')).toBeNull();
  });

  it('silently reconciles a leftover pending request on a clean E2EE-enabled first-workspace mount', async () => {
    fixture.creationEnabled = true;
    savePendingE2eeWorkspace(localStorage, pending);
    const navigate = vi.fn(async () => {});
    fixture.router = { navigate } as unknown as AnyRouter;
    fixture.create = vi.fn(async (request) => ({
      workspaceId: 'ws-reconciled',
      name: request.name,
      slug: request.slug,
      contentMode: 'e2ee' as const,
      contentModeVersion: 1 as const,
      genesisHash: hash,
      cryptoOrgId: hash,
      activation: 'control-only' as const,
    }));
    await render();
    expect(fixture.create).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: pending.requestId,
        name: pending.name,
        slug: pending.slug,
      })
    );
    expect(store.get(currentWorkspaceIdAtom)).toBe('ws-reconciled');
    expect(readE2eeGenesisPin(localStorage, 'account', 'ws-reconciled')).toBe(hash);
    expect(listPendingE2eeWorkspaces(localStorage, 'account')).toEqual([]);
    expect(navigate).toHaveBeenCalledWith({
      to: '/$workspaceName/chat',
      params: { workspaceName: pending.slug },
      replace: true,
    });
  });

  it('waits for Convex auth readiness before silently reconciling a leftover pending request', async () => {
    fixture.creationEnabled = true;
    savePendingE2eeWorkspace(localStorage, pending);
    fixture.convexAuthenticated = false;
    const navigate = vi.fn(async () => {});
    fixture.router = { navigate } as unknown as AnyRouter;
    fixture.create = vi.fn(async (request) => ({
      workspaceId: 'ws-reconciled-after-auth',
      name: request.name,
      slug: request.slug,
      contentMode: 'e2ee' as const,
      contentModeVersion: 1 as const,
      genesisHash: hash,
      cryptoOrgId: hash,
      activation: 'control-only' as const,
    }));
    await render();
    expect(fixture.create).not.toHaveBeenCalled();
    expect(listPendingE2eeWorkspaces(localStorage, 'account')).toEqual([pending]);
    expect(navigate).not.toHaveBeenCalled();

    fixture.convexAuthenticated = true;
    await rerender();
    expect(fixture.create).toHaveBeenCalledTimes(1);
    expect(listPendingE2eeWorkspaces(localStorage, 'account')).toEqual([]);
    expect(navigate).toHaveBeenCalledWith({
      to: '/$workspaceName/chat',
      params: { workspaceName: pending.slug },
      replace: true,
    });
  });

  it('preserves a leftover pending request on mount when reconciliation hits a transient error and shows saved requests UI', async () => {
    fixture.creationEnabled = true;
    savePendingE2eeWorkspace(localStorage, pending);
    fixture.create = vi.fn(async () => {
      throw new Error('server unreachable');
    });
    await render();
    expect(fixture.create).toHaveBeenCalledTimes(1);
    expect(listPendingE2eeWorkspaces(localStorage, 'account')).toEqual([pending]);
    expect(container!.textContent).not.toContain('e2ee.create.failed');
    expect(container!.querySelector('[data-testid="e2ee-creation-requests"]')).not.toBeNull();
    expect(input('workspace-name').disabled).toBe(false);
    expect(input('workspace-name').value).toBe('');
  });

  it.each([false, true])(
    'isolates an unreadable saved request while new creation remains available (%s)',
    async (enabled) => {
      fixture.creationEnabled = enabled;
      localStorage.setItem('lody-e2ee-pending-creation:account:broken', '{broken');
      await render();
      expect(container!.querySelector('[data-testid="e2ee-workspace-create"]') !== null).toBe(
        enabled
      );
      expect(container!.querySelector('[data-testid="e2ee-creation-requests"]')).toBeNull();
      await typeInto('workspace-name', 'Plain');
      await typeInto('workspace-slug', 'plain');
      expect(button('organization.createWorkspace')!.disabled).toBe(false);
      await click('organization.createWorkspace');
      expect(fixture.createOrganization).toHaveBeenCalledWith('Plain', 'plain');
      expect(localStorage.getItem('lody-e2ee-pending-creation:account:broken')).toBe('{broken');
    }
  );
});

describe('recovery right after creating an encrypted workspace', () => {
  const listed = {
    id: 'ws-new',
    name: 'Private',
    slug: 'private-team',
    contentMode: 'e2ee' as const,
  };
  const opened = {
    to: '/$workspaceName/chat',
    params: { workspaceName: 'private-team' },
    replace: true,
  };
  /** As the router: this page reads a new search of its own at once, and after a reload. */
  const navigate = vi.fn(async (target: { to?: string; href?: string; search?: object }) => {
    if (target.to === '/workspace/create')
      Object.assign(fixture, { moveFrom: undefined }, validateSearch(target.search ?? {}));
  });
  const setup = (part = '') =>
    container!.querySelector<HTMLElement>(`[data-testid="e2ee-recovery-setup${part}"]`);
  const createPrivate = async () => {
    await render();
    await typeInto('workspace-name', 'Private');
    await typeInto('workspace-slug', listed.slug);
    await act(async () =>
      container!.querySelector<HTMLButtonElement>('[data-testid="e2ee-workspace-create"]')!.click()
    );
    await click('organization.createWorkspace');
  };
  let reply: Promise<void> | undefined;

  beforeEach(() => {
    navigate.mockClear();
    reply = undefined;
    fixture.creationEnabled = true;
    fixture.router = { navigate } as unknown as AnyRouter;
    fixture.create = vi.fn(async ({ name, slug }) => {
      await reply;
      return {
        workspaceId: listed.id,
        name,
        slug,
        contentMode: 'e2ee' as const,
        contentModeVersion: 1 as const,
        genesisHash: 'bb'.repeat(32),
        cryptoOrgId: 'bb'.repeat(32),
        activation: 'control-only' as const,
      };
    });
    recovery = syntheticRecoveryPort({
      plan: async () => ({
        hasVault: false,
        replacing: false,
        covered: [{ id: listed.id, name: listed.name, status: { kind: 'notSet' } }],
        uncovered: [],
      }),
    });
  });

  it('comes before the workspace opens, even when the workspace list is faster than the reply', async () => {
    const answered = Promise.withResolvers<void>();
    reply = answered.promise;
    await createPrivate();
    // While the list refreshes the page stays, instead of going blank in between.
    fixture.organizationsLoading = true;
    await rerender();
    expect(container!.textContent).toContain('organization.welcomeTitle');
    fixture.organizationsLoading = false;
    fixture.organizations = [listed];
    stable.availability.canCreateFree = false;
    await rerender();
    expect(navigate).not.toHaveBeenCalled();
    expect(container!.textContent).toContain('organization.welcomeTitle');

    await act(async () => answered.resolve());
    expect(setup()).not.toBeNull();
    expect(navigate).not.toHaveBeenCalled();

    await act(async () => setup('-skip')!.click());
    expect(navigate).toHaveBeenCalledExactlyOnceWith(opened);
    expect(fixture.create).toHaveBeenCalledTimes(1);
  });

  describe('for a saved request that resumes on page load', () => {
    const load = async () => {
      savePendingE2eeWorkspace(localStorage, { ...pending, name: listed.name, slug: listed.slug });
      await render();
    };
    const listFirst = async () => {
      fixture.organizationsLoading = false;
      fixture.organizations = [listed];
      stable.availability.canCreateFree = false;
      await rerender();
      expect(navigate).not.toHaveBeenCalled();
      expect(container!.textContent).toContain('organization.welcomeTitle');
    };

    it('stays while the workspace appears in the list', async () => {
      await load();
      expect(setup()).not.toBeNull();
      fixture.organizations = [listed];
      await rerender();
      expect(setup()).not.toBeNull();
      expect(navigate).not.toHaveBeenCalled();
    });

    it.each([true, false])(
      'waits for a reply that is slower than the list, and opens the workspace without one (%s)',
      async (answers) => {
        const answered = Promise.withResolvers<void>();
        reply = answered.promise;
        fixture.organizationsLoading = true;
        await load();
        await listFirst();
        await act(async () => (answers ? answered.resolve() : answered.reject(new Error('lost'))));
        expect(setup() !== null).toBe(answers);
        expect(navigate.mock.calls).toEqual(answers ? [] : [[opened]]);
      }
    );

    it('still waits when a session check sent the request again', async () => {
      const [first, second] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      reply = first.promise;
      await load();
      reply = second.promise;
      fixture.liveSession = { isPending: false, isRetrying: false, error: new Error('offline') };
      await rerender();
      expect(fixture.create).toHaveBeenCalledTimes(2);
      await act(async () => first.reject(new Error('lost')));
      await listFirst();
      await act(async () => second.resolve());
      expect(setup()).not.toBeNull();
      expect(navigate).not.toHaveBeenCalled();
    });

    it('can be archived meanwhile', async () => {
      reply = new Promise(() => {});
      await load();
      await act(async () =>
        container!.querySelector<HTMLElement>('[data-testid^="e2ee-creation-more-"]')!.click()
      );
      await act(async () =>
        [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
          .find((item) => item.textContent === 'e2ee.create.archiveRequest')!
          .click()
      );
      expect(button('e2ee.create.resume')).toBeUndefined();
    });
  });

  it.each(['first', 'another', 'moved'])(
    'opens the %s workspace after a reload instead of creating one more',
    async (kind) => {
      const before = kind === 'first' ? [] : [{ id: 'w', name: 'First', slug: 'first' }];
      fixture.organizations = before;
      fixture.allowExisting = kind !== 'first';
      if (kind === 'moved') fixture.moveFrom = 'lw_one';
      await createPrivate();
      await rerender();
      expect(setup()).not.toBeNull();
      act(() => root!.unmount());
      navigate.mockClear();
      fixture.organizations = [...before, listed];
      await render();
      expect(navigate).toHaveBeenCalledExactlyOnceWith(
        kind === 'first' ? opened : { href: '/private-team/chat', replace: true }
      );
      expect(input('workspace-name')).toBeNull();
      expect(fixture.create).toHaveBeenCalledTimes(1);
    }
  );
});

it('keeps intermediate slug feedback quiet without relaxing the create guard', async () => {
  await render();
  const slug = input('workspace-slug');
  const create = container!.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  expect(slug.getAttribute('aria-invalid')).toBeNull();
  await typeInto('workspace-name', 'A');
  expect(slug.value).toBe('a');
  expect(container!.textContent).not.toContain('organization.workspaceSlugError');
  expect(slug.getAttribute('aria-invalid')).toBeNull();
  expect(create.disabled).toBe(true);
  fixture.slugChecking = true;
  await typeInto('workspace-name', 'Acm');
  expect(container!.textContent).not.toContain('organization.workspaceSlugChecking');
  expect(create.disabled).toBe(true);
  fixture.slugChecking = false;
  await typeInto('workspace-name', 'Acme');
  expect(slug.value).toBe('acme');
  expect(container!.textContent).not.toContain('organization.workspaceSlugAvailable');
  expect(create.disabled).toBe(false);
  await act(async () => slug.focus());
  await typeInto('workspace-slug', '');
  expect(create.disabled).toBe(true);
  expect(slug.getAttribute('aria-invalid')).toBeNull();
  await act(async () => slug.blur());
  expect(container!.textContent).toContain('organization.workspaceSlugError.required');
  expect(slug.getAttribute('aria-invalid')).toBe('true');
});

it.each([
  ['the locked workspace it came from', 'w-vault', true],
  ['no workspace this account does not have', 'w-other', false],
])('leads back to %s', async (_, fromRecovery, returns) => {
  const vault = { id: 'w-vault', name: 'Vault', slug: 'vault', contentMode: 'e2ee' as const };
  fixture.organizations = [vault];
  fixture.activeOrganization = vault;
  fixture.allowExisting = true;
  fixture.fromRecovery = fromRecovery;
  const navigate = vi.fn(async () => {});
  fixture.router = { navigate } as unknown as AnyRouter;
  await render();
  if (!returns) {
    expect(button('organization.backToPreviousWorkspace')).toBeUndefined();
    return;
  }
  await click('organization.backToPreviousWorkspace');
  expect(navigate).toHaveBeenCalledWith({
    to: '/workspace/e2ee/$workspaceId',
    params: { workspaceId: 'w-vault' },
    search: { tab: 'recovery', blocked: true },
    replace: true,
  });
});

it('shows someone without a workspace the way to the one they have', async () => {
  await render();
  await click('e2ee.team.switchAccount');
  expect(fixture.signedOut).toBe(1);

  fixture.allowExisting = true;
  fixture.organizations = [{ id: 'w', name: 'First', slug: 'first' }];
  await rerender();
  expect(button('e2ee.team.switchAccount')).toBeUndefined();
});

describe('create workspace with an account referral from another device', () => {
  it('previews and dismisses the saved offer without a browser referral code', async () => {
    stable.availability.canCreateFree = false;
    fixture.referralLead = true;
    await render();
    expect(localStorage.getItem('lody:referral')).toBeNull();
    expect(container!.textContent).toContain('referral.offerTitle');
    await click('referral.remove');
    expect(fixture.referralLead).toBe(false);
    expect(container!.textContent).not.toContain('referral.offerTitle');
  });
});

// The mobile app cannot sell a workspace, so the limit replaces the whole form,
// including its way back; the message itself must not become a dead end.
describe('mobile workspace limit', () => {
  beforeEach(() => {
    fixture.mobile = true;
    fixture.allowExisting = true;
    stable.availability.canCreateFree = false;
  });

  it('returns an account with workspaces to its previous workspace', async () => {
    fixture.organizations = [{ id: 'w-team', name: 'Team', slug: 'team' }];
    const navigate = vi.fn(async () => {});
    fixture.router = { navigate } as unknown as AnyRouter;
    await render();
    expect(container!.textContent).toContain('organization.mobileWorkspaceLimitReachedTitle');
    await click('organization.backToPreviousWorkspace');
    expect(navigate).toHaveBeenCalledWith({
      to: '/$workspaceName/chat',
      params: { workspaceName: 'team' },
      replace: true,
    });
  });

  // useOrganization merges encrypted workspaces into the list and prefers the
  // selected one as active; returning there loops back to its control page.
  const vault = { id: 'w-vault', name: 'Vault', slug: 'vault', contentMode: 'e2ee' as const };

  it('never returns to the selected encrypted workspace', async () => {
    fixture.organizations = [vault];
    fixture.activeOrganization = vault;
    writePreferredWorkspaceSlug('vault');
    const navigate = vi.fn(async () => {});
    fixture.router = { navigate } as unknown as AnyRouter;
    await render();
    expect(container!.textContent).toContain('organization.mobileWorkspaceLimitReachedTitle');
    expect(button('organization.backToPreviousWorkspace')).toBeUndefined();
    expect(button('organization.signOut')).toBeDefined();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('returns to an ordinary workspace while an encrypted one is selected', async () => {
    fixture.organizations = [vault, { id: 'w-team', name: 'Team', slug: 'team' }];
    fixture.activeOrganization = vault;
    writePreferredWorkspaceSlug('vault');
    const navigate = vi.fn(async () => {});
    fixture.router = { navigate } as unknown as AnyRouter;
    await render();
    await click('organization.backToPreviousWorkspace');
    expect(navigate).toHaveBeenCalledWith({
      to: '/$workspaceName/chat',
      params: { workspaceName: 'team' },
      replace: true,
    });
  });

  it('still offers the account a way out when it has no workspace to return to', async () => {
    await render();
    expect(container!.textContent).toContain('organization.mobileWorkspaceLimitReachedTitle');
    expect(button('organization.backToPreviousWorkspace')).toBeUndefined();
    await click('organization.signOut');
    expect(fixture.signedOut).toBe(1);
  });

  it('keeps the mobile limit view intact without paid checkout when saved requests exist', async () => {
    savePendingE2eeWorkspace(localStorage, pending);
    const navigate = vi.fn(async () => {});
    fixture.router = { navigate } as unknown as AnyRouter;
    await render();
    expect(container!.textContent).toContain('organization.mobileWorkspaceLimitReachedTitle');
    expect(container!.textContent).not.toContain('organization.createPlusWorkspaceTitle');
    expect(container!.textContent).not.toContain('organization.continueToCheckout');
    expect(input('workspace-name')).toBeNull();
    expect(container!.querySelector('[data-testid="e2ee-creation-requests"]')).not.toBeNull();
    expect(container!.textContent).toContain(pending.name);
    expect(button('e2ee.create.resume')).toBeDefined();
  });
});

it('follows an in-app post-creation redirect through the desktop hash router', async () => {
  fixture.redirect = '/alpha/chat?from=create';
  fixture.organizations = [{ id: 'workspace-a', name: 'Alpha', slug: 'alpha' }];
  const pathname = window.location.pathname;
  window.location.hash = '#/workspace/create';
  const rootRoute = createRootRoute({ component: Outlet });
  const router = createRouter({
    history: createHashHistory(),
    routeTree: rootRoute.addChildren([
      createRoute({
        getParentRoute: () => rootRoute,
        path: '/workspace/create',
        component: Component,
      }),
      createRoute({
        getParentRoute: () => rootRoute,
        path: '/alpha/chat',
        component: () => <div>Workspace chat</div>,
      }),
    ]),
  });
  fixture.router = router;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    await router.load();
    root!.render(<RouterProvider router={router} />);
  });
  expect(window.location.pathname).toBe(pathname);
  expect(window.location.hash).toBe('#/alpha/chat?from=create');
  expect(container.textContent).toBe('Workspace chat');
  router.history.destroy();
  window.location.hash = '';
});

it('submits the workspace form when pressing Enter inside the slug input', async () => {
  await render();
  await typeInto('workspace-name', 'Studio');
  await typeInto('workspace-slug', 'studio');
  const form = container!.querySelector('form')!;
  expect(form).not.toBeNull();
  await act(async () => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  expect(fixture.createOrganization).toHaveBeenCalledWith('Studio', 'studio');
});
