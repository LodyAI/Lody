import { isCoordinatorSession, type SessionMeta } from '@lody/shared';
import { useRouter } from '@tanstack/react-router';
import { useAtomValue } from 'jotai';
import { useCallback } from 'react';
import { botModeFeatureEnabledAtom } from '@/atoms/settings';
import { currentWorkspaceSlugAtom } from '@/atoms/workspace-context';

/**
 * "Switch Bot" for a workspace Bot conversation: opens the standalone Bot
 * onboarding page (`context=chat&coordinator=true`) so the user can configure
 * and start a fresh unbound Bot session.
 */
export function useChangeCoordinatorAction(
  session: Pick<SessionMeta, 'coordinator'>
): (() => void) | undefined {
  const botModeEnabled = useAtomValue(botModeFeatureEnabledAtom);
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const router = useRouter();
  const enabled = botModeEnabled && isCoordinatorSession(session);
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
