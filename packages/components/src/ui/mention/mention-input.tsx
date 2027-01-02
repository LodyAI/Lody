import { cn } from '@lody/views/lib/cn';
import { composeEventHandlers, useComposedRefs } from '@diceui/shared';
import type { VirtualElement } from '@floating-ui/react';
import { createEmptyHistoryState, registerHistory } from '@lexical/history';
import { registerPlainText } from '@lexical/plain-text';
import { mergeRegister } from '@lexical/utils';
import {
  BEFORE_INPUT_COMMAND,
  CAN_REDO_COMMAND,
  CAN_UNDO_COMMAND,
  COMMAND_PRIORITY_CRITICAL,
  COPY_COMMAND,
  CUT_COMMAND,
  createEditor,
  DELETE_CHARACTER_COMMAND,
  DROP_COMMAND,
  HISTORY_MERGE_TAG,
  KEY_DOWN_COMMAND,
  PASTE_COMMAND,
  REDO_COMMAND,
  SKIP_DOM_SELECTION_TAG,
  UNDO_COMMAND,
  type LexicalEditor,
} from 'lexical';
import * as React from 'react';
import { createPortal } from 'react-dom';
import * as stylex from '@stylexjs/stylex';
import { getPlatform } from '@/lib/commands/platform';
import {
  notifyEditableHistoryChange,
  registerEditableHistoryOwner,
} from '@/lib/editable-history-registry';
import {
  clearImeCompositionEnd,
  isImeComposingKeyboardEvent,
  recordImeCompositionEnd,
} from '@/lib/ime';
import {
  $domPointToOffset,
  $ensureMentionCaretTarget,
  $markdownQuoteExit,
  $offsetToPoint,
  $readComposerValue,
  $readMentionOffsets,
  $readSelectionOffsets,
  $setSelectionOffsets,
  $writeComposerValue,
  anchorComposerHistory,
  applyComposerTransaction,
  COMPOSER_HISTORY_MAX_DEPTH,
  computeTransactionAppliedDeltas,
  rebaseComposerTransaction,
  rebaseComposerTransactionAfterApplied,
  registerMarkdownQuotes,
  sanitizeComposerMentions,
  type AppliedSpliceDelta,
  type ComposerTransaction,
} from './composer-document';
import {
  type ComposerController,
  type ComposerEditorElement,
  type ComposerSelection,
  registerComposerController,
} from './composer-input';
import { MentionRangeView } from './mention-chip-content';
import { quoteStyles } from './markdown-quotes';
import {
  areMentionsEqual,
  areStringArraysEqual,
  findAdjacentMentionForHorizontalNavigation,
  findMentionBeforeCursorForDeletion,
  getMentionValuesFromMentions,
} from './mention-input-core';
import { type MentionDecoration, MentionDecoratorNode } from './mention-node';
import { findTriggerCandidates, isMentionNavigationPrefix } from './mention-trigger';
import { type Mention, useMentionContext } from './mention-root';

const INPUT_NAME = 'MentionInput';

/** Updates that copy the owner's value into the editor. They are not edits. */
const SYNC_TAG = 'lody-composer-sync';

const inputStyles = stylex.create({
  container: { position: 'relative' },
  input: { position: 'relative', zIndex: 10, backgroundColor: 'transparent' },
});

type InputElement = ComposerEditorElement;

type VirtualAnchorSnapshot = {
  element: InputElement;
  cursorPosition: number;
  anchor: VirtualElement;
};

type HorizontalCaretMove = { direction: 'left' | 'right'; isWordJump: boolean };

const MAC_EMACS_CHARACTER_MOVES: Readonly<Record<string, HorizontalCaretMove['direction']>> = {
  b: 'left',
  f: 'right',
};

function getHorizontalCaretMove(
  event: React.KeyboardEvent<InputElement>
): HorizontalCaretMove | null {
  if (event.shiftKey) return null;

  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    return {
      direction: event.key === 'ArrowLeft' ? 'left' : 'right',
      isWordJump: event.metaKey || event.ctrlKey,
    };
  }

  // Other macOS Emacs bindings move by line or change text. Only B/F have the
  // same one-character movement as the arrows at an atomic mention edge.
  const direction = MAC_EMACS_CHARACTER_MOVES[event.key];
  if (!direction || !event.ctrlKey || event.metaKey || event.altKey || getPlatform() !== 'mac') {
    return null;
  }
  return { direction, isWordJump: false };
}

type ComposerDocument = { text: string; mentions: Mention[] };

const EMPTY_DOCUMENT: ComposerDocument = { text: '', mentions: [] };

function isSameDocument(left: ComposerDocument, right: ComposerDocument) {
  return left.text === right.text && areMentionsEqual(left.mentions, right.mentions);
}

function isSameSelection(left: ComposerSelection | null, right: ComposerSelection | null) {
  return left?.start === right?.start && left?.end === right?.end;
}

function hasFiles(dataTransfer: DataTransfer | null | undefined) {
  return !!dataTransfer && Array.from(dataTransfer.types ?? []).includes('Files');
}

/** A DOM range over the editor for composer-string offsets. */
function createDomRange(editor: LexicalEditor, start: number, end: number): Range | null {
  return editor.getEditorState().read(() => {
    const toDom = (offset: number): [Node, number] | null => {
      const point = $offsetToPoint(offset);
      const element = editor.getElementByKey(point.key);
      if (!element) return null;
      if (point.type === 'text') {
        const textNode = element.firstChild;
        if (!textNode) return null;
        return [textNode, Math.min(point.offset, textNode.textContent?.length ?? 0)];
      }
      return [element, Math.min(point.offset, element.childNodes.length)];
    };
    const from = toDom(start);
    const to = start === end ? from : toDom(end);
    if (!from || !to) return null;
    const range = document.createRange();
    range.setStart(from[0], from[1]);
    range.setEnd(to[0], to[1]);
    return range;
  });
}

function lineHeightOf(element: Element) {
  const style = window.getComputedStyle(element);
  return Number.parseFloat(style.lineHeight) || Number.parseFloat(style.fontSize) * 1.2 || 16;
}

function isEmptyRect(rect: DOMRect | null | undefined) {
  return !rect || (rect.width === 0 && rect.height === 0 && rect.x === 0 && rect.y === 0);
}

/** A zero-width, one-line rect at the laid-out caret position for `offset`. */
function measureCaretRect(editor: LexicalEditor, element: HTMLElement, offset: number): DOMRect {
  // Client rects are scaled by ancestor transforms and zoom; the CSS line height is not.
  const box = element.getBoundingClientRect();
  const scale = element.offsetHeight > 0 ? box.height / element.offsetHeight : 1;
  let rect: DOMRect | null = null;
  const range = createDomRange(editor, offset, offset);
  // Quote gaps interrupt the editor's line grid. A paragraph's box already
  // includes the outer editor's scroll, so snap within that box instead.
  const start = range?.startContainer;
  const paragraph = element.querySelector('[data-markdown-quote]')
    ? (start instanceof Element ? start : start?.parentElement)?.closest('p')
    : null;
  const grid = paragraph ?? element;
  const gridBox = paragraph?.getBoundingClientRect() ?? box;
  const lineHeight = lineHeightOf(grid) * scale;
  // jsdom and some embedded engines lack Range geometry; fall back to the box.
  if (range && typeof range.getClientRects === 'function') {
    const rects = range.getClientRects();
    rect = rects.length > 0 ? rects[0]! : range.getBoundingClientRect();
    if (isEmptyRect(rect)) rect = null;
  }
  // A collapsed range between element children (beside a chip, on an empty
  // line) has no box of its own: measure the character before it instead.
  if (
    !rect &&
    offset > 0 &&
    range &&
    !(start === paragraph && range.startOffset === 0) &&
    typeof range.getClientRects === 'function'
  ) {
    const previous = createDomRange(editor, offset - 1, offset)?.getClientRects();
    const last = previous && previous.length > 0 ? previous[previous.length - 1] : null;
    if (last && last.height > 0) rect = new DOMRect(last.right, last.top, 0, last.height);
  }
  // String offsets inside an atomic chip snap to its edge, so the previous
  // character range can collapse too. Measure the actual preceding DOM node.
  if (
    !rect &&
    range &&
    range.startContainer.nodeType === Node.ELEMENT_NODE &&
    range.startOffset > 0
  ) {
    const previous = range.startContainer.childNodes[range.startOffset - 1];
    if (previous && typeof range.getClientRects === 'function') {
      const preceding = range.cloneRange();
      preceding.selectNode(previous);
      const rects = preceding.getClientRects();
      const last = rects[rects.length - 1];
      if (last && last.height > 0) rect = new DOMRect(last.right, last.top, 0, last.height);
    }
  }
  const style = window.getComputedStyle(grid);
  const contentTop =
    gridBox.top +
    ((Number.parseFloat(style.paddingTop) || 0) +
      (Number.parseFloat(style.borderTopWidth) || 0) -
      grid.scrollTop) *
      scale;
  if (!rect) {
    const left =
      gridBox.left +
      ((Number.parseFloat(style.paddingLeft) || 0) +
        (Number.parseFloat(style.borderLeftWidth) || 0)) *
        scale;
    return new DOMRect(left, contentTop, 0, lineHeight);
  }
  // Glyph boxes vary with font metrics and chips, line boxes do not.
  const center = rect.top + rect.height / 2;
  const line = Math.max(0, Math.floor((center - contentTop) / lineHeight));
  const top = contentTop + line * lineHeight;
  return new DOMRect(rect.left, top, 0, lineHeight);
}

/**
 * Copy the UA placeholder paint of a textarea styled like the editor. The
 * editor paints its placeholder as a `::before` (`style/index.css`), and
 * WebKit reports no computed style for `::placeholder`, so the colour is
 * probed from a real textarea and forwarded via `--composer-placeholder-color`.
 */
function usePlaceholderPaint(
  element: InputElement | null,
  className: string | undefined,
  placeholder: string | undefined
) {
  React.useLayoutEffect(() => {
    if (!element || !placeholder) return undefined;
    const measure = () => {
      const probe = document.createElement('textarea');
      probe.className = className ?? '';
      probe.placeholder = placeholder;
      probe.tabIndex = -1;
      probe.setAttribute('aria-hidden', 'true');
      probe.style.cssText =
        'position:absolute;visibility:hidden;pointer-events:none;height:0;min-height:0;';
      (element.parentElement ?? document.body).appendChild(probe);
      try {
        const style = window.getComputedStyle(probe, '::placeholder');
        // WebKit answers a pseudo-element query with the element's own style;
        // copying that would paint the placeholder in the text colour.
        if (style.color !== window.getComputedStyle(probe).color) {
          element.style.setProperty('--composer-placeholder-color', style.color);
          element.style.setProperty('--composer-placeholder-opacity', style.opacity || '1');
        }
      } catch {
        // Engines without pseudo-element styles keep the CSS default.
      }
      probe.remove();
    };
    measure();
    // Theme switches restyle the placeholder along with the rest of the app.
    const observer = new MutationObserver(measure);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style'],
    });
    return () => observer.disconnect();
  }, [className, element, placeholder]);
}

/** Padding and border a textarea adds around its `rows` lines. */
function useRowsChrome(element: InputElement | null) {
  React.useLayoutEffect(() => {
    if (!element) return undefined;
    const measure = () => {
      const style = window.getComputedStyle(element);
      const chrome =
        (Number.parseFloat(style.paddingTop) || 0) +
        (Number.parseFloat(style.paddingBottom) || 0) +
        (Number.parseFloat(style.borderTopWidth) || 0) +
        (Number.parseFloat(style.borderBottomWidth) || 0);
      const next = `${chrome}px`;
      if (element.style.getPropertyValue('--composer-rows-chrome') !== next) {
        element.style.setProperty('--composer-rows-chrome', next);
      }
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
}

/** Renders every mention node's chip into the editor's own DOM for it. */
function MentionDecorations({
  editor,
  offsets,
  selection,
  focused,
}: {
  editor: LexicalEditor;
  offsets: Record<string, ComposerSelection>;
  selection: ComposerSelection | null;
  focused: boolean;
}) {
  const context = useMentionContext(INPUT_NAME);
  const [decorators, setDecorators] = React.useState<Record<string, MentionDecoration>>(() => ({
    ...editor.getDecorators<MentionDecoration>(),
  }));
  React.useLayoutEffect(() => {
    const unregister = editor.registerDecoratorListener<MentionDecoration>((next) => {
      setDecorators({ ...next });
    });
    // Content written before this subscription (the first fill) is picked up here.
    setDecorators({ ...editor.getDecorators<MentionDecoration>() });
    return unregister;
  }, [editor]);
  return (
    <>
      {Object.entries(decorators).map(([key, decoration]) => {
        const element = editor.getElementByKey(key);
        const position = offsets[key];
        if (!element || !position) return null;
        const mention = { ...decoration.range, ...position } as Mention;
        const chip = context.getMentionChip?.(mention, decoration.text) ?? null;
        // The selection paints only while the editor has focus, as before.
        const selected =
          focused &&
          !!selection &&
          selection.start !== selection.end &&
          selection.start < mention.end &&
          selection.end > mention.start;
        return createPortal(
          <MentionRangeView
            mention={mention}
            text={decoration.text}
            chip={chip}
            selected={selected}
          />,
          element,
          key
        );
      })}
    </>
  );
}

interface MentionInputProps extends Omit<
  React.HTMLAttributes<InputElement>,
  'onChange' | 'defaultValue' | 'children' | 'contentEditable'
> {
  /** The owner's text. Defaults to the Mention root's `inputValue`. */
  value?: string | null;
  /** Kept for call sites; edits reach the owner through the Mention root. */
  onChange?: () => void;
  /** Lines of height before the editor scrolls, as a textarea's `rows`. */
  rows?: number;
  markdownQuotes?: boolean;
  placeholder?: string;
  autoFocus?: boolean;
  readOnly?: boolean;
  disabled?: boolean;
  required?: boolean;
  /** Suppress the default focus ring on the editor surface. */
  focusRing?: boolean;
  containerClassName?: string;
  xstyle?: stylex.StyleXStyles;
  containerXstyle?: stylex.StyleXStyles;
}

const MentionInput = React.forwardRef<InputElement, MentionInputProps>((props, forwardedRef) => {
  const context = useMentionContext(INPUT_NAME);
  const {
    containerClassName,
    value: valueProp,
    onChange: _onChange,
    rows = 2,
    markdownQuotes = false,
    placeholder,
    autoFocus,
    readOnly,
    disabled,
    required,
    focusRing,
    'aria-expanded': ariaExpandedProp,
    className,
    xstyle,
    containerXstyle,
    style,
    spellCheck,
    onKeyDown,
    onPaste,
    onCopy,
    onCut,
    onClick,
    onFocus,
    onBlur,
    onCompositionStart,
    onCompositionEnd,
    onBeforeInput,
    ...elementProps
  } = props;
  const onBeforeInputRef = React.useRef(onBeforeInput);
  onBeforeInputRef.current = onBeforeInput;
  const [element, setElement] = React.useState<InputElement | null>(null);

  const [history] = React.useState(createEmptyHistoryState);
  const [editor] = React.useState(() => {
    const instance = createEditor({
      namespace: 'lody-composer',
      theme: markdownQuotes
        ? { paragraph: stylex.props(quoteStyles.paragraph).className }
        : undefined,
      nodes: [MentionDecoratorNode],
      onError: (error) => {
        console.error(error);
      },
    });
    if (markdownQuotes) registerMarkdownQuotes(instance);
    return instance;
  });

  // Composing per the DOM's composition events as well as Lexical's own state:
  // Lexical marks composition only once it holds a range selection.
  const composingRef = React.useRef(false);
  const isComposingNow = React.useCallback(
    () => composingRef.current || editor.isComposing(),
    [editor]
  );
  const contextRef = React.useRef(context);
  contextRef.current = context;
  const documentRef = React.useRef<ComposerDocument>(EMPTY_DOCUMENT);
  const pointerDownRef = React.useRef<{ x: number; y: number; anchor: number } | null>(null);
  const selectionRef = React.useRef<ComposerSelection | null>(null);
  const suppressMenuUpdateRef = React.useRef(false);
  const canUndoRef = React.useRef(false);
  const canRedoRef = React.useRef(false);
  const virtualAnchorSnapshotRef = React.useRef<VirtualAnchorSnapshot | null>(null);
  const ownerValueRef = React.useRef('');
  ownerValueRef.current = valueProp ?? context.inputValue ?? '';
  // Mount and fill the editor as its element attaches, before any parent layout
  // effect runs: a textarea has its value (and height) from its first commit, and
  // composers measure it in their own layout effects.
  const mountRoot = React.useCallback(
    (node: InputElement | null) => {
      if (!node || editor.getRootElement() === node) return;
      editor.setRootElement(node);
      // Lexical writes wrapping styles inline; the CSS rule states the textarea's.
      node.style.whiteSpace = '';
      node.style.wordBreak = '';
      node.contentEditable = editor.isEditable() ? 'true' : 'false';
      if (documentRef.current !== EMPTY_DOCUMENT) return;
      const text = ownerValueRef.current;
      const mentions = sanitizeComposerMentions(text, contextRef.current.mentions);
      editor.update(() => $writeComposerValue(text, mentions), {
        discrete: true,
        tag: [SYNC_TAG, HISTORY_MERGE_TAG, SKIP_DOM_SELECTION_TAG],
      });
      documentRef.current = editor.getEditorState().read(() => $readComposerValue<Mention>());
    },
    [editor]
  );
  const composedRef = useComposedRefs(
    forwardedRef,
    context.inputRef as React.Ref<InputElement>,
    setElement,
    mountRoot
  );
  const [paint, setPaint] = React.useState<{
    empty: boolean;
    offsets: Record<string, ComposerSelection>;
    selection: ComposerSelection | null;
  }>({ empty: true, offsets: {}, selection: null });
  const [focused, setFocused] = React.useState(false);

  // Set when the browser may have moved the caret natively (a keydown Lexical let
  // through) before Lexical heard its asynchronous `selectionchange`; cleared on
  // the next editor update, which carries the DOM selection in.
  const domSelectionAheadRef = React.useRef(false);
  const readSelection = React.useCallback((): ComposerSelection => {
    const root = editor.getRootElement();
    const dom = root?.ownerDocument.getSelection();
    if (
      domSelectionAheadRef.current &&
      root &&
      dom &&
      dom.rangeCount > 0 &&
      dom.anchorNode &&
      dom.focusNode &&
      root.contains(dom.anchorNode)
    ) {
      const offsets = editor.read(() => [
        $domPointToOffset(editor, dom.anchorNode!, dom.anchorOffset),
        $domPointToOffset(editor, dom.focusNode!, dom.focusOffset),
      ]);
      if (offsets[0] !== null && offsets[1] !== null) {
        return { start: Math.min(offsets[0], offsets[1]), end: Math.max(offsets[0], offsets[1]) };
      }
    }
    const selection = editor.getEditorState().read(() => $readSelectionOffsets());
    if (selection) return selection;
    const end = documentRef.current.text.length;
    return { start: end, end };
  }, [editor]);

  const isFocused = React.useCallback(
    () => !!element && element.contains(element.ownerDocument.activeElement),
    [element]
  );

  const selectionWritesRef = React.useRef(0);
  const writeSelection = React.useCallback(
    (start: number, end: number = start) => {
      selectionWritesRef.current += 1;
      editor.update(() => $setSelectionOffsets(start, end), {
        discrete: true,
        tag: isFocused() ? undefined : SKIP_DOM_SELECTION_TAG,
      });
    },
    [editor, isFocused]
  );

  const createVirtualElement = React.useCallback(
    (anchorElement: InputElement, cursorPosition: number) => {
      const ctx = contextRef.current;
      const currentAnchor = virtualAnchorSnapshotRef.current;
      if (
        currentAnchor?.element === anchorElement &&
        currentAnchor.cursorPosition === cursorPosition
      ) {
        if (ctx.virtualAnchor !== currentAnchor.anchor) {
          ctx.onVirtualAnchorChange(currentAnchor.anchor);
        }
        return;
      }

      const virtualElement: VirtualElement = {
        contextElement: anchorElement,
        getBoundingClientRect() {
          return measureCaretRect(editor, anchorElement, cursorPosition);
        },
        getClientRects() {
          const rect = this.getBoundingClientRect();
          const rects = [rect];
          Object.defineProperty(rects, 'item', {
            value: function item(index: number) {
              return this[index];
            },
          });
          return rects;
        },
      };

      virtualAnchorSnapshotRef.current = {
        element: anchorElement,
        cursorPosition,
        anchor: virtualElement,
      };
      ctx.onVirtualAnchorChange(virtualElement);
    },
    [editor]
  );

  const onMentionUpdate = React.useCallback(
    (value: string, currentPosition: number) => {
      const ctx = contextRef.current;
      if (ctx.disabled || ctx.readonly) return false;
      if (isComposingNow()) return false;
      if (!element) return false;

      const candidates = findTriggerCandidates(value, ctx.triggers, currentPosition);

      for (const { trigger, index: lastTriggerIndex } of candidates) {
        const mentionAtTrigger = ctx.mentions.find(
          (mention) => mention.start <= lastTriggerIndex && mention.end > lastTriggerIndex
        );

        const isDirectoryMentionAtEnd =
          mentionAtTrigger?.value.endsWith('/') && currentPosition === mentionAtTrigger.end;
        const isPartOfExistingMention = Boolean(mentionAtTrigger) && !isDirectoryMentionAtEnd;
        if (isPartOfExistingMention) {
          continue;
        }

        function isTriggerPartOfText() {
          if (trigger === '#') return false;
          const textBeforeTrigger = value.slice(0, lastTriggerIndex);
          const hasTextBeforeTrigger = /\S/.test(textBeforeTrigger);
          if (!hasTextBeforeTrigger) return false;
          const lastCharBeforeTrigger = textBeforeTrigger.slice(-1);
          return lastCharBeforeTrigger !== ' ' && lastCharBeforeTrigger !== '\n';
        }

        if (isTriggerPartOfText()) {
          continue;
        }

        const textAfterTrigger = value.slice(lastTriggerIndex + trigger.length, currentPosition);
        const isValidMention = !/\s/.test(textAfterTrigger);
        const isCursorAfterTrigger = currentPosition > lastTriggerIndex;
        const isImmediatelyAfterTrigger = currentPosition === lastTriggerIndex + trigger.length;

        const textAfterCursor = value.slice(currentPosition);
        const firstCharAfterCursor = textAfterCursor[0];
        const isTextAfterCursorSeparated =
          !firstCharAfterCursor ||
          firstCharAfterCursor === ' ' ||
          firstCharAfterCursor === '\n' ||
          ctx.triggers.includes(firstCharAfterCursor);

        const isTextAfterCursorPartOfMention = ctx.mentions.some(
          (mention) => currentPosition >= mention.start && currentPosition < mention.end
        );

        const hasInterferingText =
          textAfterCursor.length > 0 &&
          !isTextAfterCursorSeparated &&
          !isTextAfterCursorPartOfMention;

        if (hasInterferingText) {
          continue;
        }

        if (isValidMention && (isCursorAfterTrigger || isImmediatelyAfterTrigger)) {
          if (ctx.trigger !== trigger) {
            ctx.onTriggerChange(trigger);
          }

          createVirtualElement(element, currentPosition);
          ctx.onOpenChange(true);
          ctx.filterStore.search = isImmediatelyAfterTrigger ? '' : textAfterTrigger;
          requestAnimationFrame(() => contextRef.current.onItemsFilter());
          return true;
        }
      }

      if (ctx.open) {
        ctx.onOpenChange(false);
        ctx.onHighlightedItemChange(null);
        ctx.filterStore.search = '';
      }

      return false;
    },
    [createVirtualElement, editor, element]
  );

  /** Hand an edit made in the editor to the owner, as a textarea change did. */
  const publish = React.useCallback(
    (document: ComposerDocument, caret: number) => {
      const ctx = contextRef.current;
      if (!areMentionsEqual(ctx.mentions, document.mentions)) {
        ctx.onMentionsChange(document.mentions);
      }
      const nextMentionValues = getMentionValuesFromMentions(document.mentions);
      if (!areStringArraysEqual(ctx.value, nextMentionValues)) {
        ctx.onValueChange(nextMentionValues);
      }
      ctx.onInputValueChange?.(document.text);
      if (!suppressMenuUpdateRef.current) {
        onMentionUpdate(document.text, caret);
      }
    },
    [onMentionUpdate]
  );

  const isPublished = React.useCallback(() => {
    const ctx = contextRef.current;
    return isSameDocument(documentRef.current, {
      text: ctx.inputValue,
      mentions: sanitizeComposerMentions(ctx.inputValue, ctx.mentions),
    });
  }, []);

  const compositionBaseTextRef = React.useRef<string | null>(null);
  const pendingTransactionsRef = React.useRef<
    Array<{
      tx: Extract<ComposerTransaction, { kind: 'splice' | 'batch-splice' }>;
      options?: { suppressMenuUpdate?: boolean };
      preCompositionText: string;
      liveText: string;
    }>
  >([]);

  /**
   * Single gateway for all programmatic composer edits (mention commits, chip
   * deletion, hydration, external resets). Runs inside Lexical so text,
   * mention nodes, selection, and `@lexical/history` move atomically.
   *
   * Never mutates the editor mid-IME-composition: splice transactions are
   * queued with their base-text snapshots and rebased once composition finishes
   * so preedit text stays intact and stale offsets never corrupt committed text.
   */
  const dispatchTransaction = React.useCallback(
    (tx: ComposerTransaction, options?: { suppressMenuUpdate?: boolean }) => {
      if (isComposingNow()) {
        if (tx.kind === 'splice' || tx.kind === 'batch-splice') {
          pendingTransactionsRef.current.push({
            tx,
            options,
            preCompositionText: compositionBaseTextRef.current ?? contextRef.current.inputValue,
            liveText: documentRef.current.text,
          });
          return true;
        }
        return false;
      }
      if (tx.kind === 'reset') {
        pendingTransactionsRef.current = [];
        compositionBaseTextRef.current = null;
      }
      const prevSuppress = suppressMenuUpdateRef.current;
      if (options?.suppressMenuUpdate) suppressMenuUpdateRef.current = true;
      try {
        return applyComposerTransaction(editor, history, tx, {
          syncTag: SYNC_TAG,
          focusDomSelection: isFocused(),
        });
      } finally {
        suppressMenuUpdateRef.current = prevSuppress;
      }
    },
    [editor, history, isComposingNow, isFocused]
  );

  const flushPendingTransactions = React.useCallback(() => {
    if (isComposingNow() || pendingTransactionsRef.current.length === 0) return false;
    const queued = pendingTransactionsRef.current.splice(0);
    const postCompositionText = documentRef.current.text;
    const appliedDeltas: AppliedSpliceDelta[] = [];
    let applied = false;
    for (const entry of queued) {
      let tx = rebaseComposerTransaction(
        entry.tx,
        { preCompositionText: entry.preCompositionText, liveText: entry.liveText },
        postCompositionText
      );
      if (tx && appliedDeltas.length > 0) {
        tx = rebaseComposerTransactionAfterApplied(tx, appliedDeltas);
      }
      if (!tx) continue;
      const deltas = computeTransactionAppliedDeltas(documentRef.current.text, tx);
      if (dispatchTransaction(tx, entry.options)) {
        appliedDeltas.push(...deltas);
        applied = true;
      }
    }
    return applied;
  }, [dispatchTransaction, isComposingNow]);

  /** Backward deletion reaching a chip from Lexical (mobile `beforeinput`). */
  const deleteMentionCharacter = React.useCallback(
    (isBackward: boolean) => {
      const ctx = contextRef.current;
      if (ctx.disabled || ctx.readonly) return false;
      const value = documentRef.current.text;
      const { start, end } = readSelection();
      if (start !== end) return false;
      const mention = ctx.mentions.find((candidate) =>
        isBackward
          ? start > candidate.start && start <= candidate.end
          : start >= candidate.start && start < candidate.end
      );
      if (!mention) return false;
      const includeTrailingSpace = isBackward && value[mention.end] === ' ';
      return dispatchTransaction({
        kind: 'splice',
        replaceStart: mention.start,
        replaceEnd: mention.end + (includeTrailingSpace ? 1 : 0),
        text: '',
        history: 'push',
      });
    },
    [dispatchTransaction, readSelection]
  );

  const controller = React.useMemo<ComposerController | null>(
    () =>
      element
        ? {
            getText: () => documentRef.current.text,
            getSelection: readSelection,
            setSelection: writeSelection,
            isComposing: () => isComposingNow(),
            isInMarkdownQuote: () => editor.getEditorState().read($markdownQuoteExit) !== null,
            getCaretRect: (offset) => measureCaretRect(editor, element, offset),
            getRangeRects: (start, end) => {
              const range = createDomRange(editor, start, end);
              return range && typeof range.getClientRects === 'function'
                ? Array.from(range.getClientRects())
                : [];
            },
            getOffsetFromPoint: (clientX, clientY) => {
              try {
                const doc = element.ownerDocument as Document & {
                  caretPositionFromPoint?: (
                    x: number,
                    y: number
                  ) => { offsetNode: Node; offset: number } | null;
                  caretRangeFromPoint?: (x: number, y: number) => Range | null;
                };
                const pos = doc.caretPositionFromPoint?.(clientX, clientY);
                if (pos?.offsetNode && element.contains(pos.offsetNode)) {
                  return editor.read(() => $domPointToOffset(editor, pos.offsetNode, pos.offset));
                }
                const range = doc.caretRangeFromPoint?.(clientX, clientY);
                if (range?.startContainer && element.contains(range.startContainer)) {
                  return editor.read(() =>
                    $domPointToOffset(editor, range.startContainer, range.startOffset)
                  );
                }
              } catch {
                return null;
              }
              return null;
            },
          }
        : null,
    [editor, element, readSelection, writeSelection]
  );

  // Mount the editor on its element and wire Lexical's defaults behind the
  // primitive and caller handlers, which run first and may prevent them.
  React.useLayoutEffect(() => {
    if (!element || !controller) return undefined;
    if (editor.getRootElement() !== element) mountRoot(element);
    const syncEditable = (editable: boolean) => {
      element.contentEditable = editable ? 'true' : 'false';
    };
    syncEditable(editor.isEditable());
    const onNativeClick = (event: MouseEvent) => onClickPrimitiveRef.current(event);
    const onPointerDown = (event: MouseEvent) => {
      const native = element.ownerDocument.getSelection();
      const anchor = native?.anchorNode
        ? editor.read(() => $domPointToOffset(editor, native.anchorNode!, native.anchorOffset))
        : null;
      pointerDownRef.current = {
        x: event.clientX,
        y: event.clientY,
        anchor: anchor ?? controller.getSelection().start,
      };
      if (element.ownerDocument.activeElement !== element) pointerFocusRef.current = true;
    };
    element.addEventListener('click', onNativeClick);
    element.addEventListener('pointerdown', onPointerDown, true);
    element.addEventListener('mousedown', onPointerDown, true);
    const unregister = mergeRegister(
      () => element.removeEventListener('click', onNativeClick),
      () => element.removeEventListener('pointerdown', onPointerDown, true),
      () => element.removeEventListener('mousedown', onPointerDown, true),
      editor.registerEditableListener(syncEditable),
      registerPlainText(editor),
      editor.registerNodeTransform(MentionDecoratorNode, $ensureMentionCaretTarget),
      registerHistory(editor, history, 300, Date.now, undefined, COMPOSER_HISTORY_MAX_DEPTH),
      editor.registerCommand(
        CAN_UNDO_COMMAND,
        (canUndo) => {
          canUndoRef.current = canUndo;
          notifyEditableHistoryChange();
          return false;
        },
        COMMAND_PRIORITY_CRITICAL
      ),
      editor.registerCommand(
        CAN_REDO_COMMAND,
        (canRedo) => {
          canRedoRef.current = canRedo;
          notifyEditableHistoryChange();
          return false;
        },
        COMMAND_PRIORITY_CRITICAL
      ),
      registerEditableHistoryOwner({
        element,
        canUndo: () => canUndoRef.current,
        canRedo: () => canRedoRef.current,
        isComposing: isComposingNow,
        undo: () => editor.dispatchCommand(UNDO_COMMAND, undefined),
        redo: () => editor.dispatchCommand(REDO_COMMAND, undefined),
      }),
      contextRef.current.registerTransactionDispatcher(dispatchTransaction),
      editor.registerCommand(
        KEY_DOWN_COMMAND,
        (event) => {
          if (event.defaultPrevented) return true;
          domSelectionAheadRef.current = true;
          return false;
        },
        COMMAND_PRIORITY_CRITICAL
      ),
      editor.registerCommand(
        PASTE_COMMAND,
        (event) => 'defaultPrevented' in event && event.defaultPrevented,
        COMMAND_PRIORITY_CRITICAL
      ),
      editor.registerCommand(
        COPY_COMMAND,
        (event) => !!event && 'defaultPrevented' in event && event.defaultPrevented,
        COMMAND_PRIORITY_CRITICAL
      ),
      editor.registerCommand(
        CUT_COMMAND,
        (event) => !!event && 'defaultPrevented' in event && event.defaultPrevented,
        COMMAND_PRIORITY_CRITICAL
      ),
      // Files dropped on the editor belong to the composer's drop handling.
      editor.registerCommand(
        DROP_COMMAND,
        (event) => event.defaultPrevented || hasFiles(event.dataTransfer),
        COMMAND_PRIORITY_CRITICAL
      ),
      // A caller may refuse input (a composer that is sending keeps focus but
      // takes no text); Lexical must not apply what the caller prevented.
      editor.registerCommand(
        BEFORE_INPUT_COMMAND,
        (event) => {
          const handler = onBeforeInputRef.current;
          // Script-dispatched input events never edit a textarea; nor here.
          if (!handler) return !event.isTrusted;
          handler({
            nativeEvent: event,
            currentTarget: element,
            target: event.target,
            type: event.type,
            data: event.data,
            inputType: event.inputType,
            preventDefault: () => event.preventDefault(),
            isDefaultPrevented: () => event.defaultPrevented,
            stopPropagation: () => event.stopPropagation(),
          } as unknown as Parameters<NonNullable<typeof handler>>[0]);
          return event.defaultPrevented || !event.isTrusted;
        },
        COMMAND_PRIORITY_CRITICAL
      ),
      editor.registerCommand(
        DELETE_CHARACTER_COMMAND,
        (isBackward) => deleteMentionCharacter(isBackward),
        COMMAND_PRIORITY_CRITICAL
      ),
      editor.registerUpdateListener(({ editorState, tags }) => {
        domSelectionAheadRef.current = false;
        const { document, selection, offsets } = editorState.read(() => ({
          document: $readComposerValue<Mention>(),
          selection: $readSelectionOffsets(),
          offsets: $readMentionOffsets(),
        }));
        const previousSelection = selectionRef.current;
        const changed = !isSameDocument(documentRef.current, document);
        documentRef.current = document;
        selectionRef.current = selection;
        setPaint((current) =>
          current.empty === (document.text.length === 0) &&
          isSameSelection(current.selection, selection) &&
          !changed
            ? current
            : { empty: document.text.length === 0, offsets, selection }
        );
        if (tags.has(SYNC_TAG)) return;
        // The owner hears about IME text only once it is committed.
        if (isComposingNow()) return;
        if (pendingTransactionsRef.current.length > 0) {
          queueMicrotask(flushPendingTransactions);
        }
        const caret = selection?.end ?? document.text.length;
        if (changed || !isPublished()) {
          publish(document, caret);
        } else if (
          selection &&
          selection.start === selection.end &&
          !isSameSelection(previousSelection, selection)
        ) {
          // Only a caret decides triggers; selecting a range (select-all before
          // retyping, a drag) must not close an open menu and reset its state.
          onMentionUpdate(document.text, selection.start);
        }
      }),
      registerComposerController(element, controller)
    );
    // `mountRoot` wrote the initial document before `registerHistory` attached;
    // anchor `history.current` now so the very first edit has a baseline to undo to.
    anchorComposerHistory(editor, history);
    // The first content was written before this listener existed.
    editor.getEditorState().read(() => {
      const document = $readComposerValue<Mention>();
      setPaint({
        empty: document.text.length === 0,
        offsets: $readMentionOffsets(),
        selection: $readSelectionOffsets(),
      });
    });
    return () => {
      pendingTransactionsRef.current = [];
      compositionBaseTextRef.current = null;
      unregister();
      editor.setRootElement(null);
    };
  }, [
    controller,
    deleteMentionCharacter,
    dispatchTransaction,
    editor,
    element,
    flushPendingTransactions,
    history,
    isComposingNow,
    isPublished,
    mountRoot,
    onMentionUpdate,
    publish,
  ]);

  React.useEffect(() => {
    editor.setEditable(!readOnly && !disabled);
  }, [disabled, editor, readOnly]);

  React.useEffect(() => {
    if (autoFocus) element?.focus({ preventScroll: true });
    // Only on mount, as the `autofocus` attribute does.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [element]);

  const ownerValue = valueProp ?? context.inputValue;

  // Copy an external owner reset (clearing a sent draft, switching/restoring
  // drafts) into the editor whenever it differs from what the editor holds.
  // Programmatic user edits go through `dispatchTransaction` instead so they
  // stay in `@lexical/history` rather than triggering a reset here.
  React.useLayoutEffect(() => {
    if (!element) return;
    if (isComposingNow()) return;

    const incoming: ComposerDocument = {
      text: ownerValue ?? '',
      mentions: sanitizeComposerMentions(ownerValue ?? '', context.mentions),
    };
    const isInitial = documentRef.current === EMPTY_DOCUMENT;

    if (!isSameDocument(documentRef.current, incoming) || isInitial) {
      pendingTransactionsRef.current = [];
      compositionBaseTextRef.current = null;
      applyComposerTransaction(
        editor,
        history,
        {
          kind: 'reset',
          text: incoming.text,
          mentions: incoming.mentions,
        },
        {
          syncTag: SYNC_TAG,
          focusDomSelection: isFocused(),
        }
      );
    }
  });

  // Which triggers apply can depend on the text itself (commands only for a
  // slash-only prompt); a menu opened under the previous set is re-checked.
  const triggersRef = React.useRef(context.triggers);
  React.useLayoutEffect(() => {
    if (triggersRef.current === context.triggers) return;
    triggersRef.current = context.triggers;
    if (!context.open || isComposingNow()) return;
    onMentionUpdate(documentRef.current.text, readSelection().start);
  }, [context.open, context.triggers, editor, onMentionUpdate, readSelection]);

  usePlaceholderPaint(element, className, placeholder);
  useRowsChrome(element);

  // The desktop slash hub also owns Escape while open.
  const menuOpen = context.open || ariaExpandedProp === true || ariaExpandedProp === 'true';
  const onKeyDownPrimitive = React.useCallback(
    (event: React.KeyboardEvent<InputElement>) => {
      const ctx = contextRef.current;
      if (isImeComposingKeyboardEvent(event)) {
        return;
      }
      if (event.key !== 'Enter') {
        clearImeCompositionEnd(element);
      }

      const value = documentRef.current.text;
      const { start: cursorPosition, end: selectionEnd } = readSelection();
      const hasSelection = cursorPosition !== selectionEnd;
      const hasModifier = event.shiftKey || event.altKey || event.metaKey || event.ctrlKey;
      if (
        event.key === 'Escape' &&
        markdownQuotes &&
        !event.defaultPrevented &&
        !hasModifier &&
        !menuOpen &&
        !ctx.readonly &&
        !ctx.disabled &&
        editor.isEditable() &&
        !isComposingNow() &&
        !hasSelection
      ) {
        const exit = editor.getEditorState().read($markdownQuoteExit);
        if (exit) {
          event.preventDefault();
          event.stopPropagation();
          if ('caret' in exit) writeSelection(exit.caret);
          else dispatchTransaction({ kind: 'splice', history: 'push', ...exit });
          return;
        }
      }
      const horizontalMove = hasSelection ? null : getHorizontalCaretMove(event);
      // WebKit treats Home beside an inline decorator as scrolling. At a
      // line-leading atomic reference, its left edge is the only line start.
      if (
        event.key === 'Home' &&
        !event.shiftKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        !ctx.open &&
        !hasSelection
      ) {
        const lineStart = value.lastIndexOf('\n', cursorPosition - 1) + 1;
        const leading = ctx.mentions.find(
          (mention) => mention.start === lineStart && cursorPosition <= mention.end
        );
        if (leading) {
          event.preventDefault();
          writeSelection(leading.start);
          return;
        }
      }

      function tryCrossAdjacentMention(move: HorizontalCaretMove) {
        const { direction, isWordJump } = move;
        const adjacentMention = findAdjacentMentionForHorizontalNavigation({
          mentions: ctx.mentions,
          value,
          cursorPosition,
          direction,
          isWordJump,
        });
        if (!adjacentMention) return false;
        event.preventDefault();
        const newPosition = isWordJump
          ? direction === 'left'
            ? adjacentMention.start
            : adjacentMention.end
          : direction === 'left'
            ? cursorPosition > adjacentMention.end
              ? adjacentMention.end
              : adjacentMention.start
            : cursorPosition < adjacentMention.start
              ? adjacentMention.start
              : adjacentMention.end;
        writeSelection(newPosition, newPosition);
        return true;
      }

      if (horizontalMove && (!ctx.open || horizontalMove.isWordJump || event.ctrlKey)) {
        if (tryCrossAdjacentMention(horizontalMove)) return;
        if (event.metaKey || event.ctrlKey) return;
      }

      if (event.key === 'Delete' && !ctx.open && !hasSelection && !ctx.readonly) {
        const next = ctx.mentions.find(
          (mention) => cursorPosition >= mention.start && cursorPosition < mention.end
        );
        if (next) {
          event.preventDefault();
          dispatchTransaction({
            kind: 'splice',
            replaceStart: next.start,
            replaceEnd: next.end,
            text: '',
            history: 'push',
          });
          return;
        }
      }
      if (event.key === 'Backspace' && !ctx.open && !hasSelection && !ctx.readonly) {
        const isCtrlOrCmd = event.metaKey || event.ctrlKey;

        const mentionBeforeCursor = findMentionBeforeCursorForDeletion({
          mentions: ctx.mentions,
          value,
          cursorPosition,
          isCtrlOrCmd,
        });

        if (mentionBeforeCursor) {
          const hasTrailingSpace = value[mentionBeforeCursor.end] === ' ';
          const isCursorInsideMention =
            cursorPosition > mentionBeforeCursor.start && cursorPosition <= mentionBeforeCursor.end;

          if (hasTrailingSpace && cursorPosition === mentionBeforeCursor.end + 1 && !isCtrlOrCmd) {
            event.preventDefault();
            dispatchTransaction({
              kind: 'splice',
              replaceStart: mentionBeforeCursor.end,
              replaceEnd: mentionBeforeCursor.end + 1,
              text: '',
              history: 'push',
            });
            return;
          }

          if (isCursorInsideMention || isCtrlOrCmd || cursorPosition === mentionBeforeCursor.end) {
            event.preventDefault();
            dispatchTransaction({
              kind: 'splice',
              replaceStart: mentionBeforeCursor.start,
              replaceEnd: mentionBeforeCursor.end + (hasTrailingSpace ? 1 : 0),
              text: '',
              history: 'push',
            });
            return;
          }
        }
      }

      if (!ctx.open) return;

      // A modified Enter belongs to the input, not the menu: Cmd/Ctrl+Enter is
      // the owner's send/save, Shift+Enter is a literal newline. Bail before the
      // preventDefault below so neither selects a menu item.
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey || event.shiftKey)) return;

      const isNavigationKey = [
        'ArrowDown',
        'ArrowUp',
        'Enter',
        'Escape',
        'Tab',
        'Home',
        'End',
      ].includes(event.key);

      if (isNavigationKey && event.key !== 'Tab') {
        event.preventDefault();
      }

      function onMenuClose() {
        ctx.onOpenChange(false);
        ctx.onHighlightedItemChange(null);
        ctx.filterStore.search = '';
      }

      function getTriggerSpan() {
        const triggerIndex = value.lastIndexOf(ctx.trigger, cursorPosition);
        if (triggerIndex === -1) return null;
        return {
          triggerIndex,
          search: value.slice(triggerIndex + ctx.trigger.length, cursorPosition),
        };
      }

      // `highlightedItem` can be a partial snapshot created on hover, so read
      // navigation data off the registered item instead.
      function getRegisteredItem(itemValue: string) {
        return ctx.getEnabledItems().find((item) => item.value === itemValue) ?? null;
      }

      /** Descend into the highlighted navigation item, if it is one and not already current. */
      function tryNavigateInto() {
        if (hasSelection || hasModifier) return false;
        const highlighted = ctx.highlightedItem;
        if (!highlighted) return false;
        const registered = getRegisteredItem(highlighted.value);
        if (!registered?.navigateText) return false;
        const span = getTriggerSpan();
        if (!span) return false;
        // Already inside this exact directory/prefix: let the caller commit
        // instead of rewriting the trigger span to itself.
        if (registered.label === span.search) return false;
        void ctx.onMentionAdd(registered.value, span.triggerIndex);
        return true;
      }

      /** Pop a `<namespace>:` prefix (or recorded/resolved drill-down on ArrowLeft) one step back. */
      function tryNavigateBack(allowResolver = false) {
        if (hasSelection || hasModifier) return false;
        const span = getTriggerSpan();
        if (!span) return false;
        if (isMentionNavigationPrefix(span.search)) {
          return ctx.onNavigateBack();
        }
        if (!allowResolver || !isCaretAtTokenEnd()) return false;
        return ctx.onNavigateBack({ allowResolver: true, fallbackToTrigger: false });
      }

      /** Whether the caret sits at the end of the active trigger token (no trailing word text). */
      function isCaretAtTokenEnd() {
        const nextChar = value[cursorPosition];
        return !nextChar || /\s/.test(nextChar);
      }

      /** Commit the highlighted (or exact-match) item, matching Enter. */
      function trySelectHighlighted() {
        const span = getTriggerSpan();
        if (!span) return false;

        const searchText = span.search;
        const exactMatchItem =
          searchText.length > 0
            ? ctx.getEnabledItems().find((item) => item.label === searchText)
            : null;

        const selectedItem = ctx.highlightedItem ?? exactMatchItem;
        if (!selectedItem) return false;

        // Enter/Tab on a navigation item the user has already typed out in full
        // commits it rather than descending again: typing `@src/` then Enter
        // inserts `@src`.
        const registeredItem = getRegisteredItem(selectedItem.value) ?? selectedItem;
        const shouldCommit =
          Boolean(registeredItem.navigateText) && registeredItem.label === searchText;

        void ctx.onMentionAdd(selectedItem.value, span.triggerIndex, {
          commit: shouldCommit,
        });
        return true;
      }

      switch (event.key) {
        case 'Enter': {
          if (!trySelectHighlighted()) {
            onMenuClose();
            return;
          }
          event.preventDefault();
          break;
        }
        case 'Tab': {
          // ⇧Tab is the composer mode-cycle binding; do not steal it to select.
          if (event.shiftKey) {
            if (ctx.modal) event.preventDefault();
            onMenuClose();
            break;
          }
          if (tryNavigateInto()) {
            event.preventDefault();
            break;
          }
          if (trySelectHighlighted()) {
            event.preventDefault();
            break;
          }
          if (ctx.modal) event.preventDefault();
          onMenuClose();
          break;
        }
        case 'ArrowRight': {
          if (tryNavigateInto()) {
            event.preventDefault();
            break;
          }
          // At the end of the active trigger token, unmodified ArrowRight
          // confirms the highlighted leaf or exact-match folder just like Enter.
          if (!hasSelection && !hasModifier && isCaretAtTokenEnd() && trySelectHighlighted()) {
            event.preventDefault();
            break;
          }
          if (horizontalMove) tryCrossAdjacentMention(horizontalMove);
          break;
        }
        case 'ArrowLeft': {
          if (tryNavigateBack(true)) {
            event.preventDefault();
            break;
          }
          if (horizontalMove) tryCrossAdjacentMention(horizontalMove);
          break;
        }
        case 'Backspace': {
          if (tryNavigateBack(false)) event.preventDefault();
          break;
        }
        case 'ArrowDown': {
          if (ctx.readonly) return;
          ctx.onHighlightMove(ctx.highlightedItem ? 'next' : 'first');
          break;
        }
        case 'ArrowUp': {
          if (ctx.readonly) return;
          ctx.onHighlightMove(ctx.highlightedItem ? 'prev' : 'last');
          break;
        }
        case 'Home': {
          if (event.metaKey || event.ctrlKey) return;
          if (ctx.readonly) return;
          event.preventDefault();
          ctx.onHighlightMove('first');
          break;
        }
        case 'End': {
          if (event.metaKey || event.ctrlKey) return;
          if (ctx.readonly) return;
          event.preventDefault();
          ctx.onHighlightMove('last');
          break;
        }
        case 'Escape': {
          onMenuClose();
          event.stopPropagation();
          break;
        }
      }
    },
    [
      dispatchTransaction,
      editor,
      isComposingNow,
      markdownQuotes,
      menuOpen,
      readSelection,
      writeSelection,
    ]
  );

  // Native, not React: chips render through portals, and React routes a
  // portal's events through its React parent instead of the editor element.
  const onClickPrimitive = React.useCallback(
    (event: MouseEvent) => {
      if (isComposingNow()) return;
      const ctx = contextRef.current;
      const pointerDown = pointerDownRef.current;
      pointerDownRef.current = null;
      const dragged =
        !!pointerDown &&
        Math.hypot(event.clientX - pointerDown.x, event.clientY - pointerDown.y) > 3;
      const target = event.target instanceof Element ? event.target : null;
      const chipElement = target?.closest<HTMLElement>('[data-mention-start]');
      if (!chipElement && element && !dragged) {
        // An empty text node has no hit-test width. Safari can map a click in
        // the small leading margin to the start of the entire paragraph.
        const leading = Array.from(
          element.querySelectorAll<HTMLElement>('[data-mention-start]')
        ).find((chip) => {
          const start = Number(chip.dataset.mentionStart);
          if (start !== 0 && documentRef.current.text[start - 1] !== '\n') return false;
          const box = chip.getBoundingClientRect();
          return (
            event.clientX >= box.left - 6 &&
            event.clientX < box.left &&
            event.clientY >= box.top &&
            event.clientY <= box.bottom
          );
        });
        if (leading) {
          const start = Number(leading.dataset.mentionStart);
          writeSelection(
            event.shiftKey ? (pointerDown?.anchor ?? readSelection().start) : start,
            start
          );
          return;
        }
      }
      if (chipElement && element?.contains(chipElement)) {
        // Pointer drags and Shift-click extend the editor's range. Do not turn
        // their trailing click into a preview or collapse the selection.
        const nativeSelection = element.ownerDocument.getSelection();
        if (dragged && nativeSelection && !nativeSelection.isCollapsed) return;
        const start = Number(chipElement.dataset.mentionStart);
        const end = Number(chipElement.dataset.mentionEnd);
        // A click lands the caret on the chip's nearer edge, never inside it.
        const rects = Array.from(chipElement.getClientRects());
        const first = rects[0];
        const towardStart =
          !!first &&
          event.clientY <= first.bottom &&
          event.clientX < first.left + (first.right - first.left) / 2 &&
          (rects.length === 1 || event.clientY >= first.top);
        const edge = towardStart ? start : end;
        if (event.shiftKey) {
          writeSelection(pointerDown?.anchor ?? readSelection().start, edge);
          return;
        }
        writeSelection(edge, edge);
        onMentionUpdate(documentRef.current.text, edge);
        const mention = ctx.mentions.find(
          (candidate) => candidate.start === start && candidate.end === end
        );
        if (mention && ctx.onMentionClick) ctx.onMentionClick(mention);
        return;
      }
      onMentionUpdate(documentRef.current.text, readSelection().start);
    },
    [editor, element, onMentionUpdate, readSelection, writeSelection]
  );

  const onClickPrimitiveRef = React.useRef(onClickPrimitive);
  onClickPrimitiveRef.current = onClickPrimitive;

  // A textarea keeps its selection across focus; a contenteditable puts the
  // caret at its start. Programmatic and keyboard focus restore the caret the
  // editor already had; a pointer press places it where it lands.
  const pointerFocusRef = React.useRef(false);
  const onFocusPrimitive = React.useCallback(() => {
    setFocused(true);
    const kept = selectionRef.current;
    if (kept && !pointerFocusRef.current) {
      writeSelection(kept.start, kept.end);
      // Some engines collapse the DOM caret to the start once focus completes;
      // put the kept caret back unless something chose a newer one meanwhile.
      const writes = selectionWritesRef.current;
      queueMicrotask(() => {
        if (selectionWritesRef.current !== writes || !isFocused()) return;
        writeSelection(kept.start, kept.end);
      });
    }
    pointerFocusRef.current = false;
    onMentionUpdate(documentRef.current.text, readSelection().start);
  }, [isFocused, onMentionUpdate, readSelection, writeSelection]);

  const onCompositionStartPrimitive = React.useCallback(() => {
    composingRef.current = true;
    clearImeCompositionEnd(element);
    compositionBaseTextRef.current = documentRef.current.text;
    contextRef.current.cancelMentionPreparation();
  }, [element]);

  const onCompositionEndPrimitive = React.useCallback(() => {
    composingRef.current = false;
    recordImeCompositionEnd(element);
    // Lexical commits the composed text in its own handler, which runs before
    // this one; make sure the owner received it and flush any deferred edits.
    if (!isComposingNow()) {
      const flushed = flushPendingTransactions();
      compositionBaseTextRef.current = null;
      if (!flushed && !isPublished()) {
        publish(documentRef.current, readSelection().end);
      }
    }
  }, [element, flushPendingTransactions, isComposingNow, isPublished, publish, readSelection]);

  const mirrorSelection = !!context.getMentionChip;
  const containerProps = stylex.props(inputStyles.container, containerXstyle);
  const inputStyleProps = stylex.props(
    inputStyles.input,
    xstyle,
    markdownQuotes && quoteStyles.editor
  );
  return (
    <div className={cn(containerProps.className, containerClassName)} style={containerProps.style}>
      <div
        role="combobox"
        id={context.inputId}
        aria-expanded={menuOpen}
        aria-controls={context.listId}
        aria-labelledby={context.labelId}
        aria-autocomplete="list"
        aria-activedescendant={context.highlightedItem?.ref.current?.id}
        aria-disabled={context.disabled || disabled || undefined}
        aria-readonly={context.readonly || readOnly || undefined}
        aria-required={required || undefined}
        aria-multiline="true"
        aria-placeholder={placeholder}
        dir={context.dir}
        // Focusable like the textarea it replaced, in every engine (jsdom and some
        // embedded views do not treat contenteditable alone as focusable).
        tabIndex={disabled ? undefined : 0}
        {...elementProps}
        ref={composedRef}
        data-composer-editor=""
        data-no-focus-ring={focusRing === false ? '' : undefined}
        data-placeholder={placeholder}
        data-empty={paint.empty ? '' : undefined}
        data-system-selection={mirrorSelection ? '' : undefined}
        data-disabled={disabled ? '' : undefined}
        className={cn(inputStyleProps.className, className)}
        style={
          {
            ...inputStyleProps.style,
            '--composer-rows': rows,
            ...style,
          } as React.CSSProperties
        }
        // Chip glyphs repaint under native spelling decorations.
        spellCheck={mirrorSelection ? false : spellCheck}
        onKeyDownCapture={composeEventHandlers(onKeyDownPrimitive, onKeyDown)}
        onPasteCapture={onPaste}
        onCopyCapture={onCopy}
        onCutCapture={onCut}
        onClick={onClick}
        onFocus={composeEventHandlers(onFocus, onFocusPrimitive)}
        onBlur={composeEventHandlers(onBlur, () => {
          // Some engines end a composition by blurring, without compositionend.
          const wasComposing = composingRef.current;
          composingRef.current = false;
          clearImeCompositionEnd(element);
          setFocused(false);
          const flushed = flushPendingTransactions();
          compositionBaseTextRef.current = null;
          if (wasComposing && !flushed && !isComposingNow() && !isPublished()) {
            publish(documentRef.current, readSelection().end);
          }
        })}
        onCompositionStart={composeEventHandlers(onCompositionStart, onCompositionStartPrimitive)}
        onCompositionEnd={composeEventHandlers(onCompositionEnd, onCompositionEndPrimitive)}
      />
      <MentionDecorations
        editor={editor}
        offsets={paint.offsets}
        selection={paint.selection}
        focused={focused}
      />
    </div>
  );
});

MentionInput.displayName = INPUT_NAME;

const Input = MentionInput;

export { Input, MentionInput };

export type { InputElement, MentionInputProps };
