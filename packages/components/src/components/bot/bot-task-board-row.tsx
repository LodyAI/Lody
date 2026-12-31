import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, ease, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { ChevronDown, ChevronRight, TextSearch } from 'lucide-react';
import { useId, useState, type ComponentPropsWithoutRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { startSessionMentionDrag } from '@/lib/session-mention-drag';
import { Tooltip } from '@/ui/armed-overlays';
import { botSurface } from './bot-surface';

/** Shared by section headings so their dots and labels sit on the rows' columns. */
const LEAD_WIDTH = 24;
const NARROW_BOARD = '@container board (max-width: 440px)';
/** Sub-tasks share one inset panel, so only the levels inside it indent. */
const TREE_INDENT = 20;
const levelInset = (depth: number) => `${Math.max(0, depth - 1) * TREE_INDENT}px`;

const styles = stylex.create({
  list: {
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.card,
    overflow: 'hidden',
  },
  item: {
    position: 'relative',
    minWidth: 0,
    borderTopWidth: { default: 1, ':first-child': 0 },
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
  },
  nestedItem: { borderTopWidth: 0 },
  /** Starts at the parent's title, so the panel reads as part of that task. */
  subtasks: {
    minWidth: 0,
    marginInlineStart: {
      default: `calc(${space[2]} + ${LEAD_WIDTH}px)`,
      [NARROW_BOARD]: space[3],
    },
    marginInlineEnd: space[2],
    marginBlockEnd: space[2],
    paddingBlock: 2,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    overflow: 'hidden',
  },
  nestedRow: { paddingBlock: 6 },
  nestedTitle: { fontSize: text.footnoteSize, fontWeight: 500 },
  level: (inset: string) => ({
    paddingInlineStart: `calc(${space[2]} + ${inset})`,
  }),
  // Every row is these two fixed lines; anything longer waits in the details.
  row: {
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    minWidth: 0,
    paddingBlock: space[2],
    paddingInline: space[2],
    transitionProperty: 'background-color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  lead: {
    position: 'relative',
    zIndex: 1,
    alignSelf: 'flex-start',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: LEAD_WIDTH,
    height: text.bodyLeading,
    flexShrink: 0,
  },
  leadColumn: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 2,
    flexShrink: 0,
  },
  disclosure: {
    position: 'relative',
    zIndex: 1,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: LEAD_WIDTH,
    height: 22,
  },
  leadDot: {
    width: 4,
    height: 4,
    borderRadius: radius.full,
    backgroundColor: colors.tertiaryLabel,
  },
  main: {
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    flex: 1,
    minWidth: 0,
  },
  titleLine: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    height: text.bodyLeading,
    minWidth: 0,
  },
  subLine: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    height: 22,
    minWidth: 0,
    overflowX: 'clip',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  context: { display: 'inline-flex', flexShrink: 1, maxWidth: '45%', minWidth: 0 },
  update: {
    flex: 1,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  updateStrong: { color: colors.label },
  updateError: { color: colors.destructive },
  hiddenWhenNarrow: { display: { default: 'inline-flex', [NARROW_BOARD]: 'none' } },
  updateHiddenWhenNarrow: { display: { default: 'block', [NARROW_BOARD]: 'none' } },
  title: {
    minWidth: 0,
    margin: 0,
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    fontFamily: 'inherit',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 600,
    color: colors.label,
    textAlign: 'start',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    flex: 1,
  },
  // Stretches the title's hit area over the row; real controls sit above it.
  titleButton: {
    cursor: 'pointer',
    '::after': { content: '""', position: 'absolute', inset: 0 },
  },
  titleQuiet: { color: colors.secondaryLabel, fontWeight: 500 },
  // A fixed column after the actions, so times line up whatever a row offers.
  status: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    minWidth: 56,
    gap: space[1.5],
    flexShrink: 0,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontVariantNumeric: 'tabular-nums',
    color: colors.tertiaryLabel,
    whiteSpace: 'nowrap',
  },
  statusBesideActions: { minWidth: { default: 56, [NARROW_BOARD]: 0 } },
  subEnd: {
    position: 'relative',
    zIndex: 1,
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    flexShrink: 0,
    marginInlineStart: 'auto',
  },
  controls: {
    position: 'relative',
    zIndex: 1,
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    flexShrink: 0,
  },
  details: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    minWidth: 0,
    paddingBlockEnd: space[3],
    paddingInlineEnd: space[3],
  },
  // Continues the title column: row inset + lead + gap.
  detailsLevel: (inset: string) => ({
    paddingInlineStart: `calc(${space[2]} + ${LEAD_WIDTH}px + ${space[1.5]} + ${inset})`,
  }),
});

/** One card holding every record of a section, separated by rules. */
export function BotTaskBoardList({
  needsYou = false,
  children,
  ...rest
}: { needsYou?: boolean; children: ReactNode } & Omit<
  ComponentPropsWithoutRef<'div'>,
  'className' | 'style'
>) {
  return (
    <div {...rest} {...stylex.props(styles.list, needsYou && botSurface.cardNeedsYouRing)}>
      {children}
    </div>
  );
}

/** The sub-tasks of one top-level task, set into its card as a quieter block. */
export function BotTaskSubtasks({ children }: { children: ReactNode }) {
  return (
    <div data-bot-task-subtasks="" {...stylex.props(styles.subtasks, botSurface.subtleFill)}>
      {children}
    </div>
  );
}

/** Where a row sits in its tree, and the control that folds what it opened. */
export type BotTaskTreePlace = {
  readonly depth: number;
  readonly childCount: number;
  readonly expanded: boolean;
  readonly onToggle: () => void;
};

function TreeDisclosure({ childCount, expanded, onToggle }: BotTaskTreePlace) {
  const { t } = useTranslation();
  const label = expanded
    ? t('sessions.openedBy.collapseChildren', 'Collapse · {{count}} child sessions', {
        count: childCount,
      })
    : t('sessions.openedBy.expandChildren', 'Expand · {{count}} child sessions', {
        count: childCount,
      });
  const Chevron = expanded ? ChevronDown : ChevronRight;
  return (
    <span {...stylex.props(styles.disclosure)}>
      <Button
        icon
        size="mini"
        variant="ghost"
        labelColor={colors.tertiaryLabel}
        aria-label={label}
        title={label}
        aria-expanded={expanded}
        data-bot-task-tree-toggle=""
        onClick={onToggle}
      >
        <Chevron size={14} aria-hidden="true" />
      </Button>
    </span>
  );
}

/**
 * The board's only row shape: a lead column that locates the source message, a
 * title line, a one-line update, then actions, status and the details toggle. Tasks and
 * colleague messages share it, so every collapsed row has the same height.
 */
export function BotTaskBoardListRow({
  title,
  titleTooltip,
  quiet = false,
  mention,
  onOpen,
  onLocate,
  locateTurnId,
  status,
  context,
  badge,
  update,
  updateTone = 'default',
  subEnd,
  actions,
  details,
  detailsLabel,
  tree,
  ...rest
}: {
  title: ReactNode;
  titleTooltip?: string;
  quiet?: boolean;
  /** The conversation a drag of this row mentions elsewhere. */
  mention?: { sessionId: string; title: string };
  onOpen?: () => void;
  onLocate?: () => void;
  locateTurnId?: string;
  status?: ReactNode;
  /** Where the work runs; a narrow panel drops it in favour of the update. */
  context?: ReactNode;
  badge?: ReactNode;
  /** One line while collapsed; `details` carries the full text once expanded. */
  update?: string | null;
  updateTone?: 'default' | 'strong' | 'error';
  subEnd?: ReactNode;
  actions?: ReactNode;
  details?: ReactNode;
  detailsLabel?: string;
  tree?: BotTaskTreePlace;
} & Omit<ComponentPropsWithoutRef<'article'>, 'title' | 'className' | 'style'>) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const locateLabel = t('bot.needsYouIsland.jumpToMessage', 'Jump to message');
  const toggleLabel = detailsLabel ?? t('bot.board.details', 'Details');
  const Chevron = expanded ? ChevronDown : ChevronRight;
  const depth = tree?.depth ?? 0;
  const nested = depth > 0;
  // A sub-task with nothing to add beyond its title takes one line.
  const hasSubLine = !nested || Boolean(badge || context || subEnd || (update && !expanded));
  // Takes the lead column's place unless the row also jumps to its source message.
  const disclosure = tree && tree.childCount > 0 ? <TreeDisclosure {...tree} /> : null;

  return (
    <article
      {...rest}
      data-bot-task-tree-depth={tree ? depth : undefined}
      {...stylex.props(styles.item, nested && styles.nestedItem)}
    >
      <div
        {...stylex.props(
          styles.row,
          styles.level(levelInset(depth)),
          nested && styles.nestedRow,
          onOpen && botSurface.subtleHover
        )}
      >
        <span {...stylex.props(styles.leadColumn)}>
          <span {...stylex.props(styles.lead)}>
            {onLocate ? (
              <Tooltip.Root>
                <Tooltip.Trigger
                  delay={300}
                  render={
                    <Button
                      icon
                      size="mini"
                      variant="ghost"
                      labelColor={colors.tertiaryLabel}
                      aria-label={locateLabel}
                      data-bot-task-board-jump-turn={locateTurnId}
                      onClick={onLocate}
                    >
                      <TextSearch size={14} aria-hidden="true" />
                    </Button>
                  }
                />
                <Tooltip.Content side="top">{locateLabel}</Tooltip.Content>
              </Tooltip.Root>
            ) : (
              (disclosure ?? <span {...stylex.props(styles.leadDot)} aria-hidden="true" />)
            )}
          </span>
          {onLocate ? disclosure : null}
        </span>

        <div {...stylex.props(styles.main)}>
          <div {...stylex.props(styles.titleLine)}>
            {onOpen ? (
              <button
                type="button"
                title={titleTooltip}
                onClick={onOpen}
                draggable={mention ? true : undefined}
                onDragStart={
                  mention
                    ? (event) => startSessionMentionDrag(event, { ...mention, placeable: false })
                    : undefined
                }
                {...stylex.props(
                  styles.title,
                  styles.titleButton,
                  nested && styles.nestedTitle,
                  quiet && styles.titleQuiet
                )}
              >
                {title}
              </button>
            ) : (
              <span
                title={titleTooltip}
                {...stylex.props(
                  styles.title,
                  nested && styles.nestedTitle,
                  quiet && styles.titleQuiet
                )}
              >
                {title}
              </span>
            )}
          </div>
          {hasSubLine ? (
            <div {...stylex.props(styles.subLine)}>
              {badge}
              {context ? (
                <span
                  {...stylex.props(
                    styles.context,
                    Boolean(update) && !expanded && !subEnd && styles.hiddenWhenNarrow
                  )}
                >
                  {context}
                </span>
              ) : null}
              {update && !expanded ? (
                <span
                  data-bot-task-board-status=""
                  {...stylex.props(
                    styles.update,
                    updateTone === 'strong' && styles.updateStrong,
                    updateTone === 'error' && styles.updateError,
                    Boolean(subEnd) && styles.updateHiddenWhenNarrow
                  )}
                >
                  {update}
                </span>
              ) : null}
              {subEnd ? <span {...stylex.props(styles.subEnd)}>{subEnd}</span> : null}
            </div>
          ) : null}
        </div>

        {actions || status || details ? (
          <div {...stylex.props(styles.controls)}>
            {actions}
            {status ? (
              <span
                {...stylex.props(styles.status, Boolean(actions) && styles.statusBesideActions)}
              >
                {status}
              </span>
            ) : null}
            {details ? (
              <Button
                icon
                size="mini"
                variant="ghost"
                labelColor={colors.tertiaryLabel}
                aria-label={toggleLabel}
                title={toggleLabel}
                aria-expanded={expanded}
                aria-controls={expanded ? detailsId : undefined}
                data-bot-task-board-details-toggle=""
                onClick={() => setExpanded((current) => !current)}
              >
                <Chevron size={14} aria-hidden="true" />
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
      {details && expanded ? (
        <div
          id={detailsId}
          {...stylex.props(styles.details, styles.detailsLevel(levelInset(depth)))}
        >
          {details}
        </div>
      ) : null}
    </article>
  );
}
