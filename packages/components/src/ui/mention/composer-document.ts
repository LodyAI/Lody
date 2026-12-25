import {
  $createLineBreakNode,
  $createParagraphNode,
  $createRangeSelection,
  $createTextNode,
  $getNearestNodeFromDOMNode,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isLineBreakNode,
  $isNodeSelection,
  $isRangeSelection,
  $isTextNode,
  $setSelection,
  CLEAR_HISTORY_COMMAND,
  HISTORY_MERGE_TAG,
  HISTORY_PUSH_TAG,
  SKIP_DOM_SELECTION_TAG,
  type ElementNode,
  type LexicalEditor,
  type LexicalNode,
  type PointType,
  type TextNode,
} from 'lexical';
import type { HistoryState } from '@lexical/history';
import { dropOverlappingRanges } from '@lody/shared';
import {
  applyMentionSplice,
  areMentionsEqual,
  resolveMentionInsertPrefix,
} from './mention-input-core';
import {
  $createMentionNode,
  $isMentionNode,
  type MentionDecoratorNode,
  type MentionNodeRange,
} from './mention-node';

/**
 * The one boundary between the composer's string model (text plus UTF-16,
 * half-open mention ranges) and its Lexical document: a single paragraph of
 * text, line breaks and mention nodes. Every offset and programmatic edit the
 * composer computes goes through these functions, so the string, ranges,
 * selection and `@lexical/history` cannot disagree.
 *
 * Invariants owned here:
 * - `@lexical/history` (bounded by `COMPOSER_HISTORY_MAX_DEPTH`) is the single
 *   undo/redo owner for every composer edit.
 * - `reset` is the ONLY transaction that clears history, and it immediately
 *   re-anchors `history.current` to the newly written `EditorState` so the
 *   next user edit is always undoable.
 * - `hydrate-mentions` never clears history, aborts while composing or when
 *   `expectedText` no longer matches, and merges into `history.current`.
 */

export const COMPOSER_HISTORY_MAX_DEPTH = 100;

export type ComposerMentionRange = MentionNodeRange;

export type ComposerMentionSpec = Omit<ComposerMentionRange, 'start' | 'end'>;

export type ComposerValue<M extends ComposerMentionRange = ComposerMentionRange> = {
  text: string;
  mentions: M[];
};

export type SelectionOffsets = { start: number; end: number };

export type ComposerSpliceEdit = {
  /** Start of replaced span; defaults to end of the live text. */
  readonly replaceStart?: number;
  /** End of replaced span; defaults to `replaceStart` (pure insert). */
  readonly replaceEnd?: number;
  /** Insert a leading space unless preceded by whitespace or at start of text. */
  readonly separate?: boolean;
  readonly prefix?: string;
  readonly text: string;
  readonly suffix?: string;
  /** Committed chip covering `text` (excluding `prefix`/`suffix`). */
  readonly commitMention?: ComposerMentionSpec;
  /** Ranges relative to `text`, committed without an enclosing mention. */
  readonly mentions?: readonly ComposerMentionRange[];
};

export type ComposerTransaction =
  | ({
      readonly kind: 'splice';
      readonly history: 'push' | 'merge';
    } & ComposerSpliceEdit)
  | {
      readonly kind: 'batch-splice';
      readonly splices: readonly ComposerSpliceEdit[];
      readonly history: 'push';
    }
  | {
      readonly kind: 'reset';
      readonly text: string;
      readonly mentions: readonly ComposerMentionRange[];
      readonly selection?: SelectionOffsets;
    }
  | {
      readonly kind: 'hydrate-mentions';
      readonly expectedText: string;
      readonly mentions: readonly ComposerMentionRange[];
    };

export type ComposerTransactionOptions = {
  /** Tag attached only to `reset` updates so update listeners can skip echo publishing. */
  readonly syncTag?: string;
  /** When false, attaches `SKIP_DOM_SELECTION_TAG` so background updates do not steal focus. */
  readonly focusDomSelection?: boolean;
};

const isOffset = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;

/**
 * Ranges that still describe a real region of `text`, ordered, without overlaps.
 * Same rule as persisted ranges (`sanitizeMentionRanges`), except that a kind is
 * optional here: a range committed by a menu item may carry none.
 */
export function sanitizeComposerMentions<M extends ComposerMentionRange>(
  text: string,
  mentions: readonly M[]
): M[] {
  const valid = mentions.filter(
    (mention) =>
      isOffset(mention.start) &&
      isOffset(mention.end) &&
      mention.end > mention.start &&
      mention.end <= text.length &&
      typeof mention.value === 'string' &&
      mention.value.length > 0
  );
  return dropOverlappingRanges(valid);
}

function appendPlainText(paragraph: ElementNode, text: string) {
  const lines = text.split('\n');
  lines.forEach((line, index) => {
    if (index > 0) paragraph.append($createLineBreakNode());
    if (line.length > 0) paragraph.append($createTextNode(line));
  });
}

/** A real editable caret target at the left edge, without adding a character. */
export function $ensureMentionCaretTarget(mention: MentionDecoratorNode): TextNode {
  const previous = mention.getPreviousSibling();
  if ($isTextNode(previous) && !$isMentionNode(previous)) return previous;
  // Normalization removes ordinary empty text nodes; keep this one available
  // after a line break, at document start, or between adjacent references.
  const text = $createTextNode('').toggleUnmergeable();
  mention.insertBefore(text);
  return text;
}

/** Replace the whole document with `text` and its mention ranges. */
export function $writeComposerValue<M extends ComposerMentionRange>(
  text: string,
  mentions: readonly M[]
): void {
  const root = $getRoot();
  root.clear();
  const paragraph = $createParagraphNode();
  let cursor = 0;
  for (const mention of sanitizeComposerMentions(text, mentions)) {
    appendPlainText(paragraph, text.slice(cursor, mention.start));
    const node = $createMentionNode(text.slice(mention.start, mention.end), mention);
    paragraph.append(node);
    $ensureMentionCaretTarget(node);
    cursor = mention.end;
  }
  appendPlainText(paragraph, text.slice(cursor));
  root.append(paragraph);
}

function $paragraphs(): ElementNode[] {
  return $getRoot()
    .getChildren()
    .filter((node): node is ElementNode => $isElementNode(node));
}

function nodeLength(node: LexicalNode): number {
  if ($isLineBreakNode(node)) return 1;
  return node.getTextContentSize();
}

/** Read the document back as the composer's string and ranges. */
export function $readComposerValue<
  M extends ComposerMentionRange = ComposerMentionRange,
>(): ComposerValue<M> {
  let text = '';
  const mentions: M[] = [];
  $paragraphs().forEach((paragraph, index) => {
    // The editor keeps one paragraph; tolerate more by joining them with a
    // newline so no input is lost if one ever appears.
    if (index > 0) text += '\n';
    for (const child of paragraph.getChildren()) {
      if ($isLineBreakNode(child)) {
        text += '\n';
      } else if ($isMentionNode(child)) {
        const content = child.getTextContent();
        mentions.push({
          ...(child.getRange() as M),
          start: text.length,
          end: text.length + content.length,
        });
        text += content;
      } else {
        text += child.getTextContent();
      }
    }
  });
  return { text, mentions };
}

/** Offset of the start of `node` in the composer string. */
function $nodeStartOffset(node: LexicalNode): number {
  let offset = 0;
  const paragraphs = $paragraphs();
  for (let index = 0; index < paragraphs.length; index += 1) {
    const paragraph = paragraphs[index]!;
    if (index > 0) offset += 1;
    for (const child of paragraph.getChildren()) {
      if (child.is(node)) return offset;
      offset += nodeLength(child);
    }
    if (paragraph.is(node)) return offset - paragraph.getTextContentSize();
  }
  return offset;
}

/** Map a Lexical selection point to a composer-string offset. */
export function $pointToOffset(point: PointType): number {
  const node = point.getNode();
  if (point.type === 'text') return $nodeStartOffset(node) + point.offset;
  if ($isElementNode(node)) {
    if (node.is($getRoot())) {
      const paragraphs = $paragraphs();
      let offset = 0;
      for (let index = 0; index < point.offset && index < paragraphs.length; index += 1) {
        offset += (index > 0 ? 1 : 0) + paragraphLength(paragraphs[index]!);
      }
      return offset;
    }
    let offset = $paragraphStartOffset(node);
    const children = node.getChildren();
    for (let index = 0; index < point.offset && index < children.length; index += 1) {
      offset += nodeLength(children[index]!);
    }
    return offset;
  }
  return $nodeStartOffset(node);
}

function paragraphLength(paragraph: ElementNode): number {
  return paragraph.getChildren().reduce((sum, child) => sum + nodeLength(child), 0);
}

function $paragraphStartOffset(target: ElementNode): number {
  let offset = 0;
  const paragraphs = $paragraphs();
  for (let index = 0; index < paragraphs.length; index += 1) {
    const paragraph = paragraphs[index]!;
    if (index > 0) offset += 1;
    if (paragraph.is(target)) return offset;
    offset += paragraphLength(paragraph);
  }
  return offset;
}

type PointTarget = { key: string; offset: number; type: 'text' | 'element' };

/**
 * Map a composer-string offset to a Lexical point. An offset inside a chip moves
 * to the chip's nearer edge, as a collapsed caret never rests inside a mention.
 */
export function $offsetToPoint(rawOffset: number): PointTarget {
  const paragraphs = $paragraphs();
  if (paragraphs.length === 0) {
    const paragraph = $createParagraphNode();
    $getRoot().append(paragraph);
    paragraphs.push(paragraph);
  }
  let offset = Math.max(0, rawOffset);
  let base = 0;
  for (let index = 0; index < paragraphs.length; index += 1) {
    const paragraph = paragraphs[index]!;
    if (index > 0) base += 1;
    const children = paragraph.getChildren();
    let accumulated = base;
    for (let childIndex = 0; childIndex < children.length; childIndex += 1) {
      const child = children[childIndex]!;
      const length = nodeLength(child);
      if ($isTextNode(child) && !$isMentionNode(child)) {
        if (offset >= accumulated && offset <= accumulated + length) {
          return { key: child.getKey(), offset: offset - accumulated, type: 'text' };
        }
      } else {
        if ($isMentionNode(child) && offset > accumulated && offset < accumulated + length) {
          offset =
            offset - accumulated <= accumulated + length - offset
              ? accumulated
              : accumulated + length;
        }
        if (offset === accumulated) {
          return { key: paragraph.getKey(), offset: childIndex, type: 'element' };
        }
      }
      accumulated += length;
    }
    const isLast = index === paragraphs.length - 1;
    if (offset <= accumulated || isLast) {
      return { key: paragraph.getKey(), offset: children.length, type: 'element' };
    }
    base = accumulated;
  }
  const last = paragraphs[paragraphs.length - 1]!;
  return { key: last.getKey(), offset: last.getChildrenSize(), type: 'element' };
}

/** The current selection as composer-string offsets, or null without one. */
export function $readSelectionOffsets(): SelectionOffsets | null {
  const selection = $getSelection();
  if ($isRangeSelection(selection)) {
    const anchor = $pointToOffset(selection.anchor);
    const focus = $pointToOffset(selection.focus);
    return { start: Math.min(anchor, focus), end: Math.max(anchor, focus) };
  }
  if ($isNodeSelection(selection)) {
    const nodes = selection.getNodes();
    if (nodes.length === 0) return null;
    const starts = nodes.map((node) => $nodeStartOffset(node));
    const ends = nodes.map((node, index) => starts[index]! + nodeLength(node));
    return { start: Math.min(...starts), end: Math.max(...ends) };
  }
  return null;
}

/** Select `start..end` (composer-string offsets), clamped to the text. */
export function $setSelectionOffsets(start: number, end: number = start): void {
  const total = $readComposerValue().text.length;
  const anchor = $offsetToPoint(Math.min(start, total));
  const focus = start === end ? anchor : $offsetToPoint(Math.min(end, total));
  const selection = $createRangeSelection();
  selection.anchor.set(anchor.key, anchor.offset, anchor.type);
  selection.focus.set(focus.key, focus.offset, focus.type);
  $setSelection(selection);
}

/** Current string offsets of every mention node, by node key. */
export function $readMentionOffsets(): Record<string, SelectionOffsets> {
  const offsets: Record<string, SelectionOffsets> = {};
  let text = 0;
  $paragraphs().forEach((paragraph, index) => {
    if (index > 0) text += 1;
    for (const child of paragraph.getChildren()) {
      const length = nodeLength(child);
      if ($isMentionNode(child)) offsets[child.getKey()] = { start: text, end: text + length };
      text += length;
    }
  });
  return offsets;
}

/**
 * Map a live DOM selection point inside the editor to a composer-string offset.
 * The browser moves the DOM caret before Lexical hears `selectionchange`, so a
 * key handler that needs today's caret, as a textarea's `selectionStart` gave
 * it, reads the DOM rather than the last editor state.
 */
export function $domPointToOffset(
  editor: LexicalEditor,
  domNode: Node,
  domOffset: number
): number | null {
  const root = editor.getRootElement();
  if (!root || !root.contains(domNode)) return null;
  if (domNode === root) {
    const paragraphs = $paragraphs();
    let offset = 0;
    for (let index = 0; index < domOffset && index < paragraphs.length; index += 1) {
      offset += (index > 0 ? 1 : 0) + paragraphLength(paragraphs[index]!);
    }
    return offset;
  }
  const node = $getNearestNodeFromDOMNode(domNode);
  if (!node) return null;
  if ($isMentionNode(node)) {
    // A point inside a chip's own DOM sits on one of its edges.
    const start = $nodeStartOffset(node);
    const chip = editor.getElementByKey(node.getKey());
    const atStart =
      !!chip && domOffset === 0 && (domNode === chip || chip.firstChild?.contains(domNode));
    return atStart ? start : start + nodeLength(node);
  }
  if ($isTextNode(node)) {
    return $nodeStartOffset(node) + Math.min(domOffset, node.getTextContentSize());
  }
  if ($isLineBreakNode(node)) return $nodeStartOffset(node) + (domOffset > 0 ? 1 : 0);
  if ($isElementNode(node)) {
    const element = editor.getElementByKey(node.getKey());
    let offset = $paragraphStartOffset(node);
    if (!element) return offset;
    const children = node.getChildren();
    for (let index = 0; index < domOffset && index < element.childNodes.length; index += 1) {
      const childNode = element.childNodes[index]!;
      const child = children.find(
        (candidate) => editor.getElementByKey(candidate.getKey()) === childNode
      );
      if (child) offset += nodeLength(child);
    }
    return offset;
  }
  return null;
}

/**
 * Ensure `@lexical/history` holds the current `EditorState` as its baseline.
 * Without an anchored `current`, `@lexical/history`'s `getUndoEntry` returns
 * `null` and drops the very next edit's pre-state, making the first edit
 * impossible to undo.
 */
export function anchorComposerHistory(editor: LexicalEditor, history: HistoryState): void {
  if (history.current === null) {
    history.current = { editor, editorState: editor.getEditorState() };
  }
}

/** Clear undo/redo stacks and anchor the current state as the new undo base. */
export function resetComposerHistory(editor: LexicalEditor, history: HistoryState): void {
  editor.dispatchCommand(CLEAR_HISTORY_COMMAND, undefined);
  history.current = { editor, editorState: editor.getEditorState() };
}

function mergeHydratedComposerMentions<M extends ComposerMentionRange>(
  text: string,
  existing: readonly M[],
  incoming: readonly M[]
): M[] {
  const validIncoming = sanitizeComposerMentions(text, incoming);
  if (validIncoming.length === 0) return [...existing];
  const kept = [...existing];
  const overlapsExisting = (start: number, end: number) =>
    kept.some((range) => start < range.end && end > range.start);
  for (const mention of validIncoming) {
    if (overlapsExisting(mention.start, mention.end)) continue;
    kept.push(mention);
  }
  return kept.sort((a, b) => a.start - b.start);
}

function applySpliceEdits(
  initial: ComposerValue,
  edits: readonly ComposerSpliceEdit[]
): { value: string; mentions: ComposerMentionRange[]; caret: number } {
  let result = {
    value: initial.text,
    mentions: initial.mentions,
    caret: initial.text.length,
  };
  for (const edit of edits) {
    const replaceStart = Math.max(
      0,
      Math.min(result.value.length, edit.replaceStart ?? result.value.length)
    );
    const replaceEnd = Math.max(
      replaceStart,
      Math.min(result.value.length, edit.replaceEnd ?? replaceStart)
    );
    const separator = resolveMentionInsertPrefix(result.value, replaceStart, edit.separate);
    const prefix = `${separator}${edit.prefix ?? ''}`;
    result = applyMentionSplice(result.value, result.mentions, {
      replaceStart,
      replaceEnd,
      prefix,
      text: edit.text,
      suffix: edit.suffix,
      value: edit.commitMention?.value ?? '',
      kind: edit.commitMention?.kind,
      meta: edit.commitMention?.meta,
      commitRange: Boolean(edit.commitMention),
      mentions: edit.mentions,
    });
  }
  return result;
}

/**
 * Execute one typed composer transaction against Lexical and its single
 * `HistoryState`. Returns `true` when the editor state was updated.
 */
export function applyComposerTransaction(
  editor: LexicalEditor,
  history: HistoryState,
  tx: ComposerTransaction,
  options: ComposerTransactionOptions = {}
): boolean {
  const selectionTags = options.focusDomSelection ? [] : [SKIP_DOM_SELECTION_TAG];

  switch (tx.kind) {
    case 'reset': {
      const sanitized = sanitizeComposerMentions(tx.text, tx.mentions);
      const end = tx.text.length;
      const selection = tx.selection ?? { start: end, end };
      editor.update(
        () => {
          $writeComposerValue(tx.text, sanitized);
          $setSelectionOffsets(Math.min(selection.start, end), Math.min(selection.end, end));
        },
        {
          discrete: true,
          tag: [...(options.syncTag ? [options.syncTag] : []), ...selectionTags],
        }
      );
      resetComposerHistory(editor, history);
      return true;
    }

    case 'hydrate-mentions': {
      if (editor.isComposing()) return false;
      const current = editor.getEditorState().read(() => ({
        doc: $readComposerValue(),
        selection: $readSelectionOffsets(),
      }));
      if (current.doc.text !== tx.expectedText) return false;
      const merged = mergeHydratedComposerMentions(
        current.doc.text,
        current.doc.mentions,
        tx.mentions
      );
      if (areMentionsEqual(current.doc.mentions, merged)) return true;
      anchorComposerHistory(editor, history);
      editor.update(
        () => {
          $writeComposerValue(current.doc.text, merged);
          if (current.selection) {
            $setSelectionOffsets(current.selection.start, current.selection.end);
          }
        },
        {
          discrete: true,
          tag: [HISTORY_MERGE_TAG, ...selectionTags],
        }
      );
      return true;
    }

    case 'splice':
    case 'batch-splice': {
      if (editor.isComposing()) return false;
      const edits = tx.kind === 'splice' ? [tx] : tx.splices;
      if (edits.length === 0) return false;
      const current = editor.getEditorState().read(() => $readComposerValue());
      const next = applySpliceEdits(current, edits);
      anchorComposerHistory(editor, history);
      editor.update(
        () => {
          $writeComposerValue(next.value, next.mentions);
          $setSelectionOffsets(next.caret, next.caret);
        },
        {
          discrete: true,
          tag: [tx.history === 'merge' ? HISTORY_MERGE_TAG : HISTORY_PUSH_TAG, ...selectionTags],
        }
      );
      return true;
    }
  }
}

function diffTextChange(
  fromText: string,
  toText: string
): { editStart: number; editEndOld: number; delta: number } | null {
  if (fromText === toText) return null;
  let prefix = 0;
  const minLen = Math.min(fromText.length, toText.length);
  while (prefix < minLen && fromText.charCodeAt(prefix) === toText.charCodeAt(prefix)) {
    prefix += 1;
  }
  let suffix = 0;
  const maxSuffix = minLen - prefix;
  while (
    suffix < maxSuffix &&
    fromText.charCodeAt(fromText.length - 1 - suffix) ===
      toText.charCodeAt(toText.length - 1 - suffix)
  ) {
    suffix += 1;
  }
  return {
    editStart: prefix,
    editEndOld: fromText.length - suffix,
    delta: toText.length - fromText.length,
  };
}

function rebaseSpliceEditAgainstDiff(
  edit: ComposerSpliceEdit,
  fromText: string,
  toText: string
): ComposerSpliceEdit | null {
  if (edit.replaceStart === undefined) return edit;
  if (edit.replaceStart < 0 || edit.replaceStart > fromText.length) return null;
  const start = edit.replaceStart;
  const end = edit.replaceEnd ?? start;
  if (end < start || end > fromText.length) return null;

  const change = diffTextChange(fromText, toText);
  if (!change) return edit;

  const { editStart, editEndOld, delta } = change;
  let nextStart: number;
  let nextEnd: number;

  if (start === end) {
    if (start < editStart) {
      nextStart = start;
      nextEnd = start;
    } else if (start >= editEndOld) {
      nextStart = start + delta;
      nextEnd = start + delta;
    } else if (start === editStart) {
      nextStart = start;
      nextEnd = start;
    } else {
      return null;
    }
  } else {
    if (end <= editStart) {
      nextStart = start;
      nextEnd = end;
    } else if (start >= editEndOld) {
      nextStart = start + delta;
      nextEnd = end + delta;
    } else {
      return null;
    }
    if (toText.slice(nextStart, nextEnd) !== fromText.slice(start, end)) {
      return null;
    }
  }

  return {
    ...edit,
    replaceStart: nextStart,
    replaceEnd: nextEnd,
  };
}

/**
 * Rebase a splice transaction queued during IME composition onto `targetText`.
 * Returns `null` when the targeted span was modified or already deleted so
 * replaying queued edits never corrupts committed text or deletes twice.
 */
export function rebaseComposerTransaction(
  tx: Extract<ComposerTransaction, { kind: 'splice' | 'batch-splice' }>,
  snapshots: { preCompositionText: string; liveText: string },
  targetText: string
): Extract<ComposerTransaction, { kind: 'splice' | 'batch-splice' }> | null {
  const rebaseEdit = (edit: ComposerSpliceEdit): ComposerSpliceEdit | null => {
    if (edit.replaceStart === undefined) return edit;
    const isCollapsed = (edit.replaceEnd ?? edit.replaceStart) === edit.replaceStart;
    if (isCollapsed) {
      return rebaseSpliceEditAgainstDiff(edit, snapshots.liveText, targetText);
    }
    const fromOwner = rebaseSpliceEditAgainstDiff(edit, snapshots.preCompositionText, targetText);
    if (fromOwner) return fromOwner;
    if (snapshots.liveText !== snapshots.preCompositionText) {
      return rebaseSpliceEditAgainstDiff(edit, snapshots.liveText, targetText);
    }
    return null;
  };

  if (tx.kind === 'splice') {
    const rebased = rebaseEdit(tx);
    return rebased ? { ...tx, ...rebased } : null;
  }

  const rebasedSplices: ComposerSpliceEdit[] = [];
  for (const edit of tx.splices) {
    const rebased = rebaseEdit(edit);
    if (!rebased) return null;
    rebasedSplices.push(rebased);
  }
  return { ...tx, splices: rebasedSplices };
}
