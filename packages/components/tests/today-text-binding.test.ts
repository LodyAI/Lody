// @vitest-environment jsdom
import {
  $getRoot,
  $getSelection,
  $isRangeSelection,
  $setCompositionKey,
  createEditor,
} from 'lexical';
import { registerPlainText } from '@lexical/plain-text';
import { sliceTodayRich, TODAY_MENTION_CHAR as M, type TodayRichText } from '@lody/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  $readTodayEditorRich,
  bindTodayTextPort,
  todayRichToComposer,
  type TodayTextPort,
  type TodayTextSplice,
} from '../src/components/today/editor/today-text-binding';
import type { TextDeltaStep } from '../src/components/today/editor/text-diff';
import {
  $readComposerValue,
  $readSelectionOffsets,
  $setSelectionOffsets,
  $writeComposerValue,
} from '../src/ui/mention/composer-document';
import { MentionDecoratorNode } from '../src/ui/mention/mention-node';

function applyRichSplice(doc: TodayRichText, splice: TodayTextSplice): TodayRichText {
  const before = sliceTodayRich(doc, 0, splice.start);
  const after = sliceTodayRich(doc, splice.start + splice.deleteCount, doc.text.length);
  const insertOffset = before.text.length;
  const afterOffset = insertOffset + splice.insert.text.length;
  return {
    text: before.text + splice.insert.text + after.text,
    mentions: [
      ...before.mentions,
      ...splice.insert.mentions.map((mention) => ({
        ...mention,
        start: mention.start + insertOffset,
      })),
      ...after.mentions.map((mention) => ({
        ...mention,
        start: mention.start + afterOffset,
      })),
    ],
  };
}

function toDelta(splice: TodayTextSplice): TextDeltaStep[] {
  const steps: TextDeltaStep[] = [];
  if (splice.start > 0) steps.push({ retain: splice.start });
  if (splice.deleteCount > 0) steps.push({ delete: splice.deleteCount });
  if (splice.insert.text.length > 0) steps.push({ insert: splice.insert.text });
  return steps;
}

function createMemoryTextPort(
  initial: TodayRichText,
  options?: { echoOnApply?: boolean; deleted?: () => boolean }
) {
  let state: TodayRichText = initial;
  const listeners = new Set<(deltas: readonly (readonly TextDeltaStep[])[]) => void>();
  const splices: TodayTextSplice[] = [];

  const emit = (deltas: readonly (readonly TextDeltaStep[])[]) => {
    for (const listener of listeners) listener(deltas);
  };

  const port: TodayTextPort = {
    read: () => state,
    applySplice: (splice) => {
      splices.push(splice);
      state = applyRichSplice(state, splice);
      if (options?.echoOnApply) emit([toDelta(splice)]);
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    ...(options?.deleted ? { isDeleted: options.deleted } : {}),
  };

  const peerSplice = (splice: TodayTextSplice) => {
    state = applyRichSplice(state, splice);
    emit([toDelta(splice)]);
  };

  return {
    port,
    getState: () => state,
    splices,
    peerSplice,
  };
}

describe('Today text port binding', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  function setup(
    initial: TodayRichText,
    options?: {
      echoOnApply?: boolean;
      deleted?: () => boolean;
      isComposing?: () => boolean;
    }
  ) {
    const memory = createMemoryTextPort(initial, options);
    const root = document.createElement('div');
    root.contentEditable = 'true';
    document.body.append(root);
    const editor = createEditor({
      namespace: 'today-text-port-test',
      nodes: [MentionDecoratorNode],
      onError: (error) => {
        throw error;
      },
    });
    editor.setRootElement(root);
    cleanups.push(registerPlainText(editor), () => root.remove());
    let composing = false;
    const binding = bindTodayTextPort({
      editor,
      port: memory.port,
      isComposing: options?.isComposing ?? (() => composing),
    });
    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      binding.dispose();
    };
    cleanups.push(dispose);
    return {
      ...memory,
      root,
      editor,
      dispose,
      setComposing: (value: boolean) => {
        composing = value;
      },
    };
  }

  const editorMentions = (editor: ReturnType<typeof setup>['editor']) =>
    editor
      .getEditorState()
      .read(() =>
        $readComposerValue().mentions.map((mention) => [mention.start, mention.kind, mention.value])
      );

  it('hydrates initial text and mentions including labels', () => {
    const initial: TodayRichText = {
      text: `see ${M} now`,
      mentions: [{ start: 4, kind: 'session', id: 'sess-1', label: 'Fix login' }],
    };
    expect(todayRichToComposer(initial)).toEqual([
      { start: 4, end: 5, value: 'sess-1', kind: 'session', label: 'Fix login' },
    ]);
    const { editor } = setup(initial);
    expect(editor.getEditorState().read($readTodayEditorRich)).toEqual(initial);
    expect(editorMentions(editor)).toEqual([[4, 'session', 'sess-1']]);
  });

  it('emits exact splices for outbound typing and mention edits', () => {
    const { editor, splices, getState } = setup({
      text: `x${M}${M}`,
      mentions: [
        { start: 1, kind: 'session', id: 'A' },
        { start: 2, kind: 'session', id: 'B' },
      ],
    });

    editor.update(
      () => {
        $setSelectionOffsets(1, 2);
        const selection = $getSelection();
        if ($isRangeSelection(selection)) selection.removeText();
      },
      { discrete: true }
    );
    expect(splices[0]).toEqual({
      start: 1,
      deleteCount: 1,
      insert: { text: '', mentions: [] },
    });
    expect(getState()).toEqual({
      text: `x${M}`,
      mentions: [{ start: 1, kind: 'session', id: 'B' }],
    });

    editor.update(
      () => $writeComposerValue(`x${M}`, [{ start: 1, end: 2, value: 'C', kind: 'session' }]),
      { discrete: true }
    );
    expect(splices[1]).toEqual({
      start: 1,
      deleteCount: 1,
      insert: { text: M, mentions: [{ start: 0, kind: 'session', id: 'C' }] },
    });
    expect(getState()).toEqual({
      text: `x${M}`,
      mentions: [{ start: 1, kind: 'session', id: 'C' }],
    });

    editor.update(() => $setSelectionOffsets(2), { discrete: true });
    editor.update(
      () => {
        const selection = $getSelection();
        if ($isRangeSelection(selection)) selection.insertText('!');
      },
      { discrete: true }
    );
    expect(splices[2]).toEqual({
      start: 2,
      deleteCount: 0,
      insert: { text: '!', mentions: [] },
    });
    expect(getState().text).toBe(`x${M}!`);
  });

  it('suppresses synchronous local echoes so the caret is not shifted', () => {
    const { editor, splices, getState } = setup(
      { text: 'ab', mentions: [] },
      { echoOnApply: true }
    );
    editor.update(() => $setSelectionOffsets(1), { discrete: true });
    editor.update(
      () => {
        const selection = $getSelection();
        if ($isRangeSelection(selection)) selection.insertText('X');
      },
      { discrete: true }
    );
    expect(splices).toEqual([{ start: 1, deleteCount: 0, insert: { text: 'X', mentions: [] } }]);
    expect(getState().text).toBe('aXb');
    expect(editor.getEditorState().read(() => $readSelectionOffsets())).toEqual({
      start: 2,
      end: 2,
    });
  });

  it('updates editor and shifts caret through inbound peer deltas', () => {
    const { editor, peerSplice } = setup({ text: 'hello', mentions: [] });
    editor.update(() => $setSelectionOffsets(5), { discrete: true });
    peerSplice({ start: 0, deleteCount: 0, insert: { text: '>> ', mentions: [] } });
    expect(editor.getEditorState().read(() => $getRoot().getTextContent())).toBe('>> hello');
    expect(editor.getEditorState().read(() => $readSelectionOffsets())).toEqual({
      start: 8,
      end: 8,
    });

    // Inserting exactly at the caret leaves the caret before the peer text.
    editor.update(() => $setSelectionOffsets(8), { discrete: true });
    peerSplice({ start: 8, deleteCount: 0, insert: { text: '!', mentions: [] } });
    expect(editor.getEditorState().read(() => $getRoot().getTextContent())).toBe('>> hello!');
    expect(editor.getEditorState().read(() => $readSelectionOffsets())).toEqual({
      start: 8,
      end: 8,
    });

    // Deleting across the caret clamps it to the deletion start.
    editor.update(() => $setSelectionOffsets(8), { discrete: true });
    peerSplice({ start: 5, deleteCount: 4, insert: { text: '', mentions: [] } });
    expect(editor.getEditorState().read(() => $getRoot().getTextContent())).toBe('>> he');
    expect(editor.getEditorState().read(() => $readSelectionOffsets())).toEqual({
      start: 5,
      end: 5,
    });
  });

  it('buffers peer deltas during IME composition and flushes on cancel with no text change', async () => {
    const { editor, root, peerSplice, setComposing, getState } = setup({
      text: 'abc',
      mentions: [],
    });

    setComposing(true);
    peerSplice({ start: 0, deleteCount: 0, insert: { text: 'X', mentions: [] } });
    // Still buffered while composing.
    expect(editor.getEditorState().read(() => $getRoot().getTextContent())).toBe('abc');

    setComposing(false);
    root.dispatchEvent(new Event('compositionend'));
    await Promise.resolve();
    expect(editor.getEditorState().read(() => $getRoot().getTextContent())).toBe('Xabc');

    peerSplice({ start: 4, deleteCount: 0, insert: { text: 'Y', mentions: [] } });
    editor.update(() => $setSelectionOffsets(1), { discrete: true });
    editor.update(
      () => {
        const selection = $getSelection();
        if ($isRangeSelection(selection)) selection.insertText('!');
      },
      { discrete: true }
    );
    expect(getState().text).toBe('X!abcY');
  });

  it('rebases a committed composition splice through buffered peer deltas and keeps caret after composed text', () => {
    const { editor, peerSplice, setComposing, splices, getState } = setup({
      text: 'abc',
      mentions: [],
    });

    setComposing(true);
    editor.update(() => $setSelectionOffsets(1), { discrete: true });
    editor.update(
      () => {
        const selection = $getSelection();
        if ($isRangeSelection(selection)) selection.insertText('Z');
      },
      { discrete: true }
    );
    peerSplice({ start: 0, deleteCount: 0, insert: { text: '>', mentions: [] } });
    peerSplice({ start: 4, deleteCount: 0, insert: { text: 'X', mentions: [] } });
    // Peer edits stay buffered until commit.
    expect(splices).toEqual([]);
    expect(editor.getEditorState().read(() => $getRoot().getTextContent())).toBe('aZbc');

    setComposing(false);
    editor.update(() => $getRoot().getFirstDescendant()?.markDirty(), { discrete: true });
    expect(splices).toEqual([{ start: 2, deleteCount: 0, insert: { text: 'Z', mentions: [] } }]);
    expect(getState().text).toBe('>aZbcX');
    expect(editor.getEditorState().read(() => $getRoot().getTextContent())).toBe('>aZbcX');
    expect(editor.getEditorState().read(() => $readSelectionOffsets())).toEqual({
      start: 3,
      end: 3,
    });
  });

  it('flushes pending preedit on dispose when not deleted, and skips when deleted', () => {
    const alive = setup({ text: 'one', mentions: [] });
    alive.editor.update(
      () => {
        $setSelectionOffsets(3);
        const selection = $getSelection();
        if (!$isRangeSelection(selection)) throw new Error('no caret');
        $setCompositionKey(selection.anchor.key);
        selection.insertText('你好');
      },
      { discrete: true }
    );
    expect(alive.getState().text).toBe('one');
    alive.dispose();
    expect(alive.getState().text).toBe('one你好');

    let deleted = false;
    const removed = setup({ text: 'two', mentions: [] }, { deleted: () => deleted });
    removed.editor.update(
      () => {
        $setSelectionOffsets(3);
        const selection = $getSelection();
        if (!$isRangeSelection(selection)) throw new Error('no caret');
        $setCompositionKey(selection.anchor.key);
        selection.insertText('跳过');
      },
      { discrete: true }
    );
    deleted = true;
    removed.dispose();
    expect(removed.splices).toEqual([]);
    expect(removed.getState().text).toBe('two');
  });
});
