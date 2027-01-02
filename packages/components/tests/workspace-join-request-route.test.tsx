// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initI18n } from '../src/i18n';

const mocks = vi.hoisted(() => ({
  token: 'open-token',
  navigate: vi.fn(),
  query: vi.fn(),
  queryError: null as Error | null,
  retry: vi.fn(),
  submit: vi.fn(),
  session: null as null | {
    user: { id?: string; email: string; emailVerified?: boolean };
  },
  sessionFlags: {
    isPending: false,
    isRetrying: false,
    isOptimistic: false,
  },
  authClient: {
    id: 'auth-client',
    getSession: vi.fn().mockResolvedValue({ data: { user: { email: 'member@example.com' } } }),
    sendVerificationEmail: vi.fn().mockResolvedValue({ data: null, error: null }),
  },
  signOutWithoutRedirect: vi.fn().mockResolvedValue({ ok: true }),
  /** What a browser gets only once it is signed in. */
  joinRuntime: undefined as undefined | object,
}));

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: Record<string, unknown>) => ({
    ...options,
    useParams: () => ({ token: mocks.token }),
  }),
  useNavigate: () => mocks.navigate,
}));

vi.mock('@lody/platform/react', () => ({
  usePlatform: () => ({ e2eeWorkspaces: { runtime: mocks.joinRuntime } }),
  useCloudMutation: () => mocks.submit,
  useCloudQuery: (...args: unknown[]) => mocks.query(...args),
  useCloudQueryState: (...args: unknown[]) => ({
    data: mocks.queryError ? undefined : mocks.query(...args),
    error: mocks.queryError,
    retry: mocks.retry,
  }),
  usePlatformCapability: () => true,
}));

vi.mock('../src/hooks/useStableSession', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/hooks/useStableSession')>()),
  useStableSession: () => ({ data: mocks.session, ...mocks.sessionFlags }),
}));

vi.mock('../src/providers/convex-provider', () => ({
  useAuthClient: () => mocks.authClient,
}));

vi.mock('../src/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/auth')>()),
  signOutWithoutRedirect: (...args: unknown[]) => mocks.signOutWithoutRedirect(...args),
}));

import { WorkspaceJoinRequestRoute } from '../src/routes/join/$token';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const linkSecret = 'c3ludGhldGljLXNlY3JldA';
const pressIn = (container: HTMLElement, label: string) =>
  act(async () => {
    const button = [...container.querySelectorAll('button')].find(
      ({ textContent }) => textContent === label
    );
    if (!button) throw new Error(`missing “${label}” in: ${container.textContent}`);
    button.click();
  });
/** The page offers the app first; this browser is only used once the person says it is theirs. */
const joinInThisBrowser = async (container: HTMLElement) => {
  await pressIn(container, 'Use this browser instead');
  await pressIn(container, 'Yes, it’s mine');
};
const signedInBrowser = {
  pendingMemberJoin: async () => null,
  prepareMemberJoin: async () => {
    throw new Error('not asked to join');
  },
  claimMemberJoin: async () => ({ state: 'pending', ready: false }),
};

describe('WorkspaceJoinRequestRoute', () => {
  afterEach(() => {
    vi.clearAllMocks();
    mocks.queryError = null;
    mocks.session = null;
    mocks.sessionFlags = { isPending: false, isRetrying: false, isOptimistic: false };
    mocks.token = 'open-token';
    mocks.joinRuntime = undefined;
    window.location.hash = '';
    window.sessionStorage.clear();
  });

  it.each(['ordinary', 'encrypted'])(
    'opens the second encrypted invitation after an %s invitation without a page reload',
    async (first) => {
      await initI18n('en');
      const offer = {
        version: 2,
        workspaceId: 'team-a',
        genesisHash: '11'.repeat(32),
        endorser: '22'.repeat(32),
        token: '33'.repeat(32),
        mode: 'link',
        expiresAt: 9000000000000,
        checkpointPosition: 0,
        checkpointHash: '11'.repeat(32),
      };
      const next = { ...offer, workspaceId: 'team-b', token: '44'.repeat(32) };
      const props = (value: typeof offer) => ({
        status: 'available',
        offer: value,
        workspaceName: value.workspaceId,
        workspaceSlug: value.workspaceId,
        recipientEmailMasked: null,
        matchesRecipient: null,
      });
      mocks.query.mockImplementation((_operation, args) =>
        args.token === offer.token
          ? props(offer)
          : args.token === next.token
            ? props(next)
            : {
                status: 'available',
                workspaceName: 'ordinary',
                workspaceSlug: 'ordinary',
                expiresAt: 9000000000000,
                viewer: null,
              }
      );
      mocks.token = first === 'ordinary' ? 'open-token' : offer.token;
      const link = (value: typeof offer) =>
        `e2ee=${encodeURIComponent(JSON.stringify(value))}&s=${linkSecret}`;
      window.location.hash = first === 'ordinary' ? '' : link(offer);
      const container = document.createElement('div');
      document.body.append(container);
      const root = createRoot(container);
      try {
        await act(async () => root.render(<WorkspaceJoinRequestRoute />));
        mocks.token = next.token;
        window.location.hash = link(next);
        await act(async () => root.render(<WorkspaceJoinRequestRoute />));
        expect(container.textContent).toContain('team-b');
        expect(container.textContent).not.toContain('team-a');
        await joinInThisBrowser(container);
        await pressIn(container, 'Sign in or register');
        expect(mocks.navigate.mock.calls.at(-1)?.[0].search.redirect).toBe(
          `/join/${next.token}#e2ee=${encodeURIComponent(JSON.stringify(next))}`
        );
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    }
  );

  it('loads the public preview before authentication and preserves the join URL on sign-in', async () => {
    await initI18n('en');
    mocks.query.mockReturnValue({
      status: 'available',
      workspaceName: 'PKU Research Lab',
      workspaceSlug: 'pku',
      expiresAt: 9_000_000_000_000_000,
      viewer: null,
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<WorkspaceJoinRequestRoute />);
    });
    expect(mocks.query).toHaveBeenCalledOnce();

    const continueButton = container.querySelector('button');
    expect(continueButton).not.toBeNull();
    await act(async () => continueButton?.click());
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: '/login',
      search: { redirect: '/join/open-token', view: 'email' },
    });

    await act(async () => root.unmount());
    container.remove();
  });

  it('signs out without redirect before the host preserves the join URL for verification', async () => {
    await initI18n('en');
    mocks.session = { user: { email: 'member@example.com' } };
    mocks.query.mockReturnValue({
      status: 'available',
      workspaceName: 'PKU Research Lab',
      workspaceSlug: 'pku',
      expiresAt: 9_000_000_000_000_000,
      viewer: {
        emailVerified: false,
        alreadyMember: false,
        request: null,
      },
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<WorkspaceJoinRequestRoute />);
    });

    const verifyButton = container.querySelector('button');
    expect(verifyButton).not.toBeNull();
    await act(async () => verifyButton?.click());

    expect(mocks.signOutWithoutRedirect).toHaveBeenCalledWith(mocks.authClient);
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: '/login',
      search: { redirect: '/join/open-token', view: 'email' },
    });
    expect(mocks.signOutWithoutRedirect.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.navigate.mock.invocationCallOrder[0]
    );

    await act(async () => root.unmount());
    container.remove();
  });

  it('shows an error state with retry when the join-link preview query fails', async () => {
    await initI18n('en');
    mocks.queryError = new Error('backend unavailable');
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<WorkspaceJoinRequestRoute />);
    });

    const retryButton = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Retry'
    );
    expect(retryButton).toBeTruthy();
    const buttonLabels = [...container.querySelectorAll('button')].map((b) => b.textContent);
    expect(buttonLabels).toEqual(['Back to home', 'Retry']);
    await act(async () => retryButton!.click());
    expect(mocks.retry).toHaveBeenCalledOnce();

    await act(async () => root.unmount());
    container.remove();
  });

  it('keeps the form and user text intact with an inline alert when submitting fails, and lets pending users navigate home', async () => {
    await initI18n('en');
    mocks.session = { user: { id: 'user-1', email: 'member@example.com', emailVerified: true } };
    mocks.query.mockReturnValue({
      status: 'available',
      workspaceName: 'PKU Research Lab',
      workspaceSlug: 'pku',
      expiresAt: 9_000_000_000_000_000,
      viewer: {
        emailVerified: true,
        alreadyMember: false,
        request: null,
      },
    });
    mocks.submit.mockRejectedValueOnce(new Error('network down')).mockResolvedValueOnce(undefined);

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(<WorkspaceJoinRequestRoute />);
      });

      const textarea = container.querySelector<HTMLTextAreaElement>('#join-request-reason')!;
      expect(textarea).not.toBeNull();
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
          textarea,
          'Joining to collaborate on experiments.'
        );
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(container.textContent).toContain('38 / 1000');

      const submitBtn = [...container.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('Submit request')
      )!;
      await act(async () => submitBtn.click());
      await act(async () => {
        await Promise.resolve();
      });

      const textareaAfterFail =
        container.querySelector<HTMLTextAreaElement>('#join-request-reason')!;
      expect(textareaAfterFail).not.toBeNull();
      expect(textareaAfterFail.value).toBe('Joining to collaborate on experiments.');
      expect(textareaAfterFail.getAttribute('aria-invalid')).toBe('true');
      const alert = container.querySelector('[role="alert"]');
      expect(alert).not.toBeNull();
      expect(alert!.textContent).toContain('Unable to submit this request');

      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
          textareaAfterFail,
          'Joining to collaborate on experiments (updated).'
        );
        textareaAfterFail.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(container.querySelector('[role="alert"]')).toBeNull();
      const retrySubmitBtn = [...container.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('Submit request')
      )!;
      await act(async () => retrySubmitBtn.click());
      await act(async () => {
        await Promise.resolve();
      });
      expect(mocks.submit).toHaveBeenCalledTimes(2);

      mocks.query.mockReturnValue({
        status: 'available',
        workspaceName: 'PKU Research Lab',
        workspaceSlug: 'pku',
        expiresAt: 9_000_000_000_000_000,
        viewer: {
          emailVerified: true,
          alreadyMember: false,
          request: { status: 'pending', reason: 'Joining' },
        },
      });
      await act(async () => {
        root.render(<WorkspaceJoinRequestRoute />);
      });
      const backHome = [...container.querySelectorAll('button')].find(
        (b) => b.textContent === 'Back to home'
      );
      expect(backHome).toBeDefined();
      await act(async () => backHome!.click());
      expect(mocks.navigate).toHaveBeenCalledWith({ to: '/' });
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it('does not offer email-verification sign-out for an encrypted invitation while the session is optimistic or retrying', async () => {
    await initI18n('en');
    const offer = {
      version: 2,
      workspaceId: 'team-a',
      genesisHash: '11'.repeat(32),
      endorser: '22'.repeat(32),
      token: '33'.repeat(32),
      mode: 'email',
      expiresAt: 9_000_000_000_000,
      checkpointPosition: 0,
      checkpointHash: '11'.repeat(32),
    };
    mocks.token = offer.token;
    window.location.hash = 'e2ee=' + encodeURIComponent(JSON.stringify(offer));
    mocks.session = { user: { id: 'user-1', email: 'member@example.com' } };
    mocks.sessionFlags = { isPending: false, isRetrying: false, isOptimistic: true };
    mocks.query.mockReturnValue({
      status: 'available',
      offer,
      workspaceName: 'Encrypted Team',
      workspaceSlug: 'encrypted-team',
      recipientEmailMasked: 'm***@example.com',
      matchesRecipient: true,
    });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<WorkspaceJoinRequestRoute />));
      expect(
        [...container.querySelectorAll('button')].find((b) => b.textContent === 'Send the email')
      ).toBeUndefined();
      expect(container.textContent).not.toContain('Confirm your email address first');
      expect(mocks.signOutWithoutRedirect).not.toHaveBeenCalled();

      mocks.session = { user: { id: 'user-1', email: 'member@example.com', emailVerified: true } };
      mocks.sessionFlags = { isPending: false, isRetrying: false, isOptimistic: false };
      await act(async () => root.render(<WorkspaceJoinRequestRoute />));
      expect(
        [...container.querySelectorAll('button')].find((b) => b.textContent === 'Send the email')
      ).toBeUndefined();
      expect(
        [...container.querySelectorAll('button')].find((b) => b.textContent === 'Open in Lody')
      ).toBeDefined();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it('starts email verification without signing out on an encrypted join route and never leaks #s= into callbackURL', async () => {
    await initI18n('en');
    const offer = {
      version: 2,
      workspaceId: 'team-a',
      genesisHash: '11'.repeat(32),
      endorser: '22'.repeat(32),
      token: '33'.repeat(32),
      mode: 'link',
      expiresAt: 9_000_000_000_000,
      checkpointPosition: 0,
      checkpointHash: '11'.repeat(32),
    };
    mocks.token = offer.token;
    mocks.joinRuntime = signedInBrowser;
    window.location.hash = `e2ee=${encodeURIComponent(JSON.stringify(offer))}&s=${linkSecret}`;
    mocks.session = { user: { id: 'user-1', email: 'member@example.com', emailVerified: false } };
    mocks.sessionFlags = { isPending: false, isRetrying: false, isOptimistic: false };
    mocks.query.mockReturnValue({
      status: 'available',
      offer,
      workspaceName: 'Encrypted Team',
      workspaceSlug: 'encrypted-team',
      recipientEmailMasked: null,
      matchesRecipient: true,
    });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<WorkspaceJoinRequestRoute />));
      await joinInThisBrowser(container);
      await pressIn(container, 'Send the email');
      expect(mocks.signOutWithoutRedirect).not.toHaveBeenCalled();
      expect(mocks.authClient.sendVerificationEmail).toHaveBeenCalledOnce();
      const call = mocks.authClient.sendVerificationEmail.mock.calls[0]![0] as {
        email: string;
        callbackURL: string;
      };
      expect(call.email).toBe('member@example.com');
      expect(call.callbackURL).toContain('/email-verified');
      expect(call.callbackURL).not.toContain(linkSecret);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it('invokes sendVerificationEmail directly on a Better Auth-style Proxy without accessing .call', async () => {
    await initI18n('en');
    const offer = {
      version: 2,
      workspaceId: 'team-a',
      genesisHash: '11'.repeat(32),
      endorser: '22'.repeat(32),
      token: '33'.repeat(32),
      mode: 'email',
      expiresAt: 9_000_000_000_000,
      checkpointPosition: 0,
      checkpointHash: '11'.repeat(32),
    };
    const proxyCalls: Array<{ path: string; args: unknown[] }> = [];
    const makeProxy = (path: string): unknown =>
      new Proxy(() => {}, {
        get(_target, prop) {
          if (prop === 'then') return undefined;
          if (prop === 'call' || prop === 'apply' || prop === 'bind') {
            throw new Error(
              `Must not access Function.prototype.${String(prop)} on Better Auth proxy`
            );
          }
          return makeProxy(`${path}/${String(prop)}`);
        },
        apply(_target, _thisArg, args) {
          proxyCalls.push({ path, args });
          if (path === '/getSession') {
            return Promise.resolve({ data: { user: { email: 'proxy@example.com' } } });
          }
          return Promise.resolve({ data: null, error: null });
        },
      });
    const originalAuthClient = mocks.authClient;
    mocks.authClient = makeProxy('') as typeof mocks.authClient;
    mocks.token = offer.token;
    mocks.joinRuntime = signedInBrowser;
    window.location.hash = `e2ee=${encodeURIComponent(JSON.stringify(offer))}`;
    mocks.session = { user: { id: 'user-1', email: 'proxy@example.com', emailVerified: false } };
    mocks.sessionFlags = { isPending: false, isRetrying: false, isOptimistic: false };
    mocks.query.mockReturnValue({
      status: 'available',
      offer,
      workspaceName: 'Encrypted Team',
      workspaceSlug: 'encrypted-team',
      recipientEmailMasked: 'p***@example.com',
      matchesRecipient: true,
    });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<WorkspaceJoinRequestRoute />));
      await joinInThisBrowser(container);
      await pressIn(container, 'Send the email');
      expect(mocks.signOutWithoutRedirect).not.toHaveBeenCalled();
      expect(proxyCalls.map((entry) => entry.path)).toEqual([
        '/getSession',
        '/sendVerificationEmail',
      ]);
      const payload = proxyCalls[1]!.args[0] as { email: string; callbackURL: string };
      expect(payload.email).toBe('proxy@example.com');
      expect(payload.callbackURL).toContain('/email-verified');
    } finally {
      mocks.authClient = originalAuthClient;
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
