import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentType,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { Command as Cmdk } from 'cmdk';
import * as stylex from '@stylexjs/stylex';
import { ChevronDown, ChevronUp, MessageSquare, Search, X } from 'lucide-react';
import { Button } from '@lody/ui/button';
import { Kbd as KbdCap } from '@lody/ui/kbd';
import { colors } from '@lody/ui/tokens/colors.stylex';
import {
  control,
  corner,
  duration,
  ease,
  radius,
  space,
  text,
} from '@lody/ui/tokens/scales.stylex';
import type {
  ConversationSearchHit,
  ConversationSearchSource,
  ConversationSearchStatus,
} from '@/lib/conversation-search-native';
import { Dialog } from '@/ui/dialog';
import { formatKeyParts, readFocusedReturnElement } from '@/lib/commands';
import { isImeComposingNativeKeyboardEvent } from '@/lib/ime';
import { observeResizeOnAnimationFrame } from '@/lib/resize-observer';
import {
  buildScrollEdgeFadeMask,
  NO_SCROLL_EDGE_OVERFLOW,
  readScrollEdgeOverflow,
  scrollEdgeOverflowEquals,
  type ScrollEdgeOverflow,
} from '@/lib/scroll-edge-fade';
import { fuzzyMatchRanges } from './fuzzy-match';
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
  emptyTitle?: string;
  emptyForQuery?: (query: string) => string;
  clearSearch?: string;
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
  /** Element that held focus before the palette opened, to restore on dismiss. */
  getReturnFocusElement?: () => HTMLElement | null;
  /** Called once a close transition finishes reading the return-focus target. */
  onReturnFocusHandled?: () => void;
};

/**
 * The panel hangs from a fixed top edge at a locked vertical frame so the input
 * and footer stay rock-steady across default, filtered, and zero-result states
 * instead of collapsing by ~330px on every empty query.
 */
const PANEL_STYLE: CSSProperties = {
  insetBlockStart: '13vh',
  transform: 'translate(-50%, 0)',
  width: 'min(640px, calc(100vw - 32px))',
  height: 'min(520px, 74vh)',
  maxHeight: 'min(560px, 76vh)',
  padding: 0,
  gap: 0,
  overflow: 'hidden',
  zIndex: 'var(--z-command-palette, 85)',
};

const MAX_ECHO_QUERY_LENGTH = 64;
const LIST_EDGE_FADE_PX = 24;

const WASH = (percent: number) => `color-mix(in oklab, transparent, ${colors.label} ${percent}%)`;

const styles = stylex.create({
  backdrop: { backgroundColor: 'oklab(0 0 0 / 0.28)' },
  backdropBrowsing: { backgroundColor: 'oklab(0 0 0 / 0.1)' },
  root: {
    display: 'flex',
    flexDirection: 'column',
    height: '100%',
    minHeight: 0,
    color: colors.label,
  },
  field: {
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    flexShrink: 0,
    height: '52px',
    paddingInline: space[4],
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
  },
  fieldIcon: {
    flexShrink: 0,
    width: '16px',
    height: '16px',
    color: colors.tertiaryLabel,
    transitionProperty: 'color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  fieldIconActive: {
    color: colors.secondaryLabel,
  },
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
    fontSize: text.calloutSize,
    lineHeight: text.calloutLeading,
    '::placeholder': { color: colors.tertiaryLabel },
  },
  clearButton: {
    color: {
      default: colors.tertiaryLabel,
      ':hover': colors.label,
    },
  },
  clearIcon: {
    width: '14px',
    height: '14px',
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
    fontSize: text.footnoteSize,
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
    fontSize: text.footnoteSize,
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
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 0,
    minHeight: 0,
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    // 6px inline padding pairs with the 14px dialog radius for concentric 8px rows.
    paddingInline: space[1.5],
    paddingBlockStart: space[1.5],
    paddingBlockEnd: '18px',
    scrollPaddingBlockStart: '18px',
    scrollPaddingBlockEnd: '28px',
  },
  // Keep Cmdk.List mounted in empty states so Cmdk.Input's aria-controls IDREF stays valid.
  listCollapsed: {
    flexGrow: 0,
    flexShrink: 0,
    flexBasis: 0,
    height: 0,
    padding: 0,
    overflow: 'hidden',
  },
  listContent: {
    display: 'flex',
    flexDirection: 'column',
  },
  group: { paddingBlockEnd: space[1] },
  groupSpaced: { paddingBlockStart: space[1.5] },
  heading: {
    margin: 0,
    paddingInline: '10px',
    paddingBlockStart: '4px',
    paddingBlockEnd: '4px',
    fontSize: text.captionSize,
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
    paddingInline: '10px',
    borderRadius: radius.small,
    cornerShape: corner.shape,
    fontSize: text.bodySize,
    fontWeight: 400,
    lineHeight: '20px',
    color: colors.label,
    cursor: 'default',
    userSelect: 'none',
    outlineStyle: 'none',
    boxShadow: 'none',
  },
  // Instant highlight (no transition) so keyboard arrows and pointer track crisply.
  rowActive: { backgroundColor: WASH(8) },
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
  titleMatch: {
    fontWeight: 600,
    color: colors.label,
  },
  trailing: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    gap: '6px',
    maxWidth: '46%',
    fontSize: text.footnoteSize,
    color: colors.tertiaryLabel,
  },
  trailingActive: {
    color: colors.secondaryLabel,
  },
  subtitle: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  metaDot: {
    flexShrink: 0,
    opacity: 0.45,
  },
  time: {
    flexShrink: 0,
    fontVariantNumeric: 'tabular-nums',
  },
  /** Trailing shortcut metadata in plain spaced glyphs, matching Lody menu rules. */
  keys: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    fontSize: text.footnoteSize,
    fontWeight: 500,
    fontVariantNumeric: 'tabular-nums',
    letterSpacing: '0.01em',
  },
  contentGroup: {
    paddingBlockEnd: space[1.5],
  },
  contentGroupHeader: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    paddingInline: '10px',
    paddingBlockStart: space[1.5],
    paddingBlockEnd: '4px',
    fontSize: text.footnoteSize,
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
    fontSize: text.captionSize,
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  snippetRow: {
    display: 'flex',
    alignItems: 'baseline',
    gap: space[2],
    minWidth: 0,
    paddingInline: '10px',
    paddingBlock: '6px',
    borderRadius: radius.small,
    cornerShape: corner.shape,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
    cursor: 'pointer',
    userSelect: 'none',
  },
  snippetRowSelected: {
    backgroundColor: WASH(10),
    color: colors.label,
  },
  sourceBadge: {
    flexShrink: 0,
    paddingInline: '5px',
    paddingBlock: '1px',
    borderRadius: radius.mini,
    backgroundColor: WASH(7),
    fontSize: text.captionSize,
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
    backgroundColor: `color-mix(in oklab, transparent, ${colors.accent} 24%)`,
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
    borderRadius: radius.small,
    backgroundColor: { default: 'transparent', ':hover': WASH(6) },
    color: colors.secondaryLabel,
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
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
    fontSize: text.captionSize,
    fontVariantNumeric: 'tabular-nums',
    color: colors.tertiaryLabel,
    userSelect: 'none',
  },
  coverageDot: {
    opacity: 0.6,
  },
  empty: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 0,
    minHeight: 0,
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[3],
    // Subtle optical lift (8px) so the empty cluster sits balanced above the footer.
    paddingBlockStart: space[4],
    paddingBlockEnd: space[6],
    paddingInline: space[6],
    textAlign: 'center',
  },
  emptyIcon: {
    width: '20px',
    height: '20px',
    color: colors.tertiaryLabel,
  },
  emptyCopy: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: space[1],
    maxWidth: '360px',
  },
  emptyTitle: {
    margin: 0,
    fontSize: text.bodySize,
    fontWeight: 500,
    lineHeight: '20px',
    color: colors.label,
    textWrap: 'balance',
  },
  emptyMessage: {
    margin: 0,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
    overflowWrap: 'anywhere',
    textWrap: 'pretty',
  },
  footer: {
    display: 'flex',
    alignItems: 'center',
    gap: space[4],
    flexShrink: 0,
    height: '36px',
    paddingInline: space[4],
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    fontSize: text.captionSize,
    color: colors.tertiaryLabel,
    userSelect: 'none',
  },
  footerHint: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
  },
  footerHintMuted: {
    opacity: control.disabledOpacity,
  },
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

function truncateEchoQuery(query: string): string {
  if (query.length <= MAX_ECHO_QUERY_LENGTH) return query;
  return `${query.slice(0, MAX_ECHO_QUERY_LENGTH - 1).trimEnd()}…`;
}

function renderHighlightedTitle(text: string, query: string): ReactNode {
  if (!query) return text;
  const ranges = fuzzyMatchRanges(query, text);
  if (!ranges || ranges.length === 0) return text;
  const parts: ReactNode[] = [];
  let cursor = 0;
  ranges.forEach(([start, end], index) => {
    if (start > cursor) parts.push(text.slice(cursor, start));
    parts.push(
      <span key={`m-${index}-${start}`} {...stylex.props(styles.titleMatch)}>
        {text.slice(start, end)}
      </span>
    );
    cursor = end;
  });
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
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

function isConnectedEnabledTarget(target: HTMLElement): boolean {
  if (!target.isConnected) return false;
  if (target.matches('[disabled], [aria-disabled="true"]')) return false;
  if (target.closest('[hidden]')) return false;
  return true;
}

function isFocusableReturnTarget(target: HTMLElement): boolean {
  if (!isConnectedEnabledTarget(target)) return false;
  if (target.closest('[inert], [aria-hidden="true"]')) return false;
  if (
    typeof target.checkVisibility === 'function' &&
    !target.checkVisibility({ checkVisibilityCSS: true })
  ) {
    return false;
  }
  return true;
}

/**
 * Prevent Cmdk's bubble-phase Enter handler from hijacking native button activation
 * when keyboard focus is on a button inside the palette (e.g. Clear search).
 */
function stopCommandButtonKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>): void {
  if (event.key === 'Enter' || event.key === ' ') {
    event.stopPropagation();
  }
}

/**
 * Presentational shell for the ⌘K palette. Pure (no atoms/router), so it
 * renders in Storybook with mock results; the container (`command-palette.tsx`)
 * wires the data. With no query it surfaces recent chats and curated command groups;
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
  getReturnFocusElement,
  onReturnFocusHandled,
}: CommandPaletteViewProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  // Callback-ref state so Base UI's async DialogPortal mount triggers overflow measurement
  // and ResizeObserver attachment as soon as Cmdk.List actually enters the DOM.
  const [listNode, setListNode] = useState<HTMLDivElement | null>(null);
  const [listContentNode, setListContentNode] = useState<HTMLDivElement | null>(null);
  const [overflow, setOverflow] = useState<ScrollEdgeOverflow>(NO_SCROLL_EDGE_OVERFLOW);

  const getReturnFocusRef = useRef(getReturnFocusElement);
  getReturnFocusRef.current = getReturnFocusElement;
  const onReturnFocusHandledRef = useRef(onReturnFocusHandled);
  onReturnFocusHandledRef.current = onReturnFocusHandled;

  // Capture focus synchronously on the closed -> open transition before Dialog mounts
  // and steals focus, so standalone callers (tests/Storybook) restore focus too.
  const prevOpenRenderRef = useRef(false);
  const activeReturnFocusRef = useRef<HTMLElement | null>(null);
  const selectedResultRef = useRef(false);
  if (open && !prevOpenRenderRef.current) {
    selectedResultRef.current = false;
    activeReturnFocusRef.current = getReturnFocusElement?.() ?? readFocusedReturnElement();
  }
  prevOpenRenderRef.current = open;

  const getReturnTarget = useCallback(
    () => activeReturnFocusRef.current ?? getReturnFocusRef.current?.() ?? null,
    []
  );

  const wasOpenEffectRef = useRef(open);
  useEffect(() => {
    const wasOpen = wasOpenEffectRef.current;
    wasOpenEffectRef.current = open;
    if (!wasOpen || open) return undefined;

    const target = selectedResultRef.current ? null : getReturnTarget();
    if (!target) {
      activeReturnFocusRef.current = null;
      onReturnFocusHandledRef.current?.();
      return undefined;
    }

    let cancelled = false;
    let rafId: number | null = null;

    const finish = () => {
      activeReturnFocusRef.current = null;
      onReturnFocusHandledRef.current?.();
    };

    const tryRestore = (retriesLeft: number) => {
      if (cancelled) return;
      const current = document.activeElement;
      if (current === target) {
        finish();
        return;
      }
      const focusStillInClosingDialog =
        current instanceof HTMLElement && current.closest('[data-lody-dialog-content]') !== null;
      const focusDroppedToDocument =
        current === null || current === document.body || current === document.documentElement;

      // Another destination outside the palette already claimed focus; respect it.
      if (!focusDroppedToDocument && !focusStillInClosingDialog) {
        finish();
        return;
      }

      if (!focusStillInClosingDialog && isFocusableReturnTarget(target)) {
        target.focus({ preventScroll: true });
        finish();
        return;
      }

      // Base UI removes inert/aria-hidden and unmounts the popup during its close cycle;
      // wait a frame without clearing activeReturnFocusRef so finalFocus still reads it.
      if (
        retriesLeft > 0 &&
        isConnectedEnabledTarget(target) &&
        typeof requestAnimationFrame === 'function'
      ) {
        rafId = requestAnimationFrame(() => {
          rafId = null;
          tryRestore(retriesLeft - 1);
        });
        return;
      }
      finish();
    };

    queueMicrotask(() => tryRestore(2));

    return () => {
      cancelled = true;
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
    };
  }, [getReturnTarget, open]);

  const resolveFinalFocus = useCallback(() => {
    if (selectedResultRef.current) return false;
    const target = getReturnTarget();
    if (!target || !isConnectedEnabledTarget(target)) return false;
    return target;
  }, [getReturnTarget]);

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
        : contentKeys.find((k) =>
            k.startsWith(`content:${activeHit.sessionId}:${activeHit.messageId}:`)
          );
    if (matchKey && contentKeys.includes(matchKey)) {
      setActive(matchKey);
    }
  }, [activeHit, contentKeys, conversationSearch?.enabled]);

  const hasContentGroups = Boolean(
    conversationSearch?.enabled && conversationSearch.groups.length > 0
  );
  const showEmpty =
    results.length === 0 &&
    !hasContentGroups &&
    !(conversationSearch?.enabled && conversationSearch.loading);

  const trimmedQuery = query.trim();

  // Reset scroll to the top whenever the search query changes so new results start cleanly.
  useLayoutEffect(() => {
    if (open && listNode) {
      listNode.scrollTop = 0;
    }
  }, [listNode, open, trimmedQuery]);

  // Keep the active row visually anchored when background indexing inserts rows above it.
  const prevAnchorRef = useRef<{
    query: string;
    activeKey: string;
    offsetTop: number;
    keysSignature: string;
  } | null>(null);
  const allKeysSignature = allKeys.join('\0');
  useLayoutEffect(() => {
    if (!open || !listNode || !active) {
      prevAnchorRef.current = null;
      return;
    }
    const items = listNode.querySelectorAll<HTMLElement>('[cmdk-item]');
    let activeEl: HTMLElement | null = null;
    for (const el of items) {
      if (el.getAttribute('data-value') === active) {
        activeEl = el;
        break;
      }
    }
    const listTop = listNode.getBoundingClientRect().top;
    const currentOffset = activeEl ? activeEl.getBoundingClientRect().top - listTop : null;
    const prev = prevAnchorRef.current;
    if (
      prev &&
      prev.query === trimmedQuery &&
      prev.activeKey === active &&
      prev.keysSignature !== allKeysSignature &&
      currentOffset !== null &&
      listNode.scrollTop > 0
    ) {
      const delta = currentOffset - prev.offsetTop;
      if (Math.abs(delta) > 1) {
        listNode.scrollTop += delta;
      }
    }
    prevAnchorRef.current =
      currentOffset !== null
        ? {
            query: trimmedQuery,
            activeKey: active,
            offsetTop:
              prev &&
              prev.query === trimmedQuery &&
              prev.activeKey === active &&
              prev.keysSignature !== allKeysSignature &&
              listNode.scrollTop > 0
                ? prev.offsetTop
                : currentOffset,
            keysSignature: allKeysSignature,
          }
        : null;
  }, [active, allKeysSignature, listNode, open, trimmedQuery]);

  const updateListOverflow = useCallback(() => {
    const next =
      open && !showEmpty && listNode ? readScrollEdgeOverflow(listNode) : NO_SCROLL_EDGE_OVERFLOW;
    setOverflow((prev) => (scrollEdgeOverflowEquals(prev, next) ? prev : next));
  }, [listNode, open, showEmpty]);

  useLayoutEffect(() => {
    updateListOverflow();
    if (!open || showEmpty || !listNode) return undefined;
    const unobserveList = observeResizeOnAnimationFrame(listNode, updateListOverflow);
    const unobserveContent = listContentNode
      ? observeResizeOnAnimationFrame(listContentNode, updateListOverflow)
      : undefined;
    return () => {
      unobserveList();
      unobserveContent?.();
    };
  }, [
    listContentNode,
    listNode,
    open,
    results.length,
    contentKeys.length,
    showEmpty,
    updateListOverflow,
  ]);

  const handleClearSearch = useCallback(() => {
    onQueryChange('');
    inputRef.current?.focus();
  }, [onQueryChange]);

  const handleSelectResult = useCallback((run: () => void) => {
    selectedResultRef.current = true;
    run();
  }, []);

  const handleListScroll = useCallback(() => {
    updateListOverflow();
    if (!listNode || !prevAnchorRef.current) return;
    const items = listNode.querySelectorAll<HTMLElement>('[cmdk-item]');
    for (const el of items) {
      if (el.getAttribute('data-value') === prevAnchorRef.current.activeKey) {
        prevAnchorRef.current.offsetTop =
          el.getBoundingClientRect().top - listNode.getBoundingClientRect().top;
        break;
      }
    }
  }, [listNode, updateListOverflow]);

  const listMaskImage = showEmpty
    ? undefined
    : buildScrollEdgeFadeMask(overflow, LIST_EDGE_FADE_PX);
  const listProps = stylex.props(styles.list, showEmpty && styles.listCollapsed);

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Content
        closeButton={false}
        noAnimation
        finalFocus={resolveFinalFocus}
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
            <Search
              {...stylex.props(styles.fieldIcon, trimmedQuery.length > 0 && styles.fieldIconActive)}
              strokeWidth={1.5}
              aria-hidden="true"
            />
            <Cmdk.Input
              ref={inputRef}
              value={query}
              onValueChange={onQueryChange}
              placeholder={labels.placeholder}
              {...stylex.props(styles.input)}
            />
            {query.length > 0 ? (
              <Button
                type="button"
                variant="ghost"
                size="mini"
                shape="pill"
                icon
                aria-label={labels.clearSearch ?? 'Clear search'}
                data-testid="command-palette-input-clear"
                onClick={handleClearSearch}
                onKeyDown={stopCommandButtonKeyDown}
                xstyle={styles.clearButton}
              >
                <X {...stylex.props(styles.clearIcon)} strokeWidth={1.5} aria-hidden="true" />
              </Button>
            ) : null}
          </div>

          {conversationSearch?.enabled && conversationSearch.isSearching ? (
            <div {...stylex.props(styles.searchToolbar)}>
              <div {...stylex.props(styles.orderGroup)} role="group">
                <button
                  type="button"
                  aria-pressed={conversationSearch.order === 'recent'}
                  onClick={() => conversationSearch.onOrderChange('recent')}
                  onKeyDown={stopCommandButtonKeyDown}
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
                  onKeyDown={stopCommandButtonKeyDown}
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
                    onKeyDown={stopCommandButtonKeyDown}
                    {...stylex.props(styles.stepperButton)}
                  >
                    <ChevronUp {...stylex.props(styles.stepperIcon)} strokeWidth={1.5} />
                  </button>
                  <button
                    type="button"
                    aria-label={conversationSearch.labels.nextMatch}
                    title={conversationSearch.labels.nextMatch}
                    onClick={conversationSearch.onStepNext}
                    onKeyDown={stopCommandButtonKeyDown}
                    {...stylex.props(styles.stepperButton)}
                  >
                    <ChevronDown {...stylex.props(styles.stepperIcon)} strokeWidth={1.5} />
                  </button>
                </div>
              ) : conversationSearch.loading ? (
                <span>{conversationSearch.labels.searching}</span>
              ) : null}
            </div>
          ) : null}

          {showEmpty ? (
            <div
              role="status"
              aria-live="polite"
              data-testid="command-palette-empty"
              {...stylex.props(styles.empty)}
            >
              <Search {...stylex.props(styles.emptyIcon)} strokeWidth={1.5} aria-hidden="true" />
              <div {...stylex.props(styles.emptyCopy)}>
                <p {...stylex.props(styles.emptyTitle)}>
                  {trimmedQuery.length > 0
                    ? (labels.emptyTitle ?? 'No matching results')
                    : labels.empty}
                </p>
                {trimmedQuery.length > 0 ? (
                  <p {...stylex.props(styles.emptyMessage)}>
                    {labels.emptyForQuery
                      ? labels.emptyForQuery(truncateEchoQuery(trimmedQuery))
                      : labels.empty}
                  </p>
                ) : null}
              </div>
              {trimmedQuery.length > 0 ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="small"
                  data-testid="command-palette-clear-search"
                  onClick={handleClearSearch}
                  onKeyDown={stopCommandButtonKeyDown}
                >
                  {labels.clearSearch ?? 'Clear search'}
                </Button>
              ) : null}
            </div>
          ) : null}

          <Cmdk.List
            ref={setListNode}
            onScroll={handleListScroll}
            data-overflow-above={overflow.top || undefined}
            data-overflow-below={overflow.bottom || undefined}
            className={listProps.className}
            style={
              listMaskImage
                ? {
                    ...listProps.style,
                    maskImage: listMaskImage,
                    WebkitMaskImage: listMaskImage,
                  }
                : listProps.style
            }
          >
            {showEmpty ? null : (
              <div ref={setListContentNode} {...stylex.props(styles.listContent)}>
                {groupRuns(results).map((run, runIndex) => (
                  <div
                    key={run.key}
                    {...stylex.props(
                      run.heading ? styles.group : null,
                      run.heading && runIndex > 0 ? styles.groupSpaced : null
                    )}
                  >
                    {run.heading ? (
                      <p {...stylex.props(styles.heading)} aria-hidden="true">
                        {run.heading}
                      </p>
                    ) : null}
                    {run.results.map((result) => (
                      <ResultRow
                        key={result.key}
                        result={result}
                        active={result.key === active}
                        highlightQuery={trimmedQuery}
                        onSelectResult={handleSelectResult}
                      />
                    ))}
                  </div>
                ))}

                {hasContentGroups && conversationSearch ? (
                  <div {...stylex.props(styles.group, results.length > 0 && styles.groupSpaced)}>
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
                          <MessageSquare {...stylex.props(styles.glyph)} strokeWidth={1.5} />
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
                          onKeyDown={stopCommandButtonKeyDown}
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
              </div>
            )}
          </Cmdk.List>

          {conversationSearch?.enabled && conversationSearch.status ? (
            <div data-testid="conversation-search-coverage" {...stylex.props(styles.coverageBar)}>
              <span>{conversationSearch.labels.coverage(conversationSearch.status)}</span>
              {conversationSearch.status.building ||
              conversationSearch.status.pendingSessions > 0 ? (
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
            <span {...stylex.props(styles.footerHint, showEmpty && styles.footerHintMuted)}>
              <KbdCap size="small">↑↓</KbdCap>
              {labels.navigate}
            </span>
            <span {...stylex.props(styles.footerHint, showEmpty && styles.footerHintMuted)}>
              <KbdCap size="small">↵</KbdCap>
              {labels.select}
            </span>
            <span {...stylex.props(styles.footerHint, styles.footerEnd)}>
              <KbdCap size="small">esc</KbdCap>
              {labels.close}
            </span>
          </footer>
        </Cmdk>
      </Dialog.Content>
    </Dialog.Root>
  );
}

function ResultRow({
  result,
  active,
  highlightQuery,
  onSelectResult,
}: {
  result: PaletteResult;
  active: boolean;
  highlightQuery: string;
  onSelectResult: (run: () => void) => void;
}) {
  const Icon = result.kind === 'session' ? MessageSquare : result.icon;
  const handleSelect = useCallback(() => {
    onSelectResult(result.run);
  }, [onSelectResult, result.run]);

  return (
    <Cmdk.Item
      value={result.key}
      onSelect={handleSelect}
      {...stylex.props(styles.row, active && styles.rowActive)}
    >
      <span {...stylex.props(styles.glyphSlot, active && styles.glyphSlotActive)}>
        {Icon ? <Icon {...stylex.props(styles.glyph)} strokeWidth={1.5} /> : null}
      </span>
      <span {...stylex.props(styles.title)}>
        {renderHighlightedTitle(result.title, highlightQuery)}
      </span>
      {result.shortcut ? (
        <span {...stylex.props(styles.trailing, active && styles.trailingActive)}>
          <span {...stylex.props(styles.keys)}>
            {formatKeyParts(result.shortcut).map((key, index) => (
              <span key={`${key}-${index}`}>{key}</span>
            ))}
          </span>
        </span>
      ) : result.subtitle || result.trailing ? (
        <span {...stylex.props(styles.trailing, active && styles.trailingActive)}>
          {result.subtitle ? (
            <span {...stylex.props(styles.subtitle)}>{result.subtitle}</span>
          ) : null}
          {result.subtitle && result.trailing ? (
            <span {...stylex.props(styles.metaDot)} aria-hidden="true">
              ·
            </span>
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
