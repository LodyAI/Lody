import * as stylex from '@stylexjs/stylex';
import { useAtomValue } from 'jotai';
import { Cloud, Download, HardDrive, Maximize2, MoreHorizontal } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { todayImageDisplayBox, type MachineId, type TodayImageRef } from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Menu } from '@lody/ui/menu';
import { Popover } from '@lody/ui/popover';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { getMachineMetaByIdAtomFamily } from '@/atoms/machines';
import { runTouchImagePreviewAction } from '@/lib/image-preview-export';
import { toast } from '@/lib/toast';
import { ZoomableImageViewer } from '../shared/zoomable-image-viewer';
import {
  isTodayImageElsewhere,
  peekTodayImage,
  pickTodayImageFiles,
  resolveTodayImage,
  todayImageFileName,
  type TodayImageEnvironment,
  todayThumbHashDataUrl,
} from './today-image-assets';
import type { TodayPendingUpload } from './editor/today-image-uploads';

/**
 * An image node's picture below its text (.agents/docs/today-rich-nodes.md §4):
 * fits the column, caps at 480 px with a fade and "Expand", loads near the
 * viewport into a reserved box, opens the one zoom viewer, and resizes by its
 * width from slim bars on its left and right edges (aspect locked), written
 * once on release, and carries a small toolbar at its top-right (view original,
 * download, alt text, and a menu to replace, copy, reset width or remove).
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
  /**
   * The toolbar: on hover, on keyboard focus inside the image, while one of its
   * popups is open, or after a tap on touch screens. Absolutely placed inside the
   * right resize bar, so showing it moves nothing; it hides while resizing.
   */
  toolbar: {
    position: 'absolute',
    top: space[2],
    right: 26,
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    padding: 2,
    borderRadius: radius.medium,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.raisedBackground,
    boxShadow: '0 1px 4px hsl(0 0% 0% / 0.16)',
    opacity: {
      default: 0,
      ':is([data-today-image]:hover *)': 1,
      ':is([data-today-image]:focus-within *)': 1,
      ':is([data-toolbar-open] *)': 1,
      ':is([data-resizing] *)': 0,
    },
    pointerEvents: { default: 'auto', ':is([data-resizing] *)': 'none' },
    transitionProperty: 'opacity',
    transitionDuration: '120ms',
  },
  altLabel: { fontSize: text.captionSize, fontWeight: 500, paddingInline: 2 },
  /** Where the image is stored: a quiet mark, not a control. */
  stored: {
    display: 'inline-flex',
    alignItems: 'center',
    paddingInline: 5,
    color: colors.tertiaryLabel,
  },
  altPanel: { display: 'flex', flexDirection: 'column', gap: space[2], width: 280 },
  altForm: { display: 'flex', flexDirection: 'column', gap: space[2] },
  altActions: { display: 'flex', justifyContent: 'flex-end', gap: space[1] },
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
  /** New alt text (empty removes it); one undo step. */
  onAltChange?: (alt: string) => void;
  /** A picked file to put in place of the picture on the same node. */
  onReplace?: (file: File) => void;
  onRemove?: () => void;
  /** Touch layout: a tap shows the toolbar instead of opening the viewer. */
  touch?: boolean;
}) {
  const { image, env, onResize, onAltChange, onReplace, onRemove, touch = false } = props;
  const { t } = useTranslation();
  const wrapRef = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState<number>(0);
  const [near, setNear] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [viewerOpen, setViewerOpen] = useState(false);
  /** The width being dragged or stepped to; nothing is written until it settles. */
  const [draft, setDraft] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [altOpen, setAltOpen] = useState(false);
  const [altDraft, setAltDraft] = useState('');
  const [touchActive, setTouchActive] = useState(false);
  const elsewhere = env ? isTodayImageElsewhere(env, image) : false;
  const [url, setUrl] = useState<string | null>(() => (env ? peekTodayImage(env, image) : null));
  const [failed, setFailed] = useState(false);
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const thumb = useMemo(() => todayThumbHashDataUrl(image.thumbhash), [image.thumbhash]);
  const owner = useAtomValue(
    getMachineMetaByIdAtomFamily(
      (image.transport === 'local' ? image.machineId : undefined) as MachineId | undefined
    )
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

  useEffect(() => {
    if (!touchActive) return;
    const ownerDocument = wrapRef.current?.ownerDocument ?? document;
    const dismiss = (event: PointerEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) setTouchActive(false);
    };
    ownerDocument.addEventListener('pointerdown', dismiss, true);
    return () => ownerDocument.removeEventListener('pointerdown', dismiss, true);
  }, [touchActive]);

  /** The original bytes as a named file, from the same cache the picture uses. */
  const originalFile = async () => {
    const src = url ?? (env ? await resolveTodayImage(env, image) : null);
    if (!src) throw new Error('Image unavailable');
    const blob = await (await fetch(src)).blob();
    return { src, file: new File([blob], todayImageFileName(image), { type: image.mime }) };
  };
  const exportOriginal = async (action: 'save' | 'copy') => {
    try {
      const { src, file } = await originalFile();
      const outcome = await runTouchImagePreviewAction(action, src, file);
      if (outcome.kind === 'copied') toast.success(t('common.copied', 'Copied'));
      else if (outcome.kind === 'copy-failed' || outcome.kind === 'save-failed')
        toast.error(
          action === 'copy'
            ? t('today.image.copyFailed', 'Could not copy the image')
            : t('today.image.downloadFailed', 'Could not download the image')
        );
    } catch {
      toast.error(
        action === 'copy'
          ? t('today.image.copyFailed', 'Could not copy the image')
          : t('today.image.downloadFailed', 'Could not download the image')
      );
    }
  };
  const editable = Boolean(onAltChange || onReplace || onRemove || onResize);
  const viewable = Boolean(url) && !elsewhere && !failed;
  const toolbarOpen = menuOpen || altOpen || (touch && touchActive);
  // Where the bytes are: agents read cloud images from anywhere, local ones only on that machine.
  const storedHint =
    image.transport === 'local'
      ? t('today.image.storedLocal', 'Saved on {{machine}} only', {
          machine: owner?.name || t('today.image.thisMachine', 'this machine'),
        })
      : t('today.image.storedCloud', 'Uploaded to the cloud; agents can read it');
  // Popups portal out of the image, but React still bubbles their keys through the row.
  const keepKeys = (event: React.KeyboardEvent) => event.stopPropagation();
  const toolbar =
    (editable || viewable) && (!touch || touchActive) ? (
      <div
        {...stylex.props(styles.toolbar)}
        data-today-image-toolbar=""
        role="toolbar"
        aria-label={t('today.image.toolbar', 'Image actions')}
      >
        <span
          {...stylex.props(styles.stored)}
          data-today-image-stored={image.transport}
          role="img"
          aria-label={storedHint}
          title={storedHint}
        >
          {image.transport === 'local' ? <HardDrive size={13} /> : <Cloud size={13} />}
        </span>
        {viewable ? (
          <Button
            variant="ghost"
            size="mini"
            icon
            aria-label={t('today.image.viewOriginal', 'View original')}
            title={t('today.image.viewOriginal', 'View original')}
            onClick={() => setViewerOpen(true)}
          >
            <Maximize2 size={14} />
          </Button>
        ) : null}
        {viewable ? (
          <Button
            variant="ghost"
            size="mini"
            icon
            aria-label={t('today.image.download', 'Download')}
            title={t('today.image.download', 'Download')}
            onClick={() => void exportOriginal('save')}
          >
            <Download size={14} />
          </Button>
        ) : null}
        {onAltChange ? (
          <Popover.Root
            open={altOpen}
            // Closing by an outside press keeps the draft; Esc in the field drops it.
            onOpenChange={(next) => {
              if (next) setAltDraft(image.alt ?? '');
              else onAltChange(altDraft);
              setAltOpen(next);
            }}
          >
            <Popover.Trigger
              render={
                <Button
                  variant="ghost"
                  size="mini"
                  aria-label={t('today.image.altText', 'Alt text')}
                  title={t('today.image.altText', 'Alt text')}
                >
                  <span {...stylex.props(styles.altLabel)}>{t('today.image.altShort', 'Alt')}</span>
                </Button>
              }
            />
            <Popover.Content side="bottom" align="end">
              <div {...stylex.props(styles.altPanel)}>
                <Popover.Header>
                  <Popover.Title>{t('today.image.altText', 'Alt text')}</Popover.Title>
                  <Popover.Description>
                    {t(
                      'today.image.altHint',
                      'Read by screen readers and used as the download name.'
                    )}
                  </Popover.Description>
                </Popover.Header>
                <form
                  {...stylex.props(styles.altForm)}
                  onKeyDown={keepKeys}
                  onSubmit={(event) => {
                    event.preventDefault();
                    setAltOpen(false);
                    onAltChange(altDraft);
                  }}
                >
                  <Input
                    size="small"
                    autoFocus
                    aria-label={t('today.image.altText', 'Alt text')}
                    placeholder={t('today.image.altPlaceholder', 'Describe this image')}
                    value={altDraft}
                    maxLength={512}
                    onChange={(event) => setAltDraft(event.target.value)}
                    onKeyDown={(event) => {
                      // The form keeps keys from the row, so the popover never sees this Esc;
                      // closing it here does not call onOpenChange, so nothing is written.
                      if (event.key !== 'Escape') return;
                      event.preventDefault();
                      setAltOpen(false);
                    }}
                  />
                  <div {...stylex.props(styles.altActions)}>
                    <Button type="submit" variant="primary" size="small">
                      {t('common.save', 'Save')}
                    </Button>
                  </div>
                </form>
              </div>
            </Popover.Content>
          </Popover.Root>
        ) : null}
        {editable || viewable ? (
          <Menu.Root open={menuOpen} onOpenChange={setMenuOpen}>
            <Menu.Trigger
              render={
                <Button
                  variant="ghost"
                  size="mini"
                  icon
                  aria-label={t('today.image.more', 'More image actions')}
                  title={t('today.image.more', 'More image actions')}
                >
                  <MoreHorizontal size={14} />
                </Button>
              }
            />
            <Menu.Content side="bottom" align="end" onKeyDown={keepKeys}>
              {onReplace ? (
                <Menu.Item
                  onClick={() => {
                    void pickTodayImageFiles(wrapRef.current?.ownerDocument).then(([file]) => {
                      if (file) onReplace(file);
                    });
                  }}
                >
                  {t('today.image.replace', 'Replace image…')}
                </Menu.Item>
              ) : null}
              {viewable ? (
                <Menu.Item onClick={() => void exportOriginal('copy')}>
                  {t('today.image.copy', 'Copy image')}
                </Menu.Item>
              ) : null}
              {onResize && image.displayWidth !== undefined ? (
                <Menu.Item onClick={() => onResize(undefined)}>
                  {t('today.image.resetWidth', 'Reset width')}
                </Menu.Item>
              ) : null}
              {onRemove ? (
                <>
                  <Menu.Separator />
                  <Menu.Item tone="destructive" onClick={onRemove}>
                    {t('today.image.remove', 'Remove image')}
                  </Menu.Item>
                </>
              ) : null}
            </Menu.Content>
          </Menu.Root>
        ) : null}
      </div>
    ) : null;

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
      data-toolbar-open={toolbarOpen ? '' : undefined}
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
        onClick={
          touch && editable
            ? () => setTouchActive((active) => !active)
            : url
              ? () => setViewerOpen(true)
              : undefined
        }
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
      {toolbar}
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

const pendingStyles = stylex.create({
  img: { display: 'block', width: '100%', height: '100%', objectFit: 'cover', userSelect: 'none' },
  dim: { opacity: 0.55 },
  /** The phase, bottom-left on the picture: absolutely placed, so it moves nothing. */
  status: {
    position: 'absolute',
    left: space[2],
    bottom: space[2],
    display: 'flex',
    alignItems: 'center',
    gap: space[1],
    paddingInline: 8,
    paddingBlock: 2,
    borderRadius: radius.medium,
    backgroundColor: 'hsl(0 0% 0% / 0.68)',
    color: 'hsl(0 0% 100%)',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
  },
  failed: { backgroundColor: 'hsl(0 62% 38% / 0.92)' },
  actions: { display: 'flex', gap: space[1], marginInlineStart: space[1] },
  action: {
    paddingInline: 6,
    borderRadius: radius.mini,
    borderWidth: 0,
    backgroundColor: 'hsl(0 0% 100% / 0.18)',
    color: 'inherit',
    font: 'inherit',
    cursor: 'pointer',
  },
  /** Bytes stored so far, along the picture's bottom edge. */
  bar: {
    position: 'absolute',
    left: 0,
    bottom: 0,
    height: 3,
    backgroundColor: colors.accent,
    transitionProperty: 'width',
    transitionDuration: '160ms',
  },
});

/**
 * An image on its way into the page (editor/today-image-uploads.ts): the
 * picked file's preview in the box the stored image will take, with its phase
 * — preparing, uploading NN %, stored ✓ — or a failure with Retry and Remove.
 */
export function TodayPendingImageView(props: {
  upload: TodayPendingUpload;
  onRetry: () => void;
  onRemove: () => void;
}) {
  const { upload } = props;
  const { t } = useTranslation();
  const wrapRef = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState(0);
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  useLayoutEffect(() => {
    const element = wrapRef.current?.parentElement;
    if (!element) return;
    const measure = () => setAvailable(element.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const size =
    upload.width && upload.height ? { width: upload.width, height: upload.height } : natural;
  const box = size ? todayImageDisplayBox(size, available || size.width, false) : null;
  const percent = Math.round(upload.progress * 100);
  const label =
    upload.phase === 'preparing'
      ? t('today.upload.preparing', 'Compressing…')
      : upload.phase === 'uploading'
        ? t('today.upload.uploading', 'Uploading {{percent}}%', { percent })
        : upload.phase === 'stored'
          ? t('today.upload.stored', 'Uploaded ✓')
          : t('today.upload.failed', 'Upload failed');
  const keep = (event: React.SyntheticEvent) => event.stopPropagation();
  return (
    <div
      ref={wrapRef}
      data-today-upload={upload.phase}
      data-today-upload-progress={percent}
      {...stylex.props(styles.wrap)}
      style={{ width: box?.width ?? '100%' }}
      onPointerDown={keep}
    >
      <div
        {...stylex.props(styles.frame)}
        style={{ height: box?.height ?? 120, cursor: 'default' }}
      >
        {upload.previewUrl ? (
          <img
            src={upload.previewUrl}
            alt=""
            draggable={false}
            onLoad={(event) =>
              setNatural({
                width: event.currentTarget.naturalWidth,
                height: event.currentTarget.naturalHeight,
              })
            }
            {...stylex.props(pendingStyles.img, upload.phase !== 'stored' && pendingStyles.dim)}
          />
        ) : null}
        <span
          role="status"
          aria-live="polite"
          {...stylex.props(pendingStyles.status, upload.phase === 'failed' && pendingStyles.failed)}
        >
          {label}
          {upload.phase === 'failed' ? (
            <span {...stylex.props(pendingStyles.actions)}>
              {upload.failure === 'unavailable' ? (
                <button
                  type="button"
                  {...stylex.props(pendingStyles.action)}
                  onClick={(event) => {
                    event.stopPropagation();
                    props.onRetry();
                  }}
                >
                  {t('today.upload.retry', 'Retry')}
                </button>
              ) : null}
              <button
                type="button"
                {...stylex.props(pendingStyles.action)}
                onClick={(event) => {
                  event.stopPropagation();
                  props.onRemove();
                }}
              >
                {t('today.upload.remove', 'Remove')}
              </button>
            </span>
          ) : null}
        </span>
        {upload.phase === 'uploading' ? (
          <span {...stylex.props(pendingStyles.bar)} style={{ width: `${percent}%` }} />
        ) : null}
      </div>
    </div>
  );
}
