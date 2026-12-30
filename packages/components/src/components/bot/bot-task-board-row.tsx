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
    minWidth: 0,
    borderTopWidth: { default: 1, ':first-child': 0 },
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
  },
  // Every row is these two fixed lines; anything longer waits in the details.
  row: {
    position: 'relative',
    // Narrow cards give the entire first line to the title. Actions share
    // the update line, keeping both lines and the full-row hit target.
    display: { default: 'flex', [NARROW_BOARD]: 'grid' },
    gridTemplateColumns: `${LEAD_WIDTH}px minmax(0, 1fr) auto`,
    alignItems: 'center',
    columnGap: space[1.5],
    rowGap: 2,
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
  leadDot: {
    width: 4,
    height: 4,
    borderRadius: radius.full,
    backgroundColor: colors.tertiaryLabel,
  },
  main: {
    display: { default: 'flex', [NARROW_BOARD]: 'contents' },
    flexDirection: 'column',
    gap: 2,
    flex: 1,
    minWidth: 0,
  },
  titleLine: {
    gridColumn: '2 / -1',
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    height: text.bodyLeading,
    minWidth: 0,
  },
  subLine: {
    containerType: 'inline-size',
    containerName: 'task-summary',
    gridColumn: '2',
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
  context: { display: 'inline-flex', flexShrink: 1, maxWidth: '100%', minWidth: 0 },
  contextWithUpdate: { maxWidth: '45%' },
  update: {
    display: { default: 'block', '@container task-summary (width < 60px)': 'none' },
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
    minWidth: 48,
    gap: space[1.5],
    flexShrink: 0,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontVariantNumeric: 'tabular-nums',
    color: colors.tertiaryLabel,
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
    gridColumn: '3',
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
    // Continues the title column: row inset + lead + gap.
    paddingInlineStart: `calc(${space[2]} + ${LEAD_WIDTH}px + ${space[1.5]})`,
    paddingInlineEnd: space[3],
  },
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
} & Omit<ComponentPropsWithoutRef<'article'>, 'title' | 'className' | 'style'>) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const locateLabel = t('bot.needsYouIsland.jumpToMessage', 'Jump to message');
  const toggleLabel = detailsLabel ?? t('bot.board.details', 'Details');
  const Chevron = expanded ? ChevronDown : ChevronRight;

  return (
    <article {...rest} {...stylex.props(styles.item)}>
      <div {...stylex.props(styles.row, onOpen && botSurface.subtleHover)}>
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
            <span {...stylex.props(styles.leadDot)} aria-hidden="true" />
          )}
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
                {...stylex.props(styles.title, styles.titleButton, quiet && styles.titleQuiet)}
              >
                {title}
              </button>
            ) : (
              <span
                title={titleTooltip}
                {...stylex.props(styles.title, quiet && styles.titleQuiet)}
              >
                {title}
              </span>
            )}
          </div>
          <div {...stylex.props(styles.subLine)}>
            {badge}
            {context ? (
              <span
                {...stylex.props(
                  styles.context,
                  Boolean(update) && !expanded && !subEnd && styles.contextWithUpdate,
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
        </div>

        {actions || status || details ? (
          <div {...stylex.props(styles.controls)}>
            {actions}
            {status ? (
              <span {...stylex.props(styles.status, Boolean(actions) && styles.hiddenWhenNarrow)}>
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
        <div id={detailsId} {...stylex.props(styles.details)}>
          {details}
        </div>
      ) : null}
    </article>
  );
}
