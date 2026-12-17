import * as stylex from '@stylexjs/stylex';
import { useAtomValue } from 'jotai';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { todayImageDisplayBox, type MachineId, type TodayImageRef } from '@lody/shared';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { getMachineMetaByIdAtomFamily } from '@/atoms/machines';
import { ZoomableImageViewer } from '../shared/zoomable-image-viewer';
import {
  isTodayImageElsewhere,
  peekTodayImage,
  resolveTodayImage,
  type TodayImageEnvironment,
  todayThumbHashDataUrl,
} from './today-image-assets';

/**
 * An image node's picture below its text (.agents/docs/today-rich-nodes.md §4):
 * fits the column, caps at 480 px with a fade and "Expand", loads near the
 * viewport into a reserved box, opens the one zoom viewer, and resizes by its
 * width from slim bars on its left and right edges (aspect locked), written
 * once on release; see `TodayImageHandle`.
 */

const LOAD_MARGIN = '800px 0px';
/** The narrowest an image can be dragged to (BlockNote's limit too). */
export const TODAY_IMAGE_MIN_WIDTH = 64;
/** One arrow-key step of a focused resize handle. */
const KEY_STEP = 16;

const styles = stylex.create({
  wrap: { position: 'relative', marginBlock: space[1], maxWidth: '100%' },
  frame: {
    position: 'relative',
    overflow: 'hidden',
    borderRadius: radius.medium,
    backgroundColor: colors.wellBackground,
    cursor: 'zoom-in',
  },
  // The frame crops a collapsed image from the top; the picture keeps its full box.
  img: { display: 'block', width: '100%', userSelect: 'none', objectFit: 'fill' },
  /** The ThumbHash drawn in the reserved box until the picture loads (§3). */
  thumb: {
    position: 'absolute',
    top: 0,
    left: 0,
    display: 'block',
    width: '100%',
    userSelect: 'none',
    pointerEvents: 'none',
  },
  fade: {
    position: 'absolute',
    insetInline: 0,
    bottom: 0,
    height: 72,
    pointerEvents: 'none',
    backgroundImage: `linear-gradient(to bottom, transparent, ${colors.background})`,
  },
  expand: {
    position: 'absolute',
    insetInline: 0,
    bottom: space[1],
    marginInline: 'auto',
    width: 'fit-content',
    paddingInline: space[2],
    paddingBlock: 2,
    borderRadius: radius.medium,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.raisedBackground,
    color: colors.secondaryLabel,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    cursor: 'pointer',
  },
  placeholder: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    paddingInline: space[2],
    color: colors.tertiaryLabel,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    textAlign: 'center',
  },
  /**
   * A full-height grip just inside each edge; its bar shows while the image is
   * hovered, a handle is focused, or a resize is under way. Absolutely placed,
   * so showing it moves nothing.
   */
  handle: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    width: 18,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    cursor: 'ew-resize',
    touchAction: 'none',
    outline: 'none',
    opacity: {
      default: 0,
      ':is([data-today-image]:hover *)': 1,
      ':is([data-today-image]:focus-within *)': 1,
      ':is([data-resizing] *)': 1,
    },
    transitionProperty: 'opacity',
    transitionDuration: '120ms',
  },
  handleLeft: { left: 2 },
  handleRight: { right: 2 },
  bar: {
    width: 6,
    height: 'min(48px, 40%)',
    minHeight: 16,
    borderRadius: 3,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: 'hsl(0 0% 100% / 0.9)',
    backgroundColor: 'hsl(0 0% 0% / 0.62)',
    boxShadow: '0 1px 3px hsl(0 0% 0% / 0.3)',
    outlineOffset: 2,
    outlineWidth: { default: 0, ':is(:focus-visible > *)': 2 },
    outlineStyle: 'solid',
    outlineColor: colors.accent,
  },
  /** The width while resizing, centred near the top of the picture. */
  hint: {
    position: 'absolute',
    top: space[2],
    left: '50%',
    transform: 'translateX(-50%)',
    paddingInline: 6,
    paddingBlock: 1,
    borderRadius: radius.mini,
    backgroundColor: 'hsl(0 0% 0% / 0.68)',
    color: 'hsl(0 0% 100%)',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
    pointerEvents: 'none',
  },
});

export function TodayImageView(props: {
  image: TodayImageRef;
  env: TodayImageEnvironment | null;
  /** A new display width, or `undefined` for the natural width. Absent on read-only surfaces. */
  onResize?: (displayWidth: number | undefined) => void;
}) {
  const { image, env, onResize } = props;
  const { t } = useTranslation();
  const wrapRef = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState<number>(0);
  const [near, setNear] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [viewerOpen, setViewerOpen] = useState(false);
  /** The width being dragged or stepped to; nothing is written until it settles. */
  const [draft, setDraft] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const elsewhere = env ? isTodayImageElsewhere(env, image) : false;
  const [url, setUrl] = useState<string | null>(() => (env ? peekTodayImage(env, image) : null));
  const [failed, setFailed] = useState(false);
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const thumb = useMemo(() => todayThumbHashDataUrl(image.thumbhash), [image.thumbhash]);
  const owner = useAtomValue(
    getMachineMetaByIdAtomFamily((elsewhere ? image.machineId : undefined) as MachineId | undefined)
  );

  useLayoutEffect(() => {
    const element = wrapRef.current?.parentElement;
    if (!element) return;
    const measure = () => setAvailable(element.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (url || near) return;
    const element = wrapRef.current;
    if (!element || typeof IntersectionObserver === 'undefined') {
      setNear(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setNear(true);
      },
      { rootMargin: LOAD_MARGIN }
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [url, near]);

  useEffect(() => {
    if (!env || !near || elsewhere) return;
    let live = true;
    setFailed(false);
    resolveTodayImage(env, image).then(
      (value) => {
        if (live) setUrl(value);
      },
      () => {
        if (live) setFailed(true);
      }
    );
    return () => {
      live = false;
    };
    // The bytes behind an asset id never change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [env, near, elsewhere, image.assetId]);

  // Width only, aspect locked: a dragged width drops any free height.
  const sized =
    draft === null ? image : { ...image, displayWidth: draft, displayHeight: undefined };
  const box = todayImageDisplayBox(sized, available || sized.displayWidth || image.width, expanded);
  const viewerImages = useMemo(
    () => (url ? [{ key: url, src: url, fileName: `${image.assetId}` }] : []),
    [url, image.assetId]
  );
  const limit = Math.max(TODAY_IMAGE_MIN_WIDTH, available || box.width);
  const clamp = (width: number) =>
    Math.round(Math.min(limit, Math.max(TODAY_IMAGE_MIN_WIDTH, width)));
  /** Write a settled width once (one undo step); an unchanged width writes nothing. */
  const settle = (width: number | null) => {
    setDraft(null);
    if (
      width !== null &&
      onResize &&
      width !== Math.round(todayImageDisplayBox(image, limit, false).width)
    )
      onResize(width);
  };

  /**
   * Drag a handle: the picture keeps its left edge, so the right handle widens
   * it by the pointer's travel and the left handle by the opposite. Pointer
   * capture keeps the drag going outside the picture for mouse, pen and touch;
   * Esc or a cancelled pointer puts the width back.
   */
  const startResize = (side: 'left' | 'right') => (event: React.PointerEvent<HTMLDivElement>) => {
    if (!onResize || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    const startX = event.clientX;
    const startWidth = box.width;
    const sign = side === 'right' ? 1 : -1;
    let last: number | null = null;
    setDragging(true);
    const move = (moveEvent: PointerEvent) => {
      last = clamp(startWidth + sign * (moveEvent.clientX - startX));
      setDraft(last);
    };
    const stop = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', cancel);
      window.removeEventListener('keydown', escape, true);
      if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId);
      setDragging(false);
    };
    const up = () => {
      stop();
      settle(last);
    };
    const cancel = () => {
      stop();
      setDraft(null);
    };
    const escape = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key !== 'Escape') return;
      keyEvent.preventDefault();
      keyEvent.stopPropagation();
      cancel();
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', cancel);
    window.addEventListener('keydown', escape, true);
  };

  /** ←/→ step the width; the steps are written once, when the key is released or focus leaves. */
  const onHandleKey = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      event.stopPropagation();
      setDraft(clamp((draft ?? box.width) + (event.key === 'ArrowRight' ? KEY_STEP : -KEY_STEP)));
    } else if (event.key === 'Escape' && draft !== null) {
      event.preventDefault();
      event.stopPropagation();
      setDraft(null);
    }
  };

  const handles =
    onResize && url && !elsewhere && !failed
      ? (['left', 'right'] as const).map((side) => (
          <div
            key={side}
            data-today-image-handle={side}
            role="slider"
            tabIndex={0}
            aria-label={t('today.image.width', 'Image width')}
            aria-orientation="horizontal"
            aria-valuemin={TODAY_IMAGE_MIN_WIDTH}
            aria-valuemax={limit}
            aria-valuenow={Math.round(box.width)}
            aria-valuetext={`${Math.round(box.width)} px`}
            {...stylex.props(
              styles.handle,
              side === 'left' ? styles.handleLeft : styles.handleRight
            )}
            onPointerDown={startResize(side)}
            onDoubleClick={(event) => {
              event.stopPropagation();
              setDraft(null);
              if (image.displayWidth !== undefined || image.displayHeight !== undefined)
                onResize(undefined);
            }}
            onKeyDown={onHandleKey}
            onKeyUp={(event) => {
              if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') settle(draft);
            }}
            onBlur={() => {
              if (!dragging && draft !== null) settle(draft);
            }}
          >
            <span {...stylex.props(styles.bar)} />
          </div>
        ))
      : null;

  return (
    <div
      ref={wrapRef}
      data-today-image={image.assetId}
      data-resizing={dragging ? '' : undefined}
      {...stylex.props(styles.wrap)}
      style={{ width: box.width }}
      // Clicks on the picture never place the caret in the row's text.
      onPointerDown={(event) => event.stopPropagation()}
    >
      <div
        {...stylex.props(styles.frame, (elsewhere || failed || !url) && styles.placeholder)}
        style={{ height: box.height }}
        role={url ? 'button' : undefined}
        aria-label={url ? t('today.image.open', 'Open image') : undefined}
        onClick={url ? () => setViewerOpen(true) : undefined}
      >
        {elsewhere ? (
          t('today.image.storedOn', 'Stored on {{machine}}', {
            machine: owner?.name || t('today.image.anotherMachine', 'another machine'),
          })
        ) : failed ? (
          t('today.image.unavailable', 'Image unavailable')
        ) : url ? (
          <img
            src={url}
            alt={image.alt ?? ''}
            draggable={false}
            onLoad={() => setLoadedUrl(url)}
            {...stylex.props(styles.img)}
            style={{ height: box.fullHeight }}
          />
        ) : null}
        {!elsewhere && !failed && thumb && loadedUrl !== url ? (
          <img
            data-today-image-thumbhash=""
            src={thumb}
            alt=""
            aria-hidden
            draggable={false}
            {...stylex.props(styles.thumb)}
            style={{ height: box.fullHeight }}
          />
        ) : null}
        {url && box.cropped ? <div {...stylex.props(styles.fade)} /> : null}
        {url && (box.cropped || expanded) && box.fullHeight > 480 ? (
          <button
            type="button"
            {...stylex.props(styles.expand)}
            onPointerDown={(event) => event.preventDefault()}
            onClick={(event) => {
              event.stopPropagation();
              setExpanded((value) => !value);
            }}
          >
            {expanded ? t('today.image.collapse', 'Collapse') : t('today.image.expand', 'Expand')}
          </button>
        ) : null}
      </div>
      {handles}
      {draft !== null ? (
        <span {...stylex.props(styles.hint)} data-today-image-width="">
          {t('today.image.widthHint', '{{width}} px', { width: Math.round(box.width) })}
        </span>
      ) : null}
      <ZoomableImageViewer
        open={viewerOpen}
        onClose={() => setViewerOpen(false)}
        images={viewerImages}
        index={0}
        portalAnchorRef={wrapRef}
      />
    </div>
  );
}
