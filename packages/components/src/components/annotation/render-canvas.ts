import type { AnnotationMark, AnnotationPin, AnnotationPoint } from './types';
import { HANDWRITTEN_FONT_FAMILY } from './types';
import { sanitizeExportMetadata } from './geometry';

function traceSmoothedPolyline(
  context: CanvasRenderingContext2D,
  points: readonly AnnotationPoint[]
) {
  if (points.length === 0) return;
  context.beginPath();
  context.moveTo(points[0]!.x, points[0]!.y);
  if (points.length === 1) {
    context.lineTo(points[0]!.x + 0.01, points[0]!.y + 0.01);
    return;
  }
  if (points.length === 2) {
    context.lineTo(points[1]!.x, points[1]!.y);
    return;
  }
  for (let i = 1; i < points.length - 1; i += 1) {
    const midX = (points[i]!.x + points[i + 1]!.x) / 2;
    const midY = (points[i]!.y + points[i + 1]!.y) / 2;
    context.quadraticCurveTo(points[i]!.x, points[i]!.y, midX, midY);
  }
  const last = points[points.length - 1]!;
  context.lineTo(last.x, last.y);
}

function wrapTextLines(
  context: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string[] {
  const safeMaxWidth = Math.max(24, maxWidth);
  const result: string[] = [];
  for (const paragraph of text.split('\n')) {
    const words = paragraph.split(/(\s+)/);
    let current = '';
    for (const token of words) {
      if (!token) continue;
      const candidate = current + token;
      if (current && context.measureText(candidate).width > safeMaxWidth) {
        result.push(current.trimEnd());
        current = token.trimStart();
      } else {
        current = candidate;
      }
    }
    result.push(current);
  }
  return result;
}

/**
 * Renders unified vector marks and numbered pin badges onto a 2D canvas.
 * Coordinates are transformed by `scaleX` / `scaleY` (and optional `offsetX` / `offsetY`)
 * so exported snapshots match the live interactive SVG layer 1:1.
 */
export function renderAnnotationsToCanvas(
  context: CanvasRenderingContext2D,
  marks: readonly AnnotationMark[],
  pins: readonly AnnotationPin[],
  options: {
    readonly scaleX?: number;
    readonly scaleY?: number;
    readonly offsetX?: number;
    readonly offsetY?: number;
    readonly pageNumber?: number;
  } = {}
): void {
  const scaleX = options.scaleX ?? 1;
  const scaleY = options.scaleY ?? scaleX;
  const avgScale = (scaleX + scaleY) / 2;
  const offsetX = options.offsetX ?? 0;
  const offsetY = options.offsetY ?? 0;

  const pageMarks =
    options.pageNumber !== undefined
      ? marks.filter((m) => m.pageNumber === options.pageNumber)
      : marks;
  const pagePins =
    options.pageNumber !== undefined
      ? pins.filter((p) => p.pageNumber === options.pageNumber)
      : pins;

  context.save();
  context.translate(-offsetX * scaleX, -offsetY * scaleY);
  context.scale(scaleX, scaleY);
  context.lineCap = 'round';
  context.lineJoin = 'round';

  for (const mark of pageMarks) {
    context.save();
    switch (mark.kind) {
      case 'highlight': {
        context.globalAlpha = 0.36;
        context.strokeStyle = mark.color;
        context.lineWidth = mark.strokeWidth;
        traceSmoothedPolyline(context, mark.points);
        context.stroke();
        break;
      }
      case 'pen': {
        context.strokeStyle = mark.color;
        context.lineWidth = mark.strokeWidth;
        traceSmoothedPolyline(context, mark.points);
        context.stroke();
        break;
      }
      case 'line': {
        context.strokeStyle = mark.color;
        context.lineWidth = mark.strokeWidth;
        context.beginPath();
        context.moveTo(mark.start.x, mark.start.y);
        context.lineTo(mark.end.x, mark.end.y);
        context.stroke();
        break;
      }
      case 'arrow': {
        context.strokeStyle = mark.color;
        context.lineWidth = mark.strokeWidth;
        context.beginPath();
        context.moveTo(mark.start.x, mark.start.y);
        context.lineTo(mark.end.x, mark.end.y);
        const angle = Math.atan2(mark.end.y - mark.start.y, mark.end.x - mark.start.x);
        const headLength = Math.max(12, mark.strokeWidth * 4.5);
        for (const delta of [-Math.PI / 6, Math.PI / 6]) {
          context.moveTo(mark.end.x, mark.end.y);
          context.lineTo(
            mark.end.x - headLength * Math.cos(angle + delta),
            mark.end.y - headLength * Math.sin(angle + delta)
          );
        }
        context.stroke();
        break;
      }
      case 'rectangle': {
        context.strokeStyle = mark.color;
        context.lineWidth = mark.strokeWidth;
        context.strokeRect(mark.rect.x, mark.rect.y, mark.rect.width, mark.rect.height);
        break;
      }
      case 'ellipse': {
        context.strokeStyle = mark.color;
        context.lineWidth = mark.strokeWidth;
        context.beginPath();
        context.ellipse(
          mark.rect.x + mark.rect.width / 2,
          mark.rect.y + mark.rect.height / 2,
          Math.max(1, mark.rect.width / 2),
          Math.max(1, mark.rect.height / 2),
          0,
          0,
          Math.PI * 2
        );
        context.stroke();
        break;
      }
      case 'cover': {
        context.fillStyle = mark.color;
        context.fillRect(mark.rect.x, mark.rect.y, mark.rect.width, mark.rect.height);
        break;
      }
      case 'text': {
        const content = mark.text.trimEnd();
        if (content) {
          context.font = `400 ${mark.fontSize}px ${HANDWRITTEN_FONT_FAMILY}`;
          context.fillStyle = mark.color;
          context.textBaseline = 'top';
          const lines = wrapTextLines(context, content, mark.rect.width - 8);
          const lineHeight = mark.fontSize * 1.28;
          lines.forEach((line, idx) => {
            context.fillText(line, mark.rect.x + 4, mark.rect.y + 4 + idx * lineHeight);
          });
        }
        break;
      }
    }
    context.restore();
  }

  // Render numbered pin comments in calm neutral ink so they stay legible on any background.
  for (const pin of pagePins) {
    context.save();
    if (pin.rect && pin.rect.width > 2 && pin.rect.height > 2) {
      context.fillStyle = 'rgba(113, 113, 122, 0.12)';
      context.strokeStyle = 'rgba(82, 82, 91, 0.65)';
      context.lineWidth = 1.5 / Math.max(0.5, Math.min(2, avgScale));
      context.fillRect(pin.rect.x, pin.rect.y, pin.rect.width, pin.rect.height);
      context.strokeRect(pin.rect.x, pin.rect.y, pin.rect.width, pin.rect.height);
    }
    const radius = 12;
    context.beginPath();
    context.arc(pin.point.x, pin.point.y, radius, 0, Math.PI * 2);
    context.fillStyle = '#27272a';
    context.fill();
    context.lineWidth = 2;
    context.strokeStyle = '#ffffff';
    context.stroke();

    context.fillStyle = '#ffffff';
    context.font = '600 12px Inter, system-ui, sans-serif';
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    context.fillText(String(pin.number), pin.point.x, pin.point.y + 0.5);
    context.restore();
  }

  context.restore();
}

/**
 * Formats a concise, privacy-scrubbed summary of unified annotations and numbered
 * pins for Lody's chat composer (`DocumentSelection`).
 */
export function formatUnifiedAnnotationComment(input: {
  readonly pageUrl?: string;
  readonly marks: readonly AnnotationMark[];
  readonly pins: readonly AnnotationPin[];
}): string {
  const sanitized = sanitizeExportMetadata(input);
  const lines: string[] = [];

  if (sanitized.pageUrl) {
    lines.push(`Page: ${sanitized.pageUrl}`);
  }

  if (sanitized.hasRedactions) {
    lines.push('Redacted regions are covered in the attached image.');
  }

  const textLabels = input.marks
    .filter((mark): mark is Extract<AnnotationMark, { kind: 'text' }> => mark.kind === 'text')
    .map((mark) => mark.text.trim())
    .filter(Boolean);

  if (sanitized.pins.length > 0) {
    for (const pin of sanitized.pins) {
      const targetParts = [
        pin.pageNumber ? `Page ${pin.pageNumber}` : null,
        pin.targetLabel ? pin.targetLabel : null,
        pin.targetText ? `"${pin.targetText.slice(0, 120)}"` : null,
      ].filter(Boolean);
      const header =
        targetParts.length > 0 ? `#${pin.number} (${targetParts.join(' · ')})` : `#${pin.number}`;
      const body = pin.comment.trim() || 'Marked region';
      lines.push(`${header}: ${body}`);
    }
  }

  if (textLabels.length > 0) {
    lines.push(`Labels: ${textLabels.map((label) => `"${label}"`).join(', ')}`);
  }

  if (lines.length === 0 && input.marks.length > 0) {
    lines.push('Annotated visual preview attached.');
  }

  return lines.join('\n');
}
