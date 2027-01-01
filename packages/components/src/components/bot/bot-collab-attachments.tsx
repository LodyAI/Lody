import type { BotCollabAttachment, SessionId } from '@lody/shared';
import { useMemo } from 'react';
import { ImageGroupBubble, SessionFileGroup } from '@/components/ai-gui/view';

type CollabFile = Extract<BotCollabAttachment, { type: 'file' }>;
type CollabImage = Extract<BotCollabAttachment, { type: 'image' }>;

/**
 * Attachments of a request or its reply, readable by both people from the sender's
 * storage. `fullTextFileId` names the file that carries the whole of a long message;
 * it gets its own row so it never counts against the attachments beside it.
 */
export function BotCollabAttachments({
  requestId,
  attachments,
  fullTextFileId,
  align = 'start',
}: {
  requestId: string;
  attachments: readonly BotCollabAttachment[] | undefined;
  fullTextFileId?: string;
  align?: 'start' | 'end';
}) {
  const { images, files, fullText } = useMemo(() => {
    const all = attachments ?? [];
    const isFile = (item: BotCollabAttachment): item is CollabFile => item.type === 'file';
    return {
      images: all.filter((item): item is CollabImage => item.type === 'image'),
      files: all.filter(isFile).filter((file) => file.fileId !== fullTextFileId),
      fullText: all.filter(isFile).filter((file) => file.fileId === fullTextFileId),
    };
  }, [attachments, fullTextFileId]);
  const sessionId = attachments?.[0]?.storageSessionId as SessionId | undefined;
  if (!sessionId) return null;
  return (
    <>
      {fullText.length > 0 ? (
        <SessionFileGroup files={fullText} sessionId={sessionId} align={align} />
      ) : null}
      {images.length > 0 ? (
        <ImageGroupBubble
          content={{ type: 'image_group', images }}
          sessionId={sessionId}
          messageId={`bot_collab:${requestId}`}
          itemIndex={0}
          align={align}
        />
      ) : null}
      {files.length > 0 ? (
        <SessionFileGroup files={files} sessionId={sessionId} align={align} />
      ) : null}
    </>
  );
}
