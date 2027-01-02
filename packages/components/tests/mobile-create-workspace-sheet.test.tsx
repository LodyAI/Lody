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
import {
  E2eeRecoveryHostContext,
  type RecoveryPort,
} from '../src/components/settings/e2ee/recovery-port';
import { syntheticRecoveryPort } from '../src/stories/synthetic-recovery-port';

const state = vi.hoisted(() => ({
  createPrepared: vi.fn(),
  reconcilePending: vi.fn(),
  serverCreate: vi.fn(),
  onCreated: vi.fn(),
  onOpenChange: vi.fn(),
  dismiss: () => {},
}));
const labels: Record<string, string> = { 'organization.createWorkspaceNamed': 'Create' };

const flags = vi.hoisted(() => ({
  creationEnabled: true,
  canCreateFree: true,
  slugUnavailable: false,
}));
vi.mock('jotai', async (importOriginal) => ({
  ...(await importOriginal<typeof import('jotai')>()),
  useAtomValue: () => flags.creationEnabled,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: unknown) =>
      labels[key] ?? (typeof fallback === 'string' ? fallback : key),
  }),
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
// As the real one: a closed sheet reads no account.
vi.mock('@/lib/e2ee-account', () => ({
  useE2eeAccountId: (enabled = true) => (enabled ? account.id : null),
}));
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
  useCloudQuery: (operation: { name: string }) =>
    operation.name === 'auth:isWorkspaceSlugAvailable'
      ? { available: !flags.slugUnavailable }
      : { canCreateFree: flags.canCreateFree },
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
vi.mock('@/ui/drawer', () => ({
  Drawer: (props: { children: React.ReactNode; onOpenChange: (open: boolean) => void }) => {
    state.dismiss = () => props.onOpenChange(false);
    return <>{props.children}</>;
  },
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
/** Without one, an encrypted workspace opens right after it was created. */
let recovery: RecoveryPort | undefined;

beforeEach(() => {
  localStorage.clear();
  recovery = undefined;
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

async function renderSheet(open = true) {
  await act(async () => {
    root.render(
      <E2eeRecoveryHostContext.Provider value={recovery ? { port: recovery } : null}>
        <MobileCreateWorkspaceSheet
          open={open}
          onOpenChange={state.onOpenChange}
          onCreated={state.onCreated}
        />
      </E2eeRecoveryHostContext.Provider>
    );
  });
}

describe('mobile encrypted workspace sheet', () => {
  it('moves Next to the slug and never creates while confirming IME text', async () => {
    await renderSheet();
    await typeInto(nameField(), 'Acme');
    await act(async () => nameField().focus());
    const enter = (isComposing: boolean) =>
      act(async () => {
        document.activeElement!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', isComposing, bubbles: true })
        );
      });
    await enter(true);
    expect(document.activeElement).toBe(nameField());
    await enter(false);
    expect(document.activeElement).toBe(slugField());
    await enter(true);
    expect(document.activeElement).toBe(slugField());
    expect(button('Create')?.disabled).toBe(false);
    expect(state.onCreated).not.toHaveBeenCalled();
  });

  it('explains encryption up front and waits for a pause before flagging a short slug', async () => {
    await renderSheet();
    const encryptedChoice = container.querySelector<HTMLButtonElement>(
      '[data-testid="mobile-create-workspace-encrypted"]'
    )!;
    expect(container.textContent).toContain('e2ee.create.label');
    expect(container.textContent).toContain('e2ee.create.encryptedPoint1');
    expect(container.textContent).not.toContain('organization.workspaceSlugError.required');

    await act(async () => encryptedChoice.click());
    expect(encryptedChoice.getAttribute('aria-checked')).toBe('true');

    vi.useFakeTimers();
    try {
      await typeInto(nameField(), 'A');
      await act(async () => {
        vi.advanceTimersByTime(350);
      });
      await typeInto(nameField(), 'Ac');
      await act(async () => {
        vi.advanceTimersByTime(250);
      });
      expect(slugField().value).toBe('ac');
      expect(container.textContent).not.toContain('organization.workspaceSlugError');
      expect(slugField().getAttribute('aria-invalid')).toBeNull();
      expect(button('Create')!.disabled).toBe(true);
      await act(async () => {
        vi.advanceTimersByTime(1000);
      });
      expect(container.textContent).toContain('organization.workspaceSlugError.invalidLength');
      expect(slugField().getAttribute('aria-invalid')).toBe('true');
      await typeInto(nameField(), 'Acme');
      expect(container.textContent).not.toContain('organization.workspaceSlugError');
      expect(container.querySelector('[role="status"]')?.textContent).toBe('');
      expect(button('Create')!.disabled).toBe(false);
      await act(async () => {
        vi.advanceTimersByTime(1000);
      });
      expect(container.querySelector('[role="status"]')?.textContent).toBe('Available');
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves pending intent on transient failure, keeps the form editable, and shows saved requests UI', async () => {
    state.createPrepared.mockRejectedValue(new Error('reply lost'));
    await renderSheet();
    await typeInto(nameField(), 'Private');
    await typeInto(slugField(), 'private-team');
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
    expect(saved[0]).toMatchObject({
      accountId: 'account-A',
      name: 'Private',
      slug: 'private-team',
    });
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
    await typeInto(slugField(), 'private-team');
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

  it('keeps the form while a leftover request takes the last free workspace, then opens it', async () => {
    savePendingE2eeWorkspace(localStorage, {
      accountId: 'account-A',
      requestId: 'leftover-1',
      name: 'Recovered',
      slug: 'recovered',
    });
    const reply = Promise.withResolvers<{ workspaceId: string; slug: string } | null>();
    state.reconcilePending.mockReturnValue(reply.promise);
    await renderSheet();
    flags.canCreateFree = false;
    await renderSheet();
    // A session check starts the resume again.
    account.sessionError = new Error('temporary network drop');
    await renderSheet();
    expect(state.reconcilePending).toHaveBeenCalledTimes(2);
    expect(nameField()).not.toBeNull();
    await act(async () => reply.resolve({ workspaceId: 'ws-recovered', slug: 'recovered' }));
    expect(state.onCreated).toHaveBeenCalledExactlyOnceWith('recovered');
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
    await typeInto(slugField(), 'private-team');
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
    expect(state.onCreated).toHaveBeenCalledWith('private-team');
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
    await typeInto(slugField(), 'private-team');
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
    expect(state.onCreated).toHaveBeenCalledExactlyOnceWith('private-team');
    // Reopening the sheet starts fresh.
    await renderSheet(false);
    await renderSheet();
    expect(container.textContent).not.toContain('e2ee.create.failed');
    expect(nameField().value).toBe('');
  });

  const privateWorkspace = { workspaceId: 'ws-private', name: 'Private', slug: 'private-team' };
  const withoutRecovery: RecoveryPort['plan'] = async () => ({
    hasVault: false,
    replacing: false,
    covered: [{ id: 'ws-private', name: 'Private', status: { kind: 'notSet' } }],
    uncovered: [],
  });
  const recoveryStep = () => container.querySelector('[data-testid="e2ee-recovery-setup"]');
  const createPrivate = async () => {
    await renderSheet();
    await typeInto(nameField(), 'Private');
    await typeInto(slugField(), privateWorkspace.slug);
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="mobile-create-workspace-encrypted"]')!
        .click();
    });
    await act(async () => button('Create')!.click());
  };

  it('offers recovery before the workspace opens, and opens it once when the sheet is closed', async () => {
    const saved =
      Promise.withResolvers<Awaited<ReturnType<NonNullable<RecoveryPort['createWithPasskey']>>>>();
    recovery = syntheticRecoveryPort({
      plan: withoutRecovery,
      createWithPasskey: () => saved.promise,
    });
    state.createPrepared.mockResolvedValue(privateWorkspace);
    await createPrivate();
    expect(nameField()).toBeNull();
    expect(state.onCreated).not.toHaveBeenCalled();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="e2ee-recovery-setup-continue"]')!
        .click();
    });
    await act(async () => state.dismiss());
    expect(state.onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
    expect(state.onCreated).toHaveBeenCalledExactlyOnceWith(privateWorkspace.slug);

    // The system prompt is answered while the sheet slides away.
    await renderSheet(false);
    expect(recoveryStep()).not.toBeNull();
    await act(async () =>
      saved.resolve({
        outcome: 'created',
        vaultId: 'vault-1',
        backup: { outcome: 'Committed', recoverable: true },
      })
    );
    expect(state.onCreated).toHaveBeenCalledTimes(1);
    expect(state.createPrepared).toHaveBeenCalledTimes(1);
  });

  it('does not offer recovery for the workspace of an account that left', async () => {
    recovery = syntheticRecoveryPort({ plan: withoutRecovery });
    state.createPrepared.mockResolvedValue(privateWorkspace);
    await createPrivate();
    expect(recoveryStep()).not.toBeNull();

    account.id = 'account-B';
    account.session = { status: 'authenticated', user: { id: account.id } } as PlatformSessionState;
    await renderSheet();
    expect(recoveryStep()).toBeNull();
    expect(nameField()).not.toBeNull();

    await act(async () => state.dismiss());
    await renderSheet(false);
    expect(recoveryStep()).toBeNull();
    expect(state.onCreated).not.toHaveBeenCalled();
  });

  it('opens a workspace whose sheet was closed before the creation replied', async () => {
    const reply = Promise.withResolvers<typeof privateWorkspace>();
    state.createPrepared.mockReturnValue(reply.promise);
    await createPrivate();
    await act(async () => state.dismiss());
    await renderSheet(false);
    expect(state.onCreated).not.toHaveBeenCalled();
    await act(async () => reply.resolve(privateWorkspace));
    expect(state.onCreated).toHaveBeenCalledExactlyOnceWith(privateWorkspace.slug);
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
