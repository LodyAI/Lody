import { useFoldAwareSheetHeight } from './use-vertical-division';
import { useKeyboardAwareSheet } from '@/hooks/use-keyboard-aware-scroll-into-view';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import { X } from 'lucide-react';
import { useAtomValue } from 'jotai';
import { cloudOperations } from '@/lib/cloud-api-operations';
import * as stylex from '@stylexjs/stylex';
import { useCloudQuery, usePlatform, usePlatformSession } from '@lody/platform/react';
import { e2eeWorkspaceCreationFeatureEnabledAtom } from '@/atoms/settings';
import { useE2eeAccountId } from '@/lib/e2ee-account';
import {
  createPreparedE2eeWorkspace,
  deleteSavedE2eeCreation,
  E2eeCreationDeleteError,
  e2eeCreateRefusalMessageKey,
  e2eeCreateRefusalReasonKey,
  e2eeCreationAvailability,
  e2eeCreationErrorCode,
  isE2eeCreationNotEnabled,
  keepSameRequestLists,
  reconcilePendingE2eeWorkspaces,
  type PendingE2eeRequestLists,
} from '../../lib/create-e2ee-workspace';
import { isLocalStorageFailure, localStorageFailureKey } from '../../lib/e2ee-actionable-failure';
import {
  clearPendingE2eeWorkspace,
  isPendingE2eeCreationStorageKey,
  listPendingE2eeWorkspacesByArchive,
  savePendingE2eeWorkspace,
  setPendingE2eeWorkspaceArchived,
  type PendingE2eeWorkspace,
} from '@/lib/e2ee-workspace-storage';
import { isE2eeActionTimeoutError } from '../../providers/cloud-e2ee-workspaces';
import { E2eeWorkspaceCreationOption } from '@/components/pages/e2ee-workspace-creation-option';
import { E2eeSavedCreationRequests } from '@/components/e2ee/e2ee-saved-creation-requests';
import { isWebAssemblyCryptoAvailable } from '@lody/e2ee-core/protocol';
import { isElectronRenderer } from '@/lib/electron';
import { isWasmUnavailableError } from '@/lib/e2ee-control-failure';

import { Drawer, DrawerClose, DrawerContent, DrawerDescription, DrawerTitle } from '@/ui/drawer';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Field as UiField } from '@lody/ui/field';
import { field } from '@lody/ui/field/field.tokens.stylex';
import { Alert } from '@lody/ui/alert';
import { useOrganization } from '../../hooks/useOrganization';
import { useWorkspaceSlugField } from '../../hooks/useWorkspaceSlugField';
import { useAuthenticatedConvex } from '@/hooks/use-authenticated-convex';
import { useStableSession } from '@/hooks/useStableSession';
import { themeColors } from '../../style/theme-colors.stylex';
import { themeFontWeight, themeSpace, themeRadius } from '../../style/theme-scale.stylex';
import { sheetSurface } from './sheet-surface';

export type MobileCreateWorkspaceSheetProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Fired with the new workspace's slug after a successful create.
     Caller is expected to navigate the user into the new workspace.
     `workspaceId` is present for an encrypted create so the caller can open
     its device/ledger control page instead of an ordinary chat route. */
  onCreated?: (slug: string) => void;
};

/** Tailwind's `transition-colors`: colour properties only, 150ms, standard ease. */
const TRANSITION_COLORS = {
  transitionProperty: 'color, background-color, border-color, text-decoration-color, fill, stroke',
  transitionDuration: '150ms',
  transitionTimingFunction: 'cubic-bezier(0.4, 0, 0.2, 1)',
} as const;

const styles = stylex.create({
  encryptedOption: {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: '16px',
    borderRadius: themeRadius.xl,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: 'color-mix(in oklab, hsl(var(--border) / 1) 60%, transparent)',
    padding: '12px',
  },
  encryptedText: {
    minWidth: 0,
    ':is(*) > :not(:last-child)': { marginBlockStart: 0, marginBlockEnd: '4px' },
  },
  encryptedLabel: { fontSize: '0.78rem', fontWeight: 500 },
  encryptedHint: { fontSize: '0.72rem', lineHeight: 1.375, color: themeColors.mutedForeground },

  formAlert: { flexShrink: 0, paddingInline: '16px', paddingBottom: '12px' },
  sheet: {
    height: 'auto',
    maxHeight: '92dvh',
    bottom: 'var(--native-keyboard-height,0px)',
  },
  fieldSpacing: {
    ':is(*) > :not(:last-child)': {
      'margin-block-start': 0,
      'margin-block-end': 'calc(var(--spacing) * 1.5)',
    },
  },

  fieldLabel: {
    [field.labelSize]: '0.78rem',
    [field.labelWeight]: 'var(--font-weight-medium)',
  },
  /** The sheet's description, under the header. */
  description: {
    whiteSpace: 'pre-line',
    textAlign: 'center',
    paddingInline: themeSpace[4],
    paddingBottom: themeSpace[3],
    color: themeColors.mutedForeground,
  },
  /** The sheet's body. */
  body: {
    minHeight: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    overflowY: 'auto',
    paddingInline: themeSpace[4],
    paddingBottom: themeSpace[2],
  },
  /** The form's fields, set apart from each other. */
  fields: {
    display: 'flex',
    flexDirection: 'column',
    gap: themeSpace[4],
    // The scroller clips at its edge, and a card's hairline is drawn outside its box.
    paddingTop: '1px',
  },
  /** The slug row: its label, and the action that restores the suggestion. */
  slugHead: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  /** The action that restores the suggested slug. */
  slugReset: {
    fontSize: '0.72rem',
    fontWeight: themeFontWeight.medium,
    color: { default: themeColors.mutedForeground, ':hover': themeColors.foreground },
    scale: { default: null, ':active': '0.97' },
    ...TRANSITION_COLORS,
  },
  /** The slug's hint line. */
  slugHint: {
    fontSize: '0.72rem',
  },
  slugHintError: { color: themeColors.destructive },
  slugHintChecking: { color: themeColors.mutedForeground },
  slugHintAvailable: { color: themeColors.primary },
  slugBorderError: { borderColor: 'hsl(var(--destructive) / 1)' },
  action: { flexGrow: 1, flexShrink: 1, flexBasis: '0%' },
});

/**
 * Bottom-sheet workspace creation form on mobile. Replaces the old
 * "navigate to /settings/account" behavior the workspace switcher
 * used to fall through to — settings was a wrong destination both
 * functionally (you go there to manage existing workspaces, not
 * create new ones) and visually (a full screen swap for what's
 * really just a 2-field form).
 *
 * Structure mirrors the rest of the mobile bottom-sheet family
 * (`mobile-new-chat-sheet`, `mobile-workspace-switcher-sheet`,
 * `mobile-filter-drawer`):
 *   - vaul `Drawer` with `rounded-t-2xl border-border/60`
 *   - Centered title + close button on the right
 *   - The shared keyboard-aware sheet contract lifts and scrolls the form
 *   - Safe-area aware footer
 *   - Single shared validation hook (`useWorkspaceSlugField`) so
 *     the slug rules / availability check match the desktop dialog
 */
function readPendingRequestLists(accountId: string | null): PendingE2eeRequestLists {
  if (!accountId) return { active: [], archived: [] };
  try {
    return listPendingE2eeWorkspacesByArchive(localStorage, accountId);
  } catch {
    return { active: [], archived: [] };
  }
}

export function MobileCreateWorkspaceSheet({
  open,
  onOpenChange,
  onCreated,
}: MobileCreateWorkspaceSheetProps) {
  const { t, i18n } = useTranslation();
  const keyboard = useKeyboardAwareSheet({ chromeHeight: '9rem' });
  const maxHeight = useFoldAwareSheetHeight(92, true);
  const { createOrganization, deleteOrganization } = useOrganization();
  const platform = usePlatform();
  const accountConfirmed = usePlatformSession().status === 'authenticated';
  const sessionCheckFailed = Boolean(useStableSession().error);
  const { isAuthenticated: isConvexAuthenticated } = useAuthenticatedConvex();
  const creationEnabled = useAtomValue(e2eeWorkspaceCreationFeatureEnabledAtom);
  const accountId = useE2eeAccountId(open);
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [encrypted, setEncrypted] = useState(false);
  const submitInFlight = useRef(false);
  const userEditedFormRef = useRef(false);
  const lastSubmittedIntentRef = useRef<PendingE2eeWorkspace | null>(null);
  const [pendingLists, setPendingLists] = useState<PendingE2eeRequestLists>(() =>
    readPendingRequestLists(accountId)
  );
  const [resumingRequestId, setResumingRequestId] = useState<string | null>(null);
  const [deletingRequestId, setDeletingRequestId] = useState<string | null>(null);
  const [savedRequestError, setSavedRequestError] = useState<string | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const accountRef = useRef(accountId);
  accountRef.current = accountId;
  const refreshPendingLists = useCallback(() => {
    setPendingLists((previous) =>
      keepSameRequestLists(previous, readPendingRequestLists(accountId))
    );
  }, [accountId]);
  const creationAvailability = useCloudQuery(
    cloudOperations.billing.getWorkspaceCreationAvailability
  );
  const creationAvailable = creationAvailability?.canCreateFree === true;
  const creationBlocked = creationAvailability?.canCreateFree === false;
  const encryptionSupported = Boolean(platform.e2eeWorkspaces?.prepareCreation);
  const { slug, setSlug, resetSlug, canReset, isChecking, isAvailable, error } =
    useWorkspaceSlugField(name);
  const onCreatedRef = useRef(onCreated);
  onCreatedRef.current = onCreated;
  const handleClose = (next: boolean) => {
    onOpenChange(next);
    if (!next) {
      /* Reset on close so reopening starts fresh — otherwise the
         previously-typed name would still be there. The slug field's
         own reset is wired separately so it follows the name. */
      setName('');
      setEncrypted(false);
      setCreateError(null);
      setSavedRequestError(null);
      setResumingRequestId(null);
      setDeletingRequestId(null);
      userEditedFormRef.current = false;
      lastSubmittedIntentRef.current = null;
      resetSlug();
    }
  };
  const openRef = useRef(open);
  openRef.current = open;
  const handleCloseRef = useRef(handleClose);
  handleCloseRef.current = handleClose;

  useEffect(() => {
    refreshPendingLists();
    if (!open || !accountId || typeof window === 'undefined') return undefined;
    const onStorage = (event: StorageEvent) => {
      if (isPendingE2eeCreationStorageKey(event.key)) refreshPendingLists();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [open, accountId, refreshPendingLists]);

  useEffect(() => {
    const port = platform.e2eeWorkspaces;
    if (
      !open ||
      !accountId ||
      !accountConfirmed ||
      !isConvexAuthenticated ||
      !port?.prepareCreation
    )
      return undefined;
    const submitted = lastSubmittedIntentRef.current;
    const activeRequests = readPendingRequestLists(accountId).active;
    const matchedSubmitted =
      submitted && submitted.accountId === accountId
        ? activeRequests.find((item) => item.requestId === submitted.requestId)
        : undefined;
    const shouldAutoReconcile =
      !userEditedFormRef.current &&
      (Boolean(matchedSubmitted) || (creationEnabled && activeRequests.length > 0));
    if (!shouldAutoReconcile) return undefined;
    let active = true;
    const isStillCurrent = () =>
      active &&
      accountRef.current === accountId &&
      !submitInFlight.current &&
      !userEditedFormRef.current &&
      (Boolean(matchedSubmitted) || creationEnabled);
    const task = matchedSubmitted
      ? createPreparedE2eeWorkspace(port, localStorage, matchedSubmitted).catch((err: unknown) => {
          if (err instanceof Error && err.message === 'e2ee_creation_cancelled') return null;
          return null;
        })
      : reconcilePendingE2eeWorkspaces(port, localStorage, accountId, isStillCurrent);
    void task.then((created) => {
      refreshPendingLists();
      if (!created || !isStillCurrent()) return;
      lastSubmittedIntentRef.current = null;
      handleCloseRef.current(false);
      onCreatedRef.current?.(created.slug);
    });
    return () => {
      active = false;
    };
  }, [
    accountId,
    accountConfirmed,
    creationEnabled,
    sessionCheckFailed,
    isConvexAuthenticated,
    open,
    platform.e2eeWorkspaces,
    refreshPendingLists,
  ]);

  const trimmedName = name.trim();
  const hasSavedRequests = pendingLists.active.length > 0 || pendingLists.archived.length > 0;
  const matchingPending =
    [...pendingLists.active, ...pendingLists.archived].find(
      (item) => item.name === trimmedName && item.slug === slug
    ) ?? null;
  const resumableMatchingPending = encrypted ? matchingPending : null;
  const e2eeAvailability = e2eeCreationAvailability(resumableMatchingPending, creationAvailability);
  const effectiveCreationAvailable = creationAvailable || Boolean(resumableMatchingPending);
  const effectiveCreationBlocked =
    creationBlocked && !resumableMatchingPending && !hasSavedRequests;
  const wasmUnavailable = !isElectronRenderer() && !isWebAssemblyCryptoAvailable();
  const effectiveSlugError = e2eeAvailability.slugCheckApplies
    ? error
    : error === 'unavailable'
      ? null
      : error;
  const slugReady = !e2eeAvailability.slugCheckApplies
    ? !!slug && !effectiveSlugError
    : !!slug && !error && !isChecking && isAvailable;
  const canSubmit =
    effectiveCreationAvailable &&
    !!trimmedName &&
    slugReady &&
    !creating &&
    (!encrypted || (encryptionSupported && !wasmUnavailable));

  /* While the create mutation is in flight (and during the close
     animation right after success), suppress the slug field's error
     + checking states. Reason: `useWorkspaceSlugField` runs a
     reactive Convex query for slug availability. The moment
     `createOrganization` succeeds, the new row hits the database
     and Convex revalidates the query — it returns
     `{ available: false }` for the slug the user just took, which
     flips `error` to `'unavailable'`. The sheet is still on-screen
     during the vaul close animation (~300ms), so the user briefly
     sees a destructive-red "slug taken" message for the workspace
     they just successfully created. Skipping the message while
     `creating` is true bridges that window cleanly — the canSubmit
     check above already rules out re-submitting from this state, so
     hiding the message has no functional risk. */
  // An untouched form has nothing to correct yet: "required" only appears once
  // a typed name produced no usable slug (or the slug was cleared).
  const showError =
    !creating &&
    effectiveSlugError &&
    (effectiveSlugError !== 'required' || trimmedName.length > 0);
  const showCheckingHint = !creating && e2eeAvailability.slugCheckApplies && slug && isChecking;
  const showAvailableHint =
    !creating && e2eeAvailability.slugCheckApplies && slug && isAvailable && !error;

  const formatE2eeCreateError = (err: unknown) => {
    const refusalReasonKey = e2eeCreateRefusalReasonKey(e2eeCreationErrorCode(err), i18n);
    const refusalReason = refusalReasonKey ? t(refusalReasonKey) : undefined;
    return isWasmUnavailableError(err)
      ? t('e2ee.failure.wasmUnavailable.body')
      : isE2eeCreationNotEnabled(err)
        ? t('e2ee.create.notEnabled')
        : isE2eeActionTimeoutError(err)
          ? t('e2ee.create.timeout')
          : isLocalStorageFailure(err)
            ? t(localStorageFailureKey('create'))
            : refusalReason
              ? t(e2eeCreateRefusalMessageKey(e2eeCreationErrorCode(err)), { code: refusalReason })
              : t('e2ee.create.failed');
  };

  const handleResumePending = async (pending: PendingE2eeWorkspace) => {
    const port = platform.e2eeWorkspaces;
    if (
      !accountId ||
      !accountConfirmed ||
      !port?.prepareCreation ||
      submitInFlight.current ||
      creating
    )
      return;
    submitInFlight.current = true;
    setCreating(true);
    setResumingRequestId(pending.requestId);
    setSavedRequestError(null);
    setCreateError(null);
    userEditedFormRef.current = false;
    lastSubmittedIntentRef.current = pending;
    try {
      const created = await createPreparedE2eeWorkspace(port, localStorage, pending);
      lastSubmittedIntentRef.current = null;
      refreshPendingLists();
      handleClose(false);
      onCreated?.(created.slug);
    } catch (err) {
      refreshPendingLists();
      if (err instanceof Error && err.message === 'e2ee_creation_cancelled') return;
      setSavedRequestError(formatE2eeCreateError(err));
    } finally {
      submitInFlight.current = false;
      setResumingRequestId(null);
      setCreating(false);
    }
  };

  const handleArchivePending = (pending: PendingE2eeWorkspace, archived: boolean) => {
    setSavedRequestError(null);
    try {
      setPendingE2eeWorkspaceArchived(localStorage, pending, archived);
      refreshPendingLists();
    } catch {
      setSavedRequestError(t('e2ee.create.archiveFailed'));
    }
  };

  const handleDeletePending = async (pending: PendingE2eeWorkspace) => {
    const port = platform.e2eeWorkspaces;
    if (
      !accountId ||
      !accountConfirmed ||
      !port?.prepareCreation ||
      submitInFlight.current ||
      creating
    )
      return;
    submitInFlight.current = true;
    setCreating(true);
    setDeletingRequestId(pending.requestId);
    setSavedRequestError(null);
    setCreateError(null);
    try {
      await deleteSavedE2eeCreation({
        port,
        storage: localStorage,
        pending,
        deleteWorkspace: (workspaceId) => deleteOrganization(workspaceId, { isEncrypted: true }),
        isCurrent: () => accountRef.current === accountId,
      });
      if (lastSubmittedIntentRef.current?.requestId === pending.requestId) {
        lastSubmittedIntentRef.current = null;
      }
      refreshPendingLists();
    } catch (err) {
      refreshPendingLists();
      if (err instanceof Error && err.message === 'e2ee_creation_cancelled') return;
      setSavedRequestError(
        err instanceof E2eeCreationDeleteError && err.stage === 'delete'
          ? t('e2ee.create.deleteWorkspaceFailed')
          : t('e2ee.create.deleteFailed')
      );
    } finally {
      submitInFlight.current = false;
      setDeletingRequestId(null);
      setCreating(false);
    }
  };

  const handleSubmit = async () => {
    if (!canSubmit || submitInFlight.current) return;
    submitInFlight.current = true;
    setCreating(true);
    setCreateError(null);
    setSavedRequestError(null);
    let submitted: PendingE2eeWorkspace | null = null;
    let isFreshIntent = false;
    try {
      if (encrypted) {
        const port = platform.e2eeWorkspaces;
        if (!port?.prepareCreation || !accountId) throw new Error('e2ee_creation_unavailable');
        const intent: PendingE2eeWorkspace = resumableMatchingPending ?? {
          accountId,
          requestId: crypto.randomUUID(),
          name: trimmedName,
          slug,
        };
        submitted = intent;
        isFreshIntent = !resumableMatchingPending;
        userEditedFormRef.current = false;
        lastSubmittedIntentRef.current = intent;
        if (isFreshIntent) {
          savePendingE2eeWorkspace(localStorage, intent);
          refreshPendingLists();
        }
        const created = await createPreparedE2eeWorkspace(port, localStorage, intent);
        lastSubmittedIntentRef.current = null;
        refreshPendingLists();
        handleClose(false);
        onCreated?.(created.slug);
        return;
      }
      const created = await createOrganization(trimmedName, slug);
      const targetSlug = created?.slug ?? slug;
      handleClose(false);
      onCreated?.(targetSlug);
    } catch (err) {
      if (
        encrypted &&
        submitted &&
        isFreshIntent &&
        err instanceof Error &&
        err.message === 'e2ee_creation_cancelled'
      ) {
        lastSubmittedIntentRef.current = null;
        try {
          clearPendingE2eeWorkspace(localStorage, submitted);
        } catch {
          // Best-effort cleanup on failure.
        }
      }
      refreshPendingLists();
      if (err instanceof Error && err.message === 'e2ee_creation_cancelled') return;
      const message = encrypted ? formatE2eeCreateError(err) : t('organization.createFailed');
      if (openRef.current) setCreateError(message);
      else toast.error(message);
      console.error('Failed to create organization:', err);
    } finally {
      submitInFlight.current = false;
      setCreating(false);
    }
  };

  return (
    <Drawer open={open} onOpenChange={handleClose} repositionInputs={false}>
      <DrawerContent
        className="mobile-create-workspace-sheet"
        xstyle={[styles.sheet, keyboard.contentXstyle]}
        style={{
          maxHeight: `min(${maxHeight}, calc(100dvh - var(--native-keyboard-height, 0px)))`,
        }}
      >
        <div {...stylex.props(sheetSurface.columnAuto)}>
          <header {...stylex.props(sheetSurface.header)}>
            <DrawerTitle {...stylex.props(sheetSurface.title, sheetSurface.titleCentered)}>
              {effectiveCreationBlocked
                ? t('organization.mobileWorkspaceLimitReachedTitle')
                : t('organization.createNewWorkspace', 'Create New Workspace')}
            </DrawerTitle>
            <DrawerClose asChild>
              <button
                type="button"
                aria-label={t('common.close', 'Close')}
                {...stylex.props(sheetSurface.iconButton, sheetSurface.iconButtonRight)}
              >
                <X {...stylex.props(sheetSurface.glyph20)} aria-hidden="true" strokeWidth={1.8} />
              </button>
            </DrawerClose>
          </header>
          <DrawerDescription {...stylex.props(styles.description)} fontSize="0.78rem">
            {effectiveCreationBlocked
              ? t('organization.mobileWorkspaceLimitReachedDescription')
              : t('organization.createNewWorkspaceDescription')}
          </DrawerDescription>

          {effectiveCreationAvailable || hasSavedRequests ? (
            <div
              ref={keyboard.scrollRef}
              style={{ ...keyboard.scrollStyle, paddingBottom: '0.5rem' }}
              {...stylex.props(styles.body)}
            >
              <div {...stylex.props(styles.fields)}>
                {hasSavedRequests ? (
                  <E2eeSavedCreationRequests
                    lists={pendingLists}
                    busy={creating}
                    resumingRequestId={resumingRequestId}
                    deletingRequestId={deletingRequestId}
                    error={savedRequestError}
                    canResume={accountConfirmed && encryptionSupported}
                    canDelete={accountConfirmed && encryptionSupported}
                    onResume={(pending) => {
                      void handleResumePending(pending);
                    }}
                    onArchive={handleArchivePending}
                    onDelete={(pending) => {
                      void handleDeletePending(pending);
                    }}
                  />
                ) : null}
                {effectiveCreationAvailable ? (
                  <>
                    <div {...stylex.props(styles.fieldSpacing)}>
                      <UiField.Label
                        htmlFor="mobile-create-workspace-name"
                        className={stylex.props(styles.fieldLabel).className}
                      >
                        {t('organization.workspaceName', 'Workspace name')}
                      </UiField.Label>
                      <Input
                        id="mobile-create-workspace-name"
                        value={name}
                        onChange={(event) => {
                          userEditedFormRef.current = true;
                          lastSubmittedIntentRef.current = null;
                          setName(event.target.value);
                          setCreateError(null);
                        }}
                        placeholder={t(
                          'organization.workspaceNamePlaceholder',
                          'Enter workspace name'
                        )}
                        disabled={creating}
                        autoFocus
                        enterKeyHint="next"
                      />
                    </div>

                    <div {...stylex.props(styles.fieldSpacing)}>
                      <div {...stylex.props(styles.slugHead)}>
                        <UiField.Label
                          htmlFor="mobile-create-workspace-slug"
                          className={stylex.props(styles.fieldLabel).className}
                        >
                          {t('organization.workspaceSlug', 'Workspace slug')}
                        </UiField.Label>
                        {canReset && !creating ? (
                          <button
                            type="button"
                            onClick={resetSlug}
                            disabled={creating}
                            {...stylex.props(styles.slugReset)}
                          >
                            {t('organization.workspaceSlugReset', 'Use suggestion')}
                          </button>
                        ) : null}
                      </div>
                      <Input
                        id="mobile-create-workspace-slug"
                        value={slug}
                        onChange={(event) => {
                          userEditedFormRef.current = true;
                          lastSubmittedIntentRef.current = null;
                          setSlug(event.target.value);
                          setCreateError(null);
                        }}
                        placeholder={t('organization.workspaceSlugPlaceholder', 'my-workspace')}
                        disabled={creating}
                        {...stylex.props(showError && styles.slugBorderError)}
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        enterKeyHint="done"
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' && canSubmit) {
                            event.preventDefault();
                            void handleSubmit();
                          }
                        }}
                      />
                      {showError ? (
                        <p {...stylex.props(styles.slugHint, styles.slugHintError)}>
                          {t(`organization.workspaceSlugError.${effectiveSlugError}`)}
                        </p>
                      ) : showCheckingHint ? (
                        <p {...stylex.props(styles.slugHint, styles.slugHintChecking)}>
                          {t('organization.workspaceSlugChecking', 'Checking availability...')}
                        </p>
                      ) : showAvailableHint ? (
                        <p {...stylex.props(styles.slugHint, styles.slugHintAvailable)}>
                          {t('organization.workspaceSlugAvailable', 'Slug available')}
                        </p>
                      ) : null}
                    </div>

                    {creationEnabled ? (
                      <E2eeWorkspaceCreationOption
                        selected={encrypted}
                        supported={encryptionSupported}
                        disabled={creating || !accountId}
                        paidRequired={false}
                        onChange={(next) => {
                          if (!next) {
                            userEditedFormRef.current = true;
                            lastSubmittedIntentRef.current = null;
                          }
                          setEncrypted(next);
                          setCreateError(null);
                        }}
                        encryptedChoiceTestId="mobile-create-workspace-encrypted"
                      />
                    ) : null}
                  </>
                ) : null}
              </div>
            </div>
          ) : null}

          {createError != null ? (
            <div {...stylex.props(styles.formAlert)}>
              <Alert.Root tone="danger">
                <Alert.Description>{createError}</Alert.Description>
              </Alert.Root>
            </div>
          ) : null}

          <div {...stylex.props(sheetSurface.footer, sheetSurface.footerPadKeyboard)}>
            <Button
              type="button"
              variant={effectiveCreationBlocked ? 'primary' : 'secondary'}
              {...stylex.props(styles.action)}
              onClick={() => handleClose(false)}
            >
              {effectiveCreationBlocked ? t('common.close', 'Close') : t('common.cancel', 'Cancel')}
            </Button>
            {effectiveCreationAvailable ? (
              <Button
                type="button"
                {...stylex.props(styles.action)}
                onClick={() => void handleSubmit()}
                disabled={!canSubmit}
              >
                {creating
                  ? encrypted
                    ? t('e2ee.create.creating')
                    : t('common.creating', 'Creating...')
                  : t('common.create', 'Create')}
              </Button>
            ) : null}
          </div>
        </div>
      </DrawerContent>
    </Drawer>
  );
}
