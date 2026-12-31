import { useContext, useLayoutEffect } from 'react';
import { useSetAtom } from 'jotai';
import { useCloudAction, usePlatform } from '@lody/platform/react';
import { joinRequestsAtom } from '@/atoms/member-join-standing';
import { useAnswerMemberJoin } from '@/hooks/use-answer-member-join';
import { useMemberJoinRequests } from '@/hooks/use-member-join-requests';
import { useOpenSettings } from '@/hooks/use-open-settings';
import { useWorkspaceName } from '@/hooks/use-workspace-name';
import { cloudOperations } from '@/lib/cloud-api-operations';
import { WorkspaceWindowOwnerContext } from '@/lib/desktop-window';
import type { MemberJoinRequest } from '@/lib/e2ee-member-join-trust';
import { isNativeAppShell } from '@/lib/native-platform';
import { nothingElseAsks } from '@/lib/nothing-else-asks';
import { notifyE2eeLedgerChanged } from '../providers/e2ee-runtime-notifications';
import { E2eeMemberJoinQuestion } from './e2ee/e2ee-member-join-question';

const NOBODY: readonly MemberJoinRequest[] = [];

/** Asks an owner or admin about people who want to join the open workspace, whichever page
 * they are on. The question opens by itself once for each person; Home, the gear and
 * Settings remind of them after that, from what is read here (`joinRequestsAtom`). Key it by
 * account and workspace. */
export function E2eeJoinRequests({
  workspaceId,
  accountId,
}: {
  workspaceId: string;
  accountId: string;
}) {
  const { openSettings } = useOpenSettings();
  const refreshSeat = useCloudAction(cloudOperations.billing.refreshWorkspaceSeatInvitePreview);
  const runtime = usePlatform().e2eeWorkspaces?.runtime;
  const workspaceName = useWorkspaceName(workspaceId);
  /** Of several windows on this workspace, one asks. */
  const asksHere = useContext(WorkspaceWindowOwnerContext);
  const { joins, lettingIn, loading, refresh } = useMemberJoinRequests({
    runtime,
    workspaceId,
    onlyIfManager: true,
    onRead: ({ items }) => {
      settle(items);
      const next = items.find((request) => !standing.has(request.requestId));
      if (!next || !asksHere || !nothingElseAsks()) return;
      mark(next, 'asked');
      ask(next);
    },
  });
  const { standing, asking, ask, mark, allow, decline, settle } = useAnswerMemberJoin({
    surface: 'window',
    runtime,
    workspaceId,
    workspaceName,
    refresh,
    onAdmitted: () => notifyE2eeLedgerChanged(accountId, workspaceId),
  });
  const checkSeat = () => refreshSeat({ workspaceId }).finally(refresh);
  const publish = useSetAtom(joinRequestsAtom);
  const items = loading ? undefined : (joins?.items ?? NOBODY);
  // Before the paint, so that nothing shows who waits in the workspace that was open before.
  useLayoutEffect(() => {
    publish({ accountId, workspaceId, items });
    return () => publish(null);
  }, [publish, accountId, workspaceId, items]);
  return (
    <E2eeMemberJoinQuestion
      runtime={runtime}
      workspaceId={workspaceId}
      workspaceName={workspaceName}
      request={joins?.items.find(({ requestId }) => requestId === asking?.requestId) ?? null}
      seatPreview={joins?.seatPreview}
      lettingIn={lettingIn}
      onAllow={allow}
      onDecline={decline}
      onClose={() => ask(null)}
      onOpenBilling={
        isNativeAppShell()
          ? undefined
          : () => {
              ask(null);
              openSettings('billing');
            }
      }
      onCheckPayment={checkSeat}
      onCheckPrice={checkSeat}
    />
  );
}
