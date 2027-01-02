/**
 * Structured content, media, and workspace-reference primitives for GenUI:
 * `CodeBlock`, `Diff`, `Link`, `Image`, `Carousel`, `FileRef`, `SessionRef`,
 * and `TodayRef`. Built with @lody/ui design tokens so media cards, horizontal
 * snap galleries, and clickable Lody object chips render cleanly inside chat.
 */
import * as stylex from '@stylexjs/stylex';
import { parseTodayDate, parseTodayFocus } from '@lody/shared';
import { parseSessionLink, parseTodayLink } from '@lody/shared/session-link';
import { Button } from '@lody/ui/button';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  ExternalLink,
  FileCode2,
  FileText,
  ImageIcon,
  ImageOff,
  MessagesSquare,
  NotebookPen,
} from 'lucide-react';
import {
  Fragment,
  Suspense,
  isValidElement,
  lazy,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ComponentPropsWithoutRef,
  type ComponentType,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  getImagePreviewExportBridge,
  resolveImageFileNameFromSrc,
  runImagePreviewContextMenu,
} from '@/lib/image-preview-export';
import { resolveMarkdownImagePath } from '@/lib/session-file-open-target';
import { toast } from '@/lib/toast';
import { MarkdownFileImage, MarkdownFileResourcesContext } from '../markdown-file-image';
import { MessageSelectionContext } from '../message-selection';
import { PrRemoteImage, PrRemoteImageContext } from '../pr-remote-image';
import { SessionReadonlyContext } from '../session-readonly-context';
import { resolveGenuiOpenFileTarget } from './genui-capabilities';
import { GenuiCapabilitiesContext } from './genui-capabilities-context';
import type { GenuiProps } from './genui-catalog';

const LazyZoomableImageViewer = lazy(() =>
  import('@/components/shared/zoomable-image-viewer').then((m) => ({
    default: m.ZoomableImageViewer,
  }))
);

const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
const SAFE_LINK_PROTOCOL = /^(?:https?:|mailto:)/i;
const READONLY_INLINE_IMAGE_PATTERN =
  /^data:image\/(?:png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=\s]+$/i;
const SAFE_DATA_IMAGE_PATTERN =
  /^data:image\/(?:png|jpe?g|gif|webp|avif);base64,[A-Za-z0-9+/=\s]+$/i;
const SAFE_LENGTH =
  /^(?:auto|fit-content|min-content|max-content|0|-?\d+(?:\.\d+)?(?:px|%|em|rem|ch|vh|vw))$/;
const SAFE_COLOR =
  /^(?:#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})|(?:rgb|rgba|hsl|hsla|oklch|oklab)\([\d.,%\s/+-]+\)|transparent|currentColor)$/;
const BARE_SESSION_ID_PATTERN = /^[A-Za-z0-9_.:-]+$/u;
const EXISTING_LINE_SUFFIX_PATTERN = /(?::\d+(?:-\d+)?|#L\d+(?:C\d+)?(?:-L\d+(?:C\d+)?)?)$/iu;
const CODE_FILE_EXT_PATTERN =
  /\.(?:[cm]?[jt]sx?|rs|py|go|rb|java|kt|swift|c|cc|cpp|h|hpp|cs|jsonc?|toml|ya?ml|css|scss|html?|vue|svelte|sql|sh|zsh|bash|fish|lua|zig)$/iu;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function positiveInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const rounded = Math.floor(value);
  return rounded >= 1 ? rounded : undefined;
}

function safeLength(value: unknown): string | number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === 'string' && SAFE_LENGTH.test(value.trim())) return value.trim();
  return undefined;
}

function resolveSurfaceRadius(value: unknown): string | number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  switch (value) {
    case 'none':
      return 0;
    case 'sm':
      return radius.small;
    case 'lg':
      return radius.large;
    case 'xl':
      return '16px';
    case '2xl':
      return '20px';
    case 'full':
      return radius.full;
    case 'md':
    default:
      return radius.medium;
  }
}

function resolveSurfaceBorder(value: unknown): string | undefined {
  if (value === true || value === 'subtle') return `1px solid ${colors.separator}`;
  if (value === 'strong') return `1px solid color-mix(in oklab, ${colors.label} 24%, transparent)`;
  if (value === 'dashed') return `1px dashed ${colors.separator}`;
  if (value === 'accent') return `1px solid color-mix(in oklab, ${colors.accent} 55%, transparent)`;
  if (value === 'success')
    return `1px solid color-mix(in oklab, ${colors.success} 55%, transparent)`;
  if (value === 'warning')
    return `1px solid color-mix(in oklab, ${colors.warning} 55%, transparent)`;
  if (value === 'danger')
    return `1px solid color-mix(in oklab, ${colors.destructive} 60%, transparent)`;
  if (typeof value === 'string' && SAFE_COLOR.test(value.trim())) {
    return `1px solid ${value.trim()}`;
  }
  return undefined;
}

function gridSpanStyle(span: unknown): CSSProperties | undefined {
  if (typeof span === 'number' && Number.isFinite(span) && span > 1) {
    return { '--genui-span': Math.round(span) } as CSSProperties;
  }
  return undefined;
}

const styles = stylex.create({
  gridSpan: {
    gridColumn: {
      default: 'span var(--genui-span, 1)',
      '@container genui-grid (max-width: 420px)': 'span 1',
    },
  },
  codeCard: {
    display: 'flex',
    flexDirection: 'column',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    overflow: 'hidden',
    backgroundColor: `color-mix(in oklab, ${colors.label} 3%, transparent)`,
    width: '100%',
    minWidth: 0,
  },
  codeHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingBlock: space[1.5],
    paddingInline: space[3],
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    fontSize: text.footnoteSize,
    color: colors.secondaryLabel,
  },
  codeCopyBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: colors.secondaryLabel,
    cursor: 'pointer',
    fontSize: text.footnoteSize,
    paddingBlock: '2px',
    paddingInline: space[1.5],
    borderRadius: radius.small,
  },
  codePre: {
    margin: 0,
    padding: space[3],
    overflowX: 'auto',
    fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
    fontSize: '0.86em',
    lineHeight: 1.55,
    color: colors.label,
    whiteSpace: 'pre',
  },
  diffCard: {
    display: 'flex',
    flexDirection: 'column',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    overflow: 'hidden',
    backgroundColor: colors.elevatedBackground,
    width: '100%',
    minWidth: 0,
  },
  diffHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingBlock: space[2],
    paddingInline: space[3],
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    fontSize: text.footnoteSize,
    color: colors.secondaryLabel,
  },
  diffBody: {
    padding: space[3],
    fontSize: text.subheadlineSize,
    lineHeight: 1.6,
    color: colors.label,
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
  },
  diffMono: {
    fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
    fontSize: '0.86em',
  },
  diffRemovedInline: {
    backgroundColor: `color-mix(in oklab, ${colors.destructive} 18%, transparent)`,
    color: colors.destructive,
    textDecoration: 'line-through',
    borderRadius: '3px',
    paddingInline: '2px',
  },
  diffAddedInline: {
    backgroundColor: `color-mix(in oklab, ${colors.success} 18%, transparent)`,
    color: colors.success,
    borderRadius: '3px',
    paddingInline: '2px',
  },
  diffLineList: {
    display: 'flex',
    flexDirection: 'column',
    fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
    fontSize: '0.85em',
    lineHeight: 1.55,
    overflowX: 'auto',
  },
  diffLine: {
    display: 'flex',
    gap: space[2],
    paddingBlock: '1px',
    paddingInline: space[3],
    whiteSpace: 'pre',
  },
  diffLineRemoved: {
    backgroundColor: `color-mix(in oklab, ${colors.destructive} 12%, transparent)`,
    color: colors.destructive,
  },
  diffLineAdded: {
    backgroundColor: `color-mix(in oklab, ${colors.success} 12%, transparent)`,
    color: colors.success,
  },
  diffGutter: {
    userSelect: 'none',
    opacity: 0.7,
    width: '12px',
    flexShrink: 0,
  },
  diffLegend: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[3],
    fontSize: text.footnoteSize,
  },
  link: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '3px',
    color: colors.accent,
    textDecoration: { default: 'none', ':hover': 'underline' },
    fontWeight: 500,
    cursor: 'pointer',
  },
  imageFigure: {
    margin: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    minWidth: 0,
    maxWidth: '100%',
  },
  imageFrameButton: {
    display: 'block',
    width: '100%',
    maxWidth: '100%',
    padding: 0,
    margin: 0,
    borderWidth: 0,
    backgroundColor: `color-mix(in oklab, ${colors.label} 4%, transparent)`,
    cornerShape: corner.shape,
    overflow: 'hidden',
    textAlign: 'start',
    cursor: 'zoom-in',
    transitionProperty: 'box-shadow, border-color, opacity',
    transitionDuration: '120ms',
  },
  imageFrameInteractive: {
    cursor: 'pointer',
  },
  imageFrameInSelection: {
    cursor: 'default',
  },
  imageElement: {
    display: 'block',
    width: '100%',
    maxWidth: '100%',
    height: 'auto',
  },
  imageAspectElement: {
    height: '100%',
  },
  imageFallback: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '44px',
    paddingBlock: space[2],
    paddingInline: space[3],
    cornerShape: corner.shape,
    backgroundColor: colors.wellBackground,
    boxShadow: shadow.inset,
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
  },
  imageFallbackInteractive: {
    borderWidth: 0,
    cursor: 'pointer',
    textAlign: 'start',
    fontFamily: 'inherit',
  },
  imageFallbackGlyph: {
    width: '15px',
    height: '15px',
    flexShrink: 0,
    color: colors.tertiaryLabel,
  },
  imageFallbackText: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  imageCaption: {
    margin: 0,
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
  },
  carouselRoot: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    width: '100%',
    minWidth: 0,
  },
  carouselHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    minWidth: 0,
  },
  carouselHeaderEndOnly: {
    justifyContent: 'flex-end',
  },
  carouselHeadingGroup: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    minWidth: 0,
  },
  carouselTitle: {
    margin: 0,
    color: colors.label,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 600,
  },
  carouselSubtitle: {
    margin: 0,
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
  },
  carouselNav: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    flexShrink: 0,
  },
  carouselTrack: {
    display: 'flex',
    flexDirection: 'row',
    overflowX: 'auto',
    overscrollBehaviorX: 'contain',
    scrollSnapType: 'x mandatory',
    scrollbarWidth: 'none',
    paddingBlock: '2px',
    minWidth: 0,
    width: '100%',
    '::-webkit-scrollbar': {
      display: 'none',
    },
  },
  carouselSlide: {
    flexShrink: 0,
    scrollSnapAlign: 'start',
    minWidth: 0,
  },
  refChip: {
    marginInline: '0.08em',
    display: 'inline-flex',
    maxWidth: '100%',
    alignItems: 'center',
    gap: '0.35em',
    borderRadius: radius.small,
    cornerShape: corner.shape,
    borderWidth: 0,
    paddingInline: '0.45em',
    paddingBlock: '1px',
    verticalAlign: '-0.12em',
    fontFamily: 'inherit',
    fontSize: '0.92em',
    lineHeight: '1.55',
    fontWeight: 500,
    color: {
      default: 'hsl(200 72% 34%)',
      ':is(.dark, .dark *)': 'hsl(200 69% 70%)',
    },
    backgroundColor: 'color-mix(in srgb, currentColor 12%, transparent)',
    textDecoration: 'none',
    transitionProperty: 'background-color, color, opacity',
    transitionDuration: '120ms',
  },
  refChipInteractive: {
    cursor: 'pointer',
    backgroundColor: {
      default: 'color-mix(in srgb, currentColor 12%, transparent)',
      ':hover': 'color-mix(in srgb, currentColor 18%, transparent)',
    },
  },
  refChipInert: {
    cursor: 'default',
    color: colors.secondaryLabel,
    backgroundColor: `color-mix(in oklab, ${colors.label} 6%, transparent)`,
  },
  refChipGlyph: {
    width: '0.95em',
    height: '0.95em',
    flexShrink: 0,
    alignSelf: 'center',
  },
  refChipText: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
});

type DiffOp = { kind: 'same' | 'removed' | 'added'; value: string };

function computeLcsDiff(a: readonly string[], b: readonly string[]): DiffOp[] {
  const m = a.length;
  const n = b.length;
  // Cap DP matrix size for untrusted model strings; fall back to replace.
  if (m * n > 40_000) {
    const out: DiffOp[] = [];
    if (m) out.push({ kind: 'removed', value: a.join('') });
    if (n) out.push({ kind: 'added', value: b.join('') });
    return out;
  }
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      ops.push({ kind: 'same', value: a[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ kind: 'removed', value: a[i] });
      i += 1;
    } else {
      ops.push({ kind: 'added', value: b[j] });
      j += 1;
    }
  }
  while (i < m) ops.push({ kind: 'removed', value: a[i++] });
  while (j < n) ops.push({ kind: 'added', value: b[j++] });
  return ops;
}

export function GenuiCodeBlock({ code, language, title, children }: GenuiProps) {
  const [copied, setCopied] = useState(false);
  const textContent =
    typeof code === 'string'
      ? code
      : typeof children === 'string'
        ? children
        : Array.isArray(children)
          ? children.map((c) => (typeof c === 'string' ? c : '')).join('')
          : '';
  const lang = str(language);
  const headerText = str(title) || lang;

  const handleCopy = () => {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return;
    void navigator.clipboard.writeText(textContent).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div {...stylex.props(styles.codeCard)} data-genui-codeblock={lang || undefined}>
      {headerText ? (
        <div {...stylex.props(styles.codeHeader)}>
          <span>{headerText}</span>
          <button type="button" {...stylex.props(styles.codeCopyBtn)} onClick={handleCopy}>
            {copied ? <Check size={12} aria-hidden /> : <Copy size={12} aria-hidden />}
            <span>{copied ? 'Copied' : 'Copy'}</span>
          </button>
        </div>
      ) : null}
      <pre {...stylex.props(styles.codePre)}>
        <code>{textContent}</code>
      </pre>
    </div>
  );
}

export function GenuiDiff({ before, after, title, mode, mono }: GenuiProps) {
  const left = str(before);
  const right = str(after);
  const titleText = str(title);
  const isLines = mode === 'lines' || left.includes('\n') || right.includes('\n');
  const isMono = Boolean(mono) || isLines;

  const lineOps = isLines ? computeLcsDiff(left.split('\n'), right.split('\n')) : null;
  const wordOps = !isLines
    ? computeLcsDiff(left.split(/(\s+)/).filter(Boolean), right.split(/(\s+)/).filter(Boolean))
    : null;

  return (
    <div {...stylex.props(styles.diffCard)} data-genui-diff={isLines ? 'lines' : 'inline'}>
      {titleText ? (
        <div {...stylex.props(styles.diffHeader)}>
          <span>{titleText}</span>
          <span {...stylex.props(styles.diffLegend)}>
            <span {...stylex.props(styles.diffRemovedInline)}>Removed</span>
            <span {...stylex.props(styles.diffAddedInline)}>Added</span>
          </span>
        </div>
      ) : null}
      {lineOps ? (
        <div {...stylex.props(styles.diffLineList)}>
          {lineOps.map((op, idx) => (
            <div
              key={idx}
              {...stylex.props(
                styles.diffLine,
                op.kind === 'removed' && styles.diffLineRemoved,
                op.kind === 'added' && styles.diffLineAdded
              )}
            >
              <span {...stylex.props(styles.diffGutter)}>
                {op.kind === 'removed' ? '−' : op.kind === 'added' ? '+' : ' '}
              </span>
              <span>{op.value}</span>
            </div>
          ))}
        </div>
      ) : (
        <div {...stylex.props(styles.diffBody, isMono && styles.diffMono)}>
          {wordOps?.map((op, idx) =>
            op.kind === 'same' ? (
              <span key={idx}>{op.value}</span>
            ) : (
              <span
                key={idx}
                {...stylex.props(
                  op.kind === 'removed' ? styles.diffRemovedInline : styles.diffAddedInline
                )}
              >
                {op.value}
              </span>
            )
          )}
        </div>
      )}
    </div>
  );
}

export function GenuiLink({ href, children }: GenuiProps) {
  const raw = str(href).trim();
  const safeHref = SAFE_LINK_PROTOCOL.test(raw) ? raw : undefined;
  const label = children ?? raw;
  if (!safeHref) return <span>{label}</span>;
  return (
    <a href={safeHref} target="_blank" rel="noopener noreferrer" {...stylex.props(styles.link)}>
      <span>{label}</span>
      <ExternalLink size={12} aria-hidden />
    </a>
  );
}

type GenuiImageOutcome = { width: number; height: number } | 'failed';

const genuiImageOutcomes = new Map<string, GenuiImageOutcome>();
const GENUI_IMAGE_OUTCOME_LIMIT = 500;

function rememberGenuiImageOutcome(src: string, outcome: GenuiImageOutcome): void {
  genuiImageOutcomes.delete(src);
  genuiImageOutcomes.set(src, outcome);
  if (genuiImageOutcomes.size > GENUI_IMAGE_OUTCOME_LIMIT) {
    const oldest = genuiImageOutcomes.keys().next().value;
    if (oldest !== undefined) genuiImageOutcomes.delete(oldest);
  }
}

export function isSafeGenuiImageSrc(rawSrc: string, readonly: boolean): boolean {
  if (!rawSrc || hasControlChar(rawSrc)) return false;
  if (readonly) return READONLY_INLINE_IMAGE_PATTERN.test(rawSrc);
  if (SAFE_DATA_IMAGE_PATTERN.test(rawSrc)) return true;
  if (/^blob:/i.test(rawSrc)) return true;
  if (/^\/(?!\/)[^\s]*$/.test(rawSrc)) return true;
  try {
    const parsed = new URL(rawSrc);
    if (parsed.protocol === 'https:') return true;
    if (parsed.protocol === 'http:') {
      return (
        parsed.hostname === 'localhost' ||
        parsed.hostname === '127.0.0.1' ||
        parsed.hostname === '[::1]' ||
        parsed.hostname === '::1'
      );
    }
    return false;
  } catch {
    return false;
  }
}

function parseAspectRatio(value: unknown): string | number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.max(0.2, Math.min(5, value));
  }
  if (typeof value !== 'string') return undefined;
  const ratioMatch = /^\s*(\d+(?:\.\d+)?)\s*[/:\u2236]\s*(\d+(?:\.\d+)?)\s*$/.exec(value);
  if (ratioMatch) {
    const w = Number(ratioMatch[1]);
    const h = Number(ratioMatch[2]);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      const ratio = w / h;
      if (ratio < 0.2 || ratio > 5) return Math.max(0.2, Math.min(5, ratio));
      return `${w} / ${h}`;
    }
    return undefined;
  }
  const numMatch = /^\s*(\d+(?:\.\d+)?)\s*$/.exec(value);
  if (numMatch) {
    const parsed = Number(numMatch[1]);
    if (Number.isFinite(parsed) && parsed > 0) return Math.max(0.2, Math.min(5, parsed));
  }
  return undefined;
}

export function GenuiImage(props: GenuiProps) {
  const {
    src,
    alt,
    caption,
    aspectRatio,
    fit,
    width,
    height,
    maxHeight,
    radius: rawRadius,
    border,
    onClick,
    span,
  } = props;
  const { t } = useTranslation();
  const readonly = useContext(SessionReadonlyContext) !== null;
  const resources = useContext(MarkdownFileResourcesContext);
  const prRemoteImage = useContext(PrRemoteImageContext);
  const inMessageSelection = useContext(MessageSelectionContext) !== null;
  const anchorRef = useRef<HTMLElement | null>(null);

  const rawSrc = str(src).trim();
  const altText = str(alt).trim();
  const captionText = str(caption).trim();
  const customOnClick = typeof onClick === 'function' ? (onClick as () => void) : undefined;
  const spanStyle = gridSpanStyle(span);
  const resolvedAspect = parseAspectRatio(aspectRatio);
  const resolvedWidth = safeLength(width);
  const resolvedHeight = safeLength(height);
  const resolvedMaxHeight =
    safeLength(maxHeight) ??
    (resolvedAspect === undefined && resolvedHeight === undefined ? '32rem' : undefined);
  const resolvedFit: CSSProperties['objectFit'] =
    fit === 'cover' || fit === 'contain'
      ? fit
      : resolvedAspect !== undefined || resolvedHeight !== undefined
        ? 'cover'
        : 'contain';
  const resolvedRadius = resolveSurfaceRadius(rawRadius);
  const resolvedBorder = resolveSurfaceBorder(border);

  const [outcome, setOutcome] = useState<GenuiImageOutcome | undefined>(() =>
    rawSrc ? genuiImageOutcomes.get(rawSrc) : undefined
  );
  const [viewerOpen, setViewerOpen] = useState(false);

  useEffect(() => {
    setViewerOpen(false);
    setOutcome(rawSrc ? genuiImageOutcomes.get(rawSrc) : undefined);
  }, [rawSrc]);

  const fileName = useMemo(
    () => (rawSrc ? resolveImageFileNameFromSrc(rawSrc) : undefined),
    [rawSrc]
  );
  const viewerImages = useMemo(
    () => (rawSrc ? [{ key: rawSrc, src: rawSrc, fileName }] : []),
    [rawSrc, fileName]
  );
  const handleCloseViewer = useCallback(() => setViewerOpen(false), []);

  const handleContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      if (!rawSrc || outcome === 'failed' || inMessageSelection) return;
      if (readonly) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (!getImagePreviewExportBridge()) return;
      event.preventDefault();
      event.stopPropagation();
      void runImagePreviewContextMenu({
        src: rawSrc,
        fileName,
        items: [
          { action: 'copy', label: t('sessions.imagePreview.copy', 'Copy Image') },
          { action: 'save', label: t('sessions.imagePreview.save', 'Save Image As…') },
        ],
      })
        .then((res) => {
          if (res.kind === 'copied') {
            toast.success(t('sessions.imagePreview.copied', 'Image copied'));
          } else if (res.kind === 'saved') {
            toast.success(t('sessions.imagePreview.saved', 'Image saved'));
          } else if (res.kind === 'copy-failed') {
            toast.error(t('sessions.imagePreview.copyFailed', 'Could not copy the image'), {
              description: res.error,
            });
          } else if (res.kind === 'save-failed') {
            toast.error(t('sessions.imagePreview.saveFailed', 'Could not save the image'), {
              description: res.error,
            });
          }
        })
        .catch(console.error);
    },
    [fileName, inMessageSelection, outcome, rawSrc, readonly, t]
  );

  const figureStyle: CSSProperties | undefined =
    spanStyle || resolvedWidth !== undefined ? { ...spanStyle, width: resolvedWidth } : undefined;

  // Live Markdown file preview context resolves relative workspace paths via its provider.
  if (!readonly && resources && rawSrc && resolveMarkdownImagePath(resources.documentPath, rawSrc) !== null) {
    return (
      <figure
        {...stylex.props(styles.imageFigure, spanStyle && styles.gridSpan)}
        style={figureStyle}
      >
        {customOnClick ? (
          <button
            type="button"
            data-genui-image=""
            {...stylex.props(styles.imageFrameButton, styles.imageFrameInteractive)}
            style={{ borderRadius: resolvedRadius, border: resolvedBorder }}
            onClick={() => customOnClick()}
          >
            <MarkdownFileImage src={rawSrc} alt={altText || undefined} insideLink />
          </button>
        ) : (
          <MarkdownFileImage src={rawSrc} alt={altText || undefined} />
        )}
        {captionText ? <figcaption {...stylex.props(styles.imageCaption)}>{captionText}</figcaption> : null}
      </figure>
    );
  }

  // Electron PR review Markdown isolates remote https images inside PrRemoteImage.
  if (
    !readonly &&
    prRemoteImage &&
    typeof window !== 'undefined' &&
    window.__LODY_ELECTRON__ === true &&
    /^https:\/\//i.test(rawSrc)
  ) {
    return (
      <figure
        {...stylex.props(styles.imageFigure, spanStyle && styles.gridSpan)}
        style={figureStyle}
      >
        <PrRemoteImage key={rawSrc} src={rawSrc} alt={altText || undefined} />
        {captionText ? <figcaption {...stylex.props(styles.imageCaption)}>{captionText}</figcaption> : null}
      </figure>
    );
  }

  const allowed = isSafeGenuiImageSrc(rawSrc, readonly);
  const failed = !allowed || outcome === 'failed';
  const fallbackLabel = altText || t('sessions.genui.image', 'Image');

  if (failed) {
    const FallbackGlyph = outcome === 'failed' ? ImageOff : ImageIcon;
    const fallbackStyle: CSSProperties = {
      borderRadius: resolvedRadius,
      border: resolvedBorder,
      aspectRatio: resolvedAspect,
      height: resolvedHeight,
    };
    return (
      <figure
        {...stylex.props(styles.imageFigure, spanStyle && styles.gridSpan)}
        style={figureStyle}
      >
        {customOnClick ? (
          <button
            type="button"
            data-genui-image=""
            data-genui-image-fallback=""
            aria-label={fallbackLabel}
            {...stylex.props(styles.imageFallback, styles.imageFallbackInteractive)}
            style={fallbackStyle}
            onClick={() => customOnClick()}
          >
            <FallbackGlyph aria-hidden="true" {...stylex.props(styles.imageFallbackGlyph)} />
            <span {...stylex.props(styles.imageFallbackText)}>{fallbackLabel}</span>
          </button>
        ) : (
          <div
            role="img"
            data-genui-image-fallback=""
            aria-label={fallbackLabel}
            {...stylex.props(styles.imageFallback)}
            style={fallbackStyle}
          >
            <FallbackGlyph aria-hidden="true" {...stylex.props(styles.imageFallbackGlyph)} />
            <span {...stylex.props(styles.imageFallbackText)}>{fallbackLabel}</span>
          </div>
        )}
        {captionText ? <figcaption {...stylex.props(styles.imageCaption)}>{captionText}</figcaption> : null}
      </figure>
    );
  }

  const frameStyle: CSSProperties = {
    borderRadius: resolvedRadius,
    border: resolvedBorder,
    aspectRatio: resolvedAspect,
    height: resolvedHeight,
    maxHeight: resolvedMaxHeight,
  };
  const imgStyle: CSSProperties = {
    objectFit: resolvedFit,
    maxHeight: resolvedMaxHeight,
  };
  const knownSize = outcome;

  return (
    <figure
      ref={(el) => {
        anchorRef.current = el;
      }}
      {...stylex.props(styles.imageFigure, spanStyle && styles.gridSpan)}
      style={figureStyle}
    >
      <button
        type="button"
        data-genui-image=""
        data-message-selection-pass={!customOnClick && inMessageSelection ? '' : undefined}
        aria-label={
          customOnClick
            ? altText || captionText || t('sessions.genui.image', 'Image')
            : altText
              ? `${altText} — ${t('sessions.imagePreview.zoom', 'Open image in full screen')}`
              : t('sessions.imagePreview.zoom', 'Open image in full screen')
        }
        {...stylex.props(
          styles.imageFrameButton,
          customOnClick && styles.imageFrameInteractive,
          !customOnClick && inMessageSelection && styles.imageFrameInSelection
        )}
        style={frameStyle}
        onClick={(event) => {
          if (customOnClick) {
            customOnClick();
            return;
          }
          if (inMessageSelection) return;
          event.stopPropagation();
          setViewerOpen(true);
        }}
        onContextMenu={handleContextMenu}
      >
        <img
          src={rawSrc}
          alt={altText}
          width={knownSize?.width}
          height={knownSize?.height}
          {...stylex.props(
            styles.imageElement,
            (resolvedAspect !== undefined || resolvedHeight !== undefined) &&
              styles.imageAspectElement
          )}
          style={imgStyle}
          onLoad={(event) => {
            const img = event.currentTarget;
            if (img.naturalWidth > 0 && img.naturalHeight > 0) {
              const size = { width: img.naturalWidth, height: img.naturalHeight };
              rememberGenuiImageOutcome(rawSrc, size);
              setOutcome(size);
            }
          }}
          onError={() => {
            rememberGenuiImageOutcome(rawSrc, 'failed');
            setOutcome('failed');
          }}
        />
      </button>
      {captionText ? <figcaption {...stylex.props(styles.imageCaption)}>{captionText}</figcaption> : null}
      {!customOnClick && viewerOpen ? (
        <Suspense fallback={null}>
          <LazyZoomableImageViewer
            open={viewerOpen}
            onClose={handleCloseViewer}
            images={viewerImages}
            index={0}
            portalAnchorRef={anchorRef}
            allowExport={!readonly}
          />
        </Suspense>
      ) : null}
    </figure>
  );
}

function collectCarouselSlides(input: ReactNode): ReactNode[] {
  const out: ReactNode[] = [];
  const visit = (node: ReactNode) => {
    if (node === null || node === undefined || typeof node === 'boolean') return;
    if (typeof node === 'string' && node.trim().length === 0) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (isValidElement<{ children?: ReactNode }>(node) && node.type === Fragment) {
      visit(node.props.children);
      return;
    }
    out.push(node);
  };
  visit(input);
  return out;
}

function resolveCarouselItemWidth(raw: unknown): { css: string; approxPx: number } {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const px = Math.max(80, Math.min(640, Math.round(raw)));
    return { css: `${px}px`, approxPx: px };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (SAFE_LENGTH.test(trimmed)) {
      const pxMatch = /^(\d+(?:\.\d+)?)(?:px)?$/.exec(trimmed);
      if (pxMatch) {
        const px = Math.max(80, Math.min(640, Math.round(Number(pxMatch[1]))));
        return { css: `${px}px`, approxPx: px };
      }
      return { css: trimmed, approxPx: 240 };
    }
  }
  return { css: '240px', approxPx: 240 };
}

export function GenuiCarousel({
  children,
  itemWidth,
  gap,
  title,
  subtitle,
  span,
}: GenuiProps) {
  const { t } = useTranslation();
  const slides = collectCarouselSlides(children);
  const titleText = str(title).trim();
  const subtitleText = str(subtitle).trim();
  const resolvedGap =
    typeof gap === 'number' && Number.isFinite(gap)
      ? Math.max(0, Math.min(48, Math.round(gap)))
      : 12;
  const { css: slideWidthCss, approxPx } = resolveCarouselItemWidth(itemWidth);
  const spanStyle = gridSpanStyle(span);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [canPrev, setCanPrev] = useState(false);
  const [canNext, setCanNext] = useState(slides.length > 1);

  const syncScrollBounds = useCallback(() => {
    const el = trackRef.current;
    if (!el) return;
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
    setCanPrev(el.scrollLeft > 2);
    setCanNext(maxScroll > 2 ? el.scrollLeft < maxScroll - 2 : false);
  }, []);

  useEffect(() => {
    const el = trackRef.current;
    if (!el) return undefined;
    syncScrollBounds();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(syncScrollBounds);
    ro.observe(el);
    return () => ro.disconnect();
  }, [slides.length, slideWidthCss, resolvedGap, syncScrollBounds]);

  const scrollByDirection = (dir: -1 | 1) => {
    const el = trackRef.current;
    if (!el || typeof el.scrollBy !== 'function') return;
    const firstSlide = el.firstElementChild as HTMLElement | null;
    const step = (firstSlide?.offsetWidth || approxPx) + resolvedGap;
    const prefersReduced =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollBy({ left: dir * step, behavior: prefersReduced ? 'auto' : 'smooth' });
  };

  const handleTrackKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      scrollByDirection(-1);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      scrollByDirection(1);
    }
  };

  if (slides.length === 0) return null;

  const hasHeading = Boolean(titleText || subtitleText);
  const showNav = slides.length > 1;

  return (
    <div
      role="region"
      aria-roledescription="carousel"
      aria-label={titleText || t('sessions.genui.carousel', 'Carousel')}
      data-genui-carousel=""
      {...stylex.props(styles.carouselRoot, spanStyle && styles.gridSpan)}
      style={spanStyle}
    >
      {hasHeading || showNav ? (
        <div
          {...stylex.props(styles.carouselHeader, !hasHeading && styles.carouselHeaderEndOnly)}
        >
          {hasHeading ? (
            <div {...stylex.props(styles.carouselHeadingGroup)}>
              {titleText ? <h4 {...stylex.props(styles.carouselTitle)}>{titleText}</h4> : null}
              {subtitleText ? (
                <p {...stylex.props(styles.carouselSubtitle)}>{subtitleText}</p>
              ) : null}
            </div>
          ) : null}
          {showNav ? (
            <div {...stylex.props(styles.carouselNav)}>
              <Button
                icon
                variant="ghost"
                size="mini"
                disabled={!canPrev}
                aria-label={t('sessions.genui.previousSlide', 'Previous item')}
                onClick={() => scrollByDirection(-1)}
              >
                <ChevronLeft size={14} aria-hidden="true" />
              </Button>
              <Button
                icon
                variant="ghost"
                size="mini"
                disabled={!canNext}
                aria-label={t('sessions.genui.nextSlide', 'Next item')}
                onClick={() => scrollByDirection(1)}
              >
                <ChevronRight size={14} aria-hidden="true" />
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
      <div
        ref={trackRef}
        tabIndex={showNav ? 0 : undefined}
        {...stylex.props(styles.carouselTrack)}
        style={{ gap: resolvedGap }}
        onScroll={syncScrollBounds}
        onKeyDown={showNav ? handleTrackKeyDown : undefined}
      >
        {slides.map((slide, index) => (
          <div
            key={isValidElement(slide) && slide.key !== null ? slide.key : index}
            data-genui-carousel-slide=""
            {...stylex.props(styles.carouselSlide)}
            style={{
              width: slideWidthCss,
              maxWidth: slideWidthCss === '100%' ? '100%' : '88%',
            }}
          >
            {slide}
          </div>
        ))}
      </div>
    </div>
  );
}

function extractPlainLabel(children: ReactNode): string {
  if (children === null || children === undefined || typeof children === 'boolean') return '';
  if (typeof children === 'string' || typeof children === 'number') return String(children);
  if (Array.isArray(children)) return children.map(extractPlainLabel).join('');
  if (isValidElement<{ children?: ReactNode }>(children)) {
    return extractPlainLabel(children.props.children);
  }
  return '';
}

function renderRefChip({
  icon: Icon,
  label,
  tooltip,
  dataAttrName,
  dataAttrValue,
  onClick,
}: {
  icon: ComponentType<ComponentPropsWithoutRef<'svg'>>;
  label: string;
  tooltip: string;
  dataAttrName: 'data-genui-file-ref' | 'data-genui-session-ref' | 'data-genui-today-ref';
  dataAttrValue: string;
  onClick: (() => void) | null;
}) {
  const dataProps = { [dataAttrName]: dataAttrValue };
  const content = (
    <>
      <Icon aria-hidden="true" {...stylex.props(styles.refChipGlyph)} />
      <span {...stylex.props(styles.refChipText)}>{label}</span>
    </>
  );
  if (!onClick) {
    return (
      <span {...dataProps} title={tooltip} {...stylex.props(styles.refChip, styles.refChipInert)}>
        {content}
      </span>
    );
  }
  return (
    <button
      type="button"
      {...dataProps}
      title={tooltip}
      {...stylex.props(styles.refChip, styles.refChipInteractive)}
      onClick={onClick}
    >
      {content}
    </button>
  );
}

export function GenuiFileRef(props: GenuiProps) {
  const readonly = useContext(SessionReadonlyContext) !== null;
  const capabilities = useContext(GenuiCapabilitiesContext);
  const rawPath = str(props.path ?? props.file).trim();
  const lineNum = positiveInt(props.line);
  const endLineNum = lineNum !== undefined ? positiveInt(props.endLine) : undefined;
  const lineOptions =
    lineNum !== undefined
      ? { line: lineNum, ...(endLineNum !== undefined ? { endLine: endLineNum } : {}) }
      : undefined;
  const resolvedTarget = resolveGenuiOpenFileTarget(rawPath, lineOptions);

  const cleanPath = rawPath.replace(/[/\\]+$/u, '');
  const baseName = cleanPath.split(/[/\\]/u).pop() || cleanPath || 'file';
  const lineSuffix =
    lineNum !== undefined && !EXISTING_LINE_SUFFIX_PATTERN.test(cleanPath)
      ? endLineNum !== undefined && endLineNum >= lineNum
        ? `:${lineNum}–${endLineNum}`
        : `:${lineNum}`
      : '';
  const customLabel = extractPlainLabel(props.children).trim() || str(props.label).trim();
  const displayLabel = customLabel || `${baseName}${lineSuffix}`;
  const openFile =
    !readonly && resolvedTarget !== null && typeof capabilities.openFile === 'function'
      ? (capabilities.openFile as (p: unknown, opts?: unknown) => void)
      : null;
  const Icon = CODE_FILE_EXT_PATTERN.test(cleanPath) ? FileCode2 : FileText;

  return renderRefChip({
    icon: Icon,
    label: displayLabel,
    tooltip: resolvedTarget ?? (rawPath || displayLabel),
    dataAttrName: 'data-genui-file-ref',
    dataAttrValue: resolvedTarget ?? rawPath,
    onClick: openFile ? () => openFile(rawPath, lineOptions) : null,
  });
}

export function GenuiSessionRef(props: GenuiProps) {
  const readonly = useContext(SessionReadonlyContext) !== null;
  const capabilities = useContext(GenuiCapabilitiesContext);
  const rawTarget = str(props.target ?? props.sessionId ?? props.id).trim();
  const parsedLink = rawTarget ? parseSessionLink(rawTarget) : null;
  const isValid = Boolean(
    rawTarget &&
      !hasControlChar(rawTarget) &&
      (parsedLink !== null || BARE_SESSION_ID_PATTERN.test(rawTarget))
  );
  const canonicalId = parsedLink?.sessionId ?? rawTarget;
  const customLabel = (extractPlainLabel(props.children).trim() || str(props.label).trim()).replace(
    /^@/u,
    ''
  );
  const displayLabel = customLabel || canonicalId || 'Session';
  const openSession =
    !readonly && isValid && typeof capabilities.openSession === 'function'
      ? (capabilities.openSession as (target: unknown) => void)
      : null;

  return renderRefChip({
    icon: MessagesSquare,
    label: displayLabel,
    tooltip: displayLabel,
    dataAttrName: 'data-genui-session-ref',
    dataAttrValue: canonicalId,
    onClick: openSession ? () => openSession(rawTarget) : null,
  });
}

export function GenuiTodayRef(props: GenuiProps) {
  const { t } = useTranslation();
  const readonly = useContext(SessionReadonlyContext) !== null;
  const capabilities = useContext(GenuiCapabilitiesContext);
  const rawTarget = str(props.target).trim();
  const rawDate = str(props.date).trim();
  const rawFocus = str(props.focus).trim();

  const parsedLink = rawTarget ? parseTodayLink(rawTarget) : null;
  const targetAsDate = rawTarget && !parsedLink ? parseTodayDate(rawTarget) : null;
  const targetAsFocus =
    rawTarget && !parsedLink && !targetAsDate ? parseTodayFocus(rawTarget) : null;

  const validTargetProp =
    !rawTarget || parsedLink !== null || targetAsDate !== null || targetAsFocus !== null;
  const validDateProp = !rawDate || parseTodayDate(rawDate) !== null;
  const validFocusProp = !rawFocus || parseTodayFocus(rawFocus) !== null;
  const isValid = validTargetProp && validDateProp && validFocusProp;

  const customLabel = extractPlainLabel(props.children).trim() || str(props.label).trim();
  const fallbackDate = parsedLink?.date ?? (rawDate || targetAsDate || '');
  const displayLabel = customLabel || fallbackDate || t('sessions.genui.today', 'Today');
  const attrValue = parsedLink?.date ?? (rawDate || rawTarget || 'today');

  const openToday =
    !readonly && isValid && typeof capabilities.openToday === 'function'
      ? (capabilities.openToday as (target?: unknown) => void)
      : null;

  const invokePayload =
    rawTarget && !rawDate && !rawFocus
      ? rawTarget
      : rawDate || rawFocus
        ? {
            ...(rawDate ? { date: rawDate } : targetAsDate ? { date: targetAsDate } : {}),
            ...(rawFocus ? { focus: rawFocus } : targetAsFocus ? { focus: targetAsFocus } : {}),
          }
        : undefined;

  return renderRefChip({
    icon: NotebookPen,
    label: displayLabel,
    tooltip: displayLabel,
    dataAttrName: 'data-genui-today-ref',
    dataAttrValue: attrValue,
    onClick: openToday ? () => openToday(invokePayload) : null,
  });
}
