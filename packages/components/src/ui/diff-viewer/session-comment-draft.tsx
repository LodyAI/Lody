'use client';

import { useCallback } from 'react';
import {
  SessionCommentDraft as PureSessionCommentDraft,
  type CommentUserView,
} from '@lody/views/diff-viewer';
import { UserAvatar } from '@/components/user-avatar';
import type { CommentAnchor, CommentUser } from './session-comment-types';

interface SessionCommentDraftProps {
  anchor: CommentAnchor;
  currentUser?: CommentUser | null;
  prLinked?: boolean;
  onSubmitToGitHub?: (input: { anchor: CommentAnchor; body: string }) => void | Promise<void>;
  onCancel?: () => void;
  className?: string;
}

export function SessionCommentDraft(props: SessionCommentDraftProps) {
  const renderAvatar = useCallback(
    (user: CommentUserView) => (
      <UserAvatar
        user={{ id: user.id, name: user.name ?? undefined, image: user.image ?? undefined }}
        size="small"
      />
    ),
    []
  );

  return <PureSessionCommentDraft {...props} renderAvatar={renderAvatar} />;
}
