import { useEffect, useState, type ComponentType, type CSSProperties, type ReactNode } from 'react';
import { Command as Cmdk } from 'cmdk';
import * as stylex from '@stylexjs/stylex';
import { ChevronDown, ChevronUp, MessageSquare, Search } from 'lucide-react';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, radius, space } from '@lody/ui/tokens/scales.stylex';
import type {
  ConversationSearchHit,
  ConversationSearchSource,
  ConversationSearchStatus,
} from '@/lib/conversation-search-native';
import { Dialog } from '@/ui/dialog';
import { formatKeyParts } from '@/lib/commands';
import { isImeComposingNativeKeyboardEvent } from '@/lib/ime';
import type { ConversationSearchOrder } from './use-conversation-search';

export type PaletteIcon = ComponentType<{ className?: string; strokeWidth?: number }>;

export type PaletteResult = {
  kind: 'command' | 'session';
  /** cmdk item value — must be unique + stable. */
  key: string;
  title: string;
  subtitle: string | null;
  /** Command keybinding (registry syntax) to show on the right, if any. */
  shortcut: string | null;
  /** Right-aligned trailing text (e.g. a session's compact last-activity time). */
  trailing?: string | null;
  /**
   * What the command does, drawn as a glyph. A command without one gets an
   * empty column rather than a stand-in: a glyph every row shares says nothing.
   */
  icon?: PaletteIcon;
  /** The heading this row sits under. Consecutive rows with one heading form a group. */
  group?: string;
  run: () => void;
};

export type CommandPaletteLabels = {
  placeholder: string;
  empty: string;
  navigate: string;
  select: string;
  close: string;
};

export type ConversationSearchDisplayGroup = {
  readonly sessionId: string;
  readonly title: string;
  readonly latestHitTimeLabel: string | null;
  readonly hitCount: number;
  readonly hitCountCapped: boolean;
  readonly hits: readonly ConversationSearchHit[];
};

export type ConversationSearchViewLabels = {
  readonly sectionHeading: string;
  readonly orderRecent: string;
  readonly orderRelevant: string;
  readonly sourceUser: string;
  readonly sourceAssistant: string;
  readonly sourcePlan: string;
  readonly matchCount: (count: number, capped: boolean) => string;
  readonly previousMatch: string;
  readonly nextMatch: string;
  readonly searching: string;
  readonly loadMore?: string;
  readonly coverage: (status: ConversationSearchStatus) => string;
  readonly indexingNewContent: string;
  readonly unsyncedSessions: (count: number) => string;
};

export type ConversationSearchViewProps = {
  readonly enabled: boolean;
  readonly isSearching: boolean;
  readonly order: ConversationSearchOrder;
  readonly onOrderChange: (order: ConversationSearchOrder) => void;
  readonly status: ConversationSearchStatus | null;
  readonly loading: boolean;
  readonly loadingMore?: boolean;
  readonly hasMore?: boolean;
  readonly onLoadMore?: () => void;
  readonly groups: readonly ConversationSearchDisplayGroup[];
  readonly activeHit: {
    readonly sessionId: string;
    readonly messageId: string;
    readonly hitIndex?: number;
  } | null;
  readonly activeHitPosition: { readonly current: number; readonly total: number } | null;
  readonly onSelectHit: (sessionId: string, messageId: string, hitIndex?: number) => void;
  readonly onStepPrev: () => void;
  readonly onStepNext: () => void;
  readonly labels: ConversationSearchViewLabels;
};

export type CommandPaletteViewProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  query: string;
  onQueryChange: (query: string) => void;
  results: PaletteResult[];
  labels: CommandPaletteLabels;
  conversationSearch?: ConversationSearchViewProps;
};

/**
 * The panel hangs from a fixed top edge instead of being centred, so the input
 * stays put while the list below it grows and shrinks with the query — the
 * reason the old panel had a fixed height and a mostly empty body.
 */
const PANEL_STYLE: CSSProperties = {
  insetBlockStart: '14vh',
  transform: 'translate(-50%, 0)',
  width: 'min(640px, calc(100vw - 32px))',
  maxHeight: 'min(560px, 76vh)',
  padding: 0,
  gap: 0,
  overflow: 'hidden',
  zIndex: 'var(--z-command-palette, 85)',
};

const WASH = (percent: number) => `color-mix(in oklab, transparent, ${colors.label} ${percent}%)`;

const styles = stylex.create({
  backdrop: { backgroundColor: 'oklab(0 0 0 / 0.3)' },
  backdropBrowsing: { backgroundColor: 'oklab(0 0 0 / 0.1)' },
  root: { display: 'flex', flexDirection: 'column', minHeight: 0, color: colors.label },
  field: {
    display: 'flex',
    alignItems: 'center',
    gap: space[3],
    flexShrink: 0,
    height: '52px',
    paddingInline: space[4],
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
  },
  fieldIcon: { flexShrink: 0, width: '16px', height: '16px', color: colors.tertiaryLabel },
  input: {
    flexGrow: 1,
    minWidth: 0,
    height: '100%',
    padding: 0,
    borderWidth: 0,
    outlineStyle: 'none',
    // The whole panel is the field; a ring around the input inside it would be a second edge.
    boxShadow: 'none',
    backgroundColor: 'transparent',
    color: colors.label,
    fontFamily: 'inherit',
    fontSize: '15px',
    '::placeholder': { color: colors.tertiaryLabel },
  },
  searchToolbar: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    flexShrink: 0,
    paddingInline: space[4],
    paddingBlock: '6px',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    fontSize: '11.5px',
    color: colors.secondaryLabel,
  },
  orderGroup: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
  },
  orderButton: {
    paddingInline: '8px',
    paddingBlock: '3px',
    borderWidth: 0,
    borderRadius: radius.small,
    backgroundColor: { default: 'transparent', ':hover': WASH(6) },
    color: colors.secondaryLabel,
    fontFamily: 'inherit',
    fontSize: '11.5px',
    fontWeight: 500,
    cursor: 'pointer',
  },
  orderButtonActive: {
    backgroundColor: WASH(10),
    color: colors.label,
  },
  stepperGroup: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    fontVariantNumeric: 'tabular-nums',
  },
  stepperButton: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '22px',
    height: '22px',
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.small,
    backgroundColor: { default: 'transparent', ':hover': WASH(8) },
    color: colors.secondaryLabel,
    cursor: 'pointer',
  },
  stepperIcon: { width: '14px', height: '14px' },
  list: {
    minHeight: 0,
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    padding: space[1.5],
    scrollPaddingBlock: space[1.5],
  },
  group: { paddingBlockEnd: space[1] },
  heading: {
    margin: 0,
    paddingInline: space[2],
    paddingBlockStart: space[2],
    paddingBlockEnd: space[1],
    fontSize: '11px',
    fontWeight: 500,
    lineHeight: '16px',
    color: colors.tertiaryLabel,
    userSelect: 'none',
  },
  row: {
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    minWidth: 0,
    height: '36px',
    paddingInline: space[2],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    fontSize: '13.5px',
    color: colors.label,
    cursor: 'default',
    userSelect: 'none',
    transitionProperty: 'background-color',
    transitionDuration: duration.fast,
  },
  rowActive: { backgroundColor: WASH(7) },
  glyphSlot: {
    display: 'inline-flex',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    width: '18px',
    height: '18px',
    color: colors.secondaryLabel,
  },
  glyphSlotActive: { color: colors.label },
  glyph: { width: '16px', height: '16px' },
  title: {
    flexGrow: 1,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  trailing: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    gap: space[2],
    maxWidth: '45%',
    fontSize: '12px',
    color: colors.tertiaryLabel,
  },
  subtitle: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  time: { flexShrink: 0, fontVariantNumeric: 'tabular-nums' },
  /** A shortcut is trailing metadata, as in a menu: the keys in text, spaced like caps. */
  keys: {
    display: 'inline-flex',
    gap: '3px',
    fontVariantNumeric: 'tabular-nums',
    letterSpacing: '0.02em',
  },
  contentGroup: {
    paddingBlockEnd: space[1.5],
  },
  contentGroupHeader: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    paddingInline: space[2],
    paddingBlockStart: space[1.5],
    paddingBlockEnd: '4px',
    fontSize: '12px',
    color: colors.secondaryLabel,
    userSelect: 'none',
  },
  contentGroupTitle: {
    flexGrow: 1,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontWeight: 500,
    color: colors.label,
  },
  contentGroupMeta: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[2],
    flexShrink: 0,
    fontSize: '11.5px',
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  snippetRow: {
    display: 'flex',
    alignItems: 'baseline',
    gap: space[2],
    minWidth: 0,
    paddingInline: space[2],
    paddingBlock: '6px',
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    fontSize: '12.5px',
    lineHeight: '18px',
    color: colors.secondaryLabel,
    cursor: 'pointer',
    userSelect: 'none',
    transitionProperty: 'background-color',
    transitionDuration: duration.fast,
  },
  snippetRowSelected: {
    backgroundColor: WASH(10),
    color: colors.label,
  },
  sourceBadge: {
    flexShrink: 0,
    paddingInline: '5px',
    paddingBlock: '1px',
    borderRadius: radius.small,
    backgroundColor: WASH(8),
    fontSize: '10.5px',
    fontWeight: 500,
    color: colors.secondaryLabel,
  },
  snippetText: {
    flexGrow: 1,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  snippetMark: {
    backgroundColor: 'color-mix(in oklab, transparent, var(--color-accent, #f59e0b) 28%)',
    color: colors.label,
    borderRadius: '2px',
    paddingInline: '1px',
  },
  loadMoreWrap: {
    display: 'flex',
    justifyContent: 'center',
    paddingBlockStart: space[1],
    paddingBlockEnd: space[1.5],
  },
  loadMoreButton: {
    paddingInline: space[3],
    paddingBlock: '5px',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.medium,
    backgroundColor: { default: 'transparent', ':hover': WASH(6) },
    color: colors.secondaryLabel,
    fontFamily: 'inherit',
    fontSize: '12px',
    fontWeight: 500,
    cursor: 'pointer',
  },
  coverageBar: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[2],
    flexShrink: 0,
    paddingInline: space[4],
    paddingBlock: '6px',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    fontSize: '11px',
    color: colors.tertiaryLabel,
    userSelect: 'none',
  },
  coverageDot: {
    opacity: 0.6,
  },
  empty: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: space[2],
    paddingBlock: '36px',
    paddingInline: space[4],
    fontSize: '13px',
    color: colors.secondaryLabel,
  },
  emptyIcon: { width: '20px', height: '20px', color: colors.tertiaryLabel },
  footer: {
    display: 'flex',
    alignItems: 'center',
    gap: space[4],
    flexShrink: 0,
    height: '34px',
    paddingInline: space[4],
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    fontSize: '11.5px',
    color: colors.tertiaryLabel,
    userSelect: 'none',
  },
  footerHint: { display: 'inline-flex', alignItems: 'center', gap: '5px' },
  footerKey: { color: colors.secondaryLabel },
  footerEnd: { marginInlineStart: 'auto' },
});

function snippetKey(sessionId: string, messageId: string, index: number) {
  return `content:${sessionId}:${messageId}:${index}`;
}

function sourceLabel(source: ConversationSearchSource, labels: ConversationSearchViewLabels) {
  switch (source) {
    case 'user':
      return labels.sourceUser;
    case 'plan':
      return labels.sourcePlan;
    default:
      return labels.sourceAssistant;
  }
}

function renderHighlightedSnippet(
  text: string,
  highlights: ReadonlyArray<readonly [number, number]>
): ReactNode {
  if (!highlights.length) return text;
  const sorted = [...highlights]
    .filter(([start, end]) => start >= 0 && end > start && start < text.length)
    .sort((a, b) => a[0] - b[0]);
  if (!sorted.length) return text;
  const parts: ReactNode[] = [];
  let cursor = 0;
  sorted.forEach(([rawStart, rawEnd], index) => {
    const start = Math.max(cursor, rawStart);
    const end = Math.min(text.length, rawEnd);
    if (start > cursor) parts.push(text.slice(cursor, start));
    if (end > start) {
      parts.push(
        <mark key={`hl-${index}-${start}`} {...stylex.props(styles.snippetMark)}>
          {text.slice(start, end)}
        </mark>
      );
      cursor = end;
    }
  });
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}

/**
 * Presentational shell for the ⌘K palette. Pure (no atoms/router), so it
 * renders in Storybook with mock results; the container (`command-palette.tsx`)
 * wires the data. With no query the commands are grouped under their category;
 * with one the results merge commands, title matches, and conversation content hits.
 */
export function CommandPaletteView({
  open,
  onOpenChange,
  query,
  onQueryChange,
  results,
  labels,
  conversationSearch,
}: CommandPaletteViewProps) {
  const contentKeys = conversationSearch?.enabled
    ? conversationSearch.groups.flatMap((group) =>
        group.hits.slice(0, 2).map((hit, idx) => snippetKey(group.sessionId, hit.messageId, idx))
      )
    : [];
  const allKeys = [...results.map((r) => r.key), ...contentKeys];

  // cmdk marks the row under the keyboard with a data attribute StyleX cannot
  // select, so the palette holds that value itself and styles the row from it.
  const [active, setActive] = useState(allKeys[0] ?? '');
  useEffect(() => {
    if (!allKeys.includes(active)) setActive(allKeys[0] ?? '');
  }, [allKeys, active]);

  // Keep cmdk focus aligned when the user steps through matches via Prev/Next.
  const activeHit = conversationSearch?.activeHit ?? null;
  useEffect(() => {
    if (!activeHit || !conversationSearch?.enabled) return;
    const matchKey =
      activeHit.hitIndex !== undefined
        ? snippetKey(activeHit.sessionId, activeHit.messageId, activeHit.hitIndex)
        : contentKeys.find((k) => k.startsWith(`content:${activeHit.sessionId}:${activeHit.messageId}:`));
    if (matchKey && contentKeys.includes(matchKey)) {
      setActive(matchKey);
    }
  }, [activeHit, contentKeys, conversationSearch?.enabled]);

  const hasContentGroups = Boolean(
    conversationSearch?.enabled && conversationSearch.groups.length > 0
  );
  const showEmpty =
    results.length === 0 && !hasContentGroups && !(conversationSearch?.enabled && conversationSearch.loading);

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Content
        closeButton={false}
        noAnimation
        style={PANEL_STYLE}
        backdropXstyle={activeHit ? styles.backdropBrowsing : styles.backdrop}
        backdropStyle={{ zIndex: 'var(--z-command-palette,85)' }}
        onKeyDownCapture={(event) => {
          // Base UI can focus the popup itself, outside the cmdk subtree. Handle
          // Escape at the dialog boundary so dismissal does not depend on focus.
          if (event.key !== 'Escape' || isImeComposingNativeKeyboardEvent(event.nativeEvent)) {
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          onOpenChange(false);
        }}
      >
        <Cmdk
          shouldFilter={false}
          loop
          value={active}
          onValueChange={setActive}
          {...stylex.props(styles.root)}
        >
          <div {...stylex.props(styles.field)}>
            <Search {...stylex.props(styles.fieldIcon)} aria-hidden="true" />
            <Cmdk.Input
              value={query}
              onValueChange={onQueryChange}
              placeholder={labels.placeholder}
              {...stylex.props(styles.input)}
            />
          </div>

          {conversationSearch?.enabled && conversationSearch.isSearching ? (
            <div {...stylex.props(styles.searchToolbar)}>
              <div {...stylex.props(styles.orderGroup)} role="group">
                <button
                  type="button"
                  aria-pressed={conversationSearch.order === 'recent'}
                  onClick={() => conversationSearch.onOrderChange('recent')}
                  {...stylex.props(
                    styles.orderButton,
                    conversationSearch.order === 'recent' && styles.orderButtonActive
                  )}
                >
                  {conversationSearch.labels.orderRecent}
                </button>
                <button
                  type="button"
                  aria-pressed={conversationSearch.order === 'relevant'}
                  onClick={() => conversationSearch.onOrderChange('relevant')}
                  {...stylex.props(
                    styles.orderButton,
                    conversationSearch.order === 'relevant' && styles.orderButtonActive
                  )}
                >
                  {conversationSearch.labels.orderRelevant}
                </button>
              </div>
              {conversationSearch.activeHitPosition &&
              conversationSearch.activeHitPosition.total > 0 ? (
                <div {...stylex.props(styles.stepperGroup)}>
                  <span>
                    {conversationSearch.activeHitPosition.current > 0
                      ? `${conversationSearch.activeHitPosition.current} / ${conversationSearch.activeHitPosition.total}`
                      : `${conversationSearch.activeHitPosition.total}`}
                  </span>
                  <button
                    type="button"
                    aria-label={conversationSearch.labels.previousMatch}
                    title={conversationSearch.labels.previousMatch}
                    onClick={conversationSearch.onStepPrev}
                    {...stylex.props(styles.stepperButton)}
                  >
                    <ChevronUp {...stylex.props(styles.stepperIcon)} />
                  </button>
                  <button
                    type="button"
                    aria-label={conversationSearch.labels.nextMatch}
                    title={conversationSearch.labels.nextMatch}
                    onClick={conversationSearch.onStepNext}
                    {...stylex.props(styles.stepperButton)}
                  >
                    <ChevronDown {...stylex.props(styles.stepperIcon)} />
                  </button>
                </div>
              ) : conversationSearch.loading ? (
                <span>{conversationSearch.labels.searching}</span>
              ) : null}
            </div>
          ) : null}

          <Cmdk.List {...stylex.props(styles.list)}>
            {showEmpty ? (
              <div {...stylex.props(styles.empty)}>
                <Search {...stylex.props(styles.emptyIcon)} aria-hidden="true" />
                {labels.empty}
              </div>
            ) : (
              <>
                {groupRuns(results).map((run) => (
                  <div key={run.key} {...stylex.props(run.heading ? styles.group : null)}>
                    {run.heading ? (
                      <p {...stylex.props(styles.heading)} aria-hidden="true">
                        {run.heading}
                      </p>
                    ) : null}
                    {run.results.map((result) => (
                      <ResultRow key={result.key} result={result} active={result.key === active} />
                    ))}
                  </div>
                ))}

                {hasContentGroups && conversationSearch ? (
                  <div {...stylex.props(styles.group)}>
                    <p {...stylex.props(styles.heading)} aria-hidden="true">
                      {conversationSearch.labels.sectionHeading}
                    </p>
                    {conversationSearch.groups.map((group) => (
                      <div
                        key={`content-group:${group.sessionId}`}
                        data-testid={`conversation-search-group-${group.sessionId}`}
                        {...stylex.props(styles.contentGroup)}
                      >
                        <div {...stylex.props(styles.contentGroupHeader)}>
                          <MessageSquare {...stylex.props(styles.glyph)} strokeWidth={1.75} />
                          <span {...stylex.props(styles.contentGroupTitle)}>{group.title}</span>
                          <span {...stylex.props(styles.contentGroupMeta)}>
                            <span>
                              {conversationSearch.labels.matchCount(
                                group.hitCount,
                                group.hitCountCapped
                              )}
                            </span>
                            {group.latestHitTimeLabel ? (
                              <span {...stylex.props(styles.time)}>{group.latestHitTimeLabel}</span>
                            ) : null}
                          </span>
                        </div>
                        {group.hits.slice(0, 2).map((hit, hitIndex) => {
                          const key = snippetKey(group.sessionId, hit.messageId, hitIndex);
                          const isSelected =
                            conversationSearch.activeHit?.sessionId === group.sessionId &&
                            conversationSearch.activeHit?.messageId === hit.messageId &&
                            (conversationSearch.activeHit.hitIndex === undefined ||
                              conversationSearch.activeHit.hitIndex === hitIndex);
                          return (
                            <Cmdk.Item
                              key={key}
                              value={key}
                              onSelect={() =>
                                conversationSearch.onSelectHit(
                                  group.sessionId,
                                  hit.messageId,
                                  hitIndex
                                )
                              }
                              {...stylex.props(
                                styles.snippetRow,
                                active === key && styles.rowActive,
                                isSelected && styles.snippetRowSelected
                              )}
                            >
                              <span {...stylex.props(styles.sourceBadge)}>
                                {sourceLabel(hit.source, conversationSearch.labels)}
                              </span>
                              <span {...stylex.props(styles.snippetText)}>
                                {hit.snippet
                                  ? renderHighlightedSnippet(
                                      hit.snippet.text,
                                      hit.snippet.highlights
                                    )
                                  : hit.messageId}
                              </span>
                            </Cmdk.Item>
                          );
                        })}
                      </div>
                    ))}
                    {conversationSearch.hasMore && conversationSearch.onLoadMore ? (
                      <div {...stylex.props(styles.loadMoreWrap)}>
                        <button
                          type="button"
                          disabled={conversationSearch.loadingMore}
                          onClick={conversationSearch.onLoadMore}
                          {...stylex.props(styles.loadMoreButton)}
                        >
                          {conversationSearch.loadingMore
                            ? conversationSearch.labels.searching
                            : (conversationSearch.labels.loadMore ?? 'Load more results')}
                        </button>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </>
            )}
          </Cmdk.List>

          {conversationSearch?.enabled && conversationSearch.status ? (
            <div
              data-testid="conversation-search-coverage"
              {...stylex.props(styles.coverageBar)}
            >
              <span>{conversationSearch.labels.coverage(conversationSearch.status)}</span>
              {conversationSearch.status.building || conversationSearch.status.pendingSessions > 0 ? (
                <>
                  <span {...stylex.props(styles.coverageDot)}>·</span>
                  <span>{conversationSearch.labels.indexingNewContent}</span>
                </>
              ) : null}
              {conversationSearch.status.unsyncedSessions > 0 ? (
                <>
                  <span {...stylex.props(styles.coverageDot)}>·</span>
                  <span>
                    {conversationSearch.labels.unsyncedSessions(
                      conversationSearch.status.unsyncedSessions
                    )}
                  </span>
                </>
              ) : null}
            </div>
          ) : null}

          <footer {...stylex.props(styles.footer)}>
            <span {...stylex.props(styles.footerHint)}>
              <span {...stylex.props(styles.footerKey)}>↑↓</span>
              {labels.navigate}
            </span>
            <span {...stylex.props(styles.footerHint)}>
              <span {...stylex.props(styles.footerKey)}>↵</span>
              {labels.select}
            </span>
            <span {...stylex.props(styles.footerHint, styles.footerEnd)}>
              <span {...stylex.props(styles.footerKey)}>esc</span>
              {labels.close}
            </span>
          </footer>
        </Cmdk>
      </Dialog.Content>
    </Dialog.Root>
  );
}

function ResultRow({ result, active }: { result: PaletteResult; active: boolean }) {
  const Icon = result.kind === 'session' ? MessageSquare : result.icon;
  return (
    <Cmdk.Item
      value={result.key}
      onSelect={result.run}
      {...stylex.props(styles.row, active && styles.rowActive)}
    >
      <span {...stylex.props(styles.glyphSlot, active && styles.glyphSlotActive)}>
        {Icon ? <Icon {...stylex.props(styles.glyph)} strokeWidth={1.75} /> : null}
      </span>
      <span {...stylex.props(styles.title)}>{result.title}</span>
      {result.shortcut ? (
        <span {...stylex.props(styles.trailing)}>
          <span {...stylex.props(styles.keys)}>
            {formatKeyParts(result.shortcut).map((key, index) => (
              <span key={`${key}-${index}`}>{key}</span>
            ))}
          </span>
        </span>
      ) : result.subtitle || result.trailing ? (
        <span {...stylex.props(styles.trailing)}>
          {result.subtitle ? (
            <span {...stylex.props(styles.subtitle)}>{result.subtitle}</span>
          ) : null}
          {result.trailing ? <span {...stylex.props(styles.time)}>{result.trailing}</span> : null}
        </span>
      ) : null}
    </Cmdk.Item>
  );
}

type Run = { key: string; heading: string | undefined; results: PaletteResult[] };

/** Consecutive results that share a heading, in order. */
function groupRuns(results: PaletteResult[]): Run[] {
  const runs: Run[] = [];
  for (const result of results) {
    const last = runs[runs.length - 1];
    if (last && last.heading === result.group) last.results.push(result);
    else runs.push({ key: result.key, heading: result.group, results: [result] });
  }
  return runs;
}
