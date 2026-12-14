import { useAtomValue } from 'jotai';
import { getSessionRoomId, type SessionId, type WorkspaceId } from '@lody/shared';
import { sessionMetaAtomFamily } from '@/atoms/doc-meta';
import { BotAuthorAvatar } from '@/components/ai-gui/message-author-identity';
import { UserAvatar } from '@/components/user-avatar';
import { useBotProfileForSession } from '@/hooks/use-workspace-bots-catalog';
import { useWorkspaceSenderProfile } from '@/hooks/use-workspace-sender-profile';

/** The sender's face on a queued row, resolved like the conversation's own sender avatars. */
export function QueueSenderAvatar({
  userId,
  userName,
  workspaceId,
}: {
  userId: string | undefined;
  userName?: string;
  workspaceId: WorkspaceId | null | undefined;
}) {
  const profile = useWorkspaceSenderProfile({ userId, workspaceId });
  return (
    <UserAvatar
      size="small"
      user={profile ?? (userName ? { id: userId, name: userName } : undefined)}
    />
  );
}

/** Shows the Bot's circular avatar on queued rows sent from a Bot session. */
export function QueueBotSenderAvatar({ sourceSessionId }: { sourceSessionId: SessionId }) {
  const sourceMeta = useAtomValue(sessionMetaAtomFamily(getSessionRoomId(sourceSessionId)));
  const botProfile = useBotProfileForSession(sourceMeta, sourceSessionId);
  if (!botProfile) return null;
  return (
    <span title={botProfile.name}>
      <BotAuthorAvatar avatarUrl={botProfile.avatarUrl} size="small" />
    </span>
  );
}
