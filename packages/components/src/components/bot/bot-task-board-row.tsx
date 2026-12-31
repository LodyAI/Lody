import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, ease, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { Popover } from '@lody/ui/popover';
import { ChevronDown, ChevronRight, TextSearch, X } from 'lucide-react';
import { Fragment, useState, type ComponentPropsWithoutRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { startSessionMentionDrag } from '@/lib/session-mention-drag';
import { Tooltip } from '@/ui/armed-overlays';
import { botSurface } from './bot-surface';

const LEAD_WIDTH = 24;
const NARROW_BOARD = '@container board (max-width: 440px)';
/** One step of the tree: a sub-task's title sits this far right of its parent's. */
const TREE_INDENT = 16;

const styles = stylex.create({
  list: {
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: `color-mix(in oklab, ${colors.raisedBackground}, ${colors.trayRaised} 25%)`,
    boxShadow: {
      default: shadow.card,
      ':where(.dark, .dark *, .dark-scope, .dark-scope *):not(:where(.light-scope, .light-scope *))': `0 0 0 1px color-mix(in oklab, ${colors.label} 11%, transparent), ${shadow.card}`,
    },
    overflow: 'hidden',
  },
  item: {
    minWidth: 0,
    borderTopWidth: { default: 1, ':first-child': 0 },
    borderTopStyle: 'solid',
    borderTopColor: {
      default: `color-mix(in oklab, ${colors.label} 6%, transparent)`,
      ':where(.dark, .dark *, .dark-scope, .dark-scope *):not(:where(.light-scope, .light-scope *))': `color-mix(in oklab, ${colors.label} 13%, transparent)`,
    },
  },
  // A full-width band, so its rows end on the same edge as their parent's.
  subtasks: { minWidth: 0, paddingBlock: space[1] },
  // One line, plus a second only for what the title and status cannot say.
  nestedRow: (titleInset: number) => ({
    gridTemplateColumns: 'minmax(0, 1fr) auto auto',
    columnGap: space[2],
    rowGap: 0,
    paddingBlock: space[1],
    paddingInlineStart: titleInset,
  }),
  // Guides live in the indent, just inside the parent's title edge.
  guide: (inset: number) => ({
    position: 'absolute',
    insetInlineStart: inset,
    insetBlock: 0,
    borderInlineStartWidth: 1,
    borderInlineStartStyle: 'solid',
    borderInlineStartColor: `color-mix(in oklab, ${colors.label} 16%, transparent)`,
    pointerEvents: 'none',
  }),
  // Reaches the middle of the title line, wherever the row ends.
  guideElbow: {
    insetBlockEnd: 'auto',
    width: 8,
    height: 16,
    borderBlockEndWidth: 1,
    borderBlockEndStyle: 'solid',
    borderBlockEndColor: `color-mix(in oklab, ${colors.label} 16%, transparent)`,
    borderEndStartRadius: 5,
  },
  // Below the elbow's curve, so the two never draw over each other.
  guideRest: { insetBlockStart: 11 },
  nestedTitleLine: { gridColumn: 1, height: 24 },
  nestedTitle: { fontSize: text.footnoteSize, lineHeight: text.footnoteLeading, fontWeight: 500 },
  // Holds the mark's column while empty, so what sits before it stays put.
  nestedStatus: { gridColumn: 2, minWidth: 48, justifyContent: 'flex-end' },
  nestedControls: { gridColumn: 3, minWidth: 60, justifyContent: 'flex-end' },
  nestedSubLine: { gridColumn: '1 / -1', gridRow: 2, height: 20 },
  // Every row is these two fixed lines; anything longer waits in the details.
  row: {
    position: 'relative',
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) auto',
    alignItems: 'center',
    columnGap: space[1.5],
    rowGap: 2,
    minWidth: 0,
    paddingBlock: space[2],
    paddingInlineStart: space[3],
    paddingInlineEnd: space[2],
    transitionProperty: 'background-color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  withLocate: {
    gridTemplateColumns: `${LEAD_WIDTH}px minmax(0, 1fr) auto`,
    paddingInlineStart: space[2],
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
  titleLine: {
    gridColumn: '-3 / -1',
    display: 'flex',
    alignItems: 'center',
    gap: space[1],
    minWidth: 0,
    height: text.bodyLeading,
  },
  more: {
    position: 'relative',
    zIndex: 1,
    display: 'inline-flex',
    flexShrink: 0,
  },
  subLine: {
    gridColumn: '-3',
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    height: 24,
    minWidth: 0,
    overflowX: 'clip',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  context: { display: 'inline-flex', minWidth: 0, maxWidth: '100%' },
  update: {
    display: 'block',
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
  status: {
    display: 'inline-flex',
    alignItems: 'center',
    flexShrink: 0,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryLabel,
    whiteSpace: 'nowrap',
  },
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
    gridColumn: '-2',
    position: 'relative',
    zIndex: 1,
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    flexShrink: 0,
  },
  detailHeading: {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: space[2],
    overflowWrap: 'anywhere',
  },
});

/** One card holding every record of a section, separated by rules. */
export function BotTaskBoardList({
  children,
  ...rest
}: { children: ReactNode } & Omit<ComponentPropsWithoutRef<'div'>, 'className' | 'style'>) {
  return (
    <div {...rest} {...stylex.props(styles.list)}>
      {children}
    </div>
  );
}

/** The sub-tasks of one top-level task, on a quieter band of its card. */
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
  /** Whether the top-level row's title is pushed right by its source shortcut. */
  readonly rootHasLocate: boolean;
  /** For each level from the first down to this row's own: does a sibling follow below? */
  readonly continues: readonly boolean[];
  readonly childCount: number;
  readonly expanded: boolean;
  readonly onToggle: () => void;
};

/** Where a top-level title starts: the row inset, or the source shortcut beside it. */
const ROOT_TITLE_INSET = 12;
const LOCATED_TITLE_INSET = 8 + LEAD_WIDTH + 6;
const nestedTitleInset = ({ depth, rootHasLocate }: BotTaskTreePlace) =>
  (rootHasLocate ? LOCATED_TITLE_INSET : ROOT_TITLE_INSET) + depth * TREE_INDENT;

function TreeGuides({ tree }: { tree: BotTaskTreePlace }) {
  return tree.continues.map((continues, index) => {
    const inset = nestedTitleInset({ ...tree, depth: index }) + 4;
    const own = index === tree.depth - 1;
    return (
      <Fragment key={index}>
        {own ? (
          <span aria-hidden {...stylex.props(styles.guide(inset), styles.guideElbow)} />
        ) : null}
        {continues ? (
          <span aria-hidden {...stylex.props(styles.guide(inset), own && styles.guideRest)} />
        ) : null}
      </Fragment>
    );
  });
}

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
    <Button
      size="mini"
      variant="ghost"
      labelColor={colors.secondaryLabel}
      aria-label={label}
      title={label}
      aria-expanded={expanded}
      data-bot-task-tree-toggle=""
      onClick={onToggle}
    >
      {childCount}
      <Chevron size={12} aria-hidden="true" />
    </Button>
  );
}

// Give the title its own line. The time and actions stay at opposite ends
// of the second line, with secondary context only where it fits.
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
  more,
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
  /** Where the work runs when there is no recent update. */
  context?: ReactNode;
  badge?: ReactNode;
  /** On wide boards the summary previews the full text in the popover. */
  update?: string | null;
  updateTone?: 'default' | 'strong' | 'error';
  subEnd?: ReactNode;
  actions?: ReactNode;
  more?: ReactNode;
  details?: ReactNode;
  detailsLabel?: string;
  tree?: BotTaskTreePlace;
} & Omit<ComponentPropsWithoutRef<'article'>, 'title' | 'className' | 'style'>) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const locateLabel = t('bot.needsYouIsland.jumpToMessage', 'Jump to message');
  const showDetails = !onOpen && details ? () => setOpen(true) : undefined;
  const nested = tree !== undefined && tree.depth > 0;
  const locate = onLocate ? (
    <Tooltip.Root>
      <Tooltip.Trigger
        delay={300}
        render={
          <Button
            icon
            size="mini"
            variant="ghost"
            labelColor={colors.secondaryLabel}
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
  ) : null;
  const statusMark = status ? (
    <span {...stylex.props(styles.status, nested && styles.nestedStatus)}>{status}</span>
  ) : null;
  const titleStyles = [
    styles.title,
    nested && styles.nestedTitle,
    quiet && styles.titleQuiet,
  ] as const;

  return (
    <article
      {...rest}
      data-bot-task-tree-depth={tree?.depth}
      {...stylex.props(!nested && styles.item)}
    >
      <div
        {...stylex.props(
          styles.row,
          onLocate && !nested && styles.withLocate,
          nested && styles.nestedRow(nestedTitleInset(tree)),
          (onOpen || showDetails) && botSurface.subtleHover
        )}
      >
        {nested ? <TreeGuides tree={tree} /> : null}
        {locate && !nested ? <span {...stylex.props(styles.lead)}>{locate}</span> : null}

        <div {...stylex.props(styles.titleLine, nested && styles.nestedTitleLine)}>
          {onOpen || showDetails ? (
            <button
              type="button"
              title={titleTooltip}
              onClick={onOpen ?? showDetails}
              draggable={mention ? true : undefined}
              onDragStart={
                mention
                  ? (event) => startSessionMentionDrag(event, { ...mention, placeable: false })
                  : undefined
              }
              {...stylex.props(...titleStyles, styles.titleButton)}
            >
              {title}
            </button>
          ) : (
            <span title={titleTooltip} {...stylex.props(...titleStyles)}>
              {title}
            </span>
          )}
          {tree?.childCount || more || (nested && locate) ? (
            <span {...stylex.props(styles.more)}>
              {nested ? locate : null}
              {tree?.childCount ? <TreeDisclosure {...tree} /> : null}
              {more}
            </span>
          ) : null}
        </div>
        {nested ? statusMark : null}
        {nested && !(badge || context || update || subEnd) ? null : (
          <div {...stylex.props(styles.subLine, nested && styles.nestedSubLine)}>
            {nested ? null : statusMark}
            {badge ? (
              <span {...stylex.props(!nested && Boolean(details) && styles.hiddenWhenNarrow)}>
                {badge}
              </span>
            ) : null}
            {context ? (
              <span
                {...stylex.props(
                  styles.context,
                  !nested && Boolean(details) && styles.hiddenWhenNarrow
                )}
              >
                {context}
              </span>
            ) : null}
            {update ? (
              <span
                data-bot-task-board-status=""
                {...stylex.props(
                  styles.update,
                  updateTone === 'strong' && styles.updateStrong,
                  updateTone === 'error' && styles.updateError,
                  !nested && Boolean(details) && styles.updateHiddenWhenNarrow
                )}
              >
                {update}
              </span>
            ) : null}
            {subEnd ? <span {...stylex.props(styles.subEnd)}>{subEnd}</span> : null}
          </div>
        )}
        {actions || details ? (
          <div {...stylex.props(styles.controls, nested && styles.nestedControls)}>
            {actions}
            {details ? (
              <Popover.Root open={open} onOpenChange={setOpen}>
                <Popover.Trigger
                  render={<Button size="mini" variant="ghost" data-bot-task-board-details="" />}
                >
                  {detailsLabel ?? t('bot.board.details', 'Details')}
                </Popover.Trigger>
                <Popover.Content
                  side="bottom"
                  align="end"
                  width={360}
                  maxWidth="calc(100vw - 24px)"
                  maxHeight="min(70vh, 480px)"
                >
                  <div {...stylex.props(styles.detailHeading)}>
                    <Popover.Title>{title}</Popover.Title>
                    <Popover.Close
                      render={
                        <Button
                          size="mini"
                          icon
                          variant="ghost"
                          aria-label={t('common.close', 'Close')}
                        />
                      }
                    >
                      <X size={14} aria-hidden="true" />
                    </Popover.Close>
                  </div>
                  {badge}
                  {details}
                </Popover.Content>
              </Popover.Root>
            ) : null}
          </div>
        ) : null}
      </div>
    </article>
  );
}
