import * as stylex from '@stylexjs/stylex';
import { ExternalLink, RotateCcw, Trash2 } from 'lucide-react';
import { useLody, type WorkspaceMemberSummary } from '@lody/plugin-sdk/client';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import type { TriageCard } from '@lody/shared/plugins/feedback-triage';
import { renderInlineMarkdown } from '../../../components/settings/skill-markdown';
import { AssignMenu, PriorityBadge, SourceMark } from './card-parts';
import type { FeedbackTriageCopy } from './copy';

const styles = stylex.create({
  page: {
    boxSizing: 'border-box',
    width: '100%',
    maxWidth: '880px',
    marginInline: 'auto',
    paddingInline: space[4],
    paddingBlock: space[4],
  },
  records: {
    margin: 0,
    padding: 0,
    listStyleType: 'none',
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.card,
    overflow: 'hidden',
  },
  row: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
    paddingInline: space[4],
    paddingBlock: space[3],
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
  },
  rowRuled: {
    backgroundImage: `linear-gradient(${colors.separator}, ${colors.separator})`,
    backgroundSize: 'calc(100% - 32px) 1px',
    backgroundPosition: '16px 0',
    backgroundRepeat: 'no-repeat',
  },
  head: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
  },
  group: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space[2] },
  actions: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space[1] },
  title: {
    margin: 0,
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    fontWeight: 500,
    color: colors.label,
  },
  summary: {
    margin: 0,
    display: '-webkit-box',
    WebkitBoxOrient: 'vertical',
    WebkitLineClamp: 2,
    overflow: 'hidden',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
  },
  icon: { width: '14px', height: '14px', flexShrink: 0 },
});

function statusLabel(card: TriageCard, copy: FeedbackTriageCopy): string {
  switch (card.status) {
    case 'dispatched':
      return card.dispatchedActionLabel ?? copy.tabs.dispatched;
    case 'skipped':
      return copy.tabs.skipped;
    case 'archived':
      return copy.status.archived;
    case 'pending':
      return copy.status.pending;
  }
}

export function TriageList({
  cards,
  copy,
  members,
  onAssign,
  onRestore,
  onDelete,
  onOpenSession,
}: {
  cards: readonly TriageCard[];
  copy: FeedbackTriageCopy;
  members: readonly WorkspaceMemberSummary[];
  onAssign: (card: TriageCard, member: WorkspaceMemberSummary | null) => void;
  onRestore: (card: TriageCard) => void;
  onDelete: (card: TriageCard) => void;
  onOpenSession: (sessionId: string) => void;
}) {
  const lody = useLody();
  return (
    <div {...stylex.props(styles.page)}>
      <ul {...stylex.props(styles.records)}>
        {cards.map((card, index) => (
          <li key={card.sourceKey} {...stylex.props(styles.row, index > 0 && styles.rowRuled)}>
            <div {...stylex.props(styles.head)}>
              <div {...stylex.props(styles.group)}>
                <SourceMark kind={card.sourceKind} sourceId={card.sourceId} copy={copy} />
                <PriorityBadge priority={card.priority} />
                <Badge tone={card.status === 'dispatched' ? 'running' : 'neutral'}>
                  {statusLabel(card, copy)}
                </Badge>
              </div>
              <div {...stylex.props(styles.actions)}>
                {card.dispatchedSessionId ? (
                  <Button
                    size="mini"
                    variant="secondary"
                    onClick={() => onOpenSession(card.dispatchedSessionId!)}
                  >
                    {copy.actions.openSession}
                  </Button>
                ) : null}
                {card.status !== 'pending' ? (
                  <Button size="mini" variant="ghost" onClick={() => onRestore(card)}>
                    <RotateCcw {...stylex.props(styles.icon)} />
                    {copy.actions.restore}
                  </Button>
                ) : null}
                <AssignMenu card={card} members={members} copy={copy} onAssign={onAssign} />
                {card.url ? (
                  <Button
                    icon
                    size="mini"
                    variant="ghost"
                    aria-label={copy.actions.openSource}
                    title={copy.actions.openSource}
                    onClick={() => void lody.ui.openExternalUrl(card.url!)}
                  >
                    <ExternalLink {...stylex.props(styles.icon)} />
                  </Button>
                ) : null}
                <Button
                  icon
                  size="mini"
                  variant="ghost"
                  aria-label={copy.actions.delete}
                  title={copy.actions.delete}
                  onClick={() => onDelete(card)}
                >
                  <Trash2 {...stylex.props(styles.icon)} />
                </Button>
              </div>
            </div>
            <h3 {...stylex.props(styles.title)}>{card.title}</h3>
            <p {...stylex.props(styles.summary)}>{renderInlineMarkdown(card.summary, 'summary')}</p>
          </li>
        ))}
      </ul>
    </div>
  );
}
