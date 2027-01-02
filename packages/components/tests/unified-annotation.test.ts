// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import {
  clearAnnotationDraft,
  commitAnnotationMutation,
  duplicateMark,
  eraseMarksAlongSegment,
  formatUnifiedAnnotationComment,
  getAnnotationDraft,
  hasUnsentAnnotationChanges,
  hitTestMarks,
  markAnnotationDraftExported,
  redoAnnotationDraft,
  renumberPins,
  resetAnnotationDraftHard,
  resizeMark,
  sanitizeExportMetadata,
  translateMark,
  undoAnnotationDraft,
  type AnnotationMark,
  type AnnotationPin,
} from '../src/components/annotation';

describe('unified annotation geometry & partial-stroke eraser', () => {
  it('cuts only the erased portion of a freehand stroke into two surviving segments', () => {
    const stroke: AnnotationMark = {
      id: 'pen_1',
      kind: 'pen',
      color: '#e5484d',
      strokeWidth: 3,
      points: [
        { x: 0, y: 50 },
        { x: 100, y: 50 },
        { x: 200, y: 50 },
      ],
    };

    const result = eraseMarksAlongSegment([stroke], { x: 100, y: 40 }, { x: 100, y: 60 }, 12);
    expect(result.changed).toBe(true);
    expect(result.marks).toHaveLength(2);
    const [left, right] = result.marks;
    expect(left?.kind).toBe('pen');
    expect(right?.kind).toBe('pen');
    if (left?.kind === 'pen' && right?.kind === 'pen') {
      expect(left.points[0]!.x).toBe(0);
      expect(left.points[left.points.length - 1]!.x).toBeLessThan(90);
      expect(right.points[0]!.x).toBeGreaterThan(110);
      expect(right.points[right.points.length - 1]!.x).toBe(200);
    }
  });

  it('removes shapes whole when intersected by the eraser while respecting pageNumber isolation', () => {
    const page1Rect: AnnotationMark = {
      id: 'rect_1',
      kind: 'rectangle',
      color: '#0090ff',
      strokeWidth: 3,
      rect: { x: 20, y: 20, width: 80, height: 60 },
      pageNumber: 1,
    };
    const page2Rect: AnnotationMark = {
      id: 'rect_2',
      kind: 'rectangle',
      color: '#0090ff',
      strokeWidth: 3,
      rect: { x: 20, y: 20, width: 80, height: 60 },
      pageNumber: 2,
    };

    const result = eraseMarksAlongSegment(
      [page1Rect, page2Rect],
      { x: 20, y: 50 },
      { x: 20, y: 50 },
      10,
      1
    );
    expect(result.changed).toBe(true);
    expect(result.marks.map((m) => m.id)).toEqual(['rect_2']);
  });

  it('supports hit-testing, translating, resizing, and Option-duplicating marks', () => {
    const arrow: AnnotationMark = {
      id: 'arrow_1',
      kind: 'arrow',
      color: '#f76b15',
      strokeWidth: 3,
      start: { x: 10, y: 10 },
      end: { x: 110, y: 10 },
    };

    expect(hitTestMarks([arrow], { x: 60, y: 12 })?.id).toBe('arrow_1');
    const moved = translateMark(arrow, 15, 25);
    expect(moved.kind === 'arrow' && moved.start).toEqual({ x: 25, y: 35 });

    const resized = resizeMark(moved, 'end', { x: 200, y: 90 });
    expect(resized.kind === 'arrow' && resized.end).toEqual({ x: 200, y: 90 });

    const copy = duplicateMark(arrow, { x: 10, y: 10 });
    expect(copy.id).not.toBe(arrow.id);
    expect(copy.kind === 'arrow' && copy.start).toEqual({ x: 20, y: 20 });
  });
});

describe('cover-up privacy redaction', () => {
  it('strips URL query parameters and covered element metadata whenever a cover box is present', () => {
    const cover: AnnotationMark = {
      id: 'cover_1',
      kind: 'cover',
      color: '#18181b',
      rect: { x: 100, y: 100, width: 140, height: 40 },
    };
    const coveredPin: AnnotationPin = {
      id: 'pin_1',
      number: 1,
      point: { x: 150, y: 120 },
      rect: { x: 110, y: 105, width: 80, height: 24 },
      comment: 'Hide this token',
      targetLabel: 'code#api-key',
      targetText: 'sk-live-secret-123',
      targetSelector: '#api-key',
      pageUrl: 'http://localhost:5173/settings?token=secret-abc#frag',
    };
    const uncoveredPin: AnnotationPin = {
      id: 'pin_2',
      number: 2,
      point: { x: 20, y: 20 },
      comment: 'Adjust header padding',
      targetLabel: 'h1',
      targetText: 'Workspace Settings',
      pageUrl: 'http://localhost:5173/settings?token=secret-abc#frag',
    };

    const sanitized = sanitizeExportMetadata({
      pageUrl: 'http://localhost:5173/settings?token=secret-abc#frag',
      marks: [cover],
      pins: [coveredPin, uncoveredPin],
    });

    expect(sanitized.hasRedactions).toBe(true);
    expect(sanitized.pageUrl).toBe('http://localhost:5173/settings');
    expect(sanitized.pins[0]?.targetLabel).toBeUndefined();
    expect(sanitized.pins[0]?.targetText).toBeUndefined();
    expect(sanitized.pins[0]?.targetSelector).toBeUndefined();
    expect(sanitized.pins[1]?.targetLabel).toBe('h1');
    expect(sanitized.pins[1]?.pageUrl).toBe('http://localhost:5173/settings');

    const summary = formatUnifiedAnnotationComment({
      pageUrl: 'http://localhost:5173/settings?token=secret-abc#frag',
      marks: [cover],
      pins: [coveredPin, uncoveredPin],
    });
    expect(summary).not.toContain('secret-abc');
    expect(summary).not.toContain('sk-live-secret-123');
    expect(summary).not.toContain('api-key');
    expect(summary).toContain('http://localhost:5173/settings');
    expect(summary).toContain('#1: Hide this token');
    expect(summary).toContain('#2 (h1 · "Workspace Settings"): Adjust header padding');
  });
});

describe('unified annotation draft persistence & undo/redo', () => {
  const surfaceKey = 'test:surface:draft';

  afterEach(() => {
    resetAnnotationDraftHard(surfaceKey);
  });

  it('tracks undo/redo, unsent state, renumbers pins, and persists across sessionStorage', () => {
    const initial = getAnnotationDraft(surfaceKey);
    expect(hasUnsentAnnotationChanges(initial)).toBe(false);

    const afterAdd = commitAnnotationMutation(surfaceKey, (cur) => ({
      marks: [
        ...cur.marks,
        {
          id: 'rect_1',
          kind: 'rectangle',
          color: '#e5484d',
          strokeWidth: 3,
          rect: { x: 10, y: 10, width: 50, height: 50 },
        },
      ],
      pins: [
        ...cur.pins,
        { id: 'p1', number: 1, point: { x: 10, y: 10 }, comment: 'First' },
        { id: 'p2', number: 2, point: { x: 40, y: 40 }, comment: 'Second' },
      ],
    }));

    expect(afterAdd.marks).toHaveLength(1);
    expect(afterAdd.pins).toHaveLength(2);
    expect(hasUnsentAnnotationChanges(afterAdd)).toBe(true);

    const afterDeletePin1 = commitAnnotationMutation(surfaceKey, (cur) => ({
      marks: cur.marks,
      pins: renumberPins(cur.pins.filter((p) => p.id !== 'p1')),
    }));
    expect(afterDeletePin1.pins).toHaveLength(1);
    expect(afterDeletePin1.pins[0]?.number).toBe(1);
    expect(afterDeletePin1.pins[0]?.id).toBe('p2');

    const undone = undoAnnotationDraft(surfaceKey);
    expect(undone.pins).toHaveLength(2);

    const redone = redoAnnotationDraft(surfaceKey);
    expect(redone.pins).toHaveLength(1);

    const exported = markAnnotationDraftExported(surfaceKey);
    expect(hasUnsentAnnotationChanges(exported)).toBe(false);

    const cleared = clearAnnotationDraft(surfaceKey);
    expect(cleared.marks).toHaveLength(0);
    expect(cleared.pins).toHaveLength(0);
  });
});
