import { recoveryAvailabilityMessage } from '@/lib/e2ee-actionable-failure';
import { isElectronRenderer } from '@/lib/electron';
import { isWebAssemblyCryptoAvailable } from '@lody/e2ee-core/protocol';
import { E2eeWasmUnavailableCard } from '../../e2ee/e2ee-wasm-unavailable-card';
import { useAtomValue } from 'jotai';
import { useContext, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ChevronDown,
  CircleAlert,
  CircleCheck,
  CircleMinus,
  CircleX,
  Clock,
  FileKey2,
  KeyRound,
  Lock,
  MoreHorizontal,
  type LucideIcon,
} from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { Alert } from '@lody/ui/alert';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { Collapsible } from '@lody/ui/collapsible';
import { Field } from '@lody/ui/field';
import { Input } from '@lody/ui/input';
import { Menu } from '@lody/ui/menu';
import { PasswordInput } from '@lody/ui/password-input';
import { Spinner } from '@lody/ui/spinner';
import { AlertDialog } from '@/ui/dialog';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { duration, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { e2eeRecoveryVaultFeatureEnabledAtom } from '@/atoms/settings';
import { toIntlLocaleOrEn } from '@/lib/intl-locale';
import { CompactRow, CompactSection } from '../compact-layout';
import { settingsMaterial } from '../material.stylex';
import { SettingsInfo } from '../settings-info';
import { settingsSurface } from '../surface';
import {
  useRecoveryPort,
  type RecoveryPasskey,
  type RecoveryPlan,
  type RecoveryPort,
  type RecoveryRestoreResult,
  type RecoveryReplacementPort,
  type RecoveryReplacementStep,
  RecoverySectionPlacementContext,
  type RecoverySecurityEvent,
  type RecoverySetupResult,
  type RecoveryUnlockMethod,
  type RecoveryUnlockOptions,
} from './recovery-port';
import {
  RecoverySwitchAddDialog,
  validRecoveryPasswordInput,
  type SwitchAddChoice,
} from './recovery-switch-add-dialog';

/** When this device last opened the account's recovery file successfully. Display only:
 * it proves nothing about other devices and is cleared when the file is replaced. */
const checkedKey = (accountId: string) => `lody:e2ee:recovery-checked:${accountId}`;
function readChecked(accountId: string | null | undefined): number | null {
  if (!accountId) return null;
  try {
    const value = Number(localStorage.getItem(checkedKey(accountId)));
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}
function writeChecked(accountId: string | null | undefined, at: number | null) {
  if (!accountId) return;
  try {
    if (at === null) localStorage.removeItem(checkedKey(accountId));
    else localStorage.setItem(checkedKey(accountId), String(at));
  } catch {
    // Storage can be unavailable; the date is only a convenience.
  }
}

const flushHeadingTheme = stylex.createTheme(settingsMaterial, {
  headingInset: '0px',
});

const styles = stylex.create({
  body: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: space[3],
    padding: space[4],
    fontSize: text.subheadlineSize,
  },
  dialogFields: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
  },
  actions: { display: 'flex', gap: space[2], flexWrap: 'wrap', alignItems: 'center' },
  methodRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    minHeight: '52px',
    paddingInline: space[4],
    paddingBlock: '10px',
    minWidth: 0,
  },
  methodIdentity: {
    display: 'flex',
    alignItems: 'center',
    gap: space[3],
    flex: '1 1 0%',
    minWidth: 0,
  },
  methodIcon: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    width: '16px',
    height: '16px',
    color: colors.secondaryLabel,
  },
  methodBody: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    minWidth: 0,
    flexGrow: 1,
  },
  methodHeader: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: space[1],
    minWidth: 0,
  },
  methodTitle: {
    margin: 0,
    minWidth: 0,
    fontSize: text.bodySize,
    fontWeight: 500,
    lineHeight: 1.35,
    color: colors.label,
    overflowWrap: 'anywhere',
  },
  methodMeta: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    fontSize: text.footnoteSize,
    lineHeight: 1.35,
    color: colors.secondaryLabel,
  },
  methodMetaSuccess: { color: colors.success },
  methodMetaWarning: { color: colors.warning },
  // Said before the system's passkey sheets appear, so a second (or third) sheet reads
  // as an expected step rather than a fault.
  promptNote: {
    margin: 0,
    padding: space[3],
    borderRadius: radius.medium,
    backgroundColor: colors.secondaryBackground,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
  },
  methodNote: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: 1.4,
    color: colors.secondaryLabel,
  },
  rowActions: {
    display: 'flex',
    alignItems: 'center',
    flexShrink: 0,
    gap: space[1],
    flexWrap: 'nowrap',
  },
  workspaceRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    minHeight: '48px',
    paddingInline: space[4],
    paddingBlock: '10px',
    minWidth: 0,
  },
  workspaceInfo: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    flex: '1 1 0%',
    minWidth: 0,
  },
  workspaceName: {
    margin: 0,
    fontSize: text.bodySize,
    fontWeight: 500,
    lineHeight: 1.35,
    color: colors.label,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  workspaceStatus: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    fontSize: text.footnoteSize,
    lineHeight: 1.35,
    color: colors.secondaryLabel,
  },
  workspaceStatusSuccess: { color: colors.success },
  workspaceStatusWarning: { color: colors.warning },
  statusDot: {
    flexShrink: 0,
    width: '6px',
    height: '6px',
    borderRadius: '9999px',
    backgroundColor: colors.tertiaryLabel,
  },
  statusDotSuccess: { backgroundColor: colors.success },
  statusDotWarning: { backgroundColor: colors.warning },
  backupAll: {
    display: 'flex',
    justifyContent: 'flex-end',
    paddingInline: space[4],
    paddingBlock: space[2],
  },
  stack: { display: 'flex', flexDirection: 'column', gap: space[6], alignSelf: 'stretch' },
  progressTitle: {
    margin: 0,
    paddingInline: space[4],
    paddingTop: space[3],
    paddingBottom: space[2],
    fontSize: text.footnoteSize,
    fontWeight: 500,
    color: colors.secondaryLabel,
  },
  progressList: { margin: 0, padding: 0, listStyleType: 'none' },
  progressRow: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    minHeight: '44px',
    justifyContent: 'center',
    paddingInline: space[4],
    paddingBlock: '10px',
  },
  progressLine: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    minWidth: 0,
  },
  progressStatus: {
    display: 'inline-flex',
    alignItems: 'center',
    flexShrink: 0,
    gap: '6px',
    fontSize: text.footnoteSize,
    lineHeight: 1.35,
    color: colors.secondaryLabel,
    whiteSpace: 'nowrap',
  },
  progressStatusDanger: { color: colors.destructive },
  line: { display: 'block' },
  drawerTrigger: {
    display: 'flex',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    width: '100%',
    minHeight: '52px',
    paddingInline: space[4],
    paddingBlock: '10px',
    minWidth: 0,
  },
  drawerTriggerTitle: {
    fontSize: text.bodySize,
    fontWeight: 500,
    lineHeight: 1.35,
    color: colors.label,
  },
  chevron: {
    flexShrink: 0,
    color: colors.tertiaryLabel,
    transitionProperty: 'transform',
    transitionDuration: duration.fast,
  },
  chevronOpen: {
    transform: 'rotate(180deg)',
  },
});

type RestoreRowView = {
  /** `null` while the workspace is still restoring: the row shows a spinner. */
  icon: LucideIcon | null;
  tone: 'neutral' | 'success' | 'warning' | 'danger';
  status: string;
  detail?: string;
};

/** One workspace's restore outcome as a status mark, a short label and, when it needs one, a next step. */
function restoreRowView(row: RecoveryRestoreResult): RestoreRowView {
  if (row.outcome === 'Restoring')
    return { icon: null, tone: 'neutral', status: 'e2ee.recovery.restoreStatus.restoring' };
  if (row.outcome === 'Committed')
    return row.partialEpochKey
      ? {
          icon: CircleAlert,
          tone: 'warning',
          status: 'e2ee.recovery.restoreStatus.partial',
          detail: 'e2ee.recovery.restoreStatus.partialHelp',
        }
      : { icon: CircleCheck, tone: 'success', status: 'e2ee.recovery.restoreStatus.restored' };
  if (row.outcome === 'Pending' || row.outcome === 'Unconfirmed')
    return {
      icon: Clock,
      tone: 'neutral',
      status: 'e2ee.recovery.restoreStatus.waiting',
      detail: 'e2ee.recovery.restoreStatus.waitingHelp',
    };
  if (row.outcome === 'not-backed-up')
    return {
      icon: CircleMinus,
      tone: 'neutral',
      status: 'e2ee.recovery.restoreStatus.notBackedUp',
      detail: 'e2ee.recovery.restoreStatus.notBackedUpHelp',
    };
  return { icon: CircleX, tone: 'danger', status: 'e2ee.recovery.restoreStatus.failed' };
}

type PasskeyCreation = { label: string; backupWorkspaceId?: string };

type Result =
  | {
      kind: 'notice';
      key:
        | 'e2ee.recovery.replaceBegun'
        | 'e2ee.recovery.replaceAbandoned'
        | 'e2ee.recovery.replaceAbandonedUnconfirmed'
        | 'e2ee.recovery.replaceFinished'
        | 'e2ee.recovery.replacePending'
        | 'e2ee.recovery.setupDone'
        | 'e2ee.recovery.passkeyAdded'
        | 'e2ee.recovery.passkeyRemoved'
        | 'e2ee.recovery.passkeyRemoveIncomplete'
        | 'e2ee.recovery.fileSavedNotice'
        | 'e2ee.recovery.passwordSetNotice'
        | 'e2ee.recovery.passwordRemoved'
        | 'e2ee.recovery.passwordRemoveIncomplete';
    }
  | { kind: 'replacePending'; workspace?: string; step?: RecoveryReplacementStep }
  | {
      kind: 'restored';
      results: readonly RecoveryRestoreResult[];
    }
  | { kind: 'setupAll'; done: number; failed: readonly string[] }
  | {
      kind: 'created';
      vaultId: string;
      method?: 'file' | 'passkey' | 'password';
      pendingBackup?: boolean;
    }
  | { kind: 'opened'; vaultId: string; count: number }
  | { kind: 'error'; code: string; method?: RecoveryUnlockMethod };

const recoveryChangeListeners = new Set<(accountId?: string | null) => void>();

/** Notify mounted `useWorkspaceRecoveryReady` observers that recovery vault state changed. */
export function notifyWorkspaceRecoveryChanged(accountId?: string | null) {
  for (const listener of recoveryChangeListeners) listener(accountId);
}

/** `ready` needs a verified backup. `unknown` covers recovery that is off here or cannot be
 * read; `loading` only the first read of this account and workspace. */
export type WorkspaceRecoveryReady = 'loading' | 'ready' | 'missing' | 'unknown';

export function useWorkspaceRecoveryReady(
  workspaceId: string | null | undefined,
  accountId?: string | null
): WorkspaceRecoveryReady {
  const enabled = useAtomValue(e2eeRecoveryVaultFeatureEnabledAtom);
  const port = useRecoveryPort();
  const [ready, setReady] = useState<{ scope: string; value: WorkspaceRecoveryReady }>();
  const [revision, setRevision] = useState(0);
  const scope = `${accountId ?? ''}:${workspaceId ?? ''}`;
  useEffect(() => {
    const listener = (changedAccountId?: string | null) => {
      if (!changedAccountId || !accountId || changedAccountId === accountId) {
        setRevision((n) => n + 1);
      }
    };
    recoveryChangeListeners.add(listener);
    return () => {
      recoveryChangeListeners.delete(listener);
    };
  }, [accountId]);
  useEffect(() => {
    if (!enabled || !port || !workspaceId) return;
    let live = true;
    void port.plan().then(
      (plan) => {
        if (!live) return;
        const status = plan.covered.find((workspace) => workspace.id === workspaceId)?.status;
        setReady({
          scope,
          value: !plan.hasVault
            ? 'missing'
            : status === undefined || status.kind === 'unknown'
              ? 'unknown'
              : status.kind === 'verified'
                ? 'ready'
                : 'missing',
        });
      },
      () => {
        if (live) setReady({ scope, value: 'unknown' });
      }
    );
    return () => {
      live = false;
    };
  }, [enabled, port, workspaceId, scope, revision]);
  if (!enabled || !port || !workspaceId) return 'unknown';
  return ready?.scope === scope ? ready.value : 'loading';
}

type MethodMetaTone = 'neutral' | 'success' | 'warning';

/** What a person is told about one workspace. `done` needs the verified status; a receipt
 * or an unreadable state is never shown as a finished backup. */
type BackupState = 'done' | 'missing' | 'unconfirmed';
const BACKUP_STATES: readonly BackupState[] = ['done', 'missing', 'unconfirmed'];
type WorkspaceBackup = {
  id: string;
  name: string;
  state: BackupState;
  /** This device can back it up now, or finish a backup it already sent. */
  ready: boolean;
  /** Its recovery device was revoked: only a new backup covers it again. */
  revoked?: boolean;
};

export function preferredRecoveryUnlock(
  methods: RecoveryPlan['methods'],
  passkey: boolean
): RecoveryUnlockMethod | undefined {
  if (!methods) return undefined;
  if (passkey && methods.hasPasskey === true) return 'passkey';
  if (methods.hasFile) return 'file';
  if (methods.hasPassword) return 'password';
  return passkey && methods.hasPasskey !== false ? 'passkey' : undefined;
}

const isRecoveryWasmUnavailableCode = (code: string) =>
  code.includes('wasm-unavailable') || code.includes('wasm_unavailable');

const recoveryErrorKey = (code: string, method?: RecoveryUnlockMethod) =>
  isRecoveryWasmUnavailableCode(code)
    ? 'e2ee.failure.wasmUnavailable.body'
    : (recoveryAvailabilityMessage(code) ??
      (code.includes('e2ee_recovery_disabled')
        ? 'e2ee.recovery.disabled'
        : code.includes('e2ee_recovery_mobile-bundle')
          ? 'e2ee.recovery.mobileBundle'
          : code.includes('e2ee_recovery_prf-unavailable')
            ? 'e2ee.recovery.passkeyUnsupported'
            : code.includes('e2ee_recovery_last-method')
              ? 'e2ee.recovery.lastMethod'
              : code.includes('e2ee_recovery_replacing')
                ? 'e2ee.recovery.replacingElsewhere'
                : code.includes('e2ee_recovery_exists')
                  ? 'e2ee.recovery.exists'
                  : /e2ee_recovery_(?:authentication|invalid-input)/.test(code)
                    ? method === 'password'
                      ? 'e2ee.recovery.wrongPassword'
                      : method === 'passkey'
                        ? 'e2ee.recovery.wrongPasskey'
                        : 'e2ee.recovery.wrongFile'
                    : 'e2ee.recovery.failed'));

/**
 * Account recovery vault controls, enabled by default; desktop main independently honors
 * `LODY_E2EE_RECOVERY_VAULT=off` as an emergency kill switch. The host's recovery port
 * owns the unlock, file, passkey ceremony and Argon2id password derivation; this view
 * receives only outcomes, and offers only the actions the port supports.
 */
export function RecoveryVaultSection({ accountId }: { accountId?: string | null } = {}) {
  const {
    workspaceId,
    onOpenOtherWorkspace,
    restoreOnly = false,
    onRestored,
    onOpenWorkspace,
    onBackToWorkspaces,
  } = useContext(RecoverySectionPlacementContext);
  const { t, i18n } = useTranslation();
  const [checkedAt, setCheckedAt] = useState(() => readChecked(accountId));
  const markChecked = (at: number | null) => {
    writeChecked(accountId, at);
    setCheckedAt(at);
  };
  const enabled = useAtomValue(e2eeRecoveryVaultFeatureEnabledAtom);
  const port = useRecoveryPort();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result>();
  const [plan, setPlan] = useState<RecoveryPlan>();
  // `disabled`: the host refused because recovery is off there (desktop main started
  // with `LODY_E2EE_RECOVERY_VAULT=off`), which no retry changes; `failed`: anything else.
  const [planFailed, setPlanFailed] = useState<false | 'failed' | 'disabled'>(false);
  const [restoreProgress, setRestoreProgress] = useState<readonly RecoveryRestoreResult[]>([]);
  const [backingUp, setBackingUp] = useState<string | null>(null);
  const operation = useRef(0);
  const observations = useRef<AbortController | null>(null);
  const planRequest = useRef(0);
  const sideInfoRequest = useRef(0);
  useEffect(() => {
    setRestoreProgress([]);
    setBackingUp(null);
    setResult(undefined);
    setPlan(undefined);
    setPlanFailed(false);
    setEvents([]);
    setBusy(false);
    setSwitchAdd(undefined);
    setNaming(undefined);
    setPasskeyFallback(undefined);
    setCurrentPassword('');
    setNextPassword('');
    setConfirmPassword('');
    setUnlockPassword('');
    return () => {
      operation.current++;
      observations.current?.abort();
    };
  }, [accountId, port]);
  const [reload, setReload] = useState(0);
  const [dialog, setDialog] = useState<'begin' | 'continue'>();
  const [passkey, setPasskey] = useState(false);
  const [passkeyKnown, setPasskeyKnown] = useState(false);
  const [events, setEvents] = useState<readonly RecoverySecurityEvent[]>([]);
  const [naming, setNaming] = useState<PasskeyCreation & { mode: 'add' | 'create' }>();
  const [passkeyFallback, setPasskeyFallback] = useState<PasskeyCreation>();
  const [passkeys, setPasskeys] = useState<readonly RecoveryPasskey[]>();
  const [pending, setPending] = useState<readonly RecoveryPasskey[]>([]);
  const [removing, setRemoving] = useState<RecoveryPasskey>();
  const [passwordDialog, setPasswordDialog] = useState<'create' | 'set' | 'change'>();
  const [passwordDialogBackupId, setPasswordDialogBackupId] = useState<string>();
  const [currentPassword, setCurrentPassword] = useState('');
  const [nextPassword, setNextPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [unlockPrompt, setUnlockPrompt] = useState<{
    run: (password: string) => Promise<Result | undefined>;
  }>();
  const [unlockPassword, setUnlockPassword] = useState('');
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [removingPassword, setRemovingPassword] = useState(false);
  const [othersOpen, setOthersOpen] = useState(workspaceId === undefined);
  const [switchAdd, setSwitchAdd] = useState<{
    method: RecoveryUnlockMethod;
    defaultPasskeyLabel: string;
    replaceOnly?: boolean;
    compromised?: boolean;
    availableMethods?: readonly RecoveryUnlockMethod[];
  }>();

  useEffect(
    () => () => {
      setCurrentPassword('');
      setNextPassword('');
      setConfirmPassword('');
      setUnlockPassword('');
    },
    []
  );

  const closePasswordDialog = () => {
    setPasswordDialog(undefined);
    setPasswordDialogBackupId(undefined);
    setCurrentPassword('');
    setNextPassword('');
    setConfirmPassword('');
    setDialogError(null);
  };
  const openPasswordDialog = (
    nextMode: 'create' | 'set' | 'change',
    backupWorkspaceId?: string
  ) => {
    setCurrentPassword('');
    setNextPassword('');
    setConfirmPassword('');
    setDialogError(null);
    setPasswordDialogBackupId(backupWorkspaceId);
    setPasswordDialog(nextMode);
  };
  const closeUnlockPrompt = () => {
    setUnlockPrompt(undefined);
    setUnlockPassword('');
    setDialogError(null);
  };
  const closeSwitchAddDialog = () => {
    setSwitchAdd(undefined);
    setDialogError(null);
  };
  const openSwitchAdd = (
    method: RecoveryUnlockMethod,
    options?: {
      replaceOnly?: boolean;
      compromised?: boolean;
      availableMethods?: readonly RecoveryUnlockMethod[];
    }
  ) => {
    setDialogError(null);
    if (method === 'passkey') {
      const ticket = operation.current;
      void port?.passkeyDefaultLabel().then(
        (label) => {
          if (operation.current === ticket)
            setSwitchAdd({ method: 'passkey', defaultPasskeyLabel: label, ...options });
        },
        () => {
          if (operation.current === ticket)
            setSwitchAdd({ method: 'passkey', defaultPasskeyLabel: '', ...options });
        }
      );
      return;
    }
    setSwitchAdd({ method, defaultPasskeyLabel: '', ...options });
  };

  type PlanRead =
    | { readonly req: number; readonly ok: true; readonly plan: RecoveryPlan }
    | { readonly req: number; readonly ok: false; readonly failed: 'failed' | 'disabled' };

  const readPlan = async (targetPort: RecoveryPort): Promise<PlanRead> => {
    const req = ++planRequest.current;
    try {
      const next = await targetPort.plan();
      return { req, ok: true, plan: next };
    } catch (error: unknown) {
      return {
        req,
        ok: false,
        failed:
          error instanceof Error && error.message.includes('e2ee_recovery_disabled')
            ? 'disabled'
            : 'failed',
      };
    }
  };

  const applyPlan = (read: PlanRead) => {
    if (planRequest.current !== read.req) return;
    if (read.ok) {
      setPlan(read.plan);
      setPlanFailed(false);
    } else {
      setPlan(undefined);
      setPlanFailed(read.failed);
    }
  };

  const refreshSideInfo = (targetPort: RecoveryPort) => {
    const req = ++sideInfoRequest.current;
    void targetPort.securityEvents().then(
      (next) => {
        if (sideInfoRequest.current === req) setEvents(next);
      },
      () => undefined
    );
    void targetPort.passkeyAvailable().then(
      (next) => {
        if (sideInfoRequest.current !== req) return;
        setPasskey(next);
        setPasskeyKnown(true);
      },
      () => {
        if (sideInfoRequest.current === req) setPasskeyKnown(true);
      }
    );
  };

  useEffect(() => {
    if (!enabled || !port) return;
    let live = true;
    void readPlan(port).then((read) => {
      if (live) applyPlan(read);
    });
    refreshSideInfo(port);
    return () => {
      live = false;
      planRequest.current++;
      sideInfoRequest.current++;
    };
  }, [enabled, port, accountId, reload]);

  if (!enabled || !port) return null;
  // Actions the host cannot perform are not offered at all.
  const {
    create,
    createWithPasskey,
    createWithPassword,
    saveFile,
    setPassword,
    removePassword,
    checkFile,
    replacement,
  } = port;
  const methods = plan?.methods;
  const hasFile = methods ? methods.hasFile : true;
  const hasPassword = methods?.hasPassword === true;
  const hasPasskey = methods?.hasPasskey;
  const passwordSupported = Boolean(createWithPassword || setPassword || hasPassword);

  // One state decides which actions exist, so only one primary action shows at a time.
  // When the state cannot be read, retry leads and the actions that change nothing stay;
  // creating stays too because main and the service refuse a second vault.
  const mode = !plan
    ? planFailed
      ? planFailed
      : 'loading'
    : plan.replacing
      ? 'replacing'
      : plan.hasVault
        ? 'ready'
        : 'none';
  // An older file, passkey or password still restores during a replacement.
  const canRestore =
    mode === 'failed' || ((mode === 'ready' || mode === 'replacing') && !!plan?.uncovered.length);

  const run = async (
    work: () => Promise<Result | undefined>,
    unlockMethod?: RecoveryUnlockMethod,
    options?: { keepDialogOnError?: boolean; passkeyCreation?: PasskeyCreation }
  ): Promise<boolean> => {
    if (busy) return false;
    const ticket = ++operation.current;
    setBusy(true);
    setDialogError(null);
    setRestoreProgress([]);
    try {
      const next = await work();
      if (operation.current !== ticket) return false;
      if (next) {
        const refreshed = await readPlan(port);
        if (operation.current !== ticket) return false;
        applyPlan(refreshed);
        refreshSideInfo(port);
        setResult(next);
        if (
          next.kind === 'created' ||
          next.kind === 'setupAll' ||
          next.kind === 'restored' ||
          (next.kind === 'notice' &&
            (next.key === 'e2ee.recovery.setupDone' ||
              next.key === 'e2ee.recovery.replaceFinished' ||
              next.key === 'e2ee.recovery.replaceAbandoned' ||
              next.key === 'e2ee.recovery.replaceAbandonedUnconfirmed' ||
              next.key === 'e2ee.recovery.replacePending'))
        ) {
          notifyWorkspaceRecoveryChanged(accountId);
        }
      }
      return true;
    } catch (error) {
      if (operation.current !== ticket) return false;
      const code = error instanceof Error ? error.message : '';
      // Dismissing the system prompt is a choice, not a failure.
      if (code.includes('e2ee_recovery_cancelled')) return true;
      if (options?.passkeyCreation && code.includes('e2ee_recovery_passkey-not-configured')) {
        setPasskeyFallback(options.passkeyCreation);
        return false;
      }
      const refreshed = await readPlan(port);
      if (operation.current !== ticket) return false;
      applyPlan(refreshed);
      refreshSideInfo(port);
      setResult({ kind: 'error', code, method: unlockMethod });
      if (options?.keepDialogOnError) setDialogError(recoveryErrorKey(code, unlockMethod));
      return false;
    } finally {
      if (operation.current === ticket) {
        setBusy(false);
        setBackingUp(null);
      }
    }
  };

  const preferredUnlock = preferredRecoveryUnlock(methods, passkey);
  const canUnlockOnDevice =
    !methods || methods.hasFile || methods.hasPassword || (passkey && methods.hasPasskey !== false);
  const passkeyOnlyUnavailable =
    mode === 'ready' && passkeyKnown && !canUnlockOnDevice && methods?.hasPasskey !== false;

  const triggerWithUnlock = (
    action: (
      method?: RecoveryUnlockMethod,
      options?: RecoveryUnlockOptions
    ) => Promise<Result | undefined>,
    forcedMethod?: RecoveryUnlockMethod
  ) => {
    const chosen = forcedMethod ?? preferredUnlock;
    if (chosen === 'password') {
      setUnlockPassword('');
      setDialogError(null);
      setUnlockPrompt({
        run: (pwd) => action('password', { password: pwd }),
      });
      return;
    }
    void run(() => action(chosen), chosen);
  };

  const resolvePendingWorkspace = (workspace?: string): string | undefined => {
    const trimmed = workspace?.trim();
    if (!trimmed) return undefined;
    const matched =
      plan?.covered.find((row) => row.id === trimmed || row.name === trimmed) ??
      plan?.uncovered.find((row) => row.id === trimmed || row.name === trimmed);
    return matched?.name.trim() || trimmed;
  };

  const settleReplacementOutcome = (
    finished:
      | { readonly outcome: 'cancelled' }
      | {
          readonly outcome: string;
          readonly workspace?: string;
          readonly step?: RecoveryReplacementStep;
        },
    checkedFileAt: number | null
  ): Result | undefined => {
    if (finished.outcome === 'cancelled') return undefined;
    if (finished.outcome === 'Committed') {
      markChecked(checkedFileAt);
      return { kind: 'notice', key: 'e2ee.recovery.replaceFinished' };
    }
    if (finished.outcome === 'Pending') {
      const workspace = resolvePendingWorkspace(finished.workspace);
      return {
        kind: 'replacePending',
        ...(workspace ? { workspace } : {}),
        ...(finished.step ? { step: finished.step } : {}),
      };
    }
    return undefined;
  };

  const replacingMethods = plan?.replacingMethods;
  const isShellReplacing =
    mode === 'replacing' &&
    replacingMethods !== undefined &&
    !replacingMethods.hasFile &&
    !replacingMethods.hasPassword &&
    replacingMethods.hasPasskey === false;
  const canContinueReplacing =
    !isShellReplacing &&
    (!replacingMethods ||
      replacingMethods.hasFile ||
      replacingMethods.hasPassword ||
      (passkey && replacingMethods.hasPasskey !== false));

  const triggerContinueReplacement = (replace: RecoveryReplacementPort, compromised: boolean) => {
    const runContinue = async (
      method: RecoveryUnlockMethod,
      options?: RecoveryUnlockOptions
    ): Promise<Result | undefined> => {
      const finished = await replace.continue({
        compromised,
        method,
        ...(options ? { options } : {}),
      });
      return settleReplacementOutcome(finished, null);
    };
    const method = replacingMethods ? preferredRecoveryUnlock(replacingMethods, passkey) : 'file';
    if (!method) return;
    if (method === 'password') {
      setUnlockPassword('');
      setDialogError(null);
      setUnlockPrompt({
        run: (pwd) => runContinue('password', { password: pwd }),
      });
      return;
    }
    void run(() => runContinue(method), method);
  };
  const short = (vaultId: string) => vaultId.slice(0, 12);
  const workspaceBackups: WorkspaceBackup[] = [
    ...(plan?.covered ?? []).map(({ id, name, status }) => ({
      id,
      name,
      state:
        mode === 'none' ||
        status.kind === 'revoked' ||
        (mode === 'ready' && status.kind === 'notSet')
          ? ('missing' as const)
          : mode === 'ready' && status.kind === 'verified'
            ? ('done' as const)
            : ('unconfirmed' as const),
      // Saved but not yet verified still needs its setup finished: a held receipt or an
      // undelivered envelope continues from the journal's original submission.
      ready: mode === 'ready' && (status.kind === 'notSet' || status.kind === 'saved'),
      revoked: status.kind === 'revoked',
    })),
    ...(plan?.uncovered ?? []).map(({ id, name }) => ({
      id,
      name,
      state: mode === 'none' ? ('missing' as const) : ('unconfirmed' as const),
      ready: false,
    })),
  ];
  const here: WorkspaceBackup | undefined =
    workspaceId === undefined
      ? undefined
      : (workspaceBackups.find((row) => row.id === workspaceId) ?? {
          id: workspaceId,
          name: '',
          state: mode === 'none' ? 'missing' : 'unconfirmed',
          ready: false,
        });
  const others = workspaceBackups.filter((row) => row.id !== workspaceId);
  const unfinished = workspaceBackups.filter((row) => row.ready);
  const unfinishedOthers = others.filter((row) => row.ready);

  const backUpAll = async (
    rows: readonly WorkspaceBackup[],
    method: RecoveryUnlockMethod,
    options?: RecoveryUnlockOptions
  ): Promise<Result | undefined> => {
    const ids = rows.map((row) => row.id);
    const settled = options
      ? await port.setupWorkspaces(ids, method, options)
      : await port.setupWorkspaces(ids, method);
    if (settled.outcome === 'cancelled') return undefined;
    // Reconcile against what was asked: only a committed, verified setup is done.
    // Pending, conflicting, unverified or missing results are listed as not finished.
    const finished = new Set(
      settled.results
        .filter((row) => row.outcome === 'Committed' && row.recoverable)
        .map((row) => row.workspaceId)
    );
    return {
      kind: 'setupAll',
      done: rows.filter((row) => finished.has(row.id)).length,
      failed: rows.filter((row) => !finished.has(row.id)).map((row) => row.name),
    };
  };
  const backUpOne = async (
    id: string,
    method?: RecoveryUnlockMethod,
    options?: RecoveryUnlockOptions
  ): Promise<Result | undefined> => {
    const done =
      method === undefined && options === undefined
        ? await port.setupWorkspace(id)
        : options === undefined
          ? await port.setupWorkspace(id, method)
          : await port.setupWorkspace(id, method, options);
    if (done.outcome === 'cancelled') return undefined;
    return {
      kind: 'notice',
      key:
        done.outcome === 'Committed' && done.recoverable
          ? 'e2ee.recovery.setupDone'
          : 'e2ee.recovery.replacePending',
    };
  };
  const unlockMethods: readonly RecoveryUnlockMethod[] = [
    ...(passkey && hasPasskey !== false ? (['passkey'] as const) : []),
    ...(hasFile ? (['file'] as const) : []),
    ...(hasPassword ? (['password'] as const) : []),
  ];
  // Without a method list, a passkey may not exist yet; the file always did.
  const leadUnlock = preferredUnlock ?? (hasFile ? 'file' : unlockMethods[0]);
  const backUp = (
    target: string,
    rows: readonly WorkspaceBackup[],
    chosen?: RecoveryUnlockMethod
  ) => {
    const unlock = chosen ?? leadUnlock;
    if (methods && !unlock) return;
    triggerWithUnlock(async (method, options) => {
      setBackingUp(target);
      return rows.length === 1
        ? await backUpOne(rows[0]!.id, method, options)
        : await backUpAll(rows, method ?? 'file', options);
    }, unlock);
  };
  /** One button with the method this device prefers; the other methods are one step away. */
  const backupButtons = (
    target: string,
    rows: readonly WorkspaceBackup[],
    label: string,
    variant: 'primary' | 'secondary'
  ) => (
    <div {...stylex.props(styles.rowActions)}>
      <Button
        size="small"
        variant={variant}
        disabled={busy}
        data-testid={`e2ee-recovery-backup-${target}`}
        onClick={() => backUp(target, rows)}
      >
        {backingUp === target && <Spinner size="small" />}
        {backingUp === target ? t('e2ee.recovery.backingUp') : label}
      </Button>
      {unlockMethods.length > 1 && (
        <Menu.Root>
          <Menu.Trigger
            render={
              <Button
                size="small"
                variant="ghost"
                icon
                disabled={busy}
                aria-label={`${label}: ${t('common.more')}`}
              >
                <MoreHorizontal size={16} aria-hidden="true" />
              </Button>
            }
          />
          <Menu.Content align="end" width="compact">
            {unlockMethods
              .filter((method) => method !== leadUnlock)
              .map((method) => (
                <Menu.Item
                  key={method}
                  disabled={busy}
                  onClick={() => backUp(target, rows, method)}
                >
                  {t(`e2ee.recovery.backupWith.${method}`)}
                </Menu.Item>
              ))}
          </Menu.Content>
        </Menu.Root>
      )}
    </div>
  );
  const backupStatus = (state: BackupState) => (
    <span
      data-recovery-status={state}
      {...stylex.props(
        styles.workspaceStatus,
        state === 'done' && styles.workspaceStatusSuccess,
        state === 'missing' && styles.workspaceStatusWarning
      )}
    >
      <span
        aria-hidden="true"
        {...stylex.props(
          styles.statusDot,
          state === 'done' && styles.statusDotSuccess,
          state === 'missing' && styles.statusDotWarning
        )}
      />
      {t(`e2ee.recovery.state.${state}`)}
    </span>
  );

  const removePasskey = async (
    entryId: string,
    method?: RecoveryUnlockMethod,
    options?: RecoveryUnlockOptions
  ): Promise<Result | undefined> => {
    const removed =
      method === undefined && options === undefined
        ? await port.removePasskey(entryId)
        : options === undefined
          ? await port.removePasskey(entryId, method)
          : await port.removePasskey(entryId, method, options);
    if (removed.outcome === 'cancelled') return undefined;
    if (removed.passkeys) {
      setPasskeys(removed.passkeys);
      setPending(removed.pending);
    } else {
      // The removal settled but the list could not be read again: keep its outcome and
      // drop the stale list rather than showing the removed passkey; Manage reads it anew.
      setPasskeys(undefined);
      setPending([]);
    }
    return {
      kind: 'notice',
      key:
        removed.outcome === 'removed'
          ? 'e2ee.recovery.passkeyRemoved'
          : 'e2ee.recovery.passkeyRemoveIncomplete',
    };
  };

  const canCreatePasskey = Boolean(passkey && createWithPasskey);
  const canCreatePassword = Boolean(createWithPassword);
  const canCreateFile = Boolean(create);
  const primaryCreate: 'passkey' | 'password' | 'file' | null = canCreatePasskey
    ? 'passkey'
    : canCreatePassword
      ? 'password'
      : canCreateFile
        ? 'file'
        : null;
  const availableReplaceMethods: readonly RecoveryUnlockMethod[] = [
    ...(canCreatePasskey ? (['passkey'] as const) : []),
    ...(passwordSupported ? (['password'] as const) : []),
    ...(canCreateFile || hasFile ? (['file'] as const) : []),
  ];
  const preferredReplaceMethod: RecoveryUnlockMethod | undefined =
    passkey &&
    (hasPasskey === true || (!hasFile && !hasPassword && hasPasskey !== false)) &&
    availableReplaceMethods.includes('passkey')
      ? 'passkey'
      : hasPassword && availableReplaceMethods.includes('password')
        ? 'password'
        : hasFile && availableReplaceMethods.includes('file')
          ? 'file'
          : availableReplaceMethods[0];
  const openReplaceDialog = (compromised: boolean) => {
    if (!replacement) return;
    if (!preferredReplaceMethod) {
      setDialog('begin');
      return;
    }
    openSwitchAdd(preferredReplaceMethod, {
      replaceOnly: true,
      compromised,
      availableMethods: availableReplaceMethods,
    });
  };

  const canRemovePassword = Boolean(
    removePassword && hasPassword && (hasFile || (passkey && hasPasskey === true))
  );
  const showPasswordNudge =
    mode === 'ready' && hasPasskey === true && hasPassword && Boolean(removePassword);
  const canRestorePassword =
    canRestore && passwordSupported && (mode === 'failed' || methods?.hasPassword !== false);

  // Restoring leads where no workspace is open: whoever is there came to get back in.
  // Inside an open workspace it stays in each method's menu.
  const restorePrimaryMethod: RecoveryUnlockMethod = hasFile
    ? 'file'
    : passkey && hasPasskey !== false
      ? 'passkey'
      : 'password';
  const restoreLeads =
    workspaceId === undefined &&
    canRestore &&
    (restoreOnly || (mode === 'replacing' && !replacement) || mode === 'ready');

  const restore = async (
    method: RecoveryUnlockMethod,
    options?: RecoveryUnlockOptions
  ): Promise<Result | undefined> => {
    const ticket = operation.current;
    setRestoreProgress(
      (plan?.uncovered ?? []).map((row) => ({
        workspaceId: row.id,
        name: row.name,
        outcome: 'Restoring',
      }))
    );
    const observation = new AbortController();
    observations.current?.abort();
    observations.current = observation;
    try {
      const restored = await port.restore(
        method,
        options,
        (row) => {
          if (operation.current !== ticket) return;
          setRestoreProgress((rows) => {
            const index = row.workspaceId
              ? rows.findIndex((old) => old.workspaceId === row.workspaceId)
              : -1;
            return index < 0 ? [...rows, row] : rows.map((old, i) => (i === index ? row : old));
          });
        },
        observation.signal
      );
      if (operation.current !== ticket) return;
      if (restored.outcome !== 'restored') {
        setRestoreProgress([]);
        return;
      }
      setRestoreProgress(restored.results);
      if (restored.results.some((row) => row.outcome === 'Committed')) onRestored?.();
      return { kind: 'restored', results: restored.results };
    } finally {
      observation.abort();
      if (observations.current === observation) observations.current = null;
    }
  };
  const restoreRows = restoreProgress.length
    ? restoreProgress
    : result?.kind === 'restored'
      ? result.results
      : undefined;
  type MethodAction = {
    key: string;
    label: string;
    /** The full name, shown in menus, when `label` is a short verb completed by the row title. */
    ariaLabel?: string;
    variant?: 'primary' | 'secondary';
    tone?: 'destructive';
    onClick: () => void;
  };

  const makeRestoreAction = (method: RecoveryUnlockMethod): MethodAction => ({
    key: `restore-${method}`,
    label:
      method === 'file'
        ? t('e2ee.recovery.restore')
        : method === 'passkey'
          ? t('e2ee.recovery.restorePasskey')
          : t('e2ee.recovery.restorePassword'),
    variant: restoreLeads && method === restorePrimaryMethod ? 'primary' : 'secondary',
    onClick: () => {
      if (method === 'password') {
        triggerWithUnlock((_m, options) => restore('password', options), 'password');
        return;
      }
      void run(() => restore(method), method);
    },
  });

  const renderMethodRow = ({
    id,
    icon: Icon,
    title,
    badge,
    status,
    info,
    note,
    leadActions,
    secondaryActions,
    restoreAction,
    active,
  }: {
    id: RecoveryUnlockMethod;
    icon: LucideIcon;
    title: string;
    badge?: string;
    status?: { label: string; tone: MethodMetaTone };
    info?: string;
    note?: string;
    leadActions: MethodAction[];
    secondaryActions: MethodAction[];
    restoreAction: MethodAction | null;
    /** It already opens the backup, so what is left to do with it is rare. */
    active: boolean;
  }) => {
    if (restoreOnly && !restoreAction) return null;
    const ordered = restoreOnly
      ? [restoreAction!]
      : restoreLeads && restoreAction
        ? [restoreAction, ...leadActions, ...secondaryActions]
        : [...leadActions, ...secondaryActions, ...(restoreAction ? [restoreAction] : [])];
    const quiet = mode === 'ready' && active && !(restoreLeads && restoreAction);
    const visibleAction = quiet ? undefined : ordered[0];
    const overflowActions = quiet ? ordered : ordered.slice(1);
    return (
      <div key={id} data-recovery-method={id} {...stylex.props(styles.methodRow)}>
        <div {...stylex.props(styles.methodIdentity)}>
          <span {...stylex.props(styles.methodIcon)} aria-hidden="true">
            <Icon size={16} />
          </span>
          <div {...stylex.props(styles.methodBody)}>
            <div {...stylex.props(styles.methodHeader)}>
              <p {...stylex.props(styles.methodTitle)}>{title}</p>
              {badge && <Badge tone="neutral">{badge}</Badge>}
              {info && <SettingsInfo label={title}>{info}</SettingsInfo>}
            </div>
            {status && (
              <span
                {...stylex.props(
                  styles.methodMeta,
                  status.tone === 'success' && styles.methodMetaSuccess,
                  status.tone === 'warning' && styles.methodMetaWarning
                )}
              >
                {status.tone === 'success' && (
                  <span
                    aria-hidden="true"
                    {...stylex.props(styles.statusDot, styles.statusDotSuccess)}
                  />
                )}
                {status.label}
              </span>
            )}
            {note && <p {...stylex.props(styles.methodNote)}>{note}</p>}
          </div>
        </div>
        {(visibleAction || overflowActions.length > 0) && (
          <div {...stylex.props(styles.rowActions)}>
            {visibleAction && (
              <Button
                size="small"
                variant={visibleAction.variant ?? 'secondary'}
                tone={visibleAction.tone}
                disabled={busy}
                aria-label={visibleAction.ariaLabel}
                onClick={visibleAction.onClick}
              >
                {visibleAction.label}
              </Button>
            )}
            {overflowActions.length > 0 && (
              <Menu.Root>
                <Menu.Trigger
                  render={
                    <Button
                      size="small"
                      variant="ghost"
                      icon
                      disabled={busy}
                      data-testid={`e2ee-recovery-more-${id}`}
                      aria-label={`${title}: ${t('common.more')}`}
                    >
                      <MoreHorizontal size={16} aria-hidden="true" />
                    </Button>
                  }
                />
                <Menu.Content align="end" width="compact">
                  {overflowActions.map((item) => (
                    <Menu.Item
                      key={item.key}
                      tone={item.tone}
                      disabled={busy}
                      onClick={item.onClick}
                    >
                      {item.ariaLabel ?? item.label}
                    </Menu.Item>
                  ))}
                </Menu.Content>
              </Menu.Root>
            )}
          </div>
        )}
      </div>
    );
  };

  const openPasskeyCreate = (backupWorkspaceId?: string) => {
    const ticket = operation.current;
    void port.passkeyDefaultLabel().then(
      (label) => {
        if (operation.current === ticket) setNaming({ mode: 'create', label, backupWorkspaceId });
      },
      () => {
        if (operation.current === ticket)
          setNaming({ mode: 'create', label: '', backupWorkspaceId });
      }
    );
  };
  const openPasskeyAdd = () => {
    const ticket = operation.current;
    void port.passkeyDefaultLabel().then(
      (label) => {
        if (operation.current === ticket) setNaming({ mode: 'add', label });
      },
      () => {
        if (operation.current === ticket) setNaming({ mode: 'add', label: '' });
      }
    );
  };

  const changeNeedsCurrentPassword =
    passwordDialog === 'change' && !(passkey && hasPasskey === true);
  const passwordMismatch = confirmPassword.length > 0 && nextPassword !== confirmPassword;
  const canSubmitPasswordDialog =
    !busy &&
    validRecoveryPasswordInput(nextPassword) &&
    nextPassword === confirmPassword &&
    (!changeNeedsCurrentPassword || validRecoveryPasswordInput(currentPassword));

  // Until the first plan answers, nothing below would be accurate: say it is loading.
  if (mode === 'loading')
    return (
      <div {...stylex.props(flushHeadingTheme, styles.stack)} data-testid="e2ee-recovery" aria-busy>
        <CompactSection title={t('e2ee.recovery.ways.title')} boxed>
          <CompactRow label={t('e2ee.recovery.loading')}>
            <Spinner size="small" />
          </CompactRow>
        </CompactSection>
      </div>
    );
  // The host has recovery turned off: no action here can work, so offer none.
  if (mode === 'disabled')
    return (
      <div {...stylex.props(flushHeadingTheme, styles.stack)} data-testid="e2ee-recovery">
        <Alert.Root data-testid="e2ee-recovery-disabled">
          <Alert.Description>{t('e2ee.recovery.disabled')}</Alert.Description>
        </Alert.Root>
      </div>
    );

  const activePasskey = hasPasskey === true || (!hasFile && !hasPassword && hasPasskey !== false);
  const fileCanRestore = canRestore && (mode === 'failed' || hasFile);
  const passkeyCanRestore = passkey && canRestore && hasPasskey !== false;
  const passwordLabels = {
    show: t('e2ee.recovery.passwordShow'),
    hide: t('e2ee.recovery.passwordHide'),
  };

  const runSaveFileAction = async (
    unlockMethod?: RecoveryUnlockMethod,
    options?: RecoveryUnlockOptions
  ): Promise<Result | undefined> => {
    if (!saveFile) return undefined;
    const saved = await saveFile(unlockMethod ?? 'passkey', options);
    if (saved.outcome !== 'saved') return undefined;
    markChecked(Date.now());
    return { kind: 'notice', key: 'e2ee.recovery.fileSavedNotice' };
  };

  const runAddPasskeyAction = async (
    label: string,
    unlockMethod?: RecoveryUnlockMethod,
    options?: RecoveryUnlockOptions
  ): Promise<Result | undefined> => {
    const added =
      unlockMethod === undefined && options === undefined
        ? await port.addPasskey(label)
        : options === undefined
          ? await port.addPasskey(label, unlockMethod)
          : await port.addPasskey(label, unlockMethod, options);
    return added.outcome === 'added'
      ? { kind: 'notice', key: 'e2ee.recovery.passkeyAdded' }
      : undefined;
  };

  const runSetPasswordAction = (
    password: string,
    method: RecoveryUnlockMethod,
    current?: string
  ) => {
    if (!setPassword) return Promise.resolve(false);
    return run(
      async () => {
        const updated = await setPassword({
          password,
          method,
          ...(current !== undefined ? { currentPassword: current } : {}),
        });
        return updated.outcome === 'updated'
          ? { kind: 'notice', key: 'e2ee.recovery.passwordSetNotice' }
          : undefined;
      },
      method,
      { keepDialogOnError: true }
    );
  };

  const createAndOptionallyBackUp = async (
    createFn: () => Promise<
      | { readonly outcome: 'cancelled' }
      | {
          readonly outcome: 'created';
          readonly vaultId: string;
          readonly backup?: RecoverySetupResult;
        }
    >,
    method: 'file' | 'passkey' | 'password',
    backupWorkspaceId?: string,
    setupOptions?: RecoveryUnlockOptions,
    onVaultCreated?: () => void
  ): Promise<Result | undefined> => {
    const created = await createFn();
    if (created.outcome !== 'created') return undefined;
    if (method === 'file') markChecked(Date.now());
    onVaultCreated?.();
    if (!backupWorkspaceId) return { kind: 'created', vaultId: created.vaultId, method };
    // The host already backed the workspace up from the vault it created. A backup that
    // could not even start leaves the vault created with This workspace still to back up.
    if (created.backup?.outcome === 'Failed')
      return { kind: 'created', vaultId: created.vaultId, method, pendingBackup: true };
    if (created.backup)
      return {
        kind: 'notice',
        key:
          created.backup.outcome === 'Committed' && created.backup.recoverable
            ? 'e2ee.recovery.setupDone'
            : 'e2ee.recovery.replacePending',
      };
    try {
      const done = setupOptions
        ? await port.setupWorkspace(backupWorkspaceId, method, setupOptions)
        : await port.setupWorkspace(backupWorkspaceId, method);
      if (done.outcome === 'cancelled') {
        return { kind: 'created', vaultId: created.vaultId, method, pendingBackup: true };
      }
      return {
        kind: 'notice',
        key:
          done.outcome === 'Committed' && done.recoverable
            ? 'e2ee.recovery.setupDone'
            : 'e2ee.recovery.replacePending',
      };
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      if (code.includes('e2ee_recovery_cancelled')) {
        return { kind: 'created', vaultId: created.vaultId, method, pendingBackup: true };
      }
      notifyWorkspaceRecoveryChanged(accountId);
      throw error;
    }
  };

  const fileLeadActions: MethodAction[] = [];
  if (mode === 'ready' && !hasFile && ((saveFile && canUnlockOnDevice) || replacement)) {
    fileLeadActions.push({
      key: 'save-file',
      label: t('e2ee.recovery.saveFile'),
      variant: 'secondary',
      onClick: () => {
        if (replacement) {
          openSwitchAdd('file', canUnlockOnDevice ? undefined : { replaceOnly: true });
          return;
        }
        if (!saveFile) return;
        triggerWithUnlock(runSaveFileAction);
      },
    });
  }
  if (checkFile && ((mode === 'ready' && hasFile) || mode === 'failed')) {
    fileLeadActions.push({
      key: 'check-file',
      label: t('e2ee.recovery.check'),
      variant: 'secondary',
      onClick: () =>
        void run(async () => {
          const opened = await checkFile();
          if (opened.outcome !== 'opened') return undefined;
          markChecked(Date.now());
          return { kind: 'opened', vaultId: opened.vaultId, count: opened.workspaces };
        }, 'file'),
    });
  }
  const createFile = (backupWorkspaceId?: string) => {
    if (!create) return;
    void run(() => createAndOptionallyBackUp(create, 'file', backupWorkspaceId), 'file');
  };
  const createPasskey = (target: PasskeyCreation, options?: { allowOtherDevice: true }) => {
    if (!createWithPasskey) return;
    void run(
      () =>
        createAndOptionallyBackUp(
          () => createWithPasskey(target.label, target.backupWorkspaceId, options),
          'passkey',
          target.backupWorkspaceId
        ),
      'passkey',
      { passkeyCreation: target }
    );
  };
  // The open workspace's own button leads; without one, the recommended method does.
  const createVariant = (method: RecoveryUnlockMethod) =>
    !here && mode === 'none' && primaryCreate === method ? 'primary' : 'secondary';
  if (create && (mode === 'none' || mode === 'failed')) {
    fileLeadActions.push({
      key: 'create-file',
      label: t('e2ee.recovery.createShort'),
      ariaLabel: t('e2ee.recovery.create'),
      variant: createVariant('file'),
      onClick: () => createFile(),
    });
  }
  const fileSecondaryActions: MethodAction[] = [];
  if (replacement && mode === 'ready' && hasFile) {
    fileSecondaryActions.push({
      key: 'replace-file',
      label: t('e2ee.recovery.replace'),
      onClick: () => setDialog('begin'),
    });
  }
  const fileRow = renderMethodRow({
    id: 'file',
    icon: FileKey2,
    title: t('e2ee.recovery.file'),
    status:
      mode === 'ready' && hasFile
        ? checkedAt
          ? { label: t('e2ee.recovery.methodVerified'), tone: 'success' }
          : { label: t('e2ee.recovery.methodSaved'), tone: 'neutral' }
        : undefined,
    note:
      mode === 'none'
        ? !canCreateFile && !canCreatePasskey && !canCreatePassword
          ? t('e2ee.recovery.createElsewhere')
          : t('e2ee.recovery.fileNoneNote')
        : mode === 'replacing'
          ? t('e2ee.recovery.fileReplacing')
          : undefined,
    info:
      mode === 'ready' || mode === 'replacing'
        ? mode === 'replacing'
          ? t('e2ee.recovery.fileReplacing')
          : !hasFile
            ? t('e2ee.recovery.fileNotSaved')
            : checkedAt
              ? t('e2ee.recovery.fileSavedChecked', {
                  date: new Intl.DateTimeFormat(toIntlLocaleOrEn(i18n?.language), {
                    month: 'short',
                    day: 'numeric',
                  }).format(new Date(checkedAt)),
                })
              : t('e2ee.recovery.fileSaved')
        : mode === 'none'
          ? canCreateFile || canCreatePasskey || canCreatePassword
            ? t('e2ee.recovery.fileNone')
            : t('e2ee.recovery.createElsewhere')
          : t('e2ee.recovery.offlineHint'),
    leadActions: fileLeadActions,
    secondaryActions: fileSecondaryActions,
    restoreAction: fileCanRestore ? makeRestoreAction('file') : null,
    active: hasFile,
  });

  const passkeyLeadActions: MethodAction[] = [];
  if (mode === 'none' && canCreatePasskey) {
    passkeyLeadActions.push({
      key: 'create-passkey',
      label: t('e2ee.recovery.setUpShort'),
      ariaLabel: t('e2ee.recovery.createWithPasskey'),
      variant: createVariant('passkey'),
      onClick: () => openPasskeyCreate(),
    });
  }
  if (mode === 'ready' && passkey) {
    passkeyLeadActions.push({
      key: 'add-passkey',
      label: t(activePasskey ? 'e2ee.recovery.passkeyAddNew' : 'e2ee.recovery.passkeyAdd'),
      variant: 'secondary',
      onClick: () => {
        if (!activePasskey && replacement) {
          openSwitchAdd('passkey');
          return;
        }
        openPasskeyAdd();
      },
    });
  }
  const passkeySecondaryActions: MethodAction[] = [];
  if (mode === 'ready' && passkey) {
    passkeySecondaryActions.push({
      key: 'manage-passkey',
      label: t('e2ee.recovery.passkeyManage'),
      onClick: () =>
        triggerWithUnlock(async (unlockMethod, options) => {
          const listed =
            unlockMethod === undefined && options === undefined
              ? await port.listPasskeys()
              : options === undefined
                ? await port.listPasskeys(unlockMethod)
                : await port.listPasskeys(unlockMethod, options);
          if (listed.outcome === 'listed') {
            setPasskeys(listed.passkeys);
            setPending(listed.pending);
          }
          return undefined;
        }),
    });
  }
  const passkeyRow =
    (passkey &&
      ((mode === 'none' && canCreatePasskey) ||
        mode === 'ready' ||
        mode === 'replacing' ||
        (canRestore && hasPasskey !== false))) ||
    (mode === 'ready' && activePasskey)
      ? renderMethodRow({
          id: 'passkey',
          icon: KeyRound,
          title: t('e2ee.recovery.passkey'),
          badge: mode === 'none' ? t('e2ee.recovery.recommended') : undefined,
          status:
            mode === 'ready' && activePasskey
              ? { label: t('e2ee.recovery.methodSaved'), tone: 'success' }
              : undefined,
          note: mode === 'none' ? t('e2ee.recovery.passkeyNoneNote') : undefined,
          info:
            mode === 'none' ? t('e2ee.recovery.passkeyNoneHelp') : t('e2ee.recovery.passkeyHelp'),
          leadActions: passkeyLeadActions,
          secondaryActions: passkeySecondaryActions,
          restoreAction: passkeyCanRestore ? makeRestoreAction('passkey') : null,
          active: activePasskey,
        })
      : null;

  const passwordLeadActions: MethodAction[] = [];
  if (mode === 'none' && canCreatePassword) {
    passwordLeadActions.push({
      key: 'create-password',
      label: t('e2ee.recovery.setUpShort'),
      ariaLabel: t('e2ee.recovery.createWithPassword'),
      variant: createVariant('password'),
      onClick: () => openPasswordDialog('create'),
    });
  }
  if (mode === 'ready' && ((setPassword && canUnlockOnDevice) || (!hasPassword && replacement))) {
    passwordLeadActions.push({
      key: 'set-password',
      label: hasPassword ? t('e2ee.recovery.passwordChange') : t('e2ee.recovery.passwordSet'),
      variant: 'secondary',
      onClick: () => {
        if (!hasPassword && replacement) {
          openSwitchAdd('password', canUnlockOnDevice ? undefined : { replaceOnly: true });
          return;
        }
        openPasswordDialog(hasPassword ? 'change' : 'set');
      },
    });
  }
  const passwordSecondaryActions: MethodAction[] = [];
  if (mode === 'ready' && canRemovePassword) {
    passwordSecondaryActions.push({
      key: 'remove-password',
      label: t('e2ee.recovery.passwordRemove'),
      tone: 'destructive',
      onClick: () => setRemovingPassword(true),
    });
  }
  const passwordRow =
    passwordSupported &&
    ((mode === 'none' && canCreatePassword) || mode === 'ready' || canRestorePassword)
      ? renderMethodRow({
          id: 'password',
          icon: Lock,
          title: t('e2ee.recovery.password'),
          status:
            mode === 'ready' && hasPassword
              ? { label: t('e2ee.recovery.methodSaved'), tone: 'success' }
              : undefined,
          note: mode === 'none' ? t('e2ee.recovery.passwordNoneNote') : undefined,
          info:
            mode === 'none'
              ? t('e2ee.recovery.passwordNoneHelp')
              : hasPassword
                ? t('e2ee.recovery.passwordSavedHelp')
                : t('e2ee.recovery.passwordUnsetHelp'),
          leadActions: passwordLeadActions,
          secondaryActions: passwordSecondaryActions,
          restoreAction: canRestorePassword ? makeRestoreAction('password') : null,
          active: hasPassword,
        })
      : null;

  const methodRows = [
    passkeyRow,
    mode === 'ready' && !hasPassword && !canRestorePassword && !setPassword && !replacement
      ? null
      : passwordRow,
    mode === 'ready' && !hasFile && !saveFile && !replacement ? null : fileRow,
  ].filter(Boolean);
  const createRecommended = (backupWorkspaceId?: string) => {
    if (busy || mode !== 'none' || primaryCreate === null || result?.kind === 'created') return;
    if (primaryCreate === 'passkey') openPasskeyCreate(backupWorkspaceId);
    else if (primaryCreate === 'password') openPasswordDialog('create', backupWorkspaceId);
    else createFile(backupWorkspaceId);
  };
  const createdNeedsBackup =
    result?.kind === 'created' &&
    (result.pendingBackup ||
      unfinished.length > 0 ||
      (mode === 'none' && Boolean(plan?.covered.some((row) => row.status.kind !== 'verified'))));
  const createdMethod: RecoveryUnlockMethod | undefined =
    result?.kind === 'created' ? (result.method ?? 'file') : undefined;
  const canBackUpCreatedHere =
    mode === 'none' &&
    createdMethod !== undefined &&
    here !== undefined &&
    (createdMethod !== 'passkey' || passkey) &&
    Boolean(
      plan?.covered.some(
        (row) => row.id === here.id && (row.status.kind === 'notSet' || row.status.kind === 'saved')
      )
    );

  const hasRestoredWorkspace = Boolean(restoreRows?.some((row) => row.outcome === 'Committed'));
  const resultBanners = (
    <>
      {result?.kind === 'notice' && <p aria-live="polite">{t(result.key)}</p>}
      {result?.kind === 'replacePending' && (
        <p aria-live="polite">
          {result.workspace
            ? t('e2ee.recovery.replacePendingWorkspace', { workspace: result.workspace })
            : t('e2ee.recovery.replacePending')}
        </p>
      )}
      {result?.kind === 'created' && (
        <p aria-live="polite">
          {createdNeedsBackup
            ? t('e2ee.recovery.createdNeedsBackup')
            : result.method === 'passkey'
              ? t('e2ee.recovery.createdPasskey', { vaultId: short(result.vaultId) })
              : result.method === 'password'
                ? t('e2ee.recovery.createdPassword', { vaultId: short(result.vaultId) })
                : t('e2ee.recovery.created', { vaultId: short(result.vaultId) })}
        </p>
      )}
      {result?.kind === 'opened' && (
        <p aria-live="polite">
          {t('e2ee.recovery.opened', { vaultId: short(result.vaultId), count: result.count })}
        </p>
      )}
      {result?.kind === 'error' &&
        (isRecoveryWasmUnavailableCode(result.code) ? (
          <E2eeWasmUnavailableCard />
        ) : (
          <Alert.Root tone="danger">
            <Alert.Description>{t(recoveryErrorKey(result.code, result.method))}</Alert.Description>
          </Alert.Root>
        ))}
      {result?.kind === 'setupAll' && (
        <Alert.Root tone={result.failed.length ? 'warning' : 'success'} aria-live="polite">
          <Alert.Description>
            {result.failed.length
              ? t('e2ee.recovery.setupAllPartial', {
                  done: result.done,
                  names: result.failed.join(t('e2ee.recovery.nameSeparator')),
                })
              : t('e2ee.recovery.setupAllDone')}
          </Alert.Description>
        </Alert.Root>
      )}
      {restoreRows &&
        (restoreRows.length === 0 ? (
          <p aria-live="polite">{t('e2ee.recovery.restoreNone')}</p>
        ) : (
          <div {...stylex.props(styles.stack)}>
            <section
              aria-labelledby="e2ee-recovery-restore-progress"
              data-testid="e2ee-recovery-restore-progress"
              {...stylex.props(settingsSurface.card)}
            >
              <p id="e2ee-recovery-restore-progress" {...stylex.props(styles.progressTitle)}>
                {t('e2ee.recovery.restoreProgressTitle')}
              </p>
              <ul aria-live="polite" {...stylex.props(styles.progressList)}>
                {restoreRows.map((row, index) => {
                  const view = restoreRowView(row);
                  const Mark = view.icon;
                  return (
                    <li
                      key={row.workspaceId ?? index}
                      data-recovery-result={row.workspaceId}
                      data-recovery-outcome={row.outcome}
                      {...stylex.props(styles.progressRow, settingsSurface.lineRuled)}
                    >
                      <div {...stylex.props(styles.progressLine)}>
                        <p {...stylex.props(styles.workspaceName)}>{row.name}</p>
                        <span
                          data-recovery-status=""
                          {...stylex.props(
                            styles.progressStatus,
                            view.tone === 'success' && styles.workspaceStatusSuccess,
                            view.tone === 'warning' && styles.workspaceStatusWarning,
                            view.tone === 'danger' && styles.progressStatusDanger
                          )}
                        >
                          {Mark === null ? (
                            <Spinner size="small" />
                          ) : (
                            <Mark size={14} aria-hidden="true" />
                          )}
                          {t(view.status)}
                        </span>
                      </div>
                      {view.detail && <p {...stylex.props(styles.methodNote)}>{t(view.detail)}</p>}
                    </li>
                  );
                })}
              </ul>
            </section>
            {hasRestoredWorkspace && (onOpenWorkspace || onBackToWorkspaces) && (
              <div {...stylex.props(styles.actions)}>
                {onOpenWorkspace && (
                  <Button size="small" variant="primary" onClick={onOpenWorkspace}>
                    {t('e2ee.control.openWorkspace')}
                  </Button>
                )}
                {onBackToWorkspaces && (
                  <Button size="small" variant="secondary" onClick={onBackToWorkspaces}>
                    {t('e2ee.lostAccess.back')}
                  </Button>
                )}
              </div>
            )}
          </div>
        ))}
    </>
  );

  if (!isElectronRenderer() && !isWebAssemblyCryptoAvailable()) {
    return (
      <div {...stylex.props(flushHeadingTheme, styles.stack)} data-testid="e2ee-recovery">
        <E2eeWasmUnavailableCard />
      </div>
    );
  }

  return (
    <div {...stylex.props(flushHeadingTheme, styles.stack)} data-testid="e2ee-recovery">
      {mode === 'failed' && (
        <Alert.Root tone="danger">
          <Alert.Title>{t('e2ee.recovery.planFailedTitle')}</Alert.Title>
          <Alert.Description>{t('e2ee.recovery.planFailed')}</Alert.Description>
          <Alert.Actions>
            <Button
              variant={restoreOnly ? 'secondary' : 'primary'}
              disabled={busy}
              onClick={() => {
                setPlanFailed(false);
                setReload((n) => n + 1);
              }}
            >
              {t('common.retry')}
            </Button>
          </Alert.Actions>
        </Alert.Root>
      )}
      {resultBanners}
      {here && (
        <CompactSection title={t('e2ee.recovery.here.title')} boxed>
          <div data-testid="e2ee-recovery-here" {...stylex.props(styles.workspaceRow)}>
            <div {...stylex.props(styles.workspaceInfo)}>
              {backupStatus(here.state)}
              <p {...stylex.props(styles.methodNote)}>
                {here.revoked
                  ? t(
                      replacement
                        ? 'e2ee.recovery.here.revoked'
                        : 'e2ee.recovery.here.revokedElsewhere'
                    )
                  : // The ways below can already open the backup; say that this workspace is
                    // what is missing, so a saved passkey does not read as "backed up".
                    t(
                      mode === 'ready' && here.state === 'missing'
                        ? 'e2ee.recovery.here.notIncluded'
                        : 'e2ee.recovery.here.help'
                    )}
              </p>
            </div>
            {here.revoked ? (
              replacement &&
              mode === 'ready' && (
                <Button
                  size="small"
                  variant="primary"
                  disabled={busy}
                  data-testid="e2ee-recovery-replace-here"
                  onClick={() => openReplaceDialog(false)}
                >
                  {t('e2ee.recovery.replace')}
                </Button>
              )
            ) : here.ready ? (
              canUnlockOnDevice &&
              backupButtons('here', [here], t('e2ee.recovery.backup'), 'primary')
            ) : canBackUpCreatedHere && createdMethod ? (
              <Button
                size="small"
                variant="primary"
                disabled={busy}
                data-testid="e2ee-recovery-backup-here"
                onClick={() => backUp('here', [here], createdMethod)}
              >
                {backingUp === 'here' && <Spinner size="small" />}
                {backingUp === 'here' ? t('e2ee.recovery.backingUp') : t('e2ee.recovery.backup')}
              </Button>
            ) : (
              mode === 'none' &&
              result?.kind !== 'created' &&
              primaryCreate !== null && (
                <Button
                  size="small"
                  variant="primary"
                  disabled={busy}
                  data-testid="e2ee-recovery-backup-here"
                  onClick={() => createRecommended(here.id)}
                >
                  {t('e2ee.recovery.backup')}
                </Button>
              )
            )}
          </div>
        </CompactSection>
      )}
      {!here && mode === 'none' && (
        <Alert.Root tone="warning" data-testid="e2ee-recovery-none">
          <Alert.Title>{t('e2ee.recovery.noneTitle')}</Alert.Title>
          <Alert.Description>{t('e2ee.recovery.noneBody')}</Alert.Description>
        </Alert.Root>
      )}
      {showPasswordNudge && !restoreOnly && (
        <Alert.Root data-testid="e2ee-recovery-password-nudge">
          <Alert.Title>{t('e2ee.recovery.passwordNudgeTitle')}</Alert.Title>
          <Alert.Description>{t('e2ee.recovery.passwordNudgeBody')}</Alert.Description>
          <Alert.Actions>
            <Button
              size="small"
              variant="secondary"
              disabled={busy}
              onClick={() => setRemovingPassword(true)}
            >
              {t('e2ee.recovery.passwordRemove')}
            </Button>
          </Alert.Actions>
        </Alert.Root>
      )}
      {restoreOnly && mode !== 'none' && !canRestore && !restoreRows && (
        <p>{t('e2ee.lostAll.result.none')}</p>
      )}
      {!restoreOnly && passkeyOnlyUnavailable && (
        <Alert.Root tone="warning" data-testid="e2ee-recovery-passkey-unavailable">
          <Alert.Description>{t('e2ee.recovery.passkeyOnlyBackupUnavailable')}</Alert.Description>
          {replacement && availableReplaceMethods.length > 0 && (
            <Alert.Actions>
              <Button
                size="small"
                variant="secondary"
                disabled={busy}
                onClick={() => openReplaceDialog(false)}
              >
                {t('e2ee.recovery.switchReplaceSubmit')}
              </Button>
            </Alert.Actions>
          )}
        </Alert.Root>
      )}
      {restoreOnly &&
        canRestore &&
        !restoreRows &&
        passkeyKnown &&
        !passkey &&
        hasPasskey !== false &&
        methodRows.length === 0 && <p>{t('e2ee.recovery.passkeyOnlyElsewhere')}</p>}
      {methodRows.length > 0 && (
        <CompactSection
          title={t('e2ee.recovery.ways.title')}
          description={t('e2ee.recovery.ways.help')}
          boxed
        >
          {methodRows}
        </CompactSection>
      )}
      {pending.length > 0 && (
        <Alert.Root tone="warning">
          <Alert.Description>
            {pending.map((row) => (
              <span key={row.entryId} {...stylex.props(styles.actions)}>
                {t('e2ee.recovery.passkeyRemoveUnfinished', { name: row.label })}
                <Button
                  size="small"
                  variant="secondary"
                  disabled={busy}
                  onClick={() =>
                    triggerWithUnlock((unlockMethod, options) =>
                      removePasskey(row.entryId, unlockMethod, options)
                    )
                  }
                >
                  {t('e2ee.recovery.passkeyRemoveRetry')}
                </Button>
              </span>
            ))}
          </Alert.Description>
        </Alert.Root>
      )}
      {passkeys !== undefined && (
        <CompactSection title={t('e2ee.recovery.passkeys')} boxed>
          {passkeys.length === 0 ? (
            <CompactRow label={t('e2ee.recovery.passkeyNone')} />
          ) : (
            passkeys.map((row) => (
              <CompactRow key={row.entryId} label={row.label}>
                <Button
                  size="small"
                  variant="secondary"
                  tone="destructive"
                  disabled={busy}
                  onClick={() => setRemoving(row)}
                >
                  {t('e2ee.recovery.passkeyRemove')}
                </Button>
              </CompactRow>
            ))
          )}
        </CompactSection>
      )}
      {!restoreOnly && others.length > 0 && (
        <CompactSection
          title={t(here ? 'e2ee.recovery.others.title' : 'e2ee.recovery.others.allTitle')}
          boxed
        >
          <Collapsible.Root open={othersOpen} onOpenChange={setOthersOpen}>
            <Collapsible.Trigger
              render={
                <button
                  type="button"
                  data-testid="e2ee-recovery-others"
                  {...stylex.props(
                    styles.drawerTrigger,
                    settingsSurface.pressableLine,
                    settingsSurface.linkRow
                  )}
                />
              }
            >
              <span {...stylex.props(styles.drawerTriggerTitle)}>
                {BACKUP_STATES.map((state) => ({
                  state,
                  count: others.filter((row) => row.state === state).length,
                }))
                  .filter(({ count }) => count > 0)
                  .map(({ state, count }) => t(`e2ee.recovery.others.${state}`, { count }))
                  .join(' · ')}
              </span>
              <ChevronDown
                size={14}
                aria-hidden="true"
                {...stylex.props(styles.chevron, othersOpen && styles.chevronOpen)}
              />
            </Collapsible.Trigger>
            <Collapsible.Panel>
              {others.map((row) => (
                <div
                  key={row.id}
                  data-recovery-workspace={row.id}
                  {...stylex.props(settingsSurface.lineRuled, styles.workspaceRow)}
                >
                  <div {...stylex.props(styles.workspaceInfo)}>
                    <p {...stylex.props(styles.workspaceName)}>{row.name}</p>
                    {backupStatus(row.state)}
                  </div>
                  {row.ready && canUnlockOnDevice
                    ? backupButtons(row.id, [row], t('e2ee.recovery.backup'), 'secondary')
                    : mode === 'ready' &&
                      row.state !== 'done' &&
                      onOpenOtherWorkspace && (
                        <Button
                          size="small"
                          variant="ghost"
                          aria-label={t('e2ee.recovery.others.openNamed', { name: row.name })}
                          onClick={() => onOpenOtherWorkspace(row.id)}
                        >
                          {t('e2ee.recovery.others.open')}
                        </Button>
                      )}
                </div>
              ))}
              {unfinishedOthers.length > 1 && canUnlockOnDevice && (
                <div {...stylex.props(settingsSurface.lineRuled, styles.backupAll)}>
                  {backupButtons(
                    'all',
                    unfinishedOthers,
                    t('e2ee.recovery.backupAll'),
                    here?.ready || here?.revoked || restoreLeads ? 'secondary' : 'primary'
                  )}
                </div>
              )}
            </Collapsible.Panel>
          </Collapsible.Root>
        </CompactSection>
      )}
      {plan?.replacing &&
        !replacement && (
          // This host cannot continue it; the device that started it finishes or abandons it.
          <Alert.Root tone="warning">
            <Alert.Description aria-live="polite">
              {t('e2ee.recovery.replacingOtherDevice')}
            </Alert.Description>
          </Alert.Root>
        )}
      {!restoreOnly && plan?.replacing && replacement && (
        <Alert.Root tone="warning">
          <Alert.Description aria-live="polite">
            {isShellReplacing
              ? t('e2ee.recovery.replacingShell')
              : !canContinueReplacing
                ? t('e2ee.recovery.passkeyOnlyElsewhere')
                : t('e2ee.recovery.replacing')}
          </Alert.Description>
          <Alert.Actions>
            {canContinueReplacing && (
              <Button disabled={busy} onClick={() => setDialog('continue')}>
                {t('e2ee.recovery.replaceContinue')}
              </Button>
            )}
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const abandoned = await replacement.abandon();
                  if (abandoned.outcome === 'Pending') {
                    const workspace = resolvePendingWorkspace(abandoned.workspace);
                    return {
                      kind: 'replacePending',
                      ...(workspace ? { workspace } : {}),
                      ...(abandoned.step ? { step: abandoned.step } : {}),
                    };
                  }
                  return {
                    kind: 'notice',
                    // A vault that never saved a recovery method had no access to cut off.
                    key:
                      abandoned.unconfirmed && !isShellReplacing
                        ? 'e2ee.recovery.replaceAbandonedUnconfirmed'
                        : 'e2ee.recovery.replaceAbandoned',
                  };
                })
              }
            >
              {t('e2ee.recovery.replaceAbandon')}
            </Button>
          </Alert.Actions>
        </Alert.Root>
      )}
      {events.length > 0 && (
        <CompactSection title={t('e2ee.recovery.securityEvents')} boxed>
          {events.slice(0, 5).map((event) => (
            <CompactRow
              key={event.id}
              label={
                event.kind === 'personal_device_recovered'
                  ? t('e2ee.recovery.eventRecovered', {
                      time: new Date(event.occurredAt).toLocaleString(),
                    })
                  : event.kind === 'vault_replacement_finished'
                    ? t('e2ee.recovery.eventReplaced', {
                        time: new Date(event.occurredAt).toLocaleString(),
                      })
                    : t('e2ee.recovery.eventReplacing', {
                        time: new Date(event.occurredAt).toLocaleString(),
                      })
              }
            />
          ))}
          {!restoreOnly && replacement && mode === 'ready' && (
            <CompactRow label={t('e2ee.recovery.eventNotMeHelp')}>
              <Button
                size="small"
                variant="secondary"
                tone="destructive"
                disabled={busy}
                onClick={() => openReplaceDialog(true)}
              >
                {t('e2ee.recovery.eventNotMe')}
              </Button>
            </CompactRow>
          )}
        </CompactSection>
      )}
      <AlertDialog.Root
        open={removing !== undefined}
        onOpenChange={(open) => {
          if (!open) setRemoving(undefined);
        }}
      >
        <AlertDialog.Content>
          <AlertDialog.Header>
            <AlertDialog.Title>
              {t('e2ee.recovery.passkeyRemoveTitle', { name: removing?.label ?? '' })}
            </AlertDialog.Title>
            <AlertDialog.Description>
              {t('e2ee.recovery.passkeyRemoveBody')}
            </AlertDialog.Description>
          </AlertDialog.Header>
          <AlertDialog.Footer>
            <AlertDialog.Cancel>{t('common.cancel')}</AlertDialog.Cancel>
            <Button
              variant="destructive"
              disabled={busy}
              onClick={() => {
                const entryId = removing?.entryId ?? '';
                setRemoving(undefined);
                triggerWithUnlock((unlockMethod, options) =>
                  removePasskey(entryId, unlockMethod, options)
                );
              }}
            >
              {t('e2ee.recovery.passkeyRemove')}
            </Button>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog.Root>
      <AlertDialog.Root
        open={removingPassword}
        onOpenChange={(open) => {
          if (!open) setRemovingPassword(false);
        }}
      >
        <AlertDialog.Content>
          <AlertDialog.Header>
            <AlertDialog.Title>{t('e2ee.recovery.passwordRemoveTitle')}</AlertDialog.Title>
            <AlertDialog.Description>
              {t('e2ee.recovery.passwordRemoveBody')}
            </AlertDialog.Description>
          </AlertDialog.Header>
          <AlertDialog.Footer>
            <AlertDialog.Cancel>{t('common.cancel')}</AlertDialog.Cancel>
            <Button
              variant="destructive"
              disabled={busy}
              onClick={() => {
                setRemovingPassword(false);
                if (!removePassword) return;
                const removalUnlock: RecoveryUnlockMethod =
                  passkey && hasPasskey === true ? 'passkey' : hasFile ? 'file' : 'password';
                triggerWithUnlock(async (unlockMethod, options) => {
                  const removed = await removePassword(unlockMethod ?? 'passkey', options);
                  if (removed.outcome === 'cancelled') return undefined;
                  return {
                    kind: 'notice',
                    key:
                      removed.outcome === 'removed'
                        ? 'e2ee.recovery.passwordRemoved'
                        : 'e2ee.recovery.passwordRemoveIncomplete',
                  };
                }, removalUnlock);
              }}
            >
              {t('e2ee.recovery.passwordRemove')}
            </Button>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog.Root>
      <AlertDialog.Root
        open={naming !== undefined}
        onOpenChange={(open) => {
          if (!open) setNaming(undefined);
        }}
      >
        <AlertDialog.Content>
          <AlertDialog.Header>
            <AlertDialog.Title>
              {t(
                naming?.mode === 'create'
                  ? 'e2ee.recovery.passkeyNameTitle'
                  : 'e2ee.recovery.passkeyAddNew'
              )}
            </AlertDialog.Title>
            <AlertDialog.Description>
              {t(
                naming?.mode === 'create'
                  ? 'e2ee.recovery.passkeyNameHelp'
                  : 'e2ee.recovery.passkeyAddHelp'
              )}
            </AlertDialog.Description>
          </AlertDialog.Header>
          <Input
            aria-label={t('e2ee.recovery.passkeyNameLabel')}
            value={naming?.label ?? ''}
            maxLength={64}
            onChange={(event) =>
              setNaming((prev) => (prev ? { ...prev, label: event.target.value } : prev))
            }
          />
          <p data-testid="e2ee-passkey-prompts" {...stylex.props(styles.promptNote)}>
            {t(
              naming?.mode === 'create'
                ? 'e2ee.recovery.passkeyPromptsCreate'
                : 'e2ee.recovery.passkeyPromptsAdd'
            )}
          </p>
          <AlertDialog.Footer>
            <AlertDialog.Cancel>{t('common.cancel')}</AlertDialog.Cancel>
            <Button
              disabled={busy || !naming?.label.trim()}
              onClick={() => {
                const target = naming;
                setNaming(undefined);
                if (!target) return;
                if (target.mode === 'create') {
                  createPasskey(target);
                  return;
                }
                triggerWithUnlock((unlockMethod, options) =>
                  runAddPasskeyAction(target.label, unlockMethod, options)
                );
              }}
            >
              {naming?.mode === 'create'
                ? t('e2ee.recovery.createWithPasskey')
                : t('e2ee.recovery.passkeyAddNew')}
            </Button>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog.Root>
      <AlertDialog.Root
        open={passkeyFallback !== undefined}
        onOpenChange={(open) => {
          if (!open) setPasskeyFallback(undefined);
        }}
      >
        <AlertDialog.Content>
          <AlertDialog.Header>
            <AlertDialog.Title>{t('e2ee.recovery.passkeyNotConfigured')}</AlertDialog.Title>
            <AlertDialog.Description>{t('e2ee.recovery.passkeyPhoneHelp')}</AlertDialog.Description>
          </AlertDialog.Header>
          <div {...stylex.props(styles.dialogFields)}>
            {createWithPassword && (
              <Button
                onClick={() => {
                  setPasskeyFallback(undefined);
                  openPasswordDialog('create', passkeyFallback?.backupWorkspaceId);
                }}
              >
                {t('e2ee.recovery.createWithPassword')}
              </Button>
            )}
            <Button
              variant="secondary"
              onClick={() => {
                if (!passkeyFallback) return;
                setPasskeyFallback(undefined);
                createPasskey(passkeyFallback, { allowOtherDevice: true });
              }}
            >
              {t('e2ee.recovery.passkeyPhone')}
            </Button>
            {create && (
              <Button
                variant="secondary"
                onClick={() => {
                  setPasskeyFallback(undefined);
                  createFile(passkeyFallback?.backupWorkspaceId);
                }}
              >
                {t('e2ee.recovery.create')}
              </Button>
            )}
          </div>
          <AlertDialog.Footer>
            <AlertDialog.Cancel>{t('common.cancel')}</AlertDialog.Cancel>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog.Root>
      <AlertDialog.Root
        open={passwordDialog !== undefined}
        onOpenChange={(open) => {
          if (!open) closePasswordDialog();
        }}
      >
        <AlertDialog.Content>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (!canSubmitPasswordDialog) return;
              const action = passwordDialog;
              const chosen = nextPassword;
              const current = currentPassword;
              if (action === 'create') {
                if (!createWithPassword) return;
                const backupTarget = passwordDialogBackupId;
                let vaultCreated = false;
                void run(
                  () =>
                    createAndOptionallyBackUp(
                      () => createWithPassword(chosen),
                      'password',
                      backupTarget,
                      { password: chosen },
                      () => {
                        vaultCreated = true;
                      }
                    ),
                  'password',
                  { keepDialogOnError: true }
                ).then((ok) => {
                  if (ok || vaultCreated) closePasswordDialog();
                });
                return;
              }
              if (!setPassword) return;
              if (action === 'change') {
                const promise =
                  passkey && hasPasskey === true
                    ? runSetPasswordAction(chosen, 'passkey')
                    : runSetPasswordAction(chosen, 'password', current);
                void promise.then((ok) => {
                  if (ok) closePasswordDialog();
                });
                return;
              }
              const setUnlock: RecoveryUnlockMethod = preferredUnlock ?? 'file';
              void runSetPasswordAction(chosen, setUnlock).then((ok) => {
                if (ok) closePasswordDialog();
              });
            }}
          >
            <AlertDialog.Header>
              <AlertDialog.Title>
                {passwordDialog === 'create'
                  ? t('e2ee.recovery.passwordCreateTitle')
                  : passwordDialog === 'change'
                    ? t('e2ee.recovery.passwordChangeTitle')
                    : t('e2ee.recovery.passwordSetTitle')}
              </AlertDialog.Title>
              <AlertDialog.Description>
                {passwordDialog === 'create'
                  ? t('e2ee.recovery.passwordCreateHelp')
                  : passwordDialog === 'change'
                    ? t('e2ee.recovery.passwordChangeHelp')
                    : t('e2ee.recovery.passwordSetHelp')}
              </AlertDialog.Description>
            </AlertDialog.Header>
            <div {...stylex.props(styles.dialogFields)}>
              {changeNeedsCurrentPassword && (
                <Field.Root>
                  <Field.Label>{t('e2ee.recovery.passwordCurrentLabel')}</Field.Label>
                  <PasswordInput
                    autoComplete="current-password"
                    data-testid="e2ee-recovery-current-password"
                    aria-label={t('e2ee.recovery.passwordCurrentLabel')}
                    placeholder={t('e2ee.recovery.passwordCurrentLabel')}
                    labels={passwordLabels}
                    disabled={busy}
                    value={currentPassword}
                    onChange={(event) => setCurrentPassword(event.target.value)}
                  />
                </Field.Root>
              )}
              <Field.Root>
                <Field.Label>{t('e2ee.recovery.passwordLabel')}</Field.Label>
                <PasswordInput
                  autoComplete="new-password"
                  data-testid="e2ee-recovery-new-password"
                  aria-label={t('e2ee.recovery.passwordLabel')}
                  placeholder={t('e2ee.recovery.passwordPlaceholder')}
                  labels={passwordLabels}
                  disabled={busy}
                  value={nextPassword}
                  onChange={(event) => setNextPassword(event.target.value)}
                />
                <Field.Description>{t('e2ee.recovery.passwordLengthHint')}</Field.Description>
              </Field.Root>
              <Field.Root invalid={passwordMismatch}>
                <Field.Label>{t('e2ee.recovery.passwordConfirmLabel')}</Field.Label>
                <PasswordInput
                  autoComplete="new-password"
                  data-testid="e2ee-recovery-confirm-password"
                  aria-label={t('e2ee.recovery.passwordConfirmLabel')}
                  placeholder={t('e2ee.recovery.passwordConfirmPlaceholder')}
                  labels={passwordLabels}
                  disabled={busy}
                  value={confirmPassword}
                  onChange={(event) => setConfirmPassword(event.target.value)}
                />
                {passwordMismatch && (
                  <Field.Error>{t('e2ee.recovery.passwordMismatch')}</Field.Error>
                )}
              </Field.Root>
              {dialogError && (
                <Alert.Root tone="danger">
                  <Alert.Description>{t(dialogError)}</Alert.Description>
                </Alert.Root>
              )}
            </div>
            <AlertDialog.Footer>
              <AlertDialog.Cancel type="button">{t('common.cancel')}</AlertDialog.Cancel>
              {changeNeedsCurrentPassword && hasFile && setPassword && (
                <Button
                  type="button"
                  variant="secondary"
                  disabled={
                    busy ||
                    !validRecoveryPasswordInput(nextPassword) ||
                    nextPassword !== confirmPassword
                  }
                  onClick={() => {
                    const chosen = nextPassword;
                    void runSetPasswordAction(chosen, 'file').then((ok) => {
                      if (ok) closePasswordDialog();
                    });
                  }}
                >
                  {t('e2ee.recovery.passwordResetWithFile')}
                </Button>
              )}
              <Button type="submit" disabled={!canSubmitPasswordDialog}>
                {busy && <Spinner size="small" />}
                {passwordDialog === 'create'
                  ? t('e2ee.recovery.createWithPassword')
                  : passwordDialog === 'change'
                    ? t('e2ee.recovery.passwordChange')
                    : t('e2ee.recovery.passwordSet')}
              </Button>
            </AlertDialog.Footer>
          </form>
        </AlertDialog.Content>
      </AlertDialog.Root>
      <AlertDialog.Root
        open={unlockPrompt !== undefined}
        onOpenChange={(open) => {
          if (!open) closeUnlockPrompt();
        }}
      >
        <AlertDialog.Content>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (busy || !validRecoveryPasswordInput(unlockPassword) || !unlockPrompt) return;
              const pendingAction = unlockPrompt;
              const entered = unlockPassword;
              void run(() => pendingAction.run(entered), 'password', {
                keepDialogOnError: true,
              }).then((ok) => {
                if (ok) closeUnlockPrompt();
              });
            }}
          >
            <AlertDialog.Header>
              <AlertDialog.Title>{t('e2ee.recovery.passwordUnlockTitle')}</AlertDialog.Title>
              <AlertDialog.Description>
                {t('e2ee.recovery.passwordUnlockHelp')}
              </AlertDialog.Description>
            </AlertDialog.Header>
            <div {...stylex.props(styles.dialogFields)}>
              <Field.Root>
                <Field.Label>{t('e2ee.recovery.passwordLabel')}</Field.Label>
                <PasswordInput
                  autoComplete="current-password"
                  data-testid="e2ee-recovery-unlock-password"
                  aria-label={t('e2ee.recovery.passwordLabel')}
                  placeholder={t('e2ee.recovery.passwordPlaceholder')}
                  labels={passwordLabels}
                  disabled={busy}
                  value={unlockPassword}
                  onChange={(event) => setUnlockPassword(event.target.value)}
                />
                <Field.Description>{t('e2ee.recovery.passwordLengthHint')}</Field.Description>
              </Field.Root>
              {dialogError && (
                <Alert.Root tone="danger">
                  <Alert.Description>{t(dialogError)}</Alert.Description>
                </Alert.Root>
              )}
            </div>
            <AlertDialog.Footer>
              <AlertDialog.Cancel type="button">{t('common.cancel')}</AlertDialog.Cancel>
              <Button type="submit" disabled={busy || !validRecoveryPasswordInput(unlockPassword)}>
                {busy && <Spinner size="small" />}
                {t('e2ee.lostAll.continue')}
              </Button>
            </AlertDialog.Footer>
          </form>
        </AlertDialog.Content>
      </AlertDialog.Root>
      <AlertDialog.Root
        open={dialog !== undefined}
        onOpenChange={(open) => {
          if (!open) setDialog(undefined);
        }}
      >
        <AlertDialog.Content>
          <AlertDialog.Header>
            <AlertDialog.Title>
              {dialog === 'continue'
                ? t('e2ee.recovery.replaceRevokeTitle')
                : t('e2ee.recovery.replaceTitle')}
            </AlertDialog.Title>
            <AlertDialog.Description>
              {/* Separate lines, not a joining space: Chinese takes no space between sentences. */}
              <span {...stylex.props(styles.line)}>
                {dialog === 'continue'
                  ? t('e2ee.recovery.replaceContinueBody')
                  : t('e2ee.recovery.replaceBody')}
              </span>
              <span {...stylex.props(styles.line)}>{t('e2ee.recovery.replaceOldFile')}</span>
            </AlertDialog.Description>
          </AlertDialog.Header>
          {!!plan?.uncovered.length && (
            <div {...stylex.props(styles.body)}>
              <p>{t('e2ee.recovery.replaceUncovered')}</p>
              <ul>
                {plan.uncovered.map((workspace) => (
                  <li key={workspace.id}>{workspace.name}</li>
                ))}
              </ul>
            </div>
          )}
          <AlertDialog.Footer>
            <AlertDialog.Cancel>{t('common.cancel')}</AlertDialog.Cancel>
            {dialog === 'continue' && (
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() => {
                  setDialog(undefined);
                  if (replacement) triggerContinueReplacement(replacement, true);
                }}
              >
                {t('e2ee.recovery.replaceRevokeFirst')}
              </Button>
            )}
            <Button
              variant="destructive"
              disabled={busy}
              onClick={() => {
                const step = dialog;
                setDialog(undefined);
                if (!replacement) return;
                if (step === 'continue') {
                  triggerContinueReplacement(replacement, false);
                  return;
                }
                void run(async () => {
                  const begun = await replacement.begin();
                  return begun.outcome === 'begun'
                    ? { kind: 'notice', key: 'e2ee.recovery.replaceBegun' }
                    : undefined;
                });
              }}
            >
              {dialog === 'continue'
                ? t('e2ee.recovery.replaceFinish')
                : t('e2ee.recovery.replaceSave')}
            </Button>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog.Root>
      <RecoverySwitchAddDialog
        open={switchAdd !== undefined}
        targetMethod={switchAdd?.method ?? null}
        canAdd={
          switchAdd?.replaceOnly
            ? false
            : switchAdd?.method === 'file'
              ? Boolean(saveFile)
              : switchAdd?.method === 'password'
                ? Boolean(setPassword)
                : true
        }
        replaceOnly={switchAdd?.replaceOnly === true}
        compromised={switchAdd?.compromised === true}
        availableMethods={switchAdd?.availableMethods}
        onMethodChange={(nextMethod) => {
          setDialogError(null);
          if (nextMethod === 'passkey') {
            const ticket = operation.current;
            void port.passkeyDefaultLabel().then(
              (label) => {
                if (operation.current === ticket)
                  setSwitchAdd((prev) =>
                    prev ? { ...prev, method: 'passkey', defaultPasskeyLabel: label } : prev
                  );
              },
              () => {
                if (operation.current === ticket)
                  setSwitchAdd((prev) =>
                    prev ? { ...prev, method: 'passkey', defaultPasskeyLabel: '' } : prev
                  );
              }
            );
            return;
          }
          setSwitchAdd((prev) => (prev ? { ...prev, method: nextMethod } : prev));
        }}
        defaultChoice={
          ((plan?.uncovered.length ?? 0) === 0 && hasFile && !activePasskey && !hasPassword
            ? 'replace'
            : 'add') as SwitchAddChoice
        }
        recommendReplace={
          (plan?.uncovered.length ?? 0) === 0 && hasFile && !activePasskey && !hasPassword
        }
        requiresFileToAdd={hasFile && !activePasskey && !hasPassword}
        uncoveredWorkspaces={plan?.uncovered ?? []}
        defaultPasskeyLabel={switchAdd?.defaultPasskeyLabel ?? ''}
        busy={busy}
        errorKey={dialogError}
        onClose={closeSwitchAddDialog}
        onSubmit={({ choice, method, password, label }) => {
          if (choice === 'replace') {
            if (!replacement) return false;
            const compromised = switchAdd?.compromised === true;
            return run(
              async () => {
                const replaced = await replacement.replace({
                  method,
                  compromised,
                  ...(password !== undefined ? { password } : {}),
                  ...(label !== undefined ? { label } : {}),
                });
                return settleReplacementOutcome(replaced, method === 'file' ? Date.now() : null);
              },
              method,
              { keepDialogOnError: true }
            ).then((ok) => {
              if (ok) closeSwitchAddDialog();
              return ok;
            });
          }
          if (method === 'password') {
            if (!setPassword || !password) return false;
            const setUnlock: RecoveryUnlockMethod = preferredUnlock ?? 'file';
            return runSetPasswordAction(password, setUnlock).then((ok) => {
              if (ok) closeSwitchAddDialog();
              return ok;
            });
          }
          closeSwitchAddDialog();
          if (method === 'passkey' && label) {
            triggerWithUnlock((unlockMethod, options) =>
              runAddPasskeyAction(label, unlockMethod, options)
            );
            return true;
          }
          if (method === 'file' && saveFile) {
            triggerWithUnlock(runSaveFileAction);
          }
          return true;
        }}
      />
    </div>
  );
}
