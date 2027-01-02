// @vitest-environment jsdom
import { createEmptyHistoryState, registerHistory } from '@lexical/history';
import {
  $getRoot,
  $setCompositionKey,
  createEditor,
  REDO_COMMAND,
  UNDO_COMMAND,
  $getSelection,
  $isRangeSelection,
  DELETE_CHARACTER_COMMAND,
  INSERT_LINE_BREAK_COMMAND,
  type LexicalEditor,
} from 'lexical';
import { describe, expect, it } from 'vitest';
import {
  $domPointToOffset,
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
  type ComposerMentionRange,
} from '../src/ui/mention/composer-document';
import { applyMentionSplice } from '../src/ui/mention/mention-input-core';
import { MentionDecoratorNode } from '../src/ui/mention/mention-node';

// The composer's owner keeps a string plus UTF-16 ranges; the editor keeps a
// Lexical document. Every offset the product computes depends on these two
// views agreeing exactly.

function headlessEditor(): LexicalEditor {
  return createEditor({
    namespace: 'composer-test',
    nodes: [MentionDecoratorNode],
    onError: (error) => {
      throw error;
    },
  });
}

function write(editor: LexicalEditor, text: string, mentions: ComposerMentionRange[]) {
  editor.update(() => $writeComposerValue(text, mentions), { discrete: true });
}

function read(editor: LexicalEditor) {
  return editor.getEditorState().read(() => $readComposerValue());
}

const PAD = ' ';

describe('composer document boundary', () => {
  it.each([
    ['empty', '', []],
    ['CJK, emoji surrogate pairs and newlines', '你好👋🏽\n\n第二段 tail\n', []],
    [
      'chips at line start, mid-line, line end and adjacent',
      '@src/a.ts mid $skill\n/cmd@b #12',
      [
        { start: 0, end: 9, value: 'src/a.ts', kind: 'file' },
        { start: 14, end: 20, value: 'skill', kind: 'skill' },
        { start: 21, end: 25, value: 'cmd', kind: 'command' },
        { start: 25, end: 27, value: 'b', kind: 'session' },
        { start: 28, end: 31, value: '12', kind: 'issue' },
      ],
    ],
    [
      'figure-space pasted-text labels',
      `前${PAD}[Pasted 120 chars]${PAD}后`,
      [{ start: 1, end: 21, value: 'paste-1', kind: 'pasted_text' }],
    ],
    [
      'a chip holding an emoji and a newline-free quote',
      '看 @角色🤖 ok',
      [{ start: 2, end: 7, value: 'role:1', kind: 'agent_role' }],
    ],
  ] as const)('round-trips %s', (_name, text, mentions) => {
    const editor = headlessEditor();
    write(editor, text, [...mentions]);
    expect(read(editor)).toEqual({ text, mentions });
  });

  it('keeps one paragraph and represents newlines as line breaks', () => {
    const editor = headlessEditor();
    write(editor, 'a\nb\n', []);
    const shape = editor.getEditorState().read(() =>
      $getRoot()
        .getChildren()
        .map((paragraph) => ({
          type: paragraph.getType(),
          children:
            'getChildren' in paragraph
              ? (paragraph as any).getChildren().map((n: any) => n.getType())
              : [],
        }))
    );
    expect(shape).toEqual([
      { type: 'paragraph', children: ['text', 'linebreak', 'text', 'linebreak'] },
    ]);
  });

  it('restores a quote without a prefix caret stop and backs out before the first chip', () => {
    const editor = headlessEditor();
    registerMarkdownQuotes(editor);
    const text = '  >\t@file 👋';
    const file = { start: 4, end: 9, value: 'file', kind: 'file' };
    write(editor, text, [file]);
    expect(read(editor)).toEqual({ text, mentions: [file] });
    expect(editor.getEditorState().read(() => $getRoot().getTextContent())).toBe('@file 👋');
    expect(Object.values(editor.getEditorState().read($readMentionOffsets))).toEqual([
      { start: 4, end: 9 },
    ]);
    editor.update(() => $setSelectionOffsets(0), { discrete: true });
    expect(editor.getEditorState().read($readSelectionOffsets)).toEqual({ start: 4, end: 4 });
    editor.update(
      () => {
        editor.dispatchCommand(DELETE_CHARACTER_COMMAND, true);
      },
      { discrete: true }
    );
    expect(read(editor)).toEqual({
      text: '@file 👋',
      mentions: [{ ...file, start: 0, end: 5 }],
    });
    expect(editor.getEditorState().read($readSelectionOffsets)).toEqual({ start: 0, end: 0 });
  });

  it('splits a restored quote at the caret without changing chips, then leaves a blank quote', () => {
    const editor = headlessEditor();
    registerMarkdownQuotes(editor);
    const text = 'Intro\n> 你好 👋@file\nAfter';
    const start = text.indexOf('@file');
    const file = { start, end: start + 5, value: 'file', kind: 'file' };
    write(editor, text, [file]);
    expect(read(editor)).toEqual({ text, mentions: [file] });
    const newline = (at: number) => {
      editor.update(
        () => {
          $setSelectionOffsets(at);
          editor.dispatchCommand(INSERT_LINE_BREAK_COMMAND, false);
        },
        { discrete: true }
      );
    };
    newline(start);
    const split = 'Intro\n> 你好 👋\n> @file\nAfter';
    expect(read(editor)).toEqual({
      text: split,
      mentions: [{ ...file, start: start + 3, end: start + 8 }],
    });
    expect(editor.getEditorState().read($readSelectionOffsets)).toEqual({
      start: start + 3,
      end: start + 3,
    });
    newline(start + 8);
    expect(read(editor).text).toBe('Intro\n> 你好 👋\n> @file\n> \nAfter');
    newline(start + 11);
    expect(read(editor).text).toBe('Intro\n> 你好 👋\n> @file\n\nAfter');
    editor.update(
      () => {
        const caret = $getSelection();
        if ($isRangeSelection(caret)) caret.insertText('Question');
      },
      { discrete: true }
    );
    expect(read(editor).text).toBe('Intro\n> 你好 👋\n> @file\nQuestion\nAfter');
  });

  it('drops invalid and overlapping ranges the way persisted ranges are sanitized', () => {
    const editor = headlessEditor();
    write(editor, 'abc def ghi', [
      { start: 0, end: 3, value: 'abc', kind: 'file' },
      { start: 2, end: 6, value: 'overlap', kind: 'file' },
      { start: 8, end: 20, value: 'too-long', kind: 'file' },
      { start: 5, end: 5, value: 'empty', kind: 'file' },
      { start: 8, end: 11, value: 'ghi', kind: 'skill' },
    ]);
    expect(read(editor)).toEqual({
      text: 'abc def ghi',
      mentions: [
        { start: 0, end: 3, value: 'abc', kind: 'file' },
        { start: 8, end: 11, value: 'ghi', kind: 'skill' },
      ],
    });
  });

  it('keeps a chip kindless when its range had no kind', () => {
    const editor = headlessEditor();
    write(editor, '@x y', [{ start: 0, end: 2, value: 'x' }]);
    expect(read(editor).mentions).toEqual([{ start: 0, end: 2, value: 'x' }]);
  });
});

describe('composer selection offsets', () => {
  const text = 'ab\n@chip cd';
  const mentions = [{ start: 3, end: 8, value: 'chip', kind: 'file' }];

  function editorWithSelection(start: number, end: number) {
    const editor = headlessEditor();
    write(editor, text, mentions);
    editor.update(() => $setSelectionOffsets(start, end), { discrete: true });
    return editor.getEditorState().read(() => $readSelectionOffsets());
  }

  it.each([0, 1, 2, 3, 8, 9, 11])('round-trips a collapsed caret at %i', (offset) => {
    expect(editorWithSelection(offset, offset)).toEqual({ start: offset, end: offset });
  });

  it('places a caret requested inside a chip at its nearest edge', () => {
    expect(editorWithSelection(4, 4)).toEqual({ start: 3, end: 3 });
    expect(editorWithSelection(7, 7)).toEqual({ start: 8, end: 8 });
  });

  it('keeps a range selection that spans a chip', () => {
    expect(editorWithSelection(1, 10)).toEqual({ start: 1, end: 10 });
  });

  it('clamps offsets past the end of the text', () => {
    expect(editorWithSelection(99, 99)).toEqual({ start: text.length, end: text.length });
  });
});

describe('composer DOM caret mapping', () => {
  it('maps live DOM points in text, between nodes and on a chip to string offsets', () => {
    const editor = headlessEditor();
    const root = document.createElement('div');
    root.contentEditable = 'true';
    document.body.append(root);
    editor.setRootElement(root);
    write(editor, 'ab\n@chip cd', [{ start: 3, end: 8, value: 'chip', kind: 'file' }]);
    const paragraph = root.firstElementChild!;
    const [firstText, , caretTarget, chip, lastText] = Array.from(paragraph.childNodes);
    const map = (node: Node, offset: number) =>
      editor.read(() => $domPointToOffset(editor, node, offset));
    expect(map(firstText!.firstChild!, 1)).toBe(1);
    expect(map(lastText!.firstChild!, 2)).toBe(10);
    // Between the line break and the chip, by child index in the paragraph.
    expect(map(paragraph, 2)).toBe(3);
    expect(map(caretTarget!.firstChild!, 0)).toBe(3);
    expect(map(paragraph, 3)).toBe(3);
    expect(map(paragraph, 4)).toBe(8);
    // A point inside the chip's own DOM lands on an edge.
    expect(map(chip!, 0)).toBe(3);
    expect(map(chip!, 1)).toBe(8);
    expect(map(document.body, 0)).toBeNull();
    editor.setRootElement(null);
    root.remove();
  });
});

describe('composer transactions and single Lexical history', () => {
  function setupWithHistory(
    initialText = '',
    initialMentions: ComposerMentionRange[] = [],
    maxDepth = COMPOSER_HISTORY_MAX_DEPTH
  ) {
    const editor = headlessEditor();
    const history = createEmptyHistoryState();
    // Mirror `mountRoot`: initial content is written before `registerHistory` attaches.
    write(editor, initialText, initialMentions);
    registerHistory(editor, history, 300, Date.now, undefined, maxDepth);
    anchorComposerHistory(editor, history);
    const undo = async () => {
      editor.dispatchCommand(UNDO_COMMAND, undefined);
      await Promise.resolve();
    };
    const redo = async () => {
      editor.dispatchCommand(REDO_COMMAND, undefined);
      await Promise.resolve();
    };
    return { editor, history, undo, redo };
  }

  it('anchors initial state so the very first edit after mount is undoable and redoable', async () => {
    const { editor, history, undo, redo } = setupWithHistory('');
    applyComposerTransaction(editor, history, {
      kind: 'splice',
      replaceStart: 0,
      replaceEnd: 0,
      text: 'first burst',
      history: 'push',
    });
    expect(read(editor)).toEqual({ text: 'first burst', mentions: [] });

    await undo();
    expect(read(editor)).toEqual({ text: '', mentions: [] });

    await redo();
    expect(read(editor)).toEqual({ text: 'first burst', mentions: [] });
  });

  it('keeps subsequent mention offsets exact and undoable across trailing-space and forward-delete splices', async () => {
    const { editor, history, undo } = setupWithHistory('');
    applyComposerTransaction(editor, history, {
      kind: 'batch-splice',
      history: 'push',
      splices: [
        {
          text: '@a',
          suffix: ' ',
          commitMention: { value: 'a', kind: 'file' },
        },
        {
          text: '@b',
          suffix: ' ',
          commitMention: { value: 'b', kind: 'file' },
        },
      ],
    });
    expect(read(editor)).toEqual({
      text: '@a @b ',
      mentions: [
        { start: 0, end: 2, value: 'a', kind: 'file' },
        { start: 3, end: 5, value: 'b', kind: 'file' },
      ],
    });

    // Delete only the trailing space after `@a`: `@b` must shift left by 1.
    applyComposerTransaction(editor, history, {
      kind: 'splice',
      replaceStart: 2,
      replaceEnd: 3,
      text: '',
      history: 'push',
    });
    expect(read(editor)).toEqual({
      text: '@a@b ',
      mentions: [
        { start: 0, end: 2, value: 'a', kind: 'file' },
        { start: 2, end: 4, value: 'b', kind: 'file' },
      ],
    });

    // Undo restores the space and `@b`'s offsets; now forward-delete `@a` alone.
    await undo();
    expect(read(editor).mentions).toEqual([
      { start: 0, end: 2, value: 'a', kind: 'file' },
      { start: 3, end: 5, value: 'b', kind: 'file' },
    ]);

    applyComposerTransaction(editor, history, {
      kind: 'splice',
      replaceStart: 0,
      replaceEnd: 2,
      text: '',
      history: 'push',
    });
    expect(read(editor)).toEqual({
      text: ' @b ',
      mentions: [{ start: 1, end: 3, value: 'b', kind: 'file' }],
    });

    await undo();
    expect(read(editor)).toEqual({
      text: '@a @b ',
      mentions: [
        { start: 0, end: 2, value: 'a', kind: 'file' },
        { start: 3, end: 5, value: 'b', kind: 'file' },
      ],
    });
  });

  it('retains immutable node meta payload across deletion and undo/redo without an external archive', async () => {
    const { editor, history, undo } = setupWithHistory('');
    const payload = {
      text: 'full quoted body\nline 2',
      displayText: '[Quote]',
      kind: 'message_quote' as const,
    };
    applyComposerTransaction(editor, history, {
      kind: 'splice',
      replaceStart: 0,
      replaceEnd: 0,
      text: '[Quote]',
      commitMention: { value: 'q-1', kind: 'pasted_text', meta: payload },
      history: 'push',
    });
    expect(read(editor).mentions).toEqual([
      { start: 0, end: 7, value: 'q-1', kind: 'pasted_text', meta: payload },
    ]);

    // Delete entire chip.
    applyComposerTransaction(editor, history, {
      kind: 'splice',
      replaceStart: 0,
      replaceEnd: 7,
      text: '',
      history: 'push',
    });
    expect(read(editor)).toEqual({ text: '', mentions: [] });

    // Undo resurrects chip AND immutable meta intact.
    await undo();
    expect(read(editor)).toEqual({
      text: '[Quote]',
      mentions: [{ start: 0, end: 7, value: 'q-1', kind: 'pasted_text', meta: payload }],
    });
  });

  it('clears history on reset and still allows undoing edits made after the reset', async () => {
    const { editor, history, undo } = setupWithHistory('');
    applyComposerTransaction(editor, history, {
      kind: 'splice',
      replaceStart: 0,
      replaceEnd: 0,
      text: 'sent draft',
      history: 'push',
    });
    applyComposerTransaction(editor, history, {
      kind: 'reset',
      text: '',
      mentions: [],
    });
    await undo();
    expect(read(editor)).toEqual({ text: '', mentions: [] });

    applyComposerTransaction(editor, history, {
      kind: 'splice',
      replaceStart: 0,
      replaceEnd: 0,
      text: 'next draft',
      history: 'push',
    });
    await undo();
    expect(read(editor)).toEqual({ text: '', mentions: [] });
  });

  it('hydrates matching tokens without clearing undo history and ignores stale text', async () => {
    const { editor, history, undo, redo } = setupWithHistory('');
    applyComposerTransaction(editor, history, {
      kind: 'splice',
      replaceStart: 0,
      replaceEnd: 0,
      text: 'check @a.ts',
      history: 'push',
    });

    // Stale hydration is ignored.
    expect(
      applyComposerTransaction(editor, history, {
        kind: 'hydrate-mentions',
        expectedText: 'different text',
        mentions: [{ start: 0, end: 4, value: 'x', kind: 'file' }],
      })
    ).toBe(false);

    // Matching hydration upgrades the token in place, preserving undo to empty.
    expect(
      applyComposerTransaction(editor, history, {
        kind: 'hydrate-mentions',
        expectedText: 'check @a.ts',
        mentions: [{ start: 6, end: 11, value: 'a.ts', kind: 'file' }],
      })
    ).toBe(true);
    expect(read(editor).mentions).toEqual([{ start: 6, end: 11, value: 'a.ts', kind: 'file' }]);

    // Re-hydrating the same mention is already satisfied and adds no undo entry.
    expect(
      applyComposerTransaction(editor, history, {
        kind: 'hydrate-mentions',
        expectedText: 'check @a.ts',
        mentions: [{ start: 6, end: 11, value: 'a.ts', kind: 'file' }],
      })
    ).toBe(true);

    await undo();
    expect(read(editor)).toEqual({ text: '', mentions: [] });

    await redo();
    expect(read(editor)).toEqual({
      text: 'check @a.ts',
      mentions: [{ start: 6, end: 11, value: 'a.ts', kind: 'file' }],
    });
  });

  it('refuses splice, batch-splice and hydrate-mentions while IME composition is active', () => {
    const { editor, history } = setupWithHistory('ab ');
    editor.update(() => $setCompositionKey('ime-key'), { discrete: true });
    expect(editor.isComposing()).toBe(true);

    expect(
      applyComposerTransaction(editor, history, {
        kind: 'splice',
        replaceStart: 0,
        replaceEnd: 0,
        text: '[img]',
        suffix: ' ',
        commitMention: { value: 'img-1', kind: 'attachment' },
        history: 'push',
      })
    ).toBe(false);
    expect(
      applyComposerTransaction(editor, history, {
        kind: 'batch-splice',
        history: 'push',
        splices: [{ text: '@a', suffix: ' ', commitMention: { value: 'a', kind: 'file' } }],
      })
    ).toBe(false);
    expect(
      applyComposerTransaction(editor, history, {
        kind: 'hydrate-mentions',
        expectedText: 'ab ',
        mentions: [{ start: 0, end: 2, value: 'ab', kind: 'file' }],
      })
    ).toBe(false);
    expect(read(editor)).toEqual({ text: 'ab ', mentions: [] });

    editor.update(() => $setCompositionKey(null), { discrete: true });
    expect(
      applyComposerTransaction(editor, history, {
        kind: 'splice',
        replaceStart: 0,
        replaceEnd: 0,
        text: '[img]',
        suffix: ' ',
        commitMention: { value: 'img-1', kind: 'attachment' },
        history: 'push',
      })
    ).toBe(true);
    expect(read(editor)).toEqual({
      text: '[img] ab ',
      mentions: [{ start: 0, end: 5, value: 'img-1', kind: 'attachment' }],
    });
  });

  it('bounds undo history via maxDepth FIFO eviction', async () => {
    const { editor, history, undo } = setupWithHistory('', [], 2);
    for (const token of ['1', '2', '3', '4']) {
      applyComposerTransaction(editor, history, {
        kind: 'splice',
        text: token,
        history: 'push',
      });
    }
    expect(read(editor).text).toBe('1234');
    await undo();
    expect(read(editor).text).toBe('123');
    await undo();
    expect(read(editor).text).toBe('12');
    // Only 2 undo entries were retained.
    await undo();
    expect(read(editor).text).toBe('12');
  });

  it('rebases mid-composition queued inserts, deletes, and duplicate deletes cleanly', () => {
    // 1. Caret insert in `ab ▮tail` while composing `nihao` -> `你好`
    const caretInsert = rebaseComposerTransaction(
      {
        kind: 'splice',
        replaceStart: 8,
        replaceEnd: 8,
        separate: true,
        text: '[img]',
        suffix: ' ',
        commitMention: { value: 'img-1', kind: 'attachment' },
        history: 'push',
      },
      { preCompositionText: 'ab tail', liveText: 'ab nihaotail' },
      'ab 你好tail'
    );
    expect(caretInsert).toMatchObject({ replaceStart: 5, replaceEnd: 5 });
    const { editor: e1, history: h1 } = setupWithHistory('ab 你好tail');
    expect(applyComposerTransaction(e1, h1, caretInsert!)).toBe(true);
    expect(read(e1).text).toBe('ab 你好 [img] tail');

    // 2. Delete `[img] ` in `ab ▮[img] tail` while composing `nihao` -> `你好`
    const chipDelete = rebaseComposerTransaction(
      {
        kind: 'splice',
        replaceStart: 3,
        replaceEnd: 9,
        text: '',
        history: 'merge',
      },
      { preCompositionText: 'ab [img] tail', liveText: 'ab nihao[img] tail' },
      'ab 你好[img] tail'
    );
    expect(chipDelete).toMatchObject({ replaceStart: 5, replaceEnd: 11 });
    const { editor: e2, history: h2 } = setupWithHistory('ab 你好[img] tail', [
      { start: 5, end: 10, value: 'img-1', kind: 'attachment' },
    ]);
    expect(applyComposerTransaction(e2, h2, chipDelete!)).toBe(true);
    expect(read(e2)).toEqual({ text: 'ab 你好tail', mentions: [] });

    // 3. Duplicate delete of `[img] ` in `[img] important tail `: first removes chip, second drops
    const firstDelete = rebaseComposerTransaction(
      { kind: 'splice', replaceStart: 0, replaceEnd: 6, text: '', history: 'merge' },
      { preCompositionText: '[img] important tail ', liveText: '[img] important tail nihao' },
      '[img] important tail 你好'
    );
    const { editor: e3, history: h3 } = setupWithHistory('[img] important tail 你好', [
      { start: 0, end: 5, value: 'img-1', kind: 'attachment' },
    ]);
    expect(applyComposerTransaction(e3, h3, firstDelete!)).toBe(true);
    expect(read(e3).text).toBe('important tail 你好');

    const secondStage1 = rebaseComposerTransaction(
      { kind: 'splice', replaceStart: 0, replaceEnd: 6, text: '', history: 'merge' },
      { preCompositionText: '[img] important tail ', liveText: '[img] important tail nihao' },
      '[img] important tail 你好'
    );
    const secondStage2 = rebaseComposerTransaction(
      secondStage1!,
      { preCompositionText: '[img] important tail 你好', liveText: '[img] important tail 你好' },
      read(e3).text
    );
    expect(secondStage2).toBeNull();
    expect(read(e3).text).toBe('important tail 你好');

    // 4. Prefix insert at 0 while composing at end of `ab `
    const prefixInsert = rebaseComposerTransaction(
      {
        kind: 'splice',
        replaceStart: 0,
        replaceEnd: 0,
        text: '[img]',
        suffix: ' ',
        commitMention: { value: 'img-1', kind: 'attachment' },
        history: 'push',
      },
      { preCompositionText: 'ab ', liveText: 'ab nihao' },
      'ab 你好'
    );
    expect(prefixInsert).toMatchObject({ replaceStart: 0, replaceEnd: 0 });
    const { editor: e4, history: h4 } = setupWithHistory('ab 你好');
    expect(applyComposerTransaction(e4, h4, prefixInsert!)).toBe(true);
    expect(read(e4).text).toBe('[img] ab 你好');
  });

  it('never emits zero-length mentions from applyMentionSplice and keeps queued IME inserts in strict FIFO order', () => {
    const emptyCommit = applyMentionSplice('a', [], {
      replaceStart: 0,
      replaceEnd: 0,
      text: '',
      value: 'f1',
      kind: 'file',
      commitRange: true,
    });
    expect(emptyCommit.mentions).toEqual([]);

    // Two identical-prefix inserts queued at offset 0 during IME composition on `a` -> `aa`
    const q1 = {
      kind: 'splice' as const,
      replaceStart: 0,
      replaceEnd: 0,
      text: 'a',
      commitMention: { value: 'q1', kind: 'file' as const },
      history: 'push' as const,
    };
    const q2 = {
      kind: 'splice' as const,
      replaceStart: 0,
      replaceEnd: 0,
      text: 'a',
      commitMention: { value: 'q2', kind: 'file' as const },
      history: 'push' as const,
    };
    const { editor, history } = setupWithHistory('aa');
    const r1 = rebaseComposerTransaction(q1, { preCompositionText: 'a', liveText: 'aa' }, 'aa')!;
    const deltas = computeTransactionAppliedDeltas(read(editor).text, r1);
    expect(applyComposerTransaction(editor, history, r1)).toBe(true);

    const r2Stage1 = rebaseComposerTransaction(
      q2,
      { preCompositionText: 'a', liveText: 'aa' },
      'aa'
    )!;
    const r2Stage2 = rebaseComposerTransactionAfterApplied(r2Stage1, deltas)!;
    expect(applyComposerTransaction(editor, history, r2Stage2)).toBe(true);

    expect(read(editor)).toEqual({
      text: 'aaaa',
      mentions: [
        { start: 0, end: 1, value: 'q1', kind: 'file' },
        { start: 1, end: 2, value: 'q2', kind: 'file' },
      ],
    });
  });
});
