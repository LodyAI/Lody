import type { ReactNode } from 'react';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import { usePlatform } from '@lody/platform/react';
import { Button } from '@lody/ui/button';
import {
  askedMemberJoinAtom,
  joinRequestsAtom,
  memberJoinStandingAtom,
} from '@/atoms/member-join-standing';
import { memberJoinToastId } from '@/hooks/use-member-join-login';
import { useWorkspaceName } from '@/hooks/use-workspace-name';
import { memberJoinName } from '@/lib/e2ee-member-join-name';
import { classifyMemberJoinTrust } from '@/lib/e2ee-member-join-trust';
import { toast } from '@/lib/toast';
import { E2eeFirstAnswerSettled, useWaitsForFirstAnswer } from './e2ee/e2ee-first-answers';
import { E2eeNoticeCard } from './e2ee/e2ee-notice-card';

/** Home reminder for an owner or admin while someone waits to join this workspace. Review
 * opens the question of `E2eeJoinRequests`, which also reads who waits. `children` is the
 * next prompt, shown only while nobody waits. */
export function E2eeJoinRequestNotice({
  workspaceId,
  accountId,
  children,
}: {
  workspaceId: string;
  accountId: string;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const reads = usePlatform().e2eeWorkspaces?.runtime?.memberJoinRequests !== undefined;
  const workspaceName = useWorkspaceName(workspaceId);
  const waits = useWaitsForFirstAnswer();
  const known = useAtomValue(joinRequestsAtom);
  const [standing, setStanding] = useAtom(memberJoinStandingAtom);
  const setAsked = useSetAtom(askedMemberJoinAtom);
  const items =
    known?.workspaceId === workspaceId && known.accountId === accountId ? known.items : undefined;
  const next = items?.find(({ requestId }) =>
    [undefined, 'asked', 'failed'].includes(standing.get(requestId)?.state)
  );
  // Wait for the answer: the next prompt must not appear and then be replaced by this one.
  if (!next) return waits && reads && !items ? null : children;
  const trust = classifyMemberJoinTrust(workspaceId, next);
  return (
    <>
      <E2eeFirstAnswerSettled />
      <E2eeNoticeCard
        role="status"
        testId="e2ee-join-request-notice"
        title={t('e2ee.joinRequest.waiting', {
          name: memberJoinName(t, next),
          workspace: workspaceName,
        })}
        text={
          trust === 'verified'
            ? t('e2ee.joinRequest.usedLink', { email: next.applicantEmail })
            : trust === 'tampered'
              ? t('e2ee.joinRequest.notYourLink')
              : next.applicantEmail
        }
        actions={
          <>
            <Button
              size="small"
              variant="secondary"
              data-testid="e2ee-join-review"
              onClick={() => setAsked({ request: next, on: 'window' })}
            >
              {t('e2ee.joinRequest.review')}
            </Button>
            <Button
              size="small"
              variant="ghost"
              data-testid="e2ee-join-later"
              onClick={() => {
                toast.dismiss(memberJoinToastId(next));
                setStanding((all) =>
                  new Map(all).set(next.requestId, { state: 'later', request: next })
                );
              }}
            >
              {t('e2ee.auto.later')}
            </Button>
          </>
        }
      />
    </>
  );
}
