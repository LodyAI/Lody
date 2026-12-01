import { isCoordinatorSession, type SessionMeta } from '@lody/shared';
import { useRouter } from '@tanstack/react-router';
import { useAtomValue } from 'jotai';
import { useCallback } from 'react';
import { developerModeEnabledAtom } from '@/atoms/settings';
import { currentWorkspaceSlugAtom } from '@/atoms/workspace-context';

/**
 * "Switch Bot" for a workspace Bot conversation (Developer mode): opens the
 * standalone Bot start page (`context=chat&coordinator=true`) so the user can
 * pick another host machine or agent and start a fresh unbound Bot session.
 * The workspace stays bound to the current Bot until a new one is started.
 */
export function useChangeCoordinatorAction(
  session: Pick<SessionMeta, 'coordinator'>
): (() => void) | undefined {
  const developerMode = useAtomValue(developerModeEnabledAtom);
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const router = useRouter();
  const enabled = developerMode && isCoordinatorSession(session);
  const changeCoordinator = useCallback(() => {
    if (!workspaceSlug) return;
    void router.navigate({
      to: '/$workspaceName/chat',
      params: { workspaceName: workspaceSlug },
      search: { context: 'chat', coordinator: true },
    });
  }, [router, workspaceSlug]);
  return enabled ? changeCoordinator : undefined;
}
