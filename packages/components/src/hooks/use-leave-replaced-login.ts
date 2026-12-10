import { useEffect } from 'react';
import { useMatches, useNavigate } from '@tanstack/react-router';
import { useSetAtom } from 'jotai';
import { setWorkspaceContextAtom } from '@/atoms';
import { getAppCurrentPathWithSearch } from '@/lib/app-location';

/**
 * Another tab ended this login. Leaves account pages without signing out, because the stored
 * login may already be the next account's. Public pages handle a signed-out visitor themselves.
 */
export function useLeaveReplacedLogin(loginReplaced: boolean, signInInProgress: boolean) {
  const navigate = useNavigate();
  const setWorkspaceContext = useSetAtom(setWorkspaceContextAtom);
  const onAccountPage = useMatches({
    select: (matches) =>
      matches.some(({ routeId }) => /^\/(\$workspaceName|workspace)(\/|$)/.test(routeId)),
  });

  useEffect(() => {
    if (loginReplaced) setWorkspaceContext({ slug: null, workspaceId: null });
  }, [loginReplaced, setWorkspaceContext]);

  useEffect(() => {
    if (!loginReplaced || !onAccountPage || signInInProgress) return;
    void navigate({
      to: '/login',
      search: { redirect: getAppCurrentPathWithSearch() },
      replace: true,
    });
  }, [loginReplaced, navigate, onAccountPage, signInInProgress]);
}
