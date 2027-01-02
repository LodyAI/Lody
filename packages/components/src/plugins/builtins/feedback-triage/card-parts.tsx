import { memo } from 'react';
import * as stylex from '@stylexjs/stylex';
import {
  ChevronDown,
  CircleDot,
  GitPullRequest,
  GitPullRequestClosed,
  MessageSquareText,
  Shapes,
  UserPlus,
  X,
} from 'lucide-react';
import { useLody, type WorkspaceMemberSummary } from '@lody/plugin-sdk/client';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { Collapsible } from '@lody/ui/collapsible';
import { Menu } from '@lody/ui/menu';
import { ScrollArea } from '@lody/ui/scroll-area';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { duration, ease, space, text } from '@lody/ui/tokens/scales.stylex';
import type { TriageCard, TriageSourceKind } from '@lody/shared/plugins/feedback-triage';
import {
  SkillMarkdownFallback,
  renderInlineMarkdown,
} from '../../../components/settings/skill-markdown';
import { useStableNow } from '../../../hooks/use-stable-now';
import type { FeedbackTriageCopy } from './copy';
import { triageCardDate } from './triage-date';

const WIDE_CARD = '@container triage-card (min-width: 520px)';

const styles = stylex.create({
  icon: { width: '14px', height: '14px', flexShrink: 0 },
  sourceMark: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    flexShrink: 0,
    minWidth: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
    fontVariantNumeric: 'tabular-nums',
    color: colors.label,
    whiteSpace: 'nowrap',
  },
  sourceLink: {
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    fontFamily: 'inherit',
    cursor: 'pointer',
    textDecorationLine: { default: 'none', ':hover': 'underline' },
    textUnderlineOffset: '3px',
  },
  sourceIcon: { display: 'inline-flex', color: colors.secondaryLabel },
  face: {
    height: '100%',
    minHeight: 0,
    display: 'flex',
    flexDirection: 'column',
    containerType: 'inline-size',
    containerName: 'triage-card',
  },
  header: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    flexShrink: 0,
    paddingTop: { default: space[3], [WIDE_CARD]: space[4] },
    paddingInlineStart: { default: space[4], [WIDE_CARD]: space[8] },
    paddingInlineEnd: { default: space[2], [WIDE_CARD]: space[6] },
  },
  headerRepo: {
    flexGrow: 1,
    minWidth: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  scroll: {
    flex: '1 1 0%',
    minHeight: 0,
    width: '100%',
    maskImage: 'linear-gradient(to bottom, black calc(100% - 24px), transparent)',
  },
  body: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[6],
    paddingInline: { default: space[4], [WIDE_CARD]: space[8] },
    paddingTop: { default: space[3], [WIDE_CARD]: '20px' },
    paddingBottom: space[8],
  },
  lead: { display: 'flex', flexDirection: 'column', gap: space[3] },
  title: {
    margin: 0,
    fontSize: {
      default: text.titleSize,
      [WIDE_CARD]: 'calc(var(--ui-font-size, 14px) * 23 / 14)',
    },
    lineHeight: 1.28,
    fontWeight: 600,
    letterSpacing: '-0.02em',
    textWrap: 'balance',
    color: colors.label,
  },
  provenance: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: space[2],
    rowGap: space[1.5],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  date: { whiteSpace: 'nowrap' },
  summary: {
    margin: 0,
    fontSize: text.calloutSize,
    lineHeight: 1.6,
    color: colors.label,
    textWrap: 'pretty',
  },
  sections: { display: 'flex', flexDirection: 'column', gap: '20px' },
  // A record card: what each part is stays in its own column, so the eye can
  // run down the names and stop at the one it needs.
  section: {
    display: 'grid',
    gridTemplateColumns: { default: 'minmax(0, 1fr)', [WIDE_CARD]: '92px minmax(0, 1fr)' },
    columnGap: space[4],
    rowGap: space[1],
  },
  sectionName: {
    margin: 0,
    paddingTop: '2px',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
    color: colors.secondaryLabel,
  },
  sectionBody: { minWidth: 0, overflowWrap: 'anywhere' },
  excerptTrigger: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    paddingBlock: '2px',
    paddingInline: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: { default: colors.secondaryLabel, ':hover': colors.label },
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
    cursor: 'pointer',
  },
  excerptChevron: {
    transitionProperty: 'transform',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  excerptChevronOpen: { transform: 'rotate(180deg)' },
  excerpt: {
    margin: 0,
    paddingTop: space[2],
    fontSize: text.subheadlineSize,
    lineHeight: 1.6,
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    color: colors.secondaryLabel,
  },
  advice: {
    display: 'flex',
    alignItems: 'center',
    gap: space[3],
    flexShrink: 0,
    paddingBlock: space[3],
    paddingInlineStart: { default: space[4], [WIDE_CARD]: space[8] },
    paddingInlineEnd: space[3],
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 3.5%)`,
    fontSize: text.footnoteSize,
    lineHeight: 1.5,
  },
  adviceText: { flexGrow: 1, minWidth: 0, margin: 0, color: colors.secondaryLabel },
  adviceVerdict: { fontWeight: 600, color: colors.label },
  adviceReason: {
    display: '-webkit-box',
    WebkitBoxOrient: 'vertical',
    WebkitLineClamp: 2,
    overflow: 'hidden',
  },
});

export function sourceLabel(kind: TriageSourceKind, copy: FeedbackTriageCopy): string {
  switch (kind) {
    case 'github_issue':
      return copy.source.issue;
    case 'github_pr':
      return copy.source.pr;
    case 'lody_feedback':
      return copy.source.mcp;
    case 'custom':
      return copy.source.custom;
  }
}

function SourceIcon({ kind }: { kind: TriageSourceKind }) {
  if (kind === 'github_issue') return <CircleDot {...stylex.props(styles.icon)} />;
  if (kind === 'github_pr') return <GitPullRequest {...stylex.props(styles.icon)} />;
  if (kind === 'lody_feedback') return <MessageSquareText {...stylex.props(styles.icon)} />;
  return <Shapes {...stylex.props(styles.icon)} />;
}

/** Where a card came from, on every surface that shows one. With a link, it opens the source. */
export function SourceMark({
  kind,
  sourceId,
  url,
  copy,
}: {
  kind: TriageSourceKind;
  sourceId: string;
  url?: string;
  copy: FeedbackTriageCopy;
}) {
  const lody = useLody();
  const content = (
    <>
      <span aria-hidden="true" {...stylex.props(styles.sourceIcon)}>
        <SourceIcon kind={kind} />
      </span>
      {sourceLabel(kind, copy)} {sourceId}
    </>
  );
  if (!url) return <span {...stylex.props(styles.sourceMark)}>{content}</span>;
  return (
    <button
      type="button"
      title={copy.actions.openSource}
      onClick={() => void lody.ui.openExternalUrl(url)}
      {...stylex.props(styles.sourceMark, styles.sourceLink)}
    >
      {content}
    </button>
  );
}

export function PriorityBadge({ priority }: { priority: TriageCard['priority'] }) {
  if (!priority) return null;
  const tone = priority === 'p0' ? 'danger' : priority === 'p1' ? 'warning' : 'neutral';
  return <Badge tone={tone}>{priority.toUpperCase()}</Badge>;
}

export function CardDate({ card, copy }: { card: TriageCard; copy: FeedbackTriageCopy }) {
  const date = triageCardDate(card, useStableNow(), copy.locale);
  return (
    <time dateTime={date.iso} title={date.absolute} {...stylex.props(styles.date)}>
      {copy.sections[date.kind](date.relative)}
    </time>
  );
}

export function AssignMenu({
  card,
  members,
  copy,
  onAssign,
}: {
  card: TriageCard;
  members: readonly WorkspaceMemberSummary[];
  copy: FeedbackTriageCopy;
  onAssign: (card: TriageCard, member: WorkspaceMemberSummary | null) => void;
}) {
  return (
    <Menu.Root>
      <Menu.Trigger
        render={
          <Button size="mini" variant="ghost" aria-label={copy.actions.assign}>
            <UserPlus {...stylex.props(styles.icon)} />
            {card.assignee?.name ?? card.assignee?.userId ?? copy.actions.assign}
          </Button>
        }
      />
      <Menu.Content align="end">
        {card.assignee ? (
          <Menu.Item onClick={() => onAssign(card, null)}>
            <X {...stylex.props(styles.icon)} />
            {copy.actions.unassign}
          </Menu.Item>
        ) : null}
        {members.length === 0 ? (
          <Menu.Item disabled>{copy.actions.noMembers}</Menu.Item>
        ) : (
          members.map((member) => (
            <Menu.Item key={member.userId} onClick={() => onAssign(card, member)}>
              {member.displayName}
            </Menu.Item>
          ))
        )}
      </Menu.Content>
    </Menu.Root>
  );
}

/**
 * Everything printed on one card.
 *
 * Memoized: a drag re-renders the deck on every pointer move, and none of this
 * changes while a card is moving.
 */
export const TriageCardFace = memo(function TriageCardFace({
  card,
  copy,
  members,
  leftLabel,
  rightLabel,
  onAssign,
  onOpenSession,
  onClosePr,
}: {
  card: TriageCard;
  copy: FeedbackTriageCopy;
  members: readonly WorkspaceMemberSummary[];
  leftLabel: string;
  rightLabel: string;
  onAssign: (card: TriageCard, member: WorkspaceMemberSummary | null) => void;
  onOpenSession: (sessionId: string) => void;
  /** Set only when this card's pull request can be closed from here. */
  onClosePr?: () => void;
}) {
  const suggestedLabel =
    card.suggestedAction === 'left'
      ? leftLabel
      : card.suggestedAction === 'right'
        ? rightLabel
        : copy.actions.skip;

  return (
    <div {...stylex.props(styles.face)}>
      <div {...stylex.props(styles.header)}>
        <SourceMark kind={card.sourceKind} sourceId={card.sourceId} url={card.url} copy={copy} />
        <PriorityBadge priority={card.priority} />
        <span {...stylex.props(styles.headerRepo)}>{card.repo}</span>
        {onClosePr ? (
          <Button
            size="mini"
            variant="ghost"
            tone="destructive"
            data-testid="triage-close-pr"
            onClick={onClosePr}
          >
            <GitPullRequestClosed {...stylex.props(styles.icon)} />
            {copy.actions.closePr}
          </Button>
        ) : null}
        <AssignMenu card={card} members={members} copy={copy} onAssign={onAssign} />
      </div>

      <ScrollArea {...stylex.props(styles.scroll)}>
        <div {...stylex.props(styles.body)}>
          <div {...stylex.props(styles.lead)}>
            <h2 {...stylex.props(styles.title)}>{card.title}</h2>
            <div {...stylex.props(styles.provenance)}>
              {card.author ? <span>@{card.author}</span> : null}
              <CardDate card={card} copy={copy} />
              {card.labels.map((label) => (
                <Badge key={label}>{label}</Badge>
              ))}
            </div>
          </div>

          <p {...stylex.props(styles.summary)}>{renderInlineMarkdown(card.summary, 'summary')}</p>

          <div {...stylex.props(styles.sections)}>
            {card.background.trim() ? (
              <section {...stylex.props(styles.section)}>
                <h3 {...stylex.props(styles.sectionName)}>{copy.sections.background}</h3>
                <div {...stylex.props(styles.sectionBody)}>
                  <SkillMarkdownFallback content={card.background} size="reading" />
                </div>
              </section>
            ) : null}
            {card.nextSteps.trim() ? (
              <section {...stylex.props(styles.section)}>
                <h3 {...stylex.props(styles.sectionName)}>{copy.sections.nextSteps}</h3>
                <div {...stylex.props(styles.sectionBody)}>
                  <SkillMarkdownFallback content={card.nextSteps} size="reading" />
                </div>
              </section>
            ) : null}
            {card.rawExcerpt?.trim() ? (
              <Collapsible.Root>
                <Collapsible.Trigger
                  render={(props, state) => (
                    <button {...props} type="button" {...stylex.props(styles.excerptTrigger)}>
                      {copy.sections.originalExcerpt}
                      <ChevronDown
                        {...stylex.props(
                          styles.icon,
                          styles.excerptChevron,
                          state.open && styles.excerptChevronOpen
                        )}
                      />
                    </button>
                  )}
                />
                <Collapsible.Panel>
                  <p data-text-selectable {...stylex.props(styles.excerpt)}>
                    {card.rawExcerpt}
                  </p>
                </Collapsible.Panel>
              </Collapsible.Root>
            ) : null}
          </div>
        </div>
      </ScrollArea>

      {card.suggestedAction || card.createdBySessionId ? (
        <div {...stylex.props(styles.advice)}>
          <div {...stylex.props(styles.adviceText)}>
            {card.suggestedAction ? (
              <span {...stylex.props(styles.adviceVerdict)}>
                {copy.sections.suggests(suggestedLabel)}
              </span>
            ) : null}
            {card.suggestedReason ? (
              <span title={card.suggestedReason} {...stylex.props(styles.adviceReason)}>
                {card.suggestedReason}
              </span>
            ) : null}
          </div>
          {card.createdBySessionId ? (
            <Button
              size="mini"
              variant="ghost"
              onClick={() => onOpenSession(card.createdBySessionId!)}
            >
              {copy.actions.analyzerSession}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});
