import type {
  AnnotationMark,
  AnnotationPin,
  AnnotationPoint,
  AnnotationRect,
  HighlightMark,
  PenMark,
  ResizeHandle,
} from './types';
import { createAnnotationId } from './types';

export function normalizeRect(start: AnnotationPoint, end: AnnotationPoint): AnnotationRect {
  const x = Math.min(start.x, end.x);
  const y = Math.min(start.y, end.y);
  return {
    x,
    y,
    width: Math.abs(end.x - start.x),
    height: Math.abs(end.y - start.y),
  };
}

export function rectsIntersect(a: AnnotationRect, b: AnnotationRect): boolean {
  return (
    a.x <= b.x + b.width && a.x + a.width >= b.x && a.y <= b.y + b.height && a.y + a.height >= b.y
  );
}

export function pointInRect(point: AnnotationPoint, rect: AnnotationRect, pad = 0): boolean {
  return (
    point.x >= rect.x - pad &&
    point.x <= rect.x + rect.width + pad &&
    point.y >= rect.y - pad &&
    point.y <= rect.y + rect.height + pad
  );
}

export function distanceBetween(a: AnnotationPoint, b: AnnotationPoint): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

export function distancePointToSegment(
  p: AnnotationPoint,
  a: AnnotationPoint,
  b: AnnotationPoint
): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

export function getMarkBounds(mark: AnnotationMark): AnnotationRect {
  switch (mark.kind) {
    case 'pen':
    case 'highlight': {
      if (mark.points.length === 0) return { x: 0, y: 0, width: 0, height: 0 };
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const pt of mark.points) {
        if (pt.x < minX) minX = pt.x;
        if (pt.y < minY) minY = pt.y;
        if (pt.x > maxX) maxX = pt.x;
        if (pt.y > maxY) maxY = pt.y;
      }
      const pad = mark.strokeWidth / 2;
      return {
        x: minX - pad,
        y: minY - pad,
        width: Math.max(1, maxX - minX + pad * 2),
        height: Math.max(1, maxY - minY + pad * 2),
      };
    }
    case 'line':
    case 'arrow': {
      const rect = normalizeRect(mark.start, mark.end);
      return {
        x: rect.x,
        y: rect.y,
        width: Math.max(1, rect.width),
        height: Math.max(1, rect.height),
      };
    }
    case 'rectangle':
    case 'ellipse':
    case 'cover':
    case 'text':
      return mark.rect;
  }
}

export function hitTestSingleMark(
  mark: AnnotationMark,
  point: AnnotationPoint,
  tolerance = 8
): boolean {
  switch (mark.kind) {
    case 'pen':
    case 'highlight': {
      const radius = Math.max(tolerance, mark.strokeWidth / 2 + 4);
      if (mark.points.length === 1) {
        return distanceBetween(point, mark.points[0]!) <= radius;
      }
      for (let i = 1; i < mark.points.length; i += 1) {
        if (distancePointToSegment(point, mark.points[i - 1]!, mark.points[i]!) <= radius) {
          return true;
        }
      }
      return false;
    }
    case 'line':
    case 'arrow': {
      const radius = Math.max(tolerance, mark.strokeWidth / 2 + 6);
      return distancePointToSegment(point, mark.start, mark.end) <= radius;
    }
    case 'rectangle': {
      const pad = Math.max(tolerance, mark.strokeWidth / 2 + 4);
      const outer = pointInRect(point, mark.rect, pad);
      if (!outer) return false;
      const innerWidth = mark.rect.width - pad * 2;
      const innerHeight = mark.rect.height - pad * 2;
      if (innerWidth <= 0 || innerHeight <= 0) return true;
      const insideHole =
        point.x > mark.rect.x + pad &&
        point.x < mark.rect.x + mark.rect.width - pad &&
        point.y > mark.rect.y + pad &&
        point.y < mark.rect.y + mark.rect.height - pad;
      return !insideHole;
    }
    case 'ellipse': {
      const rx = mark.rect.width / 2;
      const ry = mark.rect.height / 2;
      if (rx < 1 || ry < 1) return pointInRect(point, mark.rect, tolerance);
      const cx = mark.rect.x + rx;
      const cy = mark.rect.y + ry;
      const pad = Math.max(tolerance, mark.strokeWidth / 2 + 4);
      const normOuter = ((point.x - cx) / (rx + pad)) ** 2 + ((point.y - cy) / (ry + pad)) ** 2;
      if (normOuter > 1) return false;
      if (rx <= pad || ry <= pad) return true;
      const normInner = ((point.x - cx) / (rx - pad)) ** 2 + ((point.y - cy) / (ry - pad)) ** 2;
      return normInner >= 1;
    }
    case 'cover':
    case 'text':
      return pointInRect(point, mark.rect, 4);
  }
}

export function hitTestMarks(
  marks: readonly AnnotationMark[],
  point: AnnotationPoint,
  tolerance = 8
): AnnotationMark | null {
  for (let i = marks.length - 1; i >= 0; i -= 1) {
    if (hitTestSingleMark(marks[i]!, point, tolerance)) {
      return marks[i]!;
    }
  }
  return null;
}

export function translateMark(mark: AnnotationMark, dx: number, dy: number): AnnotationMark {
  switch (mark.kind) {
    case 'pen':
    case 'highlight':
      return {
        ...mark,
        points: mark.points.map((pt) => ({ x: pt.x + dx, y: pt.y + dy })),
      };
    case 'line':
    case 'arrow':
      return {
        ...mark,
        start: { x: mark.start.x + dx, y: mark.start.y + dy },
        end: { x: mark.end.x + dx, y: mark.end.y + dy },
      };
    case 'rectangle':
    case 'ellipse':
    case 'cover':
    case 'text':
      return {
        ...mark,
        rect: {
          ...mark.rect,
          x: mark.rect.x + dx,
          y: mark.rect.y + dy,
        },
      };
  }
}

export function duplicateMark(
  mark: AnnotationMark,
  offset: AnnotationPoint = { x: 14, y: 14 }
): AnnotationMark {
  const translated = translateMark(mark, offset.x, offset.y);
  return { ...translated, id: createAnnotationId(mark.kind) };
}

export function resizeMark(
  mark: AnnotationMark,
  handle: ResizeHandle,
  point: AnnotationPoint
): AnnotationMark {
  if (mark.kind === 'line' || mark.kind === 'arrow') {
    if (handle === 'start') return { ...mark, start: point };
    if (handle === 'end') return { ...mark, end: point };
    return mark;
  }

  const currentBounds = getMarkBounds(mark);
  let left = currentBounds.x;
  let top = currentBounds.y;
  let right = currentBounds.x + currentBounds.width;
  let bottom = currentBounds.y + currentBounds.height;

  if (handle.includes('w')) left = point.x;
  if (handle.includes('e')) right = point.x;
  if (handle.includes('n')) top = point.y;
  if (handle.includes('s')) bottom = point.y;

  const minSize = mark.kind === 'text' ? 40 : 8;
  const nextRect: AnnotationRect = {
    x: Math.min(left, right),
    y: Math.min(top, bottom),
    width: Math.max(minSize, Math.abs(right - left)),
    height: Math.max(mark.kind === 'text' ? 24 : 8, Math.abs(bottom - top)),
  };

  if (
    mark.kind === 'rectangle' ||
    mark.kind === 'ellipse' ||
    mark.kind === 'cover' ||
    mark.kind === 'text'
  ) {
    return { ...mark, rect: nextRect };
  }

  // Scale pen/highlight polylines proportionally within the new bounding box.
  const oldW = Math.max(1, currentBounds.width);
  const oldH = Math.max(1, currentBounds.height);
  const scaleX = nextRect.width / oldW;
  const scaleY = nextRect.height / oldH;
  return {
    ...mark,
    points: mark.points.map((pt) => ({
      x: nextRect.x + (pt.x - currentBounds.x) * scaleX,
      y: nextRect.y + (pt.y - currentBounds.y) * scaleY,
    })),
  };
}

/**
 * Splits a freehand polyline stroke around an eraser circle of `radius` at `center`,
 * removing ONLY the portion of the stroke touched by the eraser while keeping
 * intact sub-strokes before and after the erased region.
 */
function splitStrokeByEraser(
  stroke: PenMark | HighlightMark,
  center: AnnotationPoint,
  radius: number
): readonly (PenMark | HighlightMark)[] {
  const effectiveRadius = radius + stroke.strokeWidth * 0.35;
  const pts = stroke.points;
  if (pts.length === 0) return [];
  if (pts.length === 1) {
    return distanceBetween(pts[0]!, center) <= effectiveRadius ? [] : [stroke];
  }

  // Sample densely along long segments so fast strokes still erase cleanly at the exact edge.
  const sampled: AnnotationPoint[] = [pts[0]!];
  const step = Math.max(2, radius * 0.35);
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    const dist = distanceBetween(a, b);
    if (dist > step) {
      const count = Math.ceil(dist / step);
      for (let k = 1; k < count; k += 1) {
        const t = k / count;
        sampled.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
      }
    }
    sampled.push(b);
  }

  let touched = false;
  const survivingRuns: AnnotationPoint[][] = [];
  let current: AnnotationPoint[] = [];

  for (const pt of sampled) {
    if (distanceBetween(pt, center) <= effectiveRadius) {
      touched = true;
      if (current.length >= 2) {
        survivingRuns.push(current);
      }
      current = [];
    } else {
      current.push(pt);
    }
  }
  if (current.length >= 2) {
    survivingRuns.push(current);
  }

  if (!touched) return [stroke];
  if (survivingRuns.length === 0) return [];

  return survivingRuns.map((run, index) => ({
    ...stroke,
    id: index === 0 ? stroke.id : createAnnotationId(stroke.kind),
    points: run,
  }));
}

/**
 * Applies the eraser along a pointer motion segment `[from, to]`.
 * - Freehand pen & highlight strokes are cleanly cut wherever the eraser passes.
 * - Shapes (arrow, line, rectangle, ellipse, text, cover) are removed whole when intersected.
 */
export function eraseMarksAlongSegment(
  marks: readonly AnnotationMark[],
  from: AnnotationPoint,
  to: AnnotationPoint,
  radius: number,
  pageNumber?: number
): { readonly marks: readonly AnnotationMark[]; readonly changed: boolean } {
  const dist = distanceBetween(from, to);
  const steps = Math.max(1, Math.ceil(dist / Math.max(3, radius * 0.45)));
  const centers: AnnotationPoint[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const t = steps === 0 ? 0 : i / steps;
    centers.push({
      x: from.x + (to.x - from.x) * t,
      y: from.y + (to.y - from.y) * t,
    });
  }

  let changed = false;
  const output: AnnotationMark[] = [];

  for (const mark of marks) {
    if (pageNumber !== undefined && mark.pageNumber !== pageNumber) {
      output.push(mark);
      continue;
    }

    if (mark.kind === 'pen' || mark.kind === 'highlight') {
      let pieces: readonly (PenMark | HighlightMark)[] = [mark];
      for (const center of centers) {
        const nextPieces: (PenMark | HighlightMark)[] = [];
        for (const piece of pieces) {
          const split = splitStrokeByEraser(piece, center, radius);
          if (split.length !== 1 || split[0] !== piece) {
            changed = true;
          }
          nextPieces.push(...split);
        }
        pieces = nextPieces;
        if (pieces.length === 0) break;
      }
      output.push(...pieces);
    } else {
      const hit = centers.some((center) => hitTestSingleMark(mark, center, radius));
      if (hit) {
        changed = true;
      } else {
        output.push(mark);
      }
    }
  }

  return { marks: changed ? output : marks, changed };
}

export function isPointCoveredByRedaction(
  point: AnnotationPoint,
  marks: readonly AnnotationMark[],
  pageNumber?: number
): boolean {
  return marks.some(
    (mark) =>
      mark.kind === 'cover' &&
      (pageNumber === undefined || mark.pageNumber === pageNumber) &&
      pointInRect(point, mark.rect, 0)
  );
}

export function isRectCoveredByRedaction(
  rect: AnnotationRect,
  marks: readonly AnnotationMark[],
  pageNumber?: number
): boolean {
  return marks.some(
    (mark) =>
      mark.kind === 'cover' &&
      (pageNumber === undefined || mark.pageNumber === pageNumber) &&
      rectsIntersect(rect, mark.rect)
  );
}

/**
 * Privacy scrubbing for Cover Up redaction boxes:
 * - Strips URL query string & hash whenever any cover box is present.
 * - Scrubs element labels, selectors, and text excerpts for any pin under a cover box.
 */
export function sanitizeExportMetadata(input: {
  readonly pageUrl?: string;
  readonly marks: readonly AnnotationMark[];
  readonly pins: readonly AnnotationPin[];
}): {
  readonly hasRedactions: boolean;
  readonly pageUrl?: string;
  readonly pins: readonly AnnotationPin[];
} {
  const covers = input.marks.filter((mark) => mark.kind === 'cover');
  if (covers.length === 0) {
    return {
      hasRedactions: false,
      pageUrl: input.pageUrl,
      pins: input.pins,
    };
  }

  let sanitizedUrl = input.pageUrl;
  if (sanitizedUrl) {
    try {
      const parsed = new URL(sanitizedUrl);
      parsed.search = '';
      parsed.hash = '';
      sanitizedUrl = parsed.toString();
    } catch {
      sanitizedUrl = sanitizedUrl.split(/[?#]/)[0] ?? sanitizedUrl;
    }
  }

  const sanitizedPins = input.pins.map((pin) => {
    const covered =
      isPointCoveredByRedaction(pin.point, covers, pin.pageNumber) ||
      (pin.rect ? isRectCoveredByRedaction(pin.rect, covers, pin.pageNumber) : false);
    if (!covered) {
      return {
        ...pin,
        pageUrl: pin.pageUrl && sanitizedUrl ? sanitizedUrl : pin.pageUrl,
      };
    }
    return {
      ...pin,
      targetLabel: undefined,
      targetText: undefined,
      targetSelector: undefined,
      pageUrl: sanitizedUrl,
    };
  });

  return {
    hasRedactions: true,
    pageUrl: sanitizedUrl,
    pins: sanitizedPins,
  };
}

/** Renumbers pins cleanly 1..N while keeping order stable. */
export function renumberPins(pins: readonly AnnotationPin[]): readonly AnnotationPin[] {
  return pins.map((pin, index) => (pin.number === index + 1 ? pin : { ...pin, number: index + 1 }));
}
