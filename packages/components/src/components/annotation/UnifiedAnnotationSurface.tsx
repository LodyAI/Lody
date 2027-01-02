import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { Check, Trash2, X } from 'lucide-react';
import { Button } from '@lody/ui/button';
import { Textarea } from '@lody/ui/textarea';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import {
  createAnnotationId,
  DEFAULT_COVER_COLOR,
  DEFAULT_HIGHLIGHT_WIDTH,
  DEFAULT_STROKE_WIDTH,
  DEFAULT_TEXT_FONT_SIZE,
  ERASER_SIZE_RADII,
  HANDWRITTEN_FONT_FAMILY,
  type AnnotationMark,
  type AnnotationPin,
  type AnnotationPoint,
  type AnnotationRect,
  type ResizeHandle,
  type ResolvedPinTarget,
} from './types';
import {
  distanceBetween,
  duplicateMark,
  eraseMarksAlongSegment,
  getMarkBounds,
  hitTestMarks,
  normalizeRect,
  resizeMark,
  translateMark,
} from './geometry';
import type { UnifiedAnnotationController } from './use-unified-annotation';

const HANDLE_SIZE = 8;

const styles = stylex.create({
  root: {
    position: 'absolute',
    inset: 0,
    zIndex: 25,
    pointerEvents: 'auto',
    userSelect: 'none',
    touchAction: 'none',
    overflow: 'visible',
  },
  inactive: {
    pointerEvents: 'none',
  },
  svg: {
    position: 'absolute',
    inset: 0,
    width: '100%',
    height: '100%',
    overflow: 'visible',
    display: 'block',
  },
  textEditorWrap: {
    position: 'absolute',
    zIndex: 35,
    pointerEvents: 'auto',
  },
  textEditorInput: {
    width: '100%',
    minHeight: '32px',
    padding: '4px',
    margin: 0,
    borderWidth: '1.5px',
    borderStyle: 'dashed',
    borderColor: colors.accent,
    borderRadius: radius.mini,
    backgroundColor: 'color-mix(in oklab, var(--lody-bg, #fff) 72%, transparent)',
    lineHeight: 1.28,
    resize: 'horizontal',
    outline: 'none',
    overflow: 'hidden',
    boxSizing: 'border-box',
  },
  pinBadge: {
    position: 'absolute',
    zIndex: 30,
    width: '24px',
    height: '24px',
    marginLeft: '-12px',
    marginTop: '-12px',
    borderRadius: '9999px',
    borderWidth: '2px',
    borderStyle: 'solid',
    borderColor: '#ffffff',
    backgroundColor: '#27272a',
    color: '#ffffff',
    fontSize: '12px',
    fontWeight: 600,
    fontVariantNumeric: 'tabular-nums',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    cursor: 'pointer',
    pointerEvents: 'auto',
    boxShadow: '0 2px 6px rgba(0, 0, 0, 0.28)',
    transitionProperty: 'transform, opacity',
    transitionDuration: '120ms',
    padding: 0,
  },
  pinBadgeActive: {
    transform: 'scale(1.12)',
    backgroundColor: '#18181b',
  },
  pinBadgeDimmed: {
    opacity: 0.45,
  },
  pinPopover: {
    position: 'absolute',
    zIndex: 40,
    width: '264px',
    maxWidth: 'calc(100% - 24px)',
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: colors.elevatedBackground,
    color: colors.label,
    boxShadow: `${shadow.popover}, inset 0 0 0 1px ${colors.separator}`,
    padding: space[2],
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    pointerEvents: 'auto',
  },
  pinPopoverHeader: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    minWidth: 0,
  },
  pinPopoverNumber: {
    width: '20px',
    height: '20px',
    borderRadius: '9999px',
    backgroundColor: '#27272a',
    color: '#ffffff',
    fontSize: '11px',
    fontWeight: 600,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  pinPopoverTarget: {
    flex: '1 1 auto',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: text.captionSize,
    color: colors.secondaryLabel,
    fontFamily: 'var(--font-mono)',
  },
  pinPopoverFooter: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[1],
  },
  pinPopoverActions: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
  },
  eraserCursor: {
    position: 'absolute',
    pointerEvents: 'none',
    borderRadius: '9999px',
    borderWidth: '1.5px',
    borderStyle: 'solid',
    borderColor: '#18181b',
    backgroundColor: 'rgba(255, 255, 255, 0.22)',
    boxShadow: '0 0 0 1px rgba(255, 255, 255, 0.75)',
    transform: 'translate(-50%, -50%)',
    zIndex: 32,
  },
});

function buildSmoothSvgPath(points: readonly AnnotationPoint[]): string {
  if (points.length === 0) return '';
  if (points.length === 1) {
    const p = points[0]!;
    return `M ${p.x} ${p.y} L ${p.x + 0.1} ${p.y + 0.1}`;
  }
  if (points.length === 2) {
    return `M ${points[0]!.x} ${points[0]!.y} L ${points[1]!.x} ${points[1]!.y}`;
  }
  let d = `M ${points[0]!.x} ${points[0]!.y}`;
  for (let i = 1; i < points.length - 1; i += 1) {
    const midX = (points[i]!.x + points[i + 1]!.x) / 2;
    const midY = (points[i]!.y + points[i + 1]!.y) / 2;
    d += ` Q ${points[i]!.x} ${points[i]!.y} ${midX} ${midY}`;
  }
  const last = points[points.length - 1]!;
  d += ` L ${last.x} ${last.y}`;
  return d;
}

function buildArrowHeadPath(start: AnnotationPoint, end: AnnotationPoint, strokeWidth: number) {
  const angle = Math.atan2(end.y - start.y, end.x - start.x);
  const head = Math.max(12, strokeWidth * 4.5);
  const x1 = end.x - head * Math.cos(angle - Math.PI / 6);
  const y1 = end.y - head * Math.sin(angle - Math.PI / 6);
  const x2 = end.x - head * Math.cos(angle + Math.PI / 6);
  const y2 = end.y - head * Math.sin(angle + Math.PI / 6);
  return `M ${x1} ${y1} L ${end.x} ${end.y} L ${x2} ${y2}`;
}

function getBoxHandles(
  rect: AnnotationRect
): readonly { id: ResizeHandle; x: number; y: number }[] {
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;
  return [
    { id: 'nw', x: rect.x, y: rect.y },
    { id: 'n', x: cx, y: rect.y },
    { id: 'ne', x: rect.x + rect.width, y: rect.y },
    { id: 'e', x: rect.x + rect.width, y: cy },
    { id: 'se', x: rect.x + rect.width, y: rect.y + rect.height },
    { id: 's', x: cx, y: rect.y + rect.height },
    { id: 'sw', x: rect.x, y: rect.y + rect.height },
    { id: 'w', x: rect.x, y: cy },
  ];
}

export interface UnifiedAnnotationSurfaceProps {
  readonly controller: UnifiedAnnotationController;
  /** Whether pointer interaction is active. When false, existing marks/pins stay passively visible if `showWhenInactive` is true. */
  readonly active: boolean;
  readonly showWhenInactive?: boolean;
  /** Logical coordinate dimensions (natural image pixels, unscaled PDF page size, or viewport size). */
  readonly logicalWidth: number;
  readonly logicalHeight: number;
  /** Optional scroll offset in logical coordinates (used for scroll-anchored web page overlays). */
  readonly scrollOffset?: AnnotationPoint;
  /** Optional 1-indexed page filter for multi-page documents (e.g. PDFs). */
  readonly pageNumber?: number;
  /** Optional click resolver for Comment mode (DOM target on web pages, text line on PDFs). */
  readonly onResolveClickTarget?: (
    logicalPoint: AnnotationPoint,
    clientPoint: AnnotationPoint
  ) => ResolvedPinTarget | null | Promise<ResolvedPinTarget | null>;
  /** Optional callback when a pin comment is saved or updated (e.g. sync with persisted web comments). */
  readonly onPinSaved?: (pin: AnnotationPin) => void;
  readonly onPinDeleted?: (pin: AnnotationPin) => void;
  readonly className?: string;
}

type DragSession =
  | {
      kind: 'draw';
      mark: AnnotationMark;
      origin: AnnotationPoint;
    }
  | {
      kind: 'comment-box';
      origin: AnnotationPoint;
      current: AnnotationPoint;
      clientOrigin: AnnotationPoint;
    }
  | {
      kind: 'move';
      markId: string;
      lastPoint: AnnotationPoint;
      pushedHistory: boolean;
    }
  | {
      kind: 'resize';
      markId: string;
      handle: ResizeHandle;
      pushedHistory: boolean;
    }
  | {
      kind: 'erase';
      lastPoint: AnnotationPoint;
      pushedHistory: boolean;
    };

export function UnifiedAnnotationSurface({
  controller,
  active,
  showWhenInactive = true,
  logicalWidth,
  logicalHeight,
  scrollOffset = { x: 0, y: 0 },
  pageNumber,
  onResolveClickTarget,
  onPinSaved,
  onPinDeleted,
  className,
}: UnifiedAnnotationSurfaceProps) {
  const { t } = useTranslation();
  const rootRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DragSession | null>(null);
  const [draftMark, setDraftMark] = useState<AnnotationMark | null>(null);
  const [commentDragRect, setCommentDragRect] = useState<AnnotationRect | null>(null);
  const [eraserHover, setEraserHover] = useState<AnnotationPoint | null>(null);
  const [pinDraftText, setPinDraftText] = useState('');

  const pageMarks = useMemo(
    () =>
      pageNumber !== undefined
        ? controller.state.marks.filter((mark) => mark.pageNumber === pageNumber)
        : controller.state.marks,
    [controller.state.marks, pageNumber]
  );

  const pagePins = useMemo(
    () =>
      pageNumber !== undefined
        ? controller.state.pins.filter((pin) => pin.pageNumber === pageNumber)
        : controller.state.pins,
    [controller.state.pins, pageNumber]
  );

  const activePin = useMemo(
    () => pagePins.find((pin) => pin.id === controller.activePinId) ?? null,
    [controller.activePinId, pagePins]
  );

  useEffect(() => {
    if (activePin) {
      setPinDraftText(activePin.comment);
    }
  }, [activePin?.id]);

  const toLogicalPoint = useCallback(
    (clientX: number, clientY: number): AnnotationPoint => {
      const box = rootRef.current?.getBoundingClientRect();
      if (!box || box.width <= 0 || box.height <= 0) {
        return { x: scrollOffset.x, y: scrollOffset.y };
      }
      const scaleX = logicalWidth / box.width;
      const scaleY = logicalHeight / box.height;
      return {
        x: (clientX - box.left) * scaleX + scrollOffset.x,
        y: (clientY - box.top) * scaleY + scrollOffset.y,
      };
    },
    [logicalHeight, logicalWidth, scrollOffset.x, scrollOffset.y]
  );

  const toViewportPercent = useCallback(
    (point: AnnotationPoint) => ({
      leftPct: logicalWidth > 0 ? ((point.x - scrollOffset.x) / logicalWidth) * 100 : 0,
      topPct: logicalHeight > 0 ? ((point.y - scrollOffset.y) / logicalHeight) * 100 : 0,
    }),
    [logicalHeight, logicalWidth, scrollOffset.x, scrollOffset.y]
  );

  // Keyboard shortcuts while annotation surface is active.
  useEffect(() => {
    if (!active) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const inInput =
        target &&
        (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT' || target.isContentEditable);
      if (inInput) return;

      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        if (event.shiftKey) controller.redo();
        else controller.undo();
      } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'y') {
        event.preventDefault();
        controller.redo();
      } else if (
        (event.key === 'Delete' || event.key === 'Backspace') &&
        (controller.selectedMarkId || controller.activePinId)
      ) {
        event.preventDefault();
        controller.deleteSelectedOrClear();
      } else if (event.key === 'Escape') {
        if (controller.activePinId) {
          controller.setActivePinId(null);
        } else if (controller.editingTextId) {
          controller.setEditingTextId(null);
        } else if (controller.selectedMarkId) {
          controller.setSelectedMarkId(null);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [active, controller]);

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!active || event.button !== 0) return;
    // Let clicks on pin badges, popovers, or active text editors handle themselves.
    const target = event.target as HTMLElement | null;
    if (
      target?.closest('[data-annotation-interactive="true"]') ||
      target?.tagName === 'TEXTAREA' ||
      target?.tagName === 'INPUT'
    ) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);

    const pt = toLogicalPoint(event.clientX, event.clientY);
    const tool = controller.tool;

    if (tool === 'comment') {
      dragRef.current = {
        kind: 'comment-box',
        origin: pt,
        current: pt,
        clientOrigin: { x: event.clientX, y: event.clientY },
      };
      setCommentDragRect(null);
      return;
    }

    if (tool === 'text') {
      if (controller.editingTextId) {
        // Clicking outside an active text editor commits it via blur instead of spawning a second label.
        if (document.activeElement instanceof HTMLElement) {
          document.activeElement.blur();
        }
        return;
      }
      const id = createAnnotationId('text');
      const newMark: AnnotationMark = {
        id,
        kind: 'text',
        rect: {
          x: pt.x,
          y: pt.y,
          width: Math.min(240, Math.max(120, logicalWidth * 0.32)),
          height: 36,
        },
        text: '',
        color: controller.color,
        fontSize: DEFAULT_TEXT_FONT_SIZE,
        ...(pageNumber !== undefined ? { pageNumber } : {}),
      };
      controller.commitMarksAndPins((cur) => ({
        marks: [...cur.marks, newMark],
        pins: cur.pins,
      }));
      controller.setSelectedMarkId(id);
      controller.setEditingTextId(id);
      return;
    }

    if (tool === 'select') {
      // Check resize handle on currently selected mark first.
      if (controller.selectedMarkId) {
        const selected = pageMarks.find((m) => m.id === controller.selectedMarkId);
        if (selected) {
          const handleHit = findResizeHandleHit(selected, pt);
          if (handleHit) {
            dragRef.current = {
              kind: 'resize',
              markId: selected.id,
              handle: handleHit,
              pushedHistory: false,
            };
            return;
          }
        }
      }

      const hit = hitTestMarks(pageMarks, pt, 10);
      if (!hit) {
        controller.setSelectedMarkId(null);
        return;
      }

      if (event.altKey) {
        // Hold Option/Alt and drag to duplicate a mark.
        const copy = duplicateMark(hit, { x: 0, y: 0 });
        controller.commitMarksAndPins((cur) => ({
          marks: [...cur.marks, copy],
          pins: cur.pins,
        }));
        controller.setSelectedMarkId(copy.id);
        dragRef.current = {
          kind: 'move',
          markId: copy.id,
          lastPoint: pt,
          pushedHistory: true,
        };
      } else {
        controller.setSelectedMarkId(hit.id);
        dragRef.current = {
          kind: 'move',
          markId: hit.id,
          lastPoint: pt,
          pushedHistory: false,
        };
      }
      return;
    }

    if (tool === 'eraser') {
      const radius = ERASER_SIZE_RADII[controller.eraserSize];
      const result = eraseMarksAlongSegment(controller.state.marks, pt, pt, radius, pageNumber);
      if (result.changed) {
        controller.commitMarksAndPins((cur) => ({ marks: result.marks, pins: cur.pins }));
        dragRef.current = { kind: 'erase', lastPoint: pt, pushedHistory: true };
      } else {
        dragRef.current = { kind: 'erase', lastPoint: pt, pushedHistory: false };
      }
      return;
    }

    // Drawing tools: pen, highlight, arrow, line, rectangle, ellipse, cover
    const mark = createDraftMark(tool, pt, controller.color, pageNumber);
    if (mark) {
      setDraftMark(mark);
      dragRef.current = { kind: 'draw', mark, origin: pt };
    }
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!active) return;
    const pt = toLogicalPoint(event.clientX, event.clientY);

    if (controller.tool === 'eraser') {
      const box = rootRef.current?.getBoundingClientRect();
      if (box) {
        setEraserHover({ x: event.clientX - box.left, y: event.clientY - box.top });
      }
    } else if (eraserHover) {
      setEraserHover(null);
    }

    const drag = dragRef.current;
    if (!drag) return;
    event.preventDefault();

    if (drag.kind === 'draw') {
      const updated = extendDraftMark(drag.mark, drag.origin, pt);
      drag.mark = updated;
      setDraftMark(updated);
      return;
    }

    if (drag.kind === 'comment-box') {
      drag.current = pt;
      const rect = normalizeRect(drag.origin, pt);
      if (rect.width > 6 || rect.height > 6) {
        setCommentDragRect(rect);
      }
      return;
    }

    if (drag.kind === 'move') {
      const dx = pt.x - drag.lastPoint.x;
      const dy = pt.y - drag.lastPoint.y;
      if (Math.abs(dx) < 0.1 && Math.abs(dy) < 0.1) return;
      drag.lastPoint = pt;
      if (!drag.pushedHistory) {
        drag.pushedHistory = true;
        controller.commitMarksAndPins((cur) => ({
          marks: cur.marks.map((m) => (m.id === drag.markId ? translateMark(m, dx, dy) : m)),
          pins: cur.pins,
        }));
      } else {
        controller.replaceLiveMarks(
          controller.state.marks.map((m) => (m.id === drag.markId ? translateMark(m, dx, dy) : m))
        );
      }
      return;
    }

    if (drag.kind === 'resize') {
      if (!drag.pushedHistory) {
        drag.pushedHistory = true;
        controller.commitMarksAndPins((cur) => ({
          marks: cur.marks.map((m) => (m.id === drag.markId ? resizeMark(m, drag.handle, pt) : m)),
          pins: cur.pins,
        }));
      } else {
        controller.replaceLiveMarks(
          controller.state.marks.map((m) =>
            m.id === drag.markId ? resizeMark(m, drag.handle, pt) : m
          )
        );
      }
      return;
    }

    if (drag.kind === 'erase') {
      const radius = ERASER_SIZE_RADII[controller.eraserSize];
      const result = eraseMarksAlongSegment(
        controller.state.marks,
        drag.lastPoint,
        pt,
        radius,
        pageNumber
      );
      drag.lastPoint = pt;
      if (result.changed) {
        if (!drag.pushedHistory) {
          drag.pushedHistory = true;
          controller.commitMarksAndPins((cur) => ({ marks: result.marks, pins: cur.pins }));
        } else {
          controller.replaceLiveMarks(result.marks);
        }
      }
    }
  };

  const handlePointerUp = async (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    dragRef.current = null;
    if (!drag) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }

    if (drag.kind === 'draw') {
      const finished = drag.mark;
      setDraftMark(null);
      if (isMarkNonTrivial(finished)) {
        controller.commitMarksAndPins((cur) => ({
          marks: [...cur.marks, finished],
          pins: cur.pins,
        }));
      }
      return;
    }

    if (drag.kind === 'comment-box') {
      const rect = normalizeRect(drag.origin, drag.current);
      setCommentDragRect(null);
      const isClick = rect.width < 8 && rect.height < 8;
      let resolved: ResolvedPinTarget | null = null;
      if (isClick && onResolveClickTarget) {
        try {
          resolved = await onResolveClickTarget(drag.origin, drag.clientOrigin);
        } catch {
          resolved = null;
        }
      }
      const pinRect = isClick ? resolved?.rect : rect;
      const pinPoint: AnnotationPoint = pinRect
        ? { x: pinRect.x + pinRect.width, y: pinRect.y }
        : drag.origin;
      const id = createAnnotationId('pin');
      const nextNumber = controller.state.pins.length + 1;
      const newPin: AnnotationPin = {
        id,
        number: nextNumber,
        point: pinPoint,
        ...(pinRect ? { rect: pinRect } : {}),
        comment: '',
        ...(resolved?.targetLabel ? { targetLabel: resolved.targetLabel } : {}),
        ...(resolved?.targetText ? { targetText: resolved.targetText } : {}),
        ...(resolved?.targetSelector ? { targetSelector: resolved.targetSelector } : {}),
        ...(resolved?.pageUrl ? { pageUrl: resolved.pageUrl } : {}),
        ...(pageNumber !== undefined ? { pageNumber } : {}),
      };
      controller.commitMarksAndPins((cur) => ({
        marks: cur.marks,
        pins: [...cur.pins, newPin],
      }));
      controller.setActivePinId(id);
      setPinDraftText('');
    }
  };

  const savePinComment = (pin: AnnotationPin) => {
    const trimmed = pinDraftText.trim();
    const updated: AnnotationPin = { ...pin, comment: trimmed };
    controller.commitMarksAndPins((cur) => ({
      marks: cur.marks,
      pins: cur.pins.map((item) => (item.id === pin.id ? updated : item)),
    }));
    onPinSaved?.(updated);
    controller.setActivePinId(null);
  };

  const deletePin = (pin: AnnotationPin) => {
    controller.commitMarksAndPins((cur) => ({
      marks: cur.marks,
      pins: cur.pins.filter((item) => item.id !== pin.id),
    }));
    onPinDeleted?.(pin);
    controller.setActivePinId(null);
  };

  const commitTextEdit = (markId: string, value: string) => {
    const trimmed = value.trim();
    controller.commitMarksAndPins((cur) => ({
      marks: trimmed
        ? cur.marks.map((m) => (m.id === markId && m.kind === 'text' ? { ...m, text: value } : m))
        : cur.marks.filter((m) => m.id !== markId),
      pins: cur.pins,
    }));
    controller.setEditingTextId(null);
  };

  if (!active && (!showWhenInactive || (pageMarks.length === 0 && pagePins.length === 0))) {
    return null;
  }

  const allMarksToRender = draftMark ? [...pageMarks, draftMark] : pageMarks;
  const selectedMark =
    active && controller.selectedMarkId
      ? (pageMarks.find((m) => m.id === controller.selectedMarkId) ?? null)
      : null;

  const cursorStyle = !active
    ? undefined
    : controller.tool === 'select'
      ? 'default'
      : controller.tool === 'eraser'
        ? 'none'
        : controller.tool === 'text'
          ? 'text'
          : 'crosshair';

  const eraserDiameterPx = (() => {
    const box = rootRef.current?.getBoundingClientRect();
    const scale = box && logicalWidth > 0 ? box.width / logicalWidth : 1;
    return Math.max(10, ERASER_SIZE_RADII[controller.eraserSize] * 2 * scale);
  })();

  return (
    <div
      ref={rootRef}
      data-lody-annotation-surface="true"
      data-annotation-active={active ? 'true' : 'false'}
      className={[stylex.props(styles.root, !active && styles.inactive).className, className]
        .filter(Boolean)
        .join(' ')}
      style={{ cursor: cursorStyle }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(event) => void handlePointerUp(event)}
      onPointerLeave={() => setEraserHover(null)}
    >
      <svg
        {...stylex.props(styles.svg)}
        viewBox={`${scrollOffset.x} ${scrollOffset.y} ${Math.max(1, logicalWidth)} ${Math.max(1, logicalHeight)}`}
        preserveAspectRatio="none"
      >
        {/* Pin target outlines rendered beneath strokes in calm neutral gray */}
        {pagePins.map((pin) => {
          if (!pin.rect) return null;
          const highlighted =
            controller.hoveredPinId === pin.id || controller.activePinId === pin.id;
          const dimmed =
            (controller.hoveredPinId !== null && controller.hoveredPinId !== pin.id) ||
            (controller.activePinId !== null && controller.activePinId !== pin.id);
          return (
            <rect
              key={`pin-rect-${pin.id}`}
              x={pin.rect.x}
              y={pin.rect.y}
              width={pin.rect.width}
              height={pin.rect.height}
              rx={3}
              fill={highlighted ? 'rgba(113, 113, 122, 0.16)' : 'rgba(113, 113, 122, 0.08)'}
              stroke={highlighted ? 'rgba(39, 39, 42, 0.85)' : 'rgba(113, 113, 122, 0.55)'}
              strokeWidth={highlighted ? 2 : 1.25}
              opacity={dimmed ? 0.35 : 1}
            />
          );
        })}

        {/* Live comment drag rectangle */}
        {commentDragRect ? (
          <rect
            x={commentDragRect.x}
            y={commentDragRect.y}
            width={commentDragRect.width}
            height={commentDragRect.height}
            rx={3}
            fill="rgba(113, 113, 122, 0.14)"
            stroke="rgba(39, 39, 42, 0.7)"
            strokeWidth={1.5}
            strokeDasharray="4 3"
          />
        ) : null}

        {/* Vector marks */}
        {allMarksToRender.map((mark) => {
          if (mark.kind === 'text' && controller.editingTextId === mark.id) {
            return null;
          }
          return (
            <RenderedSvgMark
              key={mark.id}
              mark={mark}
              onDoubleClick={() => {
                if (active && mark.kind === 'text') {
                  controller.setSelectedMarkId(mark.id);
                  controller.setEditingTextId(mark.id);
                }
              }}
            />
          );
        })}

        {/* Selection frame & resize handles */}
        {selectedMark && controller.editingTextId !== selectedMark.id ? (
          <SelectionHandlesOverlay mark={selectedMark} />
        ) : null}
      </svg>

      {/* Inline Excalifont handwritten text editor */}
      {active && controller.editingTextId
        ? (() => {
            const editing = pageMarks.find(
              (m): m is Extract<AnnotationMark, { kind: 'text' }> =>
                m.kind === 'text' && m.id === controller.editingTextId
            );
            if (!editing) return null;
            const pos = toViewportPercent({ x: editing.rect.x, y: editing.rect.y });
            const widthPct = logicalWidth > 0 ? (editing.rect.width / logicalWidth) * 100 : 25;
            return (
              <div
                {...stylex.props(styles.textEditorWrap)}
                data-annotation-interactive="true"
                style={{
                  left: `${pos.leftPct}%`,
                  top: `${pos.topPct}%`,
                  width: `${Math.max(12, widthPct)}%`,
                }}
              >
                <textarea
                  key={editing.id}
                  autoFocus
                  aria-label={t('sessions.annotation.textLabel', 'Handwritten annotation text')}
                  defaultValue={editing.text}
                  rows={2}
                  {...stylex.props(styles.textEditorInput)}
                  style={{
                    color: editing.color,
                    fontSize: `${editing.fontSize}px`,
                    fontFamily: HANDWRITTEN_FONT_FAMILY,
                  }}
                  onBlur={(event) => commitTextEdit(editing.id, event.currentTarget.value)}
                  onKeyDown={(event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
                    if (event.key === 'Escape') {
                      event.preventDefault();
                      commitTextEdit(editing.id, event.currentTarget.value);
                    } else if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                      event.preventDefault();
                      commitTextEdit(editing.id, event.currentTarget.value);
                    }
                  }}
                />
              </div>
            );
          })()
        : null}

      {/* Numbered pin badges */}
      {pagePins.map((pin) => {
        const pos = toViewportPercent(pin.point);
        if (pos.leftPct < -5 || pos.leftPct > 105 || pos.topPct < -5 || pos.topPct > 105) {
          return null;
        }
        const isCurrent = controller.activePinId === pin.id;
        const isDimmed =
          (controller.hoveredPinId !== null && controller.hoveredPinId !== pin.id) ||
          (controller.activePinId !== null && controller.activePinId !== pin.id);
        return (
          <button
            key={pin.id}
            type="button"
            data-annotation-interactive="true"
            data-annotation-pin-number={pin.number}
            aria-label={t('sessions.annotation.pinLabel', 'Comment #{{number}}', {
              number: pin.number,
            })}
            title={pin.comment || pin.targetLabel || `#${pin.number}`}
            {...stylex.props(
              styles.pinBadge,
              isCurrent && styles.pinBadgeActive,
              isDimmed && styles.pinBadgeDimmed
            )}
            style={{ left: `${pos.leftPct}%`, top: `${pos.topPct}%` }}
            onMouseEnter={() => controller.setHoveredPinId(pin.id)}
            onMouseLeave={() => controller.setHoveredPinId(null)}
            onClick={(event) => {
              event.stopPropagation();
              controller.setActivePinId(isCurrent ? null : pin.id);
              setPinDraftText(pin.comment);
            }}
          >
            {pin.number}
          </button>
        );
      })}

      {/* Active pin comment popover */}
      {activePin
        ? (() => {
            const pos = toViewportPercent(activePin.point);
            const placeLeft = pos.leftPct > 62;
            const placeAbove = pos.topPct > 68;
            return (
              <div
                data-annotation-interactive="true"
                data-annotation-pin-popover="true"
                role="dialog"
                aria-label={t('sessions.annotation.pinDialog', 'Comment #{{number}}', {
                  number: activePin.number,
                })}
                {...stylex.props(styles.pinPopover)}
                style={{
                  left: placeLeft
                    ? undefined
                    : `clamp(12px, calc(${pos.leftPct}% + 16px), calc(100% - 276px))`,
                  right: placeLeft
                    ? `clamp(12px, calc(${100 - pos.leftPct}% + 16px), calc(100% - 276px))`
                    : undefined,
                  top: placeAbove
                    ? undefined
                    : `clamp(12px, calc(${pos.topPct}% - 12px), calc(100% - 140px))`,
                  bottom: placeAbove
                    ? `clamp(12px, calc(${100 - pos.topPct}% + 12px), calc(100% - 140px))`
                    : undefined,
                }}
              >
                <div {...stylex.props(styles.pinPopoverHeader)}>
                  <span {...stylex.props(styles.pinPopoverNumber)}>{activePin.number}</span>
                  <span
                    {...stylex.props(styles.pinPopoverTarget)}
                    title={activePin.targetLabel ?? activePin.targetText}
                  >
                    {activePin.targetLabel ??
                      activePin.targetText ??
                      t('sessions.annotation.pinCommentTitle', 'Note')}
                  </span>
                  <Button
                    type="button"
                    size="mini"
                    variant="ghost"
                    icon
                    aria-label={t('common.close', 'Close')}
                    onClick={() => controller.setActivePinId(null)}
                  >
                    <X size={14} aria-hidden />
                  </Button>
                </div>
                <Textarea
                  autoFocus
                  rows={2}
                  aria-label={t('sessions.annotation.pinInput', 'Annotation comment')}
                  placeholder={t('sessions.annotation.pinPlaceholder', 'Add a comment…')}
                  value={pinDraftText}
                  onChange={(event) => setPinDraftText(event.currentTarget.value)}
                  onKeyDown={(event) => {
                    if (
                      event.key === 'Enter' &&
                      !event.shiftKey &&
                      !event.nativeEvent.isComposing
                    ) {
                      event.preventDefault();
                      savePinComment(activePin);
                    } else if (event.key === 'Escape') {
                      event.preventDefault();
                      controller.setActivePinId(null);
                    }
                  }}
                />
                <div {...stylex.props(styles.pinPopoverFooter)}>
                  <Button
                    type="button"
                    size="mini"
                    variant="ghost"
                    icon
                    aria-label={t('sessions.annotation.deletePin', 'Delete comment')}
                    onClick={() => deletePin(activePin)}
                  >
                    <Trash2 size={14} aria-hidden />
                  </Button>
                  <div {...stylex.props(styles.pinPopoverActions)}>
                    <Button
                      type="button"
                      size="mini"
                      variant="solid"
                      onClick={() => savePinComment(activePin)}
                    >
                      <Check size={14} aria-hidden />
                      <span>{t('common.save', 'Save')}</span>
                    </Button>
                  </div>
                </div>
              </div>
            );
          })()
        : null}

      {/* Eraser live ring cursor */}
      {active && controller.tool === 'eraser' && eraserHover ? (
        <div
          {...stylex.props(styles.eraserCursor)}
          style={{
            left: eraserHover.x,
            top: eraserHover.y,
            width: eraserDiameterPx,
            height: eraserDiameterPx,
          }}
        />
      ) : null}
    </div>
  );
}

function RenderedSvgMark({
  mark,
  onDoubleClick,
}: {
  readonly mark: AnnotationMark;
  readonly onDoubleClick?: () => void;
}) {
  switch (mark.kind) {
    case 'pen':
      return (
        <path
          d={buildSmoothSvgPath(mark.points)}
          fill="none"
          stroke={mark.color}
          strokeWidth={mark.strokeWidth}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      );
    case 'highlight':
      return (
        <path
          d={buildSmoothSvgPath(mark.points)}
          fill="none"
          stroke={mark.color}
          strokeWidth={mark.strokeWidth}
          strokeLinecap="round"
          strokeLinejoin="round"
          opacity={0.36}
        />
      );
    case 'line':
      return (
        <line
          x1={mark.start.x}
          y1={mark.start.y}
          x2={mark.end.x}
          y2={mark.end.y}
          stroke={mark.color}
          strokeWidth={mark.strokeWidth}
          strokeLinecap="round"
        />
      );
    case 'arrow':
      return (
        <g
          stroke={mark.color}
          strokeWidth={mark.strokeWidth}
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
        >
          <line x1={mark.start.x} y1={mark.start.y} x2={mark.end.x} y2={mark.end.y} />
          <path d={buildArrowHeadPath(mark.start, mark.end, mark.strokeWidth)} />
        </g>
      );
    case 'rectangle':
      return (
        <rect
          x={mark.rect.x}
          y={mark.rect.y}
          width={mark.rect.width}
          height={mark.rect.height}
          fill="none"
          stroke={mark.color}
          strokeWidth={mark.strokeWidth}
          strokeLinejoin="round"
        />
      );
    case 'ellipse':
      return (
        <ellipse
          cx={mark.rect.x + mark.rect.width / 2}
          cy={mark.rect.y + mark.rect.height / 2}
          rx={Math.max(0.5, mark.rect.width / 2)}
          ry={Math.max(0.5, mark.rect.height / 2)}
          fill="none"
          stroke={mark.color}
          strokeWidth={mark.strokeWidth}
        />
      );
    case 'cover':
      return (
        <rect
          x={mark.rect.x}
          y={mark.rect.y}
          width={mark.rect.width}
          height={mark.rect.height}
          rx={2}
          fill={mark.color}
        />
      );
    case 'text':
      return (
        <foreignObject
          x={mark.rect.x}
          y={mark.rect.y}
          width={Math.max(40, mark.rect.width)}
          height={Math.max(32, mark.rect.height + 160)}
          style={{ overflow: 'visible', pointerEvents: 'none' }}
        >
          <div
            onDoubleClick={onDoubleClick}
            style={{
              fontFamily: HANDWRITTEN_FONT_FAMILY,
              fontSize: `${mark.fontSize}px`,
              lineHeight: 1.28,
              color: mark.color,
              whiteSpace: 'pre-wrap',
              overflowWrap: 'break-word',
              padding: '4px',
            }}
          >
            {mark.text}
          </div>
        </foreignObject>
      );
  }
}

function SelectionHandlesOverlay({ mark }: { readonly mark: AnnotationMark }) {
  if (mark.kind === 'line' || mark.kind === 'arrow') {
    return (
      <g>
        {[mark.start, mark.end].map((pt, idx) => (
          <circle
            key={idx}
            cx={pt.x}
            cy={pt.y}
            r={HANDLE_SIZE / 2 + 1}
            fill="#ffffff"
            stroke="#0090ff"
            strokeWidth={1.75}
          />
        ))}
      </g>
    );
  }
  const bounds = getMarkBounds(mark);
  const handles = getBoxHandles(bounds);
  return (
    <g>
      <rect
        x={bounds.x - 2}
        y={bounds.y - 2}
        width={bounds.width + 4}
        height={bounds.height + 4}
        fill="none"
        stroke="#0090ff"
        strokeWidth={1.25}
        strokeDasharray="4 3"
      />
      {handles.map((handle) => (
        <rect
          key={handle.id}
          x={handle.x - HANDLE_SIZE / 2}
          y={handle.y - HANDLE_SIZE / 2}
          width={HANDLE_SIZE}
          height={HANDLE_SIZE}
          rx={1.5}
          fill="#ffffff"
          stroke="#0090ff"
          strokeWidth={1.5}
        />
      ))}
    </g>
  );
}

function findResizeHandleHit(mark: AnnotationMark, pt: AnnotationPoint): ResizeHandle | null {
  const threshold = 10;
  if (mark.kind === 'line' || mark.kind === 'arrow') {
    if (distanceBetween(pt, mark.start) <= threshold) return 'start';
    if (distanceBetween(pt, mark.end) <= threshold) return 'end';
    return null;
  }
  const bounds = getMarkBounds(mark);
  for (const handle of getBoxHandles(bounds)) {
    if (distanceBetween(pt, handle) <= threshold) {
      return handle.id;
    }
  }
  return null;
}

function createDraftMark(
  tool: UnifiedAnnotationController['tool'],
  origin: AnnotationPoint,
  color: string,
  pageNumber?: number
): AnnotationMark | null {
  const pageField = pageNumber !== undefined ? { pageNumber } : {};
  switch (tool) {
    case 'pen':
      return {
        id: createAnnotationId('pen'),
        kind: 'pen',
        points: [origin],
        color,
        strokeWidth: DEFAULT_STROKE_WIDTH,
        ...pageField,
      };
    case 'highlight':
      return {
        id: createAnnotationId('highlight'),
        kind: 'highlight',
        points: [origin],
        color,
        strokeWidth: DEFAULT_HIGHLIGHT_WIDTH,
        ...pageField,
      };
    case 'line':
      return {
        id: createAnnotationId('line'),
        kind: 'line',
        start: origin,
        end: origin,
        color,
        strokeWidth: DEFAULT_STROKE_WIDTH,
        ...pageField,
      };
    case 'arrow':
      return {
        id: createAnnotationId('arrow'),
        kind: 'arrow',
        start: origin,
        end: origin,
        color,
        strokeWidth: DEFAULT_STROKE_WIDTH,
        ...pageField,
      };
    case 'rectangle':
      return {
        id: createAnnotationId('rect'),
        kind: 'rectangle',
        rect: { x: origin.x, y: origin.y, width: 0, height: 0 },
        color,
        strokeWidth: DEFAULT_STROKE_WIDTH,
        ...pageField,
      };
    case 'ellipse':
      return {
        id: createAnnotationId('ellipse'),
        kind: 'ellipse',
        rect: { x: origin.x, y: origin.y, width: 0, height: 0 },
        color,
        strokeWidth: DEFAULT_STROKE_WIDTH,
        ...pageField,
      };
    case 'cover':
      return {
        id: createAnnotationId('cover'),
        kind: 'cover',
        rect: { x: origin.x, y: origin.y, width: 0, height: 0 },
        color: DEFAULT_COVER_COLOR,
        ...pageField,
      };
    default:
      return null;
  }
}

function extendDraftMark(
  mark: AnnotationMark,
  origin: AnnotationPoint,
  current: AnnotationPoint
): AnnotationMark {
  switch (mark.kind) {
    case 'pen':
    case 'highlight': {
      const last = mark.points[mark.points.length - 1];
      if (last && distanceBetween(last, current) < 1.5) return mark;
      return { ...mark, points: [...mark.points, current] };
    }
    case 'line':
    case 'arrow':
      return { ...mark, end: current };
    case 'rectangle':
    case 'ellipse':
    case 'cover':
      return { ...mark, rect: normalizeRect(origin, current) };
    case 'text':
      return mark;
  }
}

function isMarkNonTrivial(mark: AnnotationMark): boolean {
  switch (mark.kind) {
    case 'pen':
    case 'highlight':
      return mark.points.length >= 2;
    case 'line':
    case 'arrow':
      return distanceBetween(mark.start, mark.end) >= 4;
    case 'rectangle':
    case 'ellipse':
    case 'cover':
      return mark.rect.width >= 4 && mark.rect.height >= 4;
    case 'text':
      return mark.text.trim().length > 0;
  }
}
