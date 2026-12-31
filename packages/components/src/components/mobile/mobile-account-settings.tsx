import { useConfirmedForm } from '@/hooks/use-confirmed-form';
import { control, text } from '@lody/ui/tokens/scales.stylex';
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { button } from '@lody/ui/button/button.tokens.stylex';
import { dialog } from '@lody/ui/dialog/dialog.tokens.stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import type { AvatarKind, CliApiKeyRecord } from '@lody/shared';
import {
  UserPlus,
  Mail,
  Clock,
  Copy,
  Trash2,
  ChevronDown,
  LogOut,
  KeyRound,
  Pencil,
  X,
} from 'lucide-react';
import { Skeleton } from '@lody/ui/skeleton';
import { Spinner } from '@lody/ui/spinner';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Field as UiField } from '@lody/ui/field';
import { Badge } from '@lody/ui/badge';
import { Menu } from '@/ui/menu';
import { UserAvatar } from '../user-avatar';
import { isNativeIOSAppShell } from '@/lib/native-platform';
import { Dialog } from '@/ui/dialog';
import { AlertDialog } from '@/ui/dialog';
import { MobileSettingsRow, MobileSettingsSection } from '@/components/mobile/mobile-settings-row';
import { MobileDeleteWorkspaceSheet } from '@/components/mobile/mobile-delete-workspace-sheet';
import { AvatarEditor } from '../settings/avatar-editor';
import { MemberRowSkeleton } from '../settings/member-row-skeleton';
import { ChangePasswordButton } from '../settings/change-password-button';
import { LinkedAccountsList } from '../settings/linked-accounts-list';
import {
  InviteMemberDialog,
  type InviteDraft,
  type InviteMemberRole,
} from '../settings/invite-member-dialog';
import type { AccountSettingsPureProps } from '../settings/account-setting-pure';
// The theme tokens are imported by path, not by the `@/` alias: the StyleX
// compiler links a theme file on its own and does not follow bundler aliases.
import { themeColors } from '../../style/theme-colors.stylex';
import {
  themeFontSize,
  themeFontWeight,
  themeLineHeight,
  themeRadius,
  themeSpace,
} from '../../style/theme-scale.stylex';

const MONO = 'var(--font-mono, ui-monospace, monospace)';
const TOUCH_BUTTON_HEIGHT = 'calc(var(--spacing) * 9)';
const TOUCH_ICON_BUTTON_SIZE = 'calc(var(--spacing) * 10)';

const styles = stylex.create({
  keyGroupTrigger: {
    display: 'flex',
    width: '100%',
    minHeight: themeSpace[11],
    alignItems: 'center',
    gap: themeSpace[3],
    paddingInline: themeSpace[4],
    paddingBlock: themeSpace[3],
    textAlign: 'start',
    fontSize: themeFontSize.sm,
    lineHeight: themeLineHeight.sm,
  },
  keyGroupBody: {
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    flex: '1 1 0%',
    gap: themeSpace[1],
  },
  keyGroupTitle: {
    display: 'block',
    fontSize: themeFontSize.sm,
    fontWeight: themeFontWeight.medium,
  },
  keyGroupHelp: {
    display: 'block',
    fontSize: themeFontSize.xs,
    color: themeColors.mutedForeground,
  },
  keyGroupChevron: {
    width: themeSpace[4],
    height: themeSpace[4],
    flexShrink: 0,
    color: themeColors.mutedForeground,
    transitionProperty: 'transform',
    transitionDuration: '150ms',
  },
  keyGroupExpanded: { transform: 'rotate(180deg)' },

  foldColumn: { display: 'flex', height: '100%', minHeight: 0, flexDirection: 'column' },
  foldScroll: { minHeight: 0, overflowY: 'auto' },
  foldDetails: { minHeight: 0, flex: '1 1 0%', overflowY: 'auto' },
  shrink: { flexShrink: 0 },

  destructiveOutline: {
    borderColor: 'color-mix(in oklab, hsl(var(--destructive) / 1) 40%, transparent)',
    backgroundColor: {
      default: button.secondaryBackground,
      '@media (hover: hover)': {
        default: null,
        ':hover': 'color-mix(in oklab, hsl(var(--destructive) / 1) 10%, transparent)',
      },
    },
  },
  destructiveConfirm: {
    backgroundColor: {
      default: 'hsl(var(--destructive) / 1)',
      '@media (hover: hover)': {
        default: null,
        ':hover': 'color-mix(in oklab, hsl(var(--destructive) / 1) 90%, transparent)',
      },
    },
  },
  destructiveTitle: { [dialog.title]: 'hsl(var(--destructive) / 1)' },
  fieldSpacing: {
    ':is(*) > :not(:last-child)': {
      'margin-block-start': 0,
      'margin-block-end': 'calc(var(--spacing) * 2)',
    },
  },

  // These private ghost actions contain only currentColor glyphs. Keep every other
  // control token inherited; the semantic label supplies their existing hover ink.
  workspaceActionInk: {
    [button.ghostLabel]: 'hsl(var(--muted-foreground) / 1)',
    [colors.label]: {
      default: 'hsl(var(--muted-foreground) / 1)',
      '@media (hover: hover)': 'hsl(var(--foreground) / 1)',
    },
  },
  workspaceDestructiveActionInk: {
    [button.ghostLabel]: 'hsl(var(--muted-foreground) / 1)',
    [colors.label]: {
      default: 'hsl(var(--muted-foreground) / 1)',
      '@media (hover: hover)': 'hsl(var(--destructive) / 1)',
    },
  },
  actionSpacing: {
    [button.paddingXSmall]: 'calc(var(--spacing) * 2.5)',
  },
  dangerConfirmLabel: { [button.primaryLabel]: 'hsl(var(--destructive-foreground) / 1)' },
  pendingNameInk: { color: 'hsl(var(--muted-foreground) / 1)' },
  pendingActionSpacing: { marginRight: 'calc(var(--spacing) * 1.5)' },
  pendingAccountDeletionSpacing: { marginRight: 'calc(var(--spacing) * 2)' },
  /** The account's address, in the section's header. */
  email: {
    maxWidth: '55vw',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: '0.78rem',
    color: themeColors.mutedForeground,
  },
  /**
   * The name that opens the inline editor. Its focus ring was a Tailwind
   * `focus-visible:ring-*`, which this app paints as nothing (the global
   * focus rule zeroes Tailwind's ring shadow) — and which also erased the
   * app's own focus ring. The button keeps no focus indicator, as before.
   */
  nameButton: {
    display: 'flex',
    minWidth: 0,
    maxWidth: '60vw',
    minHeight: themeSpace[9],
    alignItems: 'center',
    gap: themeSpace[1.5],
    paddingInline: themeSpace[1.5],
    borderRadius: themeRadius.md,
    textAlign: 'right',
    fontSize: '0.95rem',
    fontWeight: themeFontWeight.medium,
    lineHeight: 1.375,
    // The focus ring was a Tailwind `focus-visible:ring-*`, which painted
    // nothing and erased the app's global focus ring. The button keeps no
    // focus indicator, exactly as before.
    boxShadow: { default: null, ':focus-visible': 'none' },
    transitionProperty:
      'color, background-color, border-color, text-decoration-color, fill, stroke',
    transitionDuration: '150ms',
    transitionTimingFunction: 'cubic-bezier(0.4, 0, 0.2, 1)',
    color: { default: themeColors.mutedForeground, ':hover': themeColors.foreground },
    pointerEvents: { default: null, ':disabled': 'none' },
    opacity: { default: null, ':disabled': control.disabledOpacity },
  },
  /** The name inside that button. */
  nameValue: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  /** The pencil that says the name is editable. */
  namePencil: {
    height: themeSpace[3.5],
    width: themeSpace[3.5],
    flexShrink: 0,
    color: 'hsl(var(--muted-foreground) / 0.7)',
  },
  /** A plain value in a row, quiet because it is not the row's name. */
  plainValue: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: '0.95rem',
    color: themeColors.mutedForeground,
  },
  /** Holds the height of the touch control that will answer the row. */
  pendingControl: { display: 'flex', alignItems: 'center', height: TOUCH_BUTTON_HEIGHT },
  /** Brings the shared placeholder to a touch row's height. */
  pendingMember: { paddingBlock: themeSpace[1] },
  /** A list row inside a card: the member, the invitation, the API key. */
  listRow: {
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[3],
    paddingInline: themeSpace[4],
    paddingBlock: themeSpace[3],
    fontSize: themeFontSize.sm,
    lineHeight: themeLineHeight.sm,
  },
  /** Retained slot for peer list rows; vertical padding separates rows without 1px borders. */
  listRowDivider: {
    minWidth: 0,
  },
  /** A list row stacked in a column, for a record with its own actions. */
  listStack: {
    display: 'flex',
    flexDirection: 'column',
    gap: themeSpace[3],
    paddingInline: themeSpace[4],
    paddingBlock: themeSpace[3],
    fontSize: themeFontSize.sm,
    lineHeight: themeLineHeight.sm,
  },
  /** The text column of a list row: it takes the remaining width. */
  listBody: { minWidth: 0, flexGrow: 1, flexShrink: 1, flexBasis: '0%' },
  /** A record's name. */
  listName: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: '0.95rem',
    fontWeight: themeFontWeight.medium,
    lineHeight: 1.375,
  },
  /** A record's secondary line. */
  listMeta: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: '0.78rem',
    lineHeight: 1.375,
    color: themeColors.mutedForeground,
  },
  /** The "(you)" beside the current user's own name. */
  listYou: {
    marginLeft: themeSpace[1.5],
    fontSize: text.captionSize,
    fontWeight: themeFontWeight.normal,
    color: themeColors.mutedForeground,
  },
  /** A row's trailing actions. */
  listActions: { display: 'flex', flexShrink: 0, alignItems: 'center', gap: themeSpace[1] },
  /** The chevron that says a row opens a menu. */
  chevron: { height: themeSpace[3], width: themeSpace[3], opacity: 0.5 },
  /** The mark an invitation carries. */
  inviteMark: {
    display: 'flex',
    height: themeSpace[9],
    width: themeSpace[9],
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: themeRadius.full,
    backgroundColor: themeColors.muted,
  },
  inviteIcon: { height: themeSpace[4], width: themeSpace[4], color: themeColors.mutedForeground },
  /** An address: it has no spaces, so it wraps rather than truncates. */
  inviteEmail: {
    wordBreak: 'break-all',
    fontSize: '0.95rem',
    fontWeight: themeFontWeight.medium,
    lineHeight: 1.375,
  },
  /** The line under an address: the role, and the invitation's state. */
  inviteMeta: {
    marginTop: themeSpace[0.5],
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[2],
    fontSize: '0.72rem',
    fontVariantNumeric: 'tabular-nums',
    color: themeColors.mutedForeground,
  },
  inviteMetaItem: { display: 'inline-flex', alignItems: 'center', gap: themeSpace[0.5] },
  inviteClock: { height: themeSpace[2.5], width: themeSpace[2.5] },
  /** The CLI key list's own rows. */
  keyRow: {
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[2],
    paddingInline: themeSpace[4],
    paddingBlock: themeSpace[3],
    fontSize: '0.78rem',
    color: themeColors.mutedForeground,
  },
  keyEmpty: {
    paddingInline: themeSpace[4],
    paddingBlock: themeSpace[3],
    fontSize: '0.78rem',
    color: themeColors.mutedForeground,
  },
  keyBody: { minWidth: 0 },
  keyTitleLine: {
    display: 'flex',
    minWidth: 0,
    flexWrap: 'wrap',
    alignItems: 'baseline',
    columnGap: themeSpace[2],
    rowGap: themeSpace[1],
  },
  keyNote: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: '0.95rem',
    fontWeight: themeFontWeight.medium,
  },
  keyDetails: {
    marginTop: themeSpace[1],
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: themeSpace[3],
    rowGap: themeSpace[1],
    fontSize: '0.72rem',
    fontVariantNumeric: 'tabular-nums',
    color: themeColors.mutedForeground,
  },
  keyPreview: { fontFamily: MONO },
  /** The dialog's own copy. */
  dialogBody: {
    paddingBlock: themeSpace[4],
    fontSize: themeFontSize.sm,
    lineHeight: themeLineHeight.sm,
  },
  /** The dialog's field block. */
  dialogField: { paddingBlock: themeSpace[4] },
  /** The hint under a generated key; it carries the gap to the button below. */
  usageNote: { color: themeColors.mutedForeground, marginBottom: themeSpace[3] },
  dialogNote: {
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
    color: themeColors.mutedForeground,
  },
  /** The icon inside a button, with the button's own gap before it. */
  buttonIcon: {
    marginRight: themeSpace[1.5],
    height: themeSpace[3.5],
    width: themeSpace[3.5],
  },
  /** The icon inside a round button. */
  smallIcon: { height: themeSpace[3.5], width: themeSpace[3.5] },
  /** Blocks that draw no inset of their own keep the page's. */
  workspaceInset: { marginInline: themeSpace[3] },
  workspaceBleed: { marginInline: `calc(-1 * ${themeSpace[3]})` },
});
import { useMobileSettingsFold } from './mobile-settings-fold-context';
import { describeCliApiKey, partitionCliApiKeys } from '../settings/cli-api-key-display';
import { Collapsible } from '@lody/ui/collapsible';
import { SettingsSubpageRow, useAvailableSettingsSubpages } from '../settings/settings-subpage-row';

const EMPTY_MACHINE_NAMES: ReadonlyMap<string, string> = new Map();

export function MobileAccountSettings({
  surface = 'account',
  loading = false,
  encryptedWorkspace = false,
  currentUser,
  organization,
  role,
  hasAdminPermission,
  members,
  pendingInvitations: initialPendingInvitations,
  workspaceJoinRequestsSlot,
  encryptedMembersSlot,
  workspaceOwnershipSlot,
  accountMachinesSlot,
  accountBillingSlot,
  memberLimit = null,
  memberLimitReached = false,
  billingUiAvailable = true,
  seatPreview,
  onRefreshSeatPreview,
  refreshingSeatPreview = false,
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
  const isWorkspaceSurface = surface === 'workspace';
  const isMembersSurface = surface === 'members';
  // The account list draws its own inset, so inside the ledger's it bleeds back out.
  const membersView = (accountList: ReactNode) =>
    encryptedMembersSlot ? (
      <div {...stylex.props(styles.workspaceInset)}>
        {encryptedMembersSlot(<div {...stylex.props(styles.workspaceBleed)}>{accountList}</div>)}
      </div>
    ) : (
      accountList
    );
  const workspaceSubpages = useAvailableSettingsSubpages(['shares', 'data']);
  const settingsFold = useMobileSettingsFold();
  const fold = settingsFold;

  const [inviteDialogOpen, setInviteDialogOpen] = useState(false);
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
  /* Delete-workspace state (typed confirmation + isDeleting spinner)
     lives inside `MobileDeleteWorkspaceSheet` itself; this component
     only tracks open/closed. */
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deleteBlockedDialogOpen, setDeleteBlockedDialogOpen] = useState(false);
  const [deleteAccountDialogOpen, setDeleteAccountDialogOpen] = useState(false);
  const [deleteAccountConfirmText, setDeleteAccountConfirmText] = useState('');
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
  const renderCliApiKeyRow = (apiKey: CliApiKeyRecord, ruled: boolean) => {
    const display = describeApiKey(apiKey);
    const details = [display.lifetime, display.createdAt, display.lastUsed].filter(Boolean);
    const machineIds = apiKey.machineIds ?? [];
    const linkedMachineId =
      machineIds.length === 1 && cliApiKeyMachineNames.has(machineIds[0]!)
        ? machineIds[0]!
        : undefined;

    return (
      <div key={apiKey.id} {...stylex.props(styles.listStack, ruled && styles.listRowDivider)}>
        <div {...stylex.props(styles.keyBody)}>
          <div {...stylex.props(styles.keyTitleLine)}>
            <p {...stylex.props(styles.keyNote)}>{display.title}</p>
            {display.isCurrentMachine && (
              <Badge>{t('settings.account.cliAuth.currentMachine')}</Badge>
            )}
            {display.sourceLabel && <Badge>{display.sourceLabel}</Badge>}
          </div>
          {(apiKey.keyPreview || details.length > 0 || linkedMachineId) && (
            <div {...stylex.props(styles.keyDetails)}>
              {apiKey.keyPreview && (
                <span {...stylex.props(styles.keyPreview)}>{apiKey.keyPreview}</span>
              )}
              {linkedMachineId && onOpenCliApiKeyMachine ? (
                <Button
                  type="button"
                  variant="link"
                  size="small"
                  height={TOUCH_BUTTON_HEIGHT}
                  onClick={() => onOpenCliApiKeyMachine(linkedMachineId)}
                >
                  {cliApiKeyMachineNames.get(linkedMachineId)}
                </Button>
              ) : null}
              {details.map((detail) => (
                <span key={detail}>{detail}</span>
              ))}
            </div>
          )}
        </div>
        <div>
          <Button
            variant="secondary"
            size="small"
            height={TOUCH_BUTTON_HEIGHT}
            xstyle={styles.destructiveOutline}
            onClick={() => setCliApiKeyToRevoke(apiKey)}
            disabled={revokingCliApiKeyId === apiKey.id}
          >
            {revokingCliApiKeyId === apiKey.id ? (
              <Spinner
                diameter="calc(var(--spacing) * 3.5)"
                className={stylex.props(styles.pendingActionSpacing).className}
              />
            ) : (
              <Trash2 {...stylex.props(styles.buttonIcon)} />
            )}
            {t('settings.account.cliAuth.revokeButton')}
          </Button>
        </div>
      </div>
    );
  };
  const workspaceNameInputRef = useRef<HTMLInputElement>(null);

  const [userNameDraft, setUserNameDraft] = useState(currentUser?.name ?? '');
  const [userNameBaseline, setUserNameBaseline] = useState(currentUser?.name ?? '');
  const [isEditingUserName, setIsEditingUserName] = useState(false);
  const [isSavingUserName, setIsSavingUserName] = useState(false);
  const userNameInputRef = useRef<HTMLInputElement>(null);
  const [userImage, setUserImage] = useState<string | null | undefined>(currentUser?.image ?? null);
  const [workspaceLogo, setWorkspaceLogo] = useState<string | null | undefined>(
    organization.logo ?? null
  );
  // In-app account deletion is an Apple App Store requirement; only surface it
  // on the native iOS app (not Android or mobile web).
  const showAccountDeletion = isNativeIOSAppShell();

  useEffect(() => {
    setPendingInvitations(initialPendingInvitations);
  }, [initialPendingInvitations]);

  useEffect(() => {
    setWorkspaceNameDraft(organization.name);
    setWorkspaceNameBaseline(organization.name);
  }, [organization.name]);

  useEffect(() => {
    if (!isEditingWorkspaceName) return;
    workspaceNameInputRef.current?.focus();
    workspaceNameInputRef.current?.select();
  }, [isEditingWorkspaceName]);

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

  return (
    <>
      <div {...stylex.props(fold && styles.foldColumn)}>
        <div
          data-workspace-settings-summary
          {...stylex.props(fold && styles.foldScroll)}
          style={fold ? { flex: `0 0 ${fold.messageHeight}px` } : undefined}
        >
          {surface === 'account' ? (
            <MobileSettingsSection
              title={t('settings.profile.title')}
              actions={
                currentUser?.email ? (
                  <span {...stylex.props(styles.email)}>{currentUser.email}</span>
                ) : undefined
              }
            >
              <MobileSettingsRow
                label={t('settings.profile.name')}
                stack={canEditUserName && isEditingUserName}
              >
                {canEditUserName ? (
                  isEditingUserName ? (
                    <Input
                      ref={userNameInputRef}
                      id="profile-name-mobile"
                      value={userNameDraft}
                      onChange={(event) => setUserNameDraft(event.target.value)}
                      onBlur={() => {
                        void commitUserNameEdit();
                      }}
                      onKeyDown={handleUserNameKeyDown}
                      maxLength={120}
                      placeholder={t('settings.profile.namePlaceholder')}
                      disabled={isSavingUserName}
                      controlHeight="calc(var(--spacing) * 9)"
                      aria-label={t('settings.profile.name')}
                    />
                  ) : (
                    <button
                      type="button"
                      {...stylex.props(styles.nameButton)}
                      onClick={beginUserNameEdit}
                      disabled={isSavingUserName}
                      aria-label={t('settings.profile.nameEditLabel')}
                    >
                      <span {...stylex.props(styles.nameValue)}>
                        {userNameBaseline || t('settings.profile.nameEmpty')}
                      </span>
                      {isSavingUserName ? (
                        <Spinner
                          diameter="calc(var(--spacing) * 3.5)"
                          className={stylex.props(styles.pendingNameInk).className}
                        />
                      ) : (
                        <Pencil {...stylex.props(styles.namePencil)} />
                      )}
                    </button>
                  )
                ) : (
                  <span {...stylex.props(styles.plainValue)}>{userNameBaseline || '—'}</span>
                )}
              </MobileSettingsRow>
              <MobileSettingsRow label={t('settings.profile.avatar.label')} hasDivider>
                <AvatarEditor
                  kind="user"
                  name={userNameBaseline}
                  image={userImage}
                  email={currentUser?.email}
                  editable={Boolean(onUploadAvatar)}
                  onUpload={(file) => handleUploadAvatar('user', file)}
                />
              </MobileSettingsRow>
              {showLinkedAccounts ? (
                <MobileSettingsRow label={t('settings.profile.bindings.label')} hasDivider>
                  <LinkedAccountsList
                    accounts={linkedAccounts}
                    loading={isLoadingLinkedAccounts}
                    onConnect={onConnectAccount}
                  />
                </MobileSettingsRow>
              ) : null}
              {onChangePassword && onSetupPassword ? (
                <MobileSettingsRow
                  label={t('settings.profile.password.label')}
                  helper={
                    isLoadingLinkedAccounts ? (
                      <Skeleton inline width={160} height="0.75em" />
                    ) : hasPasswordCredential ? (
                      t('settings.profile.password.helper')
                    ) : (
                      t('settings.profile.password.setupHelper')
                    )
                  }
                  hasDivider
                >
                  {isLoadingLinkedAccounts ? (
                    <span {...stylex.props(styles.pendingControl)}>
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
                </MobileSettingsRow>
              ) : null}
              <MobileSettingsRow label={t('settings.account.signOut')} hasDivider>
                <Button
                  variant="secondary"
                  size="small"
                  height={TOUCH_BUTTON_HEIGHT}
                  onClick={() => {
                    void onSignOut();
                  }}
                >
                  <LogOut {...stylex.props(styles.buttonIcon)} />
                  {t('settings.account.signOut')}
                </Button>
              </MobileSettingsRow>
            </MobileSettingsSection>
          ) : null}

          {isWorkspaceSurface ? (
            <MobileSettingsSection title={t('settings.workspace.title')}>
              <MobileSettingsRow
                label={t('settings.account.workspaceName')}
                stack={canRenameOrganization && isEditingWorkspaceName}
              >
                {loading ? (
                  <span {...stylex.props(styles.pendingControl)}>
                    <Skeleton width={96} height={12} />
                  </span>
                ) : canRenameOrganization ? (
                  isEditingWorkspaceName ? (
                    <Input
                      ref={workspaceNameInputRef}
                      id="workspace-name-mobile"
                      value={workspaceNameDraft}
                      onChange={(event) => setWorkspaceNameDraft(event.target.value)}
                      onBlur={() => {
                        void commitWorkspaceNameEdit();
                      }}
                      onKeyDown={handleWorkspaceNameKeyDown}
                      maxLength={120}
                      placeholder={t('settings.account.workspaceNamePlaceholder')}
                      disabled={isRenamingOrganization}
                      controlHeight="calc(var(--spacing) * 9)"
                      aria-label={t('settings.account.workspaceName')}
                    />
                  ) : (
                    <button
                      type="button"
                      {...stylex.props(styles.nameButton)}
                      onClick={beginWorkspaceNameEdit}
                      disabled={isRenamingOrganization}
                      aria-label={t('settings.account.workspaceNameEditLabel')}
                    >
                      <span {...stylex.props(styles.nameValue)}>{workspaceNameBaseline}</span>
                      {isRenamingOrganization ? (
                        <Spinner
                          diameter="calc(var(--spacing) * 3.5)"
                          className={stylex.props(styles.pendingNameInk).className}
                        />
                      ) : (
                        <Pencil {...stylex.props(styles.namePencil)} />
                      )}
                    </button>
                  )
                ) : (
                  <span {...stylex.props(styles.plainValue)}>{organization.name}</span>
                )}
              </MobileSettingsRow>
              <MobileSettingsRow label={t('settings.workspace.avatar.label')} hasDivider>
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
              </MobileSettingsRow>
            </MobileSettingsSection>
          ) : null}
        </div>
        {fold ? <div aria-hidden="true" style={{ flex: `0 0 ${fold.gapHeight}px` }} /> : null}
        <div data-workspace-settings-details {...stylex.props(fold && styles.foldDetails)}>
          {surface === 'account' ? (
            <>
              {accountMachinesSlot}
              {accountBillingSlot}
            </>
          ) : null}

          {isMembersSurface
            ? membersView(
                <MobileSettingsSection
                  title={t('workspace.members.title')}
                  actions={
                    hasAdminPermission ? (
                      <Button
                        size="small"
                        variant="secondary"
                        height={TOUCH_BUTTON_HEIGHT}
                        className={stylex.props(styles.actionSpacing).className}
                        onClick={() => setInviteDialogOpen(true)}
                      >
                        <UserPlus {...stylex.props(styles.buttonIcon)} />
                        {t('workspace.members.invite')}
                      </Button>
                    ) : loading ? (
                      <span {...stylex.props(styles.pendingControl)} />
                    ) : undefined
                  }
                >
                  {loading
                    ? [0, 1, 2].map((index) => (
                        <div key={index} {...stylex.props(styles.pendingMember)}>
                          <MemberRowSkeleton />
                        </div>
                      ))
                    : null}
                  {members.map((member, index) => {
                    const isEditable =
                      hasAdminPermission &&
                      member.role !== 'owner' &&
                      member.userId !== currentUser?.id;

                    return (
                      <div
                        key={member.id}
                        {...stylex.props(styles.listRow, index > 0 && styles.listRowDivider)}
                      >
                        <UserAvatar
                          user={member.user}
                          size="large"
                          {...stylex.props(styles.shrink)}
                        />
                        <div {...stylex.props(styles.listBody)}>
                          <p {...stylex.props(styles.listName)}>
                            {member.user?.name || '—'}
                            {member.userId === currentUser?.id && (
                              <span {...stylex.props(styles.listYou)}>
                                ({t('workspace.members.you', 'you')})
                              </span>
                            )}
                          </p>
                          {member.user?.email ? (
                            <p {...stylex.props(styles.listMeta)}>{member.user.email}</p>
                          ) : null}
                        </div>
                        <div {...stylex.props(styles.listActions)}>
                          {!encryptedWorkspace &&
                          onOpenMachinesForOwner &&
                          (machineCountsByOwnerId?.get(member.userId) ?? 0) > 0 ? (
                            <Button
                              type="button"
                              variant="link"
                              size="small"
                              height={TOUCH_BUTTON_HEIGHT}
                              onClick={() => onOpenMachinesForOwner(member.userId)}
                            >
                              {t('workspace.members.machineCount', '{{count}} machines', {
                                count: machineCountsByOwnerId?.get(member.userId) ?? 0,
                              })}
                            </Button>
                          ) : null}
                          {isEditable ? (
                            <Menu.Root>
                              <Menu.Trigger
                                render={
                                  <Button
                                    variant="ghost"
                                    size="small"
                                    height={TOUCH_BUTTON_HEIGHT}
                                  />
                                }
                              >
                                {t(`organization.role.${member.role}`)}
                                <ChevronDown {...stylex.props(styles.chevron)} />
                              </Menu.Trigger>
                              <Menu.Content align="end">
                                <Menu.RadioGroup
                                  value={member.role}
                                  onValueChange={(nextRole) => {
                                    if (nextRole === 'member' || nextRole === 'admin') {
                                      void onUpdateRole(member, nextRole);
                                    }
                                  }}
                                >
                                  <Menu.RadioItem value="member" indicator="check">
                                    {t('organization.role.member')}
                                  </Menu.RadioItem>
                                  <Menu.RadioItem value="admin" indicator="check">
                                    {t('organization.role.admin')}
                                  </Menu.RadioItem>
                                </Menu.RadioGroup>
                              </Menu.Content>
                            </Menu.Root>
                          ) : (
                            <Badge>{t(`organization.role.${member.role}`)}</Badge>
                          )}
                          {isEditable && (
                            <Button
                              variant="ghost"
                              icon
                              aria-label={t('workspace.removeMember.title')}
                              height={TOUCH_ICON_BUTTON_SIZE}
                              width={TOUCH_ICON_BUTTON_SIZE}
                              className={
                                stylex.props(styles.workspaceDestructiveActionInk).className
                              }
                              onClick={() => {
                                setUserToDelete(member.id);
                                setDeleteUserDialogOpen(true);
                              }}
                            >
                              <Trash2 {...stylex.props(styles.smallIcon)} />
                            </Button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </MobileSettingsSection>
              )
            : null}

          {isMembersSurface && pendingInvitations.length > 0 ? (
            <MobileSettingsSection title={t('workspace.invitations.title')}>
              {pendingInvitations.map((invitation, index) => (
                <div
                  key={invitation.id}
                  {...stylex.props(styles.listRow, index > 0 && styles.listRowDivider)}
                >
                  <div {...stylex.props(styles.inviteMark)}>
                    <Mail {...stylex.props(styles.inviteIcon)} />
                  </div>
                  <div {...stylex.props(styles.listBody)}>
                    {/* Emails have no spaces — `truncate` cut long addresses to an
                   unreadable stub on narrow phones; wrap them instead. */}
                    <p {...stylex.props(styles.inviteEmail)}>{invitation.email}</p>
                    <div {...stylex.props(styles.inviteMeta)}>
                      <span>{t(`organization.role.${invitation.role}`)}</span>
                      <span {...stylex.props(styles.inviteMetaItem)}>
                        <Clock {...stylex.props(styles.inviteClock)} />
                        {t(`workspace.invitations.${invitation.status.toLowerCase()}`)}
                      </span>
                    </div>
                  </div>
                  {invitation.status === 'pending' && (
                    <div {...stylex.props(styles.listActions)}>
                      <Button
                        variant="ghost"
                        icon
                        aria-label={t('workspace.invitations.copyLink')}
                        height={TOUCH_ICON_BUTTON_SIZE}
                        width={TOUCH_ICON_BUTTON_SIZE}
                        className={stylex.props(styles.workspaceActionInk).className}
                        onClick={() => {
                          void onCopyInviteLink(getInviteLink(invitation));
                        }}
                      >
                        <Copy {...stylex.props(styles.smallIcon)} />
                      </Button>
                      {hasAdminPermission && (
                        <Button
                          variant="ghost"
                          icon
                          aria-label={t('common.cancel')}
                          height={TOUCH_ICON_BUTTON_SIZE}
                          width={TOUCH_ICON_BUTTON_SIZE}
                          className={stylex.props(styles.workspaceDestructiveActionInk).className}
                          disabled={cancellingInvitationIds.has(invitation.id)}
                          onClick={() => {
                            void (async () => {
                              setCancellingInvitationIds((prev) => {
                                const next = new Set(prev);
                                next.add(invitation.id);
                                return next;
                              });
                              try {
                                await onCancelInvitation(invitation.id);
                                setPendingInvitations((prev) =>
                                  prev.filter((inv) => inv.id !== invitation.id)
                                );
                              } catch {
                                // Error already handled by onCancelInvitation (toast shown)
                              } finally {
                                setCancellingInvitationIds((prev) => {
                                  const next = new Set(prev);
                                  next.delete(invitation.id);
                                  return next;
                                });
                              }
                            })();
                          }}
                        >
                          {cancellingInvitationIds.has(invitation.id) ? (
                            <Spinner diameter="calc(var(--spacing) * 3.5)" />
                          ) : (
                            <X {...stylex.props(styles.smallIcon)} />
                          )}
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </MobileSettingsSection>
          ) : null}

          {isMembersSurface && workspaceJoinRequestsSlot ? (
            <MobileSettingsSection noCard>
              <div {...stylex.props(styles.workspaceInset)}>{workspaceJoinRequestsSlot}</div>
            </MobileSettingsSection>
          ) : null}

          {surface === 'account' && canGenerateCliApiKey ? (
            <MobileSettingsSection
              title={t('settings.account.cliAuth.title')}
              description={t('settings.account.cliAuth.description')}
              actions={
                <Button
                  variant="secondary"
                  size="small"
                  height={TOUCH_BUTTON_HEIGHT}
                  className={stylex.props(styles.actionSpacing).className}
                  onClick={() => {
                    setCliApiKeyDialogOpen(true);
                  }}
                  disabled={!onGenerateCliApiKey}
                >
                  <KeyRound {...stylex.props(styles.buttonIcon)} />
                  {t('settings.account.cliAuth.generateButton')}
                </Button>
              }
            >
              {isLoadingCliApiKeys ? (
                <div {...stylex.props(styles.keyRow)}>
                  <Spinner diameter="calc(var(--spacing) * 3.5)" />
                  {t('settings.account.cliAuth.loadingRecords')}
                </div>
              ) : cliApiKeys.length === 0 ? (
                <div {...stylex.props(styles.keyEmpty)}>
                  {t('settings.account.cliAuth.noRecords')}
                </div>
              ) : (
                <>
                  {listedCliApiKeys.map((apiKey, index) => renderCliApiKeyRow(apiKey, index > 0))}
                  {signInCliApiKeys.length > 0 ? (
                    <Collapsible.Root
                      open={signInCliApiKeysOpen}
                      onOpenChange={setSignInCliApiKeysOpen}
                      {...stylex.props(listedCliApiKeys.length > 0 && styles.listRowDivider)}
                    >
                      <Collapsible.Trigger {...stylex.props(styles.keyGroupTrigger)}>
                        <span {...stylex.props(styles.keyGroupBody)}>
                          <span {...stylex.props(styles.keyGroupTitle)}>
                            {t('settings.account.cliAuth.signInGroup')}
                          </span>
                          <span {...stylex.props(styles.keyGroupHelp)}>
                            {t('settings.account.cliAuth.signInGroupHelper', {
                              count: signInCliApiKeys.length,
                            })}
                          </span>
                        </span>
                        {signInCliApiKeys.some(
                          (apiKey) => describeApiKey(apiKey).isCurrentMachine
                        ) ? (
                          <Badge>{t('settings.account.cliAuth.currentMachine')}</Badge>
                        ) : null}
                        <ChevronDown
                          aria-hidden="true"
                          {...stylex.props(
                            styles.keyGroupChevron,
                            signInCliApiKeysOpen && styles.keyGroupExpanded
                          )}
                        />
                      </Collapsible.Trigger>
                      <Collapsible.Panel>
                        {signInCliApiKeys.map((apiKey) => renderCliApiKeyRow(apiKey, true))}
                      </Collapsible.Panel>
                    </Collapsible.Root>
                  ) : null}
                </>
              )}
            </MobileSettingsSection>
          ) : null}

          {isWorkspaceSurface && workspaceSubpages.length > 0 ? (
            <MobileSettingsSection
              title={t('settings.workspace.sections.sharingExport', 'Sharing & export')}
            >
              {workspaceSubpages.map((tabId, index) => (
                <SettingsSubpageRow key={tabId} tabId={tabId} hasDivider={index > 0} />
              ))}
            </MobileSettingsSection>
          ) : null}

          {/* Which rows this holds follows the person's role, so it waits for one. */}
          {isWorkspaceSurface && !loading ? (
            <MobileSettingsSection title={t('workspace.danger.title')}>
              {role === 'owner' ? workspaceOwnershipSlot : null}
              {role !== 'owner' && (
                <MobileSettingsRow
                  label={t('workspace.danger.leaveWorkspace.title')}
                  helper={t(
                    encryptedWorkspace
                      ? 'workspace.danger.leaveWorkspace.encryptedMemberGuidance'
                      : 'workspace.danger.leaveWorkspace.description'
                  )}
                  stack
                >
                  {encryptedWorkspace ? null : (
                    <Button
                      variant="secondary"
                      size="small"
                      height={TOUCH_BUTTON_HEIGHT}
                      xstyle={styles.destructiveOutline}
                      onClick={() => setLeaveDialogOpen(true)}
                    >
                      {t('workspace.danger.leaveWorkspace.button')}
                    </Button>
                  )}
                </MobileSettingsRow>
              )}
              {role === 'owner' && (
                <MobileSettingsRow
                  label={t('workspace.danger.deleteWorkspace.title')}
                  helper={t(
                    encryptedWorkspace
                      ? 'workspace.danger.deleteWorkspace.encryptedDescription'
                      : 'workspace.danger.deleteWorkspace.description'
                  )}
                  stack
                >
                  <Button
                    variant="secondary"
                    size="small"
                    height={TOUCH_BUTTON_HEIGHT}
                    xstyle={styles.destructiveOutline}
                    onClick={() => {
                      // A live subscription blocks deletion; explain instead of
                      // letting the backend reject the delete.
                      if (deleteBillingGuard?.kind === 'active-subscription') {
                        setDeleteBlockedDialogOpen(true);
                        return;
                      }
                      setDeleteDialogOpen(true);
                    }}
                  >
                    {t('workspace.danger.deleteWorkspace.button')}
                  </Button>
                </MobileSettingsRow>
              )}
            </MobileSettingsSection>
          ) : null}

          {surface === 'account' && onOpenRecovery ? (
            <MobileSettingsSection title={t('e2ee.security.title')}>
              <MobileSettingsRow
                label={t('e2ee.recovery.manage')}
                helper={t('e2ee.recovery.explanation')}
                stack
              >
                <Button
                  variant="secondary"
                  size="small"
                  height={TOUCH_BUTTON_HEIGHT}
                  data-testid="e2ee-account-recovery"
                  onClick={onOpenRecovery}
                >
                  {t('e2ee.recovery.passkeyManage')}
                </Button>
              </MobileSettingsRow>
            </MobileSettingsSection>
          ) : null}

          {surface === 'account' && showAccountDeletion && onDeleteAccount ? (
            <MobileSettingsSection title={t('settings.account.accountDeletion.title')}>
              <MobileSettingsRow
                label={t('settings.account.accountDeletion.title')}
                helper={t('settings.account.accountDeletion.description')}
                stack
              >
                <Button
                  variant="secondary"
                  size="small"
                  height={TOUCH_BUTTON_HEIGHT}
                  xstyle={styles.destructiveOutline}
                  onClick={() => setDeleteAccountDialogOpen(true)}
                >
                  <Trash2 {...stylex.props(styles.buttonIcon)} />
                  {t('settings.account.accountDeletion.button')}
                </Button>
              </MobileSettingsRow>
            </MobileSettingsSection>
          ) : null}
        </div>
      </div>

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
                <p {...stylex.props(styles.usageNote)}>{t('settings.account.cliAuth.usageHint')}</p>
                <Button
                  variant="secondary"
                  size="small"
                  onClick={() => {
                    void onCopyGeneratedCliApiKey?.();
                  }}
                  disabled={!onCopyGeneratedCliApiKey}
                >
                  <Copy {...stylex.props(styles.buttonIcon)} />
                  {t('settings.account.cliAuth.copyGeneratedButton')}
                </Button>
              </div>
            ) : (
              /* Field spacing belongs to the field wrapper. */
              <div {...stylex.props(styles.dialogField, styles.fieldSpacing)}>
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
                <p {...stylex.props(styles.dialogNote)}>
                  {t('settings.account.cliAuth.noteHelper')}
                </p>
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
                  {isCreatingCliApiKey && (
                    <Spinner
                      diameter="calc(var(--spacing) * 3.5)"
                      className={stylex.props(styles.pendingActionSpacing).className}
                    />
                  )}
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
                xstyle={[styles.destructiveConfirm, styles.dangerConfirmLabel]}
              >
                <Trash2 {...stylex.props(styles.buttonIcon)} />
                {t('settings.account.cliAuth.revokeConfirmButton')}
              </AlertDialog.Action>
            </AlertDialog.Footer>
          </AlertDialog.Content>
        </AlertDialog.Root>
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
              xstyle={[styles.destructiveConfirm, styles.dangerConfirmLabel]}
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
              xstyle={[styles.destructiveConfirm, styles.dangerConfirmLabel]}
            >
              {t('workspace.danger.leaveWorkspace.confirmButton')}
            </AlertDialog.Action>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog.Root>

      {/* Delete Workspace — mobile-native bottom sheet replaces the
          centered Dialog.Root so the destructive flow stays in the same
          visual family as the rest of the mobile chrome. The sheet
          owns its own type-to-confirm state and `isDeleting` spinner
          state; we just pass through the workspace name + the
          `onDeleteOrganization` callback. */}
      <MobileDeleteWorkspaceSheet
        open={deleteDialogOpen}
        onOpenChange={setDeleteDialogOpen}
        workspaceName={organization.name}
        onConfirm={onDeleteOrganization}
        warningText={billingUiAvailable ? t('billing.workspaceDeletionCharges') : null}
      />

      {/* Workspaces with active billing must be managed outside the mobile app. */}
      <AlertDialog.Root open={deleteBlockedDialogOpen} onOpenChange={setDeleteBlockedDialogOpen}>
        <AlertDialog.Content>
          <AlertDialog.Header>
            <AlertDialog.Title>{t('workspace.deleteBlockedMobileTitle')}</AlertDialog.Title>
            <AlertDialog.Description>
              {t('workspace.deleteBlockedMobileDescription')}
            </AlertDialog.Description>
          </AlertDialog.Header>
          <AlertDialog.Footer>
            <AlertDialog.Cancel>{t('common.close')}</AlertDialog.Cancel>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog.Root>

      {/* Delete Account Dialog.Root */}
      <Dialog.Root
        open={deleteAccountDialogOpen}
        onOpenChange={(open) => {
          setDeleteAccountDialogOpen(open);
          if (!open) {
            setDeleteAccountConfirmText('');
          }
        }}
      >
        <Dialog.Content>
          <Dialog.Header>
            <Dialog.Title className={stylex.props(styles.destructiveTitle).className}>
              {t('settings.account.accountDeletion.confirmTitle')}
            </Dialog.Title>
            <Dialog.Description>
              {t('settings.account.accountDeletion.confirmDescription')}
            </Dialog.Description>
          </Dialog.Header>
          <div {...stylex.props(styles.dialogField)}>
            {/* Field spacing belongs to the field wrapper. */}
            <div {...stylex.props(styles.fieldSpacing)}>
              <UiField.Label htmlFor="mobileDeleteAccountConfirmText">
                {t('settings.account.accountDeletion.typeToConfirm', {
                  email: currentUser?.email ?? '',
                })}
              </UiField.Label>
              <Input
                id="mobileDeleteAccountConfirmText"
                value={deleteAccountConfirmText}
                onChange={(e) => setDeleteAccountConfirmText(e.target.value)}
                placeholder={t('settings.account.accountDeletion.inputPlaceholder')}
                type="email"
                autoComplete="email"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
            </div>
          </div>
          <Dialog.Footer>
            <Button
              variant="secondary"
              onClick={() => {
                setDeleteAccountDialogOpen(false);
                setDeleteAccountConfirmText('');
              }}
            >
              {t('common.cancel')}
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                if (deleteAccountConfirmText !== currentUser?.email) return;
                setDeleteAccountDialogOpen(false);
                setDeleteAccountConfirmText('');
                void onDeleteAccount?.();
              }}
              disabled={!currentUser?.email || deleteAccountConfirmText !== currentUser?.email}
            >
              {t('settings.account.accountDeletion.confirmButton')}
            </Button>
          </Dialog.Footer>
        </Dialog.Content>
      </Dialog.Root>
    </>
  );
}
