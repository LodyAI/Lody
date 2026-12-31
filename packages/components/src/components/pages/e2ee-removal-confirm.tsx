import * as stylex from '@stylexjs/stylex';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert } from '@lody/ui/alert';
import { Button } from '@lody/ui/button';
import { Field as UiField } from '@lody/ui/field';
import { Input } from '@lody/ui/input';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { text as type } from '@lody/ui/tokens/scales.stylex';
import { E2eeDiagnosticCode } from '@/components/e2ee-diagnostic-code';
import { toast } from '@/lib/toast';
import {
  workspaceRemovalRefusal,
  type WorkspaceRemovalRefusal,
} from '@/lib/workspace-removal-refusal';
import { E2eeStep } from '../e2ee/e2ee-step';
import type { E2eeWorkspaceRemoval } from './e2ee-workspace-removal';

/** After this long the submit button explains that the server is still answering. */
export const LOST_ACCESS_SLOW_MS = 10_000;
/** After this long a removal stops waiting: the workspace list decides, else unknown. */
export const LOST_ACCESS_BOUND_MS = 30_000;

type Phase =
  | { kind: 'idle' }
  | { kind: 'submitting'; slow: boolean }
  | { kind: 'unknown' }
  | ({ kind: 'refused' } & WorkspaceRemovalRefusal)
  | { kind: 'removed' };

const styles = stylex.create({
  lead: {
    margin: 0,
    color: colors.secondaryLabel,
    fontSize: type.subheadlineSize,
    lineHeight: type.subheadlineLeading,
  },
  // The size of the alert's text, whose paragraph cannot contain a disclosure.
  detail: {
    color: colors.secondaryLabel,
    fontSize: type.footnoteSize,
    lineHeight: type.footnoteLeading,
  },
});

/** The owner's ordinary deletion. Every outcome is reported as the server or the workspace
 * list confirms it; an unanswered one stays unknown. */
export function E2eeRemovalConfirm({
  workspaceId,
  workspaceName,
  removal,
  onCancel,
  onRemoved,
}: {
  workspaceId: string;
  workspaceName: string;
  removal: E2eeWorkspaceRemoval;
  onCancel: () => void;
  onRemoved: () => void;
}) {
  const { t } = useTranslation();
  const [typed, setTyped] = useState('');
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const submitting = phase.kind === 'submitting';
  const live = useRef(true);
  const attempt = useRef(0);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const clearTimers = () => {
    for (const timer of timers.current) clearTimeout(timer);
    timers.current = [];
  };
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      clearTimers();
    };
  }, []);
  // A confirmed removal stands even if refreshing the list fails afterwards.
  const refreshList = () => {
    try {
      removal.refresh();
    } catch (error) {
      console.warn('Workspace list refresh failed', error);
    }
  };
  const removed = () => {
    clearTimers();
    setPhase({ kind: 'removed' });
    refreshList();
  };
  /** The step is gone, so nothing but a toast can say it worked. */
  const removedAfterClose = () => {
    toast.success(t('e2ee.lostAccess.deleted', { workspace: workspaceName }));
    refreshList();
  };
  /** The workspace list settles an unanswered or failed request. */
  const reconcile = async (own: number, refusal: WorkspaceRemovalRefusal | null) => {
    const listed = await removal.listed(workspaceId);
    if (!live.current && attempt.current === own) {
      if (listed === false) removedAfterClose();
      else
        toast.error(
          t(
            refusal
              ? refusal.reason === 'billing'
                ? 'e2ee.lostAccess.refused.billing'
                : 'e2ee.lostAccess.refused.other'
              : 'e2ee.lostAccess.unknown'
          )
        );
    }
    if (!live.current || attempt.current !== own) return;
    if (listed === false) return removed();
    clearTimers();
    setPhase(refusal ? { kind: 'refused', ...refusal } : { kind: 'unknown' });
  };
  const submit = () => {
    const own = ++attempt.current;
    clearTimers();
    setPhase({ kind: 'submitting', slow: false });
    timers.current.push(
      setTimeout(() => {
        if (live.current && attempt.current === own) setPhase({ kind: 'submitting', slow: true });
      }, LOST_ACCESS_SLOW_MS),
      setTimeout(() => {
        if (live.current && attempt.current === own) void reconcile(own, null);
      }, LOST_ACCESS_BOUND_MS)
    );
    void removal.submit(workspaceId).then(
      () => {
        // A late success is still the truth, even after the page reported unknown.
        if (live.current) removed();
        else removedAfterClose();
      },
      (error: unknown) => {
        if (attempt.current !== own) return;
        void reconcile(own, workspaceRemovalRefusal(error));
      }
    );
  };

  if (phase.kind === 'removed')
    return (
      <E2eeStep
        testId="e2ee-lost-access-removed"
        title={t('e2ee.lostAccess.deleted', { workspace: workspaceName })}
        text={t('e2ee.lostAccess.removedFromList')}
        note={t('e2ee.lostAccess.cleanupPending')}
        actions={
          <Button size="large" onClick={onRemoved}>
            {t('e2ee.lostAccess.continue')}
          </Button>
        }
      />
    );

  const nameMatches = workspaceName.trim().length > 0 && typed === workspaceName;
  return (
    <div data-testid="e2ee-lost-access-confirm" data-lost-access-phase={phase.kind}>
      <E2eeStep
        title={t('e2ee.lostAccess.confirmDelete', { workspace: workspaceName })}
        note={t('e2ee.lostAccess.cleanupNotice')}
        actions={
          <Button
            size="large"
            variant="destructive"
            data-testid="e2ee-lost-access-submit"
            disabled={submitting || !nameMatches}
            onClick={submit}
          >
            {submitting ? (
              <>
                <Spinner size="small" label={null} />
                {t('common.processing')}
              </>
            ) : phase.kind === 'unknown' || phase.kind === 'refused' ? (
              t('e2ee.lostAccess.retry')
            ) : (
              t('workspace.danger.deleteWorkspace.confirmButton')
            )}
          </Button>
        }
        links={
          <Button variant="ghost" size="small" onClick={onCancel}>
            {t('common.cancel')}
          </Button>
        }
      >
        <Alert.Root tone="danger">
          <Alert.Description>
            {t('workspace.danger.deleteWorkspace.encryptedLoss')}
          </Alert.Description>
          <Alert.Description>
            {t('workspace.danger.deleteWorkspace.encryptedDownloaded')}
          </Alert.Description>
        </Alert.Root>
        <UiField.Root>
          <UiField.Label htmlFor="e2ee-lost-access-name">
            {t('workspace.danger.deleteWorkspace.typeToConfirm', { workspace: workspaceName })}
          </UiField.Label>
          <Input
            id="e2ee-lost-access-name"
            size="large"
            value={typed}
            disabled={submitting}
            onChange={(event) => setTyped(event.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
        </UiField.Root>
        {phase.kind === 'unknown' && (
          <Alert.Root tone="warning" data-testid="e2ee-lost-access-unknown">
            <Alert.Description>
              {t('e2ee.lostAccess.unknown', { workspace: workspaceName })}
            </Alert.Description>
          </Alert.Root>
        )}
        {phase.kind === 'refused' && (
          <Alert.Root tone="danger" data-testid="e2ee-lost-access-refused">
            <Alert.Description>
              {t(
                phase.reason === 'not-owner'
                  ? 'e2ee.lostAccess.refused.notOwner'
                  : phase.reason === 'billing'
                    ? 'e2ee.lostAccess.refused.billing'
                    : 'e2ee.lostAccess.refused.other'
              )}
            </Alert.Description>
            {phase.detail && (
              <div {...stylex.props(styles.detail)}>
                <E2eeDiagnosticCode code={phase.detail} />
              </div>
            )}
          </Alert.Root>
        )}
        {submitting && phase.slow && (
          <p role="status" {...stylex.props(styles.lead)}>
            {t('e2ee.lostAccess.slow')}
          </p>
        )}
      </E2eeStep>
    </div>
  );
}
