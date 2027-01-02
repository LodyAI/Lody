/**
 * Grounded external citation/entity cards and @lody/ui micro-primitives for GenUI:
 * - `Citation`: Inline grounded source pill (`[1 · domain]`), usable both inside
 *   `genui` fences and inline in Markdown prose / GFM tables.
 * - `SourceCard`: Grounded external source or entity card whose displayed host
 *   domain is derived directly from `href` (preventing domain-label spoofing)
 *   and whose thumbnail respects `isSafeGenuiImageSrc` + `SessionReadonlyContext`.
 * - `Kbd`: Hardware keycap / key chord (`@lody/ui` `Kbd` / `KbdGroup`), also inline.
 * - `Avatar` & `AvatarGroup`: Entity/person/bot avatars with safe image guarding
 *   and deterministic initials fallback (`@lody/ui` `Avatar`), `Avatar` also inline.
 * - `Tooltip` & `Popover`: Floating detail chips and panels (`@lody/ui` Base UI
 *   overlays with `useSafeAreaCollisionPadding`).
 */
import * as stylex from '@stylexjs/stylex';
import {
  Avatar,
  Badge,
  Button,
  Kbd,
  KbdGroup,
  Popover,
  Tooltip,
  type AvatarShape,
  type AvatarSize,
  type BadgeTone,
  type ButtonSize,
  type ButtonVariant,
  type KbdSize,
} from '@lody/ui';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { ArrowUpRight, Globe } from 'lucide-react';
import {
  Fragment,
  isValidElement,
  useContext,
  useState,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
} from 'react';
import { useSafeAreaCollisionPadding } from '@/hooks/use-safe-area-insets';
import { SessionReadonlyContext } from '../session-readonly-context';
import type { GenuiProps } from './genui-catalog';
import { isSafeGenuiImageSrc } from './genui-content';

const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
const num = (v: unknown, fallback = 0): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : fallback;
const SAFE_LENGTH =
  /^(?:auto|fit-content|min-content|max-content|0|-?\d+(?:\.\d+)?(?:px|%|em|rem|ch|vh|vw))$/;

function safeDimension(value: unknown): string | number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.round(value);
  if (typeof value === 'string' && SAFE_LENGTH.test(value.trim())) return value.trim();
  return undefined;
}

function gridSpanStyle(span: unknown): CSSProperties | undefined {
  if (typeof span === 'number' && Number.isFinite(span) && span > 1) {
    return { '--genui-span': Math.round(span) } as CSSProperties;
  }
  return undefined;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

export interface ParsedSafeHttpUrl {
  readonly href: string;
  readonly host: string;
  readonly cleanDomain: string;
}

/**
 * Strictly parse an external `http:` or `https:` URL, rejecting control characters,
 * embedded credentials (`user:pass@host`), non-HTTP schemes (`javascript:`, `data:`),
 * and empty hosts. Returns the exact `host` so a card's domain badge cannot be spoofed.
 */
export function parseSafeExternalHttpUrl(raw: unknown): ParsedSafeHttpUrl | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || hasControlChar(trimmed) || !/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password || !parsed.host) return null;
    return {
      href: parsed.toString(),
      host: parsed.host,
      cleanDomain: parsed.host.replace(/^www\./i, ''),
    };
  } catch {
    return null;
  }
}

function extractPlainText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractPlainText).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractPlainText(node.props.children);
  }
  return '';
}

function unwrapSingleFragment(node: ReactNode): ReactNode {
  if (Array.isArray(node) && node.length === 1) return unwrapSingleFragment(node[0]);
  if (isValidElement<{ children?: ReactNode }>(node) && node.type === Fragment) {
    return unwrapSingleFragment(node.props.children);
  }
  return node;
}

/**
 * Derive 1–2 initials from an entity or person name:
 * - `"Ada Lovelace"` → `"AL"`
 * - `"@code-reviewer"` → `"CR"`
 * - `"林晓"` → `"林"`
 */
export function deriveAvatarInitials(rawName: string): string {
  const cleaned = rawName.trim().replace(/^@+/u, '');
  if (!cleaned) return '?';
  const words = cleaned.split(/[\s._-]+/u).filter(Boolean);
  const firstChars = Array.from(words[0] ?? cleaned);
  const first = firstChars[0] ?? '?';
  // Single CJK / non-ASCII ideograph stands alone cleanly at 1 character.
  if (first.charCodeAt(0) > 0x2e7f) return first;
  if (words.length >= 2) {
    const second = Array.from(words[1])[0] ?? '';
    if (second && second.charCodeAt(0) <= 0x2e7f) {
      return `${first}${second}`.toUpperCase();
    }
  }
  const secondInWord = firstChars[1] ?? '';
  return secondInWord && secondInWord.charCodeAt(0) <= 0x2e7f
    ? `${first}${secondInWord}`.toUpperCase()
    : first.toUpperCase();
}

export function splitKbdKeys(keysProp: unknown, childrenText: string): string[] {
  if (Array.isArray(keysProp)) {
    return keysProp
      .map((item) => (typeof item === 'string' || typeof item === 'number' ? String(item).trim() : ''))
      .filter(Boolean);
  }
  const raw = (typeof keysProp === 'string' ? keysProp : childrenText).trim();
  if (!raw) return [];
  if (raw === '+') return ['+'];
  if (raw.includes('+')) {
    return raw
      .split('+')
      .map((part) => part.trim())
      .filter(Boolean);
  }
  const spaceParts = raw.split(/\s+/u).filter(Boolean);
  if (spaceParts.length > 1 && spaceParts.every((p) => p.length <= 6)) {
    return spaceParts;
  }
  return [raw];
}

const DARK_SCOPE =
  ':where(.dark, .dark *, .dark-scope, .dark-scope *):not(:where(.light-scope, .light-scope *))';

const styles = stylex.create({
  gridSpan: {
    gridColumn: {
      default: 'span var(--genui-span, 1)',
      '@container genui-grid (max-width: 420px)': 'span 1',
    },
  },

  /* Citation inline chip */
  citationChip: {
    boxSizing: 'border-box',
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    maxWidth: '240px',
    height: '20px',
    paddingInline: '6px',
    marginInline: '1px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: `color-mix(in oklab, ${colors.label} 13%, transparent)`,
    backgroundColor: `color-mix(in oklab, ${colors.label} 5%, transparent)`,
    color: colors.secondaryLabel,
    fontSize: '11px',
    lineHeight: 1,
    fontWeight: 500,
    textDecoration: 'none',
    verticalAlign: '-0.12em',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
  },
  citationInteractive: {
    cursor: 'pointer',
    transitionProperty: 'background-color, border-color, color',
    transitionDuration: '120ms',
    '@media (hover: hover)': {
      ':hover': {
        backgroundColor: `color-mix(in oklab, ${colors.accent} 11%, transparent)`,
        borderColor: `color-mix(in oklab, ${colors.accent} 38%, transparent)`,
        color: colors.label,
      },
    },
    ':focus-visible': {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.accent,
      outlineOffset: '1px',
    },
  },
  citationIndex: {
    fontWeight: 700,
    color: colors.accent,
    fontVariantNumeric: 'tabular-nums',
    flexShrink: 0,
  },
  citationLabel: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  citationArrow: {
    flexShrink: 0,
    opacity: 0.7,
  },

  /* SourceCard */
  sourceCard: {
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'row',
    alignItems: 'stretch',
    justifyContent: 'space-between',
    gap: space[3],
    padding: space[3],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.elevatedBackground,
    color: colors.label,
    textDecoration: 'none',
    textAlign: 'start',
    width: '100%',
    minWidth: 0,
  },
  sourceCardInteractive: {
    cursor: 'pointer',
    fontFamily: 'inherit',
    transitionProperty: 'border-color, background-color',
    transitionDuration: '120ms',
    '@media (hover: hover)': {
      ':hover': {
        borderColor: `color-mix(in oklab, ${colors.label} 26%, transparent)`,
        backgroundColor: `color-mix(in oklab, ${colors.label} 2%, ${colors.elevatedBackground})`,
      },
    },
    ':focus-visible': {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.accent,
      outlineOffset: '1px',
    },
  },
  sourceBody: {
    display: 'flex',
    flexDirection: 'column',
    justifyContent: 'space-between',
    gap: space[1.5],
    flex: 1,
    minWidth: 0,
  },
  sourceDomainRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '6px',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
    minWidth: 0,
  },
  sourceIndexPill: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: '18px',
    height: '16px',
    paddingInline: '4px',
    borderRadius: radius.mini,
    backgroundColor: `color-mix(in oklab, ${colors.accent} 13%, transparent)`,
    color: colors.accent,
    fontSize: '10px',
    fontWeight: 700,
    fontVariantNumeric: 'tabular-nums',
    flexShrink: 0,
  },
  sourceDomainName: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    fontWeight: 500,
    color: colors.secondaryLabel,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  sourceMetaDot: {
    opacity: 0.55,
  },
  sourceTitleRow: {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: space[1.5],
    minWidth: 0,
  },
  sourceTitle: {
    margin: 0,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 600,
    color: colors.label,
    display: '-webkit-box',
    WebkitLineClamp: 2,
    WebkitBoxOrient: 'vertical',
    overflow: 'hidden',
  },
  sourceSnippet: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    display: '-webkit-box',
    WebkitLineClamp: 2,
    WebkitBoxOrient: 'vertical',
    overflow: 'hidden',
  },
  sourceThumbFrame: {
    position: 'relative',
    width: '68px',
    height: '68px',
    borderRadius: radius.small,
    cornerShape: corner.shape,
    overflow: 'hidden',
    flexShrink: 0,
    alignSelf: 'center',
    backgroundColor: `color-mix(in oklab, ${colors.label} 5%, transparent)`,
    outlineWidth: '1px',
    outlineStyle: 'solid',
    outlineOffset: '-1px',
    outlineColor: {
      default: 'oklch(0 0 0 / 0.1)',
      [DARK_SCOPE]: 'oklch(1 0 0 / 0.1)',
    },
  },
  sourceThumbImg: {
    width: '100%',
    height: '100%',
    objectFit: 'cover',
    display: 'block',
  },

  /* AvatarGroup */
  avatarGroup: {
    display: 'inline-flex',
    alignItems: 'center',
  },
  avatarGroupItem: {
    position: 'relative',
    display: 'inline-flex',
    boxShadow: `0 0 0 2px ${colors.background}`,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
  },
  avatarGroupOverlapCompact: {
    marginInlineStart: '-4px',
  },
  avatarGroupOverlapWide: {
    marginInlineStart: '-6px',
  },
  avatarInline: {
    verticalAlign: 'middle',
  },

  /* Tooltip & Popover wrappers */
  tooltipTextTrigger: {
    display: 'inline-flex',
    alignItems: 'center',
    borderBottomWidth: '1px',
    borderBottomStyle: 'dotted',
    borderBottomColor: `color-mix(in oklab, ${colors.secondaryLabel} 65%, transparent)`,
    cursor: 'help',
    ':focus-visible': {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.accent,
      outlineOffset: '2px',
      borderRadius: '2px',
    },
  },
  tooltipNodeTrigger: {
    display: 'inline-flex',
    alignItems: 'center',
    ':focus-visible': {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.accent,
      outlineOffset: '2px',
      borderRadius: radius.small,
    },
  },
  popoverCustomTrigger: {
    display: 'inline-flex',
    alignItems: 'center',
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    cursor: 'pointer',
    fontFamily: 'inherit',
    borderRadius: radius.small,
    ':focus-visible': {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.accent,
      outlineOffset: '2px',
    },
  },
  popoverBody: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    minWidth: 0,
  },
});

export function GenuiCitation(props: GenuiProps) {
  const { href, url, index, label, title, children } = props;
  const collisionPadding = useSafeAreaCollisionPadding();
  const parsedUrl = parseSafeExternalHttpUrl(href ?? url);
  const idxText =
    typeof index === 'number' || typeof index === 'string' ? String(index).trim() : '';
  const childText = extractPlainText(children).trim();
  const explicitLabel = str(label).trim() || childText;
  const displayLabel = explicitLabel || parsedUrl?.cleanDomain || '';
  const tooltipTitle = str(title).trim();

  if (!idxText && !displayLabel) return null;

  const inner = (
    <>
      {idxText ? <span {...stylex.props(styles.citationIndex)}>{idxText}</span> : null}
      {displayLabel ? <span {...stylex.props(styles.citationLabel)}>{displayLabel}</span> : null}
      {parsedUrl ? (
        <ArrowUpRight size={10} aria-hidden="true" {...stylex.props(styles.citationArrow)} />
      ) : null}
    </>
  );

  const chip = parsedUrl ? (
    <a
      href={parsedUrl.href}
      target="_blank"
      rel="noopener noreferrer"
      data-genui-citation={parsedUrl.cleanDomain}
      title={tooltipTitle ? undefined : parsedUrl.href}
      {...stylex.props(styles.citationChip, styles.citationInteractive)}
    >
      {inner}
    </a>
  ) : (
    <span
      data-genui-citation="inert"
      title={tooltipTitle || undefined}
      {...stylex.props(styles.citationChip)}
    >
      {inner}
    </span>
  );

  if (!tooltipTitle) return chip;
  return (
    <Tooltip.Provider delay={200}>
      <Tooltip.Root>
        <Tooltip.Trigger render={chip} />
        <Tooltip.Content side="top" collisionPadding={collisionPadding}>
          {tooltipTitle}
        </Tooltip.Content>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}

export function GenuiSourceCard(props: GenuiProps) {
  const {
    title,
    href,
    url,
    source,
    snippet,
    description,
    image,
    index,
    meta,
    publishedAt,
    badge,
    tone,
    onClick,
    span,
  } = props;
  const readonly = useContext(SessionReadonlyContext) !== null;
  const spanStyle = gridSpanStyle(span);
  const parsedUrl = parseSafeExternalHttpUrl(href ?? url);
  const titleText = str(title).trim() || parsedUrl?.cleanDomain || 'Source';
  const snippetText = str(snippet ?? description).trim();
  const idxText =
    typeof index === 'number' || typeof index === 'string' ? String(index).trim() : '';
  const metaText = str(meta ?? publishedAt).trim();
  const badgeText = str(badge).trim();
  const rawSourceLabel = str(source).trim();
  // Anti-spoofing: whenever a live link exists, its real parsed domain leads.
  const domainDisplay = parsedUrl
    ? rawSourceLabel && rawSourceLabel.toLowerCase() !== parsedUrl.cleanDomain.toLowerCase()
      ? `${parsedUrl.cleanDomain} · ${rawSourceLabel}`
      : parsedUrl.cleanDomain
    : rawSourceLabel;

  const rawImg = str(image).trim();
  const [imgFailed, setImgFailed] = useState(false);
  const showImage = Boolean(rawImg && !imgFailed && isSafeGenuiImageSrc(rawImg, readonly));
  const customClick = typeof onClick === 'function' ? (onClick as () => void) : null;
  const badgeTone: BadgeTone =
    tone === 'success' || tone === 'warning' || tone === 'danger' || tone === 'running'
      ? tone
      : tone === 'accent'
        ? 'running'
        : tone === 'destructive'
          ? 'danger'
          : 'neutral';

  const cardInner = (
    <>
      <div {...stylex.props(styles.sourceBody)}>
        {idxText || domainDisplay || metaText || badgeText ? (
          <div {...stylex.props(styles.sourceDomainRow)}>
            {idxText ? <span {...stylex.props(styles.sourceIndexPill)}>{idxText}</span> : null}
            {domainDisplay ? (
              <span {...stylex.props(styles.sourceDomainName)}>
                <Globe size={11} aria-hidden="true" />
                <span>{domainDisplay}</span>
              </span>
            ) : null}
            {metaText ? (
              <>
                {domainDisplay ? (
                  <span aria-hidden="true" {...stylex.props(styles.sourceMetaDot)}>
                    ·
                  </span>
                ) : null}
                <span>{metaText}</span>
              </>
            ) : null}
            {badgeText ? <Badge tone={badgeTone}>{badgeText}</Badge> : null}
          </div>
        ) : null}

        <div {...stylex.props(styles.sourceTitleRow)}>
          <h5 {...stylex.props(styles.sourceTitle)}>{titleText}</h5>
          {parsedUrl && !customClick ? (
            <ArrowUpRight size={14} aria-hidden="true" {...stylex.props(styles.citationArrow)} />
          ) : null}
        </div>

        {snippetText ? <p {...stylex.props(styles.sourceSnippet)}>{snippetText}</p> : null}
      </div>

      {showImage ? (
        <div {...stylex.props(styles.sourceThumbFrame)}>
          <img
            src={rawImg}
            alt=""
            {...stylex.props(styles.sourceThumbImg)}
            onError={() => setImgFailed(true)}
          />
        </div>
      ) : null}
    </>
  );

  const cardSx = stylex.props(
    styles.sourceCard,
    (parsedUrl !== null || customClick !== null) && styles.sourceCardInteractive,
    spanStyle && styles.gridSpan
  );

  if (customClick) {
    return (
      <button
        type="button"
        data-genui-source-card={parsedUrl?.cleanDomain ?? 'action'}
        {...cardSx}
        style={spanStyle}
        onClick={() => customClick()}
      >
        {cardInner}
      </button>
    );
  }

  if (parsedUrl) {
    return (
      <a
        href={parsedUrl.href}
        target="_blank"
        rel="noopener noreferrer"
        data-genui-source-card={parsedUrl.cleanDomain}
        {...cardSx}
        style={spanStyle}
      >
        {cardInner}
      </a>
    );
  }

  return (
    <div data-genui-source-card="static" {...cardSx} style={spanStyle}>
      {cardInner}
    </div>
  );
}

/* Kbd */

export function GenuiKbd({ keys, size, children }: GenuiProps) {
  const resolvedSize: KbdSize = size === 'medium' ? 'medium' : 'small';
  const childText = extractPlainText(children);
  const parts = splitKbdKeys(keys, childText);
  if (parts.length === 0) return null;
  if (parts.length === 1) {
    return (
      <Kbd data-genui-kbd="" size={resolvedSize}>
        {parts[0]}
      </Kbd>
    );
  }
  return (
    <KbdGroup data-genui-kbd="">
      {parts.map((cap, idx) => (
        <Kbd key={`${idx}-${cap}`} size={resolvedSize}>
          {cap}
        </Kbd>
      ))}
    </KbdGroup>
  );
}

/* Avatar & AvatarGroup */

function resolveAvatarSize(raw: unknown, fallback: AvatarSize = 'small'): AvatarSize {
  switch (raw) {
    case 'mini':
    case 'small':
    case 'medium':
    case 'large':
    case 'xlarge':
      return raw;
    case 'xs':
      return 'mini';
    case 'sm':
      return 'small';
    case 'md':
      return 'medium';
    case 'lg':
      return 'large';
    case 'xl':
      return 'xlarge';
    default:
      return fallback;
  }
}

function resolveAvatarShape(raw: unknown): AvatarShape {
  return raw === 'tile' || raw === 'square' ? 'tile' : 'circle';
}

export function GenuiAvatar(props: GenuiProps) {
  const { name, src, fallback, alt, size, shape, children } = props;
  const readonly = useContext(SessionReadonlyContext) !== null;
  const resolvedSize = resolveAvatarSize(size, 'small');
  const resolvedShape = resolveAvatarShape(shape);
  const nameText = str(name || alt).trim() || extractPlainText(children).trim();
  const explicitFallback = str(fallback).trim();
  const initials = explicitFallback
    ? Array.from(explicitFallback).slice(0, 3).join('')
    : deriveAvatarInitials(nameText);
  const rawSrc = str(src).trim();
  const allowSrc = Boolean(rawSrc && isSafeGenuiImageSrc(rawSrc, readonly));

  return (
    <Avatar.Root
      data-genui-avatar={nameText || undefined}
      size={resolvedSize}
      shape={resolvedShape}
      title={nameText || undefined}
      className={stylex.props(styles.avatarInline).className}
    >
      {allowSrc ? <Avatar.Image src={rawSrc} alt={nameText} /> : null}
      <Avatar.Fallback>{initials}</Avatar.Fallback>
    </Avatar.Root>
  );
}

export function GenuiAvatarGroup(props: GenuiProps) {
  const { items, max, size, shape, children } = props;
  const resolvedSize = resolveAvatarSize(size, 'small');
  const resolvedShape = resolveAvatarShape(shape);
  const maxVisible = Math.max(1, Math.min(20, Math.round(num(max, 5))));

  const entries: ReactNode[] = [];
  if (Array.isArray(items) && items.length > 0) {
    items.forEach((item, idx) => {
      if (typeof item === 'string') {
        entries.push(
          <GenuiAvatar key={idx} name={item} size={resolvedSize} shape={resolvedShape} />
        );
      } else if (typeof item === 'object' && item !== null) {
        const obj = item as Record<string, unknown>;
        entries.push(
          <GenuiAvatar
            key={str(obj.id || obj.name, String(idx))}
            name={obj.name}
            src={obj.src}
            fallback={obj.fallback}
            size={resolvedSize}
            shape={obj.shape ?? resolvedShape}
          />
        );
      }
    });
  } else {
    const visit = (node: ReactNode) => {
      if (node === null || node === undefined || typeof node === 'boolean') return;
      if (typeof node === 'string' && !node.trim()) return;
      if (Array.isArray(node)) {
        for (const child of node) visit(child);
        return;
      }
      if (isValidElement<{ children?: ReactNode }>(node) && node.type === Fragment) {
        visit(node.props.children);
        return;
      }
      entries.push(node);
    };
    visit(children);
  }

  if (entries.length === 0) return null;
  const visible = entries.slice(0, maxVisible);
  const overflow = Math.max(0, entries.length - visible.length);
  const compactOverlap = resolvedSize === 'mini' || resolvedSize === 'small';
  const overlapStyle = compactOverlap
    ? styles.avatarGroupOverlapCompact
    : styles.avatarGroupOverlapWide;

  return (
    <div role="group" data-genui-avatar-group="" {...stylex.props(styles.avatarGroup)}>
      {visible.map((node, idx) => (
        <span
          key={idx}
          {...stylex.props(styles.avatarGroupItem, idx > 0 && overlapStyle)}
          style={{ borderRadius: resolvedShape === 'tile' ? radius.small : radius.full }}
        >
          {node}
        </span>
      ))}
      {overflow > 0 ? (
        <span
          {...stylex.props(styles.avatarGroupItem, overlapStyle)}
          style={{ borderRadius: resolvedShape === 'tile' ? radius.small : radius.full }}
        >
          <Avatar.Root
            data-genui-avatar-overflow={overflow}
            size={resolvedSize}
            shape={resolvedShape}
          >
            <Avatar.Fallback>{`+${overflow}`}</Avatar.Fallback>
          </Avatar.Root>
        </span>
      ) : null}
    </div>
  );
}

/* Tooltip & Popover */

function resolveSide(raw: unknown, fallback: 'top' | 'bottom' | 'left' | 'right') {
  return raw === 'top' || raw === 'bottom' || raw === 'left' || raw === 'right' ? raw : fallback;
}

function resolveAlign(raw: unknown, fallback: 'start' | 'center' | 'end') {
  return raw === 'start' || raw === 'center' || raw === 'end' ? raw : fallback;
}

export function GenuiTooltip({ content, side, align, children }: GenuiProps) {
  const collisionPadding = useSafeAreaCollisionPadding();
  const hasContent =
    content !== undefined &&
    content !== null &&
    content !== false &&
    !(typeof content === 'string' && content.trim() === '');
  if (!hasContent) return <>{children}</>;

  const unwrapped = unwrapSingleFragment(children);
  const isPlainText = typeof unwrapped === 'string' || typeof unwrapped === 'number';
  const childOwnsFocus = isValidElement(unwrapped) && unwrapped.type === Button;

  return (
    <Tooltip.Provider delay={200}>
      <Tooltip.Root>
        <Tooltip.Trigger
          render={
            <span
              tabIndex={childOwnsFocus ? undefined : 0}
              data-genui-tooltip-trigger=""
              {...stylex.props(
                isPlainText ? styles.tooltipTextTrigger : styles.tooltipNodeTrigger
              )}
            >
              {children}
            </span>
          }
        />
        <Tooltip.Content
          side={resolveSide(side, 'top')}
          align={resolveAlign(align, 'center')}
          collisionPadding={collisionPadding}
        >
          {content as ReactNode}
        </Tooltip.Content>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}

export function GenuiPopover(props: GenuiProps) {
  const {
    label,
    trigger,
    title,
    description,
    variant,
    size,
    side,
    align,
    width,
    maxWidth,
    children,
  } = props;
  const collisionPadding = useSafeAreaCollisionPadding();
  const titleText = str(title).trim();
  const descText = str(description).trim();
  const labelText = str(label).trim() || titleText || 'Details';
  const resolvedVariant: ButtonVariant =
    variant === 'primary' ||
    variant === 'secondary' ||
    variant === 'ghost' ||
    variant === 'destructive' ||
    variant === 'link'
      ? variant
      : 'secondary';
  const resolvedSize: ButtonSize =
    size === 'mini' || size === 'small' || size === 'medium' || size === 'large' ? size : 'small';

  const customTrigger =
    trigger !== undefined && trigger !== null && trigger !== false ? (trigger as ReactNode) : null;
  const triggerRender: ReactElement =
    customTrigger !== null ? (
      <button
        type="button"
        data-genui-popover-trigger=""
        {...stylex.props(styles.popoverCustomTrigger)}
      />
    ) : (
      <Button data-genui-popover-trigger="" variant={resolvedVariant} size={resolvedSize} />
    );

  return (
    <Popover.Root>
      <Popover.Trigger render={triggerRender}>{customTrigger ?? labelText}</Popover.Trigger>
      <Popover.Content
        side={resolveSide(side, 'bottom')}
        align={resolveAlign(align, 'start')}
        width={safeDimension(width)}
        maxWidth={safeDimension(maxWidth) ?? 340}
        collisionPadding={collisionPadding}
      >
        {titleText || descText ? (
          <Popover.Header>
            {titleText ? <Popover.Title>{titleText}</Popover.Title> : null}
            {descText ? <Popover.Description>{descText}</Popover.Description> : null}
          </Popover.Header>
        ) : null}
        <div {...stylex.props(styles.popoverBody)}>{children}</div>
      </Popover.Content>
    </Popover.Root>
  );
}
