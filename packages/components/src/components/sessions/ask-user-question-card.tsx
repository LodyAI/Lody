import { useCallback } from 'react';
import { getServerNow } from '@lody/shared';
import {
  AskUserQuestionCard as PureAskUserQuestionCard,
  type AskUserQuestionCardMode,
  type AskUserQuestionCardProps as PureAskUserQuestionCardProps,
  type AskUserQuestionDraft,
} from '@lody/views/ask-user-question-card';
import { Dialog } from '@/ui/dialog';
import { Tooltip } from '@/ui/armed-overlays';
import { MarkdownRenderer } from '../ai-gui/markdown-renderer';

export type { AskUserQuestionCardMode, AskUserQuestionDraft };

export type AskUserQuestionCardProps = Pick<
  PureAskUserQuestionCardProps,
  'meta' | 'mode' | 'className'
>;

export function AskUserQuestionCard(props: AskUserQuestionCardProps) {
  const renderQuestionMarkdown = useCallback(
    (text: string, className: string | undefined) => (
      <MarkdownRenderer text={text} size="sm" className={className} allowImages={false} />
    ),
    []
  );

  return (
    <PureAskUserQuestionCard
      {...props}
      now={getServerNow}
      renderQuestionMarkdown={renderQuestionMarkdown}
      Dialog={Dialog}
      Tooltip={Tooltip}
    />
  );
}
