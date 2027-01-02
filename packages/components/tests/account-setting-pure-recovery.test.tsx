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
import { WorkspaceOwnershipTransfer } from '../src/components/settings/workspace-ownership-transfer';
import { initI18n } from '../src/i18n';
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
    extra: Partial<AccountSettingsPureProps> = {},
    mobile = false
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
          {mobile ? (
            <ForceMobileLayoutProvider force>
              <AccountSettingsPure {...props} />
            </ForceMobileLayoutProvider>
          ) : (
            <ForceDesktopLayoutProvider>
              <AccountSettingsPure {...props} />
            </ForceDesktopLayoutProvider>
          )}
        </PlatformContext.Provider>
      )
    );
  }

  it('opens the invite form from the creation menu only for eligible members', async () => {
    await renderWorkspace('members', { initialInviteOpen: true, hasAdminPermission: false });
    expect(document.querySelector('#invite-email')).toBeNull();
    await renderWorkspace('members', { initialInviteOpen: true, hasAdminPermission: true });
    expect(document.querySelector('#invite-email')).not.toBeNull();
  });

  it.each([false, true])(
    'draws the page around an unknown workspace without offering its actions (mobile=%s)',
    async (mobile) => {
      await initI18n('en');
      const pending: Partial<AccountSettingsPureProps> = {
        loading: true,
        organization: { id: '', name: '' },
        members: [],
        pendingInvitations: [],
        workspaceJoinRequestsSlot: undefined,
        onRenameOrganization: async () => {},
      };
      const buttons = () =>
        [...container.querySelectorAll('button')].map(
          (button) => button.getAttribute('aria-label') ?? button.textContent
        );

      await renderWorkspace('workspace', pending, mobile);
      expect(container.textContent).toContain('Workspace logo');
      // An empty name would satisfy the typed delete confirmation.
      expect(container.textContent).not.toContain('Delete');
      expect(buttons()).not.toContain('Rename workspace');
      expect(container.querySelector('[role="status"]')).not.toBeNull();
      await renderWorkspace('workspace', { onRenameOrganization: async () => {} }, mobile);
      expect(container.textContent).toContain('Delete');
      expect(buttons()).toContain('Rename workspace');

      await renderWorkspace('members', pending, mobile);
      expect(container.textContent).toContain('Members');

      await renderWorkspace('members', {}, mobile);
      expect(container.textContent).toContain('Alice Example');
      expect(container.querySelector('[role="status"]')).toBeNull();
    }
  );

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

  it('shows workspace placeholder, mismatch hint, and supports Enter to confirm workspace deletion', async () => {
    await initI18n('en');
    const onDeleteOrganization = vi.fn(async () => {});
    await renderWorkspace('workspace', { onDeleteOrganization });

    const trigger = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent === 'Delete Workspace'
    )!;
    await act(async () => trigger.click());

    const input = document.querySelector<HTMLInputElement>('#confirmText')!;
    expect(input.placeholder).toBe('Team');
    expect(document.querySelector('#confirmText-hint')).toBeNull();

    const setInputValue = (value: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };

    await act(async () => setInputValue('team'));
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onDeleteOrganization).not.toHaveBeenCalled();
    expect(document.querySelector('#confirmText-hint')?.textContent).toContain('Team');

    await act(async () => setInputValue('Team'));
    expect(document.querySelector('#confirmText-hint')).toBeNull();
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onDeleteOrganization).toHaveBeenCalledOnce();
  });

  it('shows workspace placeholder and mismatch hint in ownership transfer dialog', async () => {
    await initI18n('en');
    await act(async () =>
      root.render(
        <WorkspaceOwnershipTransfer
          workspaceName="Acme Team"
          currentUserId="owner-1"
          members={[
            { id: 'm1', userId: 'owner-1', role: 'owner', user: { name: 'Owner' } },
            { id: 'm2', userId: 'user-2', role: 'member', user: { name: 'Bob' } },
          ]}
          onTransfer={async () => {}}
        />
      )
    );
    const trigger = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent === 'Transfer'
    )!;
    await act(async () => trigger.click());
    const input = document.querySelector<HTMLInputElement>('input[placeholder="Acme Team"]')!;
    expect(input).not.toBeNull();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(input, 'Acme ');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(document.body.textContent).toContain('Must match “Acme Team” exactly.');
  });
});
