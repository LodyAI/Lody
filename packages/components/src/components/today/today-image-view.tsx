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
 * viewport into a reserved box, opens the one zoom viewer, and resizes from
 * its corner (aspect locked; Shift unlocks) as one write on release.
 */

const LOAD_MARGIN = '800px 0px';
const MIN_WIDTH = 48;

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
  handle: {
    position: 'absolute',
    right: -4,
    bottom: -4,
    width: 14,
    height: 14,
    borderRadius: radius.medium,
    borderWidth: 2,
    borderStyle: 'solid',
    borderColor: colors.background,
    backgroundColor: colors.accent,
    cursor: 'nwse-resize',
    opacity: { default: 0, ':hover': 1 },
    touchAction: 'none',
  },
  handleVisible: { opacity: 1 },
});

type Draft = { width: number; height?: number };

export function TodayImageView(props: {
  image: TodayImageRef;
  env: TodayImageEnvironment | null;
  /** Absent on read-only surfaces. */
  onResize?: (size: { displayWidth: number; displayHeight?: number }) => void;
}) {
  const { image, env, onResize } = props;
  const { t } = useTranslation();
  const wrapRef = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState<number>(0);
  const [near, setNear] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [viewerOpen, setViewerOpen] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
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

  const sized = draft
    ? { ...image, displayWidth: draft.width, displayHeight: draft.height }
    : image;
  const box = todayImageDisplayBox(sized, available || sized.displayWidth || image.width, expanded);
  const viewerImages = useMemo(
    () => (url ? [{ key: url, src: url, fileName: `${image.assetId}` }] : []),
    [url, image.assetId]
  );

  const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!onResize || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    const startX = event.clientX;
    const startY = event.clientY;
    const startWidth = box.width;
    const startHeight = box.fullHeight;
    const limit = Math.max(MIN_WIDTH, available || startWidth);
    let last: Draft = { width: startWidth };
    const move = (moveEvent: PointerEvent) => {
      const width = Math.round(
        Math.min(limit, Math.max(MIN_WIDTH, startWidth + moveEvent.clientX - startX))
      );
      last = moveEvent.shiftKey
        ? {
            width,
            height: Math.round(Math.max(MIN_WIDTH, startHeight + moveEvent.clientY - startY)),
          }
        : { width };
      setDraft(last);
    };
    const end = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', end);
      handle.removeEventListener('pointercancel', end);
      setDraft(null);
      if (last.width !== startWidth || last.height !== undefined)
        onResize({
          displayWidth: last.width,
          ...(last.height !== undefined ? { displayHeight: last.height } : {}),
        });
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  };

  return (
    <div
      ref={wrapRef}
      data-today-image={image.assetId}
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
      {onResize && url ? (
        <div
          data-today-image-resize
          aria-hidden
          {...stylex.props(styles.handle, draft && styles.handleVisible)}
          onPointerDown={startResize}
        />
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
