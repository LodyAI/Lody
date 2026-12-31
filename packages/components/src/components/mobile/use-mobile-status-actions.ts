import { useCallback } from 'react';
import { useStore } from 'jotai';
import { usePlatform } from '@lody/platform/react';
import { useTranslation } from 'react-i18next';
import type { SessionId } from '@lody/shared';
import { useSessionActions } from '@/hooks/use-session-actions';
import { useOrganization } from '@/hooks/useOrganization';
import { useStatusViewWritable } from '@/hooks/use-status-view-writable';
import { toast } from '@/lib/toast';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { isSessionEditableToUser, type SessionMachineRecord } from '@/lib/session-visibility';
import { runStatusActionWithUndo } from '@/lib/session-action-undo';
import {
  useVisibleLocalProjectKeySet,
  useVisibleMachineIdSet,
} from '@/hooks/use-visible-session-metas';
import {
  useMoveToFocusWithConfirmation,
  useSettleSessionWithConfirmation,
  useSnoozeSessionWithConfirmation,
} from '@/components/sessions/session-sub-conversation-confirmation';

export { planStatusUndo, statusFieldsOf, type StatusFields } from '@/lib/session-action-undo';

/** Later / Settle / Move to Focus with the shared sub-conversation question and Undo. */
export function useMobileStatusActions() {
  const { t } = useTranslation();
  const store = useStore();
  const { snoozeSession, settleSession, moveSessionToFocus, updateSessionMetadata } =
    useSessionActions();

  const report = useCallback((error: unknown) => {
    toast.error(error instanceof Error ? error.message : String(error));
  }, []);

  const snooze = useSnoozeSessionWithConfirmation((sessionId, snoozedUntil, options) =>
    runStatusActionWithUndo({
      store,
      sessionId,
      includeOpenedSessions: options?.includeOpenedSessions === true,
      run: () => snoozeSession(sessionId, snoozedUntil, options),
      updateSessionMetadata,
      notice: t('chat.mobileHome.status.movedToLater', 'Moved to Later'),
      undoLabel: t('common.undo', 'Undo'),
      onError: report,
    })
  );
  const settle = useSettleSessionWithConfirmation((sessionId, options) =>
    runStatusActionWithUndo({
      store,
      sessionId,
      includeOpenedSessions: options?.includeOpenedSessions === true,
      run: () => settleSession(sessionId, options),
      updateSessionMetadata,
      notice: t('chat.mobileHome.status.settled', 'Settled'),
      undoLabel: t('common.undo', 'Undo'),
      onError: report,
    })
  );
  const focus = useMoveToFocusWithConfirmation(moveSessionToFocus);

  const snoozeWithUndo = useCallback(
    (sessionId: string, until: number) => {
      void snooze(sessionId as SessionId, until).catch(report);
    },
    [report, snooze]
  );
  const settleWithUndo = useCallback(
    (sessionId: string) => {
      void settle(sessionId as SessionId).catch(report);
    },
    [report, settle]
  );
  const moveToFocus = useCallback(
    (sessionId: string) => {
      void focus(sessionId as SessionId).catch(report);
    },
    [focus, report]
  );

  return { snooze: snoozeWithUndo, settle: settleWithUndo, moveToFocus, report };
}

/**
 * Whether status actions may be offered: never to a read-only member, otherwise
 * the session-management guard's predicate (see the design note's limits).
 */
export function useCanManageSessionStatus(
  session: SessionMachineRecord | null | undefined
): boolean {
  const platform = usePlatform();
  const writable = useStatusViewWritable(useOrganization().role);
  const { visibleMachineIds, ownedMachineIds, openLocalProjectMachineIds } =
    useVisibleMachineIdSet();
  const { visibleLocalProjectKeys } = useVisibleLocalProjectKeySet();
  const accountId = useWorkspaceLocalAccountId();
  if (!session || !writable) return false;
  if (platform.kind === 'local') return true;
  return isSessionEditableToUser(
    session,
    visibleMachineIds,
    visibleLocalProjectKeys,
    accountId,
    ownedMachineIds,
    openLocalProjectMachineIds
  );
}
