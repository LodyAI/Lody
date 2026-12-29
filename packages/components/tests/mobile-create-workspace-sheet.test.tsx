// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MobileCreateWorkspaceSheet } from '../src/components/mobile/mobile-create-workspace-sheet';
import type { PlatformE2eeWorkspaces, PlatformSessionState } from '@lody/platform';
import {
  createCloudE2eeWorkspaces,
  E2eeActionTimeoutError,
} from '../src/providers/cloud-e2ee-workspaces';
import {
  listPendingE2eeWorkspaces,
  savePendingE2eeWorkspace,
} from '../src/lib/e2ee-workspace-storage';

const state = vi.hoisted(() => ({
  createPrepared: vi.fn(),
  reconcilePending: vi.fn(),
  serverCreate: vi.fn(),
  onCreated: vi.fn(),
  onOpenChange: vi.fn(),
}));
const labels: Record<string, string> = {
  'common.cancel': 'Cancel',
  'common.create': 'Create',
};

const flags = vi.hoisted(() => ({
  creationEnabled: true,
  canCreateFree: true,
  slugUnavailable: false,
}));
vi.mock('jotai', () => ({ useAtomValue: () => flags.creationEnabled }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: unknown) =>
      labels[key] ?? (typeof fallback === 'string' ? fallback : key),
  }),
}));
vi.mock('@/atoms/settings', () => ({
  e2eeWorkspaceCreationFeatureEnabledAtom: 'enabled',
}));
const account = vi.hoisted(() => ({
  id: 'account-A',
  convexAuthenticated: true,
  session: undefined as unknown as PlatformSessionState,
  sessionError: null as Error | null,
}));
vi.mock('@/hooks/useStableSession', () => ({
  useStableSession: () => ({ error: account.sessionError }),
}));
vi.mock('@/lib/e2ee-account', () => ({ useE2eeAccountId: () => account.id }));
vi.mock('@/hooks/use-authenticated-convex', () => ({
  useAuthenticatedConvex: () => ({
    isAuthenticated: account.convexAuthenticated,
    isLoading: !account.convexAuthenticated,
    authSessionId: account.convexAuthenticated ? 'session-1' : null,
    confirmedUnauthenticated: false,
    isRecovering: false,
    claimAutomaticCommand: () => true,
    requestAuthRecovery: () => {},
  }),
}));
vi.mock('@/lib/utils', () => ({
  cn: (...values: unknown[]) => values.filter(Boolean).join(' '),
}));
const platform = vi.hoisted(() => ({ e2eeWorkspaces: undefined as unknown }));
vi.mock('@lody/platform/react', () => ({
  useCloudQuery: () => ({ canCreateFree: flags.canCreateFree }),
  usePlatform: () => platform,
  usePlatformSession: () => account.session,
}));
vi.mock('@/lib/create-e2ee-workspace', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/create-e2ee-workspace')>();
  return {
    ...actual,
    createPreparedE2eeWorkspace: (...args: unknown[]) => state.createPrepared(...args),
    reconcilePendingE2eeWorkspaces: (...args: unknown[]) => state.reconcilePending(...args),
  };
});
vi.mock('@/hooks/use-keyboard-aware-scroll-into-view', () => ({
  useKeyboardAwareSheet: () => ({
    contentClassName: '',
    scrollRef: { current: null },
    scrollStyle: {},
  }),
}));
vi.mock('../src/components/mobile/use-vertical-division', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/components/mobile/use-vertical-division')>()),
  useFoldAwareSheetHeight: () => 90,
}));
vi.mock('../src/hooks/useOrganization', () => ({
  useOrganization: () => ({
    createOrganization: vi.fn(),
    deleteOrganization: vi.fn(async () => undefined),
  }),
}));
vi.mock('../src/hooks/useWorkspaceSlugField', async () => {
  const { useCallback, useState } = await import('react');
  return {
    useWorkspaceSlugField: () => {
      const [slug, setSlug] = useState('');
      const resetSlug = useCallback(() => setSlug(''), []);
      const taken = flags.slugUnavailable || slug === 'taken-slug';
      return {
        slug,
        setSlug,
        resetSlug,
        canReset: false,
        isChecking: false,
        isAvailable: !taken,
        error: taken ? 'unavailable' : slug ? null : 'required',
      };
    },
  };
});
vi.mock('@/ui/drawer', () => ({
  Drawer: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  DrawerContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
  DrawerTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
  DrawerClose: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@lody/ui/button', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
}));
vi.mock('@lody/ui/input', () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
}));
vi.mock('@lody/ui/field', () => ({
  Field: {
    Label: ({ children, ...props }: React.LabelHTMLAttributes<HTMLLabelElement>) => (
      <label {...props}>{children}</label>
    ),
  },
}));
vi.mock('@lody/ui/alert', () => ({
  Alert: {
    Root: ({ children }: { children: React.ReactNode }) => <div role="alert">{children}</div>,
    Title: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    Description: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    Actions: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  },
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  localStorage.clear();
  flags.creationEnabled = true;
  flags.canCreateFree = true;
  flags.slugUnavailable = false;
  account.id = 'account-A';
  account.convexAuthenticated = true;
  account.session = { status: 'authenticated', user: { id: 'account-A' } } as PlatformSessionState;
  account.sessionError = null;
  // The real account guard reads the same session as the sheet.
  platform.e2eeWorkspaces = createCloudE2eeWorkspaces({
    session: () => account.session,
    prepareCreation: async (request) => ({
      ...request,
      genesisRecordHex: 'aa',
      genesisHashHex: 'bb'.repeat(32),
      deviceCredentialHash: 'cc',
    }),
    remote: { create: state.serverCreate } as unknown as PlatformE2eeWorkspaces,
    refreshWorkspaces: async () => {},
  });
  state.createPrepared.mockReset();
  state.reconcilePending.mockReset();
  state.reconcilePending.mockResolvedValue(null);
  state.serverCreate.mockReset();
  state.onCreated.mockReset();
  state.onOpenChange.mockReset();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const button = (label: string) =>
  [...container.querySelectorAll('button')].find((item) => item.textContent === label);
const nameField = () => container.querySelector<HTMLInputElement>('#mobile-create-workspace-name')!;
const slugField = () => container.querySelector<HTMLInputElement>('#mobile-create-workspace-slug')!;
const typeInto = (field: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });

async function renderSheet() {
  await act(async () => {
    root.render(
      <MobileCreateWorkspaceSheet
        open
        onOpenChange={state.onOpenChange}
        onCreated={state.onCreated}
      />
    );
  });
}

describe('mobile encrypted workspace sheet', () => {
  it('discloses the encrypted mode costs like desktop and holds "required" until a name is typed', async () => {
    await renderSheet();
    const encryptedChoice = container.querySelector<HTMLButtonElement>(
      '[data-testid="mobile-create-workspace-encrypted"]'
    )!;
    expect(container.textContent).toContain('e2ee.create.encryptedPoint1');
    expect(container.textContent).not.toContain('e2ee.create.lossWarning');
    expect(container.textContent).not.toContain('organization.workspaceSlugError.required');

    await act(async () => encryptedChoice.click());
    expect(encryptedChoice.getAttribute('aria-checked')).toBe('true');
    expect(container.textContent).toContain('e2ee.create.lossWarning');

    await typeInto(nameField(), '工作区');
    expect(container.textContent).toContain('organization.workspaceSlugError.required');
  });

  it('preserves pending intent on transient failure, keeps the form editable, and shows saved requests UI', async () => {
    state.createPrepared.mockRejectedValue(new Error('reply lost'));
    await renderSheet();
    await typeInto(nameField(), 'Private');
    await typeInto(slugField(), 'private');
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="mobile-create-workspace-encrypted"]')!
        .click();
    });
    await act(async () => {
      button('Create')!.click();
      await Promise.resolve();
    });
    const saved = listPendingE2eeWorkspaces(localStorage, 'account-A');
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ accountId: 'account-A', name: 'Private', slug: 'private' });
    expect(nameField().disabled).toBe(false);
    expect(container.textContent).toContain('e2ee.create.failed');
    expect(container.querySelector('[data-testid="e2ee-creation-requests"]')).not.toBeNull();
  });

  it('does not hijack navigation when E2EE creation is disabled and keeps saved requests manageable', async () => {
    flags.creationEnabled = false;
    savePendingE2eeWorkspace(localStorage, {
      accountId: 'account-A',
      requestId: 'disabled-1',
      name: 'Saved Encrypted',
      slug: 'saved-encrypted',
    });
    state.reconcilePending.mockResolvedValue({
      workspaceId: 'ws-recovered',
      slug: 'saved-encrypted',
    });
    await renderSheet();
    expect(state.reconcilePending).not.toHaveBeenCalled();
    expect(state.onCreated).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="e2ee-creation-requests"]')).not.toBeNull();
  });

  it('clears fresh pending intent when preparation is cancelled before submission', async () => {
    state.createPrepared.mockRejectedValue(new Error('e2ee_creation_cancelled'));
    await renderSheet();
    await typeInto(nameField(), 'Private');
    await typeInto(slugField(), 'private');
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="mobile-create-workspace-encrypted"]')!
        .click();
    });
    await act(async () => {
      button('Create')!.click();
      await Promise.resolve();
    });
    expect(listPendingE2eeWorkspaces(localStorage, 'account-A')).toEqual([]);
    expect(container.textContent).not.toContain('e2ee.create.failed');
  });

  it('silently reconciles a leftover pending request on open and enters the workspace', async () => {
    savePendingE2eeWorkspace(localStorage, {
      accountId: 'account-A',
      requestId: 'leftover-1',
      name: 'Recovered',
      slug: 'recovered',
    });
    state.reconcilePending.mockResolvedValue({
      workspaceId: 'ws-recovered',
      slug: 'recovered',
    });
    await renderSheet();
    expect(state.reconcilePending).toHaveBeenCalledTimes(1);
    expect(state.onOpenChange).toHaveBeenCalledWith(false);
    expect(state.onCreated).toHaveBeenCalledWith('recovered');
  });

  it('preserves pending intent on timeout, unlocks the sheet, and reuses the same requestId on retry', async () => {
    const seenRequestIds: string[] = [];
    state.createPrepared.mockImplementation(
      async (_port: unknown, _storage: unknown, intent: { requestId: string; slug: string }) => {
        seenRequestIds.push(intent.requestId);
        if (seenRequestIds.length === 1) throw new E2eeActionTimeoutError('create', 30_000);
        return { workspaceId: 'ws-mobile-claimed', slug: intent.slug };
      }
    );
    await renderSheet();
    await typeInto(nameField(), 'Private');
    await typeInto(slugField(), 'private');
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="mobile-create-workspace-encrypted"]')!
        .click();
    });
    await act(async () => {
      button('Create')!.click();
      await Promise.resolve();
    });
    const saved = listPendingE2eeWorkspaces(localStorage, 'account-A');
    expect(saved).toHaveLength(1);
    expect(nameField().disabled).toBe(false);
    expect(container.textContent).toContain('e2ee.create.timeout');

    // Even if the server now marks the slug taken and the free slot full, retry resumes cleanly.
    flags.canCreateFree = false;
    flags.slugUnavailable = true;
    await renderSheet();
    expect(button('Create')!.disabled).toBe(false);
    await act(async () => {
      button('Create')!.click();
      await Promise.resolve();
    });
    expect(seenRequestIds).toEqual([saved[0]!.requestId, saved[0]!.requestId]);
    expect(state.onCreated).toHaveBeenCalledWith('private');
  });

  it('waits for Convex auth readiness before reconciling a leftover pending request', async () => {
    account.convexAuthenticated = false;
    savePendingE2eeWorkspace(localStorage, {
      accountId: 'account-A',
      requestId: 'leftover-auth',
      name: 'Recovered',
      slug: 'recovered',
    });
    state.reconcilePending.mockResolvedValue({
      workspaceId: 'ws-recovered-auth',
      slug: 'recovered',
    });
    await renderSheet();
    expect(state.reconcilePending).not.toHaveBeenCalled();
    expect(state.onCreated).not.toHaveBeenCalled();

    account.convexAuthenticated = true;
    await renderSheet();
    expect(state.reconcilePending).toHaveBeenCalledTimes(1);
    expect(state.onOpenChange).toHaveBeenCalledWith(false);
    expect(state.onCreated).toHaveBeenCalledWith('recovered');
  });

  it('enters a workspace whose creation reply arrived during a failing session check once it recovers', async () => {
    const actual = await vi.importActual<typeof import('../src/lib/create-e2ee-workspace')>(
      '../src/lib/create-e2ee-workspace'
    );
    state.createPrepared.mockImplementation(actual.createPreparedE2eeWorkspace);
    state.reconcilePending.mockImplementation(actual.reconcilePendingE2eeWorkspaces);
    const hash = 'bb'.repeat(32);
    const requestIds: string[] = [];
    let deliverReply!: () => void;
    const reply = new Promise<void>((resolve) => {
      deliverReply = resolve;
    });
    state.serverCreate.mockImplementation(
      async ({ requestId, name, slug }: { requestId: string; name: string; slug: string }) => {
        requestIds.push(requestId);
        if (requestIds.length === 1) await reply;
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
      }
    );
    await renderSheet();
    await typeInto(nameField(), 'Private');
    await typeInto(slugField(), 'private');
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="mobile-create-workspace-encrypted"]')!
        .click();
    });
    await act(async () => button('Create')!.click());
    const authenticated = account.session;
    account.session = { status: 'loading' };
    await renderSheet();
    await act(async () => deliverReply());
    expect(state.onCreated).not.toHaveBeenCalled();

    account.session = authenticated;
    await renderSheet();
    expect(requestIds).toHaveLength(2);
    expect(new Set(requestIds).size).toBe(1);
    expect(state.onOpenChange).toHaveBeenCalledWith(false);
    expect(state.onCreated).toHaveBeenCalledExactlyOnceWith('private');
    // Reopening the sheet starts fresh.
    expect(container.textContent).not.toContain('e2ee.create.failed');
    expect(nameField().value).toBe('');
  });

  it('does not auto-reconcile or hijack navigation after a timed-out request once the user edits the sheet', async () => {
    state.createPrepared.mockRejectedValue(new E2eeActionTimeoutError('create', 30_000));
    state.reconcilePending.mockResolvedValue({
      workspaceId: 'ws-alpha',
      slug: 'alpha',
    });
    await renderSheet();
    await typeInto(nameField(), 'Alpha');
    await typeInto(slugField(), 'alpha');
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="mobile-create-workspace-encrypted"]')!
        .click();
    });
    await act(async () => {
      button('Create')!.click();
      await Promise.resolve();
    });
    expect(state.createPrepared).toHaveBeenCalledTimes(1);

    // User switches to creating Beta; session check recovery must not auto-resume Alpha.
    await typeInto(nameField(), 'Beta');
    await typeInto(slugField(), 'beta');
    account.sessionError = new Error('temporary network drop');
    await renderSheet();
    account.sessionError = null;
    await renderSheet();
    expect(state.createPrepared).toHaveBeenCalledTimes(1);
    expect(state.reconcilePending).not.toHaveBeenCalled();
    expect(state.onCreated).not.toHaveBeenCalled();
    expect(nameField().value).toBe('Beta');
    expect(container.querySelector('[data-testid="e2ee-creation-requests"]')).not.toBeNull();
  });
});
