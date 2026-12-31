import { useEffect, useRef } from 'react';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import { useNavigate } from '@tanstack/react-router';
import type { E2eeMemberReplies } from '@lody/cloud-api';
import type { E2eeMemberKeyDelivery, E2eeWorkspaceRuntime } from '@lody/platform';
import { currentWorkspaceSlugAtom } from '@/atoms';
import {
  askedMemberJoinAtom,
  memberAdmissionsAtom,
  memberJoinStandingAtom,
  type MemberJoinStanding,
} from '@/atoms/member-join-standing';
import { seatBillingErrorKey } from '@/components/settings/billing-errors';
import { rememberE2eeFirstApproval } from '@/lib/e2ee-device-notes';
import { joiningDeviceId } from '@/lib/e2ee-joining-device';
import { memberJoinName } from '@/lib/e2ee-member-join-name';
import { classifyMemberJoinTrust, type MemberJoinRequest } from '@/lib/e2ee-member-join-trust';
import { retireMemberInviteLink } from '@/lib/e2ee-member-offer';
import { teamChangeFailureKey } from '@/lib/e2ee-team-change-failure';
import { followMemberKeyDelivery } from '@/lib/follow-member-key-delivery';
import { nothingElseAsks } from '@/lib/nothing-else-asks';
import { toast } from '@/lib/toast';
import { memberJoinToastId, useMemberJoinLogin } from './use-member-join-login';

type Runtime = Partial<
  Pick<
    E2eeWorkspaceRuntime,
    | 'managementState'
    | 'approveMemberJoin'
    | 'rejectMemberJoin'
    | 'memberKeyDeliveries'
    | 'retryMemberKeyDelivery'
  >
>;

const failureKey = (error: unknown) =>
  seatBillingErrorKey(error) ?? teamChangeFailureKey(error, 'e2ee.team.retryOriginal');

/**
 * Asks about people who wait to join, and answers them. The question has closed by the time
 * either answer runs, so what comes of it is told by toast, wherever the person is by then,
 * and `standing` lets every surface show it at once. An answer that did not go through is
 * never sent again from its toast: who waits and what a seat costs may have changed since,
 * so the toast leads back to the question.
 */
export function useAnswerMemberJoin({
  surface,
  runtime,
  workspaceId,
  workspaceName,
  refresh,
  onAdmitted,
}: {
  /** Where the question opens. */
  surface: 'window' | 'members';
  runtime: Runtime | undefined;
  workspaceId: string;
  workspaceName: string;
  /** Reads the requests again: the list as it is now explains what an answer came to. */
  refresh: () => Promise<E2eeMemberReplies['pending']>;
  onAdmitted: (delivery: E2eeMemberKeyDelivery | null) => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const slug = useAtomValue(currentWorkspaceSlugAtom);
  const sameLogin = useMemberJoinLogin();
  const [standing, setStanding] = useAtom(memberJoinStandingAtom);
  const [asked, setAsked] = useAtom(askedMemberJoinAtom);
  const setAdmissions = useSetAtom(memberAdmissionsAtom);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // It asks by itself, and only once: whoever leaves meanwhile finds the card on return.
      if (surface === 'window' && sameLogin())
        setAsked((last) => (last?.on === 'window' ? null : last));
    };
  }, [setAsked, surface, sameLogin]);
  const asking =
    asked?.on === surface && asked.request.workspaceId === workspaceId ? asked.request : null;
  const ask = (request: MemberJoinRequest | null) => {
    if (sameLogin()) setAsked(request && { request, on: surface });
  };
  const mark = (request: MemberJoinRequest, state: MemberJoinStanding) =>
    setStanding((previous) => new Map(previous).set(request.requestId, { state, request }));

  const openMembers = () => {
    if (slug)
      void navigate({ to: '/$workspaceName/settings/people', params: { workspaceName: slug } });
  };

  /** Opens the question again where it was asked, or in Settings, Members once that surface
   * is gone or has something else in front of it. */
  const review = (request: MemberJoinRequest) => {
    if (!sameLogin()) return;
    toast.dismiss(memberJoinToastId(request));
    mark(request, 'asked');
    const here = mounted.current && (surface === 'members' || nothingElseAsks());
    setAsked({ request, on: here ? surface : 'members' });
    if (!here) openMembers();
  };
  const reviewAction = (request: MemberJoinRequest) => ({
    label: t('e2ee.joinRequest.review'),
    onClick: () => review(request),
  });

  /** Another admin answered, or the person took the request back. */
  const gone = (request: MemberJoinRequest) => {
    mark(request, 'asked');
    toast(t('e2ee.joinRequest.gone', { name: memberJoinName(t, request) }), {
      id: memberJoinToastId(request),
    });
  };

  const explain = async (request: MemberJoinRequest, error: unknown) => {
    const fresh = await refresh().catch(() => null);
    if (!sameLogin()) return;
    const now = fresh?.items.find(({ requestId }) => requestId === request.requestId);
    if (fresh && !now) {
      gone(request);
      return;
    }
    mark(request, 'failed');
    toast.error(
      t(now ? 'e2ee.joinRequest.stillWaiting' : 'e2ee.joinRequest.unconfirmed', {
        name: memberJoinName(t, request),
      }),
      {
        id: memberJoinToastId(request),
        // The workspace may have filled since the question was asked.
        description: t(now?.memberLimitReached ? 'e2ee.team.memberLimit' : failureKey(error)),
        duration: 0,
        action: reviewAction(request),
      }
    );
  };

  const allow = async (request: MemberJoinRequest) => {
    if (!sameLogin()) return;
    const { requestId, keyPackageHex } = request;
    const name = memberJoinName(t, request);
    const admit = (running: boolean) =>
      setAdmissions((all) => {
        const answered = all.get(workspaceId)?.answered ?? 0;
        return new Map(all).set(workspaceId, {
          name,
          running,
          answered: running ? answered : answered + 1,
        });
      });
    mark(request, 'allowing');
    admit(true);
    toast(t('e2ee.joinRequest.keepOpen'), { id: memberJoinToastId(request), duration: 0 });
    // A join request names no device; the new device adds its own name.
    void rememberE2eeFirstApproval(
      runtime!,
      workspaceId,
      joiningDeviceId(keyPackageHex) ?? undefined
    );
    let delivery: E2eeMemberKeyDelivery | null = null;
    try {
      const result = await runtime!.approveMemberJoin!(
        workspaceId,
        requestId,
        'explicit',
        keyPackageHex
      );
      // The approval is saved but its commit is not confirmed; asking again continues it.
      if (!result.admitted) throw new Error('e2ee_member_approval_unconfirmed');
      if (result.keyDelivery) delivery = { requestId, state: result.keyDelivery };
    } catch (error) {
      if (!sameLogin()) return;
      admit(false);
      await explain(request, error);
      return;
    }
    if (!sameLogin()) return;
    mark(request, 'answered');
    admit(false);
    onAdmitted(delivery);
    await followMemberKeyDelivery({
      t,
      sameLogin,
      runtime: runtime!,
      workspaceId,
      requestId,
      toastId: memberJoinToastId(request),
      joined: t('e2ee.joinRequest.joined', { name, workspace: workspaceName }),
      notYet: t('e2ee.joinRequest.notYet', { name, workspace: workspaceName }),
    });
  };

  const decline = async (request: MemberJoinRequest) => {
    if (!sameLogin()) return;
    const id = memberJoinToastId(request);
    const name = memberJoinName(t, request);
    toast.dismiss(id);
    mark(request, 'answered');
    try {
      const { state } = await runtime!.rejectMemberJoin!(workspaceId, request.requestId);
      if (!sameLogin()) return;
      if (state === 'allowed') {
        // This device signed their admission before, so nothing was refused.
        mark(request, 'failed');
        toast.warning(t('e2ee.joinRequest.alreadyAllowed', { name }), {
          id,
          description: t('e2ee.joinRequest.alreadyAllowedHelp'),
          duration: 0,
          action: reviewAction(request),
        });
        return;
      }
    } catch (error) {
      if (sameLogin()) await explain(request, error);
      return;
    }
    // Whoever was refused cannot ask again with this link, so “Copy link” makes another one.
    // Settings reads the link as it renders, and this renders it.
    retireMemberInviteLink(workspaceId, request.offer.token);
    mark(request, 'answered');
    // The question about a request that failed the check has offered a new link already.
    if (classifyMemberJoinTrust(workspaceId, request) === 'tampered') return;
    toast(t('e2ee.joinRequest.notLetIn', { name }), {
      id,
      description: t('e2ee.joinRequest.notLetInHelp'),
      duration: 10_000,
      // In Members, the button is on the page already.
      action:
        surface === 'members' && mounted.current
          ? undefined
          : {
              label: t('e2ee.invite.newLink'),
              onClick: () => {
                if (!sameLogin()) return;
                toast.dismiss(id);
                openMembers();
              },
            },
    });
  };

  return {
    standing,
    /** Whom this surface asks about now. */
    asking,
    ask,
    mark,
    allow,
    decline,
    /** Says who left the list while the question or a failed answer about them is on screen. */
    settle: (items: readonly MemberJoinRequest[]) => {
      const left = (request: MemberJoinRequest) =>
        request.workspaceId === workspaceId &&
        !items.some(({ requestId }) => requestId === request.requestId);
      for (const { state, request } of standing.values())
        if (state === 'failed' && left(request)) gone(request);
      if (asking && left(asking)) {
        gone(asking);
        ask(null);
      }
    },
  };
}
