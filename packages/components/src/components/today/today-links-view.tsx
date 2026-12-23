import { parseAnyTodayLink } from '@/lib/session-app-url';
import { openTodayDeepLink } from '@/lib/session-deep-link';
import * as stylex from '@stylexjs/stylex';
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius } from '@lody/ui/tokens/scales.stylex';
import { openExternalUrl } from '@/lib/native-browser';
import { useResolvedTheme } from '../../theme-provider';
import {
  findTodayLinks,
  TODAY_EMBED_FRAME_ORIGINS,
  todayEmbedFrameSrc,
  type TodayEmbed,
  type TodayLink,
} from './today-links';

const styles = stylex.create({
  link: {
    color: colors.secondaryLabel,
    textDecorationLine: 'underline',
    textDecorationColor: colors.tertiaryLabel,
    cursor: 'pointer',
  },
  embed: {
    display: 'block',
    width: '100%',
    marginBlock: 4,
    borderRadius: radius.small,
    overflow: 'hidden',
    backgroundColor: colors.wellBackground,
  },
  video: { maxWidth: 560, aspectRatio: '16 / 9' },
  post: { maxWidth: 550, minHeight: 200 },
  frame: { display: 'block', width: '100%', height: '100%', borderWidth: 0 },
});

export const TODAY_LINK_SELECTOR = '[data-today-link]';

/** The address a pointer event landed on, for a static row that opens it instead of editing. */
export function todayLinkTarget(target: EventTarget | null): string | null {
  const element =
    target instanceof Element ? target.closest<HTMLElement>(TODAY_LINK_SELECTOR) : null;
  return element?.dataset.todayLink ?? null;
}

export function openTodayLink(href: string) {
  // A Today node's own https address opens in the app, not the browser.
  const today = parseAnyTodayLink(href);
  if (today) openTodayDeepLink(today);
  else void openExternalUrl(href);
}

/**
 * Plain text of a static row with its links drawn. Each link is one `<a>` around the
 * same characters, so caret geometry counts it like text.
 */
export function TodayLinkedText(props: {
  text: string;
  offset: number;
  full: string;
  /** Precomputed `findTodayLinks(full)` shared across segments of one row. */
  links?: readonly TodayLink[];
}) {
  const { text, offset, full } = props;
  const links = props.links ?? findTodayLinks(full);
  if (links.length === 0) return text;
  const parts: ReactNode[] = [];
  let cursor = 0;
  // Links are found in the whole node text, so a mention always ends one.
  for (const link of links) {
    const start = link.start - offset;
    const end = link.end - offset;
    if (end <= 0 || start >= text.length) continue;
    if (start > cursor) parts.push(text.slice(cursor, start));
    parts.push(
      <a
        key={link.start}
        href={link.href}
        data-today-link={link.href}
        draggable={false}
        rel="noreferrer noopener"
        target="_blank"
        {...stylex.props(styles.link)}
        onClick={(event) => {
          event.preventDefault();
          if (event.shiftKey || event.altKey) return;
          event.stopPropagation();
          openTodayLink(link.href);
        }}
      >
        {text.slice(Math.max(start, 0), Math.min(end, text.length))}
      </a>
    );
    cursor = Math.min(end, text.length);
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts.map((part, index) => <Fragment key={index}>{part}</Fragment>);
}

type XResize = { method?: string; params?: Array<{ height?: number }> };

function readXResize(data: unknown): number | null {
  let value = data;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  const embed = (value as { 'twttr.embed'?: XResize } | null)?.['twttr.embed'];
  const height = embed?.method === 'twttr.private.resize' ? embed.params?.[0]?.height : undefined;
  return typeof height === 'number' && height > 0 && height < 4000 ? Math.ceil(height) : null;
}

/** A YouTube video or X post under its node, loaded once the row scrolls near view. */
export function TodayEmbedView(props: { embed: TodayEmbed }) {
  const { embed } = props;
  const { t } = useTranslation();
  const theme = useResolvedTheme() === 'dark' ? 'dark' : 'light';
  const boxRef = useRef<HTMLDivElement | null>(null);
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const [near, setNear] = useState(false);
  const [postHeight, setPostHeight] = useState<number | null>(null);

  useEffect(() => {
    const box = boxRef.current;
    const view = box?.ownerDocument.defaultView;
    if (!box || !view) return undefined;
    if (typeof view.IntersectionObserver === 'undefined') {
      setNear(true);
      return undefined;
    }
    const observer = new view.IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setNear(true);
          observer.disconnect();
        }
      },
      { rootMargin: '200px 0px' }
    );
    observer.observe(box);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const view = boxRef.current?.ownerDocument.defaultView;
    if (!near || embed.kind !== 'x' || !view) return undefined;
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== TODAY_EMBED_FRAME_ORIGINS.x) return;
      if (event.source !== frameRef.current?.contentWindow) return;
      const height = readXResize(event.data);
      if (height) setPostHeight(height);
    };
    view.addEventListener('message', onMessage);
    return () => view.removeEventListener('message', onMessage);
  }, [near, embed.kind]);

  const title =
    embed.kind === 'youtube'
      ? t('today.embed.youtube', 'YouTube video')
      : t('today.embed.x', 'Post on X');
  return (
    <div
      ref={boxRef}
      data-today-embed={embed.kind}
      contentEditable={false}
      {...stylex.props(styles.embed, embed.kind === 'youtube' ? styles.video : styles.post)}
      style={embed.kind === 'x' && postHeight ? { height: postHeight } : undefined}
    >
      {near ? (
        <iframe
          ref={frameRef}
          key={`${embed.kind}:${embed.kind === 'x' ? theme : ''}`}
          src={todayEmbedFrameSrc(embed, theme)}
          title={title}
          loading="lazy"
          referrerPolicy="strict-origin-when-cross-origin"
          sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-presentation"
          allow="autoplay; encrypted-media; fullscreen; picture-in-picture"
          allowFullScreen
          {...stylex.props(styles.frame)}
          style={embed.kind === 'x' ? { height: postHeight ?? 200 } : undefined}
        />
      ) : null}
    </div>
  );
}
