import { useEffect } from 'react';
import { useMatches, useNavigate } from '@tanstack/react-router';
import { useSetAtom } from 'jotai';
import { setWorkspaceContextAtom } from '@/atoms';

/**
 * Another tab ended this login. Leaves account pages without signing out, because the stored
 * login may already be the next account's, and without a return path, which would open the
 * previous account's workspace for it. Public pages handle a signed-out visitor themselves.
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
    void navigate({ to: '/login', replace: true });
  }, [loginReplaced, navigate, onAccountPage, signInInProgress]);
}
