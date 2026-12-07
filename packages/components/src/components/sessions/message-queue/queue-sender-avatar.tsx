import { useMemo } from 'react';
import { useAtomValue } from 'jotai';
import { selectAtom } from 'jotai/utils';
import {
  getSessionRoomId,
  readSessionBotProfile,
  type SessionBotProfile,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import { sessionMetaAtomFamily } from '@/atoms/doc-meta';
import { BotAuthorAvatar } from '@/components/ai-gui/message-author-identity';
import { UserAvatar } from '@/components/user-avatar';
import { useWorkspaceSenderProfile } from '@/hooks/use-workspace-sender-profile';

const selectBotProfile = (session: SessionMeta | null | undefined): SessionBotProfile | null =>
  readSessionBotProfile(session);

const isSameBotProfile = (a: SessionBotProfile | null, b: SessionBotProfile | null): boolean =>
  a === b || (a !== null && b !== null && a.name === b.name && a.avatarUrl === b.avatarUrl);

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

/** Shows the Bot's circular avatar on queued rows sent from a coordinator Bot session. */
export function QueueBotSenderAvatar({ sourceSessionId }: { sourceSessionId: SessionId }) {
  const botProfileAtom = useMemo(
    () =>
      selectAtom(
        sessionMetaAtomFamily(getSessionRoomId(sourceSessionId)),
        selectBotProfile,
        isSameBotProfile
      ),
    [sourceSessionId]
  );
  const botProfile = useAtomValue(botProfileAtom);
  if (!botProfile) return null;
  return (
    <span title={botProfile.name}>
      <BotAuthorAvatar avatarUrl={botProfile.avatarUrl} size="small" />
    </span>
  );
}
