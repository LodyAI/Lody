import { useNavigate } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAtomValue, useSetAtom } from 'jotai';
import { e2eeWorkspaceCreationFeatureEnabledAtom } from '@/atoms/settings';
import { motion, AnimatePresence } from 'framer-motion';
import * as stylex from '@stylexjs/stylex';
import { ArrowRight, Building2, Check, Plus, RotateCcw } from 'lucide-react';
import { Spinner } from '@/ui/spinner';
import type { WorkspaceId } from '@lody/shared';
import { setWorkspaceContextAtom } from '@/atoms/workspace-context';
import { cloudOperations } from '@/lib/cloud-api-operations';
import { toast } from '@/lib/toast';
import {
  useCloudQuery,
  usePlatform,
  usePlatformSession,
  usePlatformWorkspaces,
} from '@lody/platform/react';
import { readWorkspaceModeEvidence, retainWorkspaceModeProof } from '@/lib/e2ee-workspace-storage';
import {
  EncryptedWorkspaceMark,
  isListedEncryptedWorkspace,
} from '@/components/e2ee/encrypted-workspace-mark';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Field as UiField } from '@lody/ui/field';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { withClassName } from '@/lib/stylex';
import { ErrorBoundary } from '@/components/error-boundary';
import {
  generateWorkspaceSlug,
  getWorkspaceSlugRuleError,
  isUsableWorkspaceSlug,
  normalizeWorkspaceSlugInput,
  type WorkspaceSlugRuleError,
} from '@/lib/workspace';
import { OnboardingShell, OnboardingBackButton, OnboardingNextButton } from '../onboarding-shell';
import { useOnboardingAnalytics } from '../onboarding-analytics';
import { onboardingSurface as surface } from './surface';

const styles = stylex.create({
  field: { display: 'flex', flexDirection: 'column', gap: space[2], minWidth: 0 },
  labelRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[4],
  },
  noWrap: { whiteSpace: 'nowrap' },
  /**
   * A name this step shows but does not change. It holds no value a person can
   * set, so it is the region rung rather than a well.
   */
  readOnlyValue: {
    paddingInline: space[3],
    paddingBlock: '10px',
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 3%)`,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    fontWeight: 500,
    color: colors.label,
  },
  checking: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: space[1.5],
    maxWidth: '100%',
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: '20px',
    color: colors.secondaryLabel,
  },
  checkingSpinner: { marginTop: space[1] },
  checkingText: { minWidth: 0, overflowWrap: 'anywhere' },
  available: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.success,
  },
  createErrorDetail: { opacity: 0.9 },
  loading: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[2],
    paddingBlock: '40px',
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    color: colors.secondaryLabel,
  },
  loadError: { gap: space[3] },
  /** Room for the tiles' shadows and the selection ring inside the scroll box. */
  scroller: {
    maxHeight: '420px',
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    marginInline: '-4px',
    paddingInline: '4px',
    paddingBlock: space[2],
  },
  workspaceList: { display: 'flex', flexDirection: 'column', gap: space[2] },
  /** The lock beside an encrypted workspace name: sits on the text baseline. */
  encryptedMark: { display: 'inline-block', verticalAlign: '-2px' },
  /** An unpicked choice is the well a radio rests in. */
  unselectedMark: {
    flexShrink: 0,
    width: '20px',
    height: '20px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.wellBackground,
    boxShadow: shadow.inset,
  },
});

type SlugError = 'required' | WorkspaceSlugRuleError | 'unavailable';

export interface WorkspaceListEntry {
  id: string;
  name: string;
  slug: string;
  /** Display-only listing metadata; selection still verifies the persisted mode. */
  encrypted?: boolean;
}

export interface WorkspaceScreenViewProps {
  onOpenEncryptedCreation?: () => void;
  /** All workspaces the current user is a member of. */
  workspaces: WorkspaceListEntry[];
  /** Load state of the workspace list itself; non-ready never looks like "empty". */
  workspacesStatus: 'loading' | 'error' | 'ready';
  /** Detail for `workspacesStatus === 'error'`, shown verbatim. */
  workspacesError: string | null;
  /** True while an explicit workspace-list retry is running. */
  retryingWorkspaces: boolean;
  onRetryWorkspaces: () => void;
  /** Highlighted (clicked, not yet confirmed) workspace id. */
  selectedWorkspaceId: string | null;
  /** True when the user has clicked "Create new" and the form is open. */
  creating: boolean;
  /** Existing workspace whose missing handle is being repaired in the form. */
  repairingWorkspaceName: string | null;
  /** Open the create form (does not commit yet). */
  onStartCreate: () => void;
  onStartRepair: (id: string) => void;
  /** Close the create form and return to the list. */
  onCancelCreate: () => void;

  /** Create-form state. Only meaningful while `creating === true`. */
  newName: string;
  newSlug: string;
  newSlugChecking: boolean;
  newSlugAvailable: boolean;
  /** True when the availability check is slow; validation remains pending. */
  newSlugCheckSlow: boolean;
  /** Underlying query failure detail; distinct from a merely slow check. */
  newSlugCheckError: string | null;
  newSlugError: SlugError | null;
  canResetSlug: boolean;
  onNewNameChange: (next: string) => void;
  onNewSlugChange: (next: string) => void;
  onResetNewSlug: () => void;
  onRetryNewSlugCheck: () => void;

  /** True while the initial bounded wait is keeping navigation locked. */
  saving: boolean;
  /** True until the underlying mutation settles, including after the wait becomes stale. */
  writePending: boolean;
  /** Last create failure detail, shown inline until the input changes. */
  createError: string | null;

  /** Highlight a workspace in the list — does not advance. */
  onSelectWorkspace: (id: string) => void;
  /** Confirm the highlighted workspace and advance the flow. */
  onConfirmSelection: () => void;
  /** Submit the create form (advances on success). */
  onSubmitCreate: () => void;

  onBack: () => void;
}

export function WorkspaceScreenView({
  onOpenEncryptedCreation,
  workspaces,
  workspacesStatus,
  workspacesError,
  retryingWorkspaces,
  onRetryWorkspaces,
  selectedWorkspaceId,
  creating,
  repairingWorkspaceName,
  onStartCreate,
  onStartRepair,
  onCancelCreate,
  newName,
  newSlug,
  newSlugChecking,
  newSlugAvailable,
  newSlugCheckSlow,
  newSlugCheckError,
  newSlugError,
  canResetSlug,
  onNewNameChange,
  onNewSlugChange,
  onResetNewSlug,
  onRetryNewSlugCheck,
  saving,
  writePending,
  createError,
  onSelectWorkspace,
  onConfirmSelection,
  onSubmitCreate,
  onBack,
}: WorkspaceScreenViewProps) {
  const { t } = useTranslation();
  const hasWorkspaces = workspaces.length > 0;
  const repairingWorkspace = repairingWorkspaceName !== null;

  const [nameTouched, setNameTouched] = useState(false);
  const [slugTouched, setSlugTouched] = useState(false);
  useEffect(() => {
    setNameTouched(false);
    setSlugTouched(false);
  }, [creating, repairingWorkspaceName]);

  // Keep validation separate from when feedback is presented.
  const newNameError =
    creating && !repairingWorkspace && newName.trim().length === 0
      ? t('organization.workspaceNameRequired', 'Workspace name is required')
      : null;
  const slugErrorText = (() => {
    if (!newSlugError || (!slugTouched && newSlugError === 'required')) return null;
    if (newSlugError === 'required') {
      return t('organization.workspaceSlugError.required', 'Workspace handle is required');
    }
    if (newSlugError === 'unavailable') {
      return t('organization.workspaceSlugError.unavailable', 'This handle is taken');
    }
    return t(`organization.workspaceSlugError.${newSlugError}`);
  })();

  const canSubmitCreate =
    creating &&
    !writePending &&
    !newSlugChecking &&
    newSlugAvailable &&
    newSlugCheckError === null &&
    newNameError === null &&
    newSlugError === null &&
    newSlug.length > 0;
  // A slug-less workspace can never advance (the confirm handler requires it),
  // so the button must say so by being disabled rather than dying silently.
  const selectedEntry = workspaces.find((workspace) => workspace.id === selectedWorkspaceId);
  const canConfirmSelection =
    !writePending && selectedEntry !== undefined && selectedEntry.slug.length > 0;
  const previewWorkspaceName = creating
    ? newName.trim()
    : workspaces.find((workspace) => workspace.id === selectedWorkspaceId)?.name;

  return (
    <OnboardingShell
      stepKey="workspace"
      title={
        creating
          ? repairingWorkspace
            ? t('onboarding.workspace.repairTitle', 'Set a workspace handle')
            : t('onboarding.workspace.createTitle', 'Create a workspace')
          : t('onboarding.workspace.title', 'Choose your workspace')
      }
      description={
        creating
          ? repairingWorkspace
            ? t(
                'onboarding.workspace.repairDescription',
                'Add the URL handle this workspace needs before continuing.'
              )
            : t(
                'onboarding.workspace.createDescription',
                'Give it a name — your team will see this everywhere.'
              )
          : workspacesStatus === 'loading'
            ? t('onboarding.workspace.loadingDescription', 'Loading your workspaces…')
            : workspacesStatus === 'error'
              ? t('onboarding.workspace.errorDescription', 'Your workspaces could not be loaded.')
              : hasWorkspaces
                ? t(
                    'onboarding.workspace.description',
                    'Pick the workspace you want to start with, or create a new one.'
                  )
                : t(
                    'onboarding.workspace.descriptionEmpty',
                    'Create your first workspace to get started.'
                  )
      }
      previewIdentity={previewWorkspaceName ? { workspaceName: previewWorkspaceName } : undefined}
      previewState={{
        workspaceStatus: writePending
          ? 'draft'
          : previewWorkspaceName || hasWorkspaces
            ? 'ready'
            : 'missing',
      }}
      secondaryAction={
        creating ? (
          <OnboardingBackButton
            onClick={onCancelCreate}
            disabled={saving}
            label={
              hasWorkspaces
                ? t('onboarding.workspace.backToList', 'Back to list')
                : t('common.cancel', 'Cancel')
            }
          />
        ) : (
          <OnboardingBackButton onClick={onBack} disabled={saving} />
        )
      }
      primaryAction={
        creating ? (
          <Button size="large" disabled={!canSubmitCreate} onClick={onSubmitCreate}>
            {saving ? <Spinner {...stylex.props(surface.icon16)} /> : null}
            {createError
              ? t('common.retry', 'Retry')
              : repairingWorkspace
                ? t('onboarding.workspace.saveHandleAndContinue', 'Save & continue')
                : t('onboarding.workspace.createAndContinue', 'Create & continue')}
            {!saving ? (
              createError ? (
                <RotateCcw {...stylex.props(surface.icon16)} />
              ) : (
                <ArrowRight {...stylex.props(surface.icon16)} />
              )
            ) : null}
          </Button>
        ) : hasWorkspaces ? (
          <OnboardingNextButton
            onClick={onConfirmSelection}
            disabled={!canConfirmSelection}
            loading={saving}
          />
        ) : null
      }
    >
      {onOpenEncryptedCreation && (
        <Button variant="secondary" disabled={writePending} onClick={onOpenEncryptedCreation}>
          {t('e2ee.create.open')}
        </Button>
      )}
      <AnimatePresence mode="wait" initial={false}>
        {creating ? (
          <motion.div
            key="create-form"
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            transition={{ duration: 0.25 }}
            {...stylex.props(surface.stackLoose)}
          >
            {repairingWorkspace ? (
              <div {...stylex.props(styles.field)}>
                <UiField.Label>{t('organization.workspaceName', 'Workspace name')}</UiField.Label>
                <div {...stylex.props(styles.readOnlyValue)}>{repairingWorkspaceName}</div>
              </div>
            ) : (
              <div {...stylex.props(styles.field)}>
                <UiField.Label htmlFor="onboarding-workspace-name">
                  {t('organization.workspaceName', 'Workspace name')}
                </UiField.Label>
                <Input
                  id="onboarding-workspace-name"
                  value={newName}
                  onChange={(event) => onNewNameChange(event.target.value)}
                  placeholder={t('organization.workspaceNamePlaceholder', 'My Workspace')}
                  autoFocus
                  disabled={writePending}
                  onBlur={() => setNameTouched(true)}
                  aria-invalid={nameTouched && newNameError ? true : undefined}
                />
                {nameTouched && newNameError ? (
                  <UiField.Error render={<p />}>{newNameError}</UiField.Error>
                ) : null}
              </div>
            )}

            <div {...stylex.props(styles.field)}>
              <div {...stylex.props(styles.labelRow)}>
                <UiField.Label
                  htmlFor="onboarding-workspace-slug"
                  className={stylex.props(styles.noWrap).className}
                >
                  {t('organization.workspaceSlug', 'Handle')}
                </UiField.Label>
                {canResetSlug ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="mini"
                    onClick={onResetNewSlug}
                    disabled={writePending}
                  >
                    {t('organization.workspaceSlugReset', 'Reset')}
                  </Button>
                ) : null}
              </div>
              <Input
                id="onboarding-workspace-slug"
                value={newSlug}
                onChange={(event) => onNewSlugChange(event.target.value)}
                placeholder={t('organization.workspaceSlugPlaceholder', 'my-workspace')}
                disabled={writePending}
                onBlur={() => setSlugTouched(true)}
                aria-invalid={slugErrorText ? true : undefined}
              />
              {slugErrorText ? (
                <UiField.Error render={<p />}>{slugErrorText}</UiField.Error>
              ) : newSlugCheckError ? (
                <div role="alert" {...stylex.props(surface.message, surface.messageDanger)}>
                  <p {...stylex.props(surface.messageText)}>
                    {t('organization.workspaceSlugCheckFailed', 'Could not verify this handle.')}
                  </p>
                  <p {...stylex.props(surface.messageDetail)}>{newSlugCheckError}</p>
                  <Button
                    type="button"
                    variant="secondary"
                    size="small"
                    onClick={onRetryNewSlugCheck}
                  >
                    <RotateCcw {...stylex.props(surface.icon16)} />
                    {t('common.retry', 'Retry')}
                  </Button>
                </div>
              ) : newSlugChecking ? (
                <p role="status" {...stylex.props(styles.checking)}>
                  <Spinner {...stylex.props(surface.icon12, styles.checkingSpinner)} />
                  <span {...stylex.props(styles.checkingText)}>
                    {newSlugCheckSlow
                      ? t(
                          'organization.workspaceSlugCheckingSlow',
                          'Network is taking longer than expected. Still checking…'
                        )
                      : t('organization.workspaceSlugChecking', 'Checking…')}
                  </span>
                  {newSlugCheckSlow ? (
                    <Button type="button" variant="link" size="mini" onClick={onRetryNewSlugCheck}>
                      {t('organization.workspaceSlugCheckAgain', 'Check again')}
                    </Button>
                  ) : null}
                </p>
              ) : newSlugAvailable ? (
                <p role="status" {...stylex.props(styles.available)}>
                  {t('organization.workspaceSlugAvailable', 'Available')}
                </p>
              ) : null}
              <UiField.Description>
                {t(
                  'onboarding.workspace.slugHint',
                  'Used in URLs. Lowercase letters, numbers, and dashes.'
                )}
              </UiField.Description>
            </div>

            {createError !== null ? (
              <div role="alert" {...stylex.props(surface.message, surface.messageDanger)}>
                <p {...stylex.props(surface.messageText)}>
                  {repairingWorkspace
                    ? t(
                        'onboarding.workspace.repairFailed',
                        'Could not save the workspace handle. Try again.'
                      )
                    : t(
                        'onboarding.workspace.createFailed',
                        'Could not create workspace. Try again.'
                      )}
                </p>
                {createError.length > 0 ? (
                  <p {...stylex.props(surface.messageText, styles.createErrorDetail)}>
                    {createError}
                  </p>
                ) : null}
              </div>
            ) : null}
          </motion.div>
        ) : (
          <motion.div
            key="list"
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            transition={{ duration: 0.25 }}
            {...stylex.props(surface.stack)}
          >
            {workspacesStatus === 'loading' ? (
              <div {...stylex.props(styles.loading)}>
                <Spinner {...stylex.props(surface.icon16)} />
                {t('onboarding.workspace.loading', 'Loading workspaces…')}
              </div>
            ) : workspacesStatus === 'error' ? (
              <div {...stylex.props(surface.message, surface.messageDanger, styles.loadError)}>
                <div role="alert" {...stylex.props(surface.messageBody)}>
                  <p {...stylex.props(surface.messageText)}>
                    {t('onboarding.workspace.loadFailed', 'Could not load workspaces.')}
                  </p>
                  {workspacesError ? (
                    <p {...stylex.props(surface.messageDetail)}>{workspacesError}</p>
                  ) : null}
                </div>
                <Button
                  type="button"
                  variant="secondary"
                  size="small"
                  disabled={retryingWorkspaces}
                  onClick={onRetryWorkspaces}
                >
                  <Spinner
                    icon={RotateCcw}
                    spinning={retryingWorkspaces}
                    {...stylex.props(surface.icon16)}
                  />
                  {t('common.retry', 'Retry')}
                </Button>
              </div>
            ) : hasWorkspaces ? (
              // ~6 rows visible (each row ≈ 64px incl. gap); longer lists scroll
              // inside their own column with the transparent-track style.
              <div {...withClassName(stylex.props(styles.scroller), 'scrollbar-pro')}>
                <div {...stylex.props(styles.workspaceList)}>
                  {workspaces.map((workspace) => {
                    const isSelected = workspace.id === selectedWorkspaceId;
                    // A workspace without a slug cannot be confirmed downstream;
                    // show why instead of letting Next die silently.
                    const hasSlug = workspace.slug.length > 0;
                    return (
                      <button
                        key={workspace.id}
                        type="button"
                        disabled={writePending}
                        onClick={() =>
                          hasSlug ? onSelectWorkspace(workspace.id) : onStartRepair(workspace.id)
                        }
                        aria-pressed={isSelected}
                        {...stylex.props(
                          surface.tile,
                          writePending ? surface.tileDisabled : surface.tileHover,
                          isSelected && surface.tileSelected
                        )}
                      >
                        <span {...stylex.props(surface.glyphBox)}>
                          <Building2 {...stylex.props(surface.icon20)} />
                        </span>
                        <span {...stylex.props(surface.textColumn)}>
                          <span {...stylex.props(surface.title)}>
                            {workspace.name}
                            {workspace.encrypted ? (
                              <>
                                {' '}
                                <EncryptedWorkspaceMark
                                  className={stylex.props(styles.encryptedMark).className}
                                />
                              </>
                            ) : null}
                          </span>
                          <span {...stylex.props(surface.detail)}>
                            {hasSlug
                              ? `/${workspace.slug}`
                              : t(
                                  'onboarding.workspace.slugMissing',
                                  'No handle yet — select this workspace to set one.'
                                )}
                          </span>
                        </span>
                        {isSelected ? (
                          <span {...stylex.props(surface.selectedMark)} aria-hidden>
                            <Check {...stylex.props(surface.icon12)} />
                          </span>
                        ) : (
                          <span {...stylex.props(styles.unselectedMark)} aria-hidden />
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {workspacesStatus === 'ready' ? (
              <Button
                type="button"
                variant="secondary"
                size="large"
                disabled={writePending}
                onClick={onStartCreate}
              >
                <Plus {...stylex.props(surface.icon16)} />
                {t('onboarding.workspace.createNew', 'Create a new workspace')}
              </Button>
            ) : null}
          </motion.div>
        )}
      </AnimatePresence>
    </OnboardingShell>
  );
}

interface WorkspaceScreenProps {
  onBack: () => void;
  onNext: () => void;
  /** The account's only workspace: enter it once without asking. */
  autoConfirmWorkspaceId?: string | null;
}

/** Wraps a failed content-mode check so the toast keeps the generic switch copy. */
class WorkspaceModeCheckError extends Error {
  constructor(cause: unknown) {
    super('Workspace mode check failed', { cause });
    this.name = 'WorkspaceModeCheckError';
  }
}

/** Unreadable local records cannot prove plaintext, so they count as evidence. */
export function hasLocalEncryptedEvidence(accountId: string, workspaceId: string): boolean {
  try {
    const evidence = readWorkspaceModeEvidence(localStorage, accountId, workspaceId);
    return evidence.encrypted || evidence.rejected;
  } catch {
    return true;
  }
}

// Existing names stay untouched here. A missing slug is repaired inline because
// workspace settings cannot be routed to until that slug exists.
/** Marks a slow slug check without treating an unanswered query as validation. */
const SLUG_CHECK_SLOW_MS = 8_000;
/** Bounds how long a workspace write may prevent Back/Cancel. */
const WORKSPACE_WRITE_STALE_MS = 15_000;
const pendingWorkspaceWrites = new WeakMap<object, Promise<unknown>>();

type SlugAvailabilityState =
  | { slug: string; status: 'checking' }
  | { slug: string; status: 'available' | 'unavailable' }
  | { slug: string; status: 'error'; message: string };

function trackWorkspaceWrite<T>(owner: object, write: Promise<T>): Promise<T> {
  pendingWorkspaceWrites.set(owner, write);
  const clear = () => {
    if (pendingWorkspaceWrites.get(owner) === write) pendingWorkspaceWrites.delete(owner);
  };
  void write.then(clear, clear);
  return write;
}

function releaseWorkspaceWrite(owner: object, write: Promise<unknown>): void {
  if (pendingWorkspaceWrites.get(owner) === write) pendingWorkspaceWrites.delete(owner);
}

function WorkspaceSlugAvailabilityProbe({
  slug,
  attempt,
  onResolved,
}: {
  slug: string;
  attempt: number;
  onResolved: (slug: string, available: boolean) => void;
}) {
  const analytics = useOnboardingAnalytics();
  const availability = useCloudQuery(cloudOperations.auth.isWorkspaceSlugAvailable, { slug });
  useEffect(() => {
    analytics.capture('onboarding/operation_started', {
      step: 'workspace',
      operation: 'slug_availability_check',
      attempt,
    });
  }, [analytics, attempt]);
  useEffect(() => {
    if (availability !== undefined) onResolved(slug, availability.available);
  }, [availability, onResolved, slug]);
  return null;
}

export function WorkspaceScreen({ onBack, onNext, autoConfirmWorkspaceId }: WorkspaceScreenProps) {
  const navigate = useNavigate();
  const { t } = useTranslation();
  const analytics = useOnboardingAnalytics();
  const platform = usePlatform();
  const encryptedCreationEnabled = useAtomValue(e2eeWorkspaceCreationFeatureEnabledAtom);
  const session = usePlatformSession();
  const accountId = session.status === 'authenticated' ? session.user.id : null;
  const workspaceState = usePlatformWorkspaces();
  const setWorkspaceContext = useSetAtom(setWorkspaceContextAtom);

  const workspaces = useMemo<WorkspaceListEntry[]>(
    () =>
      (workspaceState.status === 'ready' ? workspaceState.workspaces : []).map((workspace) => ({
        id: workspace.id,
        name: workspace.name,
        slug: workspace.slug ?? '',
        encrypted: isListedEncryptedWorkspace(workspace),
      })),
    [workspaceState]
  );
  const activeWorkspaceId =
    workspaceState.status === 'ready' ? workspaceState.activeWorkspaceId : null;
  const activeWorkspace =
    workspaces.find((workspace) => workspace.id === activeWorkspaceId) ?? null;

  const commitWorkspaceContext = useCallback(
    (workspace: WorkspaceListEntry | null) => {
      setWorkspaceContext({
        slug: workspace?.slug || null,
        workspaceId: workspace ? (workspace.id as WorkspaceId) : null,
      });
    },
    [setWorkspaceContext]
  );

  const [creating, setCreating] = useState(false);
  const [repairingWorkspaceId, setRepairingWorkspaceId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [writePending, setWritePending] = useState(() =>
    pendingWorkspaceWrites.has(platform.workspaces)
  );
  const [createError, setCreateError] = useState<string | null>(null);
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | null>(activeWorkspaceId);
  const [retryingWorkspaces, setRetryingWorkspaces] = useState(false);
  const [workspaceRetryError, setWorkspaceRetryError] = useState<string | null>(null);
  const repairingWorkspace =
    workspaces.find((workspace) => workspace.id === repairingWorkspaceId) ?? null;

  useEffect(() => {
    if (workspaceState.status === 'error') {
      console.error('[onboarding] Failed to load workspaces:', workspaceState.message);
      analytics.capture('onboarding/operation_failed', {
        step: 'workspace',
        operation: 'workspace_list',
        failure_code: 'workspace_list_failed',
        retryable: Boolean(platform.workspaces.retry),
      });
      return;
    }
    setWorkspaceRetryError(null);
  }, [analytics, platform.workspaces.retry, workspaceState]);

  const handleRetryWorkspaces = useCallback(() => {
    if (retryingWorkspaces) return;
    const retry = platform.workspaces.retry;
    if (!retry) {
      const error = new Error('Workspace reload is unavailable on this platform');
      console.error('[onboarding] Failed to retry workspace loading:', error);
      setWorkspaceRetryError(error.message);
      return;
    }
    setRetryingWorkspaces(true);
    setWorkspaceRetryError(null);
    analytics.capture('onboarding/operation_started', {
      step: 'workspace',
      operation: 'workspace_list_retry',
    });
    void retry()
      .then(() => {
        analytics.capture('onboarding/operation_succeeded', {
          step: 'workspace',
          operation: 'workspace_list_retry',
        });
      })
      .catch((error: unknown) => {
        console.error('[onboarding] Failed to retry workspace loading:', error);
        analytics.capture('onboarding/operation_failed', {
          step: 'workspace',
          operation: 'workspace_list_retry',
          failure_code: 'workspace_list_retry_failed',
          retryable: true,
        });
        setWorkspaceRetryError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        setRetryingWorkspaces(false);
      });
  }, [analytics, platform.workspaces, retryingWorkspaces]);

  // A write can outlive this phase after Back. Re-entering the step must join
  // that write instead of issuing a competing setActive mutation.
  useEffect(() => {
    const pending = pendingWorkspaceWrites.get(platform.workspaces);
    if (!pending) return undefined;
    let mounted = true;
    setSaving(false);
    setWritePending(true);
    const settle = () => {
      clearTimeout(staleTimer);
      if (mounted) setWritePending(false);
    };
    const staleTimer = setTimeout(() => {
      if (!mounted) return;
      const error = new Error(
        'The previous workspace request is still pending. You can try again.'
      );
      console.error('[onboarding] Previous workspace request timed out:', error);
      releaseWorkspaceWrite(platform.workspaces, pending);
      setWritePending(false);
    }, WORKSPACE_WRITE_STALE_MS);
    void pending.then(settle, settle);
    return () => {
      mounted = false;
      clearTimeout(staleTimer);
    };
  }, [platform.workspaces]);

  // Only a READY empty list opens the create form; while the list is loading
  // or failed, the form must not pose as "you have no workspaces".
  const workspacesReadyEmpty =
    workspaceState.status === 'ready' && workspaceState.workspaces.length === 0;
  useEffect(() => {
    if (workspacesReadyEmpty) {
      setRepairingWorkspaceId(null);
      setCreating(true);
    }
  }, [workspacesReadyEmpty]);

  // Default-select the active workspace once it loads, so the user can
  // immediately confirm and proceed without an extra click. A slug-less
  // workspace can never be confirmed, so pre-selecting it would just arm a
  // dead Next button.
  useEffect(() => {
    if (selectedWorkspaceId === null && activeWorkspace?.slug) {
      setSelectedWorkspaceId(activeWorkspace.id);
    }
  }, [activeWorkspace, selectedWorkspaceId]);

  // Incremented per write attempt so a late-settling promise from a superseded
  // attempt can never commit or navigate.
  const writeAttemptRef = useRef(0);
  useEffect(
    () => () => {
      writeAttemptRef.current += 1;
    },
    []
  );

  const [newName, setNewName] = useState('');
  // null = follow the auto-suggested slug derived from the name. A user edit
  // pins a manual draft; "Reset" clears back to null.
  const [slugDraft, setSlugDraft] = useState<string | null>(null);

  const suggestedSlug = useMemo(() => generateWorkspaceSlug(newName), [newName]);
  const newSlug = slugDraft ?? suggestedSlug;

  const shouldCheckAvailability = isUsableWorkspaceSlug(newSlug);
  const canCheckAvailability = creating && shouldCheckAvailability;
  const [slugAvailability, setSlugAvailability] = useState<SlugAvailabilityState | null>(null);
  const [slugCheckAttempt, setSlugCheckAttempt] = useState(0);
  const slugCheckBoundaryRef = useRef<ErrorBoundary>(null);
  const matchingSlugAvailability = slugAvailability?.slug === newSlug ? slugAvailability : null;
  const newSlugChecking =
    canCheckAvailability &&
    (matchingSlugAvailability === null || matchingSlugAvailability.status === 'checking');
  const newSlugAvailable = matchingSlugAvailability?.status === 'available';
  const newSlugCheckError =
    matchingSlugAvailability?.status === 'error' ? matchingSlugAvailability.message : null;
  const handleSlugAvailabilityResolved = useCallback(
    (slug: string, available: boolean) => {
      setSlugAvailability({ slug, status: available ? 'available' : 'unavailable' });
      analytics.capture('onboarding/operation_succeeded', {
        step: 'workspace',
        operation: 'slug_availability_check',
        attempt: slugCheckAttempt + 1,
        available,
      });
    },
    [analytics, slugCheckAttempt]
  );
  const handleRetrySlugCheck = useCallback(() => {
    if (!canCheckAvailability) return;
    setSlugAvailability({ slug: newSlug, status: 'checking' });
    analytics.capture('onboarding/operation_succeeded', {
      step: 'workspace',
      operation: 'slug_availability_retry_request',
      attempt: slugCheckAttempt + 2,
    });
    setSlugCheckAttempt((attempt) => attempt + 1);
    // This boundary intentionally has no fallback controls: query failures are
    // surfaced inline by WorkspaceScreenView. Its reset must therefore be
    // driven by the user's Retry button, not by an automatic `resetKeys` hop.
    slugCheckBoundaryRef.current?.resetErrorBoundary();
  }, [analytics, canCheckAvailability, newSlug, slugCheckAttempt]);
  const [newSlugCheckSlow, setNewSlugCheckSlow] = useState(false);
  useEffect(() => {
    if (!newSlugChecking) {
      setNewSlugCheckSlow(false);
      return undefined;
    }
    const timer = setTimeout(() => {
      setNewSlugCheckSlow(true);
      analytics.capture('onboarding/operation_failed', {
        step: 'workspace',
        operation: 'slug_availability_check',
        failure_code: 'slug_check_slow',
        attempt: slugCheckAttempt + 1,
        retryable: true,
      });
    }, SLUG_CHECK_SLOW_MS);
    return () => clearTimeout(timer);
  }, [analytics, newSlugChecking, slugCheckAttempt]);

  const newSlugError = useMemo<SlugError | null>(() => {
    if (!creating) return null;
    if (!newSlug) return 'required';
    const ruleError = getWorkspaceSlugRuleError(newSlug);
    if (ruleError) return ruleError;
    // Only a resolved answer can condemn a slug. A slow pending check is still
    // pending, never "taken" and never permission to bypass server validation.
    if (matchingSlugAvailability?.status === 'unavailable') {
      return 'unavailable';
    }
    return null;
  }, [creating, matchingSlugAvailability?.status, newSlug]);

  // One attempt per mount, spent by a manual confirm too; a failure leaves the list and its
  // toast for a manual retry.
  const autoConfirmedRef = useRef(false);
  const handleConfirmSelection = useCallback(() => {
    if (selectedWorkspaceId === null || writePending) return;
    autoConfirmedRef.current = true;
    const target = workspaces.find((workspace) => workspace.id === selectedWorkspaceId);
    if (!target?.slug) return;
    // Only a workspace that may be encrypted needs its mode before activation;
    // the workspace runtime verifies every other workspace in the background.
    const verifyMode = Boolean(
      platform.e2eeWorkspaces &&
      (target.encrypted || (accountId && hasLocalEncryptedEvidence(accountId, target.id)))
    );
    if (selectedWorkspaceId === activeWorkspaceId && !verifyMode) {
      commitWorkspaceContext(target);
      onNext();
      return;
    }
    setSaving(true);
    setWritePending(true);
    commitWorkspaceContext(null);
    const attempt = ++writeAttemptRef.current;
    analytics.capture('onboarding/operation_started', {
      step: 'workspace',
      operation: 'workspace_switch',
      attempt,
    });
    const switchWrite = trackWorkspaceWrite(
      platform.workspaces,
      (async () => {
        if (verifyMode && platform.e2eeWorkspaces) {
          try {
            const mode = await platform.e2eeWorkspaces.describe({
              workspaceId: selectedWorkspaceId,
            });
            if (!accountId || mode.workspaceId !== selectedWorkspaceId)
              throw new Error('Unknown workspace content mode');
            retainWorkspaceModeProof(localStorage, accountId, target.slug, mode);
            if ('contentMode' in mode && mode.contentMode === 'e2ee') return mode;
          } catch (error) {
            throw new WorkspaceModeCheckError(error);
          }
        }
        await platform.workspaces.setActive(selectedWorkspaceId);
        return null;
      })()
    );
    const staleTimer = setTimeout(() => {
      if (writeAttemptRef.current !== attempt) return;
      const error = new Error(
        t(
          'onboarding.workspace.timedOut',
          'The request is still pending. You can try again or go back.'
        )
      );
      console.error('[onboarding] Workspace switch timed out:', error);
      analytics.capture('onboarding/operation_failed', {
        step: 'workspace',
        operation: 'workspace_switch',
        failure_code: 'workspace_switch_timed_out',
        attempt,
        retryable: true,
      });
      writeAttemptRef.current += 1;
      releaseWorkspaceWrite(platform.workspaces, switchWrite);
      setSaving(false);
      setWritePending(false);
      toast.error(
        t('onboarding.workspace.switchFailed', 'Could not switch workspace. Try again.'),
        { description: error.message }
      );
    }, WORKSPACE_WRITE_STALE_MS);
    void switchWrite.then(
      (mode) => {
        clearTimeout(staleTimer);
        if (writeAttemptRef.current !== attempt) return;
        setSaving(false);
        setWritePending(false);
        analytics.capture('onboarding/operation_succeeded', {
          step: 'workspace',
          operation: 'workspace_switch',
          attempt,
        });
        if (mode?.contentMode === 'e2ee') {
          commitWorkspaceContext(null);
          void navigate({
            to: '/$workspaceName/chat',
            params: { workspaceName: target.slug },
          });
          return;
        }
        commitWorkspaceContext(target);
        onNext();
      },
      (error: unknown) => {
        clearTimeout(staleTimer);
        if (writeAttemptRef.current !== attempt) return;
        setSaving(false);
        setWritePending(false);
        console.error(
          '[onboarding] Failed to switch workspace:',
          error instanceof WorkspaceModeCheckError ? error.cause : error
        );
        analytics.capture('onboarding/operation_failed', {
          step: 'workspace',
          operation: 'workspace_switch',
          failure_code: 'workspace_switch_failed',
          attempt,
          retryable: true,
        });
        commitWorkspaceContext(activeWorkspace);
        toast.error(
          t('onboarding.workspace.switchFailed', 'Could not switch workspace. Try again.'),
          // Mode-check failures are internal codes; the generic copy stands alone.
          error instanceof WorkspaceModeCheckError
            ? undefined
            : { description: error instanceof Error ? error.message : String(error) }
        );
      }
    );
  }, [
    navigate,
    activeWorkspace,
    activeWorkspaceId,
    analytics,
    commitWorkspaceContext,
    onNext,
    platform.workspaces,
    platform.e2eeWorkspaces,
    accountId,
    selectedWorkspaceId,
    t,
    writePending,
    workspaces,
  ]);

  useEffect(() => {
    if (autoConfirmedRef.current || !autoConfirmWorkspaceId || writePending) return;
    if (creating || repairingWorkspaceId !== null) return;
    if (!workspaces.some((workspace) => workspace.id === autoConfirmWorkspaceId)) return;
    if (selectedWorkspaceId !== autoConfirmWorkspaceId) {
      setSelectedWorkspaceId(autoConfirmWorkspaceId);
      return;
    }
    handleConfirmSelection();
  }, [
    autoConfirmWorkspaceId,
    creating,
    handleConfirmSelection,
    repairingWorkspaceId,
    selectedWorkspaceId,
    workspaces,
    writePending,
  ]);

  const handleSubmitCreate = useCallback(() => {
    const trimmedName = newName.trim();
    if (
      writePending ||
      !trimmedName ||
      newSlugError !== null ||
      newSlugChecking ||
      !newSlugAvailable ||
      newSlugCheckError !== null
    ) {
      return;
    }
    setSaving(true);
    setWritePending(true);
    setCreateError(null);
    commitWorkspaceContext(null);
    const attempt = ++writeAttemptRef.current;
    const operation = repairingWorkspace ? 'workspace_slug_repair' : 'workspace_create';
    analytics.capture('onboarding/operation_started', {
      step: 'workspace',
      operation,
      attempt,
    });
    const createWrite = trackWorkspaceWrite(
      platform.workspaces,
      (async () => {
        if (repairingWorkspace) {
          if (!platform.workspaces.updateSlug) {
            throw new Error('Workspace handle updates are unavailable on this platform');
          }
          const updated = await platform.workspaces.updateSlug(repairingWorkspace.id, newSlug);
          if (writeAttemptRef.current !== attempt) return null;
          await platform.workspaces.setActive(updated.id);
          return updated;
        }
        if (!platform.workspaces.create) {
          throw new Error('Workspace creation is unavailable on this platform');
        }
        const created = await platform.workspaces.create({ name: trimmedName, slug: newSlug });
        if (writeAttemptRef.current !== attempt) return null;
        await platform.workspaces.setActive(created.id);
        return created;
      })()
    );
    const staleTimer = setTimeout(() => {
      if (writeAttemptRef.current !== attempt) return;
      const error = new Error(
        t(
          'onboarding.workspace.timedOut',
          'The request is still pending. You can try again or go back.'
        )
      );
      console.error(
        repairingWorkspace
          ? '[onboarding] Workspace handle update timed out:'
          : '[onboarding] Workspace creation timed out:',
        error
      );
      analytics.capture('onboarding/operation_failed', {
        step: 'workspace',
        operation,
        failure_code: repairingWorkspace
          ? 'workspace_slug_repair_timed_out'
          : 'workspace_create_timed_out',
        attempt,
        retryable: true,
      });
      writeAttemptRef.current += 1;
      releaseWorkspaceWrite(platform.workspaces, createWrite);
      setSaving(false);
      setWritePending(false);
      setCreateError(error.message);
    }, WORKSPACE_WRITE_STALE_MS);
    void createWrite.then(
      (created) => {
        clearTimeout(staleTimer);
        if (!created || writeAttemptRef.current !== attempt) return;
        setSaving(false);
        setWritePending(false);
        analytics.capture('onboarding/operation_succeeded', {
          step: 'workspace',
          operation,
          attempt,
        });
        commitWorkspaceContext({
          id: created.id,
          name: created.name,
          slug: created.slug ?? newSlug,
        });
        onNext();
      },
      (error: unknown) => {
        clearTimeout(staleTimer);
        if (writeAttemptRef.current !== attempt) return;
        setSaving(false);
        setWritePending(false);
        console.error(
          repairingWorkspace
            ? '[onboarding] Failed to save workspace handle:'
            : '[onboarding] Failed to create workspace:',
          error
        );
        analytics.capture('onboarding/operation_failed', {
          step: 'workspace',
          operation,
          failure_code: repairingWorkspace
            ? 'workspace_slug_repair_failed'
            : 'workspace_create_failed',
          attempt,
          retryable: true,
        });
        commitWorkspaceContext(activeWorkspace);
        // The error stays inline in the form: a toast disappears and leaves a
        // user with no workspaces without any visible way forward.
        setCreateError(error instanceof Error ? error.message : String(error));
      }
    );
  }, [
    activeWorkspace,
    analytics,
    commitWorkspaceContext,
    newName,
    newSlug,
    newSlugAvailable,
    newSlugCheckError,
    newSlugChecking,
    newSlugError,
    onNext,
    platform.workspaces,
    repairingWorkspace,
    t,
    writePending,
  ]);

  return (
    <>
      {canCheckAvailability ? (
        <ErrorBoundary
          ref={slugCheckBoundaryRef}
          name="OnboardingWorkspaceSlugCheck"
          fallbackRender={() => null}
          resetKeys={[newSlug, slugCheckAttempt]}
          propagateAuthErrors={false}
          onError={(error) => {
            console.error('[onboarding] Failed to verify workspace handle:', error);
            analytics.capture('onboarding/operation_failed', {
              step: 'workspace',
              operation: 'slug_availability_check',
              failure_code: 'slug_check_failed',
              attempt: slugCheckAttempt + 1,
              retryable: true,
            });
            setSlugAvailability({ slug: newSlug, status: 'error', message: error.message });
          }}
        >
          <WorkspaceSlugAvailabilityProbe
            key={`${newSlug}:${slugCheckAttempt}`}
            slug={newSlug}
            attempt={slugCheckAttempt + 1}
            onResolved={handleSlugAvailabilityResolved}
          />
        </ErrorBoundary>
      ) : null}
      <WorkspaceScreenView
        onOpenEncryptedCreation={
          encryptedCreationEnabled
            ? () => void navigate({ to: '/workspace/create', search: { allowExisting: true } })
            : undefined
        }
        workspaces={workspaces}
        workspacesStatus={workspaceState.status}
        workspacesError={
          workspaceRetryError ?? (workspaceState.status === 'error' ? workspaceState.message : null)
        }
        retryingWorkspaces={retryingWorkspaces}
        onRetryWorkspaces={handleRetryWorkspaces}
        selectedWorkspaceId={selectedWorkspaceId}
        creating={creating}
        repairingWorkspaceName={repairingWorkspace?.name ?? null}
        onStartCreate={() => {
          setRepairingWorkspaceId(null);
          setCreating(true);
          setNewName('');
          setSlugDraft(null);
          setSlugAvailability(null);
          setCreateError(null);
        }}
        onStartRepair={(workspaceId) => {
          const target = workspaces.find((workspace) => workspace.id === workspaceId);
          if (!target) return;
          setRepairingWorkspaceId(target.id);
          setCreating(true);
          setNewName(target.name);
          setSlugDraft(null);
          setSlugAvailability(null);
          setCreateError(null);
        }}
        onCancelCreate={() => {
          writeAttemptRef.current += 1;
          setCreateError(null);
          if (workspaces.length === 0) {
            // No list to fall back to — cancel leaves the step instead of
            // trapping the user in a form they cannot complete.
            onBack();
            return;
          }
          setRepairingWorkspaceId(null);
          setCreating(false);
        }}
        newName={newName}
        newSlug={newSlug}
        newSlugChecking={newSlugChecking}
        newSlugAvailable={newSlugAvailable}
        newSlugCheckSlow={newSlugCheckSlow}
        newSlugCheckError={newSlugCheckError}
        newSlugError={newSlugError}
        canResetSlug={slugDraft !== null && slugDraft !== suggestedSlug}
        onNewNameChange={(next) => {
          setCreateError(null);
          setNewName(next);
        }}
        onNewSlugChange={(next) => {
          setCreateError(null);
          setSlugDraft(normalizeWorkspaceSlugInput(next));
        }}
        onResetNewSlug={() => setSlugDraft(null)}
        onRetryNewSlugCheck={handleRetrySlugCheck}
        saving={saving}
        writePending={writePending}
        createError={createError}
        onSelectWorkspace={setSelectedWorkspaceId}
        onConfirmSelection={handleConfirmSelection}
        onSubmitCreate={handleSubmitCreate}
        onBack={() => {
          writeAttemptRef.current += 1;
          onBack();
        }}
      />
    </>
  );
}
