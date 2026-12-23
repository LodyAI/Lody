// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlatformContext } from '@lody/platform/react';
import { ForceDesktopLayoutProvider, ForceMobileLayoutProvider } from '../src/hooks/use-mobile';
import {
  AccountSettingsPure,
  type AccountSettingsPureProps,
} from '../src/components/settings/account-setting-pure';
import { TEST_CLOUD_PLATFORM } from './test-platform';

vi.mock('@tanstack/react-router', () => ({
  useRouter: () => ({ navigate: vi.fn() }),
}));

describe('AccountSettingsPure recovery section', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  async function renderAccount(options: { mobile: boolean; onOpenRecovery?: () => void }) {
    const noop = async () => {};
    const props: AccountSettingsPureProps = {
      surface: 'account',
      currentUser: { id: 'me', name: 'Me' },
      organization: { id: 'workspace', name: 'Team' },
      role: 'owner',
      hasAdminPermission: true,
      members: [],
      pendingInvitations: [],
      onSignOut: noop,
      onInviteMember: async () => null,
      onRemoveMember: noop,
      onUpdateRole: noop,
      onCopyInviteLink: noop,
      onCancelInvitation: noop,
      onLeaveOrganization: noop,
      onDeleteOrganization: noop,
      onDeleteAccount: noop,
      onOpenRecovery: options.onOpenRecovery,
      getInviteLink: () => '',
    };
    const page = <AccountSettingsPure {...props} />;
    await act(async () =>
      root.render(
        <PlatformContext.Provider value={TEST_CLOUD_PLATFORM}>
          {options.mobile ? (
            <ForceMobileLayoutProvider force>{page}</ForceMobileLayoutProvider>
          ) : (
            <ForceDesktopLayoutProvider>{page}</ForceDesktopLayoutProvider>
          )}
        </PlatformContext.Provider>
      )
    );
  }

  it.each([false, true])(
    'renders the recovery row inside Account settings only when onOpenRecovery is provided (mobile=%s)',
    async (mobile) => {
      await renderAccount({ mobile });
      expect(container.querySelector('[data-testid="e2ee-account-recovery"]')).toBeNull();

      const onOpenRecovery = vi.fn();
      await renderAccount({ mobile, onOpenRecovery });
      const button = container.querySelector<HTMLButtonElement>(
        '[data-testid="e2ee-account-recovery"]'
      );
      expect(button).not.toBeNull();
      act(() => button!.click());
      expect(onOpenRecovery).toHaveBeenCalledTimes(1);
    }
  );
});

describe('AccountSettingsPure workspace General and Members', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  async function renderWorkspace(
    surface: 'workspace' | 'members',
    extra: Partial<AccountSettingsPureProps> = {}
  ) {
    const noop = async () => {};
    const props: AccountSettingsPureProps = {
      surface,
      currentUser: { id: 'me', name: 'Me' },
      organization: { id: 'workspace', name: 'Team' },
      role: 'owner',
      hasAdminPermission: true,
      members: [
        { id: 'member-1', userId: 'alice', role: 'member', user: { name: 'Alice Example' } },
      ],
      pendingInvitations: [
        { id: 'invite-1', email: 'bob@example.com', role: 'member', status: 'pending' },
      ] as AccountSettingsPureProps['pendingInvitations'],
      workspaceJoinRequestsSlot: <div data-testid="join-requests" />,
      onSignOut: noop,
      onInviteMember: async () => null,
      onRemoveMember: noop,
      onUpdateRole: noop,
      onCopyInviteLink: noop,
      onCancelInvitation: noop,
      onLeaveOrganization: noop,
      onDeleteOrganization: noop,
      onDeleteAccount: noop,
      getInviteLink: () => '',
      ...extra,
    };
    await act(async () =>
      root.render(
        <PlatformContext.Provider value={TEST_CLOUD_PLATFORM}>
          <ForceDesktopLayoutProvider>
            <AccountSettingsPure {...props} />
          </ForceDesktopLayoutProvider>
        </PlatformContext.Provider>
      )
    );
  }

  it('keeps people off the General page', async () => {
    await renderWorkspace('workspace');

    expect(container.textContent).not.toContain('Alice Example');
    expect(container.textContent).not.toContain('bob@example.com');
    expect(container.querySelector('[data-testid="join-requests"]')).toBeNull();
  });

  it('lists members, invitations and join requests on the Members page', async () => {
    await renderWorkspace('members');

    expect(container.textContent).toContain('Alice Example');
    expect(container.textContent).toContain('bob@example.com');
    expect(container.querySelector('[data-testid="join-requests"]')).not.toBeNull();
  });

  it('lists an encrypted workspace from its ledger, with the account list only as its fallback', async () => {
    await renderWorkspace('members', {
      encryptedMembersSlot: () => <p>Verified member</p>,
    });
    expect(container.textContent).toContain('Verified member');
    expect(container.textContent).not.toContain('Alice Example');

    await renderWorkspace('members', { encryptedMembersSlot: (accountList) => accountList });
    expect(container.textContent).toContain('Alice Example');
  });
});
