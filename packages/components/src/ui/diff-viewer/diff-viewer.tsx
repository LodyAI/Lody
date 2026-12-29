'use client';

import { canUseWASM, SPLIT_WITH_NEWLINES } from '@pierre/diffs';
import { restoreParsedFileDiffContext } from '@/lib/code-collab-diff-metadata-bounds';

import type { CSSProperties, ReactNode } from 'react';
import { useMemo, useState, useEffect, useRef, useCallback, useLayoutEffect, memo } from 'react';
import {
  FileDiff,
  WorkerPoolContext,
  type FileDiffProps,
  type WorkerInitializationRenderOptions,
} from '@pierre/diffs/react';
import type { DiffLineAnnotation, FileDiffMetadata, SupportedLanguages } from '@pierre/diffs';
import { parseDiffFromFile } from '@pierre/diffs';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';

import * as Collapsible from '@radix-ui/react-collapsible';
import { ChevronDown, MessageSquare } from 'lucide-react';

import {
  CollapsibleCard,
  CollapsibleCardHeader,
  CollapsibleCardContent,
} from '@/ui/collapsible-card';
import { Button } from '@lody/ui/button';
import { FileIcon } from '@/components/icons/file-icons';

import { getSessionDiffErrorMessage } from '@/lib/session-diff-diagnostics';
import { getDiffPerfNow, isDiffPerfEnabled, logDiffPerfDurationLazy } from '@/lib/diff-perf';
import { observeResizeOnAnimationFrame } from '@/lib/resize-observer';
import { cn } from '@lody/views/lib/cn';
import { useIsMobile } from '@/hooks/use-mobile';
import { DEFAULT_VSCODE_DIFF_THEME_FALLBACK } from '@/lib/vscode-theme';
import { parseDiffInWorker, parseDiffTextSourceInWorker } from '@/lib/diff-parse-worker';
import type { DiffTextChunkSource } from '@/lib/diff-text-chunk-source';
import {
  configureDiffRenderWorkerPool,
  createDiffRenderWorkerPool,
} from '@/ui/diff-viewer/diff-render-worker';
import { useActiveVSCodeDiffThemeName, useResolvedTheme } from '../../theme-provider';
import type {
  CommentAnnotationMeta,
  CommentUser,
  GitHubReviewThread,
  DiffCommentSide,
  DiffViewerCommentCallbacks,
} from './session-comment-types';
import { useSessionComments } from './use-session-comments';
import { SessionCommentAnnotation } from './session-comment-annotation';
import { SessionCommentAddButton } from './session-comment-add-button';
import { isCommentableDiffLineType } from './session-comment-line';
import { EMPTY_COMMENT_REFERENCE_KEYS } from '@/components/chat/comment-reference-state';
import { DiffFileHeaderActions } from './diff-file-header-actions';
import { themeColors } from '../../style/theme-colors.stylex';
import {
  themeDuration,
  themeFontSize,
  themeFontWeight,
  themeLineHeight,
  themeRadius,
  themeSpace,
} from '../../style/theme-scale.stylex';

const expand = stylex.keyframes({
  from: { height: 0 },
  to: { height: 'var(--radix-collapsible-content-height)' },
});
const collapse = stylex.keyframes({
  from: { height: 'var(--radix-collapsible-content-height)' },
  to: { height: 0 },
});

const styles = stylex.create({
  fullWidth: { width: '100%' },
  toggleGlyph: {
    width: themeSpace[4],
    height: themeSpace[4],
    transitionProperty: 'transform, translate, scale, rotate',
    transitionDuration: themeDuration[200],
    rotate: { default: null, ':is([data-state="closed"] *)': '-90deg' },
    transitionTimingFunction:
      'var(--default-transition-timing-function, cubic-bezier(0.4, 0, 0.2, 1))',
  },
  status: { paddingInline: themeSpace[4], paddingBlock: themeSpace[3] },
  statusTitle: {
    fontSize: themeFontSize.sm,
    lineHeight: themeLineHeight.sm,
    fontWeight: themeFontWeight.medium,
    color: themeColors.foreground,
  },
  statusDetail: {
    marginTop: themeSpace[1],
    overflowWrap: 'break-word',
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
    color: themeColors.mutedForeground,
  },
  hoverUtility: { display: 'flex', height: '100%', alignItems: 'center', justifyContent: 'center' },
  diffHost: { width: '100%', backgroundColor: themeColors.background },
  headerless: { fontSize: '0.8rem', width: '100%', minHeight: themeSpace[8] },
  chrome: {
    position: 'relative',
    display: 'flex',
    width: '100%',
    flexDirection: 'column',
    overflow: 'hidden',
    borderRadius: themeRadius.xl,
    fontSize: '0.8rem',
    minHeight: themeSpace[8],
    backgroundColor: themeColors.background,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: {
      default: `color-mix(in oklab, ${themeColors.foreground} 12%, transparent)`,
      ':is(.dark, .dark-scope, .dark *, .dark-scope *):not(:is(.light-scope, .light-scope *))':
        themeColors.border,
    },
    boxShadow: '0 1px 2px hsl(0 0% 0% / .04)',
  },
  defaultHeader: {
    height: themeSpace[8],
    insetInline: themeSpace[0],
    borderRadius: 0,
    backgroundColor: themeColors.background,
    paddingLeft: themeSpace[1],
    paddingRight: themeSpace[4],
  },
  defaultHeaderOpen: {
    borderBottomStyle: 'solid',
    borderBottomWidth: '1px',
    borderColor: {
      default: themeColors.foreground,
      '@supports (color: color-mix(in lab, red, red))': `color-mix(in oklab, ${themeColors.foreground} 8%, transparent)`,
      ':is(.dark, .dark-scope, .dark *, .dark-scope *):not(:is(.light-scope, .light-scope *))':
        themeColors.border,
    },
  },
  customContent: {
    animationName: {
      default: null,
      ':is([data-state="open"])': expand,
      ':is([data-state="closed"])': collapse,
    },
    animationDuration: '.2s',
    animationTimingFunction: 'ease-out',
    overflow: 'hidden',
    height: { default: null, ':is([data-state="closed"])': 0 },
  },
  flushBody: { paddingBottom: 0 },
  fileIcon: { width: themeSpace[4], height: themeSpace[4], flexShrink: 0 },
  pathRow: {
    display: 'flex',
    minWidth: 0,
    flex: '1 1 0%',
    alignItems: 'center',
    gap: themeSpace[1],
  },
  path: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: themeFontSize.sm,
    lineHeight: themeLineHeight.sm,
    color: `color-mix(in oklab, ${themeColors.foreground} 90%, transparent)`,
  },
  commentCount: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    gap: themeSpace[1],
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
    fontVariantNumeric: 'tabular-nums',
    color: themeColors.mutedForeground,
  },
  commentGlyph: { width: themeSpace[3], height: themeSpace[3] },
  stats: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    gap: themeSpace[1.5],
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
    fontVariantNumeric: 'tabular-nums',
  },
  addition: { color: themeColors.githubAddition },
  deletion: { color: themeColors.githubDeletion },
});

/** Minimum container width (in pixels) to auto-switch to split view */
const SPLIT_VIEW_MIN_WIDTH = 1024;
const MAX_PARSED_DIFF_CACHE = 96;
const MAX_PRERENDERED_HTML_CACHE = 24;
const MAX_WORD_LEVEL_LINE_DIFF_PAIRS = 320;
const LEGACY_INLINE_DIFF_MAX_TEXT_LENGTH = 200_000;
const SMALL_INLINE_DIFF_MAX_TEXT_LENGTH = 8_192;
const SMALL_INLINE_DIFF_MAX_LINES = 256;
const parsedDiffCache = new Map<string, FileDiffMetadata>();
const prerenderedHtmlCache = new Map<string, string>();
let parseQueue: Promise<void> = Promise.resolve();
function scheduleDiffParse(run: () => Promise<FileDiffMetadata | undefined>) {
  // One parse worker executes synchronously. Start each request's timeout only
  // when it reaches that worker, rather than while earlier files are computing.
  const result = parseQueue.then(run);
  parseQueue = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

function isSmallTextDiff(oldText: string, newText: string): boolean {
  if (oldText.length + newText.length > SMALL_INLINE_DIFF_MAX_TEXT_LENGTH) return false;
  // Length alone admits thousands of very short replaced lines. Count without
  // allocating line arrays, stopping as soon as the inline budget is exceeded.
  let lines = 0;
  for (const text of [oldText, newText]) {
    let offset = -1;
    do {
      if (++lines > SMALL_INLINE_DIFF_MAX_LINES) return false;
      offset = text.indexOf('\n', offset + 1);
    } while (offset !== -1);
  }
  return true;
}
const viewportStyles = stylex.create({
  placeholder: (height: number) => ({ height }),
});
type DiffLineEnterProps = Parameters<
  NonNullable<
    NonNullable<FileDiffProps<CommentAnnotationMeta, undefined>['options']>['onLineEnter']
  >
>[0];
type DiffLineClickHandler = NonNullable<
  NonNullable<FileDiffProps<CommentAnnotationMeta, undefined>['options']>['onLineClick']
>;

const MemoizedFileDiff = memo(
  function MemoizedFileDiff({
    fileDiff,
    options,
    prerenderedHTML,
    lineAnnotations,
    renderAnnotation,
    renderGutterUtility,
  }: {
    fileDiff: FileDiffMetadata;
    options: FileDiffProps<CommentAnnotationMeta, undefined>['options'];
    prerenderedHTML?: string;
    lineAnnotations?: DiffLineAnnotation<CommentAnnotationMeta>[];
    renderAnnotation?: (annotation: DiffLineAnnotation<CommentAnnotationMeta>) => ReactNode;
    renderGutterUtility?: FileDiffProps<CommentAnnotationMeta, undefined>['renderGutterUtility'];
  }) {
    return (
      <FileDiff
        fileDiff={fileDiff}
        options={options}
        prerenderedHTML={prerenderedHTML}
        lineAnnotations={lineAnnotations}
        renderAnnotation={renderAnnotation}
        renderGutterUtility={renderGutterUtility}
        className={stylex.props(styles.fullWidth).className}
      />
    );
  },
  (prev, next) =>
    prev.fileDiff === next.fileDiff &&
    prev.options === next.options &&
    prev.prerenderedHTML === next.prerenderedHTML &&
    prev.lineAnnotations === next.lineAnnotations &&
    prev.renderAnnotation === next.renderAnnotation &&
    prev.renderGutterUtility === next.renderGutterUtility
);

const readParsedDiffCache = (cacheKey: string): FileDiffMetadata | undefined => {
  const cached = parsedDiffCache.get(cacheKey);
  if (!cached) {
    return undefined;
  }
  // LRU touch
  parsedDiffCache.delete(cacheKey);
  parsedDiffCache.set(cacheKey, cached);
  return cached;
};

const writeParsedDiffCache = (cacheKey: string, parsed: FileDiffMetadata): void => {
  if (parsedDiffCache.has(cacheKey)) {
    parsedDiffCache.delete(cacheKey);
  }
  parsedDiffCache.set(cacheKey, parsed);
  if (parsedDiffCache.size <= MAX_PARSED_DIFF_CACHE) {
    return;
  }
  const oldestKey = parsedDiffCache.keys().next().value;
  if (oldestKey) {
    parsedDiffCache.delete(oldestKey);
  }
};

const readPrerenderedHtmlCache = (cacheKey: string): string | undefined => {
  const cached = prerenderedHtmlCache.get(cacheKey);
  if (!cached) {
    return undefined;
  }
  prerenderedHtmlCache.delete(cacheKey);
  prerenderedHtmlCache.set(cacheKey, cached);
  return cached;
};

const writePrerenderedHtmlCache = (cacheKey: string, html: string): void => {
  if (prerenderedHtmlCache.has(cacheKey)) {
    prerenderedHtmlCache.delete(cacheKey);
  }
  prerenderedHtmlCache.set(cacheKey, html);
  if (prerenderedHtmlCache.size <= MAX_PRERENDERED_HTML_CACHE) {
    return;
  }
  const oldestKey = prerenderedHtmlCache.keys().next().value;
  if (oldestKey) {
    prerenderedHtmlCache.delete(oldestKey);
  }
};

/**
 * Hook to track whether we should use split view based on the component's own width.
 * Uses ResizeObserver to monitor the container element.
 * Returns 'split' when the element width >= minWidth, otherwise 'unified'.
 */
function useResponsiveDiffStyle(
  enabled: boolean,
  minWidth: number = SPLIT_VIEW_MIN_WIDTH
): {
  style: 'unified' | 'split';
  containerRef: (node: HTMLElement | null) => void;
} {
  const [style, setStyle] = useState<'unified' | 'split'>('unified');
  const cleanupObserverRef = useRef<(() => void) | null>(null);

  const containerRef = useCallback(
    (node: HTMLElement | null) => {
      // Cleanup previous observer
      if (cleanupObserverRef.current) {
        cleanupObserverRef.current();
        cleanupObserverRef.current = null;
      }

      if (!enabled || !node) return;

      // Create new observer
      cleanupObserverRef.current = observeResizeOnAnimationFrame(node, (entries) => {
        const entry = entries[0];
        if (entry) {
          const width = entry.contentRect.width;
          setStyle(width >= minWidth ? 'split' : 'unified');
        }
      });
    },
    [enabled, minWidth]
  );

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      cleanupObserverRef.current?.();
    };
  }, []);

  return { style: enabled ? style : 'unified', containerRef: enabled ? containerRef : () => {} };
}

export interface DiffViewerProps {
  path: string;
  oldText: string;
  newText: string;
  /** Pre-parsed diff metadata for large provider-backed diffs where full text is not on the main thread. */
  preparsedDiff?: FileDiffMetadata;
  preparsedOldTextLength?: number;
  preparsedNewTextLength?: number;
  lazyTextDiffSource?: DiffTextChunkSource;
  /** Multi-file surfaces parse cache misses off the main thread, regardless of text length. */
  preferParseWorker?: boolean;
  /** Suspend off-screen code DOM while retaining the header and local interaction state. */
  renderContent?: boolean;
  /**
   * Diff display style. If not specified and responsiveSplit is true,
   * the style will be automatically determined based on the component's width.
   * @default 'unified'
   */
  diffStyle?: 'unified' | 'split';
  /**
   * When true, automatically switches to split view when the component's width >= 1024px.
   * This is ignored if diffStyle is explicitly set.
   * @default false
   */
  responsiveSplit?: boolean;
  /**
   * Class name for the container
   */
  className?: string;
  xstyle?: stylex.StyleXStyles;
  headerXstyle?: stylex.StyleXStyles;
  contentXstyle?: stylex.StyleXStyles;
  /**
   * Whether to show the collapsible header
   * @default true
   */
  showHeader?: boolean;
  /**
   * Whether the default header should stick to the nearest scroll container.
   * Disable this when rendering inside a transformed virtual row.
   * @default true
   */
  stickyHeader?: boolean;
  /**
   * Whether to capture rendered shadow-sm DOM HTML for reuse after remounts.
   * Disable this for virtualized rows where copying large HTML strings can block scrolling.
   * @default true
   */
  cachePrerenderedHtml?: boolean;
  /**
   * FileDiff options passed to @pierre/diffs
   */
  options?: FileDiffProps<undefined, undefined>['options'];
  /**
   * Custom header render function. Receives fileName, full path, line stats, and a CollapseToggle component.
   * The CollapseToggle can be placed anywhere in your custom header to control collapse state.
   */
  renderHeader?: (info: {
    fileName: string;
    path: string;
    additions: number;
    deletions: number;
    CollapseToggle: React.FC<{ className?: string }>;
  }) => ReactNode;
  /**
   * Whether the collapsible card is open by default (uncontrolled mode)
   * @default true
   */
  defaultOpen?: boolean;
  /**
   * Controlled open state. If provided, the component becomes controlled.
   */
  open?: boolean;
  /**
   * Callback when open state changes (for controlled mode)
   */
  onOpenChange?: (open: boolean) => void;
  /**
   * Defer heavy diff parsing/rendering until the card is opened for the first time.
   * Works only when header/collapsible UI is enabled.
   * @default false
   */
  deferRenderUntilOpen?: boolean;
  /** Optional stable key for cross-mount parsed diff cache reuse. */
  parseCacheKey?: string;

  // --- Session comment props (all optional — no-op when omitted) ---

  /** Enable inline comment UI (hover + button, threads, draft) */
  commentsEnabled?: boolean;
  /** Current user info for authoring comments */
  currentUser?: CommentUser | null;
  /** GitHub PR review threads for this file (read-only display) */
  githubThreads?: GitHubReviewThread[];
  /** Whether a PR is linked (controls "Sync to GitHub" checkbox) */
  prLinked?: boolean;
  /** Turn ID for conversation-mode diffs */
  turnId?: string;
  /** Diff mode */
  mode?: 'conversation' | 'base';
  /** Comment action callbacks */
  commentCallbacks?: DiffViewerCommentCallbacks;
  /** Comment references currently attached to the chat input, keyed by comment identity. */
  commentReferenceKeys?: readonly string[];
  /** Called when an async comment action fails. */
  onCommentError?: (error: unknown) => void;
  /**
   * Open this file in a file-preview viewer. When provided, the default
   * header shows an "Open file" button next to the path.
   */
  onOpenFile?: (path: string) => void;
}

/**
 * Compute extension from file path
 */
function getExtensionFromPath(filePath: string): string | undefined {
  const lastDot = filePath.lastIndexOf('.');
  if (lastDot === -1 || lastDot === filePath.length - 1) {
    return undefined;
  }
  return filePath.slice(lastDot + 1).toLowerCase();
}

function parseTextDiff(
  path: string,
  oldText: string,
  newText: string,
  parseCacheKey: string | undefined
): FileDiffMetadata {
  const lang = getExtensionFromPath(path) as SupportedLanguages | undefined;
  return parseDiffFromFile(
    {
      name: path,
      contents: oldText,
      lang,
      cacheKey: parseCacheKey ? `${parseCacheKey}:old` : undefined,
    },
    {
      name: path,
      contents: newText,
      lang,
      cacheKey: parseCacheKey ? `${parseCacheKey}:new` : undefined,
    }
  );
}

/**
 * Get file name from path for display
 */
function getFileNameFromPath(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const parts = normalized.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? filePath;
}

function createParsedDiffCacheKey(
  parseCacheKey: string | undefined,
  oldTextLength: number,
  newTextLength: number
): string | null {
  return parseCacheKey === undefined ? null : `${parseCacheKey}:${oldTextLength}:${newTextLength}`;
}

/**
 * A collapse toggle button that can be used in custom headers.
 * Must be used inside a Collapsible.Root context.
 */
function CollapseToggle({ className }: { className?: string }) {
  return (
    <Collapsible.Trigger asChild>
      <Button variant="ghost" size="mini" icon className={className}>
        <ChevronDown {...stylex.props(styles.toggleGlyph)} />
      </Button>
    </Collapsible.Trigger>
  );
}

function DiffViewerErrorState({ message }: { message: string }) {
  const { t } = useTranslation();

  return (
    <div {...stylex.props(styles.status)}>
      <div {...stylex.props(styles.statusTitle)}>
        {t('sessions.fileDiff.unavailable', 'Diff unavailable')}
      </div>
      <div {...stylex.props(styles.statusDetail)}>{message}</div>
    </div>
  );
}

function DiffViewerLoadingState({ path }: { path: string }) {
  const { t } = useTranslation();

  return (
    <div {...stylex.props(styles.status)}>
      <div {...stylex.props(styles.statusTitle)}>
        {t('sessions.fileDiff.preparingLargeDiff', 'Preparing diff')}
      </div>
      <div {...stylex.props(styles.statusDetail)}>
        {t(
          'sessions.fileDiff.preparingLargeDiffDescription',
          'The diff for {{path}} is being parsed off the main thread.',
          { path }
        )}
      </div>
    </div>
  );
}

type WorkerParsedDiffState =
  | {
      readonly status: 'loading';
      readonly requestKey: object;
    }
  | {
      readonly status: 'ready';
      readonly requestKey: object;
      readonly fileDiff: FileDiffMetadata;
    }
  | {
      readonly status: 'error';
      readonly requestKey: object;
      readonly message: string;
    };

function DiffRenderWorkerProvider({
  children,
  renderOptions,
}: {
  readonly children: ReactNode;
  readonly renderOptions: WorkerInitializationRenderOptions;
}) {
  const workerPool = useMemo(() => createDiffRenderWorkerPool(renderOptions), [renderOptions]);

  useEffect(() => {
    if (workerPool === undefined) {
      return;
    }
    void configureDiffRenderWorkerPool(workerPool, renderOptions).catch((error: unknown) => {
      console.warn('[DiffViewer] Failed to update diff render worker options:', error);
    });
  }, [renderOptions, workerPool]);

  return <WorkerPoolContext.Provider value={workerPool}>{children}</WorkerPoolContext.Provider>;
}

// Host-level Pierre overrides: keep GitHub-accurate add/remove tints on the
// white canvas. Without these, a VS Code theme's muddy greens bleed into
// addition rows and the last hunk leaves a mismatched card-colored band.
const PIERRE_DIFF_HOST_BASE_STYLE = {
  // Pierre reads these as CSS variables (inherited into its shadow root).
  '--diffs-light-bg': themeColors.background,
  '--diffs-dark-bg': themeColors.background,
  '--diffs-bg-buffer-override': themeColors.background,
  '--diffs-bg-context-override': themeColors.background,
  // Default separator is only ~4% black on white (and the pill also has
  // opacity 0.65) — nearly invisible on a cool-white canvas. Use a
  // stronger muted fill so "N unmodified lines" reads as a control.
  '--diffs-bg-separator-override': `color-mix(in oklab, ${themeColors.foreground} 10%, ${themeColors.background})`,
  '--diffs-addition-color-override': themeColors.githubAddition,
  '--diffs-deletion-color-override': themeColors.githubDeletion,
  '--diffs-bg-addition-override': `color-mix(in oklab, ${themeColors.githubAddition} 12%, ${themeColors.background})`,
  '--diffs-bg-addition-number-override': `color-mix(in oklab, ${themeColors.githubAddition} 18%, ${themeColors.background})`,
  '--diffs-bg-addition-emphasis-override': `color-mix(in oklab, ${themeColors.githubAddition} 28%, ${themeColors.background})`,
};

// Red carries ~0.64x green's relative luminance on dark canvases; mix
// stronger in dark mode so deleted lines and word-diff highlights match
// additions in scannability while keeping crisp foreground contrast.
const PIERRE_DIFF_HOST_STYLE: Record<'light' | 'dark', CSSProperties> = {
  light: {
    ...PIERRE_DIFF_HOST_BASE_STYLE,
    '--diffs-bg-deletion-override': `color-mix(in oklab, ${themeColors.githubDeletion} 12%, ${themeColors.background})`,
    '--diffs-bg-deletion-number-override': `color-mix(in oklab, ${themeColors.githubDeletion} 18%, ${themeColors.background})`,
    '--diffs-bg-deletion-emphasis-override': `color-mix(in oklab, ${themeColors.githubDeletion} 28%, ${themeColors.background})`,
  } as CSSProperties,
  dark: {
    ...PIERRE_DIFF_HOST_BASE_STYLE,
    '--diffs-bg-deletion-override': `color-mix(in oklab, ${themeColors.githubDeletion} 20%, ${themeColors.background})`,
    '--diffs-bg-deletion-number-override': `color-mix(in oklab, ${themeColors.githubDeletion} 28%, ${themeColors.background})`,
    '--diffs-bg-deletion-emphasis-override': `color-mix(in oklab, ${themeColors.githubDeletion} 40%, ${themeColors.background})`,
  } as CSSProperties,
};

function DiffViewerImpl({
  path,
  oldText,
  newText,
  preparsedDiff,
  preparsedOldTextLength,
  preparsedNewTextLength,
  lazyTextDiffSource,
  preferParseWorker = false,
  renderContent = true,
  diffStyle,
  responsiveSplit = false,
  className,
  xstyle,
  headerXstyle,
  contentXstyle,
  showHeader = true,
  // stickyHeader remains on DiffViewerProps for API compatibility, but sticky is
  // forced off below so overflow-hidden can clip the rounded card border.
  cachePrerenderedHtml = true,
  options,
  renderHeader,
  defaultOpen = true,
  open,
  onOpenChange,
  deferRenderUntilOpen = false,
  parseCacheKey,
  commentsEnabled = false,
  currentUser,
  githubThreads,
  prLinked,
  turnId,
  mode,
  commentCallbacks,
  commentReferenceKeys = EMPTY_COMMENT_REFERENCE_KEYS,
  onCommentError,
  onOpenFile,
}: DiffViewerProps) {
  const renderStartedAt = isDiffPerfEnabled() ? getDiffPerfNow() : 0;
  const resolvedTheme = useResolvedTheme();
  const activeDiffThemeName = useActiveVSCodeDiffThemeName();
  const isMobile = useIsMobile();
  // Use responsive style when diffStyle is not explicitly set and responsiveSplit is enabled
  const { style: responsiveStyle, containerRef } = useResponsiveDiffStyle(
    responsiveSplit && diffStyle === undefined
  );
  const effectiveDiffStyle = diffStyle ?? responsiveStyle;
  const diffHostRef = useRef<HTMLDivElement | null>(null);
  const suspendedHeight = useRef(160);
  // Replies, native selections and expanded context own state below FileDiff.
  // Keep explicitly interacted bodies mounted rather than losing that state.
  const [keepContentMounted, setKeepContentMounted] = useState(false);
  const mountContent = renderContent || keepContentMounted;
  const isControlledOpen = open !== undefined;
  const [internalOpen, setInternalOpen] = useState<boolean>(defaultOpen);
  const [hasEverOpened, setHasEverOpened] = useState<boolean>(
    isControlledOpen ? Boolean(open) : defaultOpen
  );
  const isOpen = isControlledOpen ? Boolean(open) : internalOpen;
  const shouldRenderDiff =
    mountContent && (!deferRenderUntilOpen || !showHeader || isOpen || hasEverOpened);
  const effectiveOldTextLength =
    lazyTextDiffSource?.oldTextLength ?? preparsedOldTextLength ?? oldText.length;
  const effectiveNewTextLength =
    lazyTextDiffSource?.newTextLength ?? preparsedNewTextLength ?? newText.length;
  const parsedDiffCacheKey = useMemo(
    () => createParsedDiffCacheKey(parseCacheKey, effectiveOldTextLength, effectiveNewTextLength),
    [effectiveNewTextLength, effectiveOldTextLength, parseCacheKey]
  );
  const diffParseRequestKey = useMemo(
    // Identity includes the complete inputs, including equal-length live edits.
    () => ({
      effectiveNewTextLength,
      effectiveOldTextLength,
      lazyTextDiffSource,
      newText,
      oldText,
      parseCacheKey,
      path,
    }),
    [
      effectiveNewTextLength,
      effectiveOldTextLength,
      lazyTextDiffSource,
      newText,
      oldText,
      parseCacheKey,
      path,
    ]
  );
  const shouldUseDiffParseWorker =
    preparsedDiff === undefined &&
    shouldRenderDiff &&
    (preferParseWorker ||
      lazyTextDiffSource !== undefined ||
      effectiveOldTextLength + effectiveNewTextLength >= LEGACY_INLINE_DIFF_MAX_TEXT_LENGTH ||
      // Tiny standalone snippets keep their first-frame availability, including
      // remounts while a larger diff occupies the shared parse Worker.
      (typeof Worker !== 'undefined' && !isSmallTextDiff(oldText, newText)));
  // Preserve the complete context previously supplied by synchronous standalone
  // parsing. Explicit multi-file/chunked and large-diff paths remain bounded.
  const retainStandaloneContext =
    !preferParseWorker &&
    lazyTextDiffSource === undefined &&
    effectiveOldTextLength + effectiveNewTextLength < LEGACY_INLINE_DIFF_MAX_TEXT_LENGTH;
  const [workerParsedDiffState, setWorkerParsedDiffState] = useState<WorkerParsedDiffState | null>(
    null
  );
  const currentParseRequest = useRef({
    key: diffParseRequestKey,
    enabled: shouldUseDiffParseWorker,
  });
  currentParseRequest.current = { key: diffParseRequestKey, enabled: shouldUseDiffParseWorker };
  const parseJob = useRef<{
    requestKey: object;
    promise: Promise<FileDiffMetadata | undefined>;
  } | null>(null);

  useEffect(() => {
    const host = diffHostRef.current;
    if (!mountContent || !host) return undefined;
    const ownerWindow = host.ownerDocument?.defaultView ?? globalThis;
    const ResizeObserverCtor =
      typeof ownerWindow.ResizeObserver === 'function'
        ? ownerWindow.ResizeObserver
        : typeof ResizeObserver === 'function'
          ? ResizeObserver
          : undefined;
    if (!ResizeObserverCtor) return undefined;
    // This only records a measurement, with no DOM writes or React update. Record
    // before the intersection callback can suspend a newly resized code body.
    const observer = new ResizeObserverCtor((entries) => {
      const height = entries[0]?.contentRect.height ?? 0;
      if (height > 0) suspendedHeight.current = height;
    });
    observer.observe(host);
    return () => observer.disconnect();
  }, [mountContent]);

  useEffect(() => {
    if (isOpen) {
      setHasEverOpened(true);
    }
  }, [isOpen]);

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!isControlledOpen) {
        setInternalOpen(nextOpen);
      }
      if (nextOpen) {
        setHasEverOpened(true);
      }
      onOpenChange?.(nextOpen);
    },
    [isControlledOpen, onOpenChange]
  );

  useEffect(() => {
    if (!shouldRenderDiff || !shouldUseDiffParseWorker) {
      return undefined;
    }
    currentParseRequest.current = { key: diffParseRequestKey, enabled: true };

    if (parsedDiffCacheKey !== null && readParsedDiffCache(parsedDiffCacheKey) !== undefined) {
      setWorkerParsedDiffState(null);
      return undefined;
    }

    let cancelled = false;
    setWorkerParsedDiffState((current) =>
      current?.status === 'loading' && current.requestKey === diffParseRequestKey
        ? current
        : { status: 'loading', requestKey: diffParseRequestKey }
    );

    const ext = getExtensionFromPath(path) as SupportedLanguages | undefined;
    const parsedPromise =
      parseJob.current?.requestKey === diffParseRequestKey
        ? parseJob.current.promise
        : scheduleDiffParse(() => {
            if (
              currentParseRequest.current.key !== diffParseRequestKey ||
              !currentParseRequest.current.enabled
            ) {
              if (parseJob.current?.requestKey === diffParseRequestKey) parseJob.current = null;
              return Promise.resolve(undefined);
            }
            return lazyTextDiffSource === undefined
              ? parseDiffInWorker({
                  path,
                  oldText,
                  newText,
                  lang: ext,
                  oldCacheKey: parseCacheKey ? `${parseCacheKey}:old` : undefined,
                  newCacheKey: parseCacheKey ? `${parseCacheKey}:new` : undefined,
                })
              : parseDiffTextSourceInWorker({
                  path,
                  source: lazyTextDiffSource,
                  lang: ext,
                  oldCacheKey: parseCacheKey ? `${parseCacheKey}:old` : undefined,
                  newCacheKey: parseCacheKey ? `${parseCacheKey}:new` : undefined,
                });
          });
    parseJob.current = { requestKey: diffParseRequestKey, promise: parsedPromise };
    const publishParsed = (parsed: FileDiffMetadata) => {
      if (cancelled) return;
      const fileDiff = retainStandaloneContext
        ? restoreParsedFileDiffContext(
            parsed,
            oldText.split(SPLIT_WITH_NEWLINES),
            newText.split(SPLIT_WITH_NEWLINES)
          )
        : parsed;
      if (parsedDiffCacheKey !== null) {
        writeParsedDiffCache(parsedDiffCacheKey, fileDiff);
      }
      setWorkerParsedDiffState({
        status: 'ready',
        requestKey: diffParseRequestKey,
        fileDiff,
      });
    };
    const handleParseFailure = (error: unknown) => {
      if (cancelled) return;
      // These inputs were readable without Workers before this optimization.
      // Keep that availability if a Worker cannot start or fails; do not make
      // large/chunked or explicitly worker-only surfaces parse synchronously.
      if (retainStandaloneContext) {
        try {
          publishParsed(parseTextDiff(path, oldText, newText, parseCacheKey));
          return;
        } catch (fallbackError) {
          error = fallbackError;
        }
      }
      setWorkerParsedDiffState({
        status: 'error',
        requestKey: diffParseRequestKey,
        message: getSessionDiffErrorMessage(error),
      });
    };
    void parsedPromise.then((parsed) => {
      if (parsed === undefined) {
        handleParseFailure(new Error('Large diff parsing is unavailable in this browser.'));
      } else {
        publishParsed(parsed);
      }
    }, handleParseFailure);

    return () => {
      cancelled = true;
      if (currentParseRequest.current.key === diffParseRequestKey) {
        currentParseRequest.current.enabled = false;
      }
    };
  }, [
    diffParseRequestKey,
    lazyTextDiffSource,
    newText,
    oldText,
    parseCacheKey,
    parsedDiffCacheKey,
    path,
    retainStandaloneContext,
    shouldRenderDiff,
    shouldUseDiffParseWorker,
  ]);

  const { fileDiff, parseErrorMessage, isParsingLargeDiff } = useMemo(() => {
    if (!shouldRenderDiff) {
      return { fileDiff: null, parseErrorMessage: null, isParsingLargeDiff: false };
    }
    if (preparsedDiff !== undefined) {
      return { fileDiff: preparsedDiff, parseErrorMessage: null, isParsingLargeDiff: false };
    }
    if (parsedDiffCacheKey) {
      const cached = readParsedDiffCache(parsedDiffCacheKey);
      if (cached) {
        return { fileDiff: cached, parseErrorMessage: null, isParsingLargeDiff: false };
      }
    }

    if (shouldUseDiffParseWorker) {
      if (workerParsedDiffState?.requestKey === diffParseRequestKey) {
        if (workerParsedDiffState.status === 'ready') {
          return {
            fileDiff: workerParsedDiffState.fileDiff,
            parseErrorMessage: null,
            isParsingLargeDiff: false,
          };
        }
        if (workerParsedDiffState.status === 'error') {
          return {
            fileDiff: null,
            parseErrorMessage: workerParsedDiffState.message,
            isParsingLargeDiff: false,
          };
        }
      }
      return { fileDiff: null, parseErrorMessage: null, isParsingLargeDiff: true };
    }

    if (lazyTextDiffSource !== undefined) {
      return {
        fileDiff: null,
        parseErrorMessage: 'Large diff parsing is unavailable in this browser.',
        isParsingLargeDiff: false,
      };
    }

    try {
      const parseStartedAt = getDiffPerfNow();
      const parsed = parseTextDiff(path, oldText, newText, parseCacheKey);
      if (parsedDiffCacheKey) {
        writeParsedDiffCache(parsedDiffCacheKey, parsed);
      }
      logDiffPerfDurationLazy(
        'diff:parse',
        parseStartedAt,
        () => ({
          path,
          oldTextLength: oldText.length,
          newTextLength: newText.length,
          hunkCount: parsed.hunks.length,
        }),
        8
      );
      return { fileDiff: parsed, parseErrorMessage: null, isParsingLargeDiff: false };
    } catch (error) {
      const nextParseErrorMessage = getSessionDiffErrorMessage(error);
      return {
        fileDiff: null,
        parseErrorMessage: nextParseErrorMessage,
        isParsingLargeDiff: false,
      };
    }
  }, [
    diffParseRequestKey,
    newText,
    oldText,
    parseCacheKey,
    parsedDiffCacheKey,
    path,
    lazyTextDiffSource,
    preparsedDiff,
    shouldRenderDiff,
    shouldUseDiffParseWorker,
    workerParsedDiffState,
  ]);

  useLayoutEffect(() => {
    logDiffPerfDurationLazy(
      'diff:commit',
      renderStartedAt,
      () => ({
        path,
        oldTextLength: effectiveOldTextLength,
        newTextLength: effectiveNewTextLength,
        hasFileDiff: Boolean(fileDiff),
        hasPreparsedDiff: preparsedDiff !== undefined,
        hasParseError: Boolean(parseErrorMessage),
        diffStyle: effectiveDiffStyle,
        commentsEnabled,
      }),
      16
    );
  });

  useEffect(() => {
    return () => {
      lazyTextDiffSource?.dispose?.();
    };
  }, [lazyTextDiffSource]);

  const fileName = getFileNameFromPath(path);

  // Compute line stats from hunks
  const { additions, deletions } = useMemo(() => {
    if (fileDiff === null) {
      return { additions: 0, deletions: 0 };
    }
    let nextAdditions = 0;
    let nextDeletions = 0;
    for (const hunk of fileDiff.hunks) {
      nextAdditions += hunk.additionLines;
      nextDeletions += hunk.deletionLines;
    }
    return { additions: nextAdditions, deletions: nextDeletions };
  }, [fileDiff]);

  const commentCount = githubThreads?.length ?? 0;

  const changedLinePairCount = useMemo(() => {
    if (!fileDiff) {
      return 0;
    }
    let total = 0;
    for (const hunk of fileDiff.hunks) {
      total += Math.max(hunk.additionLines, hunk.deletionLines);
      if (total > MAX_WORD_LEVEL_LINE_DIFF_PAIRS) {
        break;
      }
    }
    return total;
  }, [fileDiff]);

  const defaultLineDiffType: NonNullable<
    FileDiffProps<undefined, undefined>['options']
  >['lineDiffType'] = changedLinePairCount > MAX_WORD_LEVEL_LINE_DIFF_PAIRS ? 'none' : 'word';
  const diffRenderWorkerOptions = useMemo<WorkerInitializationRenderOptions>(
    () => ({
      lineDiffType: defaultLineDiffType,
      preferredHighlighter: canUseWASM() ? 'highlights' : 'shiki-js',
      theme: activeDiffThemeName ?? DEFAULT_VSCODE_DIFF_THEME_FALLBACK,
      tokenizeMaxLineLength: 20_000,
    }),
    [activeDiffThemeName, defaultLineDiffType]
  );

  const prerenderCacheKey = useMemo(() => {
    if (!fileDiff) {
      return null;
    }
    if (
      !cachePrerenderedHtml ||
      parseCacheKey === undefined ||
      options !== undefined ||
      preparsedDiff !== undefined ||
      lazyTextDiffSource !== undefined
    ) {
      return null;
    }
    return `${parseCacheKey}:${effectiveOldTextLength}:${effectiveNewTextLength}:${effectiveDiffStyle}:${defaultLineDiffType}:${resolvedTheme}:${activeDiffThemeName ?? 'lody-default'}`;
  }, [
    activeDiffThemeName,
    cachePrerenderedHtml,
    defaultLineDiffType,
    effectiveDiffStyle,
    fileDiff,
    effectiveOldTextLength,
    effectiveNewTextLength,
    options,
    parseCacheKey,
    preparsedDiff,
    lazyTextDiffSource,
    resolvedTheme,
  ]);

  const cachedPrerenderedHTML = useMemo(
    () => (prerenderCacheKey ? readPrerenderedHtmlCache(prerenderCacheKey) : undefined),
    [prerenderCacheKey]
  );

  // --- Session comments integration ---
  const {
    lineAnnotations: commentAnnotations,
    draft,
    hoveredLine,
    startDraft,
    cancelDraft,
    setHoveredLine,
    getGitHubThreadsAtLine,
  } = useSessionComments({
    path,
    githubThreads,
    commentsEnabled,
    turnId,
    mode,
  });

  const safeCommentCallbacks = useMemo<DiffViewerCommentCallbacks>(() => {
    const wrap = <Input,>(callback: ((input: Input) => void | Promise<void>) | undefined) =>
      callback
        ? async (input: Input) => {
            try {
              await callback(input);
            } catch (error) {
              onCommentError?.(error);
              throw error;
            }
          }
        : undefined;

    return {
      onReplyGitHubThread: wrap(commentCallbacks?.onReplyGitHubThread),
      onCreateThreadToGitHub: wrap(commentCallbacks?.onCreateThreadToGitHub),
      onSendToChat: commentCallbacks?.onSendToChat,
    };
  }, [commentCallbacks, onCommentError]);

  const commentLineEnter = useCallback(
    (props: DiffLineEnterProps) => {
      if (!commentsEnabled) return;
      if (!isCommentableDiffLineType(props.lineType)) return;
      setHoveredLine({ side: props.annotationSide, lineNumber: props.lineNumber });
    },
    [commentsEnabled, setHoveredLine]
  );

  const commentLineLeave = useCallback(() => {
    if (!commentsEnabled) return;
    setHoveredLine(null);
  }, [commentsEnabled, setHoveredLine]);

  const commentLineClick = useCallback<DiffLineClickHandler>(
    (props) => {
      if (!commentsEnabled || !isMobile) return;
      if (!isCommentableDiffLineType(props.lineType)) return;
      props.event.preventDefault();
      startDraft(props.annotationSide, props.lineNumber);
    },
    [commentsEnabled, isMobile, startDraft]
  );

  const renderCommentAnnotation = useCallback(
    (annotation: DiffLineAnnotation<CommentAnnotationMeta>) => (
      <SessionCommentAnnotation
        annotation={annotation}
        currentUser={currentUser}
        prLinked={prLinked}
        draft={draft}
        getGitHubThreadsAtLine={getGitHubThreadsAtLine}
        callbacks={safeCommentCallbacks}
        commentReferenceKeys={commentReferenceKeys}
        onCancelDraft={cancelDraft}
      />
    ),
    [
      currentUser,
      prLinked,
      draft,
      getGitHubThreadsAtLine,
      safeCommentCallbacks,
      commentReferenceKeys,
      cancelDraft,
    ]
  );

  const hoveredLineRef = useRef(hoveredLine);
  hoveredLineRef.current = hoveredLine;

  const renderCommentHoverUtility = useCallback<
    NonNullable<FileDiffProps<CommentAnnotationMeta, undefined>['renderGutterUtility']>
  >(
    (getHoveredLine) => {
      if (!commentsEnabled) return null;
      const hovered = getHoveredLine();
      if (!hovered) return null;
      const currentHovered = hoveredLineRef.current;
      if (
        !currentHovered ||
        hovered.side !== currentHovered.side ||
        hovered.lineNumber !== currentHovered.lineNumber
      ) {
        return null;
      }
      return (
        <div {...stylex.props(styles.hoverUtility)}>
          <SessionCommentAddButton
            onClick={() => startDraft(hovered.side as DiffCommentSide, hovered.lineNumber)}
          />
        </div>
      );
    },
    [commentsEnabled, startDraft]
  );

  const mergedOptions: FileDiffProps<CommentAnnotationMeta, undefined>['options'] = useMemo(
    () => ({
      diffStyle: effectiveDiffStyle,
      expandUnchanged: false,
      expansionLineCount: 20,
      preferredHighlighter: canUseWASM() ? 'highlights' : 'shiki-js',
      theme: activeDiffThemeName ?? DEFAULT_VSCODE_DIFF_THEME_FALLBACK,
      themeType: resolvedTheme,
      hunkSeparators: 'line-info' as const,
      lineDiffType: defaultLineDiffType,
      overflow: 'wrap',
      disableFileHeader: true,
      ...(options as FileDiffProps<CommentAnnotationMeta, undefined>['options']),
      ...(commentsEnabled
        ? {
            enableGutterUtility: !isMobile,
            onLineClick: isMobile ? commentLineClick : undefined,
            onLineEnter: isMobile ? undefined : commentLineEnter,
            onLineLeave: isMobile ? undefined : commentLineLeave,
          }
        : {}),
    }),
    [
      activeDiffThemeName,
      defaultLineDiffType,
      effectiveDiffStyle,
      options,
      resolvedTheme,
      commentsEnabled,
      isMobile,
      commentLineClick,
      commentLineEnter,
      commentLineLeave,
    ]
  );

  useEffect(() => {
    if (!shouldRenderDiff || !prerenderCacheKey) {
      return undefined;
    }
    if (cachedPrerenderedHTML) {
      return undefined;
    }

    let cancelled = false;
    let cancelTimeout: (() => void) | null = null;
    let attempts = 0;
    const maxAttempts = 60;
    const captureStartedAt = getDiffPerfNow();

    const tryCapture = () => {
      if (cancelled) {
        return;
      }
      attempts += 1;
      const host = diffHostRef.current;
      const ownerWindow = host?.ownerDocument?.defaultView ?? window;
      const diffContainer = host?.querySelector('diffs-container');
      const shadowRoot = diffContainer?.shadowRoot ?? null;
      const html = shadowRoot?.innerHTML;
      if (typeof html === 'string' && html.length > 0 && html.includes('<pre')) {
        writePrerenderedHtmlCache(prerenderCacheKey, html);
        logDiffPerfDurationLazy(
          'diff:shadow-ready',
          captureStartedAt,
          () => ({
            path,
            attempts,
            htmlLength: html.length,
          }),
          0
        );
        return;
      }
      if (attempts >= maxAttempts) {
        return;
      }
      const id = ownerWindow.setTimeout(tryCapture, 100);
      cancelTimeout = () => ownerWindow.clearTimeout(id);
    };

    const initialOwnerWindow = diffHostRef.current?.ownerDocument?.defaultView ?? window;
    const rafId = initialOwnerWindow.requestAnimationFrame(tryCapture);
    return () => {
      cancelled = true;
      initialOwnerWindow.cancelAnimationFrame(rafId);
      cancelTimeout?.();
    };
  }, [cachedPrerenderedHTML, path, prerenderCacheKey, shouldRenderDiff]);

  const renderedFileDiff =
    mountContent && fileDiff !== null ? (
      <MemoizedFileDiff
        fileDiff={fileDiff}
        options={mergedOptions}
        prerenderedHTML={commentsEnabled ? undefined : cachedPrerenderedHTML}
        lineAnnotations={commentsEnabled ? commentAnnotations : undefined}
        renderAnnotation={commentsEnabled ? renderCommentAnnotation : undefined}
        renderGutterUtility={commentsEnabled && !isMobile ? renderCommentHoverUtility : undefined}
      />
    ) : null;

  const diffContentCore = !mountContent ? (
    <div
      aria-hidden="true"
      {...stylex.props(viewportStyles.placeholder(suspendedHeight.current))}
    />
  ) : isParsingLargeDiff ? (
    <DiffViewerLoadingState path={path} />
  ) : parseErrorMessage ? (
    <DiffViewerErrorState message={parseErrorMessage} />
  ) : renderedFileDiff ? (
    <DiffRenderWorkerProvider renderOptions={diffRenderWorkerOptions}>
      {renderedFileDiff}
    </DiffRenderWorkerProvider>
  ) : null;
  const diffContent = diffContentCore;
  const diffContentContainer = (
    <div
      ref={diffHostRef}
      onPointerDownCapture={() => setKeepContentMounted(true)}
      onFocusCapture={() => setKeepContentMounted(true)}
      className={cn('lody-pierre-diff', stylex.props(styles.diffHost).className)}
      style={PIERRE_DIFF_HOST_STYLE[resolvedTheme]}
      data-text-selectable
    >
      {diffContent}
    </div>
  );

  // No header mode - just render the diff content
  if (!showHeader && !renderHeader) {
    return (
      <div
        ref={containerRef}
        className={cn(stylex.props(styles.headerless, xstyle).className, className)}
        style={stylex.props(styles.headerless, xstyle).style}
      >
        {diffContentContainer}
      </div>
    );
  }

  // Shared chrome for both header modes. White canvas + light page needs a
  // stronger edge than default --border (≈90% L), which vanishes on white.
  // Always overflow-hidden so full-bleed addition rows clip to rounded corners
  // without painting over the border.

  // Custom header mode - user provides their own header with CollapseToggle
  if (renderHeader) {
    return (
      <Collapsible.Root
        ref={containerRef}
        open={isControlledOpen ? open : undefined}
        onOpenChange={handleOpenChange}
        defaultOpen={isControlledOpen ? undefined : defaultOpen}
        className={cn(stylex.props(styles.chrome, xstyle).className, className)}
        style={stylex.props(styles.chrome, xstyle).style}
      >
        {renderHeader({ fileName, path, additions, deletions, CollapseToggle })}
        <Collapsible.Content className={stylex.props(styles.customContent).className}>
          <div {...stylex.props(styles.flushBody)}>{diffContentContainer}</div>
        </Collapsible.Content>
      </Collapsible.Root>
    );
  }

  // Default header mode - use CollapsibleCard
  return (
    <div ref={containerRef} {...stylex.props(styles.fullWidth)}>
      <CollapsibleCard
        data-section-id="diff-viewer"
        id="diff-viewer"
        xstyle={[styles.chrome, xstyle]}
        className={className}
        open={isControlledOpen ? open : undefined}
        onOpenChange={handleOpenChange}
        defaultOpen={isControlledOpen ? undefined : defaultOpen}
        // Keep overflow-hidden (allowStickyChildren false) so the rounded border
        // always clips content. Sticky headers inside overflow:hidden only stick
        // within the card; page-level stickiness is not worth a missing border.
        allowStickyChildren={false}
      >
        <CollapsibleCardHeader
          sticky={false}
          position="relative"
          xstyle={[styles.defaultHeader, isOpen && styles.defaultHeaderOpen, headerXstyle]}
        >
          <FileIcon filePath={path} className={stylex.props(styles.fileIcon).className} />
          <div {...stylex.props(styles.pathRow)}>
            <span {...stylex.props(styles.path)} title={path}>
              {path}
            </span>
            <DiffFileHeaderActions path={path} onOpenFile={onOpenFile} />
          </div>
          {commentCount > 0 && (
            <div {...stylex.props(styles.commentCount)}>
              <MessageSquare {...stylex.props(styles.commentGlyph)} />
              <span>{commentCount}</span>
            </div>
          )}
          {(additions > 0 || deletions > 0) && (
            <div {...stylex.props(styles.stats)}>
              {additions > 0 && <span {...stylex.props(styles.addition)}>+{additions}</span>}
              {deletions > 0 && <span {...stylex.props(styles.deletion)}>-{deletions}</span>}
            </div>
          )}
        </CollapsibleCardHeader>
        {/* No bottom padding: green/red last rows meet the clipped card edge. */}
        <CollapsibleCardContent
          noInternalScroll
          xstyle={styles.flushBody}
          containerXstyle={contentXstyle}
        >
          {diffContentContainer}
        </CollapsibleCardContent>
      </CollapsibleCard>
    </div>
  );
}

const areDiffViewerPropsEqual = (prev: DiffViewerProps, next: DiffViewerProps): boolean =>
  prev.path === next.path &&
  prev.oldText === next.oldText &&
  prev.newText === next.newText &&
  prev.preparsedDiff === next.preparsedDiff &&
  prev.preparsedOldTextLength === next.preparsedOldTextLength &&
  prev.preparsedNewTextLength === next.preparsedNewTextLength &&
  prev.lazyTextDiffSource === next.lazyTextDiffSource &&
  prev.preferParseWorker === next.preferParseWorker &&
  prev.renderContent === next.renderContent &&
  prev.diffStyle === next.diffStyle &&
  prev.responsiveSplit === next.responsiveSplit &&
  prev.className === next.className &&
  prev.xstyle === next.xstyle &&
  prev.headerXstyle === next.headerXstyle &&
  prev.contentXstyle === next.contentXstyle &&
  prev.showHeader === next.showHeader &&
  prev.stickyHeader === next.stickyHeader &&
  prev.cachePrerenderedHtml === next.cachePrerenderedHtml &&
  prev.options === next.options &&
  prev.renderHeader === next.renderHeader &&
  prev.defaultOpen === next.defaultOpen &&
  prev.open === next.open &&
  prev.onOpenChange === next.onOpenChange &&
  prev.deferRenderUntilOpen === next.deferRenderUntilOpen &&
  prev.parseCacheKey === next.parseCacheKey &&
  prev.commentsEnabled === next.commentsEnabled &&
  prev.currentUser === next.currentUser &&
  prev.githubThreads === next.githubThreads &&
  prev.prLinked === next.prLinked &&
  prev.turnId === next.turnId &&
  prev.mode === next.mode &&
  prev.commentCallbacks === next.commentCallbacks &&
  prev.commentReferenceKeys === next.commentReferenceKeys &&
  prev.onCommentError === next.onCommentError &&
  prev.onOpenFile === next.onOpenFile;

export const DiffViewer = memo(DiffViewerImpl, areDiffViewerPropsEqual);

DiffViewer.displayName = 'DiffViewer';
