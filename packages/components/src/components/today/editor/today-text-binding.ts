import { COLLABORATION_TAG, SKIP_SCROLL_INTO_VIEW_TAG, type LexicalEditor } from 'lexical';
import { sameTodayRich, type TodayRichText } from '@lody/shared';
import {
  $readComposerValue,
  $readSelectionOffsets,
  $setSelectionOffsets,
  $writeComposerValue,
  type ComposerMentionRange,
} from '@/ui/mention/composer-document';
import { safeRichDiff, transformOffset, type TextDeltaStep } from './text-diff';

const INBOUND_TAGS = [COLLABORATION_TAG, SKIP_SCROLL_INTO_VIEW_TAG];

/** Placeholder chip value for a U+FFFC without a mark (a range needs a non-empty value). */
const PLACEHOLDER_VALUE = '?';

/** One contiguous rich-text replacement in UTF-16 offsets. */
export interface TodayTextSplice {
  readonly start: number;
  readonly deleteCount: number;
  readonly insert: TodayRichText;
}

/**
 * Storage-agnostic text port for one Today node. Adapters (such as
 * `createLoroTextPort` or a canonical Rust-document port) translate between
 * their backing store and `TodayRichText` splices/deltas.
 */
export interface TodayTextPort {
  read(): TodayRichText;
  applySplice(splice: TodayTextSplice): void;
  subscribe(listener: (deltas: readonly (readonly TextDeltaStep[])[]) => void): () => void;
  isDeleted?(): boolean;
}

/** Node rich text as the composer's ranges: one MentionDecoratorNode per mention. */
export function todayRichToComposer(rich: TodayRichText): ComposerMentionRange[] {
  return rich.mentions.map((mention) => ({
    start: mention.start,
    end: mention.start + 1,
    value: mention.id || PLACEHOLDER_VALUE,
    kind: mention.kind,
    // Rides along on the chip's range, so reading the editor back keeps it.
    ...(mention.label ? { label: mention.label } : {}),
  }));
}

/** The editor document as node rich text. */
export function $readTodayEditorRich(): TodayRichText {
  const value = $readComposerValue();
  return {
    text: value.text,
    mentions: value.mentions
      .filter((range) => range.end - range.start === 1)
      .map((range) => {
        const kind = range.kind ?? '';
        const label = (range as { label?: unknown }).label;
        return {
          start: range.start,
          kind,
          id: kind ? range.value : '',
          ...(kind && typeof label === 'string' && label ? { label } : {}),
        };
      }),
  };
}

/**
 * Two-way binding between one node's `TodayTextPort` and the active Lexical
 * editor: text plus mentions (a U+FFFC with its mark on the port side, a
 * MentionDecoratorNode on the editor side). Specs/today-outline.md
 * (Implementation constraints, Conversation mentions).
 *
 * Outbound: each committed editor change becomes one rich splice (positions
 * compare character and mention) sent to `port.applySplice`. Nothing is
 * written while an IME composition is open.
 * Inbound: any port change the editor does not already show (a peer, an undo,
 * a structural op on this node) realigns the editor to the text and moves the
 * caret through the event deltas. During composition inbound deltas are
 * buffered and applied once the composition commits, so the IME never loses
 * its composing range.
 */
export function bindTodayTextPort(options: {
  editor: LexicalEditor;
  port: TodayTextPort;
  isComposing: () => boolean;
}): { dispose(): void } {
  const { editor, port } = options;
  const composing = () => options.isComposing() || editor.isComposing();
  let base = port.read();
  let buffered: (readonly TextDeltaStep[])[] = [];
  // The binding's own commit echoes back through `port.subscribe` at once;
  // the editor already shows it, and moving the caret through that local
  // delta would misplace it (peer edits held during a composition are
  // applied right after, through their own deltas).
  let writing = false;

  const editorRich = () => editor.getEditorState().read($readTodayEditorRich);

  const realign = (deltas: readonly (readonly TextDeltaStep[])[]) => {
    const target = port.read();
    base = target;
    buffered = [];
    if (sameTodayRich(editorRich(), target)) return;
    editor.update(
      () => {
        const selection = $readSelectionOffsets();
        $writeComposerValue(target.text, todayRichToComposer(target));
        if (!selection) return;
        let { start, end } = selection;
        for (const delta of deltas) {
          start = transformOffset(start, delta);
          end = transformOffset(end, delta);
        }
        $setSelectionOffsets(start, end);
      },
      { discrete: true, tag: INBOUND_TAGS }
    );
  };

  editor.update(() => $writeComposerValue(base.text, todayRichToComposer(base)), {
    discrete: true,
    tag: INBOUND_TAGS,
  });

  const commit = (showPeerEdits: boolean) => {
    const next = editorRich();
    let splice = safeRichDiff(base, next);
    const pending = buffered;
    if (!splice) {
      // A composition ended without a change: show what peers wrote meanwhile.
      if (showPeerEdits && pending.length > 0) realign(pending);
      return;
    }
    buffered = [];
    if (pending.length > 0) {
      // A peer changed the text during the composition: rebase the local edit.
      let start = splice.start;
      let end = splice.start + splice.deleteCount;
      for (const delta of pending) {
        start = transformOffset(start, delta);
        end = transformOffset(end, delta);
      }
      splice = { ...splice, start, deleteCount: Math.max(0, end - start) };
    }
    writing = true;
    try {
      port.applySplice(splice);
    } finally {
      writing = false;
    }
    // Peer edits were held during the composition: show them, moving the caret past them.
    if (showPeerEdits && pending.length > 0) realign(pending);
    else base = next;
  };

  const stopEditor = editor.registerUpdateListener(({ tags }) => {
    if (tags.has(COLLABORATION_TAG) || composing()) return;
    commit(true);
  });

  // A composition can end with no editor change (cancelled, or the same text):
  // no update fires then, so flush peer edits held during it explicitly.
  const onCompositionEnd = () =>
    queueMicrotask(() => {
      if (composing() || buffered.length === 0) return;
      if (safeRichDiff(base, editorRich()) === null) realign(buffered);
    });
  const stopRoot = editor.registerRootListener((root, previous) => {
    previous?.removeEventListener('compositionend', onCompositionEnd);
    root?.addEventListener('compositionend', onCompositionEnd);
  });

  const stopPort = port.subscribe((deltas) => {
    if (writing) return;
    if (composing()) {
      buffered.push(...deltas);
      return;
    }
    realign(deltas);
  });

  return {
    dispose: () => {
      stopEditor();
      stopRoot();
      stopPort();
      // Leaving a node mid-composition: keep the preedit, as a browser does on blur.
      if (!port.isDeleted?.()) commit(false);
    },
  };
}
