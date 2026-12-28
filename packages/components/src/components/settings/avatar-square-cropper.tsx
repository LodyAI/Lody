import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent,
  type KeyboardEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import { Minus, Plus, RotateCcw } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { colors, media } from '@lody/ui/tokens/colors.stylex';
import { focus, space } from '@lody/ui/tokens/scales.stylex';
import type { AvatarCropArea } from '@/lib/avatar-crop';

const MIN_SIZE_PX = 64;
const KEY_STEP_PX = 8;

type Corner = 'nw' | 'ne' | 'sw' | 'se';

const styles = stylex.create({
  stage: {
    display: 'flex',
    flexDirection: 'column',
    justifyContent: 'center',
    alignItems: 'center',
    gap: space[3],
    width: '100%',
    minWidth: 0,
  },
  frame: {
    position: 'relative',
    display: 'inline-block',
    lineHeight: 0,
    userSelect: 'none',
    touchAction: 'none',
  },
  image: {
    display: 'block',
    maxWidth: '100%',
    maxHeight: '60vh',
    pointerEvents: 'none',
  },
  dim: {
    position: 'absolute',
    boxSizing: 'border-box',
    pointerEvents: 'none',
    // The huge spread shadow dims everything outside the selection.
    boxShadow: `0 0 0 9999px ${media.scrim}`,
  },
  box: {
    position: 'absolute',
    boxSizing: 'border-box',
    borderWidth: 2,
    borderStyle: 'dashed',
    borderColor: media.label,
    // A faint dark halo keeps the dashed line readable over light images.
    boxShadow: `0 0 0 1px color-mix(in oklab, ${media.scrim} 50%, transparent)`,
    cursor: 'move',
    outline: {
      default: 'none',
      ':focus-visible': `${focus.ringWidth} solid ${colors.accent}`,
    },
    outlineOffset: 3,
  },
  roundGuide: {
    position: 'absolute',
    inset: 0,
    borderRadius: '50%',
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: `color-mix(in oklab, ${media.label} 60%, transparent)`,
    pointerEvents: 'none',
  },
  handleHit: {
    position: 'absolute',
    width: 24,
    height: 24,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
  },
  handle: {
    width: 10,
    height: 10,
    boxSizing: 'border-box',
    backgroundColor: media.label,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: `color-mix(in oklab, ${media.scrim} 83%, transparent)`,
    borderRadius: 2,
    pointerEvents: 'none',
  },
  nw: { top: -12, left: -12, cursor: 'nwse-resize' },
  ne: { top: -12, right: -12, cursor: 'nesw-resize' },
  sw: { bottom: -12, left: -12, cursor: 'nesw-resize' },
  se: { bottom: -12, right: -12, cursor: 'nwse-resize' },
  clip: {
    position: 'absolute',
    inset: 0,
    overflow: 'hidden',
    pointerEvents: 'none',
  },
  controls: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[1.5],
  },
  controlIcon: {
    width: '14px',
    height: '14px',
    flexShrink: 0,
  },
});

type Selection = { x: number; y: number; size: number };

interface SquareCropperProps {
  imageUrl: string;
  /** `round` only adds a circular guide; the reported area is always square. */
  shape: 'round' | 'rect';
  label: string;
  onAreaChange: (area: AvatarCropArea | null) => void;
}

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);

/**
 * A fixed image with a square selection that is moved by dragging its body and
 * resized by dragging a corner. Selection state lives in source-image pixels so
 * layout changes never alter what will be exported.
 */
export function SquareCropper({ imageUrl, shape, label, onAreaChange }: SquareCropperProps) {
  const { t } = useTranslation();
  const imageRef = useRef<HTMLImageElement>(null);
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  const [scale, setScale] = useState(1);
  const [selection, setSelection] = useState<Selection | null>(null);
  const drag = useRef<
    | { kind: 'move'; startX: number; startY: number; origin: Selection }
    | { kind: 'resize'; corner: Corner; anchorX: number; anchorY: number }
    | null
  >(null);

  const maxSize = natural ? Math.min(natural.width, natural.height) : 0;
  const minSize = natural && scale > 0 ? Math.min(MIN_SIZE_PX / scale, maxSize) : 0;

  const measure = useCallback(() => {
    const image = imageRef.current;
    if (!image || image.naturalWidth === 0) return;
    setScale(image.clientWidth / image.naturalWidth);
  }, []);

  useEffect(() => {
    setNatural(null);
    setSelection(null);
  }, [imageUrl]);

  useEffect(() => {
    const image = imageRef.current;
    if (!image || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(image);
    return () => observer.disconnect();
  }, [measure, imageUrl]);

  useEffect(() => {
    onAreaChange(
      selection
        ? {
            x: Math.round(selection.x),
            y: Math.round(selection.y),
            width: Math.round(selection.size),
            height: Math.round(selection.size),
          }
        : null
    );
  }, [selection, onAreaChange]);

  const handleLoad = () => {
    const image = imageRef.current;
    if (!image) return;
    const width = image.naturalWidth;
    const height = image.naturalHeight;
    setNatural({ width, height });
    setScale(image.clientWidth / width);
    const size = Math.min(width, height);
    setSelection({ x: (width - size) / 2, y: (height - size) / 2, size });
  };

  /** Pointer position in source-image pixels. */
  const toSource = (event: PointerEvent) => {
    const rect = imageRef.current!.getBoundingClientRect();
    return {
      x: (event.clientX - rect.left) / scale,
      y: (event.clientY - rect.top) / scale,
    };
  };

  const beginMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!selection || event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const point = toSource(event);
    drag.current = { kind: 'move', startX: point.x, startY: point.y, origin: selection };
  };

  const beginResize = (corner: Corner) => (event: PointerEvent<HTMLDivElement>) => {
    if (!selection || event.button !== 0) return;
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = {
      kind: 'resize',
      corner,
      anchorX: corner.endsWith('w') ? selection.x + selection.size : selection.x,
      anchorY: corner.startsWith('n') ? selection.y + selection.size : selection.y,
    };
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const active = drag.current;
    if (!active || !natural) return;
    const point = toSource(event);
    if (active.kind === 'move') {
      const { origin } = active;
      setSelection({
        size: origin.size,
        x: clamp(origin.x + point.x - active.startX, 0, natural.width - origin.size),
        y: clamp(origin.y + point.y - active.startY, 0, natural.height - origin.size),
      });
      return;
    }
    const sx = active.corner.endsWith('e') ? 1 : -1;
    const sy = active.corner.startsWith('s') ? 1 : -1;
    const room = Math.min(
      sx > 0 ? natural.width - active.anchorX : active.anchorX,
      sy > 0 ? natural.height - active.anchorY : active.anchorY
    );
    const raw = Math.max((point.x - active.anchorX) * sx, (point.y - active.anchorY) * sy);
    const size = clamp(raw, Math.min(minSize, room), room);
    setSelection({
      size,
      x: sx > 0 ? active.anchorX : active.anchorX - size,
      y: sy > 0 ? active.anchorY : active.anchorY - size,
    });
  };

  const endDrag = () => {
    drag.current = null;
  };

  const resizeCentered = (delta: number) => {
    if (!selection || !natural) return;
    const next = clamp(selection.size + delta, minSize, maxSize);
    const x = clamp(selection.x - (next - selection.size) / 2, 0, natural.width - next);
    const y = clamp(selection.y - (next - selection.size) / 2, 0, natural.height - next);
    setSelection({ x, y, size: next });
  };

  const zoomBy = (direction: 'in' | 'out') => {
    if (!selection || !natural) return;
    const stepPx = scale > 0 ? (KEY_STEP_PX * 4) / scale : maxSize * 0.1;
    const zoomStep = Math.max(stepPx, maxSize * 0.1);
    resizeCentered(direction === 'in' ? -zoomStep : zoomStep);
  };

  const resetSelection = () => {
    if (!natural) return;
    setSelection({
      x: (natural.width - maxSize) / 2,
      y: (natural.height - maxSize) / 2,
      size: maxSize,
    });
  };

  // Keyboard: arrows move, +/- zoom around the centre.
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!selection || !natural) return;
    const step = scale > 0 ? KEY_STEP_PX / scale : KEY_STEP_PX;
    let { x, y } = selection;
    switch (event.key) {
      case 'ArrowLeft':
        x -= step;
        break;
      case 'ArrowRight':
        x += step;
        break;
      case 'ArrowUp':
        y -= step;
        break;
      case 'ArrowDown':
        y += step;
        break;
      case '+':
      case '=':
      case '-':
        event.preventDefault();
        resizeCentered(event.key === '-' ? step * 2 : -step * 2);
        return;
      default:
        return;
    }
    event.preventDefault();
    setSelection({
      size: selection.size,
      x: clamp(x, 0, natural.width - selection.size),
      y: clamp(y, 0, natural.height - selection.size),
    });
  };

  const canZoomIn = Boolean(selection && selection.size > minSize + 0.5);
  const canZoomOut = Boolean(selection && selection.size < maxSize - 0.5);
  const isModified = Boolean(
    selection &&
    natural &&
    (Math.round(selection.x) !== Math.round((natural.width - maxSize) / 2) ||
      Math.round(selection.y) !== Math.round((natural.height - maxSize) / 2) ||
      Math.round(selection.size) !== Math.round(maxSize))
  );

  const boxStyle = selection
    ? {
        left: selection.x * scale,
        top: selection.y * scale,
        width: selection.size * scale,
        height: selection.size * scale,
      }
    : null;

  return (
    <div {...stylex.props(styles.stage)}>
      <div {...stylex.props(styles.frame)}>
        <img
          ref={imageRef}
          src={imageUrl}
          alt=""
          draggable={false}
          onLoad={handleLoad}
          {...stylex.props(styles.image)}
        />
        {boxStyle ? (
          <>
            <div {...stylex.props(styles.clip)}>
              <div style={boxStyle} {...stylex.props(styles.dim)} />
            </div>
            <div
              role="group"
              tabIndex={0}
              aria-label={label}
              onPointerDown={beginMove}
              onPointerMove={handlePointerMove}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
              onKeyDown={handleKeyDown}
              style={boxStyle}
              {...stylex.props(styles.box)}
            >
              {shape === 'round' ? <div {...stylex.props(styles.roundGuide)} /> : null}
              {(['nw', 'ne', 'sw', 'se'] as const).map((corner) => (
                <div
                  key={corner}
                  data-crop-handle={corner}
                  onPointerDown={beginResize(corner)}
                  onPointerMove={handlePointerMove}
                  onPointerUp={endDrag}
                  onPointerCancel={endDrag}
                  {...stylex.props(styles.handleHit, styles[corner])}
                >
                  <span aria-hidden="true" {...stylex.props(styles.handle)} />
                </div>
              ))}
            </div>
          </>
        ) : null}
      </div>
      {selection && natural ? (
        <div {...stylex.props(styles.controls)}>
          <Button
            type="button"
            variant="secondary"
            size="small"
            icon
            aria-label={t('settings.avatar.crop.zoomOut')}
            title={t('settings.avatar.crop.zoomOut')}
            disabled={!canZoomOut}
            onClick={() => zoomBy('out')}
          >
            <Minus aria-hidden="true" {...stylex.props(styles.controlIcon)} />
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="small"
            icon
            aria-label={t('settings.avatar.crop.zoomIn')}
            title={t('settings.avatar.crop.zoomIn')}
            disabled={!canZoomIn}
            onClick={() => zoomBy('in')}
          >
            <Plus aria-hidden="true" {...stylex.props(styles.controlIcon)} />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="small"
            disabled={!isModified}
            onClick={resetSelection}
          >
            <RotateCcw aria-hidden="true" {...stylex.props(styles.controlIcon)} />
            {t('settings.avatar.crop.reset')}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
