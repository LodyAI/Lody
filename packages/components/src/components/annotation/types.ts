/**
 * Shared types for Lody's unified cleanroom annotation engine.
 *
 * One data model serves web previews, images, video frames, PDFs, Office/CSV
 * documents, and full-screen image viewers. Coordinates are always stored in
 * the target content's logical space (natural image pixels, PDF unscaled page
 * units, or document-relative web coordinates) so marks stay anchored across
 * scroll, resize, and zoom.
 */

export type AnnotationTool =
  | 'comment'
  | 'select'
  | 'pen'
  | 'highlight'
  | 'arrow'
  | 'line'
  | 'rectangle'
  | 'ellipse'
  | 'text'
  | 'cover'
  | 'eraser';

export type EraserSizeLevel = 1 | 2 | 3 | 4 | 5;

export const ERASER_SIZE_RADII: Readonly<Record<EraserSizeLevel, number>> = {
  1: 6,
  2: 12,
  3: 20,
  4: 32,
  5: 48,
};

export interface AnnotationPoint {
  readonly x: number;
  readonly y: number;
}

export interface AnnotationRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface AnnotationMarkBase {
  readonly id: string;
  readonly color: string;
  /** Optional 1-indexed page number for multi-page documents such as PDFs. */
  readonly pageNumber?: number;
}

export interface PenMark extends AnnotationMarkBase {
  readonly kind: 'pen';
  readonly points: readonly AnnotationPoint[];
  readonly strokeWidth: number;
}

export interface HighlightMark extends AnnotationMarkBase {
  readonly kind: 'highlight';
  readonly points: readonly AnnotationPoint[];
  readonly strokeWidth: number;
}

export interface LineMark extends AnnotationMarkBase {
  readonly kind: 'line';
  readonly start: AnnotationPoint;
  readonly end: AnnotationPoint;
  readonly strokeWidth: number;
}

export interface ArrowMark extends AnnotationMarkBase {
  readonly kind: 'arrow';
  readonly start: AnnotationPoint;
  readonly end: AnnotationPoint;
  readonly strokeWidth: number;
}

export interface RectangleMark extends AnnotationMarkBase {
  readonly kind: 'rectangle';
  readonly rect: AnnotationRect;
  readonly strokeWidth: number;
}

export interface EllipseMark extends AnnotationMarkBase {
  readonly kind: 'ellipse';
  readonly rect: AnnotationRect;
  readonly strokeWidth: number;
}

export interface CoverMark extends AnnotationMarkBase {
  readonly kind: 'cover';
  readonly rect: AnnotationRect;
}

export interface TextMark extends AnnotationMarkBase {
  readonly kind: 'text';
  readonly rect: AnnotationRect;
  readonly text: string;
  readonly fontSize: number;
}

export type AnnotationMark =
  | PenMark
  | HighlightMark
  | LineMark
  | ArrowMark
  | RectangleMark
  | EllipseMark
  | CoverMark
  | TextMark;

export interface AnnotationPin {
  readonly id: string;
  readonly number: number;
  readonly point: AnnotationPoint;
  readonly rect?: AnnotationRect;
  readonly comment: string;
  readonly targetLabel?: string;
  readonly targetText?: string;
  readonly targetSelector?: string;
  readonly pageNumber?: number;
  readonly pageUrl?: string;
  /** Optional persisted visual-comment ID when backed by Loro preview comments. */
  readonly sourceCommentId?: string;
}

export interface AnnotationSnapshot {
  readonly marks: readonly AnnotationMark[];
  readonly pins: readonly AnnotationPin[];
}

export interface AnnotationDocumentState extends AnnotationSnapshot {
  readonly revision: number;
  readonly lastExportedRevision: number;
  readonly past: readonly AnnotationSnapshot[];
  readonly future: readonly AnnotationSnapshot[];
}

export type ResizeHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'start' | 'end';

export interface ResolvedPinTarget {
  readonly rect?: AnnotationRect;
  readonly targetLabel?: string;
  readonly targetText?: string;
  readonly targetSelector?: string;
  readonly pageUrl?: string;
}

/**
 * Fixed ink values (never theme tokens) because marks travel with exported
 * snapshots across light and dark surfaces.
 */
export const ANNOTATION_PALETTE = [
  { id: 'red', label: 'Red', value: '#e5484d' },
  { id: 'orange', label: 'Orange', value: '#f76b15' },
  { id: 'amber', label: 'Amber', value: '#f5a623' },
  { id: 'emerald', label: 'Green', value: '#2da44e' },
  { id: 'sky', label: 'Blue', value: '#0090ff' },
  { id: 'violet', label: 'Purple', value: '#8e4ec6' },
  { id: 'ink', label: 'Black', value: '#18181b' },
  { id: 'chalk', label: 'White', value: '#ffffff' },
] as const;

export const DEFAULT_ANNOTATION_COLOR = ANNOTATION_PALETTE[0].value;
export const DEFAULT_COVER_COLOR = '#18181b';
export const DEFAULT_STROKE_WIDTH = 3;
export const DEFAULT_HIGHLIGHT_WIDTH = 18;
export const DEFAULT_TEXT_FONT_SIZE = 20;
export const HANDWRITTEN_FONT_FAMILY =
  "'Excalifont', 'Segoe Print', 'Bradley Hand', 'Chalkboard SE', cursive";

export function createAnnotationId(prefix = 'mark'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
  }
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

export function createEmptyDocumentState(): AnnotationDocumentState {
  return {
    marks: [],
    pins: [],
    revision: 0,
    lastExportedRevision: 0,
    past: [],
    future: [],
  };
}
