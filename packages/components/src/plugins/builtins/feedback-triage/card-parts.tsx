import { memo } from 'react';
import * as stylex from '@stylexjs/stylex';
import {
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  CircleDot,
  ExternalLink,
  GitPullRequest,
  History,
  MessageSquareText,
  Shapes,
  SkipForward,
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
import type { FeedbackTriageCopy } from './copy';

const WIDE_CARD = '@container triage-card (min-width: 520px)';

/** How much of each waiting card shows above the one in front of it. */
export const CARD_TAB_HEIGHT = 38;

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
  sourceIcon: { display: 'inline-flex', color: colors.secondaryLabel },
  face: {
    height: '100%',
    minHeight: 0,
    display: 'flex',
    flexDirection: 'column',
    containerType: 'inline-size',
    containerName: 'triage-card',
  },
  tab: {
    boxSizing: 'border-box',
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    height: `${CARD_TAB_HEIGHT}px`,
    paddingInlineStart: space[4],
    paddingInlineEnd: space[2],
    flexShrink: 0,
  },
  tabDetail: { position: 'relative', flexGrow: 1, minWidth: 0, height: '16px' },
  tabText: {
    position: 'absolute',
    inset: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    transitionProperty: 'opacity',
    transitionDuration: duration.regular,
    transitionTimingFunction: ease.standard,
  },
  hidden: { opacity: 0 },
  tabActions: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1],
    flexShrink: 0,
    transitionProperty: 'opacity',
    transitionDuration: duration.regular,
    transitionTimingFunction: ease.standard,
  },
  // Out of the way, so a waiting card's title runs the width of its line.
  tabActionsAway: { position: 'absolute', insetInlineEnd: space[2], opacity: 0 },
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
    paddingInline: { default: space[4], [WIDE_CARD]: '28px' },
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
    alignItems: 'flex-start',
    gap: space[3],
    flexShrink: 0,
    paddingBlock: space[3],
    paddingInlineStart: { default: space[4], [WIDE_CARD]: '28px' },
    paddingInlineEnd: space[3],
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 3.5%)`,
    fontSize: text.footnoteSize,
    lineHeight: 1.5,
  },
  adviceMark: { display: 'inline-flex', paddingTop: '2px', color: colors.accent },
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

/** Where a card came from, written the same way on every surface that shows one. */
export function SourceMark({
  kind,
  sourceId,
  copy,
}: {
  kind: TriageSourceKind;
  sourceId: string;
  copy: FeedbackTriageCopy;
}) {
  return (
    <span {...stylex.props(styles.sourceMark)}>
      <span aria-hidden="true" {...stylex.props(styles.sourceIcon)}>
        <SourceIcon kind={kind} />
      </span>
      {sourceLabel(kind, copy)} {sourceId}
    </span>
  );
}

export function PriorityBadge({ priority }: { priority: TriageCard['priority'] }) {
  if (!priority) return null;
  const tone = priority === 'p0' ? 'danger' : priority === 'p1' ? 'warning' : 'neutral';
  return <Badge tone={tone}>{priority.toUpperCase()}</Badge>;
}

export function formatCompactDate(raw: string | undefined): string | null {
  const value = raw?.trim();
  if (!value) return null;
  const time = /^\d+$/.test(value)
    ? Number(value) * (value.length <= 10 ? 1000 : 1)
    : Date.parse(value);
  if (!Number.isFinite(time)) return null;
  const date = new Date(time);
  return `${date.getMonth() + 1}/${date.getDate()}`;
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
            {card.assigneeName ?? copy.actions.assign}
          </Button>
        }
      />
      <Menu.Content align="end">
        {card.assigneeUserId ? (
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

function AdviceIcon({ action }: { action: NonNullable<TriageCard['suggestedAction']> }) {
  if (action === 'left') return <ArrowLeft {...stylex.props(styles.icon)} />;
  if (action === 'right') return <ArrowRight {...stylex.props(styles.icon)} />;
  return <SkipForward {...stylex.props(styles.icon)} />;
}

/**
 * Everything printed on one card. A waiting card shows only its top line above
 * the card in front, so that line carries the title until the card arrives.
 *
 * Memoized: a drag re-renders the deck on every pointer move, and none of this
 * changes while a card is moving.
 */
export const TriageCardFace = memo(function TriageCardFace({
  card,
  front,
  copy,
  members,
  leftLabel,
  rightLabel,
  onAssign,
  onOpenSession,
}: {
  card: TriageCard;
  front: boolean;
  copy: FeedbackTriageCopy;
  members: readonly WorkspaceMemberSummary[];
  leftLabel: string;
  rightLabel: string;
  onAssign: (card: TriageCard, member: WorkspaceMemberSummary | null) => void;
  onOpenSession: (sessionId: string) => void;
}) {
  const lody = useLody();
  const date = formatCompactDate(card.sourceCreatedAt);
  const suggestedLabel =
    card.suggestedAction === 'left'
      ? leftLabel
      : card.suggestedAction === 'right'
        ? rightLabel
        : copy.actions.skip;

  return (
    <div {...stylex.props(styles.face)}>
      <div {...stylex.props(styles.tab)}>
        <SourceMark kind={card.sourceKind} sourceId={card.sourceId} copy={copy} />
        <PriorityBadge priority={card.priority} />
        <span {...stylex.props(styles.tabDetail)}>
          <span {...stylex.props(styles.tabText, !front && styles.hidden)}>{card.repo}</span>
          <span aria-hidden="true" {...stylex.props(styles.tabText, front && styles.hidden)}>
            {card.title}
          </span>
        </span>
        <span {...stylex.props(styles.tabActions, !front && styles.tabActionsAway)}>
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
        </span>
      </div>

      <ScrollArea {...stylex.props(styles.scroll)}>
        <div {...stylex.props(styles.body)}>
          <div {...stylex.props(styles.lead)}>
            <h2 {...stylex.props(styles.title)}>{card.title}</h2>
            {card.author || date || card.labels.length > 0 ? (
              <div {...stylex.props(styles.provenance)}>
                {card.author ? <span>@{card.author}</span> : null}
                {date ? <span>{date}</span> : null}
                {card.labels.map((label) => (
                  <Badge key={label}>{label}</Badge>
                ))}
              </div>
            ) : null}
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
          {card.suggestedAction ? (
            <span aria-hidden="true" {...stylex.props(styles.adviceMark)}>
              <AdviceIcon action={card.suggestedAction} />
            </span>
          ) : null}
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
              icon
              size="mini"
              variant="ghost"
              aria-label={copy.actions.analyzerSession}
              title={copy.actions.analyzerSession}
              onClick={() => onOpenSession(card.createdBySessionId!)}
            >
              <History {...stylex.props(styles.icon)} />
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});
