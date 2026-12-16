'use client';

import type { CommentReferencePayload } from '@lody/shared';
import { CommentReferenceCard as BaseCommentReferenceCard } from '@lody/views/conversation/reference-cards';
import { FileIcon } from '@/components/icons/file-icons';

interface CommentReferenceCardProps {
  reference: CommentReferencePayload;
  onClick?: () => void;
  className?: string;
}

export function CommentReferenceCard({ reference, onClick, className }: CommentReferenceCardProps) {
  return (
    <BaseCommentReferenceCard
      reference={reference}
      onClick={onClick}
      className={className}
      renderFileIcon={(filePath, iconClassName) => (
        <FileIcon filePath={filePath} className={iconClassName} />
      )}
    />
  );
}
