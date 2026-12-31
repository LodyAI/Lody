import { runConfirmedAction } from '@/lib/run-confirmed-action';
import { useLegacyWorkspaceMutation } from '@/hooks/use-legacy-workspace-query';
import { useReferralPolicyRefresh } from '@/hooks/use-referral-policy-refresh';
import { useSeatInvitePreviewRefresh } from '@/hooks/use-seat-invite-preview-refresh';
import { useOpenSettings } from '@/hooks/use-open-settings';
import { text as uiText } from '@lody/ui/tokens/scales.stylex';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useAtom, useAtomValue } from 'jotai';
import { settingsActionIntentAtom } from '@/atoms/settings';
import { getMachineMetaMapAtom } from '@/atoms/machines';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { Button } from '@lody/ui/button';
import { CompactRow } from './compact-layout';
import { useRouter } from '@tanstack/react-router';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { cloudOperations } from '@/lib/cloud-api-operations';
import { isE2eeActionTimeoutError } from '../../providers/cloud-e2ee-workspaces';
import {
  deleteAccountWorkspace,
  hasEncryptedContentMode,
} from '@/lib/workspace-removal-transition';
import { usePlatform } from '@lody/platform/react';
import { useCloudQuery, useCloudAction } from '@lody/platform/react';
import { Invitation } from 'better-auth/plugins';
import { toast } from '@/lib/toast';
import type { AvatarKind, CliApiKeyRecord, WorkspaceId } from '@lody/shared';
import { uploadAvatarImage } from '@/lib/avatar-upload';
import { verifyCurrentPassword } from '@/lib/verify-password';
import type { LinkedAccountInfo } from './linked-accounts-list';
import { useOrganization } from '@/hooks/useOrganization';
import { useStableSession } from '@/hooks/useStableSession';
import { useAuthClient, useAuthSignOut } from '../../providers/convex-provider';
import { getAppShareUrl } from '@/lib/app-location';
import { isElectronRenderer } from '@/lib/electron';
import { isNativeAppShell } from '@/lib/native-platform';
import { useAppCapability } from '@/lib/app-platform';
import { clearPreferredWorkspaceSlugIfMatch } from '@/lib/workspace';
import { generateWebCliApiKey, revokeWebCliApiKey } from '@/lib/cli-api-key';
import { accountQueryKeys } from '@/queries/settings';
import { useWorkspaceRouteTargetSlug } from '../../providers/workspace-route-target';
import { useAccountSettingsQueries } from '@/hooks/use-account-settings-queries';
import {
  buildOrganizationMemberRemovalRequest,
  buildOrganizationMemberRoleUpdateRequest,
  type OrganizationMemberRef,
  type OrganizationMemberRole,
} from '@/lib/organization-member-role';
import {
  AccountSettingsPure,
  deriveWorkspaceDeleteBillingGuard,
  type AccountSettingsSurface,
} from './account-setting-pure';
import { useE2eeRecoverySection } from './e2ee/recovery-host';
import { WorkspaceJoinRequestsSettings } from './workspace-join-requests-settings';
import { WorkspaceOwnershipTransfer } from './workspace-ownership-transfer';
import { WorkspaceSwitchRecovery } from './workspace-switch-recovery';
import { DeletedWorkspaceBilling } from './deleted-workspace-billing';
import { AccountMachinesOverview } from './account-machines-overview';
import { copyTextToClipboard } from '@/lib/clipboard';
import { AccountActionError } from '@/lib/account-action-error';
import { toIntlLocaleOrEn } from '@/lib/intl-locale';

const styles = stylex.create({
  empty: { margin: 0, fontSize: uiText.footnoteSize, color: colors.secondaryLabel },
});

const getInviteLink = (invitation: Invitation) => getAppShareUrl(`/invite/${invitation.id}`);
const FREE_WORKSPACE_MEMBER_LIMIT_REACHED_CODE = 'free_workspace_member_limit_reached';
const EMPTY_CLI_API_KEYS: CliApiKeyRecord[] = [];
const EMPTY_LINKED_ACCOUNTS: LinkedAccountInfo[] = [];
const PENDING_ORGANIZATION = { id: '', name: '' };

type UpdateUserAvatarState = {
  url: string;
  updateUser: (input: { image: string }) => Promise<{ error: { message?: string } | null }>;
  refetchSession: () => Promise<unknown>;
  refetchActiveOrganization: () => Promise<unknown>;
};

export async function persistUserAvatar({
  url,
  updateUser,
  refetchSession,
  refetchActiveOrganization,
}: UpdateUserAvatarState): Promise<string> {
  const { error } = await updateUser({ image: url });
  if (error) {
    throw error.message
      ? new Error(error.message)
      : new AccountActionError('avatar_update_failed', 'Failed to update avatar');
  }
  void refetchSession();
  void refetchActiveOrganization().catch(console.error);
  return url;
}

export interface EncryptedMembersContext {
  /** The server's account list, for when the ledger cannot be read. */
  accountList: ReactNode;
  onOpenBilling?: () => void;
  onRefreshBilling?: () => Promise<unknown>;
}

export function AccountSettingsComponent({
  surface = 'account',
  onOpenMembers,
  encryptedMembers,
  workspaceSecuritySlot,
}: {
  surface?: AccountSettingsSurface;
  /** Opens the member settings, where encrypted ownership moves. */
  onOpenMembers?: () => void;
  /** Draws an encrypted workspace's members from its verified ledger. */
  encryptedMembers?: (context: EncryptedMembersContext) => ReactNode;
  /** The encrypted workspace's security entry, laid out as the page's first section. */
  workspaceSecuritySlot?: ReactNode;
}) {
  // Personal account and workspace administration are cloud-account surfaces.
  // Registry-level gating hides their tabs without `cloudAccount`; this is the
  // safety net for direct and legacy deep links.
  const cloudAccountAvailable = useAppCapability('cloudAccount');
  if (!cloudAccountAvailable) {
    return null;
  }
  return (
    <CloudAccountSettings
      surface={surface}
      onOpenMembers={onOpenMembers}
      encryptedMembers={encryptedMembers}
      workspaceSecuritySlot={workspaceSecuritySlot}
    />
  );
}

function CloudAccountSettings({
  surface,
  onOpenMembers,
  encryptedMembers,
  workspaceSecuritySlot,
}: {
  surface: AccountSettingsSurface;
  onOpenMembers: (() => void) | undefined;
  encryptedMembers: ((context: EncryptedMembersContext) => ReactNode) | undefined;
  workspaceSecuritySlot: ReactNode;
}) {
  const { t, i18n } = useTranslation();
  const [intent, setIntent] = useAtom(settingsActionIntentAtom);
  const inviteRequested = surface === 'members' && intent?.action.kind === 'invite-member';
  const billingLocale = i18n ? toIntlLocaleOrEn(i18n.resolvedLanguage ?? i18n.language) : undefined;
  const authClient = useAuthClient();
  const transferOwnership = useLegacyWorkspaceMutation(
    cloudOperations.auth.transferWorkspaceOwnership
  );
  const signOut = useAuthSignOut();
  const router = useRouter();
  const { openSettings } = useOpenSettings();
  const recoverySection = useE2eeRecoverySection();
  const {
    activeOrganization: resolvedOrganization,
    organizations,
    loading: orgLoading,
    organizationsLoading,
    activeOrganizationLoading,
    error: organizationError,
    role,
    hasAdminPermission,
    deleteOrganization,
    leaveOrganization,
    updateOrganization,
    refetchActiveOrganization,
  } = useOrganization();
  const routeSlug = useWorkspaceRouteTargetSlug();
  // The server's active workspace can still be the previous one while the route is already
  // on the next. `orgLoading` alone also covers leaving or deleting, which keeps the page.
  const organizationPending =
    organizationsLoading ||
    (resolvedOrganization
      ? routeSlug !== null && resolvedOrganization.slug !== routeSlug
      : orgLoading || (activeOrganizationLoading && !organizationError));
  const activeOrganization = organizationPending ? null : resolvedOrganization;
  useEffect(() => {
    if (inviteRequested && !organizationPending) setIntent(null);
  }, [inviteRequested, organizationPending, setIntent]);
  const { data: session, refetch: refetchSession } = useStableSession();
  const currentUser = session?.user ?? null;
  const currentUserId = currentUser?.id ?? null;
  const activeOrganizationId = activeOrganization?.id;
  const encrypted = hasEncryptedContentMode(activeOrganization);
  const handleOpenRecovery = useMemo(() => {
    if (surface !== 'account' || !encrypted || !recoverySection) {
      return undefined;
    }
    return () => openSettings('encryption', { encryptionSection: 'recovery' });
  }, [encrypted, openSettings, recoverySection, surface]);
  const platform = usePlatform();
  const memberLimitState = useCloudQuery(
    cloudOperations.billing.getWorkspaceMemberLimitState,
    activeOrganizationId && !encrypted ? { workspaceId: activeOrganizationId } : 'skip'
  );
  // Admission accrues any additional seat fee; collection is deferred to the billing date.
  const refreshAdmissionBilling = useCloudAction(
    cloudOperations.billing.refreshWorkspaceSeatInvitePreview
  );
  const [seatPolicyRefreshKey, refreshSeatPolicy] = useState(0);
  const seatInvitePreview = useCloudQuery(
    cloudOperations.billing.getWorkspaceSeatInvitePreview,
    activeOrganizationId && !encrypted
      ? {
          workspaceId: activeOrganizationId,
          ...(seatPolicyRefreshKey > 0 ? { policyRefreshKey: seatPolicyRefreshKey } : {}),
        }
      : 'skip'
  );
  const { refreshSeatPreview, refreshingSeatPreview } = useSeatInvitePreviewRefresh({
    workspaceId: activeOrganizationId && !encrypted ? activeOrganizationId : null,
    preview: seatInvitePreview,
  });
  useReferralPolicyRefresh(
    seatInvitePreview?.status === 'billed'
      ? (seatInvitePreview.policyNextChangeAt ?? seatInvitePreview.promoEndsAt)
      : undefined,
    refreshSeatPolicy
  );
  // Not skipped for encrypted workspaces: the subscription guard on deletion still applies.
  const billingOverview = useCloudQuery(
    cloudOperations.billing.getBillingOverview,
    activeOrganizationId ? { workspaceId: activeOrganizationId } : 'skip'
  );
  const deleteBillingGuard = useMemo(
    () => deriveWorkspaceDeleteBillingGuard(billingOverview, Date.now(), billingLocale),
    [billingOverview, billingLocale]
  );

  const sortedMembers = useMemo(() => {
    const members = activeOrganization?.members ?? [];
    if (!currentUserId || members.length === 0) {
      return members;
    }

    const currentUserIndex = members.findIndex((member) => member.userId === currentUserId);
    if (currentUserIndex <= 0) {
      return members;
    }

    const currentUserMember = members[currentUserIndex];
    if (!currentUserMember) {
      return members;
    }

    return [
      currentUserMember,
      ...members.slice(0, currentUserIndex),
      ...members.slice(currentUserIndex + 1),
    ];
  }, [activeOrganization?.members, currentUserId]);

  const [pendingInvitations, setPendingInvitations] = useState<Invitation[]>([]);
  const [memberLimitReachedFromError, setMemberLimitReachedFromError] = useState(false);
  const [isCreatingCliApiKey, setIsCreatingCliApiKey] = useState(false);
  const [generatedCliApiKey, setGeneratedCliApiKey] = useState<string | null>(null);
  const [revokingCliApiKeyId, setRevokingCliApiKeyId] = useState<string | null>(null);
  const { authBaseUrl, sessionToken, queryClient, cliApiKeysQuery, linkedAccountsQuery } =
    useAccountSettingsQueries();
  const canGenerateCliApiKey = Boolean(authBaseUrl && sessionToken);
  const cliApiKeys =
    currentUserId && authBaseUrl && sessionToken
      ? (cliApiKeysQuery.data ?? EMPTY_CLI_API_KEYS)
      : EMPTY_CLI_API_KEYS;
  const isLoadingCliApiKeys = Boolean(
    currentUserId && authBaseUrl && sessionToken && cliApiKeysQuery.isLoading
  );
  const linkedAccounts = currentUserId
    ? (linkedAccountsQuery.data ?? EMPTY_LINKED_ACCOUNTS)
    : EMPTY_LINKED_ACCOUNTS;
  const isLoadingLinkedAccounts = Boolean(currentUserId && linkedAccountsQuery.isLoading);
  // Names the machines each CLI token signs in, and marks this computer's.
  const machineMetaMap = useAtomValue(getMachineMetaMapAtom);
  const localMachineId = useAtomValue(localMachineIdAtom);
  const cliApiKeyMachineNames = useMemo(
    () =>
      new Map(
        Array.from(machineMetaMap.values(), (machine) => [machine.id, machine.name || machine.id])
      ),
    [machineMetaMap]
  );
  const machineCountsByOwnerId = useMemo(() => {
    const counts = new Map<string, number>();
    for (const machine of machineMetaMap.values()) {
      if (machine.ownerUserId)
        counts.set(machine.ownerUserId, (counts.get(machine.ownerUserId) ?? 0) + 1);
    }
    return counts;
  }, [machineMetaMap]);
  const billingUiAvailable = !isNativeAppShell();
  const openAdmissionBilling = billingUiAvailable
    ? () => {
        if (!activeOrganization?.slug) return;
        openSettings('billing');
      }
    : undefined;

  // OAuth account linking uses a same-origin redirect that only works in a real
  // web browser. The Electron/native OAuth proxy only supports sign-in (not
  // linkSocial), so the flow would dead-end on a one-time-token page. Gate the
  // connect affordance to the browser.
  const canLinkOAuthAccounts = !isElectronRenderer() && !isNativeAppShell();

  const listOrganizationInvitations = useCallback(
    async (organizationId: string) => {
      return await authClient.organization.listInvitations({
        query: {
          organizationId,
        },
      });
    },
    [authClient]
  );

  useEffect(() => {
    if (!activeOrganizationId || encrypted || !hasAdminPermission) {
      setPendingInvitations([]);
      return;
    }
    let current = true;
    const fetchPendingInvitations = async () => {
      const { data: invitations } = await listOrganizationInvitations(activeOrganizationId);
      if (!current) return;
      setPendingInvitations(
        invitations?.filter((invitation) => invitation.status === 'pending') || []
      );
    };
    void fetchPendingInvitations();
    return () => {
      current = false;
    };
  }, [activeOrganizationId, encrypted, hasAdminPermission, listOrganizationInvitations]);

  useEffect(() => {
    if (memberLimitState?.canInvite === true) {
      setMemberLimitReachedFromError(false);
    }
  }, [memberLimitState?.canInvite]);

  useEffect(() => {
    setMemberLimitReachedFromError(false);
  }, [activeOrganizationId]);

  const lastToastedErrorAtRef = useRef(cliApiKeysQuery.errorUpdatedAt);
  const tRef = useRef(t);
  tRef.current = t;

  useEffect(() => {
    if (
      !cliApiKeysQuery.isError ||
      cliApiKeysQuery.isFetching ||
      cliApiKeysQuery.errorUpdatedAt <= lastToastedErrorAtRef.current
    ) {
      return;
    }
    lastToastedErrorAtRef.current = cliApiKeysQuery.errorUpdatedAt;
    toast.error(tRef.current('settings.account.cliAuth.loadFailed'), {
      description:
        cliApiKeysQuery.error instanceof Error
          ? cliApiKeysQuery.error.message
          : tRef.current('common.tryAgain'),
    });
  }, [
    cliApiKeysQuery.error,
    cliApiKeysQuery.errorUpdatedAt,
    cliApiKeysQuery.isError,
    cliApiKeysQuery.isFetching,
  ]);

  const lastFetchTokenRef = useRef<string | null>(sessionToken);
  const wasFetchingCliApiKeysRef = useRef(cliApiKeysQuery.isFetching);
  const refetchCliApiKeys = cliApiKeysQuery.refetch;
  useEffect(() => {
    if (cliApiKeysQuery.isFetching && !wasFetchingCliApiKeysRef.current) {
      lastFetchTokenRef.current = sessionToken;
    }
    wasFetchingCliApiKeysRef.current = cliApiKeysQuery.isFetching;
    if (
      !cliApiKeysQuery.isFetching &&
      cliApiKeysQuery.isError &&
      currentUserId &&
      authBaseUrl &&
      sessionToken !== null &&
      lastFetchTokenRef.current !== null &&
      lastFetchTokenRef.current !== sessionToken
    ) {
      lastFetchTokenRef.current = sessionToken;
      void refetchCliApiKeys();
    }
  }, [
    authBaseUrl,
    cliApiKeysQuery.isError,
    cliApiKeysQuery.isFetching,
    currentUserId,
    refetchCliApiKeys,
    sessionToken,
  ]);

  const handleInviteMember = async (
    email: string,
    inviteRole: 'member' | 'admin'
  ): Promise<Invitation | null> => {
    if (!activeOrganization) return null;

    try {
      const result = await authClient.organization.inviteMember({
        organizationId: activeOrganization.id,
        email,
        role: inviteRole,
      });

      if (result.data) {
        return result.data as Invitation;
      }
      if (result.error?.code === FREE_WORKSPACE_MEMBER_LIMIT_REACHED_CODE) {
        // The invite dialog has closed; reopening it shows what the limit means.
        setMemberLimitReachedFromError(true);
        throw new Error(t('workspace.invite.limitTitle'));
      }
      throw new Error(t('workspace.invite.errorDescription'));
    } catch (error) {
      console.error('Failed to invite member:', error);
      throw error;
    }
  };

  const handleRemoveMember = async (memberId: string) => {
    if (!activeOrganization) return;

    const memberToDelete = sortedMembers.find((member) => member.id === memberId);
    if (!memberToDelete) return;

    try {
      await authClient.organization.removeMember(
        buildOrganizationMemberRemovalRequest({
          organizationId: activeOrganization.id,
          member: memberToDelete,
        })
      );
      void refetchActiveOrganization();
    } catch (error) {
      console.error('Failed to remove member:', error);
      toast.error(t('workspace.removeMember.error', 'Failed to remove member'));
    }
  };

  const handleUpdateRole = async (
    member: OrganizationMemberRef,
    newRole: OrganizationMemberRole
  ) => {
    if (!activeOrganization) return;

    try {
      await authClient.organization.updateMemberRole(
        buildOrganizationMemberRoleUpdateRequest({
          organizationId: activeOrganization.id,
          member,
          role: newRole,
        })
      );

      void refetchActiveOrganization();
    } catch (error) {
      console.error('Failed to update member role:', error);
      toast.error(t('workspace.members.roleUpdateError'), {
        description: t('workspace.members.roleUpdateErrorDescription'),
      });
    }
  };

  const handleRenameOrganization = useCallback(
    async (name: string) => {
      if (!activeOrganization) return;

      try {
        await updateOrganization(activeOrganization.id, { name });
      } catch (error) {
        console.error('Failed to rename workspace:', error);
        throw error;
      }
    },
    [activeOrganization, updateOrganization]
  );

  const hasPasswordCredential = useMemo(
    () => linkedAccounts.some((account) => account.providerId === 'credential'),
    [linkedAccounts]
  );

  const handleUpdateUserName = useCallback(
    async (name: string) => {
      const { error } = await authClient.updateUser({ name });
      if (error) {
        toast.error(t('settings.profile.nameUpdateError'), { description: error.message });
        throw new Error(error.message ?? 'Failed to update name');
      }
      void refetchSession();
    },
    [authClient, refetchSession, t]
  );

  const handleUploadAvatar = useCallback(
    async ({ kind, file }: { kind: AvatarKind; file: File }) => {
      if (!activeOrganizationId || !sessionToken) {
        throw new AccountActionError('not_authenticated', 'not_authenticated');
      }
      const { url } = await uploadAvatarImage({
        workspaceId: activeOrganizationId as WorkspaceId,
        kind,
        token: sessionToken,
        file,
      });
      if (kind === 'user') {
        await persistUserAvatar({
          url,
          updateUser: (input) => authClient.updateUser(input),
          refetchSession,
          refetchActiveOrganization,
        });
      } else {
        await updateOrganization(activeOrganizationId, { logo: url });
      }
      return url;
    },
    [
      activeOrganizationId,
      authClient,
      refetchActiveOrganization,
      refetchSession,
      sessionToken,
      updateOrganization,
    ]
  );

  const handleChangePassword = useCallback(
    async ({ currentPassword, newPassword }: { currentPassword: string; newPassword: string }) => {
      const { error } = await authClient.changePassword({
        currentPassword,
        newPassword,
        revokeOtherSessions: true,
      });
      if (error) {
        throw new Error(error.message ?? 'Failed to change password');
      }
      // Changing the password revokes other sessions; sign the user out so they
      // re-authenticate with the new credentials.
      await signOut();
    },
    [authClient, signOut]
  );

  // Verify the current password server-side before advancing the change-password
  // flow to the "new password" step.
  const handleVerifyCurrentPassword = useCallback(
    async (password: string) => {
      if (!sessionToken) {
        throw new Error('not_authenticated');
      }
      return await verifyCurrentPassword({ sessionToken, password });
    },
    [sessionToken]
  );

  // For OAuth-only accounts with no password: email a link to set one up.
  const handleSetupPassword = useCallback(async () => {
    const email = currentUser?.email;
    if (!email) {
      throw new AccountActionError('no_email', 'no_email');
    }
    const { error } = await authClient.requestPasswordReset({
      email,
      redirectTo: getAppShareUrl('/reset-password'),
    });
    if (error) {
      throw error.message
        ? new Error(error.message)
        : new AccountActionError('password_reset_email_failed', 'Failed to send email');
    }
  }, [authClient, currentUser?.email]);

  // Link a new OAuth provider to the current account (redirects to the provider).
  const handleConnectProvider = useCallback(
    async (providerId: string) => {
      const current = new URL(window.location.href);
      const callbackURL = `${current.pathname}${current.search}${current.hash}`;
      if (typeof authClient.linkSocial === 'function') {
        await authClient.linkSocial({ provider: providerId, callbackURL });
      } else {
        await authClient.signIn.social({ provider: providerId, callbackURL });
      }
    },
    [authClient]
  );

  const handleCancelInvitation = async (invitationId: string) => {
    try {
      const { error } = await authClient.organization.cancelInvitation({
        invitationId,
      });
      if (error) {
        throw error;
      }
    } catch (error) {
      console.error('Failed to cancel invitation:', error);
      toast.error(t('workspace.invitations.cancelError'));
      throw error;
    }
  };

  const handleCopyInviteLink = async (link: string) => {
    try {
      await copyTextToClipboard(link);
    } catch (error) {
      console.error('Failed to copy link:', error);
      toast.error(t('workspace.invite.linkCopyError', 'Failed to copy invite link'));
    }
  };

  const handleGenerateCliApiKey = useCallback(
    async (note: string) => {
      if (!authBaseUrl || !sessionToken) {
        toast.error(t('settings.account.cliAuth.generateFailed'), {
          description: 'not_authenticated',
        });
        return;
      }

      setIsCreatingCliApiKey(true);
      try {
        const result = await generateWebCliApiKey({ authBaseUrl, sessionToken, note });
        if (!result.ok) {
          toast.error(t('settings.account.cliAuth.generateFailed'), {
            description: result.error,
          });
          return;
        }

        setGeneratedCliApiKey(result.apiKey);
        const record = result.record;
        if (currentUserId) {
          const queryKey = accountQueryKeys.cliApiKeys(currentUserId);
          if (record) {
            queryClient.setQueryData<CliApiKeyRecord[]>(queryKey, (records = []) => [
              record,
              ...records.filter((existingRecord) => existingRecord.id !== record.id),
            ]);
          } else {
            void queryClient.invalidateQueries({ queryKey, exact: true });
          }
        }

        try {
          await copyTextToClipboard(result.apiKey);
          toast.success(t('settings.account.cliAuth.generated'), {
            description: t('settings.account.cliAuth.copiedToClipboard'),
          });
        } catch (error) {
          console.error('Failed to copy generated CLI API key:', error);
          toast.success(t('settings.account.cliAuth.generated'), {
            description: t('settings.account.cliAuth.copyGeneratedFailed'),
          });
        }
      } catch (error) {
        console.error('Failed to generate CLI API key:', error);
        toast.error(t('settings.account.cliAuth.generateFailed'), {
          description: t('common.tryAgain'),
        });
      } finally {
        setIsCreatingCliApiKey(false);
      }
    },
    [authBaseUrl, currentUserId, queryClient, sessionToken, t]
  );

  const handleCopyGeneratedCliApiKey = useCallback(async () => {
    if (!generatedCliApiKey) return;

    try {
      await copyTextToClipboard(generatedCliApiKey);
      toast.success(t('settings.account.cliAuth.copied'));
    } catch (error) {
      console.error('Failed to copy CLI API key:', error);
      toast.error(t('settings.account.cliAuth.copyFailed'));
    }
  }, [generatedCliApiKey, t]);

  const handleRevokeCliApiKey = useCallback(
    async (keyId: string) => {
      if (!authBaseUrl || !sessionToken) {
        toast.error(t('settings.account.cliAuth.revokeFailed'), {
          description: 'not_authenticated',
        });
        return;
      }

      setRevokingCliApiKeyId(keyId);
      try {
        const result = await revokeWebCliApiKey({ authBaseUrl, sessionToken, keyId });
        if (!result.ok) {
          toast.error(t('settings.account.cliAuth.revokeFailed'), {
            description: result.error,
          });
          return;
        }

        if (currentUserId) {
          queryClient.setQueryData<CliApiKeyRecord[]>(
            accountQueryKeys.cliApiKeys(currentUserId),
            (records = []) => records.filter((record) => record.id !== keyId)
          );
        }
        toast.success(t('settings.account.cliAuth.revoked'));
      } catch (error) {
        console.error('Failed to revoke CLI API key:', error);
        toast.error(t('settings.account.cliAuth.revokeFailed'), {
          description: t('common.tryAgain'),
        });
      } finally {
        setRevokingCliApiKeyId(null);
      }
    },
    [authBaseUrl, currentUserId, queryClient, sessionToken, t]
  );

  /** The person kept working meanwhile; only a page of the workspace that is gone moves. */
  const leaveRemovedWorkspace = (slug: string | undefined) => {
    if (!slug) return;
    clearPreferredWorkspaceSlugIfMatch(slug);
    if (router.state.location.pathname.split('/')[1] === slug) void router.navigate({ to: '/' });
  };

  const handleLeaveOrganization = async () => {
    const organization = activeOrganization;
    if (!organization) return;
    await runConfirmedAction(
      t,
      async () => {
        try {
          await leaveOrganization(organization.id);
        } catch (error) {
          console.error('Failed to leave workspace:', error);
          throw new Error(t('common.tryAgain'));
        }
        leaveRemovedWorkspace(organization.slug);
      },
      {
        pendingTitle: t('common.processing'),
        failureTitle: t('common.error'),
        offerRetry: false,
      }
    );
  };

  const handleDeleteOrganization = async () => {
    const organization = activeOrganization;
    if (!organization) return;
    await runConfirmedAction(
      t,
      async () => {
        try {
          await deleteOrganization(organization.id);
        } catch (error) {
          console.error('Failed to delete workspace:', error);
          throw isE2eeActionTimeoutError(error)
            ? new Error(t('e2ee.delete.timeout'))
            : new Error(t('common.tryAgain'));
        }
        leaveRemovedWorkspace(organization.slug);
      },
      {
        pendingTitle: t('common.processing'),
        failureTitle: t('common.error'),
        offerRetry: false,
      }
    );
  };

  const deleteAccount = useCallback(async () => {
    try {
      // Each service checks ownership. A refused workspace must not block account deletion.
      const ownedOrgs = organizations ?? [];
      const orgResults = await Promise.allSettled(
        ownedOrgs.map((org) =>
          deleteAccountWorkspace(
            org.id,
            hasEncryptedContentMode(org),
            authClient,
            platform.e2eeWorkspaces
          )
        )
      );
      orgResults.forEach((result, index) => {
        if (result.status === 'rejected') {
          console.error(
            'Skipped workspace during account deletion:',
            ownedOrgs[index]?.id,
            result.reason
          );
        }
      });

      const { error } = await authClient.deleteUser({});
      if (error) {
        throw new Error(error.message || 'Failed to delete account');
      }

      // Account is gone; clear local auth state and return to the login screen.
      await signOut();
    } catch (error) {
      console.error('Failed to delete account:', error);
      throw new Error(t('common.tryAgain'));
    }
  }, [authClient, organizations, platform.e2eeWorkspaces, signOut, t]);
  const handleDeleteAccount = useCallback(async () => {
    await runConfirmedAction(t, deleteAccount, {
      pendingTitle: t('common.processing'),
      failureTitle: t('common.error'),
      offerRetry: false,
    });
  }, [deleteAccount, t]);

  if (!organizationPending && !activeOrganization) {
    return (
      <>
        <p {...stylex.props(styles.empty)}>
          {t('settings.account.noOrganization', 'No organization')}
        </p>
        {surface === 'account' && billingUiAvailable ? <DeletedWorkspaceBilling /> : null}
      </>
    );
  }

  return (
    <>
      {organizationPending && surface !== 'account' ? <WorkspaceSwitchRecovery /> : null}
      <AccountSettingsPure
        // The workspace's own pages start from its real name, never an empty first frame.
        key={surface === 'account' ? surface : (activeOrganization?.id ?? 'pending')}
        surface={surface}
        loading={organizationPending}
        currentUser={currentUser}
        organization={activeOrganization ?? PENDING_ORGANIZATION}
        role={role as 'owner' | 'admin' | 'member'}
        hasAdminPermission={Boolean(activeOrganization) && hasAdminPermission && !encrypted}
        initialInviteOpen={inviteRequested}
        members={sortedMembers}
        pendingInvitations={pendingInvitations}
        accountMachinesSlot={surface === 'account' ? <AccountMachinesOverview /> : undefined}
        accountBillingSlot={
          surface === 'account' && billingUiAvailable ? <DeletedWorkspaceBilling /> : undefined
        }
        workspaceOwnershipSlot={
          activeOrganization && !encrypted && role === 'owner' && currentUserId ? (
            <WorkspaceOwnershipTransfer
              key={activeOrganization.id}
              workspaceName={activeOrganization.name}
              currentUserId={currentUserId}
              members={sortedMembers}
              onTransfer={async (targetMemberId) => {
                await transferOwnership({ workspaceId: activeOrganization.id, targetMemberId });
                // A cache refresh failure must never turn a committed transfer into a failure.
                void Promise.all([authClient.updateSession(), refetchActiveOrganization()]).catch(
                  console.error
                );
                toast.success(t('workspace.transfer.success'));
              }}
            />
          ) : encrypted && role === 'owner' && onOpenMembers ? (
            <CompactRow
              label={t('workspace.transfer.title')}
              helper={t('workspace.transfer.encryptedHelper')}
            >
              <Button
                variant="secondary"
                size="small"
                tone="destructive"
                data-testid="e2ee-danger-transfer"
                onClick={onOpenMembers}
              >
                {t('workspace.transfer.encryptedButton')}
              </Button>
            </CompactRow>
          ) : undefined
        }
        encryptedWorkspace={encrypted}
        workspaceSecuritySlot={workspaceSecuritySlot}
        encryptedMembersSlot={
          activeOrganization && encrypted && encryptedMembers
            ? (accountList) =>
                encryptedMembers({
                  accountList,
                  onOpenBilling: openAdmissionBilling,
                  onRefreshBilling: () =>
                    refreshAdmissionBilling({ workspaceId: activeOrganization.id }),
                })
            : undefined
        }
        workspaceJoinRequestsSlot={
          activeOrganization && role === 'owner' && !encrypted ? (
            <WorkspaceJoinRequestsSettings
              key={`${currentUserId}:${activeOrganization.id}`}
              workspaceId={activeOrganization.id}
              onOpenBilling={openAdmissionBilling}
              onMembersChanged={refetchActiveOrganization}
            />
          ) : undefined
        }
        memberLimit={memberLimitState?.memberLimit ?? null}
        memberLimitReached={memberLimitReachedFromError || memberLimitState?.canInvite === false}
        billingUiAvailable={billingUiAvailable}
        seatPreview={seatInvitePreview}
        onRefreshSeatPreview={refreshSeatPreview}
        refreshingSeatPreview={refreshingSeatPreview}
        onSignOut={() => {
          void signOut();
        }}
        onInviteMember={handleInviteMember}
        onRemoveMember={handleRemoveMember}
        onUpdateRole={handleUpdateRole}
        onCopyInviteLink={handleCopyInviteLink}
        onCancelInvitation={handleCancelInvitation}
        onLeaveOrganization={handleLeaveOrganization}
        onDeleteOrganization={handleDeleteOrganization}
        deleteBillingGuard={deleteBillingGuard}
        onDeleteAccount={organizations ? handleDeleteAccount : undefined}
        onRenameOrganization={handleRenameOrganization}
        onOpenBilling={openAdmissionBilling}
        onOpenRecovery={handleOpenRecovery}
        getInviteLink={getInviteLink}
        onUpdateUserName={handleUpdateUserName}
        onUploadAvatar={activeOrganization ? handleUploadAvatar : undefined}
        linkedAccounts={linkedAccounts}
        isLoadingLinkedAccounts={isLoadingLinkedAccounts}
        onConnectAccount={canLinkOAuthAccounts ? handleConnectProvider : undefined}
        showLinkedAccounts={canLinkOAuthAccounts}
        hasPasswordCredential={hasPasswordCredential}
        onChangePassword={handleChangePassword}
        onVerifyCurrentPassword={handleVerifyCurrentPassword}
        onSetupPassword={handleSetupPassword}
        canGenerateCliApiKey={canGenerateCliApiKey}
        cliApiKeys={cliApiKeys}
        cliApiKeyMachineNames={cliApiKeyMachineNames}
        currentMachineId={localMachineId}
        onOpenCliApiKeyMachine={(machineId) => {
          if (machineMetaMap.has(machineId as never))
            openSettings('machines', { machineId: machineId as never });
        }}
        machineCountsByOwnerId={encrypted ? undefined : machineCountsByOwnerId}
        onOpenMachinesForOwner={
          encrypted
            ? undefined
            : (ownerUserId) => openSettings('machines', { machineOwnerUserId: ownerUserId })
        }
        isLoadingCliApiKeys={isLoadingCliApiKeys}
        isCreatingCliApiKey={isCreatingCliApiKey}
        hasGeneratedCliApiKey={Boolean(generatedCliApiKey)}
        onGenerateCliApiKey={handleGenerateCliApiKey}
        onCopyGeneratedCliApiKey={handleCopyGeneratedCliApiKey}
        onClearGeneratedCliApiKey={() => setGeneratedCliApiKey(null)}
        onRevokeCliApiKey={handleRevokeCliApiKey}
        revokingCliApiKeyId={revokingCliApiKeyId}
      />
    </>
  );
}
