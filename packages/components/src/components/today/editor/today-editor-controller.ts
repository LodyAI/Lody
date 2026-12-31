import { registerPlainText } from '@lexical/plain-text';
import {
  $getSelection,
  $isRangeSelection,
  COMMAND_PRIORITY_CRITICAL,
  COMMAND_PRIORITY_HIGH,
  COPY_COMMAND,
  CUT_COMMAND,
  DRAGSTART_COMMAND,
  INSERT_LINE_BREAK_COMMAND,
  INSERT_PARAGRAPH_COMMAND,
  KEY_BACKSPACE_COMMAND,
  KEY_DOWN_COMMAND,
  PASTE_COMMAND,
  REDO_COMMAND,
  UNDO_COMMAND,
  createEditor,
  type LexicalEditor,
} from 'lexical';
import {
  buildTodayLink,
  createTodayAssetId,
  createTodayLinkedHistory,
  followTodayRedirects,
  TODAY_REDIRECT_MAX_HOPS,
  getTodayDocId,
  normalizeTodayCodeLang,
  moveTodayNodesBetweenPages,
  parseTodayTable,
  diffIntoLoroText,
  serializeTodayTable,
  sliceTodayRich,
  type FocusIntent,
  type TodayMoveTarget,
  type TodayFragment,
  type TodayDate,
  type TodayNodeView,
  type TodayMentionTarget,
  type TodayNodeId,
  type TodayTableEdit,
  type TodayImageRef,
} from '@lody/shared';
import {
  buildSessionLink,
  buildTodayWebUrl,
  parseTodayLink,
  type TodayLink,
} from '@lody/shared/session-link';
import type { TodayPageStore } from '@/lib/today/today-page-store';
import type { TodayPageStoreCache } from '../../../providers/today-page-store-cache';
import { MentionDecoratorNode } from '@/ui/mention/mention-node';
import {
  $domPointToOffset,
  $ensureMentionCaretTarget,
  $readComposerValue,
  $readSelectionOffsets,
  $setSelectionOffsets,
} from '@/ui/mention/composer-document';
import { caretEdgeLines, offsetFromPoint } from './caret-geometry';
import {
  TODAY_CLIPBOARD_MIME,
  TODAY_CLIPBOARD_VERSION,
  blockRange,
  parseTodayClipboard,
  resolveBlockKey,
  escalateSelection,
  extendFocus,
  selectionCovers,
  linkifyTodayFragments,
  linkifyTodayText,
  serializeTodayFragments,
  todayRichToPlain,
  topLevelSelection,
  type BlockIntent,
  type TodayMentionText,
} from './block-selection';
import { MENTION_KEYS, resolveMentionKey } from './mention-keys';
import { writeTextToClipboard } from '@/lib/clipboard';
import {
  buildAppSessionUrl,
  getAppSessionUrlOrigins,
  isPlainLinkPasteShortcut,
  readPastedWorkspaceSessionLink,
} from '@/lib/session-app-url';
import { getAppShareOrigin } from '@/lib/app-location';
import {
  readPastedTodayLink,
  todayNodeLinkClipboard,
  todayNodeLinkLabel,
} from '../today-node-link';
import { writeRichTextToClipboard } from '@/lib/clipboard';
import { getInFlightSessionMentionPreviewOffsetX } from '@/lib/session-mention-drag';
import { TODAY_FOLD_OVERHANG_PX } from '../outline.stylex';
import { projectTodayDrop, type TodayDropRow, type TodayDropTarget } from '../today-dnd';
import { $readTodayEditorRich, bindLoroText } from './loro-lexical-binding';
import { isImeKey, resolveOutlineKey, type OutlineIntent } from './outline-keys';
import { isMac } from '@/lib/commands/platform';
import { openTodayDeepLink } from '@/lib/session-deep-link';
import {
  isTodayImageElsewhere,
  prepareTodayImage,
  resolveTodayImage,
  storeTodayImage,
  type PreparedTodayImage,
  type TodayImageEnvironment,
  type TodayImageStoreOptions,
} from '../today-image-assets';
import { TodayImageUploads } from './today-image-uploads';
import {
  TODAY_COPY_MAX_BYTES,
  TODAY_COPY_MAX_IMAGES,
  createTodayCopyImages,
  type TodayCopyImages,
} from '../today-copy-images';
import {
  isTodayImageOnlyCopy,
  readTodayCopyHtmlPayload,
  serializeTodayCopyHtml,
  todayCopyImages,
  todayCopyNodes,
  type TodayCopyImage,
  type TodayCopyNode,
} from './today-clipboard-html';

import {
  paintTodayLinks,
  todayLinkAtPoint,
  todayLinkRanges,
  type TodayLinkRange,
} from './link-highlights';

/** Image files on a clipboard or drop, in order. */
export function todayImageFiles(data: DataTransfer | null | undefined): File[] {
  if (!data) return [];
  return Array.from(data.files ?? []).filter((file) => file.type.startsWith('image/'));
}

export type TodayActiveNode = { store: TodayPageStore; nodeId: TodayNodeId };

/** The web custom clipboard format carrying the structured payload. */
export const TODAY_WEB_CLIPBOARD_MIME = 'web application/x-lody-today';
/** How long a copy waits for its images before writing link lines instead. */
export const TODAY_COPY_IMAGE_TIMEOUT_MS = 10_000;
/** A copy says it is adding images only once that takes longer than this. */
export const TODAY_COPY_PROGRESS_DELAY_MS = 300;

/**
 * What a block copy reports (.agents/docs/today-rich-nodes.md §5). `preparing`:
 * the text is on the clipboard and images are still being added. `copied`:
 * done, with `images` inline and `linked` written as link lines. `skipped`: the
 * user chose text only. `aborted`: the window lost focus first, so the images
 * were left out. `superseded`: a later copy replaced this one.
 */
export type TodayCopyStatus =
  | { kind: 'preparing'; images: number }
  | { kind: 'copied'; images: number; linked: number }
  | { kind: 'skipped' }
  | { kind: 'aborted' }
  | { kind: 'superseded' };

/** The words of a copied image's link line (set by the host for the UI language). */
export type TodayCopyLabels = {
  /** `Image: <alt>`; an image without alt text gets the generic word. */
  image(alt: string | undefined): string;
  /** `(Open in Lody)`, after the label in HTML. */
  open: string;
};
export type TodayBlockSelection = { store: TodayPageStore; ids: TodayNodeId[] };
export type TodayDropIndicator =
  | {
      kind: 'line';
      top: number;
      left: number;
      width: number;
      parentId?: string | null;
      depth?: number;
    }
  | { kind: 'blocked'; x: number; y: number };
export type TodayDragGhost = {
  x: number;
  y: number;
  label: string;
  count: number;
  descendantCount?: number;
  touch?: boolean;
  /** Released: gliding to where it landed, or back home (~100ms), then gone. */
  settling?: boolean;
};
/** Indentation per outline level; matches the rows' padding. */
export const TODAY_INDENT_PX = 22;
export const TODAY_MOBILE_INDENT_PX = 16;

function isElement(target: EventTarget | null): target is Element {
  return !!target && 'nodeType' in target && target.nodeType === Node.ELEMENT_NODE;
}

/** What a press on the surface leaves alone: rows and controls handle their own. */
const SURFACE_CONTENT =
  '[data-today-node], button, a, input, textarea, [contenteditable="true"], [role="menu"], [role="dialog"]';

/** Distance from a row's start to its bullet's centre (12px fold toggle + half the 16px bullet box). */
const TODAY_BULLET_CENTER_PX = 20;
const DRAG_THRESHOLD_PX = 5;
/** Hovering where a drop would go into a folded node unfolds it after this long. */
const DRAG_UNFOLD_DELAY_MS = 500;
/** How long the released card glides before it disappears. */
const DRAG_SETTLE_MS = 120;

/** The structural moves the node editor and block selection share; `within` is the zoomed root. */
const OUTLINE_MOVES = {
  indent: (outline, ids) => outline.indent(ids),
  outdent: (outline, ids, within) => outline.outdent(ids, { within }),
  'move-up': (outline, ids) => outline.moveUp(ids),
  'move-down': (outline, ids) => outline.moveDown(ids),
} satisfies Record<
  string,
  (outline: TodayPageStore['outline'], ids: TodayNodeId[], within?: TodayNodeId) => unknown
>;

export type TodaySessionPickerState = {
  store: TodayPageStore;
  nodeId: TodayNodeId;
  query: string;
  index: number;
  /** Offset of the `@`; the mention replaces `start..start + 1 + query.length`. */
  start: number;
  tab: TodayPickerTab;
};
export type TodayPickerTab = 'all' | 'member' | 'session';
/**
 * An `@` (or full-width `＠`) at the line start or after whitespace, then the
 * query up to the caret: no newline and no other mention inside it.
 */
const PICKER_TRIGGER = /(?:^|[\s\uFFFC])([@＠])([^\n\uFFFC]*)$/;

/** The open picker, if the caret ends an `@query`. */
export function findPickerTrigger(
  text: string,
  caret: number
): { start: number; query: string } | null {
  const match = PICKER_TRIGGER.exec(text.slice(0, caret));
  if (!match) return null;
  const query = match[2] ?? '';
  return { start: caret - query.length - 1, query };
}
type CaretTarget =
  | number
  | 'start'
  | 'end'
  | { goalX: number; edge: 'top' | 'bottom' }
  | { anchor: number; focus: number };

/**
 * One Lexical editor for a whole Today surface, mounted on whichever node is
 * being edited; every other node renders as static text with identical
 * metrics. Structural keys run outline operations through the page undo and
 * hand focus to the resulting node, across days when the caret leaves a page.
 * The page holding the caret is pinned so scrolling never releases it.
 * Behavior: specs/today-outline.md (Outline editing).
 */
/** The cells of a typed GFM header row (`| a | b |`, two or more cells), else null. */
export function todayTypedTableHeader(text: string): string[] | null {
  const line = text.trim();
  if (line.includes('\n') || !/^\|.*\|$/u.test(line) || line.length < 3) return null;
  // Split only unescaped pipes without requiring RegExp lookbehind in Safari.
  const cells: string[] = [];
  let start = 1;
  for (let i = 1; i < line.length; i++) {
    if (line[i] !== '|' || (i < line.length - 1 && line[i - 1] === '\\')) continue;
    cells.push(line.slice(start, i).trim().replaceAll('\\|', '|'));
    start = i + 1;
  }
  return cells.length >= 2 && cells.some((cell) => cell) ? cells : null;
}

/** The table an empty node turns into: a header and one body row, two columns. */
const TODAY_EMPTY_TABLE = '|  |  |\n| --- | --- |\n|  |  |';

/** A table cell by row (0 = header) and column. */
export type TodayTableCell = { row: number; col: number };

/** Block-selection keys that write the page; a read-only page ignores them. */
const READ_ONLY_BLOCKED_KEYS: ReadonlySet<BlockIntent['type']> = new Set<BlockIntent['type']>([
  'undo',
  'redo',
  'delete',
  'cycle-todo',
  'indent',
  'outdent',
  'move-up',
  'move-down',
]);

export class TodayEditorController {
  readonly editor: LexicalEditor;
  private active: TodayActiveNode | null = null;
  private selection: TodayBlockSelection | null = null;
  private blockAnchor: TodayNodeId | null = null;
  /** Text selection a Shift+Up/Down block selection came from; Esc restores it. */
  private textOrigin: {
    store: TodayPageStore;
    nodeId: TodayNodeId;
    anchor: number;
    focus: number;
  } | null = null;
  private coveredFor: {
    snapshot: unknown;
    ids: readonly TodayNodeId[];
    covered: Set<TodayNodeId>;
  } | null = null;
  private blockFocus: TodayNodeId | null = null;
  private surface: HTMLElement | null = null;
  private stopPointer: (() => void) | null = null;
  private picker: TodaySessionPickerState | null = null;
  /** The `@` the user dismissed with Esc (`nodeId:offset`): it stays closed. */
  private pickerDismissedFor: string | null = null;
  /** Candidates the picker currently shows, set by its view. */
  pickerItems: readonly TodayMentionTarget[] = [];
  private dropIndicator: TodayDropIndicator | null = null;
  private dragGhost: TodayDragGhost | null = null;
  private cancelSettle: (() => void) | null = null;
  private touchDragging = false;
  private selectedMention: { kind: string; id: string; start: number } | null = null;
  mobile = false;
  private _readOnly = false;
  get readOnly(): boolean {
    return this._readOnly;
  }
  set readOnly(next: boolean) {
    if (this._readOnly === next) return;
    this._readOnly = next;
    this.editor.setEditable(!next);
    if (next) {
      this.deactivate(false);
    }
    this.notify();
  }
  onSessionMentionTap:
    | ((sessionId: string, anchor: HTMLElement, mode: 'browse' | 'edit') => void)
    | null = null;
  private pointerSelecting = false;
  /** Workspace whose session links may be pasted into a node. */
  workspaceId: string | null = null;
  /** Workspace slug whose HTTP(S) conversation URLs may be pasted into a node. */
  workspaceSlug: string | null = null;
  /** The viewer's local date (set by the host): where "Move to today" goes. */
  today: TodayDate | null = null;
  /** The last move between two days: one undo or redo steps both pages. */
  private readonly linked = createTodayLinkedHistory<TodayPageStore>();
  /** Mobile multi-select, entered explicitly; a menu's target selection is not it. */
  private multiSelecting = false;
  /** Plain-text form of a mention in copies and the Convert to task prompt (set by the host). */
  mentionText: TodayMentionText = (mention) => `@${mention.id}`;
  /** A mention's title in link labels (set by the host). */
  mentionTitle: (mention: TodayMentionTarget) => string = (mention) =>
    mention.label ?? `@${mention.id}`;
  /**
   * Whether node links are https addresses (cloud workspaces, set by the
   * host) or `lody://` links (local-only workspaces).
   */
  webLinks = false;
  /** Where images of this surface are stored (set by the host); null disables inserting. */
  imageEnv: TodayImageEnvironment | null = null;
  /** Reports an image that could not be inserted (set by the host). */
  onImageError: ((error: unknown) => void) | null = null;
  /** Reports how a block copy with images went (set by the host). */
  onCopyStatus: ((status: TodayCopyStatus) => void) | null = null;
  copyLabels: TodayCopyLabels = {
    image: (alt) => `Image: ${alt?.trim() || 'image'}`,
    open: '(Open in Lody)',
  };
  /** Reads an image's bytes for a copy (replaced in stories). */
  copyImageSource: ((image: TodayImageRef) => Promise<Blob>) | null = null;
  private copyImageCache: { env: TodayImageEnvironment; images: TodayCopyImages } | null = null;
  /** Bumped by every copy; an upgrade still running for an older one gives up. */
  private copyGeneration = 0;
  /** Ends the running upgrade's listeners and timers. */
  private endCopyUpgrade: ((reason?: 'skipped' | 'aborted' | 'superseded') => void) | null = null;
  private prefetchTimer: ReturnType<typeof setTimeout> | null = null;
  /** Compresses a picked image and computes its ThumbHash (replaced in stories and tests). */
  prepareImage: (file: Blob) => Promise<PreparedTodayImage> = (file) => prepareTodayImage(file);
  /** Stores prepared bytes under the given asset id, reporting progress (replaced in stories and tests). */
  storeImage: (
    env: TodayImageEnvironment,
    prepared: PreparedTodayImage,
    options: TodayImageStoreOptions
  ) => Promise<TodayImageRef> = storeTodayImage;
  /** How long an upload shows "Uploaded ✓" before the image is written (0 in tests). */
  uploadStoredHoldMs = 700;
  /**
   * Images on their way into a page: shown with their progress where they will
   * go, and written (one undo step per paste, drop or pick) only once stored.
   */
  readonly uploads = new TodayImageUploads({
    env: () => this.imageEnv,
    prepare: (file) => this.prepareImage(file),
    store: (env, prepared, options) => this.storeImage(env, prepared, options),
    commit: (store, anchor, refs) => this.placeImages(store, anchor, refs),
    onError: (error) => this.onImageError?.(error),
    storedHoldMs: () => this.uploadStoredHoldMs,
  });
  private pendingCaret: CaretTarget = 'end';
  private root: HTMLElement | null = null;
  private binding: { dispose(): void } | null = null;
  /**
   * The page last edited or selected: kept open while the surface uses it, and
   * the page undo/redo act on when no node or block is active (e.g. after a
   * selection deleted every node). `held` turns true once the asynchronous
   * acquire lands; a pin released before that releases on landing instead.
   */
  private pinned: { store: TodayPageStore; held: boolean; released: boolean } | null = null;
  private readonly days = new Map<TodayDate, TodayPageStore>();
  private readonly listeners = new Set<() => void>();
  private version = 0;
  private readonly cleanups: Array<() => void> = [];
  /** Links drawn in the node being edited, refreshed on every editor update. */
  private links: TodayLinkRange[] = [];

  constructor(private readonly cache: TodayPageStoreCache) {
    this.editor = createEditor({
      namespace: 'lody-today',
      nodes: [MentionDecoratorNode],
      onError: (error) => console.error('Today editor error', error),
    });
    this.cleanups.push(
      registerPlainText(this.editor),
      // Keep an editable caret target before every mention, as the composer does.
      this.editor.registerNodeTransform(MentionDecoratorNode, (node) => {
        $ensureMentionCaretTarget(node);
      }),
      this.editor.registerCommand(
        KEY_DOWN_COMMAND,
        (event) => this.onKeyDown(event),
        COMMAND_PRIORITY_HIGH
      ),
      // Android Gboard routes Enter/Backspace via beforeinput (keydown keyCode 229).
      this.editor.registerCommand(
        INSERT_PARAGRAPH_COMMAND,
        () => this.onSoftEnter(),
        COMMAND_PRIORITY_HIGH
      ),
      this.editor.registerCommand(
        KEY_BACKSPACE_COMMAND,
        (event) => this.onSoftBackspace(event),
        COMMAND_PRIORITY_HIGH
      ),
      // A mention chip drags its conversation out (`TodaySessionMention`); the editor
      // must not write its text selection into that transfer as a text drag source.
      this.editor.registerCommand(
        DRAGSTART_COMMAND,
        (event) => isElement(event.target) && event.target.closest('[data-today-mention]') !== null,
        COMMAND_PRIORITY_HIGH
      ),
      this.editor.registerCommand(
        UNDO_COMMAND,
        () => this.history('undo'),
        COMMAND_PRIORITY_CRITICAL
      ),
      this.editor.registerCommand(
        REDO_COMMAND,
        () => this.history('redo'),
        COMMAND_PRIORITY_CRITICAL
      ),
      this.editor.registerCommand(
        KEY_DOWN_COMMAND,
        (event) => this.onPickerKey(event),
        COMMAND_PRIORITY_CRITICAL
      ),
      // After the picker (same priority, registered later), before outline keys.
      this.editor.registerCommand(
        KEY_DOWN_COMMAND,
        (event) => this.onMentionKey(event),
        COMMAND_PRIORITY_CRITICAL
      ),
      this.editor.registerCommand(
        COPY_COMMAND,
        (event) => this.onEditorCopy(event, false),
        COMMAND_PRIORITY_HIGH
      ),
      this.editor.registerCommand(
        CUT_COMMAND,
        (event) => this.onEditorCopy(event, true),
        COMMAND_PRIORITY_HIGH
      ),
      this.editor.registerCommand(
        PASTE_COMMAND,
        (event) => this.onEditorPaste(event),
        COMMAND_PRIORITY_HIGH
      ),
      this.editor.registerUpdateListener(() => this.refreshLinks()),
      this.editor.registerUpdateListener(({ editorState }) => {
        const active = this.active;
        if (!active) return;
        // The `@` menu waits while an IME composes (e.g. a full-width ＠).
        const composing = this.editor.isComposing();
        const { offsets, trigger, selectedMention } = editorState.read(() => {
          const offsets = $readSelectionOffsets();
          const caret = offsets && offsets.start === offsets.end ? offsets.start : null;
          let singleMention: { kind: string; id: string; start: number } | null = null;
          if (offsets && offsets.end - offsets.start === 1) {
            const rich = $readTodayEditorRich();
            const hit = rich.mentions.find((m) => m.start === offsets.start);
            if (hit) singleMention = { kind: hit.kind, id: hit.id, start: hit.start };
          }
          return {
            offsets,
            selectedMention: singleMention,
            trigger:
              composing || caret === null
                ? null
                : findPickerTrigger($readComposerValue().text, caret),
          };
        });
        const mentionChanged =
          this.selectedMention?.kind !== selectedMention?.kind ||
          this.selectedMention?.id !== selectedMention?.id ||
          this.selectedMention?.start !== selectedMention?.start;
        if (mentionChanged) {
          this.selectedMention = selectedMention;
          this.notify();
        }
        if (offsets) {
          active.store.undo.setSelection({
            nodeId: active.nodeId,
            anchor: offsets.start,
            focus: offsets.end,
          });
        }
        if (!trigger || this.pickerDismissedFor === `${active.nodeId}:${trigger.start}`) {
          this.closePicker();
          return;
        }
        const { query, start } = trigger;
        const same =
          this.picker?.nodeId === active.nodeId &&
          this.picker.start === start &&
          this.picker.query === query;
        if (same) return;
        this.picker = {
          store: active.store,
          nodeId: active.nodeId,
          query,
          index: 0,
          start,
          tab: this.picker?.tab ?? 'all',
        };
        this.notify();
      })
    );
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  getVersion = () => this.version;
  private notify() {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }
  isActive(store: TodayPageStore, nodeId: TodayNodeId) {
    return this.active?.store === store && this.active.nodeId === nodeId;
  }
  isBlockSelected(store: TodayPageStore, nodeId: TodayNodeId) {
    if (this.selection?.store !== store) return false;
    // Descendants of a selected row are acted on with it, so they show as selected.
    const rows = this.rowsOf(store);
    if (this.coveredFor?.snapshot !== rows || this.coveredFor.ids !== this.selection.ids) {
      this.coveredFor = {
        snapshot: rows,
        ids: this.selection.ids,
        covered: selectionCovers(rows, this.selection.ids),
      };
    }
    return this.coveredFor.covered.has(nodeId);
  }
  getActive() {
    return this.active;
  }
  getSelectedMention() {
    return this.selectedMention;
  }
  canUndo() {
    const store = this.active?.store ?? this.selection?.store ?? this.pinned?.store;
    return !!store?.undo.canUndo();
  }
  canRedo() {
    const store = this.active?.store ?? this.selection?.store ?? this.pinned?.store;
    return !!store?.undo.canRedo();
  }
  undo(): boolean {
    return this.history('undo');
  }
  redo(): boolean {
    return this.history('redo');
  }
  selectMentionInEditor(sessionId: string): boolean {
    if (!this.active) return false;
    const mention = this.editor
      .getEditorState()
      .read(() =>
        $readTodayEditorRich().mentions.find((m) => m.kind === 'session' && m.id === sessionId)
      );
    if (!mention) return false;
    this.editor.update(() => $setSelectionOffsets(mention.start, mention.start + 1), {
      discrete: true,
    });
    return true;
  }
  runActiveIntent(
    type:
      | 'indent'
      | 'outdent'
      | 'move-up'
      | 'move-down'
      | 'cycle-todo'
      | 'toggle-fold'
      | 'zoom-in'
      | 'block-select'
  ) {
    if (this._readOnly) return;
    const active = this.active;
    if (!active) return;
    if (type === 'toggle-fold') {
      const node = active.store.outline.getNode(active.nodeId);
      if (node?.hasChildren) active.store.outline.setCollapsed(active.nodeId, !node.collapsed);
      return;
    }
    const offset = this.root ? this.liveSelection(this.root).anchor : 0;
    this.run(active, { type }, offset, 0, offset);
    this.notify();
  }
  insertNewline() {
    if (this._readOnly || !this.active) return;
    this.editor.dispatchCommand(INSERT_LINE_BREAK_COMMAND, false);
  }
  triggerMentionPicker() {
    if (this._readOnly) return;
    const active = this.active;
    const root = this.root;
    if (!active || !root) return;
    const state = this.liveSelection(root);
    const start = Math.min(state.anchor, state.focus);
    const end = Math.max(state.anchor, state.focus);
    const text = active.store.outline.getText(active.nodeId);
    if (!text) return;
    const before = start > 0 ? text.toString()[start - 1] : undefined;
    const prefix = before && !/[\s\uFFFC]/.test(before) ? ' @' : '@';
    active.store.undo.editText(text, (target) => {
      if (end > start) target.delete(start, end - start);
      target.insert(start, prefix);
    });
    this.pickerDismissedFor = null;
    this.activate(active.store, active.nodeId, start + prefix.length);
  }
  toggleBlockSelection(store: TodayPageStore, nodeId: TodayNodeId) {
    if (this.selection?.store !== store) {
      this.selectBlocks(store, [nodeId]);
      return;
    }
    const existing = this.selection.ids;
    const next = existing.includes(nodeId)
      ? existing.filter((id) => id !== nodeId)
      : [...existing, nodeId];
    if (next.length === 0) this.clearBlockSelection();
    else this.selectBlocks(store, next);
  }
  selectAllInDay(store: TodayPageStore) {
    const zoomRoot = this.zoomRoot(store);
    const ids = this.rowsOf(store)
      .filter((node) => node.id !== zoomRoot && node.parentId === zoomRoot)
      .map((node) => node.id);
    if (ids.length > 0) this.selectBlocks(store, ids);
  }
  runSelectionMove(type: 'indent' | 'outdent' | 'move-up' | 'move-down') {
    if (this._readOnly) return;
    const selection = this.selection;
    if (!selection) return;
    const { store } = selection;
    const visible = this.rowsOf(store);
    const zoomRoot = this.zoomRoot(store);
    const roots = topLevelSelection(visible, selection.ids).filter((id) => id !== zoomRoot);
    if (roots.length === 0) return;
    store.undo.structural(() => OUTLINE_MOVES[type](store.outline, roots, zoomRoot ?? undefined));
    this.selectBlocks(store, selection.ids, {
      anchor: this.blockAnchor ?? undefined,
      focus: this.blockFocus ?? undefined,
    });
  }
  getBlockSelection() {
    return this.selection;
  }
  getPicker() {
    return this.picker;
  }
  getEditorRoot() {
    return this.root;
  }
  /** The address of the link drawn under (x, y) in the node being edited. */
  linkAtPoint(x: number, y: number): string | null {
    return todayLinkAtPoint(this.links, x, y)?.href ?? null;
  }

  private refreshLinks() {
    const root = this.root;
    this.links = root && this.active ? todayLinkRanges(root) : [];
    paintTodayLinks(root, this.links);
  }

  getSurface() {
    return this.surface;
  }
  isSelectingByPointer() {
    return this.pointerSelecting;
  }
  getDropIndicator() {
    return this.dropIndicator;
  }
  getDragGhost() {
    return this.dragGhost;
  }

  private dayRows(store: TodayPageStore, day: Element) {
    const nodes = new Map(this.rowsOf(store).map((node) => [node.id, node] as const));
    const rows: TodayDropRow[] = [];
    const dayRect = day.getBoundingClientRect();
    let contentLeft = dayRect.left;
    let right = dayRect.right;
    let hasDepthZero = false;
    const root = this.zoomRoot(store);
    for (const element of day.querySelectorAll<HTMLElement>('[data-today-node]')) {
      const node = nodes.get(element.dataset.todayNode as TodayNodeId);
      if (!node || node.id === root) continue;
      const rect = element.getBoundingClientRect();
      if (node.depth === 0) {
        contentLeft = rect.left;
        right = rect.right;
        hasDepthZero = true;
      }
      rows.push({
        id: node.id,
        parentId: node.parentId,
        depth: node.depth,
        top: rect.top,
        bottom: rect.bottom,
        collapsed: node.collapsed && node.hasChildren,
      });
    }
    if (rows.length === 0) {
      const placeholder = day.querySelector<HTMLElement>(
        '[data-today-empty-row], [data-today-add-child]'
      );
      if (placeholder) {
        const rect = placeholder.getBoundingClientRect();
        return { rows, contentLeft: rect.left, right: rect.right, emptyLineTop: rect.top };
      }
    }
    if (!hasDepthZero && !this.mobile) {
      contentLeft = dayRect.left - TODAY_FOLD_OVERHANG_PX;
    }
    const emptyLineTop = rows[0]?.top ?? dayRect.top;
    return { rows, contentLeft, right, emptyLineTop };
  }

  /**
   * Project a drop and place its line. `depthOrigin` is the x at which the
   * pointer means depth 0: for a node drag it follows the grab point, so a
   * purely vertical drag keeps the node's depth. A sidebar drag whose preview
   * offset is known aims with the preview's left edge against the rows' left
   * edges; otherwise the pointer aims against the bullet column. The line
   * starts at the target depth's bullet, where the node lands.
   */
  private project(
    store: TodayPageStore,
    day: Element,
    point: { x: number; y: number },
    excluded: ReadonlySet<string>,
    depthOrigin: number | { previewOffsetX: number | null }
  ): TodayDropTarget | null {
    const root = this.zoomRoot(store);
    if (root && !store.outline.getNode(root)) {
      this.dropIndicator = null;
      return null;
    }
    const { rows, contentLeft, right, emptyLineTop } = this.dayRows(store, day);
    const origin =
      typeof depthOrigin === 'number'
        ? depthOrigin
        : depthOrigin.previewOffsetX === null
          ? contentLeft + TODAY_BULLET_CENTER_PX
          : contentLeft + depthOrigin.previewOffsetX;
    const indentPx = this.mobile ? TODAY_MOBILE_INDENT_PX : TODAY_INDENT_PX;
    const target = projectTodayDrop(rows, point, origin, indentPx, excluded, emptyLineTop);
    if (!target) {
      this.dropIndicator = null;
      return null;
    }
    const left = contentLeft + TODAY_BULLET_CENTER_PX + target.depth * indentPx;
    this.dropIndicator = {
      kind: 'line',
      top: target.lineTop,
      left,
      width: Math.max(right - left, 40),
      parentId: target.parentId,
      depth: target.depth,
    };
    return target;
  }

  /** Move nodes (or insert a mention node) at a drop target; `source` may be another day. */
  private dropAt(
    store: TodayPageStore,
    target: TodayDropTarget,
    ids: readonly TodayNodeId[] | null,
    sessionId?: string,
    source: TodayPageStore = store
  ) {
    if (this._readOnly) return;
    const moving = new Set<string>(source === store ? (ids ?? []) : []);
    const parentId = (target.parentId ?? this.zoomRoot(store)) as TodayNodeId | null;
    const siblings = store.outline.childIds(parentId).filter((id) => !moving.has(id));
    const index =
      target.after === null
        ? 0
        : target.after === 'end'
          ? siblings.length
          : siblings.indexOf(target.after as TodayNodeId) + 1;
    if (ids && source !== store) {
      if (this.days.get(store.date) !== store) return;
      this.moveAcross(source, ids, store, { parentId, index }, target.expandParent);
      return;
    }
    store.undo.structural(() => {
      if (target.expandParent && parentId) store.outline.setCollapsed(parentId, false);
      if (ids) store.outline.moveTo(ids, { parentId, index });
      else if (sessionId) {
        store.outline.insertMentionNode({ parentId, index }, { kind: 'session', id: sessionId });
      }
    });
  }

  /** Move subtrees to another day's page; the moved nodes end up selected there. */
  private moveAcross(
    source: TodayPageStore,
    ids: readonly TodayNodeId[],
    target: TodayPageStore,
    at: TodayMoveTarget,
    expandParent = false
  ): TodayNodeId[] {
    if (this._readOnly) return [];
    const keepMultiSelect = this.isMultiSelecting();
    this.clearBlockSelection();
    source.undo.setSelection({ blockSelect: [...ids] });
    const workspaceId = this.workspaceId;
    // The old page records where each moved node went, so its links follow it.
    const targetPage = workspaceId
      ? {
          outline: target.outline,
          undo: target.undo,
          nodeLink: (id: TodayNodeId) =>
            buildTodayLink(workspaceId, target.userId, target.date, id),
        }
      : target;
    const moved = moveTodayNodesBetweenPages(source, ids, targetPage, at, {
      within: this.zoomRoot(source) ?? undefined,
      expandParent,
    });
    if (moved.length === 0) return moved;
    this.linked.record(source, target);
    if (this.days.get(target.date) === target && (!this.mobile || keepMultiSelect)) {
      this.multiSelecting = keepMultiSelect;
      this.selectBlocks(target, moved);
    }
    return moved;
  }

  canMoveToToday(store: TodayPageStore): boolean {
    if (this._readOnly) return false;
    return this.today !== null && store.date !== this.today;
  }

  async moveSelectionToToday(): Promise<TodayNodeId[]> {
    const selection = this.selection;
    if (!selection) return [];
    return this.moveToToday(selection.store, selection.ids);
  }

  async moveToToday(
    store: TodayPageStore,
    nodeIds: readonly TodayNodeId[]
  ): Promise<TodayNodeId[]> {
    const today = this.today;
    if (!today || !this.canMoveToToday(store)) return [];
    const ids = topLevelSelection(this.rowsOf(store), [...nodeIds]).filter(
      (id) => id !== this.zoomRoot(store)
    );
    if (ids.length === 0) return [];
    const shown = this.days.get(today);
    if (shown?.userId === store.userId) {
      return this.moveAcross(store, ids, shown, {
        parentId: null,
        index: shown.outline.childIds(null).length,
      });
    }
    // The stream starts at an earlier day: today's page is not open yet.
    const docId = getTodayDocId(store.userId, today);
    const target = await this.cache.acquire(docId);
    try {
      return this.moveAcross(store, ids, target, {
        parentId: null,
        index: target.outline.childIds(null).length,
      });
    } finally {
      this.cache.releaseRef(docId);
    }
  }

  private dropDayAt(from: TodayPageStore, x: number, y: number) {
    const located = this.dayAt(x, y);
    return located && located.store.userId === from.userId ? located : null;
  }

  /**
   * Handle pressed (bullet or desktop to-do checkbox): after 5px it drags the
   * node (or the whole block selection it belongs to) to any day of the stream;
   * a press without movement zooms/selects unless `options.onClick === 'none'`.
   */
  beginNodeDrag(
    store: TodayPageStore,
    nodeId: TodayNodeId,
    bullet: HTMLElement,
    start: { clientX: number; clientY: number },
    options?: { onClick?: 'zoom' | 'none'; onDragged?: () => void }
  ) {
    if (this._readOnly) return;
    const day = bullet.closest('[data-today-date]');
    const view = bullet.ownerDocument.defaultView;
    if (!day || !view) return;
    this.stopPointer?.();
    const selection =
      this.selection?.store === store && this.selection.ids.includes(nodeId)
        ? this.selection.ids
        : [nodeId];
    const ids = topLevelSelection(this.rowsOf(store), selection);
    const label = store.outline.getNode(ids[0]!)?.text ?? '';
    // Horizontal movement from the grab point changes depth, one indent per level.
    const depthOrigin =
      start.clientX - (store.outline.getNode(ids[0]!)?.depth ?? 0) * TODAY_INDENT_PX;
    let dragging = false;
    let target: TodayDropTarget | null = null;
    let into = store;
    // A drop into a folded node unfolds it once the pointer rests there.
    let unfoldFor: string | null = null;
    let unfoldTimer: ReturnType<typeof setTimeout> | undefined;
    const aimUnfold = (page: TodayPageStore, parentId: string | null) => {
      if (parentId === unfoldFor) return;
      clearTimeout(unfoldTimer);
      unfoldFor = parentId;
      if (!parentId) return;
      unfoldTimer = setTimeout(() => {
        unfoldTimer = undefined;
        page.outline.setCollapsed(parentId as TodayNodeId, false);
      }, DRAG_UNFOLD_DELAY_MS);
    };
    const finish = (commit: boolean, aborted = false) => {
      view.removeEventListener('pointermove', move);
      view.removeEventListener('pointerup', up);
      view.removeEventListener('pointercancel', cancel);
      view.removeEventListener('blur', cancel);
      view.removeEventListener('keydown', key, true);
      clearTimeout(unfoldTimer);
      this.stopPointer = null;
      const wasDragging = dragging;
      const drop = commit ? target : null;
      const line = this.dropIndicator?.kind === 'line' ? this.dropIndicator : null;
      const ghost = this.dragGhost;
      this.dropIndicator = null;
      this.dragGhost = null;
      if (wasDragging && ghost) {
        // The card glides to the line it lands on, or flies back home.
        this.settleGhost(
          drop && line
            ? { ...ghost, x: line.left - 12, y: line.top - 8, settling: true }
            : { ...ghost, x: start.clientX, y: start.clientY, settling: true }
        );
      } else if (wasDragging) this.notify();
      if (wasDragging && !aborted) options?.onDragged?.();
      if (drop) this.dropAt(into, drop, ids, undefined, store);
      if (commit && !wasDragging && options?.onClick !== 'none') {
        if (this.onZoom) this.onZoom(store, nodeId);
        else if (!this.isBlockSelected(store, nodeId)) this.selectBlocks(store, [nodeId]);
      }
    };
    const move = (event: PointerEvent) => {
      // The release happened where we could not see it (another window or app):
      // the drag is over, and a later click must not drop it.
      if ((event.buttons & 1) === 0) return finish(false);
      if (
        !dragging &&
        Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) < DRAG_THRESHOLD_PX
      )
        return;
      if (!dragging) {
        dragging = true;
        this.cancelSettle?.();
        this.deactivate(false);
      }
      const over = this.dropDayAt(store, event.clientX, event.clientY);
      if (over) {
        into = over.store;
        target = this.project(
          into,
          over.day,
          { x: event.clientX, y: event.clientY },
          new Set(into === store ? ids : []),
          depthOrigin
        );
      } else {
        target = null;
        this.dropIndicator = { kind: 'blocked', x: event.clientX, y: event.clientY };
      }
      aimUnfold(into, target?.expandParent ? target.parentId : null);
      this.dragGhost = { x: event.clientX, y: event.clientY, label, count: ids.length };
      this.notify();
    };
    const up = () => finish(true);
    const cancel = () => finish(false);
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !dragging) return;
      // Esc only cancels the drag; it must not also enter block selection.
      event.preventDefault();
      event.stopPropagation();
      finish(false);
    };
    view.addEventListener('pointermove', move);
    view.addEventListener('pointerup', up);
    view.addEventListener('pointercancel', cancel);
    view.addEventListener('blur', cancel);
    view.addEventListener('keydown', key, true);
    this.stopPointer = () => finish(false, true);
  }

  beginTouchNodeDrag(
    store: TodayPageStore,
    nodeId: TodayNodeId,
    rowElement: HTMLElement,
    start: { clientX: number; clientY: number }
  ) {
    if (this._readOnly) return;
    const day = rowElement.closest('[data-today-date]');
    const view = rowElement.ownerDocument.defaultView;
    if (!day || !view) return;
    this.stopPointer?.();
    this.deactivate(false);
    const selection =
      this.selection?.store === store && this.selection.ids.includes(nodeId)
        ? this.selection.ids
        : [nodeId];
    const ids = topLevelSelection(this.rowsOf(store), selection);
    const firstNode = store.outline.getNode(ids[0]!);
    const label = firstNode?.text ?? '';
    const countDescendants = (rootId: TodayNodeId): number => {
      let total = 0;
      const stack = [...store.outline.childIds(rootId)];
      while (stack.length > 0) {
        const next = stack.pop()!;
        total += 1;
        stack.push(...store.outline.childIds(next));
      }
      return total;
    };
    const descendantCount = ids.reduce((sum, id) => sum + countDescendants(id), 0);
    const depthOrigin = start.clientX - (firstNode?.depth ?? 0) * TODAY_MOBILE_INDENT_PX;
    let target: TodayDropTarget | null = null;
    let into = store;
    let lastDepth: number | null = firstNode?.depth ?? null;
    let unfoldFor: string | null = null;
    let unfoldTimer: ReturnType<typeof setTimeout> | undefined;
    let lastY = start.clientY;
    let scrollRaf = 0;
    this.touchDragging = true;
    this.cancelSettle?.();
    this.dragGhost = {
      x: start.clientX,
      y: start.clientY,
      label,
      count: ids.length,
      descendantCount,
      touch: true,
    };
    this.notify();

    const aimUnfold = (page: TodayPageStore, parentId: string | null) => {
      if (parentId === unfoldFor) return;
      clearTimeout(unfoldTimer);
      unfoldFor = parentId;
      if (!parentId) return;
      unfoldTimer = setTimeout(() => {
        unfoldTimer = undefined;
        page.outline.setCollapsed(parentId as TodayNodeId, false);
      }, DRAG_UNFOLD_DELAY_MS);
    };

    const tickEdgeScroll = () => {
      scrollRaf = 0;
      if (!this.touchDragging || !this.surface) return;
      const rect = this.surface.getBoundingClientRect();
      const edge = 60;
      let delta = 0;
      if (lastY < rect.top + edge) delta = -Math.ceil(((rect.top + edge - lastY) / edge) * 10);
      else if (lastY > rect.bottom - edge)
        delta = Math.ceil(((lastY - (rect.bottom - edge)) / edge) * 10);
      if (delta !== 0) {
        this.surface.scrollTop += delta;
        scrollRaf = view.requestAnimationFrame(tickEdgeScroll);
      }
    };

    const finish = (commit: boolean) => {
      view.removeEventListener('pointermove', move);
      view.removeEventListener('pointerup', up);
      view.removeEventListener('pointercancel', cancel);
      view.removeEventListener('blur', cancel);
      clearTimeout(unfoldTimer);
      if (scrollRaf) view.cancelAnimationFrame(scrollRaf);
      this.touchDragging = false;
      this.stopPointer = null;
      const drop = commit ? target : null;
      const line = this.dropIndicator?.kind === 'line' ? this.dropIndicator : null;
      const ghost = this.dragGhost;
      this.dropIndicator = null;
      this.dragGhost = null;
      if (ghost) {
        this.settleGhost(
          drop && line
            ? { ...ghost, x: line.left - 12, y: line.top - 8, settling: true }
            : { ...ghost, x: start.clientX, y: start.clientY, settling: true }
        );
      } else {
        this.notify();
      }
      if (drop) this.dropAt(into, drop, ids, undefined, store);
    };

    const move = (event: PointerEvent) => {
      lastY = event.clientY;
      const over = this.dropDayAt(store, event.clientX, event.clientY);
      if (over) {
        into = over.store;
        target = this.project(
          into,
          over.day,
          { x: event.clientX, y: event.clientY },
          new Set(into === store ? ids : []),
          depthOrigin
        );
        if (target && target.depth !== lastDepth) {
          lastDepth = target.depth;
          try {
            view.navigator?.vibrate?.(10);
          } catch {}
        }
      } else {
        target = null;
        this.dropIndicator = { kind: 'blocked', x: event.clientX, y: event.clientY };
      }
      aimUnfold(into, target?.expandParent ? target.parentId : null);
      this.dragGhost = {
        x: event.clientX,
        y: event.clientY,
        label,
        count: ids.length,
        descendantCount,
        touch: true,
      };
      if (!scrollRaf) scrollRaf = view.requestAnimationFrame(tickEdgeScroll);
      this.notify();
    };
    const up = () => finish(true);
    const cancel = () => finish(false);
    view.addEventListener('pointermove', move);
    view.addEventListener('pointerup', up);
    view.addEventListener('pointercancel', cancel);
    view.addEventListener('blur', cancel);
    this.stopPointer = () => finish(false);
  }

  /** Show the released card gliding to `ghost`, then remove it. */
  private settleGhost(ghost: TodayDragGhost) {
    this.cancelSettle?.();
    this.dragGhost = ghost;
    this.notify();
    const timer = setTimeout(() => {
      this.cancelSettle = null;
      this.dragGhost = null;
      this.notify();
    }, DRAG_SETTLE_MS);
    this.cancelSettle = () => {
      clearTimeout(timer);
      this.cancelSettle = null;
      this.dragGhost = null;
    };
  }

  private closePicker() {
    if (!this.picker) return;
    this.picker = null;
    this.notify();
  }

  /** A conversation dragged from the sidebar hovers at (x, y). */
  hoverExternal(x: number, y: number): TodayDropTarget | null {
    const { target } = this.projectExternal(x, y);
    if (!target) this.dropIndicator = null;
    this.notify();
    return target;
  }

  leaveExternal() {
    if (!this.dropIndicator) return;
    this.dropIndicator = null;
    this.notify();
  }

  /** A conversation dropped from the sidebar: a new mention node at the line. */
  dropExternal(sessionId: string, x: number, y: number) {
    const { located, target } = this.projectExternal(x, y);
    this.dropIndicator = null;
    this.notify();
    if (located && target) this.dropAt(located.store, target, null, sessionId);
  }

  /** Image files dropped on a day: into the row under the pointer, else the page's end. */
  dropImages(files: readonly File[], x: number, y: number) {
    if (this._readOnly) return;
    const located = this.dayAt(x, y);
    if (!located) return;
    const stack = this.surface?.ownerDocument.elementsFromPoint?.(x, y) ?? [];
    const row = stack
      .map((element) => element.closest('[data-today-node]'))
      .find((element) => element && located.day.contains(element));
    const nodeId = row?.getAttribute('data-today-node') as TodayNodeId | null | undefined;
    void this.insertImages(located.store, nodeId ?? null, files);
  }

  private projectExternal(x: number, y: number) {
    if (this._readOnly) return { located: null, target: null };
    const located = this.externalDayAt(x, y);
    const previewOffsetX = getInFlightSessionMentionPreviewOffsetX();
    const target = located
      ? this.project(located.store, located.day, { x, y }, new Set(), { previewOffsetX })
      : null;
    return { located, target };
  }

  private externalDayAt(x: number, y: number) {
    const located = this.dayAt(x, y);
    if (located) return located;
    if (!this.surface) return null;
    const surfaceRect = this.surface.getBoundingClientRect();
    if (
      surfaceRect.width <= 0 ||
      surfaceRect.height <= 0 ||
      x < surfaceRect.left ||
      x > surfaceRect.right ||
      y < surfaceRect.top ||
      y > surfaceRect.bottom
    ) {
      return null;
    }
    const days = this.surface.querySelectorAll('[data-today-date]');
    const lastDay = days.item(days.length - 1);
    if (!lastDay) return null;
    const store = this.days.get(lastDay.getAttribute('data-today-date') as TodayDate);
    if (!store || y <= lastDay.getBoundingClientRect().bottom) return null;
    return { day: lastDay, store };
  }

  private dayAt(x: number, y: number) {
    const stack = this.surface?.ownerDocument.elementsFromPoint?.(x, y) ?? [];
    for (const element of stack) {
      const day = element.closest('[data-today-date]');
      const store = day && this.days.get(day.getAttribute('data-today-date') as TodayDate);
      if (day && store) return { day, store };
    }
    // Beside the readable column (the surface's gutters): the day at that height.
    if (!this.surface) return null;
    for (const day of this.surface.querySelectorAll('[data-today-date]')) {
      const rect = day.getBoundingClientRect();
      const store = this.days.get(day.getAttribute('data-today-date') as TodayDate);
      if (store && y >= rect.top && y <= rect.bottom) return { day, store };
    }
    return null;
  }

  private onPickerKey(event: KeyboardEvent): boolean {
    const picker = this.picker;
    if (!picker || isImeKey(event)) return false;
    const count = this.pickerItems.length;
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowUp': {
        if (count === 0) return false;
        const step = event.key === 'ArrowDown' ? 1 : -1;
        this.picker = { ...picker, index: (picker.index + step + count) % count };
        break;
      }
      case 'Enter':
      case 'Tab': {
        const target = this.pickerItems[picker.index];
        if (!target) return false;
        event.preventDefault();
        queueMicrotask(() => this.acceptPicker(target));
        return true;
      }
      case 'Escape':
        this.pickerDismissedFor = `${picker.nodeId}:${picker.start}`;
        this.picker = null;
        break;
      default:
        return false;
    }
    event.preventDefault();
    event.stopPropagation();
    this.notify();
    return true;
  }

  /** Replace the `@query` with a mention; one undo brings `@query` back. */
  acceptPicker(target: TodayMentionTarget) {
    if (this._readOnly) return;
    const picker = this.picker;
    if (!picker) return;
    this.picker = null;
    const { store, nodeId, start, query } = picker;
    const focus = store.undo.structural(() =>
      store.outline.insertMention(nodeId, start, query.length + 1, target)
    );
    this.apply(store, focus);
  }

  setPickerTab(tab: TodayPickerTab) {
    if (!this.picker || this.picker.tab === tab) return;
    this.picker = { ...this.picker, tab, index: 0 };
    this.notify();
  }

  onOpenMember: ((userId: string) => void) | null = null;

  private readonly reveals = new Map<TodayPageStore, (nodeId: TodayNodeId) => void>();
  /** The focused day, or a node zoomed into: keys, selection and drops stay inside it. */
  private focus: { date: TodayDate; rootId: TodayNodeId | null } | null = null;
  private zoomRows: { from: object; rows: readonly TodayNodeView[] } | null = null;
  /** Zooms into a node: a bullet click or ⌥→ (wired by the host). */
  onZoom: ((store: TodayPageStore, nodeId: TodayNodeId) => void) | null = null;
  /** Leaves one level of focus: ⌥← (wired by the host). */
  onZoomOut: (() => void) | null = null;
  /** Opens a node's menu at its "⋯" button or the pointer (wired by the host). */
  onNodeMenu:
    | ((
        store: TodayPageStore,
        nodeId: TodayNodeId,
        anchor: HTMLElement | { x: number; y: number }
      ) => void)
    | null = null;

  setFocus(focus: { date: TodayDate; rootId: TodayNodeId | null } | null) {
    if (this.focus?.date === focus?.date && this.focus?.rootId === focus?.rootId) return;
    this.focus = focus;
    this.zoomRows = null;
    this.coveredFor = null;
    this.clearBlockSelection();
  }

  /** The node a day is zoomed into, if `store` is that day. */
  zoomRoot(store: TodayPageStore): TodayNodeId | null {
    return this.focus && this.focus.date === store.date ? this.focus.rootId : null;
  }

  /**
   * The rows keys and selection walk: the page's visible rows, or, zoomed in,
   * the zoomed node (depth -1) followed by its subtree.
   */
  rowsOf(store: TodayPageStore): readonly TodayNodeView[] {
    const root = this.zoomRoot(store);
    if (!root) return store.getSnapshot().visible;
    const subtree = store.outline.getSubtree(root);
    if (!subtree) return [];
    if (this.zoomRows?.from === subtree) return this.zoomRows.rows;
    const node = store.outline.getNode(root);
    const rows = node ? [{ ...node, depth: -1 }, ...subtree.visible] : [];
    this.zoomRows = { from: subtree, rows };
    return rows;
  }

  /** A virtualized page scrolls a row it has not mounted into view. */
  registerReveal(store: TodayPageStore, reveal: (nodeId: TodayNodeId) => void) {
    this.reveals.set(store, reveal);
    return () => {
      if (this.reveals.get(store) === reveal) this.reveals.delete(store);
    };
  }

  /** Sections register their open page so the caret can cross days. */
  registerDay(date: TodayDate, store: TodayPageStore) {
    this.days.set(date, store);
    this.notify();
    return () => {
      if (this.days.get(date) === store) this.days.delete(date);
    };
  }

  activate(store: TodayPageStore, nodeId: TodayNodeId, caret: CaretTarget) {
    if (this._readOnly) return;
    const target = store.outline.getNode(nodeId);
    if (!target) return;
    // A table is shown, not edited as text: the caret selects the whole node.
    if (target.block?.kind === 'table') {
      this.selectBlocks(store, [nodeId]);
      return;
    }
    this.selection = null;
    this.multiSelecting = false;
    this.pendingCaret = caret;
    if (this.isActive(store, nodeId) && this.root) {
      this.placeCaret();
      return;
    }
    this.pin(store);
    this.active = { store, nodeId };
    if (!this.pickerDismissedFor?.startsWith(`${nodeId}:`)) this.pickerDismissedFor = null;
    this.notify();
  }

  selectBlocks(
    store: TodayPageStore,
    ids: TodayNodeId[],
    ends: { anchor?: TodayNodeId; focus?: TodayNodeId } = {}
  ) {
    if (ids.length === 0) return;
    this.textOrigin = null;
    this.deactivate(false);
    this.pin(store);
    this.selection = { store, ids };
    this.blockAnchor = ends.anchor ?? ids[0]!;
    this.blockFocus = ends.focus ?? ids.at(-1)!;
    store.undo.setSelection({ blockSelect: ids });
    this.surface?.ownerDocument.getSelection()?.removeAllRanges();
    this.surface?.focus({ preventScroll: true });
    this.schedulePrefetch();
    this.notify();
  }

  /** Scroll a row into view after the keyboard moves a block selection to it. */
  private revealRow(nodeId: TodayNodeId) {
    const row = this.surface?.querySelector<HTMLElement>(
      `[data-today-node="${CSS.escape(nodeId)}"]`
    );
    if (row) row.scrollIntoView?.({ block: 'nearest' });
    else if (this.selection) this.reveals.get(this.selection.store)?.(nodeId);
  }

  clearBlockSelection() {
    this.multiSelecting = false;
    if (!this.selection) return;
    this.selection = null;
    this.notify();
  }

  isMultiSelecting(): boolean {
    return this.multiSelecting && this.selection !== null;
  }

  beginMultiSelect(store: TodayPageStore, ids: TodayNodeId[]) {
    this.multiSelecting = true;
    this.selectBlocks(store, ids);
  }

  /** The scroll surface: owns focus, keys and clipboard while blocks are selected. */
  attachSurface = (element: HTMLElement | null) => {
    this.surface?.removeEventListener('pointerdown', this.onSurfacePointerDown);
    this.surface?.removeEventListener('touchmove', this.onSurfaceTouchMove);
    this.surface = element;
    element?.addEventListener('pointerdown', this.onSurfacePointerDown);
    // Registered non-passive at mount so WebKit can prevent scroll during touch drags.
    element?.addEventListener('touchmove', this.onSurfaceTouchMove, { passive: false });
  };

  private readonly onSurfaceTouchMove = (event: TouchEvent) => {
    if (this.touchDragging) event.preventDefault();
  };

  /** Zoomed into a node without children, a press on the surface's empty area starts its first child. */
  private readonly onSurfacePointerDown = (event: PointerEvent) => {
    const surface = event.currentTarget as HTMLElement;
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      return;
    if (!isElement(event.target) || event.target.closest(SURFACE_CONTENT)) return;
    // The scroller's own scrollbar.
    const left = surface.getBoundingClientRect().left;
    if (
      event.target === surface &&
      event.clientX - left >= surface.clientLeft + surface.clientWidth
    )
      return;
    const root = this.focus?.rootId;
    const store = this.focus && this.days.get(this.focus.date);
    if (!root || !store?.outline.getNode(root) || store.outline.childIds(root).length) return;
    event.preventDefault();
    this.startPage(store, root);
  };

  /** Keys on the surface while blocks are selected. Returns true when handled. */
  onBlockKey(event: KeyboardEvent): boolean {
    const intent = resolveBlockKey(event, isMac() ? 'mac' : 'other');
    if (!intent) return false;
    // A read-only page keeps selection and navigation keys; every block write is swallowed.
    if (this._readOnly && READ_ONLY_BLOCKED_KEYS.has(intent.type)) {
      event.preventDefault();
      return true;
    }
    // Undo works on the surface whether or not blocks are still selected (a
    // deleted selection leaves none, and an emptied page mounts no editor).
    if (intent.type === 'undo' || intent.type === 'redo') {
      if (!this.history(intent.type)) return false;
      event.preventDefault();
      return true;
    }
    const selection = this.selection;
    if (!selection) return false;
    event.preventDefault();
    const { store } = selection;
    const outline = store.outline;
    const visible = this.rowsOf(store);
    const zoomRoot = this.zoomRoot(store);
    const roots = topLevelSelection(visible, selection.ids).filter((id) => id !== zoomRoot);
    const keep = () =>
      this.selectBlocks(store, selection.ids, {
        anchor: this.blockAnchor ?? undefined,
        focus: this.blockFocus ?? undefined,
      });
    switch (intent.type) {
      case 'clear': {
        // A Shift+Up/Down selection returns to the text selection it came from.
        const origin = this.textOrigin;
        this.clearBlockSelection();
        if (origin && origin.store === store && store.outline.getNode(origin.nodeId)) {
          this.activate(store, origin.nodeId, { anchor: origin.anchor, focus: origin.focus });
        }
        return true;
      }
      case 'edit': {
        const node = visible.find((candidate) => candidate.id === this.blockFocus);
        if (!node) return true;
        this.activate(store, node.id, 'end');
        return true;
      }
      case 'delete':
        if (roots.length > 0) this.deleteBlocks(store, roots);
        return true;
      case 'step': {
        // Leave the range from its top (Up) or bottom (Down) edge.
        const range = blockRange(
          visible,
          this.blockAnchor ?? selection.ids[0]!,
          this.blockFocus ?? selection.ids.at(-1)!
        );
        const edge = intent.step < 0 ? range[0] : range.at(-1);
        const edgeIndex = visible.findIndex((node) => node.id === edge);
        let nextIndex = edgeIndex + intent.step;
        if (intent.step > 0) {
          const covered = selectionCovers(visible, range);
          while (nextIndex < visible.length && covered.has(visible[nextIndex]!.id)) nextIndex += 1;
        }
        const next = visible[nextIndex];
        if (next) {
          this.selectBlocks(store, [next.id]);
          this.revealRow(next.id);
        }
        return true;
      }
      case 'extend': {
        if (!this.blockAnchor || !this.blockFocus) return true;
        const anchor = this.blockAnchor;
        const next = extendFocus(visible, anchor, this.blockFocus, intent.step);
        if (!next) return true;
        const origin = this.textOrigin;
        this.selectBlocks(store, blockRange(visible, anchor, next), { anchor, focus: next });
        // Extending keeps the way back to the original text selection.
        this.textOrigin = origin;
        this.revealRow(next);
        return true;
      }
      case 'select-all': {
        if (zoomRoot && selection.ids.includes(zoomRoot)) return true;
        const next = escalateSelection(visible, selection.ids);
        if (next) this.selectBlocks(store, next);
        return true;
      }
      case 'zoom-in': {
        const target = this.blockFocus ?? selection.ids.at(-1);
        if (target && target !== zoomRoot) this.onZoom?.(store, target);
        return true;
      }
      case 'zoom-out':
        this.onZoomOut?.();
        return true;
      case 'cycle-todo':
        this.cycleSelectionTodo();
        return true;
      case 'indent':
      case 'outdent':
      case 'move-up':
      case 'move-down': {
        if (roots.length > 0) {
          store.undo.structural(() =>
            OUTLINE_MOVES[intent.type](outline, roots, zoomRoot ?? undefined)
          );
        }
        keep();
        return true;
      }
    }
  }

  /** Copy or cut the selected blocks (surface `copy`/`cut` events). */
  onBlockClipboard(event: ClipboardEvent, cut: boolean): boolean {
    const selection = this.selection;
    if (!selection || !event.clipboardData) return false;
    const { store } = selection;
    const roots = topLevelSelection(this.rowsOf(store), selection.ids);
    event.preventDefault();
    this.writeBlockCopy(event.clipboardData, store, roots, true);
    // Read-only: a cut still copies, but never removes the blocks.
    if (cut && !this._readOnly) this.deleteBlocks(store, roots);
    return true;
  }

  /** The images a copy can put inline: prepared per workspace, null without an image store. */
  private copyImages(): TodayCopyImages | null {
    const env = this.imageEnv;
    if (!env) return null;
    if (this.copyImageCache?.env !== env) {
      const source =
        this.copyImageSource ??
        (async (image: TodayImageRef) => {
          const response = await fetch(await resolveTodayImage(env, image));
          if (!response.ok) throw new Error('Image unavailable');
          return response.blob();
        });
      this.copyImageCache = {
        env,
        images: createTodayCopyImages((image) => {
          if (isTodayImageElsewhere(env, image)) {
            return Promise.reject(new Error('Image held by another machine'));
          }
          return source(image);
        }),
      };
    }
    return this.copyImageCache.images;
  }

  /** Prepare the selection's images shortly after it settles, so a copy finds them ready. */
  private schedulePrefetch() {
    if (this.prefetchTimer) clearTimeout(this.prefetchTimer);
    this.prefetchTimer = setTimeout(() => {
      this.prefetchTimer = null;
      void this.prepareSelectionImages();
    }, 100);
  }

  /** Prepare the images a copy of the selection would inline; settles when they are done. */
  async prepareSelectionImages(): Promise<void> {
    const selection = this.selection;
    const images = this.copyImages();
    if (!selection || !images) return;
    const { outline } = selection.store;
    const work: Promise<unknown>[] = [];
    const walk = (ids: readonly TodayNodeId[]) => {
      for (const id of ids) {
        if (work.length >= TODAY_COPY_MAX_IMAGES) return;
        const image = outline.getNode(id)?.image;
        if (image) work.push(images.prepare(image));
        walk(outline.childIds(id));
      }
    };
    walk(topLevelSelection(this.rowsOf(selection.store), selection.ids));
    await Promise.allSettled(work);
  }

  /** A mention in copied HTML: its label, linked to its address where it has one. */
  private copyMention = (mention: TodayMentionTarget): { label: string; href: string | null } => {
    const title = this.mentionTitle(mention).trim();
    const slug = this.webLinks ? this.workspaceSlug?.trim() : '';
    if (mention.kind === 'session') {
      const label = `@${title || mention.id}`;
      if (slug) return { label, href: buildAppSessionUrl(slug, mention.id) || null };
      if (!this.workspaceId) return { label, href: null };
      try {
        return {
          label,
          href: buildSessionLink({ sessionId: mention.id, workspaceId: this.workspaceId }),
        };
      } catch {
        return { label, href: null };
      }
    }
    if (mention.kind === 'today') {
      const label = title || mention.label || 'Today';
      const link = parseTodayLink(mention.id);
      if (!link || !slug) return { label, href: link ? mention.id : null };
      try {
        return { label, href: buildTodayWebUrl(getAppShareOrigin(), slug, link) };
      } catch {
        return { label, href: mention.id };
      }
    }
    return { label: `@${title || mention.id}`, href: null };
  };

  /**
   * Put copied blocks on the clipboard (.agents/docs/today-rich-nodes.md §5):
   * Markdown text, the structured payload, and HTML with prepared images
   * inline, all at once. Images still being prepared are link lines for now;
   * an asynchronous write then replaces the clipboard with them added, unless
   * the user skips, the window loses focus, or a later copy happens first.
   */
  private writeBlockCopy(
    data: DataTransfer,
    store: TodayPageStore,
    roots: TodayNodeId[],
    withImages: boolean
  ): { images: number } {
    this.cancelCopyUpgrade('superseded');
    const generation = ++this.copyGeneration;
    const fragments = store.outline.extract(roots);
    const nodes = todayCopyNodes(store.outline, roots, fragments);
    const images = todayCopyImages(nodes);
    const json = JSON.stringify({ v: TODAY_CLIPBOARD_VERSION, fragments });
    const links = new Map<TodayCopyNode, string | null>();
    for (const { node } of images) {
      links.set(node, node.id ? (this.nodeLink(store, node.id)?.url ?? null) : null);
    }
    const linkByAsset = new Map(images.map(({ node, image }) => [image.assetId, links.get(node)]));
    const labels = this.copyLabels;
    const plain = serializeTodayFragments(fragments, this.mentionText, 0, undefined, (image) => {
      const label = labels.image(image.alt).replace(/[[\]\\]/g, '\\$&');
      const href = linkByAsset.get(image.assetId);
      return href ? `[${label}](${href})` : label;
    });
    const prepared = withImages ? this.copyImages() : null;
    const render = () => {
      let inlined = 0;
      let bytes = 0;
      let linked = 0;
      const html = serializeTodayCopyHtml(nodes, {
        mention: this.copyMention,
        payload: json,
        image: (node, image): TodayCopyImage => {
          const ready = prepared?.peek(image.assetId);
          if (
            ready &&
            inlined < TODAY_COPY_MAX_IMAGES &&
            bytes + ready.bytes <= TODAY_COPY_MAX_BYTES
          ) {
            inlined += 1;
            bytes += ready.bytes;
            return { kind: 'data', src: ready.dataUrl };
          }
          linked += 1;
          return {
            kind: 'link',
            label: `${labels.image(image.alt)} ${labels.open}`,
            href: links.get(node) ?? null,
          };
        },
      });
      return { html, inlined, linked };
    };
    const now = render();
    data.setData('text/plain', plain);
    data.setData(TODAY_CLIPBOARD_MIME, json);
    data.setData('text/html', now.html);
    if (images.length === 0) return { images: 0 };
    if (!prepared) {
      this.onCopyStatus?.({ kind: 'copied', images: 0, linked: now.linked });
      return { images: images.length };
    }
    const pending = images
      .slice(0, TODAY_COPY_MAX_IMAGES)
      .map(({ image }) => image)
      .filter((image) => !prepared.peek(image.assetId));
    const imageOnly = isTodayImageOnlyCopy(nodes);
    const view = this.surface?.ownerDocument.defaultView ?? globalThis.window;
    const Item = view?.ClipboardItem;
    const clipboard = view?.navigator.clipboard;
    if ((pending.length === 0 && !imageOnly) || !Item || !clipboard?.write) {
      this.onCopyStatus?.({ kind: 'copied', images: now.inlined, linked: now.linked });
      return { images: images.length };
    }

    let finished = false;
    const timers: ReturnType<typeof setTimeout>[] = [];
    let gaveUp: (() => void) | null = null;
    const stopped = new Promise<never>((_, reject) => {
      gaveUp = () => reject(new Error('Copy upgrade cancelled'));
    });
    stopped.catch(() => {});
    const live = () => generation === this.copyGeneration && !finished;
    const settled = Promise.race([
      Promise.allSettled(pending.map((image) => prepared.prepare(image))),
      new Promise((resolve) => timers.push(setTimeout(resolve, TODAY_COPY_IMAGE_TIMEOUT_MS))),
      stopped,
    ]).then(() => {
      if (!live()) throw new Error('Copy upgrade cancelled');
      return render();
    });
    settled.catch(() => {});
    const items: Record<string, Blob | Promise<Blob>> = {
      'text/plain': new Blob([plain], { type: 'text/plain' }),
      'text/html': settled.then((result) => new Blob([result.html], { type: 'text/html' })),
    };
    if (typeof Item.supports === 'function' && Item.supports(TODAY_WEB_CLIPBOARD_MIME)) {
      items[TODAY_WEB_CLIPBOARD_MIME] = new Blob([json], { type: TODAY_WEB_CLIPBOARD_MIME });
    }
    if (imageOnly) {
      const first = images[0]!.image;
      items['image/png'] = Promise.race([prepared.png(first), stopped]).then((blob) => {
        if (!live()) throw new Error('Copy upgrade cancelled');
        return blob;
      });
    }

    const end = (status: TodayCopyStatus | null) => {
      if (finished) return;
      finished = true;
      for (const timer of timers) clearTimeout(timer);
      view.removeEventListener('blur', onBlur);
      view.document.removeEventListener('visibilitychange', onHidden);
      view.document.removeEventListener('copy', onLaterCopy, true);
      view.document.removeEventListener('cut', onLaterCopy, true);
      view.document.removeEventListener('keydown', onKey, true);
      if (this.endCopyUpgrade === cancel) this.endCopyUpgrade = null;
      gaveUp?.();
      if (status) this.onCopyStatus?.(status);
    };
    const cancel = (reason?: 'skipped' | 'aborted' | 'superseded') =>
      end(reason ? { kind: reason } : null);
    const onBlur = () => cancel('aborted');
    const onHidden = () => {
      if (view.document.visibilityState === 'hidden') cancel('aborted');
    };
    const onLaterCopy = () => cancel('superseded');
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || this.active) return;
      cancel('skipped');
    };
    this.endCopyUpgrade = cancel;
    view.addEventListener('blur', onBlur);
    view.document.addEventListener('visibilitychange', onHidden);
    view.document.addEventListener('copy', onLaterCopy, true);
    view.document.addEventListener('cut', onLaterCopy, true);
    view.document.addEventListener('keydown', onKey, true);
    timers.push(
      setTimeout(() => {
        if (live() && pending.length > 0) {
          this.onCopyStatus?.({ kind: 'preparing', images: pending.length });
        }
      }, TODAY_COPY_PROGRESS_DELAY_MS)
    );
    clipboard.write([new Item(items)]).then(
      () =>
        settled.then((result) =>
          end({ kind: 'copied', images: result.inlined, linked: result.linked })
        ),
      () => {
        // The text payload stays on the clipboard; a cancelled upgrade already reported.
        if (live()) end({ kind: 'aborted' });
      }
    );
    return { images: images.length };
  }

  /** Whether the selected blocks hold an image (offers "Copy without images"). */
  selectionHasImages(): boolean {
    const selection = this.selection;
    if (!selection) return false;
    const { outline } = selection.store;
    const has = (ids: readonly TodayNodeId[]): boolean =>
      ids.some((id) => Boolean(outline.getNode(id)?.image) || has(outline.childIds(id)));
    return has(topLevelSelection(this.rowsOf(selection.store), selection.ids));
  }

  /** Stop a running image upgrade, leaving the text payload on the clipboard. */
  cancelCopyUpgrade(reason: 'skipped' | 'aborted' | 'superseded' = 'skipped') {
    this.endCopyUpgrade?.(reason);
  }

  /** A node menu's to-do toggle (none → to-do → done → none), as one undo step. */
  cycleNodeTodo(store: TodayPageStore, nodeId: TodayNodeId) {
    if (this._readOnly) return;
    store.undo.structural(() => store.outline.cycleTodo([nodeId]));
  }

  cycleSelectionTodo() {
    if (this._readOnly) return;
    const selection = this.selection;
    if (!selection) return;
    const { store, ids } = selection;
    store.undo.structural(() => store.outline.cycleTodo(ids));
  }

  toggleDone(store: TodayPageStore, nodeId: TodayNodeId) {
    if (this._readOnly) return;
    const state = store.outline.getNode(nodeId)?.todo;
    if (!state) return;
    store.undo.structural(() =>
      store.outline.setTodo([nodeId], state === 'done' ? 'todo' : 'done')
    );
  }

  /**
   * Copy the selected blocks from a button. `images: false` writes the text
   * payload only, with image link lines, and never prepares an image. Resolves
   * the number of images in the copy.
   */
  copySelection(options: { images?: boolean } = {}): number {
    const selection = this.selection;
    if (!selection || !this.surface) return 0;
    const { store } = selection;
    const roots = topLevelSelection(this.rowsOf(store), selection.ids);
    let images = 0;
    const onCopy = (event: ClipboardEvent) => {
      if (!event.clipboardData) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      images = this.writeBlockCopy(
        event.clipboardData,
        store,
        roots,
        options.images !== false
      ).images;
      copied = true;
    };
    let copied = false;
    const doc = this.surface.ownerDocument;
    this.surface.focus({ preventScroll: true });
    doc.addEventListener('copy', onCopy, true);
    try {
      doc.execCommand('copy');
    } catch {
      copied = false;
    } finally {
      doc.removeEventListener('copy', onCopy, true);
    }
    if (!copied) {
      const fragments = store.outline.extract(roots);
      void writeTextToClipboard(serializeTodayFragments(fragments, this.mentionText));
    }
    return images;
  }

  deleteSelection() {
    if (this._readOnly) return;
    const selection = this.selection;
    if (!selection) return;
    const { store } = selection;
    this.deleteBlocks(store, topLevelSelection(this.rowsOf(store), selection.ids));
  }

  private deleteBlocks(store: TodayPageStore, roots: TodayNodeId[]) {
    if (this._readOnly) return;
    this.clearBlockSelection();
    this.apply(
      store,
      store.undo.structural(() =>
        store.outline.deleteNodes(roots, { within: this.zoomRoot(store) ?? undefined })
      )
    );
  }

  /** Paste after the selected blocks. */
  onBlockPaste(event: ClipboardEvent): boolean {
    if (this._readOnly) {
      event.preventDefault();
      return true;
    }
    const selection = this.selection;
    const images =
      event.clipboardData && todayClipboardJson(event.clipboardData)
        ? []
        : todayImageFiles(event.clipboardData);
    if (selection && images.length > 0 && this.imageEnv) {
      event.preventDefault();
      const after = topLevelSelection(this.rowsOf(selection.store), selection.ids).at(-1);
      void this.insertImages(selection.store, after ?? null, images);
      return true;
    }
    const plainLinkPaste = isPlainLinkPasteShortcut(event);
    const fragments =
      event.clipboardData && this.readPastedFragments(event.clipboardData, plainLinkPaste);
    if (!selection || !fragments) return false;
    event.preventDefault();
    const { store } = selection;
    const roots = topLevelSelection(this.rowsOf(store), selection.ids);
    const after = roots.at(-1);
    if (!after) return true;
    this.apply(
      store,
      store.undo.structural(() => store.outline.paste({ kind: 'after', nodeId: after }, fragments))
    );
    return true;
  }

  /**
   * A pasted link of this workspace as a mention: a conversation, or a Today
   * node labelled with its current text when its page is open (else the
   * Markdown link text, else the date).
   */
  private resolvePastedLink(link: string, label?: string): string | TodayMentionTarget | null {
    const session = readPastedWorkspaceSessionLink(link, {
      workspaceId: this.workspaceId,
      workspaceSlug: this.workspaceSlug,
    })?.sessionId;
    if (session) return session;
    const today = readPastedTodayLink(link, {
      workspaceId: this.workspaceId,
      trustedOrigins: getAppSessionUrlOrigins(),
    });
    if (!today) return null;
    const target = parseTodayLink(today.link);
    const live = target && this.todayLinkText(target);
    return {
      kind: 'today',
      id: today.link,
      label: live || label || today.label || target?.date || '',
    };
  }

  /** The open page a Today link points into, if any. */
  todayLinkPage(target: TodayLink): TodayPageStore | null {
    return this.cache.peek(getTodayDocId(target.userId, target.date)) ?? null;
  }

  /** A linked node's current label, when its page (or the page it moved to) is open; null otherwise. */
  todayLinkText(target: TodayLink): string | null {
    const current = this.followOpenRedirects(target);
    const page = current && this.todayLinkPage(current);
    if (!current || !page || !current.focus || current.focus === 'day') return null;
    const node = page.outline.getNode(current.focus as TodayNodeId);
    return node ? todayNodeLinkLabel(node, this.mentionTitle, current.date) : null;
  }

  /** Where a node link points now, following redirects through pages already open. */
  private followOpenRedirects(target: TodayLink): TodayLink | null {
    let current = target;
    for (let hop = 0; hop <= TODAY_REDIRECT_MAX_HOPS; hop += 1) {
      const page = this.todayLinkPage(current);
      if (!page || !current.focus || current.focus === 'day') return current;
      const id = current.focus as TodayNodeId;
      if (page.outline.getNode(id)) return current;
      const next = page.outline.redirectOf(id);
      const parsed = next ? parseTodayLink(next) : null;
      if (!parsed || parsed.workspaceId !== target.workspaceId) return current;
      current = parsed;
    }
    return current;
  }

  /** How long a node lookup waits for a page's first sync before calling the node absent. */
  pageSyncWaitMs = 3000;

  /**
   * Where a node link's node lives now (.agents/docs/today-rich-nodes.md §2):
   * itself, the final node of its redirect chain (`moved`), or null when it is gone.
   */
  async resolveTodayLink(target: TodayLink): Promise<{ link: TodayLink; moved: boolean } | null> {
    return followTodayRedirects(target, async (link) => {
      const docId = getTodayDocId(link.userId, link.date);
      const store = await this.cache.acquire(docId);
      try {
        const id = link.focus as TodayNodeId;
        const read = () => ({
          exists: store.outline.getNode(id) !== undefined,
          redirect: store.outline.redirectOf(id),
        });
        const first = read();
        if (first.exists || first.redirect || this.pageSyncWaitMs <= 0) return first;
        // A page that has not synced yet may still bring the node or its redirect.
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, this.pageSyncWaitMs);
          void store.synced.then(() => {
            clearTimeout(timer);
            resolve();
          });
        });
        return read();
      } finally {
        this.cache.releaseRef(docId);
      }
    });
  }

  /** Open a node link where its node lives now; `onMovedLink` hears about a followed move. */
  async openTodayLink(target: TodayLink): Promise<void> {
    const resolved =
      target.focus && target.focus !== 'day' ? await this.resolveTodayLink(target) : null;
    if (resolved?.moved) this.onMovedLink?.(resolved.link);
    openTodayDeepLink(resolved?.link ?? target);
  }

  /** Told when a link was followed to a node that moved to another day (set by the host). */
  onMovedLink: ((link: TodayLink) => void) | null = null;

  /** The address "Copy link" writes for a node: https in cloud workspaces, `lody://` otherwise. */
  nodeLink(store: TodayPageStore, nodeId: TodayNodeId): { url: string; label: string } | null {
    const node = store.outline.getNode(nodeId);
    if (!node || !this.workspaceId) return null;
    const link: TodayLink = {
      workspaceId: this.workspaceId,
      userId: store.userId,
      date: store.date,
      focus: nodeId,
    };
    const slug = this.workspaceSlug?.trim();
    const url =
      this.webLinks && slug
        ? buildTodayWebUrl(getAppShareOrigin(), slug, link)
        : buildTodayLink(link.workspaceId, link.userId, link.date, link.focus);
    return { url, label: todayNodeLinkLabel(node, this.mentionTitle, store.date) };
  }

  /** "Copy link": the address as text, plus the node's text linked to it as HTML. */
  async copyNodeLink(store: TodayPageStore, nodeId: TodayNodeId): Promise<boolean> {
    const link = this.nodeLink(store, nodeId);
    if (!link) return false;
    const { plain, html } = todayNodeLinkClipboard(link.url, link.label);
    return writeRichTextToClipboard(
      { plain, html },
      this.surface?.ownerDocument.defaultView ?? undefined
    );
  }

  /**
   * Clipboard blocks: our structured payload as is, or outline-parsed text
   * with this workspace's conversation links turned into mentions.
   */
  private readPastedFragments(data: DataTransfer, plainLinkPaste = false): TodayFragment[] | null {
    const fragments = readClipboard(data);
    if (!fragments || todayClipboardJson(data) || plainLinkPaste) return fragments;
    return linkifyTodayFragments(fragments, (link, label) => this.resolvePastedLink(link, label));
  }

  private onEditorPaste(event: ClipboardEvent | InputEvent | KeyboardEvent | null): boolean {
    if (this._readOnly) return true;
    const active = this.active;
    if (!active || !event || !('clipboardData' in event) || !event.clipboardData) return false;
    const data = event.clipboardData;
    const structured = todayClipboardJson(data);
    // A Today copy pastes as itself, even when it also carries its picture.
    const images = structured ? [] : todayImageFiles(data);
    if (images.length > 0 && this.imageEnv) {
      event.preventDefault();
      void this.insertImages(active.store, active.nodeId, images);
      return true;
    }
    const text = data.getData('text/plain');
    const plainLinkPaste = isPlainLinkPasteShortcut(event);
    let fragments: TodayFragment[] | null;
    if (structured || text.includes('\n')) {
      fragments = this.readPastedFragments(data, plainLinkPaste);
    } else {
      if (plainLinkPaste) return false;
      // One line: keep it verbatim, only turning conversation links into mentions.
      const rich = linkifyTodayText(text, (link, label) => this.resolvePastedLink(link, label));
      if (rich.mentions.length === 0 && rich.text === text) return false;
      fragments = [{ ...rich, children: [] }];
    }
    if (!fragments) return false;
    event.preventDefault();
    const range = this.editor.getEditorState().read(() => $readSelectionOffsets());
    const offset = range?.start ?? 0;
    const { store, nodeId } = active;
    queueMicrotask(() =>
      this.apply(
        store,
        store.undo.structural(() => {
          // Pasting replaces the selection, in the same undo step.
          const selected = (range?.end ?? offset) - offset;
          if (selected > 0) store.outline.getText(nodeId)?.delete(offset, selected);
          return store.outline.paste({ kind: 'text', nodeId, offset }, fragments);
        })
      )
    );
    return true;
  }

  /** Opens a mention's status menu (wired by the host). */
  onMentionMenu: ((sessionId: string, anchor: HTMLElement) => void) | null = null;

  /** Opens a conversation (wired by the host). */
  onOpenSession:
    | ((sessionId: string, event?: { metaKey?: boolean; ctrlKey?: boolean }) => void)
    | null = null;

  /**
   * Pointer pressed on a row: edit it, or extend a block selection with Shift.
   * Dragging onto another row of the same day turns the gesture into a block
   * selection; dragging back onto the starting row returns to text editing.
   */
  pointerDown(
    store: TodayPageStore,
    nodeId: TodayNodeId,
    element: HTMLElement,
    event: { clientX: number; clientY: number; shiftKey: boolean }
  ) {
    const extendFrom =
      this.selection?.store === store
        ? this.blockAnchor
        : this.active?.store === store
          ? this.active.nodeId
          : null;
    if (event.shiftKey && extendFrom) {
      const visible = this.rowsOf(store);
      this.selectBlocks(store, blockRange(visible, extendFrom, nodeId), {
        anchor: extendFrom,
        focus: nodeId,
      });
      return;
    }
    // Read the day before activation: activating replaces this static element.
    const day = element.closest('[data-today-date]');
    this.activateAtPoint(store, nodeId, element, event.clientX, event.clientY);
    this.trackDrag(store, nodeId, day);
  }

  /**
   * Pointer pressed inside the node being edited: the browser keeps the text
   * selection within the node, and dragging onto another row of the same day
   * turns it into a block selection, exactly as from a static row.
   */
  pointerDownInEditor(store: TodayPageStore, nodeId: TodayNodeId, element: HTMLElement) {
    this.trackDrag(store, nodeId, element.closest('[data-today-date]'));
  }

  private trackDrag(store: TodayPageStore, anchor: TodayNodeId, day: Element | null) {
    this.stopPointer?.();
    const view = day?.ownerDocument.defaultView;
    if (!day || !view) return;
    const rowAt = (y: number): TodayNodeId | null => {
      const rows = [...day.querySelectorAll<HTMLElement>('[data-today-node]')];
      let best: HTMLElement | undefined;
      for (const row of rows) {
        const rect = row.getBoundingClientRect();
        if (y < rect.top) break;
        best = row;
      }
      return (
        (best?.dataset.todayNode as TodayNodeId | undefined) ??
        (rows[0]?.dataset.todayNode as TodayNodeId | undefined) ??
        null
      );
    };
    let last: TodayNodeId | null = null;
    const move = (event: PointerEvent) => {
      if ((event.buttons & 1) === 0) return stop();
      const target = rowAt(event.clientY);
      // Re-select only when the pointer crosses into another row.
      if (!target || target === last) return;
      last = target;
      if (target !== anchor) {
        const visible = this.rowsOf(store);
        this.selectBlocks(store, blockRange(visible, anchor, target), { anchor, focus: target });
      } else if (this.selection) {
        this.activate(store, anchor, 'end');
      }
    };
    const stop = () => {
      view.removeEventListener('pointermove', move);
      view.removeEventListener('pointerup', stop);
      view.removeEventListener('blur', stop);
      this.stopPointer = null;
      this.pointerSelecting = false;
      if (this.selection) this.notify();
    };
    this.pointerSelecting = true;
    view.addEventListener('pointermove', move);
    view.addEventListener('pointerup', stop);
    view.addEventListener('blur', stop);
    this.stopPointer = stop;
  }

  deactivate(notify = true) {
    this.links = [];
    paintTodayLinks(this.root, this.links);
    this.binding?.dispose();
    this.binding = null;
    this.active?.store.undo.endGroup();
    this.active = null;
    this.selectedMention = null;
    this.editor.setRootElement(null);
    this.root = null;
    if (notify) this.notify();
  }

  /** Ref callback of the active row's editable element. */
  attachRoot = (element: HTMLElement | null) => {
    if (element === this.root) return;
    this.links = [];
    paintTodayLinks(this.root, this.links);
    this.binding?.dispose();
    this.binding = null;
    this.root = element;
    this.editor.setRootElement(element);
    const active = this.active;
    if (!element || !active) return;
    // Lexical writes inline white-space; the shared stylesheet owns wrapping.
    element.style.removeProperty('white-space');
    element.style.removeProperty('word-break');
    const text = active.store.outline.getText(active.nodeId);
    if (!text) return;
    this.binding = bindLoroText({
      editor: this.editor,
      text,
      undo: active.store.undo,
      isComposing: () => this.editor.isComposing(),
    });
    this.placeCaret();
    element.focus({ preventScroll: true });
  };

  private placeCaret() {
    const root = this.root;
    const caret = this.pendingCaret;
    const length = this.editor.getEditorState().read(() => $readComposerValue().text.length);
    if (typeof caret === 'object' && 'anchor' in caret) {
      this.editor.update(
        () => $setSelectionOffsets(Math.min(caret.anchor, length), Math.min(caret.focus, length)),
        { discrete: true }
      );
      root?.scrollIntoView?.({ block: 'nearest' });
      return;
    }
    let offset = 0;
    if (caret === 'end') offset = length;
    else if (typeof caret === 'number') offset = Math.min(caret, length);
    else if (typeof caret === 'object' && root)
      offset = offsetFromPoint(root, caret.goalX, caret.edge);
    this.editor.update(() => $setSelectionOffsets(offset), { discrete: true });
    root?.scrollIntoView?.({ block: 'nearest' });
  }

  /** Static node clicked: edit it with the caret under the pointer. */
  activateAtPoint(
    store: TodayPageStore,
    nodeId: TodayNodeId,
    element: HTMLElement,
    x: number,
    y: number
  ) {
    this.activate(store, nodeId, offsetFromPoint(element, x, y));
  }

  /** Empty page placeholder clicked or typed into; with `parentId`, a zoomed node's "+". */
  startPage(store: TodayPageStore, parentId?: TodayNodeId) {
    if (this._readOnly) return;
    const focus = store.undo.structural(() => store.outline.insertFirst('', parentId));
    this.apply(store, focus);
  }

  /** The "+" after a day's last node: a new empty top-level node at the page end, editing. */
  appendNode(store: TodayPageStore) {
    if (this._readOnly) return;
    const focus = store.undo.structural(() =>
      store.outline.paste({ kind: 'page-end' }, [{ text: '', children: [] }])
    );
    this.apply(store, focus);
  }

  /**
   * The selection as offsets. The browser moves the DOM caret before Lexical
   * hears `selectionchange` (e.g. Home then Backspace): read the live DOM
   * selection when it is ours.
   */
  private liveSelection(root: HTMLElement) {
    const dom = root.ownerDocument.getSelection();
    return this.editor.read(() => {
      const length = $readComposerValue().text.length;
      if (dom?.anchorNode && dom.focusNode && root.contains(dom.anchorNode)) {
        const anchor = $domPointToOffset(this.editor, dom.anchorNode, dom.anchorOffset);
        const focus = $domPointToOffset(this.editor, dom.focusNode, dom.focusOffset);
        if (anchor !== null && focus !== null) return { anchor, focus, length };
      }
      const offsets = $readSelectionOffsets();
      return { anchor: offsets?.start ?? length, focus: offsets?.end ?? length, length };
    });
  }

  /** Two-step caret and deletion around mentions; Enter opens a selected one. */
  private onMentionKey(event: KeyboardEvent): boolean {
    const root = this.root;
    if (!this.active || !root || this.picker || !MENTION_KEYS.has(event.key)) return false;
    const state = this.liveSelection(root);
    const mentions = this.editor.read(() => $readTodayEditorRich().mentions);
    const intent = resolveMentionKey(
      event,
      state,
      mentions.map((mention) => mention.start)
    );
    if (!intent) return false;
    event.preventDefault();
    event.stopPropagation();
    // A selection set inside the key command does not reach the DOM selection;
    // apply it as its own update right after, as the outline intents do.
    const select = (anchor: number, focus: number) =>
      queueMicrotask(() =>
        this.editor.update(() => $setSelectionOffsets(anchor, focus), { discrete: true })
      );
    if (intent.type === 'select') select(intent.anchor, intent.focus);
    else if (intent.type === 'collapse') select(intent.offset, intent.offset);
    else {
      const mention = mentions.find((candidate) => candidate.start === intent.start);
      if (!mention || mention.kind !== 'session') return true;
      if (intent.type === 'open') {
        const modifiers = { metaKey: event.metaKey, ctrlKey: event.ctrlKey };
        queueMicrotask(() => this.onOpenSession?.(mention.id, modifiers));
      } else {
        const chip = root.querySelector<HTMLElement>(
          `[data-today-session="${CSS.escape(mention.id)}"] [data-today-mention-status]`
        );
        if (chip) queueMicrotask(() => this.onMentionMenu?.(mention.id, chip));
      }
    }
    return true;
  }

  /** Copy or cut inside a node: mentions become links in text, and stay mentions in Today. */
  private onEditorCopy(event: ClipboardEvent | KeyboardEvent | null, cut: boolean): boolean {
    if (!this.active || !event || !('clipboardData' in event) || !event.clipboardData) return false;
    const range = $readSelectionOffsets();
    if (!range || range.start === range.end) return false;
    const rich = sliceTodayRich($readTodayEditorRich(), range.start, range.end);
    event.preventDefault();
    this.cancelCopyUpgrade('superseded');
    this.copyGeneration += 1;
    event.clipboardData.setData('text/plain', todayRichToPlain(rich, this.mentionText));
    event.clipboardData.setData(
      TODAY_CLIPBOARD_MIME,
      JSON.stringify({ v: TODAY_CLIPBOARD_VERSION, fragments: [{ ...rich, children: [] }] })
    );
    if (cut) {
      const selection = $getSelection();
      if ($isRangeSelection(selection)) selection.removeText();
    }
    return true;
  }

  private onSoftEnter(): boolean {
    if (!this.mobile) return false;
    const active = this.active;
    const root = this.root;
    if (!active || !root || this.editor.isComposing()) return false;
    // A code block takes Enter as a line break.
    if (active.store.outline.getNode(active.nodeId)?.block?.kind === 'code') return false;
    if (this.picker) {
      const target = this.pickerItems[this.picker.index];
      if (!target) return false;
      queueMicrotask(() => this.acceptPicker(target));
      return true;
    }
    const state = this.liveSelection(root);
    const start = Math.min(state.anchor, state.focus);
    const end = Math.max(state.anchor, state.focus);
    const intent: OutlineIntent = state.length === 0 ? { type: 'enter-empty' } : { type: 'split' };
    queueMicrotask(() => {
      const current = this.active;
      if (current?.store !== active.store || current.nodeId !== active.nodeId) return;
      this.run(active, intent, start, 0, end);
    });
    return true;
  }

  private onSoftBackspace(event: KeyboardEvent | null): boolean {
    if (!this.mobile) return false;
    const active = this.active;
    const root = this.root;
    if (!active || !root || this.editor.isComposing()) return false;
    if (event && !isImeKey(event)) return false;
    const state = this.liveSelection(root);
    const collapsed = state.anchor === state.focus;
    if (!collapsed) return false;
    const mentions = this.editor.read(() => $readTodayEditorRich().mentions);
    if (mentions.some((m) => m.start === state.anchor - 1)) {
      event?.preventDefault();
      queueMicrotask(() =>
        this.editor.update(() => $setSelectionOffsets(state.anchor - 1, state.anchor), {
          discrete: true,
        })
      );
      return true;
    }
    if (state.anchor !== 0) return false;
    event?.preventDefault();
    queueMicrotask(() => {
      const current = this.active;
      if (current?.store !== active.store || current.nodeId !== active.nodeId) return;
      this.run(active, { type: 'merge-previous' }, 0, 0, 0);
    });
    return true;
  }

  private onKeyDown(event: KeyboardEvent): boolean {
    const active = this.active;
    const root = this.root;
    if (!active || !root) return false;
    const state = this.liveSelection(root);
    const offsets = {
      start: Math.min(state.anchor, state.focus),
      end: Math.max(state.anchor, state.focus),
    };
    // Line edges are measured at the selection's moving end (its focus).
    const lines = caretEdgeLines(root);
    if (active.store.outline.getNode(active.nodeId)?.block?.kind === 'code') {
      const handled = this.onCodeKey(event, active, state, lines.last);
      if (handled !== null) return handled;
    }
    const intent = resolveOutlineKey(
      event,
      {
        offset: offsets.start,
        anchor: state.anchor,
        focus: state.focus,
        length: state.length,
        hasSelection: offsets.start !== offsets.end,
        onFirstLine: lines.first,
        onLastLine: lines.last,
      },
      isMac() ? 'mac' : 'other'
    );
    if (!intent) return false;
    event.preventDefault();
    const goalX = lines.caretX;
    // Lexical commands run inside an update; outline writes happen right after.
    queueMicrotask(() => {
      // Another node (or none) became active before this ran: the key no
      // longer belongs to it.
      const current = this.active;
      if (current?.store !== active.store || current.nodeId !== active.nodeId) return;
      if (intent.type === 'select-from-text' && active.nodeId !== this.zoomRoot(active.store)) {
        // Remember the text selection so Esc can return to it.
        const origin = {
          store: active.store,
          nodeId: active.nodeId,
          anchor: state.anchor,
          focus: state.focus,
        };
        this.selectBlocks(active.store, [active.nodeId]);
        this.textOrigin = origin;
        return;
      }
      this.run(active, intent, offsets.start, goalX, offsets.end);
    });
    return true;
  }

  /**
   * Keys inside a code block (.agents/docs/today-rich-nodes.md §4): Enter
   * inserts a line, Tab indents; Mod+Enter, a third Enter on two empty
   * trailing lines, and (on the page's last row) ↓ on the last line or → at
   * the very end leave for a new sibling; Esc leaves for the node selected;
   * Backspace in an empty block turns it back into text. Null hands the key to
   * the outline keys.
   */
  private onCodeKey(
    event: KeyboardEvent,
    active: TodayActiveNode,
    state: { anchor: number; focus: number; length: number },
    onLastLine: boolean
  ): boolean | null {
    if (isImeKey(event) || this.editor.isComposing()) return null;
    const mod = isMac() ? event.metaKey : event.ctrlKey;
    const collapsed = state.anchor === state.focus;
    const { store, nodeId } = active;
    const later = (action: () => void) =>
      queueMicrotask(() => {
        if (this.isActive(store, nodeId)) action();
      });
    if (event.key === 'Enter' && mod && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      later(() => this.exitCode(store, nodeId));
      return true;
    }
    const insert = (value: string) =>
      later(() =>
        this.editor.update(
          () => {
            const selection = $getSelection();
            if ($isRangeSelection(selection)) selection.insertText(value);
          },
          { discrete: true }
        )
      );
    if (event.key === 'Enter' && !mod && !event.altKey) {
      event.preventDefault();
      const value =
        collapsed && state.anchor === state.length ? store.outline.getText(nodeId) : null;
      // A third Enter on two empty trailing lines takes them out and leaves the block.
      if (value && value.toString().endsWith('\n\n')) {
        later(() => this.exitCode(store, nodeId, 2));
        return true;
      }
      insert('\n');
      return true;
    }
    if (event.key === 'Tab' && !mod && !event.altKey) {
      event.preventDefault();
      if (!event.shiftKey) {
        insert('  ');
        return true;
      }
      const caret = Math.min(state.anchor, state.focus);
      later(() => {
        const text = store.outline.getText(nodeId);
        if (!text) return;
        const value = text.toString();
        const lineStart = value.lastIndexOf('\n', caret - 1) + 1;
        const spaces = /^ {1,2}/.exec(value.slice(lineStart))?.[0].length ?? 0;
        if (spaces === 0) return;
        store.undo.editText(text, (target) => target.delete(lineStart, spaces));
        this.activate(store, nodeId, Math.max(lineStart, caret - spaces));
      });
      return true;
    }
    if (
      ((event.key === 'ArrowDown' && onLastLine) ||
        (event.key === 'ArrowRight' && state.anchor === state.length)) &&
      !mod &&
      !event.altKey &&
      !event.shiftKey &&
      collapsed
    ) {
      const rows = this.rowsOf(store);
      if (rows.at(-1)?.id !== nodeId) return null;
      event.preventDefault();
      later(() => this.exitCode(store, nodeId));
      return true;
    }
    if (event.key === 'Backspace' && collapsed && state.anchor === 0 && !mod && !event.altKey) {
      event.preventDefault();
      if (state.length === 0) {
        later(() => {
          store.undo.structural(() => store.outline.setBlock(nodeId, undefined));
          this.activate(store, nodeId, 0);
        });
      }
      // A non-empty block never merges into the row above.
      return true;
    }
    if (event.key === 'Delete' && collapsed && state.anchor === state.length && !mod) {
      event.preventDefault();
      return true;
    }
    return null;
  }

  /**
   * Leave a code block for a new text node right after it, first taking
   * `trailing` characters (triple Enter's blank lines) off its end; one undo step.
   */
  private exitCode(store: TodayPageStore, nodeId: TodayNodeId, trailing = 0) {
    if (this._readOnly) return;
    this.apply(
      store,
      store.undo.structural(() => {
        const text = store.outline.getText(nodeId);
        if (text && trailing > 0) text.delete(text.length - trailing, trailing);
        return store.outline.paste({ kind: 'after', nodeId }, [{ text: '', children: [] }]);
      })
    );
  }

  /** A code block's language (`''` = plain text), as one undo step. */
  setCodeLang(store: TodayPageStore, nodeId: TodayNodeId, lang: string) {
    if (this._readOnly) return;
    store.undo.structural(() =>
      store.outline.setBlock(nodeId, { kind: 'code', lang: normalizeTodayCodeLang(lang) })
    );
  }

  /**
   * Upload picked, pasted or dropped images, then place them as one undo step:
   * the first fills an empty `nodeId`, the rest (or all) become siblings after
   * it. Until then they are pending uploads, shown at `nodeId` with their
   * progress; a node is written only once its bytes are stored, nothing inlined.
   */
  insertImages(
    store: TodayPageStore,
    nodeId: TodayNodeId | null,
    files: readonly Blob[]
  ): Promise<void> {
    if (this._readOnly) return Promise.resolve();
    if (!this.imageEnv) return Promise.resolve();
    return this.uploads.start(store, nodeId, files);
  }

  private placeImages(store: TodayPageStore, nodeId: TodayNodeId | null, refs: TodayImageRef[]) {
    if (this._readOnly) return;
    const outline = store.outline;
    const target = nodeId ? outline.getNode(nodeId) : undefined;
    // The page may have closed while uploading; the stored assets stay unreferenced.
    if (this.days.get(store.date) !== store) return;
    this.apply(
      store,
      store.undo.structural(() => {
        // One commit: the first image fills an empty node, the rest follow it.
        const fragments = refs.map((image) => ({ text: '', image, children: [] }));
        return outline.paste(
          target ? { kind: 'text', nodeId: target.id, offset: 0 } : { kind: 'page-end' },
          fragments
        );
      })
    );
  }

  /** Resize or (with `undefined`) remove a node's image as one undo step. */
  setNodeImageWidth(store: TodayPageStore, nodeId: TodayNodeId, displayWidth: number | undefined) {
    if (this._readOnly) return;
    const image = store.outline.getNode(nodeId)?.image;
    if (!image) return;
    // Width only, aspect locked: a free height another client wrote goes with it.
    const { displayWidth: _width, displayHeight: _height, ...rest } = image;
    store.undo.structural(() =>
      store.outline.setImage(nodeId, displayWidth === undefined ? rest : { ...rest, displayWidth })
    );
  }

  /** Set (or, when empty, remove) an image's alt text as one undo step; unchanged text writes nothing. */
  setNodeImageAlt(store: TodayPageStore, nodeId: TodayNodeId, alt: string) {
    if (this._readOnly) return;
    const image = store.outline.getNode(nodeId)?.image;
    if (!image) return;
    const next = alt.trim();
    if (next === (image.alt ?? '')) return;
    const { alt: _alt, ...rest } = image;
    store.undo.structural(() =>
      store.outline.setImage(nodeId, next ? { ...rest, alt: next } : rest)
    );
  }

  /**
   * Replace a node's picture through the same prepare/upload pipeline, then swap
   * the ref on the same node as one undo step. Alt text stays; a chosen width
   * stays only when the new picture's aspect ratio is within 5 % of the old.
   */
  async replaceNodeImage(store: TodayPageStore, nodeId: TodayNodeId, file: Blob): Promise<void> {
    if (this._readOnly) return;
    const env = this.imageEnv;
    if (!env) return;
    let next: TodayImageRef;
    try {
      next = await this.storeImage(env, await this.prepareImage(file), {
        assetId: createTodayAssetId(),
      });
    } catch (error) {
      this.onImageError?.(error);
      return;
    }
    // The page may have closed, turned read-only, or the image been removed, while uploading.
    if (this._readOnly || this.days.get(store.date) !== store) return;
    const current = store.outline.getNode(nodeId)?.image;
    if (!current) return;
    const ratio = current.width / current.height / (next.width / next.height);
    const keepWidth = current.displayWidth !== undefined && Math.abs(ratio - 1) <= 0.05;
    store.undo.structural(() =>
      store.outline.setImage(nodeId, {
        ...next,
        ...(keepWidth ? { displayWidth: current.displayWidth } : {}),
        ...(current.alt ? { alt: current.alt } : {}),
      })
    );
  }

  removeNodeImage(store: TodayPageStore, nodeId: TodayNodeId) {
    if (this._readOnly) return;
    store.undo.structural(() => store.outline.setImage(nodeId, undefined));
  }

  /** Turn a node into a code block or back into text, keeping its text, as one undo step. */
  setNodeBlockKind(store: TodayPageStore, nodeId: TodayNodeId, kind: 'code' | 'text') {
    if (this._readOnly) return;
    store.undo.structural(() =>
      store.outline.setBlock(nodeId, kind === 'code' ? { kind: 'code', lang: '' } : undefined)
    );
  }

  /** A table cell the next mounted table view of that node starts editing. */
  private pendingTableCell: {
    store: TodayPageStore;
    nodeId: TodayNodeId;
    cell: TodayTableCell;
  } | null = null;

  /** The cell a freshly made table should edit first, taken once. */
  takePendingTableCell(store: TodayPageStore, nodeId: TodayNodeId): TodayTableCell | null {
    const pending = this.pendingTableCell;
    if (!pending || pending.store !== store || pending.nodeId !== nodeId) return null;
    this.pendingTableCell = null;
    return pending.cell;
  }

  /**
   * The node menu's "Turn into" (.agents/docs/today-rich-nodes.md §4). Text
   * and code keep the node's text; a table takes GFM text as its table, an
   * empty node as an empty 2×2 table (its first header cell then edits), and
   * other text as its first header cell. One undo step, except a block turned
   * into a to-do (block off, then the to-do state).
   */
  turnInto(store: TodayPageStore, nodeId: TodayNodeId, kind: 'text' | 'todo' | 'code' | 'table') {
    if (this._readOnly) return;
    const node = store.outline.getNode(nodeId);
    if (!node) return;
    const outline = store.outline;
    if (kind === 'text') {
      store.undo.structural(() =>
        node.block ? outline.setBlock(nodeId, undefined) : outline.setTodo([nodeId], undefined)
      );
    } else if (kind === 'todo') {
      if (node.block) store.undo.structural(() => outline.setBlock(nodeId, undefined));
      store.undo.structural(() => outline.setTodo([nodeId], 'todo'));
    } else if (kind === 'code') {
      store.undo.structural(() => outline.setBlock(nodeId, { kind: 'code', lang: '' }));
    } else {
      const empty = !node.text.trim();
      // A table is never edited as text: the editor leaves the node first.
      if (this.isActive(store, nodeId)) this.deactivate(false);
      store.undo.structural(() => {
        // Written uncommitted: `setBlock` builds the structure from it and commits once.
        if (empty) diffIntoLoroText(outline.getText(nodeId)!, TODAY_EMPTY_TABLE);
        return outline.setBlock(nodeId, { kind: 'table' });
      });
      if (empty) this.pendingTableCell = { store, nodeId, cell: { row: 0, col: 0 } };
    }
    this.notify();
  }

  /** One structural table change (`TodayOutline.editTable`), one undo step. */
  editTable(store: TodayPageStore, nodeId: TodayNodeId, edit: TodayTableEdit): boolean {
    if (this._readOnly) return false;
    return store.undo.structural(() => store.outline.editTable(nodeId, edit));
  }

  /** A table cell starts editing: the text editor and any block selection step aside. */
  beginTableCell() {
    if (this._readOnly) return;
    this.deactivate(false);
    this.clearBlockSelection();
    this.notify();
  }

  /**
   * Write a table cell being edited (one undo step when it changed) and return
   * the cell to edit next: `next` is Tab (the last cell adds a body row first),
   * `previous` Shift+Tab, `none` Enter or leaving the cell.
   */
  commitTableCell(
    store: TodayPageStore,
    nodeId: TodayNodeId,
    cell: TodayTableCell,
    value: string,
    move: 'next' | 'previous' | 'none'
  ): TodayTableCell | null {
    if (this._readOnly) return null;
    const node = store.outline.getNode(nodeId);
    const table = node?.block?.kind === 'table' ? parseTodayTable(node.text) : null;
    if (!table) return null;
    const current = cell.row === 0 ? table.header : table.rows[cell.row - 1];
    if (current && (current[cell.col] ?? '') !== value) {
      this.editTable(store, nodeId, { type: 'cell', row: cell.row, col: cell.col, value });
    }
    const cols = table.header.length;
    const rows = table.rows.length + 1;
    if (move === 'none') return null;
    if (move === 'previous') {
      if (cell.col > 0) return { row: cell.row, col: cell.col - 1 };
      return cell.row > 0 ? { row: cell.row - 1, col: cols - 1 } : null;
    }
    if (cell.col + 1 < cols) return { row: cell.row, col: cell.col + 1 };
    if (cell.row + 1 < rows) return { row: cell.row + 1, col: 0 };
    return this.editTable(store, nodeId, { type: 'insertRow', index: rows })
      ? { row: rows, col: 0 }
      : null;
  }

  private run(
    active: TodayActiveNode,
    intent: OutlineIntent,
    offset: number,
    goalX: number,
    end = offset
  ) {
    if (this._readOnly) return;
    const { store, nodeId } = active;
    const outline = store.outline;
    const keepCaret = () => this.activate(store, nodeId, offset);
    // Backspace at the start of a to-do (open or done) first makes it plain
    // text; only the next press merges.
    if (intent.type === 'merge-previous' && outline.getNode(nodeId)?.todo) {
      store.undo.structural(() => outline.setTodo([nodeId], undefined));
      return keepCaret();
    }
    const root = this.zoomRoot(store);
    if (root && nodeId === root) {
      if (intent.type === 'split' || intent.type === 'enter-empty') {
        return this.apply(
          store,
          store.undo.structural(() => {
            if (end > offset) outline.getText(nodeId)?.delete(offset, end - offset);
            return outline.split(nodeId, offset, { intoChildren: true });
          })
        );
      }
      if (
        intent.type === 'merge-previous' ||
        intent.type === 'indent' ||
        intent.type === 'outdent' ||
        intent.type === 'move-up' ||
        intent.type === 'move-down' ||
        intent.type === 'block-select' ||
        intent.type === 'select-from-text'
      ) {
        return keepCaret();
      }
    }
    switch (intent.type) {
      case 'zoom-in':
        return this.onZoom?.(store, nodeId);
      case 'zoom-out':
        return this.onZoomOut?.();
      case 'split': {
        // ``` (with an optional language) + Enter in an otherwise empty node starts a code block.
        const node = outline.getNode(nodeId);
        const fence =
          node && !node.block && !node.hasChildren && /^\s*```([^`\s]*)\s*$/u.exec(node.text);
        if (fence && end === offset && offset === node.text.length) {
          store.undo.structural(() => {
            outline.replaceText(nodeId, { text: '', mentions: [] });
            outline.setBlock(nodeId, { kind: 'code', lang: normalizeTodayCodeLang(fence[1]) });
          });
          return this.activate(store, nodeId, 0);
        }
        // A typed GFM header row (`| a | b |`) + Enter becomes a table with one empty
        // body row, its first body cell editing.
        const header =
          node && !node.block && !node.hasChildren && !node.mentions.length
            ? todayTypedTableHeader(node.text)
            : null;
        if (header && end === offset && offset === node!.text.length) {
          const table = serializeTodayTable({
            header,
            align: header.map(() => null),
            rows: [header.map(() => '')],
          });
          this.deactivate(false);
          store.undo.structural(() => {
            diffIntoLoroText(outline.getText(nodeId)!, table);
            return outline.setBlock(nodeId, { kind: 'table' });
          });
          this.pendingTableCell = { store, nodeId, cell: { row: 1, col: 0 } };
          return this.notify();
        }
        // Enter over a selection replaces it, as typing would: one undo step.
        return this.apply(
          store,
          store.undo.structural(() => {
            if (end > offset) outline.getText(nodeId)?.delete(offset, end - offset);
            return outline.split(nodeId, offset);
          })
        );
      }
      case 'enter-empty':
        return this.apply(
          store,
          store.undo.structural(() => outline.enterOnEmpty(nodeId, { within: root ?? undefined }))
        );
      case 'merge-previous': {
        // Text never merges into a code block or table above: an empty line
        // goes away, a written one keeps its text and the caret moves up.
        const rows = this.rowsOf(store);
        const index = rows.findIndex((row) => row.id === nodeId);
        const previous = index > 0 ? rows[index - 1] : undefined;
        if (previous?.block) {
          const node = outline.getNode(nodeId);
          if (node && !node.text && !node.hasChildren) {
            store.undo.structural(() =>
              outline.deleteNodes([nodeId], { within: root ?? undefined })
            );
          }
          return this.activate(store, previous.id, 'end');
        }
        return this.apply(
          store,
          store.undo.structural(() =>
            outline.mergeWithPrevious(nodeId, { within: root ?? undefined })
          )
        );
      }
      case 'merge-next': {
        const rows = this.rowsOf(store);
        const index = rows.findIndex((row) => row.id === nodeId);
        if (rows[index + 1]?.block) return keepCaret();
        return this.apply(
          store,
          store.undo.structural(() => outline.mergeWithNext(nodeId, { within: root ?? undefined }))
        );
      }
      case 'indent':
      case 'outdent':
      case 'move-up':
      case 'move-down':
        store.undo.structural(() =>
          OUTLINE_MOVES[intent.type](outline, [nodeId], root ?? undefined)
        );
        return keepCaret();
      case 'collapse':
      case 'expand':
        // Folding is not an undo step.
        outline.setCollapsed(nodeId, intent.type === 'collapse');
        return keepCaret();
      case 'focus-previous':
        return this.focusNeighbour(store, nodeId, -1, { goalX, edge: 'bottom' });
      case 'focus-next':
        return this.focusNeighbour(store, nodeId, 1, { goalX, edge: 'top' });
      case 'focus-previous-end':
        return this.focusNeighbour(store, nodeId, -1, 'end');
      case 'focus-next-start':
        return this.focusNeighbour(store, nodeId, 1, 'start');
      case 'block-select':
        return this.selectBlocks(store, [nodeId]);
      case 'cycle-todo':
        store.undo.structural(() => outline.cycleTodo([nodeId]));
        return keepCaret();
      case 'extend-text':
        this.editor.update(() => $setSelectionOffsets(intent.anchor, intent.focus), {
          discrete: true,
        });
        return;
    }
  }

  apply(store: TodayPageStore, focus: FocusIntent) {
    if (!focus) return;
    if ('blockSelect' in focus) this.selectBlocks(store, focus.blockSelect);
    else this.activate(store, focus.nodeId, focus.offset);
  }

  /** Visible neighbour in the stream, crossing into the adjacent day at a page edge. */
  private focusNeighbour(
    store: TodayPageStore,
    nodeId: TodayNodeId,
    step: -1 | 1,
    caret: CaretTarget
  ) {
    const visible = this.rowsOf(store);
    const index = visible.findIndex((node) => node.id === nodeId);
    const inPage = index < 0 ? undefined : visible[index + step];
    if (inPage) return this.activate(store, inPage.id, caret);
    if (this.focus) return;
    const ordered = [...this.days.entries()].sort(([a], [b]) => (a < b ? 1 : -1));
    const dayIndex = ordered.findIndex(([, page]) => page === store);
    for (let next = dayIndex + step; next >= 0 && next < ordered.length; next += step) {
      const page = ordered[next]![1];
      const nodes = page.getSnapshot().visible;
      const target = step === 1 ? nodes[0] : nodes.at(-1);
      if (target) return this.activate(page, target.id, caret);
    }
  }

  private history(direction: 'undo' | 'redo'): boolean {
    if (this._readOnly) return false;
    const store = this.active?.store ?? this.selection?.store ?? this.pinned?.store;
    if (!store) return false;
    queueMicrotask(() => {
      const partner = this.linked.partner(store);
      const pages = partner ? [store, partner] : [store];
      const stops = pages.map((page) => page.undo.onRestore((intent) => this.apply(page, intent)));
      if (!this.linked.step(store, direction)) {
        if (direction === 'undo') store.undo.undo();
        else store.undo.redo();
      }
      for (const stop of stops) stop();
    });
    return true;
  }

  private pin(store: TodayPageStore) {
    if (this.pinned?.store.docId === store.docId) return;
    const previous = this.pinned;
    const entry = { store, held: false, released: false };
    this.pinned = entry;
    this.cache.acquire(store.docId).then(
      () => {
        if (entry.released) this.cache.releaseRef(store.docId);
        else entry.held = true;
      },
      (error: unknown) => console.warn('Today editor could not hold its page', error)
    );
    if (previous) this.unpin(previous);
  }

  private unpin(entry: { store: TodayPageStore; held: boolean; released: boolean }) {
    entry.released = true;
    if (entry.held) this.cache.releaseRef(entry.store.docId);
  }

  dispose() {
    this.uploads.dispose();
    this.cancelCopyUpgrade('superseded');
    if (this.prefetchTimer) clearTimeout(this.prefetchTimer);
    this.stopPointer?.();
    this.cancelSettle?.();
    this.deactivate(false);
    if (this.pinned) this.unpin(this.pinned);
    this.pinned = null;
    for (const cleanup of this.cleanups.splice(0)) cleanup();
    this.listeners.clear();
    this.attachSurface(null);
  }
}

/**
 * The structured payload of a Today copy: its own format, or the copy embedded
 * in the HTML (an image upgrade replaces the clipboard without the format).
 */
export function todayClipboardJson(data: DataTransfer): string {
  return (
    data.getData(TODAY_CLIPBOARD_MIME) ||
    readTodayCopyHtmlPayload(data.getData('text/html') || '') ||
    ''
  );
}

function readClipboard(data: DataTransfer) {
  return parseTodayClipboard({
    json: todayClipboardJson(data) || undefined,
    text: data.getData('text/plain') || undefined,
  });
}
