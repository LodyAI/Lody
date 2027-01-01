import { useFoldAwareSheetHeight } from './use-vertical-division';
import { useKeyboardAwareSheet } from '@/hooks/use-keyboard-aware-scroll-into-view';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import { X } from 'lucide-react';
import { useAtomValue } from 'jotai';
import type { E2eeWorkspaceCreateResult } from '@lody/cloud-api';
import { cloudOperations } from '@/lib/cloud-api-operations';
import * as stylex from '@stylexjs/stylex';
import { useCloudQuery, usePlatform, usePlatformSession } from '@lody/platform/react';
import { e2eeWorkspaceCreationFeatureEnabledAtom } from '@/atoms/settings';
import { useE2eeAccountId } from '@/lib/e2ee-account';
import {
  createPreparedE2eeWorkspace,
  deleteSavedE2eeCreation,
  E2eeCreationDeleteError,
  e2eeCreationAvailability,
  keepSameRequestLists,
  reconcilePendingE2eeWorkspaces,
  type PendingE2eeRequestLists,
} from '../../lib/create-e2ee-workspace';
import {
  clearPendingE2eeWorkspace,
  isPendingE2eeCreationStorageKey,
  savePendingE2eeWorkspace,
  setPendingE2eeWorkspaceArchived,
  type PendingE2eeWorkspace,
} from '@/lib/e2ee-workspace-storage';
import { PrivatePairingSurface } from '@/components/pages/e2ee-pairing-shared';
import { E2eeWorkspaceCreationOption } from '@/components/pages/e2ee-workspace-creation-option';
import { WorkspaceSlugHint } from '@/components/pages/workspace-slug-hint';
import { WorkspaceSlugStatus } from '@/components/pages/workspace-slug-status';
import { E2eeRecoverySetup } from '@/components/e2ee-recovery-setup';
import { E2eeGetAppLink } from '@/components/e2ee/e2ee-get-app-link';
import { E2eeSavedCreationRequests } from '@/components/e2ee/e2ee-saved-creation-requests';
import { e2eeCreateErrorMessage } from '@/lib/e2ee-create-error-message';
import { lacksWasmCrypto } from '@/lib/lacks-wasm-crypto';
import { readPendingRequestLists } from '@/lib/read-pending-request-lists';

import { Drawer, DrawerClose, DrawerContent, DrawerDescription, DrawerTitle } from '@/ui/drawer';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Field as UiField } from '@lody/ui/field';
import { field } from '@lody/ui/field/field.tokens.stylex';
import { Alert } from '@lody/ui/alert';
import { text } from '@lody/ui/tokens/scales.stylex';
import { useOrganization } from '../../hooks/useOrganization';
import { useWorkspaceSlugField } from '../../hooks/useWorkspaceSlugField';
import { useWorkspaceSlugFeedback } from '@/hooks/use-workspace-slug-feedback';
import { useAuthenticatedConvex } from '@/hooks/use-authenticated-convex';
import { useLatestRef } from '@/hooks/use-latest-ref';
import { useStableSession } from '@/hooks/useStableSession';
import { themeSpace } from '../../style/theme-scale.stylex';
import { sheetSurface } from './sheet-surface';

export type MobileCreateWorkspaceSheetProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Fired once with the new workspace's slug when it should open: after a
     successful create, and for an encrypted one after its recovery step.
     Caller is expected to navigate the user into the new workspace. */
  onCreated?: (slug: string) => void;
};

const styles = stylex.create({
  formAlert: { flexShrink: 0, paddingInline: themeSpace[5], paddingBottom: themeSpace[3] },
  sheet: {
    height: 'auto',
    maxHeight: '92dvh',
    bottom: 'var(--native-keyboard-height,0px)',
  },
  fieldSpacing: {
    display: 'flex',
    flexDirection: 'column',
    gap: field.gap,
    [field.heightLarge]: themeSpace[10],
    [field.text]: text.bodySize,
    [field.labelSize]: text.subheadlineSize,
    [field.labelLeading]: text.subheadlineLeading,
  },
  labelRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: themeSpace[2],
    // The label keeps its line, whatever its status says: a second one would move the form.
    whiteSpace: 'nowrap',
  },
  description: {
    whiteSpace: 'pre-line',
    textAlign: 'center',
    paddingInline: themeSpace[4],
    paddingBottom: themeSpace[3],
  },
  /** The sheet's body. */
  body: {
    minHeight: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    overflowY: 'auto',
    paddingInline: themeSpace[5],
    paddingBottom: themeSpace[2],
  },
  /** The form's fields, set apart from each other. */
  fields: {
    display: 'flex',
    flexDirection: 'column',
    gap: themeSpace[4],
    paddingTop: themeSpace[2],
  },
  // As tall as the close button's row, so the title is level with it.
  header: { minHeight: themeSpace[12] },
  close: { width: themeSpace[11], height: themeSpace[11], top: themeSpace[0.5] },
  title: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  answers: { flexDirection: 'column', alignItems: 'stretch', paddingInline: themeSpace[5] },
  submit: { minHeight: themeSpace[11] },
  truncate: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' },
});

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
  const slugInput = useRef<HTMLInputElement>(null);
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
  const live = { canCreateFree: creationAvailability?.canCreateFree, requestLists: pendingLists };
  /** The sheet as it was when an encrypted creation started: the server counts the
   * workspace before its reply is here, which must not change the form under it. */
  const [held, setHeld] = useState<Partial<typeof live> | null>(null);
  const canCreateFree = held?.canCreateFree ?? live.canCreateFree;
  const requestLists = held?.requestLists ?? live.requestLists;
  const canCreateFreeRef = useLatestRef(canCreateFree);
  const encryptionSupported = Boolean(platform.e2eeWorkspaces?.prepareCreation);
  const { slug, setSlug, resetSlug, canReset, isChecking, isAvailable, error } =
    useWorkspaceSlugField(name);
  const [lastCreated, setLastCreated] = useState<
    (E2eeWorkspaceCreateResult & { accountId: string | null }) | null
  >(null);
  /** No account is read while the sheet closes, which does not make it another account. */
  const [lastAccountId, setLastAccountId] = useState(accountId);
  if (accountId && accountId !== lastAccountId) setLastAccountId(accountId);
  /** The encrypted workspace this account just created here, while its recovery is open. It
   * stays through the closing animation, and the next opening starts with the form. */
  const created = lastCreated?.accountId === lastAccountId ? lastCreated : null;
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setLastCreated(null);
  }
  const openRef = useRef(open);
  openRef.current = open;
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
      // Closing the recovery step is "Not now": the workspace exists, so it opens. A setup
      // that finishes while the sheet is already closing must not open it a second time.
      if (openRef.current && created) onCreated?.(created.slug);
    }
  };
  /** Runs once the creation is settled. Whoever closed the sheet meanwhile goes straight to
   * the workspace, whose Home offers recovery. */
  const showCreated = (workspace: E2eeWorkspaceCreateResult) => {
    if (openRef.current) setLastCreated({ ...workspace, accountId });
    else onCreated?.(workspace.slug);
  };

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
      created ||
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
      ? createPreparedE2eeWorkspace(port, localStorage, matchedSubmitted).catch(() => null)
      : reconcilePendingE2eeWorkspaces(port, localStorage, accountId, isStillCurrent);
    // The saved requests stay live: they can be archived or deleted meanwhile.
    const hold = { canCreateFree: canCreateFreeRef.current };
    setHeld(hold);
    void task.then((workspace) => {
      refreshPendingLists();
      // Not the hold of a later run, or of a creation the person started meanwhile.
      setHeld((current) => (current === hold ? null : current));
      if (!workspace || !isStillCurrent()) return;
      lastSubmittedIntentRef.current = null;
      setLastCreated({ ...workspace, accountId });
    });
    return () => {
      active = false;
    };
  }, [
    accountId,
    accountConfirmed,
    created,
    creationEnabled,
    sessionCheckFailed,
    isConvexAuthenticated,
    open,
    platform.e2eeWorkspaces,
    refreshPendingLists,
  ]);

  const trimmedName = name.trim();
  const hasSavedRequests = requestLists.active.length > 0 || requestLists.archived.length > 0;
  const matchingPending =
    [...pendingLists.active, ...pendingLists.archived].find(
      (item) => item.name === trimmedName && item.slug === slug
    ) ?? null;
  const resumableMatchingPending = encrypted ? matchingPending : null;
  const e2eeAvailability = e2eeCreationAvailability(resumableMatchingPending, creationAvailability);
  const effectiveCreationAvailable = canCreateFree === true || Boolean(resumableMatchingPending);
  const limitReached =
    canCreateFree === false && !created && !resumableMatchingPending && !hasSavedRequests;
  const showForm = !created && effectiveCreationAvailable;
  const effectiveSlugError =
    error === 'unavailable' && !e2eeAvailability.slugCheckApplies ? null : error;
  const slugReady = !e2eeAvailability.slugCheckApplies
    ? !!slug && !effectiveSlugError
    : !!slug && !error && !isChecking && isAvailable;
  const canSubmit =
    effectiveCreationAvailable &&
    !!trimmedName &&
    slugReady &&
    !creating &&
    (!encrypted || (encryptionSupported && !lacksWasmCrypto()));

  const feedback = useWorkspaceSlugFeedback({ name, slug, error: effectiveSlugError, creating });
  const showStatus = feedback.showStatus && e2eeAvailability.slugCheckApplies;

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
    setHeld({ canCreateFree, requestLists });
    setResumingRequestId(pending.requestId);
    setSavedRequestError(null);
    setCreateError(null);
    userEditedFormRef.current = false;
    lastSubmittedIntentRef.current = pending;
    try {
      const workspace = await createPreparedE2eeWorkspace(port, localStorage, pending);
      lastSubmittedIntentRef.current = null;
      refreshPendingLists();
      showCreated(workspace);
    } catch (err) {
      refreshPendingLists();
      if (err instanceof Error && err.message === 'e2ee_creation_cancelled') return;
      setSavedRequestError(e2eeCreateErrorMessage(err, t, i18n));
    } finally {
      submitInFlight.current = false;
      setHeld(null);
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
        setHeld({ canCreateFree, requestLists });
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
        const workspace = await createPreparedE2eeWorkspace(port, localStorage, intent);
        lastSubmittedIntentRef.current = null;
        refreshPendingLists();
        showCreated(workspace);
        return;
      }
      const organization = await createOrganization(trimmedName, slug);
      const targetSlug = organization?.slug ?? slug;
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
      const message = encrypted
        ? e2eeCreateErrorMessage(err, t, i18n)
        : t('organization.createFailed');
      if (openRef.current) setCreateError(message);
      else toast.error(message);
      console.error('Failed to create organization:', err);
    } finally {
      submitInFlight.current = false;
      setHeld(null);
      setCreating(false);
    }
  };

  return (
    <Drawer open={open} onOpenChange={handleClose} repositionInputs={false}>
      <DrawerContent
        className="mobile-create-workspace-sheet"
        {...(limitReached || showForm ? {} : { 'aria-describedby': undefined })}
        xstyle={[styles.sheet, keyboard.contentXstyle]}
        style={{
          maxHeight: `min(${maxHeight}, calc(100dvh - var(--native-keyboard-height, 0px)))`,
        }}
      >
        <div {...stylex.props(sheetSurface.columnAuto)}>
          <header {...stylex.props(sheetSurface.header, sheetSurface.headerWide, styles.header)}>
            <DrawerTitle xstyle={[sheetSurface.title, sheetSurface.titleCentered, styles.title]}>
              {created
                ? created.name
                : limitReached
                  ? t('organization.mobileWorkspaceLimitReachedTitle')
                  : t('workspace.newWorkspace')}
            </DrawerTitle>
            <DrawerClose asChild>
              <button
                type="button"
                aria-label={t('common.close', 'Close')}
                {...stylex.props(
                  sheetSurface.iconButton,
                  sheetSurface.iconButtonRight,
                  styles.close
                )}
              >
                <X {...stylex.props(sheetSurface.glyph20)} aria-hidden="true" strokeWidth={1.8} />
              </button>
            </DrawerClose>
          </header>
          {limitReached ? (
            <DrawerDescription {...stylex.props(styles.description)} fontSize="0.78rem">
              {t('organization.mobileWorkspaceLimitReachedDescription')}
            </DrawerDescription>
          ) : null}

          {created ? (
            <div
              ref={keyboard.scrollRef}
              style={keyboard.scrollStyle}
              {...stylex.props(styles.body)}
            >
              <PrivatePairingSurface>
                <E2eeRecoverySetup
                  justCreated
                  workspaceId={created.workspaceId}
                  workspaceName={created.name}
                  accountId={created.accountId}
                  onDone={() => handleClose(false)}
                  onSkip={() => handleClose(false)}
                />
              </PrivatePairingSurface>
            </div>
          ) : effectiveCreationAvailable || hasSavedRequests ? (
            <div
              ref={keyboard.scrollRef}
              style={{ ...keyboard.scrollStyle, paddingBottom: '0.5rem' }}
              {...stylex.props(styles.body)}
            >
              <div {...stylex.props(styles.fields)}>
                {hasSavedRequests ? (
                  <E2eeSavedCreationRequests
                    lists={requestLists}
                    busy={creating}
                    resumingRequestId={resumingRequestId}
                    deletingRequestId={deletingRequestId}
                    error={savedRequestError}
                    canResumeOrDelete={accountConfirmed && encryptionSupported}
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
                      <UiField.Label htmlFor="mobile-create-workspace-name">
                        {t('organization.workspaceName', 'Workspace name')}
                      </UiField.Label>
                      <Input
                        id="mobile-create-workspace-name"
                        size="large"
                        value={name}
                        onChange={(event) => {
                          if (!canReset) feedback.onEdit();
                          userEditedFormRef.current = true;
                          lastSubmittedIntentRef.current = null;
                          setName(event.target.value);
                          setCreateError(null);
                        }}
                        onBlur={feedback.onBlur}
                        placeholder={t(
                          'organization.workspaceNamePlaceholder',
                          'Enter workspace name'
                        )}
                        disabled={creating}
                        autoFocus
                        enterKeyHint="next"
                        onKeyDown={(event) => {
                          if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                          event.preventDefault();
                          slugInput.current?.focus();
                        }}
                      />
                    </div>

                    <div {...stylex.props(styles.fieldSpacing)}>
                      <div {...stylex.props(styles.labelRow)}>
                        <UiField.Label htmlFor="mobile-create-workspace-slug">
                          {t('organization.workspaceSlug', 'Workspace handle')}
                        </UiField.Label>
                        <WorkspaceSlugStatus
                          workspaceName={name}
                          checking={showStatus && isChecking}
                          available={showStatus && isAvailable}
                          onReset={canReset && !creating ? resetSlug : undefined}
                        />
                      </div>
                      <Input
                        ref={slugInput}
                        id="mobile-create-workspace-slug"
                        size="large"
                        value={slug}
                        onChange={(event) => {
                          feedback.onEdit();
                          userEditedFormRef.current = true;
                          lastSubmittedIntentRef.current = null;
                          setSlug(event.target.value);
                          setCreateError(null);
                        }}
                        onBlur={feedback.onBlur}
                        placeholder={t('organization.workspaceSlugPlaceholder', 'my-workspace')}
                        disabled={creating}
                        aria-invalid={Boolean(feedback.error) || undefined}
                        aria-describedby="mobile-create-workspace-slug-error"
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        enterKeyHint="done"
                        onKeyDown={(event) => {
                          if (
                            event.key === 'Enter' &&
                            !event.nativeEvent.isComposing &&
                            canSubmit
                          ) {
                            event.preventDefault();
                            void handleSubmit();
                          }
                        }}
                      />
                      <WorkspaceSlugHint
                        id="mobile-create-workspace-slug-error"
                        error={feedback.error}
                      />
                    </div>

                    {creationEnabled ? (
                      <E2eeWorkspaceCreationOption
                        layout="sheet"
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

          {created ? null : (
            <div
              {...stylex.props(sheetSurface.footer, sheetSurface.footerPadKeyboard, styles.answers)}
            >
              {effectiveCreationAvailable ? (
                <Button
                  type="button"
                  size="large"
                  xstyle={styles.submit}
                  onClick={() => void handleSubmit()}
                  disabled={!canSubmit}
                >
                  <span {...stylex.props(styles.truncate)}>
                    {creating
                      ? encrypted && !resumingRequestId && !deletingRequestId
                        ? t('e2ee.create.creating', { workspace: trimmedName })
                        : t('common.creating', 'Creating...')
                      : trimmedName
                        ? t('organization.createWorkspaceNamed', { name: trimmedName })
                        : t('organization.createWorkspace')}
                  </span>
                </Button>
              ) : (
                <Button
                  type="button"
                  size="large"
                  variant={limitReached ? 'primary' : 'secondary'}
                  onClick={() => handleClose(false)}
                >
                  {t('common.close', 'Close')}
                </Button>
              )}
              {effectiveCreationAvailable && creationEnabled && !encryptionSupported ? (
                <E2eeGetAppLink />
              ) : null}
            </div>
          )}
        </div>
      </DrawerContent>
    </Drawer>
  );
}
