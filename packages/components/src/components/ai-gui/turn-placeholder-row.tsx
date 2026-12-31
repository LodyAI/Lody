import {
  PLACEHOLDER_CHARS_PER_LINE as CHARS_PER_LINE,
  MAX_ASSISTANT_LINES,
} from '@/lib/conversation-outline';
import { memo } from 'react';
import * as stylex from '@stylexjs/stylex';
import { text } from '@lody/ui/tokens/scales.stylex';
import type { TurnIndexRow } from '@/lib/conversation-view';
import { ConversationColumn } from '@/components/shared/conversation-column';
import { themeRadius, themeSpace } from '../../style/theme-scale.stylex';

/**
 * The row a turn renders while it is not hydrated: a quiet block whose height
 * approximates the hydrated turn so Virtua's offsets are close before the real
 * rows replace it, and whose head text keeps far-scrolled regions legible.
 *
 * Heights are estimates, not measurements — the hydrated rows re-measure the
 * moment they mount, which is the same path group expansion already exercises.
 */

const LINE_PX = 22;

const styles = stylex.create({
  column: {
    paddingBlock: themeSpace[2],
    '@media (min-width: 640px)': { paddingBlock: themeSpace[3] },
  },
  block: {
    borderRadius: themeRadius.md,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
  },
  head: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: text.subheadlineSize,
    lineHeight: '1.375',
    color: 'hsl(var(--muted-foreground) / 0.6)',
  },
});

export function estimatePlaceholderHeight(row: TurnIndexRow): number {
  const summary = row.summary;
  if (row.role === 'user') {
    const lines = summary ? Math.min(12, Math.ceil(summary.textChars / CHARS_PER_LINE)) : 2;
    return 44 + Math.max(1, lines) * LINE_PX;
  }
  if (row.role === 'assistant') {
    if (!summary) return 96 + Math.min(row.itemCount ?? 0, 12) * 28;
    const proseLines = Math.min(MAX_ASSISTANT_LINES, Math.ceil(summary.textChars / CHARS_PER_LINE));
    const activityRows = Math.min(8, summary.toolCalls + summary.thoughts);
    return 64 + proseLines * LINE_PX + activityRows * 28;
  }
  return 56;
}

export const TurnPlaceholderRow = memo(function TurnPlaceholderRow({ row }: { row: TurnIndexRow }) {
  const head = row.summary?.headText.replace(/\s+/g, ' ').trim().slice(0, 140) ?? '';
  return (
    <ConversationColumn className={stylex.props(styles.column).className}>
      <div
        data-turn-placeholder={row.role}
        aria-hidden
        {...stylex.props(styles.block)}
        style={{ minHeight: estimatePlaceholderHeight(row) }}
      >
        {head ? <div {...stylex.props(styles.head)}>{head}</div> : null}
      </div>
    </ConversationColumn>
  );
});
