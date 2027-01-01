import { useConfirmedForm } from '@/hooks/use-confirmed-form';
import { Fragment, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import type { Invitation } from 'better-auth/plugins';
import type { AvatarKind, CliApiKeyRecord } from '@lody/shared';
import { Copy, Trash2, ChevronDown, Check, Pencil, X } from 'lucide-react';
import { Skeleton } from '@lody/ui/skeleton';
import { Spinner } from '@lody/ui/spinner';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Field as UiField } from '@lody/ui/field';
import { Alert } from '@lody/ui/alert';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { control, duration, space, text } from '@lody/ui/tokens/scales.stylex';
import { Menu } from '@/ui/menu';
import { toIntlLocaleOrEn } from '@/lib/intl-locale';
import type { OrganizationMemberRef, OrganizationMemberRole } from '@/lib/organization-member-role';
import { Dialog } from '@/ui/dialog';
import { AlertDialog } from '@/ui/dialog';
import { CompactRow, CompactSection } from './compact-layout';
import {
  InviteMemberDialog,
  type InviteDraft,
  type InviteMemberRole,
  type SeatInvitePreview,
} from './invite-member-dialog';
import { AvatarEditor } from './avatar-editor';
import { MemberRowSkeleton } from './member-row-skeleton';
import { ChangePasswordButton } from './change-password-button';
import { LinkedAccountsList, type LinkedAccountInfo } from './linked-accounts-list';
import { MobileAccountSettings } from '@/components/mobile/mobile-account-settings';
import { useIsMobile } from '@/hooks/use-mobile';
import { UserAvatar } from '@/components/user-avatar';
import { settingsCatalog, settingsSurface } from './surface';
import { describeCliApiKey, partitionCliApiKeys } from './cli-api-key-display';
import { Collapsible } from '@lody/ui/collapsible';
import { Badge } from '@lody/ui/badge';
import { SettingsSubpageRow, useAvailableSettingsSubpages } from './settings-subpage-row';

const styles = stylex.create({
  /** Holds the height of the control that will answer the row. */
  valuePending: { display: 'flex', alignItems: 'center', height: control.small },
  /** An editable value is a ghost button holding it; it may shrink to the row. */
  valueButton: { maxWidth: '100%', minWidth: 0 },
  value: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontWeight: 400,
    color: colors.label,
  },
  valueText: {
    display: 'block',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: colors.label,
  },
  /** A fact the row states but cannot change: a step quieter than an editable value. */
  valueQuiet: { color: colors.secondaryLabel },
  valueIcon: { width: '12px', height: '12px', flexShrink: 0, color: colors.tertiaryLabel },
  icon: { width: '14px', height: '14px', flexShrink: 0 },
  /** An icon-only button draws the glyph's box; the glyph fills it. */
  glyph: { width: '100%', height: '100%' },

  noteLoading: { display: 'flex', alignItems: 'center', gap: space[2] },
  /** A token's "This computer" badge beside its Revoke answer. */
  tokenControls: { display: 'inline-flex', alignItems: 'center', gap: space[2] },
  chevron: { transitionProperty: 'transform', transitionDuration: duration.fast },
  chevronOpen: { transform: 'rotate(180deg)' },
  block: { display: 'block' },

  /** A dialog's body between its header and its answers. */
  dialogBody: { display: 'flex', flexDirection: 'column', gap: space[3] },
  dialogForm: { display: 'flex', flexDirection: 'column', gap: space[4] },
  field: { display: 'flex', flexDirection: 'column', gap: space[1.5] },
  prose: {
    margin: 0,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
  },
  alignSelfStart: { alignSelf: 'flex-start' },
});

const EMPTY_MACHINE_NAMES: ReadonlyMap<string, string> = new Map();

export interface AccountMember {
  id: string;
  userId: string;
  role: string;
  user?: {
    id?: string | null;
    name?: string | null;
    image?: string | null;
    email?: string | null;
  } | null;
}

/**
 * Billing state gating workspace deletion:
 * - `active-subscription`: block deletion and point the owner at billing
 *   settings to cancel first.
 * - `cancel-scheduled`: deletion is allowed, but warn that the subscription
 *   stays paid until `formattedPeriodEnd`; accrued charges remain due.
 */
export type WorkspaceDeleteBillingGuard =
  | { kind: 'active-subscription' }
  | { kind: 'cancel-scheduled'; formattedPeriodEnd: string | null };

/** The billing-overview fields the workspace deletion guard reads. */
export type WorkspaceDeleteBillingOverview = {
  readonly effectivePlanTier: string;
  readonly entitlementSource: string;
  readonly autoRenewAfterGift: boolean;
  readonly cancelAtPeriodEnd: boolean;
  readonly giftEndsAt: number | null;
  readonly currentPeriodEnd: number | null;
};

/**
 * The billing-aware guard on deleting a workspace: a live subscription blocks deletion
 * (cancel first); a cancel-scheduled one gets a warning that deletion preserves its
 * scheduled end and any accrued charges. A subscription belongs to the workspace, not to
 * its content mode, so encrypted workspaces are guarded exactly like plaintext ones.
 * No overview (loading, no billing capability, or none for this workspace) means no guard.
 */
export function deriveWorkspaceDeleteBillingGuard(
  overview: WorkspaceDeleteBillingOverview | null | undefined,
  now: number,
  locale?: string
): WorkspaceDeleteBillingGuard | null {
  if (
    !overview ||
    overview.effectivePlanTier === 'free' ||
    (overview.entitlementSource === 'stripe_gift' && !overview.autoRenewAfterGift)
  )
    return null;
  if (!overview.cancelAtPeriodEnd) return { kind: 'active-subscription' };
  const entitlementEnd =
    overview.giftEndsAt && overview.giftEndsAt > now
      ? overview.giftEndsAt
      : overview.currentPeriodEnd;
  return {
    kind: 'cancel-scheduled',
    formattedPeriodEnd: entitlementEnd
      ? new Intl.DateTimeFormat(locale ? toIntlLocaleOrEn(locale) : undefined, {
          dateStyle: 'medium',
        }).format(new Date(entitlementEnd))
      : null,
  };
}

export type AccountSettingsSurface = 'account' | 'workspace' | 'members';

export interface AccountSettingsPureProps {
  surface?: AccountSettingsSurface;
  currentUser?: {
    id?: string | null;
    name?: string | null;
    image?: string | null;
    email?: string | null;
  } | null;
  organization: {
    id: string;
    name: string;
    slug?: string | null;
    logo?: string | null;
  };
  role: 'owner' | 'admin' | 'member';
  hasAdminPermission: boolean;
  initialInviteOpen?: boolean;
  members: AccountMember[];
  pendingInvitations: Invitation[];
  workspaceJoinRequestsSlot?: ReactNode;
  /** Encrypted workspaces: draws the members from the verified ledger in place of the
   * account list, which it receives for when the ledger cannot be read. */
  encryptedMembersSlot?: (accountList: ReactNode) => ReactNode;
  workspaceOwnershipSlot?: ReactNode;
  /**
   * The encrypted workspace's security entry. It opens the workspace page inside
   * the page column, so its heading and rows line up with the sections below.
   */
  workspaceSecuritySlot?: ReactNode;
  /** An end-to-end encrypted workspace: leaving and deletion state their encryption consequences. */
  encryptedWorkspace?: boolean;
  /** Account-only machine overview supplied by the runtime-aware container. */
  accountMachinesSlot?: ReactNode;
  accountBillingSlot?: ReactNode;
  memberLimit?: number | null;
  memberLimitReached?: boolean;
  billingUiAvailable?: boolean;
  /**
   * Seat cost of one more member, shown in the invite dialog. `undefined`
   * while loading; `null` when unavailable.
   */
  seatPreview?: SeatInvitePreview | null;
  onRefreshSeatPreview?: () => void;
  refreshingSeatPreview?: boolean;
  /** The workspace is not known yet: its values hold their place and its actions wait. */
  loading?: boolean;
  onSignOut: () => void | Promise<void>;
  onInviteMember: (email: string, role: 'member' | 'admin') => Promise<Invitation | null>;
  onRemoveMember: (memberId: string) => Promise<void>;
  onUpdateRole: (member: OrganizationMemberRef, newRole: OrganizationMemberRole) => Promise<void>;
  onCopyInviteLink: (link: string) => Promise<void>;
  onCancelInvitation: (invitationId: string) => Promise<void>;
  onLeaveOrganization: () => Promise<void>;
  onDeleteOrganization: () => Promise<void>;
  /** Billing state gating workspace deletion (see WorkspaceDeleteBillingGuard). */
  deleteBillingGuard?: WorkspaceDeleteBillingGuard | null;
  /** Absent until the workspaces to delete with the account are known. */
  onDeleteAccount?: () => Promise<void>;
  onRenameOrganization?: (name: string) => Promise<void>;
  onOpenBilling?: () => void;
  onOpenRecovery?: () => void;
  getInviteLink: (invitation: Invitation) => string;
  // Profile: user name + user/workspace avatar + OAuth bindings + password.
  onUpdateUserName?: (name: string) => Promise<void>;
  onUploadAvatar?: (args: { kind: AvatarKind; file: File }) => Promise<string>;
  linkedAccounts?: LinkedAccountInfo[];
  isLoadingLinkedAccounts?: boolean;
  onConnectAccount?: (providerId: string) => Promise<void> | void;
  /** Whether to show the connected-accounts (OAuth binding) row. Hidden on
   * Electron/native where linking isn't supported. */
  showLinkedAccounts?: boolean;
  hasPasswordCredential?: boolean;
  onChangePassword?: (args: { currentPassword: string; newPassword: string }) => Promise<void>;
  onVerifyCurrentPassword?: (password: string) => Promise<boolean>;
  onSetupPassword?: () => Promise<void>;
  canGenerateCliApiKey?: boolean;
  cliApiKeys?: CliApiKeyRecord[];
  /** Machine id → display name, to say which machine each token signs in. */
  cliApiKeyMachineNames?: ReadonlyMap<string, string>;
  /** The machine this page runs on, if a local runtime is reachable. */
  currentMachineId?: string | null;
  isLoadingCliApiKeys?: boolean;
  isCreatingCliApiKey?: boolean;
  hasGeneratedCliApiKey?: boolean;
  revokingCliApiKeyId?: string | null;
  onGenerateCliApiKey?: (note: string) => Promise<void> | void;
  onCopyGeneratedCliApiKey?: () => Promise<void> | void;
  onClearGeneratedCliApiKey?: () => void;
  onRevokeCliApiKey?: (keyId: string) => Promise<void> | void;
  onOpenCliApiKeyMachine?: (machineId: string) => void;
  machineCountsByOwnerId?: ReadonlyMap<string, number>;
  onOpenMachinesForOwner?: (ownerUserId: string) => void;
}

export function AccountSettingsPure({
  surface = 'account',
  currentUser,
  organization,
  role,
  hasAdminPermission,
  initialInviteOpen = false,
  members,
  pendingInvitations: initialPendingInvitations,
  workspaceJoinRequestsSlot,
  encryptedMembersSlot,
  workspaceOwnershipSlot,
  workspaceSecuritySlot,
  encryptedWorkspace = false,
  accountMachinesSlot,
  accountBillingSlot,
  memberLimit = null,
  memberLimitReached = false,
  billingUiAvailable = true,
  seatPreview,
  onRefreshSeatPreview,
  refreshingSeatPreview = false,
  loading = false,
  onSignOut,
  onInviteMember,
  onRemoveMember,
  onUpdateRole,
  onCopyInviteLink,
  onCancelInvitation,
  onLeaveOrganization,
  onDeleteOrganization,
  deleteBillingGuard = null,
  onDeleteAccount,
  onRenameOrganization,
  onOpenBilling,
  onOpenRecovery,
  getInviteLink,
  onUpdateUserName,
  onUploadAvatar,
  linkedAccounts = [],
  isLoadingLinkedAccounts = false,
  onConnectAccount,
  showLinkedAccounts = true,
  hasPasswordCredential = false,
  onChangePassword,
  onVerifyCurrentPassword,
  onSetupPassword,
  canGenerateCliApiKey = false,
  cliApiKeys = [],
  cliApiKeyMachineNames = EMPTY_MACHINE_NAMES,
  currentMachineId = null,
  isLoadingCliApiKeys = false,
  isCreatingCliApiKey = false,
  hasGeneratedCliApiKey = false,
  revokingCliApiKeyId = null,
  onGenerateCliApiKey,
  onCopyGeneratedCliApiKey,
  onClearGeneratedCliApiKey,
  onRevokeCliApiKey,
  onOpenCliApiKeyMachine,
  machineCountsByOwnerId,
  onOpenMachinesForOwner,
}: AccountSettingsPureProps) {
  const { t, i18n } = useTranslation();
  const isMobile = useIsMobile();
  const isWorkspaceSurface = surface === 'workspace';
  const isMembersSurface = surface === 'members';
  const workspaceSubpages = useAvailableSettingsSubpages(['shares', 'data']);
  const [inviteDialogOpen, setInviteDialogOpen] = useState(false);
  useEffect(() => {
    if (initialInviteOpen && isMembersSurface && hasAdminPermission) setInviteDialogOpen(true);
  }, [initialInviteOpen, isMembersSurface, hasAdminPermission]);
  const inviteDialogOpenRef = useRef(inviteDialogOpen);
  inviteDialogOpenRef.current = inviteDialogOpen;
  const [failedInvite, setFailedInvite] = useState<InviteDraft | null>(null);
  const saveForm = useConfirmedForm();
  const [deleteUserDialogOpen, setDeleteUserDialogOpen] = useState(false);
  const [userToDelete, setUserToDelete] = useState<string | null>(null);
  const [pendingInvitations, setPendingInvitations] = useState(initialPendingInvitations);
  const [cancellingInvitationIds, setCancellingInvitationIds] = useState<Set<string>>(
    () => new Set()
  );
  const [leaveDialogOpen, setLeaveDialogOpen] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deleteBlockedDialogOpen, setDeleteBlockedDialogOpen] = useState(false);
  const [deleteConfirmText, setDeleteConfirmText] = useState('');
  const [deleteConfirmTouched, setDeleteConfirmTouched] = useState(false);
  const [deleteAccountDialogOpen, setDeleteAccountDialogOpen] = useState(false);
  const [deleteAccountConfirmText, setDeleteAccountConfirmText] = useState('');
  const [deleteAccountConfirmTouched, setDeleteAccountConfirmTouched] = useState(false);
  const [workspaceNameDraft, setWorkspaceNameDraft] = useState(organization.name);
  const [workspaceNameBaseline, setWorkspaceNameBaseline] = useState(organization.name);
  const [isEditingWorkspaceName, setIsEditingWorkspaceName] = useState(false);
  const [isRenamingOrganization, setIsRenamingOrganization] = useState(false);
  const [cliApiKeyDialogOpen, setCliApiKeyDialogOpen] = useState(false);
  const [cliApiKeyNote, setCliApiKeyNote] = useState('');
  const [cliApiKeyToRevoke, setCliApiKeyToRevoke] = useState<CliApiKeyRecord | null>(null);
  const describeApiKey = (apiKey: CliApiKeyRecord) =>
    describeCliApiKey(apiKey, {
      machineNamesById: cliApiKeyMachineNames,
      currentMachineId,
      language: i18n.language,
      t,
    });
  const cliApiKeyToRevokeDisplay = cliApiKeyToRevoke ? describeApiKey(cliApiKeyToRevoke) : null;
  const { listed: listedCliApiKeys, signIn: signInCliApiKeys } = partitionCliApiKeys(cliApiKeys);
  const [signInCliApiKeysOpen, setSignInCliApiKeysOpen] = useState(false);
  const renderCliApiKeyRow = (apiKey: CliApiKeyRecord) => {
    const display = describeApiKey(apiKey);
    const machineIds = apiKey.machineIds ?? [];
    const linkedMachineId =
      machineIds.length === 1 && cliApiKeyMachineNames.has(machineIds[0]!)
        ? machineIds[0]!
        : undefined;
    return (
      <CompactRow
        key={apiKey.id}
        label={display.title}
        helper={
          <span>
            {[
              apiKey.keyPreview,
              linkedMachineId && onOpenCliApiKeyMachine ? (
                <Button
                  key="machine"
                  type="button"
                  variant="link"
                  size="small"
                  onClick={() => onOpenCliApiKeyMachine(linkedMachineId)}
                >
                  {cliApiKeyMachineNames.get(linkedMachineId)}
                </Button>
              ) : null,
              display.sourceLabel,
              display.lifetime,
              display.createdAt,
              display.lastUsed,
            ]
              .filter(Boolean)
              .map((part, index) => (
                <Fragment key={index}>
                  {index > 0 ? ' · ' : null}
                  {part}
                </Fragment>
              ))}
          </span>
        }
      >
        <span {...stylex.props(styles.tokenControls)}>
          {display.isCurrentMachine ? (
            <Badge>{t('settings.account.cliAuth.currentMachine')}</Badge>
          ) : null}
          <Button
            variant="secondary"
            size="small"
            onClick={() => setCliApiKeyToRevoke(apiKey)}
            disabled={revokingCliApiKeyId === apiKey.id}
          >
            {revokingCliApiKeyId === apiKey.id ? <Spinner size="small" /> : null}
            {t('settings.account.cliAuth.revokeButton')}
          </Button>
        </span>
      </CompactRow>
    );
  };
  const workspaceNameInputRef = useRef<HTMLInputElement>(null);

  // Profile: user display-name inline edit (mirrors the workspace name pattern).
  const [userNameDraft, setUserNameDraft] = useState(currentUser?.name ?? '');
  const [userNameBaseline, setUserNameBaseline] = useState(currentUser?.name ?? '');
  const [isEditingUserName, setIsEditingUserName] = useState(false);
  const [isSavingUserName, setIsSavingUserName] = useState(false);
  const userNameInputRef = useRef<HTMLInputElement>(null);

  // Optimistic avatar state; the parent persists to R2 + BetterAuth and we
  // mirror the returned URL locally so the new image paints immediately.
  const [userImage, setUserImage] = useState<string | null | undefined>(currentUser?.image ?? null);
  const [workspaceLogo, setWorkspaceLogo] = useState<string | null | undefined>(
    organization.logo ?? null
  );

  useEffect(() => {
    setPendingInvitations(initialPendingInvitations);
  }, [initialPendingInvitations]);

  useEffect(() => {
    setUserNameDraft(currentUser?.name ?? '');
    setUserNameBaseline(currentUser?.name ?? '');
  }, [currentUser?.name]);

  useEffect(() => {
    setUserImage(currentUser?.image ?? null);
  }, [currentUser?.image]);

  useEffect(() => {
    setWorkspaceLogo(organization.logo ?? null);
  }, [organization.logo]);

  useEffect(() => {
    if (!isEditingUserName) return;
    userNameInputRef.current?.focus();
    userNameInputRef.current?.select();
  }, [isEditingUserName]);

  useEffect(() => {
    setWorkspaceNameDraft(organization.name);
    setWorkspaceNameBaseline(organization.name);
  }, [organization.name]);

  useEffect(() => {
    if (!isEditingWorkspaceName) return;
    workspaceNameInputRef.current?.focus();
    workspaceNameInputRef.current?.select();
  }, [isEditingWorkspaceName]);

  const trimmedWorkspaceName = workspaceNameDraft.trim();
  const canRenameOrganization = hasAdminPermission && Boolean(onRenameOrganization);
  const workspaceNameChanged = trimmedWorkspaceName !== workspaceNameBaseline;
  const workspaceNameInvalid = trimmedWorkspaceName.length === 0;

  const beginWorkspaceNameEdit = () => {
    if (!canRenameOrganization || isRenamingOrganization) {
      return;
    }
    setWorkspaceNameDraft(workspaceNameBaseline);
    setIsEditingWorkspaceName(true);
  };

  const cancelWorkspaceNameEdit = () => {
    setWorkspaceNameDraft(workspaceNameBaseline);
    setIsEditingWorkspaceName(false);
  };

  const commitWorkspaceNameEdit = async () => {
    if (!canRenameOrganization || isRenamingOrganization) {
      return;
    }
    if (workspaceNameInvalid || !workspaceNameChanged) {
      cancelWorkspaceNameEdit();
      return;
    }

    const previousName = workspaceNameBaseline;
    const nextName = trimmedWorkspaceName;
    setIsEditingWorkspaceName(false);
    setWorkspaceNameDraft(nextName);
    setWorkspaceNameBaseline(nextName);
    setIsRenamingOrganization(true);
    try {
      await onRenameOrganization?.(nextName);
    } catch {
      // The container owns the error toast; revert the optimistic label on failure.
      setWorkspaceNameDraft(previousName);
      setWorkspaceNameBaseline(previousName);
    } finally {
      setIsRenamingOrganization(false);
    }
  };

  const handleWorkspaceNameKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      cancelWorkspaceNameEdit();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      event.currentTarget.blur();
    }
  };

  const trimmedUserName = userNameDraft.trim();
  const canEditUserName = Boolean(onUpdateUserName);
  const userNameChanged = trimmedUserName !== userNameBaseline;
  const userNameInvalid = trimmedUserName.length === 0;

  const beginUserNameEdit = () => {
    if (!canEditUserName || isSavingUserName) return;
    setUserNameDraft(userNameBaseline);
    setIsEditingUserName(true);
  };

  const cancelUserNameEdit = () => {
    setUserNameDraft(userNameBaseline);
    setIsEditingUserName(false);
  };

  const commitUserNameEdit = async () => {
    if (!canEditUserName || isSavingUserName) return;
    if (userNameInvalid || !userNameChanged) {
      cancelUserNameEdit();
      return;
    }

    const previousName = userNameBaseline;
    const nextName = trimmedUserName;
    setIsEditingUserName(false);
    setUserNameDraft(nextName);
    setUserNameBaseline(nextName);
    setIsSavingUserName(true);
    try {
      await onUpdateUserName?.(nextName);
    } catch {
      // The container owns the error toast; revert the optimistic label.
      setUserNameDraft(previousName);
      setUserNameBaseline(previousName);
    } finally {
      setIsSavingUserName(false);
    }
  };

  const handleUserNameKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      cancelUserNameEdit();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      event.currentTarget.blur();
    }
  };

  const handleUploadAvatar = async (kind: AvatarKind, file: File) => {
    if (!onUploadAvatar) return;
    const url = await onUploadAvatar({ kind, file });
    if (kind === 'user') {
      setUserImage(url);
    } else {
      setWorkspaceLogo(url);
    }
  };

  const handleInviteMember = (email: string, invitedRole: InviteMemberRole) => {
    setInviteDialogOpen(false);
    void saveForm(
      async () => {
        const result = await onInviteMember(email, invitedRole);
        if (result) setPendingInvitations((prev) => [...prev, result]);
      },
      {
        pendingTitle: t('common.inviting'),
        failureTitle: t('workspace.invite.error'),
        reopen: () => {
          if (inviteDialogOpenRef.current) return false;
          setFailedInvite({ email, role: invitedRole });
          setInviteDialogOpen(true);
          return true;
        },
      }
    );
  };

  const handleRemoveMember = async () => {
    if (!userToDelete) return;
    try {
      await onRemoveMember(userToDelete);
    } finally {
      setDeleteUserDialogOpen(false);
      setUserToDelete(null);
    }
  };

  const handleCliApiKeyDialogOpenChange = (open: boolean) => {
    setCliApiKeyDialogOpen(open);
    if (!open) {
      setCliApiKeyNote('');
      onClearGeneratedCliApiKey?.();
    }
  };

  const handleCreateCliApiKey = async () => {
    await onGenerateCliApiKey?.(cliApiKeyNote);
  };

  const cancelInvitation = async (invitationId: string) => {
    setCancellingInvitationIds((prev) => new Set(prev).add(invitationId));
    try {
      await onCancelInvitation(invitationId);
      setPendingInvitations((prev) => prev.filter((inv) => inv.id !== invitationId));
    } catch {
      // Error already handled by onCancelInvitation (toast shown)
    } finally {
      setCancellingInvitationIds((prev) => {
        const next = new Set(prev);
        next.delete(invitationId);
        return next;
      });
    }
  };

  const handleDeleteOrganizationConfirm = () => {
    if (deleteConfirmText !== organization.name) {
      return;
    }
    setDeleteDialogOpen(false);
    setDeleteConfirmText('');
    setDeleteConfirmTouched(false);
    void onDeleteOrganization();
  };

  const handleDeleteAccountConfirm = () => {
    if (!currentUser?.email || deleteAccountConfirmText !== currentUser.email) {
      return;
    }
    setDeleteAccountDialogOpen(false);
    setDeleteAccountConfirmText('');
    setDeleteAccountConfirmTouched(false);
    void onDeleteAccount?.();
  };

  const showDeleteWorkspaceMismatch =
    deleteConfirmTouched && deleteConfirmText.length > 0 && deleteConfirmText !== organization.name;
  const showDeleteAccountMismatch =
    deleteAccountConfirmTouched &&
    deleteAccountConfirmText.length > 0 &&
    Boolean(currentUser?.email) &&
    deleteAccountConfirmText !== currentUser?.email;

  const securitySlot = surface === 'workspace' ? workspaceSecuritySlot : undefined;
  const membersView = encryptedMembersSlot ?? ((accountList: ReactNode) => accountList);

  // The placeholders are silent; Account shows its known values and announces its own reads.
  const loadingStatus =
    loading && surface !== 'account' ? (
      <span role="status" {...stylex.props(settingsCatalog.srOnly)}>
        {t('common.loading')}
      </span>
    ) : null;

  if (isMobile) {
    return (
      <>
        {securitySlot}
        {loadingStatus}
        <MobileAccountSettings
          surface={surface}
          loading={loading}
          encryptedWorkspace={encryptedWorkspace}
          currentUser={currentUser}
          organization={organization}
          role={role}
          hasAdminPermission={hasAdminPermission}
          members={members}
          pendingInvitations={initialPendingInvitations}
          workspaceJoinRequestsSlot={workspaceJoinRequestsSlot}
          encryptedMembersSlot={encryptedMembersSlot}
          workspaceOwnershipSlot={workspaceOwnershipSlot}
          memberLimit={memberLimit}
          memberLimitReached={memberLimitReached}
          billingUiAvailable={billingUiAvailable}
          seatPreview={seatPreview}
          onRefreshSeatPreview={onRefreshSeatPreview}
          refreshingSeatPreview={refreshingSeatPreview}
          onSignOut={onSignOut}
          onInviteMember={onInviteMember}
          onRemoveMember={onRemoveMember}
          onUpdateRole={onUpdateRole}
          onCopyInviteLink={onCopyInviteLink}
          onCancelInvitation={onCancelInvitation}
          onLeaveOrganization={onLeaveOrganization}
          onDeleteOrganization={onDeleteOrganization}
          deleteBillingGuard={deleteBillingGuard}
          onDeleteAccount={onDeleteAccount}
          onRenameOrganization={onRenameOrganization}
          onOpenRecovery={onOpenRecovery}
          getInviteLink={getInviteLink}
          onUpdateUserName={onUpdateUserName}
          onUploadAvatar={onUploadAvatar}
          linkedAccounts={linkedAccounts}
          isLoadingLinkedAccounts={isLoadingLinkedAccounts}
          onConnectAccount={onConnectAccount}
          showLinkedAccounts={showLinkedAccounts}
          hasPasswordCredential={hasPasswordCredential}
          onChangePassword={onChangePassword}
          onVerifyCurrentPassword={onVerifyCurrentPassword}
          onSetupPassword={onSetupPassword}
          canGenerateCliApiKey={canGenerateCliApiKey}
          cliApiKeys={cliApiKeys}
          cliApiKeyMachineNames={cliApiKeyMachineNames}
          currentMachineId={currentMachineId}
          isLoadingCliApiKeys={isLoadingCliApiKeys}
          isCreatingCliApiKey={isCreatingCliApiKey}
          hasGeneratedCliApiKey={hasGeneratedCliApiKey}
          revokingCliApiKeyId={revokingCliApiKeyId}
          onGenerateCliApiKey={onGenerateCliApiKey}
          onCopyGeneratedCliApiKey={onCopyGeneratedCliApiKey}
          onClearGeneratedCliApiKey={onClearGeneratedCliApiKey}
          onRevokeCliApiKey={onRevokeCliApiKey}
          onOpenCliApiKeyMachine={onOpenCliApiKeyMachine}
          machineCountsByOwnerId={machineCountsByOwnerId}
          onOpenMachinesForOwner={onOpenMachinesForOwner}
          accountMachinesSlot={accountMachinesSlot}
          accountBillingSlot={accountBillingSlot}
        />
      </>
    );
  }

  return (
    <div {...stylex.props(settingsSurface.container)}>
      {securitySlot}
      {loadingStatus}
      {/* Profile: who the person is — email, display name, avatar, connected accounts. */}
      {surface === 'account' ? (
        <CompactSection title={t('settings.profile.title')}>
          {currentUser?.email ? (
            <CompactRow label={t('settings.profile.email')}>
              <span {...stylex.props(styles.valueText, styles.valueQuiet)}>
                {currentUser.email}
              </span>
            </CompactRow>
          ) : null}
          <CompactRow label={t('settings.profile.name')}>
            {canEditUserName ? (
              isEditingUserName ? (
                <Input
                  ref={userNameInputRef}
                  id="profile-name"
                  value={userNameDraft}
                  onChange={(event) => setUserNameDraft(event.target.value)}
                  onBlur={() => {
                    void commitUserNameEdit();
                  }}
                  onKeyDown={handleUserNameKeyDown}
                  maxLength={120}
                  placeholder={t('settings.profile.namePlaceholder')}
                  disabled={isSavingUserName}
                  aria-label={t('settings.profile.name')}
                />
              ) : (
                <Button
                  variant="ghost"
                  size="small"
                  className={stylex.props(styles.valueButton).className}
                  onClick={beginUserNameEdit}
                  disabled={isSavingUserName}
                  aria-label={t('settings.profile.nameEditLabel')}
                >
                  <span {...stylex.props(styles.value)}>
                    {userNameBaseline || t('settings.profile.nameEmpty')}
                  </span>
                  {isSavingUserName ? (
                    <Spinner size="small" />
                  ) : (
                    <Pencil {...stylex.props(styles.valueIcon)} />
                  )}
                </Button>
              )
            ) : (
              <span {...stylex.props(styles.valueText)}>{userNameBaseline || '—'}</span>
            )}
          </CompactRow>
          <CompactRow label={t('settings.profile.avatar.label')}>
            <AvatarEditor
              kind="user"
              name={userNameBaseline}
              image={userImage}
              email={currentUser?.email}
              editable={Boolean(onUploadAvatar)}
              onUpload={(file) => handleUploadAvatar('user', file)}
            />
          </CompactRow>
          {showLinkedAccounts ? (
            <CompactRow label={t('settings.profile.bindings.label')}>
              <LinkedAccountsList
                accounts={linkedAccounts}
                loading={isLoadingLinkedAccounts}
                onConnect={onConnectAccount}
              />
            </CompactRow>
          ) : null}
        </CompactSection>
      ) : null}

      {surface === 'account' ? (
        <>
          {accountMachinesSlot}
          {accountBillingSlot}
        </>
      ) : null}

      {/* Workspace: name + logo. */}
      {isWorkspaceSurface ? (
        <CompactSection title={t('settings.workspace.title')} ariaBusy={loading}>
          <CompactRow label={t('settings.account.workspaceName')}>
            {loading ? (
              <span {...stylex.props(styles.valuePending)}>
                <Skeleton width={96} height={12} />
              </span>
            ) : canRenameOrganization ? (
              isEditingWorkspaceName ? (
                <Input
                  ref={workspaceNameInputRef}
                  id="workspace-name"
                  value={workspaceNameDraft}
                  onChange={(event) => setWorkspaceNameDraft(event.target.value)}
                  onBlur={() => {
                    void commitWorkspaceNameEdit();
                  }}
                  onKeyDown={handleWorkspaceNameKeyDown}
                  maxLength={120}
                  placeholder={t('settings.account.workspaceNamePlaceholder')}
                  disabled={isRenamingOrganization}
                  aria-label={t('settings.account.workspaceName')}
                />
              ) : (
                <Button
                  variant="ghost"
                  size="small"
                  className={stylex.props(styles.valueButton).className}
                  onClick={beginWorkspaceNameEdit}
                  disabled={isRenamingOrganization}
                  aria-label={t('settings.account.workspaceNameEditLabel')}
                >
                  <span {...stylex.props(styles.value)}>{workspaceNameBaseline}</span>
                  {isRenamingOrganization ? (
                    <Spinner size="small" />
                  ) : (
                    <Pencil {...stylex.props(styles.valueIcon)} />
                  )}
                </Button>
              )
            ) : (
              <span {...stylex.props(styles.valueText)}>{organization.name}</span>
            )}
          </CompactRow>
          <CompactRow label={t('settings.workspace.avatar.label')}>
            {loading ? (
              <Skeleton shape="block" width={32} height={32} />
            ) : (
              <AvatarEditor
                kind="workspace"
                name={workspaceNameBaseline}
                image={workspaceLogo}
                editable={canRenameOrganization && Boolean(onUploadAvatar)}
                onUpload={(file) => handleUploadAvatar('workspace', file)}
              />
            )}
          </CompactRow>
        </CompactSection>
      ) : null}

      {surface === 'account' ? (
        <Dialog.Root open={cliApiKeyDialogOpen} onOpenChange={handleCliApiKeyDialogOpenChange}>
          <Dialog.Content>
            <Dialog.Header>
              <Dialog.Title>
                {hasGeneratedCliApiKey
                  ? t('settings.account.cliAuth.createdDialogTitle')
                  : t('settings.account.cliAuth.createDialogTitle')}
              </Dialog.Title>
              <Dialog.Description>
                {hasGeneratedCliApiKey
                  ? t('settings.account.cliAuth.createdDialogDescription')
                  : t('settings.account.cliAuth.createDialogDescription')}
              </Dialog.Description>
            </Dialog.Header>
            {hasGeneratedCliApiKey ? (
              <div {...stylex.props(styles.dialogBody)}>
                <p {...stylex.props(styles.prose)}>{t('settings.account.cliAuth.usageHint')}</p>
                <Button
                  variant="secondary"
                  size="small"
                  className={stylex.props(styles.alignSelfStart).className}
                  onClick={() => {
                    void onCopyGeneratedCliApiKey?.();
                  }}
                  disabled={!onCopyGeneratedCliApiKey}
                >
                  <Copy {...stylex.props(styles.icon)} />
                  {t('settings.account.cliAuth.copyGeneratedButton')}
                </Button>
              </div>
            ) : (
              <div {...stylex.props(styles.field)}>
                <UiField.Label htmlFor="cli-api-key-note">
                  {t('settings.account.cliAuth.noteLabel')}
                </UiField.Label>
                <Input
                  id="cli-api-key-note"
                  value={cliApiKeyNote}
                  onChange={(event) => setCliApiKeyNote(event.target.value)}
                  maxLength={160}
                  placeholder={t('settings.account.cliAuth.notePlaceholder')}
                />
                <UiField.Description>
                  {t('settings.account.cliAuth.noteHelper')}
                </UiField.Description>
              </div>
            )}
            <Dialog.Footer>
              <Button
                variant="secondary"
                size="small"
                onClick={() => handleCliApiKeyDialogOpenChange(false)}
                disabled={isCreatingCliApiKey}
              >
                {hasGeneratedCliApiKey ? t('common.close') : t('common.cancel')}
              </Button>
              {!hasGeneratedCliApiKey && (
                <Button
                  size="small"
                  onClick={() => {
                    void handleCreateCliApiKey();
                  }}
                  disabled={isCreatingCliApiKey || !onGenerateCliApiKey}
                >
                  {isCreatingCliApiKey && <Spinner size="small" />}
                  {t('settings.account.cliAuth.createConfirmButton')}
                </Button>
              )}
            </Dialog.Footer>
          </Dialog.Content>
        </Dialog.Root>
      ) : null}

      {surface === 'account' ? (
        <AlertDialog.Root
          open={Boolean(cliApiKeyToRevoke)}
          onOpenChange={(open) => {
            if (!open) setCliApiKeyToRevoke(null);
          }}
        >
          <AlertDialog.Content>
            <AlertDialog.Header>
              <AlertDialog.Title>
                {t('settings.account.cliAuth.revokeDialogTitle')}
              </AlertDialog.Title>
              <AlertDialog.Description>
                {t('settings.account.cliAuth.revokeDialogDescription', {
                  note: cliApiKeyToRevokeDisplay?.title ?? '',
                })}
                {cliApiKeyToRevokeDisplay?.isCurrentMachine
                  ? ` ${t('settings.account.cliAuth.revokeCurrentMachineWarning')}`
                  : null}
              </AlertDialog.Description>
            </AlertDialog.Header>
            <AlertDialog.Footer>
              <AlertDialog.Cancel>{t('common.cancel')}</AlertDialog.Cancel>
              <AlertDialog.Action
                onClick={() => {
                  setCliApiKeyToRevoke(null);
                  if (cliApiKeyToRevoke) void onRevokeCliApiKey?.(cliApiKeyToRevoke.id);
                }}
                disabled={!cliApiKeyToRevoke}
                variant="destructive"
              >
                <Trash2 {...stylex.props(styles.icon)} />
                {t('settings.account.cliAuth.revokeConfirmButton')}
              </AlertDialog.Action>
            </AlertDialog.Footer>
          </AlertDialog.Content>
        </AlertDialog.Root>
      ) : null}

      {/* Members: each a row answered by their role; the role menu also removes them. */}
      {isMembersSurface
        ? membersView(
            <CompactSection
              title={t('workspace.members.title')}
              ariaBusy={loading}
              // The header is as tall as the invite button most people will get.
              headerRight={loading ? <span {...stylex.props(styles.valuePending)} /> : undefined}
              actions={
                hasAdminPermission && (
                  <Button variant="ghost" icon={false} onClick={() => setInviteDialogOpen(true)}>
                    {t('workspace.members.invite')}
                  </Button>
                )
              }
            >
              {loading ? [0, 1, 2].map((index) => <MemberRowSkeleton key={index} />) : null}
              {members.map((member) => {
                const isEditable =
                  hasAdminPermission &&
                  member.role !== 'owner' &&
                  member.userId !== currentUser?.id;
                const name = member.user?.name || member.user?.email || '—';
                const label =
                  member.userId === currentUser?.id
                    ? `${name} (${t('workspace.members.you', 'you')})`
                    : name;

                return (
                  <CompactRow
                    key={member.id}
                    leading={<UserAvatar user={member.user} size="large" />}
                    label={label}
                    helper={member.user?.name ? member.user?.email : undefined}
                  >
                    {!encryptedWorkspace &&
                    onOpenMachinesForOwner &&
                    (machineCountsByOwnerId?.get(member.userId) ?? 0) > 0 ? (
                      <Button
                        type="button"
                        variant="link"
                        size="small"
                        onClick={() => onOpenMachinesForOwner(member.userId)}
                      >
                        {t('workspace.members.machineCount', '{{count}} machines', {
                          count: machineCountsByOwnerId?.get(member.userId) ?? 0,
                        })}
                      </Button>
                    ) : null}
                    {isEditable ? (
                      <Menu.Root>
                        <Menu.Trigger render={<Button variant="secondary" size="small" />}>
                          {t(`organization.role.${member.role}`)}
                          <ChevronDown {...stylex.props(styles.valueIcon)} />
                        </Menu.Trigger>
                        <Menu.Content align="end">
                          {(['member', 'admin'] as const).map((nextRole) => (
                            <Menu.Item
                              key={nextRole}
                              inset
                              icon={
                                member.role === nextRole ? (
                                  <Check {...stylex.props(styles.glyph)} />
                                ) : undefined
                              }
                              onClick={() => {
                                void onUpdateRole(member, nextRole);
                              }}
                            >
                              {t(`organization.role.${nextRole}`)}
                            </Menu.Item>
                          ))}
                          <Menu.Separator />
                          <Menu.Item
                            inset
                            tone="destructive"
                            onClick={() => {
                              setUserToDelete(member.id);
                              setDeleteUserDialogOpen(true);
                            }}
                          >
                            {t('workspace.members.removeFromWorkspace')}
                          </Menu.Item>
                        </Menu.Content>
                      </Menu.Root>
                    ) : (
                      <span {...stylex.props(styles.valueText, styles.valueQuiet)}>
                        {t(`organization.role.${member.role}`)}
                      </span>
                    )}
                  </CompactRow>
                );
              })}
            </CompactSection>
          )
        : null}

      {/* Pending invitations: each answered by its status; the menu copies or withdraws it. */}
      {isMembersSurface && pendingInvitations.length > 0 ? (
        <CompactSection title={t('workspace.invitations.title')}>
          {pendingInvitations.map((invitation) => {
            const status = t(`workspace.invitations.${invitation.status.toLowerCase()}`);
            const cancelling = cancellingInvitationIds.has(invitation.id);
            return (
              <CompactRow
                key={invitation.id}
                label={invitation.email}
                helper={t(`organization.role.${invitation.role}`)}
              >
                {invitation.status === 'pending' ? (
                  <Menu.Root>
                    <Menu.Trigger
                      render={<Button variant="secondary" size="small" disabled={cancelling} />}
                    >
                      {cancelling ? <Spinner size="small" /> : null}
                      {status}
                      <ChevronDown {...stylex.props(styles.valueIcon)} />
                    </Menu.Trigger>
                    <Menu.Content align="end">
                      <Menu.Item
                        icon={Copy}
                        onClick={() => {
                          void onCopyInviteLink(getInviteLink(invitation));
                        }}
                      >
                        {t('workspace.invitations.copyLink')}
                      </Menu.Item>
                      {hasAdminPermission ? (
                        <Menu.Item
                          tone="destructive"
                          icon={X}
                          onClick={() => {
                            void cancelInvitation(invitation.id);
                          }}
                        >
                          {t('workspace.invitations.cancel')}
                        </Menu.Item>
                      ) : null}
                    </Menu.Content>
                  </Menu.Root>
                ) : (
                  <span {...stylex.props(styles.valueText, styles.valueQuiet)}>{status}</span>
                )}
              </CompactRow>
            );
          })}
        </CompactSection>
      ) : null}

      {isMembersSurface ? workspaceJoinRequestsSlot : null}

      {/* CLI tokens: each a row saying what it is and when it was used, answered by Revoke. */}
      {surface === 'account' && canGenerateCliApiKey ? (
        <CompactSection
          title={t('settings.account.cliAuth.title')}
          actions={
            <Button
              variant="ghost"
              icon={false}
              onClick={() => {
                setCliApiKeyDialogOpen(true);
              }}
              disabled={!onGenerateCliApiKey}
            >
              {t('settings.account.cliAuth.generateButton')}
            </Button>
          }
        >
          {isLoadingCliApiKeys ? (
            <div {...stylex.props(settingsSurface.cardNote, styles.noteLoading)}>
              <Spinner size="small" />
              {t('settings.account.cliAuth.loadingRecords')}
            </div>
          ) : cliApiKeys.length === 0 ? (
            <p {...stylex.props(settingsSurface.cardNote)}>
              {t('settings.account.cliAuth.noRecords')}
            </p>
          ) : (
            [
              ...listedCliApiKeys.map(renderCliApiKeyRow),
              signInCliApiKeys.length > 0 ? (
                <Collapsible.Root
                  key="sign-in-tokens"
                  open={signInCliApiKeysOpen}
                  onOpenChange={setSignInCliApiKeysOpen}
                >
                  <Collapsible.Trigger
                    render={
                      <button
                        type="button"
                        {...stylex.props(
                          settingsSurface.row,
                          settingsSurface.pressableLine,
                          settingsSurface.linkRow
                        )}
                      />
                    }
                  >
                    <span {...stylex.props(settingsSurface.rowText)}>
                      <span {...stylex.props(styles.block, settingsSurface.rowLabel)}>
                        {t('settings.account.cliAuth.signInGroup')}
                      </span>
                      <span {...stylex.props(styles.block, settingsSurface.rowHelper)}>
                        {t('settings.account.cliAuth.signInGroupHelper', {
                          count: signInCliApiKeys.length,
                        })}
                      </span>
                    </span>
                    <span {...stylex.props(settingsSurface.rowControl, settingsSurface.linkEnd)}>
                      {signInCliApiKeys.some(
                        (apiKey) => describeApiKey(apiKey).isCurrentMachine
                      ) ? (
                        <Badge>{t('settings.account.cliAuth.currentMachine')}</Badge>
                      ) : null}
                      <ChevronDown
                        aria-hidden="true"
                        {...stylex.props(
                          settingsSurface.linkMark,
                          styles.chevron,
                          signInCliApiKeysOpen && styles.chevronOpen
                        )}
                      />
                    </span>
                  </Collapsible.Trigger>
                  <Collapsible.Panel>
                    {signInCliApiKeys.map((apiKey) => (
                      <div
                        key={apiKey.id}
                        {...stylex.props(settingsSurface.line, settingsSurface.lineRuled)}
                      >
                        {renderCliApiKeyRow(apiKey)}
                      </div>
                    ))}
                  </Collapsible.Panel>
                </Collapsible.Root>
              ) : null,
            ]
          )}
        </CompactSection>
      ) : null}

      {surface === 'account' && onOpenRecovery ? (
        <CompactSection title={t('e2ee.security.title')}>
          <CompactRow label={t('e2ee.recovery.manage')} helper={t('e2ee.recovery.explanation')}>
            <Button
              variant="secondary"
              size="small"
              data-testid="e2ee-account-recovery"
              onClick={onOpenRecovery}
            >
              {t('e2ee.recovery.passkeyManage')}
            </Button>
          </CompactRow>
        </CompactSection>
      ) : null}

      {/* Sign-in: how this account signs in, and leaving it — the page's last group. */}
      {surface === 'account' ? (
        <CompactSection title={t('settings.account.signIn.title')}>
          {onChangePassword && onSetupPassword ? (
            <CompactRow
              label={t('settings.profile.password.label')}
              helper={
                isLoadingLinkedAccounts ? (
                  <Skeleton inline width={192} height="0.75em" />
                ) : hasPasswordCredential ? (
                  t('settings.profile.password.helper')
                ) : (
                  t('settings.profile.password.setupHelper')
                )
              }
              helperBlock={isLoadingLinkedAccounts}
            >
              {isLoadingLinkedAccounts ? (
                <span {...stylex.props(styles.valuePending)}>
                  <Skeleton width={72} height={12} />
                </span>
              ) : (
                <ChangePasswordButton
                  hasPassword={hasPasswordCredential}
                  onChangePassword={onChangePassword}
                  onVerifyCurrentPassword={onVerifyCurrentPassword}
                  onSetupPassword={onSetupPassword}
                />
              )}
            </CompactRow>
          ) : null}
          <CompactRow label={t('settings.account.signOut')}>
            <Button
              variant="secondary"
              size="small"
              onClick={() => {
                void onSignOut();
              }}
            >
              {t('settings.account.signOutShort')}
            </Button>
          </CompactRow>
        </CompactSection>
      ) : null}

      {isWorkspaceSurface && workspaceSubpages.length > 0 ? (
        <CompactSection title={t('settings.workspace.sections.sharingExport', 'Sharing & export')}>
          {workspaceSubpages.map((tabId) => (
            <SettingsSubpageRow key={tabId} tabId={tabId} />
          ))}
        </CompactSection>
      ) : null}

      {/* Danger Zone: which rows it holds follows the person's role, so it waits for one. */}
      {isWorkspaceSurface && !loading ? (
        <CompactSection title={t('workspace.danger.title')} tone="danger">
          {role === 'owner' ? workspaceOwnershipSlot : null}
          {role !== 'owner' && (
            <CompactRow
              label={t('workspace.danger.leaveWorkspace.title')}
              helper={t(
                encryptedWorkspace
                  ? 'workspace.danger.leaveWorkspace.encryptedMemberGuidance'
                  : 'workspace.danger.leaveWorkspace.description'
              )}
            >
              {encryptedWorkspace ? null : (
                <Button
                  variant="secondary"
                  size="small"
                  tone="destructive"
                  onClick={() => setLeaveDialogOpen(true)}
                >
                  {t('workspace.danger.leaveWorkspace.button')}
                </Button>
              )}
            </CompactRow>
          )}
          {role === 'owner' && (
            <CompactRow
              label={t('workspace.danger.deleteWorkspace.title')}
              helper={t(
                encryptedWorkspace
                  ? 'workspace.danger.deleteWorkspace.encryptedDescription'
                  : 'workspace.danger.deleteWorkspace.description'
              )}
            >
              <Button
                variant="secondary"
                size="small"
                tone="destructive"
                onClick={() => {
                  // A live subscription blocks deletion outright; surface the
                  // guidance dialog instead of the type-to-confirm flow (the
                  // backend would reject the delete anyway).
                  if (deleteBillingGuard?.kind === 'active-subscription') {
                    setDeleteBlockedDialogOpen(true);
                    return;
                  }
                  setDeleteDialogOpen(true);
                }}
              >
                {t('workspace.danger.deleteWorkspace.button')}
              </Button>
            </CompactRow>
          )}
        </CompactSection>
      ) : null}

      {/* Invite Dialog.Root */}
      <InviteMemberDialog
        open={inviteDialogOpen}
        onOpenChange={(open) => {
          setInviteDialogOpen(open);
          if (!open) setFailedInvite(null);
        }}
        workspaceName={organization.name}
        memberLimit={memberLimit}
        memberLimitReached={memberLimitReached}
        billingUiAvailable={billingUiAvailable}
        hasAdminPermission={hasAdminPermission}
        seatPreview={seatPreview}
        onRefreshSeatPreview={onRefreshSeatPreview}
        refreshingSeatPreview={refreshingSeatPreview}
        initial={failedInvite}
        onInvite={handleInviteMember}
        {...(onOpenBilling ? { onOpenBilling } : {})}
      />

      {/* Remove Member Dialog.Root */}
      <AlertDialog.Root open={deleteUserDialogOpen} onOpenChange={setDeleteUserDialogOpen}>
        <AlertDialog.Content>
          <AlertDialog.Header>
            <AlertDialog.Title>{t('workspace.removeMember.title')}</AlertDialog.Title>
            <AlertDialog.Description>
              {t('workspace.removeMember.description')}{' '}
              {billingUiAvailable ? t('billing.seatRemovalConsequences') : null}
            </AlertDialog.Description>
          </AlertDialog.Header>
          <AlertDialog.Footer>
            <AlertDialog.Cancel>{t('common.cancel')}</AlertDialog.Cancel>
            <AlertDialog.Action
              onClick={() => {
                void handleRemoveMember();
              }}
              variant="destructive"
            >
              {t('common.remove')}
            </AlertDialog.Action>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog.Root>

      {/* Leave Workspace Dialog.Root */}
      <AlertDialog.Root open={leaveDialogOpen} onOpenChange={setLeaveDialogOpen}>
        <AlertDialog.Content>
          <AlertDialog.Header>
            <AlertDialog.Title>
              {t('workspace.danger.leaveWorkspace.confirmTitle')}
            </AlertDialog.Title>
            <AlertDialog.Description>
              {t('workspace.danger.leaveWorkspace.confirmDescription', {
                workspace: organization.name,
              })}{' '}
              {billingUiAvailable ? t('billing.seatRemovalConsequences') : null}
            </AlertDialog.Description>
          </AlertDialog.Header>
          <AlertDialog.Footer>
            <AlertDialog.Cancel>{t('common.cancel')}</AlertDialog.Cancel>
            <AlertDialog.Action
              onClick={() => {
                setLeaveDialogOpen(false);
                void onLeaveOrganization();
              }}
              variant="destructive"
            >
              {t('workspace.danger.leaveWorkspace.confirmButton')}
            </AlertDialog.Action>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog.Root>

      {/* Paid workspace: deletion blocked until the subscription is canceled */}
      <AlertDialog.Root open={deleteBlockedDialogOpen} onOpenChange={setDeleteBlockedDialogOpen}>
        <AlertDialog.Content>
          <AlertDialog.Header>
            <AlertDialog.Title>
              {t(
                billingUiAvailable
                  ? 'workspace.deletePaidBlockedTitle'
                  : 'workspace.deleteBlockedMobileTitle'
              )}
            </AlertDialog.Title>
            <AlertDialog.Description>
              {t(
                billingUiAvailable
                  ? 'workspace.deletePaidBlockedDescription'
                  : 'workspace.deleteBlockedMobileDescription'
              )}
            </AlertDialog.Description>
          </AlertDialog.Header>
          <AlertDialog.Footer>
            <AlertDialog.Cancel>{t('common.cancel')}</AlertDialog.Cancel>
            {billingUiAvailable && onOpenBilling ? (
              <AlertDialog.Action
                onClick={() => {
                  setDeleteBlockedDialogOpen(false);
                  onOpenBilling();
                }}
              >
                {t('workspace.deletePaidBlockedGoToBilling')}
              </AlertDialog.Action>
            ) : null}
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog.Root>

      {/* Delete Workspace Dialog.Root */}
      <Dialog.Root
        open={deleteDialogOpen}
        onOpenChange={(open) => {
          setDeleteDialogOpen(open);
          if (!open) {
            setDeleteConfirmText('');
            setDeleteConfirmTouched(false);
          }
        }}
      >
        <Dialog.Content>
          <Dialog.Header>
            <Dialog.Title>{t('workspace.danger.deleteWorkspace.confirmTitle')}</Dialog.Title>
            <Dialog.Description>
              {t('workspace.danger.deleteWorkspace.confirmDescription', {
                workspace: organization.name,
              })}{' '}
              {billingUiAvailable ? t('billing.workspaceDeletionCharges') : null}
            </Dialog.Description>
          </Dialog.Header>
          <div {...stylex.props(styles.dialogForm)}>
            {encryptedWorkspace ? (
              <Alert.Root tone="danger" data-testid="e2ee-delete-consequences">
                <Alert.Description>
                  {t('workspace.danger.deleteWorkspace.encryptedLoss')}
                </Alert.Description>
                <Alert.Description>
                  {t('workspace.danger.deleteWorkspace.encryptedDownloaded')}
                </Alert.Description>
              </Alert.Root>
            ) : null}
            {billingUiAvailable && deleteBillingGuard?.kind === 'cancel-scheduled' ? (
              <Alert.Root tone="warning">
                <Alert.Description>
                  {t('workspace.deleteCancelingWarning', {
                    date: deleteBillingGuard.formattedPeriodEnd ?? '',
                  })}
                </Alert.Description>
              </Alert.Root>
            ) : null}
            <div {...stylex.props(styles.field)}>
              <UiField.Label htmlFor="confirmText">
                {t('workspace.danger.deleteWorkspace.typeToConfirm', {
                  workspace: organization.name,
                })}
              </UiField.Label>
              <Input
                id="confirmText"
                value={deleteConfirmText}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                autoComplete="off"
                aria-describedby={showDeleteWorkspaceMismatch ? 'confirmText-hint' : undefined}
                onChange={(e) => setDeleteConfirmText(e.target.value)}
                onBlur={() => {
                  if (deleteConfirmText.length > 0) setDeleteConfirmTouched(true);
                }}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                  event.preventDefault();
                  if (deleteConfirmText === organization.name) {
                    handleDeleteOrganizationConfirm();
                  } else if (deleteConfirmText.length > 0) {
                    setDeleteConfirmTouched(true);
                  }
                }}
                placeholder={organization.name}
              />
              {showDeleteWorkspaceMismatch ? (
                <UiField.Description id="confirmText-hint" role="status">
                  {t('workspace.danger.deleteWorkspace.confirmMismatch', {
                    workspace: organization.name,
                  })}
                </UiField.Description>
              ) : null}
            </div>
          </div>
          <Dialog.Footer>
            <Button
              variant="secondary"
              onClick={() => {
                setDeleteDialogOpen(false);
                setDeleteConfirmText('');
                setDeleteConfirmTouched(false);
              }}
            >
              {t('common.cancel')}
            </Button>
            <Button
              variant="destructive"
              onClick={handleDeleteOrganizationConfirm}
              disabled={deleteConfirmText !== organization.name}
            >
              {t('workspace.danger.deleteWorkspace.confirmButton')}
            </Button>
          </Dialog.Footer>
        </Dialog.Content>
      </Dialog.Root>

      {/* Delete Account Dialog.Root */}
      <Dialog.Root
        open={deleteAccountDialogOpen}
        onOpenChange={(open) => {
          setDeleteAccountDialogOpen(open);
          if (!open) {
            setDeleteAccountConfirmText('');
            setDeleteAccountConfirmTouched(false);
          }
        }}
      >
        <Dialog.Content>
          <Dialog.Header>
            <Dialog.Title>{t('settings.account.accountDeletion.confirmTitle')}</Dialog.Title>
            <Dialog.Description>
              {t('settings.account.accountDeletion.confirmDescription')}
            </Dialog.Description>
          </Dialog.Header>
          <div {...stylex.props(styles.dialogForm)}>
            <div {...stylex.props(styles.field)}>
              <UiField.Label htmlFor="deleteAccountConfirmText">
                {t('settings.account.accountDeletion.typeToConfirm', {
                  email: currentUser?.email ?? '',
                })}
              </UiField.Label>
              <Input
                id="deleteAccountConfirmText"
                value={deleteAccountConfirmText}
                onChange={(e) => setDeleteAccountConfirmText(e.target.value)}
                onBlur={() => {
                  if (deleteAccountConfirmText.length > 0) setDeleteAccountConfirmTouched(true);
                }}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                  event.preventDefault();
                  if (currentUser?.email && deleteAccountConfirmText === currentUser.email) {
                    handleDeleteAccountConfirm();
                  } else if (deleteAccountConfirmText.length > 0) {
                    setDeleteAccountConfirmTouched(true);
                  }
                }}
                placeholder={
                  currentUser?.email ?? t('settings.account.accountDeletion.inputPlaceholder')
                }
                type="email"
                autoComplete="email"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                aria-describedby={
                  showDeleteAccountMismatch ? 'deleteAccountConfirmText-hint' : undefined
                }
              />
              {showDeleteAccountMismatch && currentUser?.email ? (
                <UiField.Description id="deleteAccountConfirmText-hint" role="status">
                  {t('settings.account.accountDeletion.confirmMismatch', {
                    email: currentUser.email,
                  })}
                </UiField.Description>
              ) : null}
            </div>
          </div>
          <Dialog.Footer>
            <Button
              variant="secondary"
              onClick={() => {
                setDeleteAccountDialogOpen(false);
                setDeleteAccountConfirmText('');
                setDeleteAccountConfirmTouched(false);
              }}
            >
              {t('common.cancel')}
            </Button>
            <Button
              variant="destructive"
              onClick={handleDeleteAccountConfirm}
              disabled={!currentUser?.email || deleteAccountConfirmText !== currentUser?.email}
            >
              {t('settings.account.accountDeletion.confirmButton')}
            </Button>
          </Dialog.Footer>
        </Dialog.Content>
      </Dialog.Root>
    </div>
  );
}
