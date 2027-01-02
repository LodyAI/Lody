import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, ease, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { Popover } from '@lody/ui/popover';
import { ChevronDown, ChevronRight, Info, MessagesSquare, TextSearch, X } from 'lucide-react';
import { Fragment, useState, type ComponentPropsWithoutRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { startSessionMentionDrag } from '@/lib/session-mention-drag';
import { Tooltip } from '@/ui/armed-overlays';
import { botSurface } from './bot-surface';

const NARROW_BOARD = '@container board (max-width: 440px)';
const CAN_HOVER = '@media (hover: hover)';
/** One step of the tree: a sub-task sits this far right of its parent. */
const TREE_INDENT = 16;
/** The disclosure column. Its glyph and the title beside it share the section heading's edges. */
const LEAD_INSET = 8;
const LEAD_WIDTH = 24;
const TITLE_INSET = LEAD_INSET + LEAD_WIDTH + 2;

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
  // Guides hang from the middle of the parent's disclosure.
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
    height: 16,
    borderBlockEndWidth: 1,
    borderBlockEndStyle: 'solid',
    borderBlockEndColor: `color-mix(in oklab, ${colors.label} 16%, transparent)`,
    borderEndStartRadius: 5,
  },
  guideElbowWidth: (width: number) => ({ width }),
  // Below the elbow's curve, so the two never draw over each other.
  guideRest: { insetBlockStart: 11 },
  nestedTitleLine: { height: 24 },
  nestedTitle: { fontSize: text.footnoteSize, lineHeight: text.footnoteLeading, fontWeight: 500 },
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
  // Kept empty without sub-tasks, so every title of a list starts on one edge.
  treeRow: (depth: number) => ({ paddingInlineStart: TITLE_INSET + depth * TREE_INDENT }),
  nestedRow: { paddingBlock: space[1], rowGap: 0 },
  lead: (depth: number) => ({
    position: 'absolute',
    zIndex: 1,
    insetBlockStart: depth > 0 ? 4 : 8,
    insetInlineStart: LEAD_INSET + depth * TREE_INDENT,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: LEAD_WIDTH,
    height: depth > 0 ? 24 : text.bodyLeading,
  }),
  titleLine: {
    gridColumn: '1 / -1',
    display: 'flex',
    alignItems: 'center',
    gap: space[1],
    minWidth: 0,
    height: text.bodyLeading,
  },
  tools: {
    position: 'relative',
    zIndex: 1,
    display: 'inline-flex',
    alignItems: 'center',
    flexShrink: 0,
  },
  // Side trips, not the next step: they wait for the pointer or the keyboard.
  quietTools: {
    display: 'inline-flex',
    alignItems: 'center',
    opacity: {
      default: 1,
      [CAN_HOVER]: {
        default: 0,
        ':focus-within': 1,
        [stylex.when.ancestor(':hover')]: 1,
      },
    },
  },
  shown: { opacity: 1 },
  subLine: {
    gridColumn: 1,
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
    gridColumn: 2,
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
  /** For each level from the first down to this row's own: does a sibling follow below? */
  readonly continues: readonly boolean[];
  readonly childCount: number;
  readonly expanded: boolean;
  readonly onToggle: () => void;
};

const disclosureCenter = (depth: number) => LEAD_INSET + LEAD_WIDTH / 2 + depth * TREE_INDENT;

function TreeGuides({ tree }: { tree: BotTaskTreePlace }) {
  return tree.continues.map((continues, index) => {
    const inset = disclosureCenter(index);
    const own = index === tree.depth - 1;
    // The elbow reaches the row's disclosure, or its title when it has none.
    const reach = tree.childCount > 0 ? 8 : TITLE_INSET + tree.depth * TREE_INDENT - inset - 6;
    return (
      <Fragment key={index}>
        {own ? (
          <span
            aria-hidden
            {...stylex.props(styles.guide(inset), styles.guideElbow, styles.guideElbowWidth(reach))}
          />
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
      icon
      size="mini"
      variant="ghost"
      labelColor={colors.secondaryLabel}
      aria-label={label}
      title={label}
      aria-expanded={expanded}
      data-bot-task-tree-toggle=""
      onClick={onToggle}
    >
      <Chevron size={14} aria-hidden="true" />
    </Button>
  );
}

// Every row, at any depth and with or without sub-tasks, is the same two lines:
// the title, then its time and context with the actions at the far end.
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
  linked,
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
  /** Only what opening the row does not already show. */
  details?: ReactNode;
  /** How many conversations the details list, when the row stands for several. */
  linked?: { count: number; label: string };
  tree?: BotTaskTreePlace;
} & Omit<ComponentPropsWithoutRef<'article'>, 'title' | 'className' | 'style'>) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const locateLabel = t('bot.needsYouIsland.jumpToMessage', 'Jump to message');
  const detailsLabel = linked?.label ?? t('bot.board.details', 'Details');
  const activate = onOpen ?? (details ? () => setOpen(true) : undefined);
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
  const detailsPopover = details ? (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        render={
          <Button
            icon={!linked}
            size="mini"
            variant="ghost"
            labelColor={colors.secondaryLabel}
            aria-label={detailsLabel}
            title={detailsLabel}
            data-bot-task-board-details=""
          />
        }
      >
        {linked ? (
          <>
            <MessagesSquare size={14} aria-hidden="true" />
            {linked.count}
          </>
        ) : (
          <Info size={14} aria-hidden="true" />
        )}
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
              <Button size="mini" icon variant="ghost" aria-label={t('common.close', 'Close')} />
            }
          >
            <X size={14} aria-hidden="true" />
          </Popover.Close>
        </div>
        {badge}
        {details}
      </Popover.Content>
    </Popover.Root>
  ) : null;
  const quietDetails = linked ? null : detailsPopover;
  const titleStyles = [
    styles.title,
    nested && styles.nestedTitle,
    quiet && styles.titleQuiet,
  ] as const;
  const hideWhenNarrow = Boolean(details || subEnd);

  return (
    <article
      {...rest}
      data-bot-task-tree-depth={tree?.depth}
      {...stylex.props(!nested && styles.item)}
    >
      <div
        {...stylex.props(
          stylex.defaultMarker(),
          styles.row,
          tree && styles.treeRow(tree.depth),
          nested && styles.nestedRow,
          activate && botSurface.subtleHover
        )}
      >
        {nested ? <TreeGuides tree={tree} /> : null}
        {tree?.childCount ? (
          <span {...stylex.props(styles.lead(tree.depth))}>
            <TreeDisclosure {...tree} />
          </span>
        ) : null}

        <div {...stylex.props(styles.titleLine, nested && styles.nestedTitleLine)}>
          {activate ? (
            <button
              type="button"
              title={titleTooltip}
              onClick={activate}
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
          {locate || detailsPopover || more ? (
            <span {...stylex.props(styles.tools)}>
              {locate || quietDetails ? (
                <span {...stylex.props(styles.quietTools, open && styles.shown)}>
                  {locate}
                  {quietDetails}
                </span>
              ) : null}
              {linked ? detailsPopover : null}
              {more}
            </span>
          ) : null}
        </div>
        <div {...stylex.props(styles.subLine)}>
          {status ? <span {...stylex.props(styles.status)}>{status}</span> : null}
          {badge ? (
            <span {...stylex.props(hideWhenNarrow && styles.hiddenWhenNarrow)}>{badge}</span>
          ) : null}
          {context ? (
            <span {...stylex.props(styles.context, hideWhenNarrow && styles.hiddenWhenNarrow)}>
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
                hideWhenNarrow && styles.updateHiddenWhenNarrow
              )}
            >
              {update}
            </span>
          ) : null}
          {subEnd ? <span {...stylex.props(styles.subEnd)}>{subEnd}</span> : null}
        </div>
        {actions ? <div {...stylex.props(styles.controls)}>{actions}</div> : null}
      </div>
    </article>
  );
}
