import { getSessionRoomId, type SessionId } from '@lody/shared';
import type { SessionLink } from '@lody/shared/session-link';
import { useAtomValue, useStore } from 'jotai';
import { useCallback, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { sessionMetaAtomFamily } from '@/atoms/doc-meta';
import { currentWorkspaceIdAtom } from '@/atoms/workspace-context';
import { SessionLinkProvider } from '@/components/ai-gui/session-link-context';
import { openSessionDeepLink } from '@/lib/session-deep-link';
import type { SessionNavigationTarget } from '@/lib/session-navigation';
import { toast } from '@/lib/toast';

/**
 * Conversation links anywhere on a Bot page (its stream, threads and the
 * conversations in the side panel) open beside the Bot. The panel can only show
 * conversations of this workspace, so any other target leaves or says why not.
 */
export function BotConversationLinks({
  conversationId,
  onOpen,
  children,
}: {
  /** The Bot's own conversation, which already fills the page. */
  conversationId: string;
  onOpen: (sessionId: SessionId) => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const store = useStore();
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const navigate = useCallback(
    (target: SessionNavigationTarget & Pick<SessionLink, 'workspaceId'>) => {
      if (target.workspaceId && target.workspaceId !== workspaceId) {
        openSessionDeepLink(target);
        return;
      }
      const targetId = (target.tabSessionId ?? target.sessionId) as SessionId;
      if (targetId === conversationId) return;
      if (!store.get(sessionMetaAtomFamily(getSessionRoomId(targetId)))) {
        toast.error(t('deepLink.openFailed', 'Unable to open this conversation.'));
        return;
      }
      onOpen(targetId);
    },
    [conversationId, onOpen, store, t, workspaceId]
  );
  return (
    <SessionLinkProvider enabled onNavigate={navigate}>
      {children}
    </SessionLinkProvider>
  );
}
