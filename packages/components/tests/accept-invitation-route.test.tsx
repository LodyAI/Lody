// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InvitationPreview } from '@/lib/cloud-api-operations';

type MockSession = {
  data: { user: { id: string; email: string } } | null;
  isPending: boolean;
  isRetrying: boolean;
  error: Error | null;
  refetch: ReturnType<typeof vi.fn>;
};

const mocks = vi.hoisted(() => ({
  invitationId: 'inv-1',
  navigate: vi.fn(),
  getInvitation: vi.fn(),
  acceptInvitation: vi.fn(),
  signOut: vi.fn(),
  previewArgs: [] as unknown[],
  preview: undefined as InvitationPreview | undefined,
  session: null as MockSession | null,
}));

function availablePreview(
  overrides: Partial<Extract<InvitationPreview, { status: 'available' }>> = {}
): InvitationPreview {
  return {
    status: 'available',
    organizationName: 'Acme',
    inviterName: 'Alex',
    recipientEmailMasked: 'a***@example.test',
    role: 'member',
    recipientMatchesSession: true,
    ...overrides,
  };
}

function pendingInvitationResponse(overrides: Record<string, unknown> = {}) {
  return {
    data: {
      id: 'inv-1',
      organizationId: 'org-1',
      organizationName: 'Acme',
      organizationSlug: 'acme',
      inviterEmail: 'owner@example.test',
      email: 'alex@example.test',
      role: 'member',
      status: 'pending',
      expiresAt: new Date(Date.now() + 60_000),
      ...overrides,
    },
    error: null,
  };
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, fallback?: string) => fallback ?? key }),
  Trans: ({ i18nKey }: { i18nKey: string }) => i18nKey,
}));

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: unknown) => ({
    ...(options as object),
    useParams: () => ({ invitationId: mocks.invitationId }),
  }),
  useNavigate: () => mocks.navigate,
}));

const stableAuthClient = {
  organization: {
    getInvitation: mocks.getInvitation,
    acceptInvitation: mocks.acceptInvitation,
  },
};

vi.mock('@lody/platform/react', () => ({
  usePlatformCapability: () => true,
  useCloudQueryState: (_operation: unknown, args: unknown) => {
    mocks.previewArgs.push(args);
    return {
      data: args === 'skip' ? undefined : mocks.preview,
      error: null,
      retry: vi.fn(),
    };
  },
}));

vi.mock('@/hooks/useStableSession', () => ({
  useStableSession: () => mocks.session!,
}));

vi.mock('../src/providers/convex-provider', () => ({
  useAuthClient: () => stableAuthClient,
  useAuthSignOut: () => mocks.signOut,
}));

import { AcceptInvitationComponent } from '../src/routes/invite/$invitationId';
import { AcceptInvitationPage } from '../src/components/pages/accept-invitation-page';

describe('AcceptInvitationComponent', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    mocks.invitationId = 'inv-1';
    mocks.previewArgs = [];
    mocks.preview = availablePreview();
    mocks.session = {
      data: { user: { id: 'u1', email: 'alex@example.test' } },
      isPending: false,
      isRetrying: false,
      error: null,
      refetch: vi.fn(),
    };
    mocks.navigate.mockReset();
    mocks.getInvitation.mockReset();
    mocks.acceptInvitation.mockReset();
    mocks.signOut.mockReset();
    mocks.getInvitation.mockResolvedValue(pendingInvitationResponse());
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  const buttonByText = (label: string) =>
    Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(label));

  it('transitions to error with Retry when acceptInvitation throws instead of spinning forever', async () => {
    mocks.acceptInvitation
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({ data: { id: 'inv-1' }, error: null });

    await act(async () => root.render(<AcceptInvitationComponent />));
    await act(async () => {
      await Promise.resolve();
    });

    const acceptBtn = buttonByText('Accept invitation');
    expect(acceptBtn).toBeDefined();
    await act(async () => acceptBtn!.click());
    await act(async () => {
      await Promise.resolve();
    });

    const retryBtn = buttonByText('Retry');
    expect(retryBtn).toBeDefined();
    await act(async () => retryBtn!.click());
    await act(async () => {
      await Promise.resolve();
    });

    const openBtn = buttonByText('Open workspace');
    expect(openBtn).toBeDefined();
    await act(async () => openBtn!.click());
    expect(mocks.navigate).toHaveBeenCalledTimes(1);
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: '/$workspaceName/chat',
      params: { workspaceName: 'acme' },
    });

    // Clicking Open workspace cleared the 1500ms redirect timer.
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    expect(mocks.navigate).toHaveBeenCalledTimes(1);
  });

  it('does not flash Invitation unavailable when live preview flips to unavailable while acceptInvitation is in flight', async () => {
    let resolveAccept!: (value: { data: { id: string }; error: null }) => void;
    mocks.acceptInvitation.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveAccept = resolve;
        })
    );

    await act(async () => root.render(<AcceptInvitationComponent />));
    await act(async () => {
      await Promise.resolve();
    });

    const acceptBtn = buttonByText('Accept invitation');
    expect(acceptBtn).toBeDefined();
    await act(async () => acceptBtn!.click());

    // Live preview query is skipped once acceptance starts; even if a reactive push
    // delivers `unavailable` before the HTTP response returns, no error may flash.
    expect(mocks.previewArgs.at(-1)).toBe('skip');
    mocks.preview = { status: 'unavailable' };
    await act(async () => root.render(<AcceptInvitationComponent />));
    expect(container.textContent).toContain('Processing invitation');
    expect(container.textContent).not.toContain('Invitation unavailable');

    await act(async () => {
      resolveAccept({ data: { id: 'inv-1' }, error: null });
      await Promise.resolve();
    });

    expect(container.textContent).toContain("You're in");
    expect(container.textContent).not.toContain('Invitation unavailable');
    expect(buttonByText('Open workspace')).toBeDefined();

    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: '/$workspaceName/chat',
      params: { workspaceName: 'acme' },
    });
  });

  it('stays in success state when preview flips unavailable and session refetches before redirect', async () => {
    mocks.acceptInvitation.mockResolvedValueOnce({ data: { id: 'inv-1' }, error: null });
    mocks.getInvitation.mockResolvedValueOnce(pendingInvitationResponse()).mockResolvedValue({
      data: null,
      error: { status: 404, code: 'INVITATION_NOT_FOUND', message: 'Invitation not found' },
    });

    await act(async () => root.render(<AcceptInvitationComponent />));
    await act(async () => {
      await Promise.resolve();
    });
    expect(mocks.getInvitation).toHaveBeenCalledTimes(1);

    await act(async () => buttonByText('Accept invitation')!.click());
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.textContent).toContain("You're in");

    // Simulate post-mutation Convex preview push + Electron session refetch during the 1500ms window.
    mocks.preview = { status: 'unavailable' };
    mocks.session = { ...mocks.session!, isPending: true };
    await act(async () => root.render(<AcceptInvitationComponent />));
    expect(container.textContent).toContain("You're in");
    expect(container.textContent).not.toContain('Invitation unavailable');
    expect(container.textContent).not.toContain('Processing invitation');

    mocks.session = { ...mocks.session!, isPending: false };
    await act(async () => root.render(<AcceptInvitationComponent />));
    await act(async () => {
      await Promise.resolve();
    });
    expect(mocks.getInvitation).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("You're in");
    expect(container.textContent).not.toContain('Invitation unavailable');
  });

  it('resets locked preview state when navigating to a different invitationId', async () => {
    mocks.acceptInvitation.mockResolvedValueOnce({ data: { id: 'inv-1' }, error: null });

    await act(async () => root.render(<AcceptInvitationComponent />));
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => buttonByText('Accept invitation')!.click());
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.textContent).toContain("You're in");
    expect(mocks.previewArgs.at(-1)).toBe('skip');

    mocks.invitationId = 'inv-2';
    mocks.preview = availablePreview({ organizationName: 'Beta Labs' });
    mocks.getInvitation.mockResolvedValueOnce(
      pendingInvitationResponse({
        id: 'inv-2',
        organizationId: 'org-2',
        organizationName: 'Beta Labs',
        organizationSlug: 'beta-labs',
      })
    );

    await act(async () => root.render(<AcceptInvitationComponent />));
    await act(async () => {
      await Promise.resolve();
    });

    expect(mocks.previewArgs.at(-1)).toEqual({ invitationId: 'inv-2' });
    expect(container.textContent).toContain('Beta Labs');
    expect(buttonByText('Accept invitation')).toBeDefined();
  });

  it('orders Back to home before Retry in error states and compares emails in account_mismatch', async () => {
    await act(async () =>
      root.render(
        <AcceptInvitationPage
          state="error"
          errorMessage="Unavailable"
          onRetry={vi.fn()}
          onBackHome={vi.fn()}
        />
      )
    );
    const errorButtons = [...container.querySelectorAll('button')].map((b) => b.textContent);
    expect(errorButtons).toEqual(['Back to home', 'Retry']);

    await act(async () =>
      root.render(
        <AcceptInvitationPage
          state="account_mismatch"
          invitationOrganizationName="PKU Research Lab"
          recipientEmailMasked="h***@nsd.pku.edu.cn"
          currentUserEmail="personal@example.com"
          invitationRole="member"
          onBackHome={vi.fn()}
          onSwitchAccount={vi.fn()}
        />
      )
    );
    expect(container.querySelector('dl')).not.toBeNull();
    expect(container.textContent).toContain('Invited email');
    expect(container.textContent).toContain('h***@nsd.pku.edu.cn');
    expect(container.textContent).toContain('Signed in as');
    expect(container.textContent).toContain('personal@example.com');
    const mismatchButtons = [...container.querySelectorAll('button')].map((b) => b.textContent);
    expect(mismatchButtons).toEqual(['Back to home', 'Switch account']);
  });
});
