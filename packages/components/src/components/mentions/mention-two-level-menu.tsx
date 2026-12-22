import * as React from 'react';
import { useAtomValue } from 'jotai';
import { usePostHog } from '@/lib/posthog-context';
import { useTranslation } from 'react-i18next';
import { currentWorkspaceIdAtom } from '@/atoms';
import {
  Boxes,
  ChevronLeft,
  ChevronRight,
  CircleDot,
  File,
  GitPullRequest,
  MessageSquare,
  Paperclip,
  ScrollText,
  Terminal,
  UserRoundCog,
} from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { Toggle } from '@lody/ui/toggle';
import { ToggleGroup } from '@lody/ui/toggle-group';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { control, space, text } from '@lody/ui/tokens/scales.stylex';
import { useFireOnKeyChange, useFireOncePerCycle } from '@/hooks/use-fire-once';
import { FileIcon, FolderIcon } from '@/components/icons/file-icons';
import { useStableNow } from '@/hooks/use-stable-now';
import { formatCompactRelativeTime } from '@/lib/format-relative-time';
import { observeResizeOnAnimationFrame } from '@/lib/resize-observer';
import { scoreFuzzy } from '@/components/mentions/vscode-fuzzy-score';
import { AgentRoleDetailPane } from '@/components/sessions/agent-role-detail-pane';
import { MentionContent, MentionItem, useMentionContext } from '@/ui/mention';
import { useIsMentionMobile } from '@/ui/mention/mention-mobile-content';
import { parseMentionNamespaceSearch } from '@/ui/mention/mention-trigger';
import {
  getCategoryNavigateText,
  getMentionViewCandidates,
  selectMentionMenuViewForTrigger,
  selectMentionViewActivations,
  type MentionCandidate,
  type MentionCandidateDetail,
  type MentionCategoryAction,
  type MentionCategory,
  type MentionIcon,
  type MentionMenuView,
  type MentionSourceKey,
} from '@/components/mentions/mention-registry';
import {
  captureMentionCategoryEnter,
  captureMentionMenuOpen,
  captureMentionSelect,
  type MentionSurface,
} from '@/components/mentions/mention-analytics';

const MONO = 'var(--font-mono, ui-monospace, monospace)';

/** Too narrow for the rows and the 300px detail side by side. */
const NARROW_MENU = '@container mention-menu (max-width: 480px)';

/** The list's cap; the detail pane beside it follows the list's height. */
const LIST_CAP = 'min(320px, 60vh)';

/** Minimum baseline height for `@` second-level views so 1–3 category workspaces never clip rows or detail panes. */
const MIN_BASELINE_HEIGHT_PX = 168;

/** Upper cap for the inherited root baseline height so attachment-pinned roots do not over-stretch empty submenus. */
const MAX_BASELINE_HEIGHT_PX = 240;

/** Viewport-safe detail pane floor: holds 168px when room permits, yields in tight caret/modal spaces. */
const DETAIL_MIN_HEIGHT = `min(${MIN_BASELINE_HEIGHT_PX}px, calc(var(--mention-available-height, 100vh) - 10px))`;

function getFileDirectoryPrefix(categoryId: MentionCategory['id'], term: string): string | null {
  if (categoryId !== 'file' || !term.includes('/')) return null;
  return term.slice(0, term.lastIndexOf('/') + 1);
}

/**
 * Starts each lazy source the open menu needs, at most once while it stays
 * open; leaving and reopening starts a new refresh cycle. Which sources a view
 * needs is `selectMentionViewActivations`' decision — the menu only owns the
 * once-per-open policy and learns nothing about any individual source.
 *
 * Exported for tests; `MentionTwoLevelMenu` below is the only caller.
 */
export function useMentionCategoryActivation(
  open: boolean,
  view: MentionMenuView | null,
  categories: readonly MentionCategory[]
) {
  const shouldActivateSource = useFireOncePerCycle<MentionSourceKey>(open);
  const activateCategory = React.useCallback(
    (category: MentionCategory) => {
      const activation = category.activation;
      if (
        !open ||
        category.status === 'disabled' ||
        !activation ||
        !shouldActivateSource(activation.sourceKey)
      )
        return;
      activation.activate();
    },
    [open, shouldActivateSource]
  );

  React.useEffect(() => {
    if (!open) return;
    for (const activation of selectMentionViewActivations(view, categories)) {
      if (!shouldActivateSource(activation.sourceKey)) continue;
      activation.activate();
    }
  }, [categories, open, shouldActivateSource, view]);

  return activateCategory;
}

/**
 * The letters of `label` the typed term matched, by the same scorer the sources
 * rank with. A path term (`comp/ment`) is matched by its last segment, because a
 * file row's title is the name alone. Returns null when nothing matched, so the
 * row prints its title as it is rather than claiming a match it does not have.
 */
export function matchedRuns(
  label: string,
  term: string
): Array<{ text: string; matched: boolean }> | null {
  const query = term.slice(term.lastIndexOf('/') + 1);
  if (!query || !label) return null;
  const [score, positions] = scoreFuzzy(label, query, query.toLowerCase(), true);
  if (score <= 0 || positions.length === 0) return null;
  const lit = new Set(positions);
  const runs: Array<{ text: string; matched: boolean }> = [];
  for (let index = 0; index < label.length; index += 1) {
    const matched = lit.has(index);
    const last = runs[runs.length - 1];
    if (last && last.matched === matched) last.text += label[index];
    else runs.push({ text: label[index] ?? '', matched });
  }
  return runs;
}

/**
 * The menu's parts, on the surface and rows `ui/mention.tsx` draws. A row is one
 * line — its name, then quiet words that give way first — and grows a second
 * line only to say why it cannot be picked.
 */
const styles = stylex.create({
  roleDetail: { position: 'absolute', inset: 0, height: 'auto', width: 'auto' },
  /**
   * The scroller holding the rows; the docked mobile strip is its own. It also
   * gives way when the composer caps the menu to the room on its side.
   */
  list: {
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    minHeight: 0,
    flexGrow: 1,
    flexShrink: 1,
    maxHeight: LIST_CAP,
    overflowX: 'hidden',
    overflowY: 'auto',
    overscrollBehavior: 'contain',
  },
  listDocked: { maxHeight: 'none', overflowX: 'clip', overflowY: 'visible' },
  body: {
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    minHeight: 0,
    flexShrink: 1,
  },
  level: {
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    minHeight: 0,
    flexGrow: 1,
    flexShrink: 1,
  },
  /**
   * The rows and the detail, side by side. It is a container so the detail can
   * step aside when the composer is too narrow to hold both: a fixed-width pane
   * beside a list squeezed to nothing leaves nothing to pick.
   */
  withDetail: {
    display: 'flex',
    flexDirection: 'row',
    alignItems: 'stretch',
    minWidth: 0,
    minHeight: 0,
    flexShrink: 1,
    containerName: 'mention-menu',
    containerType: 'inline-size',
  },
  /** The names are short: the list takes the narrow column, the detail the wide one. */
  withDetailList: {
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
    minHeight: 0,
  },
  /** The leading mark: a 16px box at rest in the hint colour. */
  glyph: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    width: '16px',
    height: '16px',
    color: colors.tertiaryLabel,
  },
  glyphHighlighted: { color: colors.secondaryLabel },
  glyphSvg: { display: 'block', flexShrink: 0, width: '16px', height: '16px' },
  /** An emoji standing for a Role: text, sized like a glyph. */
  emoji: { fontSize: text.subheadlineSize, lineHeight: 1 },
  thumbnail: {
    display: 'block',
    width: '16px',
    height: '16px',
    borderRadius: '3px',
    objectFit: 'cover',
  },
  text: {
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
  },
  textStacked: { paddingBlock: space[1] },
  line: { display: 'flex', alignItems: 'baseline', gap: space[2], minWidth: 0 },
  /** The name keeps its width; the hint beside it is what gives way. */
  title: {
    flexShrink: 0,
    maxWidth: '100%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  titleMuted: { color: colors.secondaryLabel },
  /**
   * While a term is typed, a title answers "why is this here?": the letters
   * that matched carry the ink and the weight, the rest step back to the
   * secondary label. The row still reads as one name.
   */
  titleSearching: { color: colors.secondaryLabel },
  matched: { color: colors.label, fontWeight: 650 },
  hint: {
    flexShrink: 1,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: colors.tertiaryLabel,
    fontWeight: 400,
  },
  /** Why a row cannot be picked: a sentence, so it wraps. */
  note: {
    color: colors.tertiaryLabel,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 400,
    whiteSpace: 'normal',
  },
  noteWarning: { color: colors.warning },
  /** Trailing metadata — `#3312`, a key, a scope — in the caption step. */
  trailing: {
    flexShrink: 0,
    paddingInlineStart: space[2],
    color: colors.tertiaryLabel,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
  },
  /** The key that opens a category directly, set like a menu shortcut. */
  key: { fontFamily: MONO, fontSize: text.footnoteSize },
  chevron: { display: 'block', flexShrink: 0, width: '14px', height: '14px' },
  /** A heading over the rows under it, in sentence case like the product menus. */
  groupLabel: {
    display: 'flex',
    alignItems: 'center',
    minHeight: '24px',
    flexShrink: 0,
    marginTop: { default: space[1], ':first-child': 0 },
    paddingInline: space[2],
    color: colors.secondaryLabel,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 500,
    userSelect: 'none',
  },
  /** A second level's heading: the way back, and the category's own options. */
  header: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    flexShrink: 0,
    minWidth: 0,
    minHeight: control.small,
    paddingBottom: space[1],
    userSelect: 'none',
  },
  headerLabel: {
    paddingInline: space[2],
    color: colors.secondaryLabel,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 500,
  },
  headerPath: {
    display: 'flex',
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
    paddingInlineEnd: space[2],
    color: colors.tertiaryLabel,
    fontFamily: MONO,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    whiteSpace: 'nowrap',
  },
  headerOptions: { marginInlineStart: 'auto' },
  /** A hint rather than a row: it cannot be picked. */
  message: {
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minHeight: control.small,
    flexShrink: 0,
    paddingInline: space[2],
    paddingBlock: space[1],
    color: colors.tertiaryLabel,
    fontWeight: 400,
    whiteSpace: 'normal',
    overflowWrap: 'anywhere',
    userSelect: 'none',
  },
  messageError: { color: colors.destructive },
  /** Centered framing when a loading, empty, or error state fills the whole panel body. */
  messageCentered: {
    flexGrow: 1,
    justifyContent: 'center',
    textAlign: 'center',
    paddingInline: space[4],
    paddingBlock: space[4],
  },
  notice: {
    flexShrink: 0,
    paddingInline: space[2],
    paddingBottom: space[1],
    color: colors.tertiaryLabel,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 400,
  },
  emptyState: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    textAlign: 'center',
    gap: space[1.5],
    flexGrow: 1,
    flexShrink: 0,
    paddingInline: space[4],
    paddingBlock: space[4],
    color: colors.tertiaryLabel,
    fontWeight: 400,
  },
  /**
   * The highlighted row's detail, beside the rows on the same surface: the
   * wider column, because it holds sentences. Its height is the list's — the
   * pane fills the row the list sets, down to a floor that
   * keeps the heading and the description readable beside a two-row list — so a
   * long description can no longer set the popup's height.
   */
  detail: {
    boxSizing: 'border-box',
    display: { default: 'block', [NARROW_MENU]: 'none' },
    position: 'relative',
    flexShrink: 0,
    width: '300px',
    minHeight: DETAIL_MIN_HEIGHT,
    marginInlineStart: space[1],
    borderInlineStartWidth: '1px',
    borderInlineStartStyle: 'solid',
    borderInlineStartColor: colors.separator,
    fontWeight: 400,
  },
  /**
   * The Role pane draws its own box and edge; the slot gives it the detail
   * column's exact width, inset, and height, and steps it aside when narrow.
   */
  detailSlot: {
    display: { default: 'block', [NARROW_MENU]: 'none' },
    position: 'relative',
    flexShrink: 0,
    width: '300px',
    minHeight: DETAIL_MIN_HEIGHT,
    marginInlineStart: space[1],
  },
  /** Fixed heading and facts surround the description's share of the pane. */
  detailContent: {
    boxSizing: 'border-box',
    position: 'absolute',
    inset: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    paddingInline: space[3],
    paddingBlock: space[2],
    overflow: 'clip',
  },
  /**
   * Heading, metadata and facts keep their height; only the description yields
   * when the pane has less room.
   */
  detailPart: { flexShrink: 0, minWidth: 0, margin: 0 },
  detailTitle: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: colors.label,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 600,
  },
  /** Scope, version: quiet facts under the heading, on its line. */
  detailMeta: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: colors.tertiaryLabel,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
  },
  detailDescriptionSpace: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 0,
    minHeight: 0,
    overflow: 'clip',
  },
  /** Show as many complete lines as fit above the facts, then an ellipsis. */
  detailDescription: {
    display: '-webkit-box',
    WebkitBoxOrient: 'vertical',
    overflow: 'hidden',
    margin: 0,
    whiteSpace: 'pre-line',
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
    lineHeight: 1.5,
    textWrap: 'pretty',
  },
  detailDescriptionLines: (lines: number) => ({ WebkitLineClamp: lines }),
  /** A fact is one line: its label, then its value, which gives way. Values align. */
  detailRows: {
    marginTop: 'auto',
    display: 'grid',
    gridTemplateColumns: 'auto minmax(0, 1fr)',
    alignItems: 'baseline',
    columnGap: space[2],
    rowGap: '2px',
    fontSize: text.footnoteSize,
    lineHeight: 1.5,
  },
  detailRow: { display: 'contents' },
  detailRowLabel: { color: colors.tertiaryLabel, whiteSpace: 'nowrap' },
  detailRowValue: {
    display: 'flex',
    flexGrow: 1,
    minWidth: 0,
    margin: 0,
    color: colors.secondaryLabel,
    whiteSpace: 'nowrap',
  },
  /** A path gives way in its middle: the start says where, the end says what. */
  truncateHead: { flexShrink: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' },
  truncateTail: {
    flexShrink: 0,
    maxWidth: '100%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  mono: { fontFamily: MONO },
});

/** Keep focus in the composer: the menu closes the moment the input blurs. */
const keepComposerFocus = (event: React.PointerEvent) => event.preventDefault();

function CandidateIcon({
  icon,
  emoji,
  thumbnailUrl,
  path,
}: {
  icon: MentionIcon;
  /** A candidate's own mark, shown INSTEAD of the category glyph. */
  emoji?: string;
  thumbnailUrl?: string;
  path?: string;
}) {
  if (thumbnailUrl) {
    return <img src={thumbnailUrl} alt="" draggable={false} {...stylex.props(styles.thumbnail)} />;
  }
  if (emoji) {
    return (
      <span aria-hidden="true" {...stylex.props(styles.emoji)}>
        {emoji}
      </span>
    );
  }
  const className = stylex.props(styles.glyphSvg).className;
  switch (icon) {
    case 'attachment':
      return <Paperclip className={className} strokeWidth={1.75} />;
    case 'file':
      return <FileIcon filePath={path ?? ''} className={className} />;
    case 'dir':
      return <FolderIcon folderPath={path ?? ''} className={className} />;
    case 'issue':
      return <CircleDot className={className} strokeWidth={1.75} />;
    case 'pr':
      return <GitPullRequest className={className} strokeWidth={1.75} />;
    case 'skill':
      return <Boxes className={className} strokeWidth={1.75} />;
    case 'command':
      return <Terminal className={className} strokeWidth={1.75} />;
    case 'prompt_shortcut':
      return <ScrollText className={className} strokeWidth={1.75} />;
    case 'session':
      return <MessageSquare className={className} strokeWidth={1.75} />;
    case 'agent_role':
      return <UserRoundCog className={className} strokeWidth={1.75} />;
    default:
      return null;
  }
}

/**
 * Whether a row's glyph says anything the heading above it has not. A Skills
 * level printing the skill glyph on every row repeats its heading six times;
 * a file's type, a folder, a Role's emoji or a row of another kind are the
 * row's own.
 */
function carriesOwnMark(candidate: MentionCandidate, category: MentionCategory): boolean {
  return (
    Boolean(candidate.iconThumbnailUrl) ||
    Boolean(candidate.iconEmoji) ||
    candidate.icon === 'file' ||
    // A saved Prompt keeps one fixed glyph on every row, so the `/` list reads
    // the same whether it is browsed inside its category or merged with others.
    candidate.icon === 'prompt_shortcut' ||
    candidate.icon !== category.icon
  );
}

/**
 * How a list's rows lead. `mark` draws the row's glyph; `inset` keeps an empty
 * box so a row without a mark of its own lines up with neighbours that have
 * one; `none` drops the box when no row in the list has a mark to show.
 */
type RowLead = 'mark' | 'inset' | 'none';

function leadFor(own: boolean, anyOwn: boolean): RowLead {
  return own ? 'mark' : anyOwn ? 'inset' : 'none';
}

/** The leading box; it steps up from hint to secondary under the keyboard. */
function RowGlyph({ value, children }: { value: string; children?: React.ReactNode }) {
  const highlighted = useMentionContext('MentionRowGlyph').highlightedItem?.value === value;
  return (
    <span
      aria-hidden="true"
      {...stylex.props(styles.glyph, highlighted && styles.glyphHighlighted)}
    >
      {children}
    </span>
  );
}

function CategoryRow({
  category,
  onNavigate,
}: {
  category: MentionCategory;
  onNavigate?: (category: MentionCategory) => void;
}) {
  const value = `category:${category.id}`;
  const disabled = category.status === 'disabled';
  const reason = disabled && (category.message?.length ?? 0) > 0 ? category.message : undefined;
  return (
    <MentionItem
      value={value}
      disabled={disabled}
      title={disabled ? category.message : undefined}
      label={category.label}
      navigateText={getCategoryNavigateText(category)}
      // Navigation-item selection does not commit a mention. Start its lazy
      // source synchronously, through the same once-per-open latch used by the
      // view-derived fallback for typed/pasted `@skill:` prefixes.
      onMentionNavigate={onNavigate ? () => onNavigate(category) : undefined}
    >
      <RowGlyph value={value}>
        {category.icon === 'file' ? (
          <File {...stylex.props(styles.glyphSvg)} strokeWidth={1.75} />
        ) : (
          <CandidateIcon icon={category.icon} />
        )}
      </RowGlyph>
      <span {...stylex.props(styles.text, reason != null && styles.textStacked)}>
        <span {...stylex.props(styles.title, disabled && styles.titleMuted)}>{category.label}</span>
        {reason ? <span {...stylex.props(styles.note)}>{reason}</span> : null}
      </span>
      {/* The key that reaches this category without the menu: taught where it is used. */}
      {category.directTrigger ? (
        <span {...stylex.props(styles.trailing, styles.key)}>{category.directTrigger}</span>
      ) : null}
      {disabled ? null : (
        <RowGlyph value={value}>
          <ChevronRight {...stylex.props(styles.chevron)} />
        </RowGlyph>
      )}
    </MentionItem>
  );
}

function CandidateTitle({ runs }: { runs: Array<{ text: string; matched: boolean }> }) {
  return (
    <>
      {runs.map((run, index) =>
        run.matched ? (
          <span key={index} {...stylex.props(styles.matched)}>
            {run.text}
          </span>
        ) : (
          <React.Fragment key={index}>{run.text}</React.Fragment>
        )
      )}
    </>
  );
}

function CandidateRow({
  candidate,
  lead,
  term,
  now,
  onSelect,
  sourceLabel,
}: {
  candidate: MentionCandidate;
  lead: RowLead;
  /** What was typed after the trigger and namespace, to light what matched. */
  term: string;
  now: Date;
  onSelect?: () => void;
  sourceLabel?: string;
}) {
  const stacked = Boolean(candidate.subtitle || candidate.disabledReason);
  // Lit only when the title is where the term matched: an issue found by its
  // number keeps its title whole rather than dimming with nothing lit.
  const runs = React.useMemo(
    () => (term && !candidate.disabled ? matchedRuns(candidate.title, term) : null),
    [candidate.disabled, candidate.title, term]
  );
  // A row that descends (a folder) opens rather than inserts, and says so the
  // way a category row does — except when we are already inside that exact folder.
  const descends = candidate.navigateText != null && candidate.label !== term;
  const trailing =
    candidate.trailing ??
    (candidate.activityAt != null ? formatCompactRelativeTime(candidate.activityAt, now) : null);
  return (
    <MentionItem
      value={candidate.value}
      disabled={candidate.disabled}
      title={candidate.disabledReason}
      label={candidate.label}
      kind={candidate.kind}
      aria-disabled={candidate.disabled || undefined}
      insertText={candidate.insertText}
      navigateText={candidate.navigateText}
      onMentionSelect={onSelect}
      onMentionPrepare={candidate.onPrepare}
    >
      {lead === 'mark' ? (
        <RowGlyph value={candidate.value}>
          <CandidateIcon
            icon={candidate.icon}
            emoji={candidate.iconEmoji}
            thumbnailUrl={candidate.iconThumbnailUrl}
            path={candidate.iconPath}
          />
        </RowGlyph>
      ) : lead === 'inset' ? (
        <RowGlyph value={candidate.value} />
      ) : null}
      <span {...stylex.props(styles.text, stacked && styles.textStacked)}>
        <span {...stylex.props(styles.line)}>
          <span
            {...stylex.props(
              styles.title,
              runs != null && styles.titleSearching,
              candidate.disabled && styles.titleMuted
            )}
          >
            {runs ? <CandidateTitle runs={runs} /> : candidate.title}
          </span>
          {candidate.hint ? <span {...stylex.props(styles.hint)}>{candidate.hint}</span> : null}
        </span>
        {candidate.subtitle ? (
          <span
            {...stylex.props(
              styles.note,
              candidate.subtitleTone === 'warning' && styles.noteWarning
            )}
          >
            {candidate.subtitle}
          </span>
        ) : null}
        {candidate.disabledReason ? (
          <span {...stylex.props(styles.note)}>{candidate.disabledReason}</span>
        ) : null}
      </span>
      {trailing || sourceLabel ? (
        <span {...stylex.props(styles.trailing)}>
          {[sourceLabel, trailing].filter(Boolean).join(' · ')}
        </span>
      ) : null}
      {descends ? (
        <RowGlyph value={candidate.value}>
          <ChevronRight {...stylex.props(styles.chevron)} />
        </RowGlyph>
      ) : null}
    </MentionItem>
  );
}

/**
 * Desktop side panel for the highlighted candidate. Mobile docks a narrow
 * full-width strip with no hover, so it stays list-only.
 */
/**
 * Where a path gives way: the file it ends in (and its folder, when short)
 * stays whole, the folders before take the ellipsis. Exported for tests.
 */
export function splitPathTail(path: string): { head: string; tail: string } {
  const parts = path.split('/');
  if (parts.length < 2) return { head: '', tail: path };
  const lastTwo = parts.slice(-2).join('/');
  const tail = parts.length > 2 && lastTwo.length <= 32 ? lastTwo : (parts.at(-1) ?? path);
  return { head: path.slice(0, path.length - tail.length), tail };
}

/** A path on one line, truncated in its middle rather than wrapped mid-word. */
function MiddleTruncated({ value }: { value: string }) {
  const { head, tail } = splitPathTail(value);
  return (
    <>
      {head ? <span {...stylex.props(styles.truncateHead)}>{head}</span> : null}
      <span {...stylex.props(styles.truncateTail)}>{tail}</span>
    </>
  );
}

function CandidateDescription({ children }: { children: string }) {
  const spaceRef = React.useRef<HTMLDivElement>(null);
  const textRef = React.useRef<HTMLParagraphElement>(null);
  const [lines, setLines] = React.useState(1);

  React.useLayoutEffect(() => {
    const availableSpace = spaceRef.current;
    const paragraph = textRef.current;
    if (!availableSpace || !paragraph) return undefined;
    const measure = (availableHeight = availableSpace.clientHeight) => {
      const lineHeight = Number.parseFloat(getComputedStyle(paragraph).lineHeight);
      if (!Number.isFinite(lineHeight) || lineHeight <= 0) return;
      setLines(Math.max(1, Math.floor(availableHeight / lineHeight)));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(([entry]) => measure(entry.contentRect.height));
    observer.observe(availableSpace);
    return () => observer.disconnect();
  }, []);

  return (
    <div
      ref={spaceRef}
      data-mention-description=""
      {...stylex.props(styles.detailDescriptionSpace)}
    >
      <p
        ref={textRef}
        {...stylex.props(styles.detailDescription, styles.detailDescriptionLines(lines))}
      >
        {children}
      </p>
    </div>
  );
}

function CandidateDetailPane({ detail }: { detail: MentionCandidateDetail }) {
  // A Role is the composer's object, read with the composer's pane: same rows,
  // same wording for the ids, same instruction block — sized to this menu.
  if (detail.agentRole) {
    return (
      <div {...stylex.props(styles.detailSlot)}>
        <AgentRoleDetailPane
          role={detail.agentRole.role}
          agentConfig={detail.agentRole.agentConfig}
          machine={detail.agentRole.machine}
          machineLabel={detail.agentRole.machineLabel}
          availability={detail.agentRole.availability}
          xstyle={styles.roleDetail}
        />
      </div>
    );
  }
  return (
    <div data-mention-detail="" {...stylex.props(styles.detail)}>
      <div {...stylex.props(styles.detailContent)}>
        {detail.title ? (
          <p {...stylex.props(styles.detailPart, styles.detailTitle)}>{detail.title}</p>
        ) : null}
        {detail.meta?.length ? (
          <p {...stylex.props(styles.detailPart, styles.detailMeta)}>{detail.meta.join(' · ')}</p>
        ) : null}
        {detail.description ? (
          <CandidateDescription>{detail.description}</CandidateDescription>
        ) : null}
        {detail.rows?.length ? (
          <dl {...stylex.props(styles.detailPart, styles.detailRows)}>
            {detail.rows.map((row) => (
              <div key={row.label} {...stylex.props(styles.detailRow)}>
                <dt {...stylex.props(styles.detailRowLabel)}>{row.label}</dt>
                <dd
                  title={row.value}
                  {...stylex.props(styles.detailRowValue, row.mono && styles.mono)}
                >
                  {row.mono ? (
                    <MiddleTruncated value={row.value} />
                  ) : (
                    <span {...stylex.props(styles.truncateHead)}>{row.value}</span>
                  )}
                </dd>
              </div>
            ))}
          </dl>
        ) : null}
      </div>
    </div>
  );
}

function GroupLabel({ children }: { children: React.ReactNode }) {
  return <div {...stylex.props(styles.groupLabel)}>{children}</div>;
}

function Message({
  children,
  tone,
  centered = false,
}: {
  children: React.ReactNode;
  tone?: 'error' | 'loading';
  centered?: boolean;
}) {
  return (
    <div
      role={tone === 'error' ? 'alert' : tone === 'loading' ? 'status' : undefined}
      {...stylex.props(
        styles.message,
        tone === 'error' && styles.messageError,
        centered && styles.messageCentered
      )}
    >
      {tone === 'loading' ? <Spinner size="small" label={null} /> : null}
      {children}
    </div>
  );
}

function CategoryAction({ action }: { action: MentionCategoryAction }) {
  return (
    <Button
      variant="ghost"
      size="mini"
      aria-label={action.ariaLabel}
      onPointerDown={keepComposerFocus}
      onClick={action.onAction}
    >
      {action.label}
    </Button>
  );
}

function CategoryHeaderOptions({ header }: { header: NonNullable<MentionCategory['header']> }) {
  const selected = header.options.find((option) => option.selected)?.label;
  return (
    <ToggleGroup
      aria-label={header.ariaLabel}
      size="mini"
      value={selected ? [selected] : []}
      onValueChange={(next) => {
        // A pressed option cannot be un-pressed into "no scope"; only a new one answers.
        const option = header.options.find((entry) => entry.label === next[0]);
        if (option && !option.selected) option.onSelect();
      }}
      {...stylex.props(styles.headerOptions)}
    >
      {header.options.map((option) => (
        <Toggle key={option.label} value={option.label} onPointerDown={keepComposerFocus}>
          {option.label}
        </Toggle>
      ))}
    </ToggleGroup>
  );
}

/**
 * A second level names itself. Reached through `@`, the name is also the way
 * back — a "Back" that does not say where it is would need the name beside it
 * anyway; reached through its own trigger it has no level above, so it is only
 * a heading.
 */
function CategoryHeader({
  showBack,
  onBack,
  category,
  pathPrefix,
}: {
  showBack: boolean;
  onBack: () => void;
  category: MentionCategory;
  /** Current drilled-in directory path (e.g. `src/components/mentions/`) shown beside the back button. */
  pathPrefix?: string;
}) {
  const { t } = useTranslation();
  const isNestedPath = Boolean(pathPrefix);
  return (
    <div {...stylex.props(styles.header)}>
      {showBack ? (
        <Button
          variant="ghost"
          size="mini"
          aria-label={
            isNestedPath
              ? t('mention.menu.backToParent', {
                  category: category.label,
                  defaultValue: 'Back to {{category}}',
                })
              : t('mention.menu.backFrom', {
                  category: category.label,
                  defaultValue: '{{category}}, back to all categories',
                })
          }
          onPointerDown={keepComposerFocus}
          onClick={onBack}
        >
          <ChevronLeft {...stylex.props(styles.chevron)} />
          {category.label}
        </Button>
      ) : (
        <span {...stylex.props(styles.headerLabel)}>{category.label}</span>
      )}
      {pathPrefix ? (
        <span title={pathPrefix} {...stylex.props(styles.headerPath)}>
          <MiddleTruncated value={pathPrefix} />
        </span>
      ) : null}
      {category.header ? <CategoryHeaderOptions header={category.header} /> : null}
    </div>
  );
}

/**
 * Body of the two-level menu. Split out so the level rendering can be exercised
 * without the floating/positioning wrapper.
 */
export function MentionTwoLevelMenuBody({
  view,
  onBack,
  showBack,
  onCategoryNavigate,
  onCandidateSelect,
  onViewCommitted,
  onRootHeightMeasure,
  baselineHeight,
  detail,
  reserveDetail = false,
  docked = false,
}: {
  view: MentionMenuView;
  onBack: () => void;
  showBack: boolean;
  onCategoryNavigate?: (category: MentionCategory) => void;
  onCandidateSelect?: (category: MentionCategory, rank: number) => void;
  /** Fires after the body's `MentionItem` children have registered in layout commit. */
  onViewCommitted?: () => void;
  /** Reports the root category list's natural height so deeper views match it without vertical shift. */
  onRootHeightMeasure?: (height: number) => void;
  /** Minimum height (in px) inherited from the root category list on desktop `@` navigation. */
  baselineHeight?: number | null;
  /** Side panel for the highlighted candidate; omitted on mobile. */
  detail?: MentionCandidateDetail | null;
  /** Reserve the right detail column while a detail category is loading or empty so width never jumps. */
  reserveDetail?: boolean;
  /** The docked mobile strip scrolls itself; the rows only flow inside it. */
  docked?: boolean;
}) {
  const { t } = useTranslation();
  const now = useStableNow();
  const listStyle = [styles.list, docked && styles.listDocked];
  const term = view.level === 'categories' ? '' : view.term;
  const bodyRef = React.useRef<HTMLDivElement>(null);
  const lastPointerPosRef = React.useRef<{ x: number; y: number } | null>(null);
  const pointerGuardOriginRef = React.useRef<{ x: number; y: number } | null>(null);
  const fileDirPrefix =
    view.level === 'category' ? getFileDirectoryPrefix(view.category.id, term) : null;
  const levelKey =
    view.level === 'category' ? `category:${view.category.id}:${fileDirPrefix ?? ''}` : view.level;
  const prevLevelKeyRef = React.useRef(levelKey);
  React.useLayoutEffect(() => {
    if (prevLevelKeyRef.current === levelKey) return;
    prevLevelKeyRef.current = levelKey;
    // Arm a tiny movement threshold after level changes so a stationary pointer
    // or Back-button click jitter over row 0 cannot hijack restored highlight.
    pointerGuardOriginRef.current = lastPointerPosRef.current;
  }, [levelKey]);

  const recordTrackedPointer = (event: React.PointerEvent): boolean => {
    if (event.pointerType !== 'mouse' && event.pointerType !== 'pen') return false;
    lastPointerPosRef.current = { x: event.clientX, y: event.clientY };
    return true;
  };

  const handlePointerDownCapture = (event: React.PointerEvent) => {
    recordTrackedPointer(event);
  };

  const handlePointerMoveCapture = (event: React.PointerEvent) => {
    if (!recordTrackedPointer(event)) return;
    const guard = pointerGuardOriginRef.current;
    if (!guard) return;
    if (Math.hypot(event.clientX - guard.x, event.clientY - guard.y) < 4) {
      event.stopPropagation();
      return;
    }
    pointerGuardOriginRef.current = null;
  };

  React.useLayoutEffect(() => {
    onViewCommitted?.();
  }, [onViewCommitted, view]);

  const isRootLevel = view.level === 'categories';
  React.useLayoutEffect(() => {
    if (docked || !isRootLevel || !onRootHeightMeasure) return undefined;
    const node = bodyRef.current;
    if (!node) return undefined;
    const report = () => {
      // Use `offsetHeight` (falling back to bounding rect in jsdom) so an active
      // open scale transform on the surface never shrinks the measured baseline height.
      const measured = node.offsetHeight || Math.round(node.getBoundingClientRect().height);
      if (measured > 0) onRootHeightMeasure(measured);
    };
    report();
    return observeResizeOnAnimationFrame(node, report);
  }, [docked, isRootLevel, onRootHeightMeasure]);

  const list = <div {...stylex.props(styles.level)}>{renderLevel()}</div>;
  const resolvedBaselineHeight =
    !docked && !isRootLevel && baselineHeight != null && baselineHeight > 0
      ? Math.min(Math.max(baselineHeight, MIN_BASELINE_HEIGHT_PX), MAX_BASELINE_HEIGHT_PX)
      : null;
  const bodyHeightStyle =
    resolvedBaselineHeight !== null
      ? {
          minHeight: `min(${resolvedBaselineHeight}px, calc(var(--mention-available-height, 100vh) - 10px))`,
        }
      : undefined;

  const hasDetailColumn = Boolean(detail) || (!docked && reserveDetail);

  // Keep the scroller mounted when hover adds or removes a detail pane;
  // replacing its ancestors resets scroll and moves the row under the pointer.
  return (
    <div
      ref={bodyRef}
      onPointerDownCapture={handlePointerDownCapture}
      onPointerMoveCapture={handlePointerMoveCapture}
      {...stylex.props(styles.body, hasDetailColumn && styles.withDetail)}
      style={bodyHeightStyle}
    >
      <div {...stylex.props(styles.withDetailList)}>{list}</div>
      {detail ? (
        <CandidateDetailPane detail={detail} />
      ) : hasDetailColumn ? (
        <div
          aria-hidden="true"
          data-mention-detail-placeholder=""
          {...stylex.props(styles.detail)}
        />
      ) : null}
    </div>
  );

  function noMatch(query: string) {
    return t('mention.menu.noMatch', {
      term: query,
      defaultValue: 'Nothing matches “{{term}}”',
    });
  }

  function renderLevel() {
    if (view.level === 'categories') {
      return (
        <div {...stylex.props(listStyle)}>
          {view.pinnedGroups?.map((group) => (
            <React.Fragment key={`pinned:${group.category.id}`}>
              <GroupLabel>{group.category.label}</GroupLabel>
              {group.candidates.map((candidate, rank) => (
                <CandidateRow
                  key={candidate.value}
                  candidate={candidate}
                  lead="mark"
                  term=""
                  now={now}
                  onSelect={() => onCandidateSelect?.(group.category, rank)}
                />
              ))}
              {group.hasMore ? (
                <CategoryRow
                  key={`more:${group.category.id}`}
                  category={group.category}
                  onNavigate={onCategoryNavigate}
                />
              ) : null}
            </React.Fragment>
          ))}
          {view.categories.map((category) => (
            <CategoryRow key={category.id} category={category} onNavigate={onCategoryNavigate} />
          ))}
        </div>
      );
    }

    if (view.level === 'aggregate') {
      if (view.rankedCandidates) {
        const pendingGroups = view.groups.filter(
          ({ category, candidates }) =>
            candidates.length === 0 &&
            (category.status === 'loading' || category.status === 'error')
        );
        if (
          view.rankedCandidates.length === 0 &&
          pendingGroups.length === 0 &&
          view.categories.length === 0
        ) {
          return <Message centered>{noMatch(view.term)}</Message>;
        }
        return (
          <div {...stylex.props(listStyle)}>
            {view.rankedCandidates.map(({ category, candidate }, rank) => (
              <CandidateRow
                key={candidate.value}
                candidate={candidate}
                lead="mark"
                term={term}
                now={now}
                sourceLabel={category.label}
                onSelect={() => onCandidateSelect?.(category, rank)}
              />
            ))}
            {view.categories.map((category) => (
              <CategoryRow key={category.id} category={category} onNavigate={onCategoryNavigate} />
            ))}
            {pendingGroups.map(({ category }) => (
              <React.Fragment key={category.id}>
                <GroupLabel>{category.label}</GroupLabel>
                {category.message ? (
                  <Message tone={category.status === 'error' ? 'error' : undefined}>
                    {category.message}
                  </Message>
                ) : (
                  <Message tone="loading">{t('mention.menu.loading', 'Loading…')}</Message>
                )}
              </React.Fragment>
            ))}
          </div>
        );
      }
      if (view.categories.length === 0 && view.groups.length === 0) {
        return <Message centered>{noMatch(view.term)}</Message>;
      }
      // Category rows each lead with their own glyph; a result leads with one
      // only when its kind is not the group heading's.
      const anyOwn =
        view.categories.length > 0 ||
        view.groups.some((group) =>
          group.candidates.some((candidate) => carriesOwnMark(candidate, group.category))
        );
      return (
        <div {...stylex.props(listStyle)}>
          {view.categories.map((category) => (
            <CategoryRow key={category.id} category={category} onNavigate={onCategoryNavigate} />
          ))}
          {view.groups.map((group) => (
            <React.Fragment key={group.category.id}>
              <GroupLabel>{group.category.label}</GroupLabel>
              {group.candidates.length === 0 ? (
                group.category.message ? (
                  <Message tone={group.category.status === 'error' ? 'error' : undefined}>
                    {group.category.message}
                  </Message>
                ) : group.category.status === 'loading' ? (
                  <Message tone="loading">{t('mention.menu.loading', 'Loading…')}</Message>
                ) : (
                  <Message>{t('mention.menu.noResults', 'No results')}</Message>
                )
              ) : null}
              {group.candidates.map((candidate, rank) => (
                <CandidateRow
                  key={candidate.value}
                  candidate={candidate}
                  lead={leadFor(carriesOwnMark(candidate, group.category), anyOwn)}
                  term={term}
                  now={now}
                  onSelect={() => onCandidateSelect?.(group.category, rank)}
                />
              ))}
            </React.Fragment>
          ))}
        </div>
      );
    }

    const { category, candidates } = view;
    const anyOwn = candidates.some((candidate) => carriesOwnMark(candidate, category));
    return (
      <>
        <CategoryHeader
          showBack={showBack}
          onBack={onBack}
          category={category}
          pathPrefix={fileDirPrefix ?? undefined}
        />
        {category.notice ? <div {...stylex.props(styles.notice)}>{category.notice}</div> : null}
        {category.message ? (
          <Message centered tone={category.status === 'error' ? 'error' : undefined}>
            {category.message}
          </Message>
        ) : candidates.length > 0 ? (
          <div {...stylex.props(listStyle)}>
            {candidates.map((candidate, rank) => (
              <CandidateRow
                key={candidate.value}
                candidate={candidate}
                lead={leadFor(carriesOwnMark(candidate, category), anyOwn)}
                term={term}
                now={now}
                onSelect={() => onCandidateSelect?.(category, rank)}
              />
            ))}
          </div>
        ) : category.status === 'loading' ? (
          <Message centered tone="loading">
            {t('mention.menu.loading', 'Loading…')}
          </Message>
        ) : category.emptyState ? (
          // The category's own empty state knows more (a scope to widen) than
          // a generic line does.
          <div {...stylex.props(styles.emptyState)}>
            <span>{category.emptyState.message}</span>
            {category.emptyState.action ? (
              <CategoryAction action={category.emptyState.action} />
            ) : null}
          </div>
        ) : term ? (
          // A term that names nothing says so; it never falls back to the list.
          <Message centered>{noMatch(term)}</Message>
        ) : (
          <Message centered>{t('mention.menu.noResults', 'No results')}</Message>
        )}
      </>
    );
  }
}

/**
 * Fixed baseline widths so browsing categories, filtering results, or toggling
 * a side detail pane never jitters horizontally — always capped to the composer
 * and viewport.
 */
const width = stylex.create({
  /** Root category index: compact 220px column matching the detail view's list column. */
  menuRoot: {
    width: 'min(220px, var(--mention-input-width), calc(100vw - 2rem))',
    maxWidth: 'min(var(--mention-input-width), calc(100vw - 2rem)) !important',
  },
  /** Single-column second-level categories and aggregate search share one fixed 408px width. */
  menuExpanded: {
    width: 'min(408px, var(--mention-input-width), calc(100vw - 2rem))',
    maxWidth: 'min(var(--mention-input-width), calc(100vw - 2rem)) !important',
  },
  /** Detail views (Skills, Agent Roles): ~224px list beside the 300px detail pane. */
  menuWithDetail: {
    width: 'min(536px, var(--mention-input-width), calc(100vw - 2rem))',
    maxWidth: 'min(var(--mention-input-width), calc(100vw - 2rem)) !important',
  },
});

/**
 * The single `@` mention menu: a category list, an aggregate search, or one
 * scoped category. Replaces the per-trigger menus; `/` still opens the command
 * category directly through its `directTrigger`.
 */
export function MentionTwoLevelMenu({
  categories,
  surface = 'unknown',
  menuSide = 'bottom',
  anchor = 'caret',
  mobileDocked = true,
  mobilePanelPlacement = 'above-composer',
}: {
  categories: MentionCategory[];
  surface?: MentionSurface;
  /** An explicit `top` caret menu stays above while one row fits there. */
  menuSide?: 'top' | 'bottom';
  /** `caret` follows the insertion point; `composer` anchors to the nearest
   *  `[data-mention-frame]` for surfaces that explicitly want a fixed menu. */
  anchor?: 'caret' | 'composer';
  /** Keep the <640px docked panel. False keeps the floating popover on mobile —
   *  for an editor mid-conversation where "dock above the composer" has no
   *  bottom-anchored composer to sit over. */
  mobileDocked?: boolean;
  /** Full-height composers dock the mobile panel above their footer. */
  mobilePanelPlacement?: 'above-composer' | 'bottom';
}) {
  const context = useMentionContext('MentionTwoLevelMenu');
  const isMobileViewport = useIsMentionMobile();
  const isMobile = isMobileViewport && mobileDocked;
  const trigger = context.trigger;
  const search = context.filterStore.search;
  const open = context.open;

  const view = React.useMemo(
    () => (open ? selectMentionMenuViewForTrigger(categories, trigger, search) : null),
    [categories, open, search, trigger]
  );

  const activateCategory = useMentionCategoryActivation(open, view, categories);

  // Register the product-owned `@` file-path back-target resolver on the
  // product-neutral `ui/mention` primitive so ArrowLeft and Back step up
  // manually typed or edited file paths (`@src/a/b` -> `@src/a/` -> `@file:`)
  // without leaking `file:` or `/` rules into `ui/mention` or non-`@` triggers.
  const { registerNavigateBackResolver } = context;
  React.useLayoutEffect(() => {
    return registerNavigateBackResolver(({ trigger: activeTrigger, search: currentSearch }) => {
      if (activeTrigger !== '@') return null;
      if (parseMentionNamespaceSearch(currentSearch) !== null) return null;
      if (!currentSearch.includes('/')) return null;
      const fileCategory = categories.find((entry) => entry.id === 'file');
      if (!fileCategory || fileCategory.status === 'disabled') return null;
      const trimmed = currentSearch.replace(/\/+$/, '');
      const lastSlash = trimmed.lastIndexOf('/');
      return lastSlash > 0
        ? `${activeTrigger}${trimmed.slice(0, lastSlash + 1)}`
        : getCategoryNavigateText(fileCategory);
    });
  }, [categories, registerNavigateBackResolver]);

  // Remember which category (and directory inside Files) the user came from so
  // navigating back restores highlight on that row instead of jumping to row 0.
  const lastCategoryIdRef = React.useRef<MentionCategory['id'] | null>(null);
  const lastFileFolderRef = React.useRef<string | null>(null);
  React.useLayoutEffect(() => {
    if (view === null || view.level === 'aggregate') {
      lastCategoryIdRef.current = null;
      lastFileFolderRef.current = null;
    } else if (view.level === 'category') {
      lastCategoryIdRef.current = view.category.id;
      const nextFolder = getFileDirectoryPrefix(view.category.id, view.term);
      if (nextFolder) {
        // Keep a deeper stored folder while stepping back (e.g. through an
        // async loading render) so highlight restoration still knows which child
        // directory was just exited.
        const currentStored = lastFileFolderRef.current;
        if (!currentStored || !currentStored.startsWith(nextFolder)) {
          lastFileFolderRef.current = nextFolder;
        }
      } else if (view.category.id !== 'file') {
        lastFileFolderRef.current = null;
      }
    }
  }, [view]);

  // Highlight the first row whenever the level or result set changes, so Enter
  // always has a target — or restore the active category when returning to root.
  // Keyed so typing does not re-highlight on every render.
  const highlightKey =
    view === null
      ? null
      : view.level === 'categories'
        ? `categories:${view.categories.length}:${view.pinnedGroups?.map((group) => `${group.category.id}:${group.candidates.map((c) => c.value).join(',')}`).join('|') ?? ''}`
        : view.level === 'aggregate'
          ? `aggregate:${view.term}:${view.groups.map((group) => `${group.category.id}:${group.candidates.length}`).join(',')}`
          : `category:${view.category.id}:${view.term}:${view.candidates.length}:${view.candidates.filter((c) => !c.disabled).length}`;
  const highlightedKeyRef = React.useRef<string | null>(null);
  const { getEnabledItems, onHighlightedItemChange } = context;
  const viewLevel = view?.level ?? null;
  const viewCategoryId = view?.level === 'category' ? view.category.id : null;
  const viewTerm = view?.level === 'category' ? view.term : '';

  const applyInitialHighlight = React.useCallback(() => {
    if (highlightKey === null) {
      highlightedKeyRef.current = null;
      return;
    }
    if (highlightedKeyRef.current === highlightKey) return;
    const items = getEnabledItems();
    if (!items.length) {
      // Advance the latch even on empty/loading/error levels so returning back
      // to the root category list still triggers active-category restoration.
      highlightedKeyRef.current = highlightKey;
      return;
    }
    const returningCategoryId = viewLevel === 'categories' ? lastCategoryIdRef.current : null;
    if (viewLevel === 'categories') {
      lastCategoryIdRef.current = null;
      lastFileFolderRef.current = null;
    }
    const storedFolder = lastFileFolderRef.current;
    const returningFolder =
      viewLevel === 'category' &&
      viewCategoryId === 'file' &&
      storedFolder !== null &&
      storedFolder !== viewTerm &&
      storedFolder.startsWith(viewTerm)
        ? storedFolder
        : null;
    if (returningFolder) {
      lastFileFolderRef.current = getFileDirectoryPrefix('file', viewTerm);
    }
    const target =
      (returningCategoryId
        ? items.find((item) => item.value === `category:${returningCategoryId}`)
        : null) ??
      (returningFolder ? items.find((item) => item.value === returningFolder) : null) ??
      items[0] ??
      null;
    if (!target) return;
    highlightedKeyRef.current = highlightKey;
    onHighlightedItemChange(target);
    target.ref.current?.scrollIntoView?.({ block: 'nearest' });
  }, [getEnabledItems, highlightKey, onHighlightedItemChange, viewCategoryId, viewLevel, viewTerm]);

  // Reset the highlight latch when the menu closes; highlighting on open and
  // level changes runs from `MentionTwoLevelMenuBody`'s `onViewCommitted`
  // layout effect so child `MentionItem`s inside the Portal have registered.
  React.useLayoutEffect(() => {
    if (highlightKey === null) {
      highlightedKeyRef.current = null;
    }
  }, [highlightKey]);

  // The click equivalent of the primitive's Backspace/ArrowLeft contract; mobile
  // has no Backspace habit, so the second level always carries a visible way
  // out. Focus stays in the composer — the menu closes the moment it blurs.
  const { onNavigateBack, inputRef } = context;
  const handleBack = React.useCallback(() => {
    if (onNavigateBack({ allowResolver: true })) inputRef.current?.focus();
  }, [inputRef, onNavigateBack]);

  // Side panel follows the highlight. Falls back to the first candidate so the
  // pane is populated before the highlight effect lands, and stays off mobile
  // where the docked strip is too narrow and there is no hover to preview with.
  const visibleCandidates = React.useMemo(() => getMentionViewCandidates(view), [view]);
  const highlightedValue = context.highlightedItem?.value ?? null;
  const detail = React.useMemo(() => {
    if (isMobile) return null;
    const match =
      visibleCandidates.find((candidate) => candidate.value === highlightedValue) ??
      visibleCandidates[0];
    if (!match?.detail) return null;
    // A pane is headed by what it describes; a Role's pane heads itself.
    return match.detail.agentRole || match.detail.title
      ? match.detail
      : { ...match.detail, title: match.title };
  }, [highlightedValue, isMobile, visibleCandidates]);

  const postHog = usePostHog();
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const analyticsBase = React.useMemo(() => ({ workspaceId, surface }), [surface, workspaceId]);

  // One `menu_open` per open, reset when it closes.
  const shouldReportMenuOpen = useFireOncePerCycle<'menu-open'>(open);
  React.useEffect(() => {
    if (!open || !shouldReportMenuOpen('menu-open')) return;
    captureMentionMenuOpen(postHog, analyticsBase, {
      level: view?.level ?? 'none',
      categoryCount: categories.length,
    });
  }, [analyticsBase, categories.length, open, postHog, shouldReportMenuOpen, view?.level]);

  // The first-to-second-level step. Reported from the resolved view rather than
  // the row callback: a navigation item never fires `onMentionSelect`, and this
  // also covers the keyboard route into a category. Leaving a category and
  // coming back is a real second entry, so this is key-change and not once-only.
  const shouldReportCategoryEnter = useFireOnKeyChange<string | null>();
  const scopedCategoryId = view?.level === 'category' ? view.category.id : null;
  const scopedTermLength = view?.level === 'category' ? view.term.length : 0;
  React.useEffect(() => {
    if (!shouldReportCategoryEnter(scopedCategoryId) || !scopedCategoryId) return;
    captureMentionCategoryEnter(postHog, analyticsBase, {
      category: scopedCategoryId,
      termLength: scopedTermLength,
    });
    // `scopedTermLength` is read at entry only; it must not re-fire on typing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [analyticsBase, postHog, scopedCategoryId, shouldReportCategoryEnter]);

  const handleCandidateSelect = React.useCallback(
    (category: MentionCategory, rank: number) => {
      captureMentionSelect(postHog, analyticsBase, {
        category: category.id,
        level: view?.level ?? 'none',
        rank,
        termLength: search.length,
      });
    },
    [analyticsBase, postHog, search.length, view?.level]
  );

  // Lock deeper/detail views to the root category list's height so switching
  // levels, filtering results, or toggling detail panes never shifts vertically.
  const [rootHeight, setRootHeight] = React.useState<number | null>(null);
  const handleRootHeightMeasure = React.useCallback((height: number) => {
    setRootHeight((previous) => (previous === height ? previous : height));
  }, []);

  // Retain the last committed open view while MentionContent runs its close
  // exit transition; only retain when `!open` so an open null-view state never
  // traps a stale menu on screen.
  type RetainedMenuContent = {
    view: MentionMenuView;
    detail: MentionCandidateDetail | null;
    reserveDetail: boolean;
    showBack: boolean;
    baselineHeight: number | null;
  };
  const currentContent: RetainedMenuContent | null = React.useMemo(
    () =>
      view
        ? {
            view,
            detail,
            reserveDetail:
              !isMobile &&
              (Boolean(detail) || (view.level === 'category' && Boolean(view.category.hasDetail))),
            // A category reached through its own trigger has no level above it to go
            // back to; only the `@` route shows the way out.
            showBack: view.level === 'category' && trigger === '@',
            baselineHeight: trigger === '@' ? rootHeight : null,
          }
        : null,
    [detail, isMobile, rootHeight, trigger, view]
  );
  const [closingContent, setClosingContent] = React.useState<RetainedMenuContent | null>(null);
  React.useLayoutEffect(() => {
    if (open) {
      setClosingContent(currentContent);
    }
  }, [currentContent, open]);
  const handleExitComplete = React.useCallback(() => {
    setClosingContent(null);
    setRootHeight(null);
  }, []);

  const displayContent = open ? currentContent : closingContent;
  if (!displayContent) return null;

  return (
    // The docked mobile panel places itself; this width is the desktop popup's.
    // Caret menus follow typing; an explicit top menu scrolls above the caret.
    <MentionContent
      positionAnchor={anchor}
      side={menuSide}
      sideOffset={8}
      dockedOnMobile={mobileDocked}
      fitViewport={anchor === 'caret'}
      onExitComplete={handleExitComplete}
      style={anchor === 'caret' ? { overflowY: 'auto', overscrollBehavior: 'contain' } : undefined}
      mobilePanelPlacement={mobilePanelPlacement}
      className={
        stylex.props(
          displayContent.reserveDetail
            ? width.menuWithDetail
            : displayContent.view.level === 'categories'
              ? width.menuRoot
              : width.menuExpanded
        ).className
      }
    >
      <MentionTwoLevelMenuBody
        view={displayContent.view}
        onBack={handleBack}
        showBack={displayContent.showBack}
        onCategoryNavigate={activateCategory}
        onCandidateSelect={handleCandidateSelect}
        onViewCommitted={open ? applyInitialHighlight : undefined}
        onRootHeightMeasure={open ? handleRootHeightMeasure : undefined}
        baselineHeight={displayContent.baselineHeight}
        detail={displayContent.detail}
        reserveDetail={displayContent.reserveDetail}
        docked={isMobile}
      />
    </MentionContent>
  );
}
