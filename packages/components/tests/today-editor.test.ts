// @vitest-environment jsdom
import {
  $getRoot,
  $getSelection,
  $isRangeSelection,
  $setCompositionKey,
  createEditor,
} from 'lexical';
import { registerPlainText } from '@lexical/plain-text';
import { LoroDoc } from 'loro-crdt';
import { parseTodayTable, TodayAssetError } from '@lody/shared';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createLocalPlatformProvider, createStaticStore } from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import {
  TODAY_MENTION_CHAR as M,
  createTodayPageUndo,
  getSessionRoomId,
  openTodayOutline,
  readTodayText,
} from '@lody/shared';
import { bindLoroText } from '../src/components/today/editor/loro-lexical-binding';
import { TodayDaySection } from '../src/components/today/today-day-section';
import { TodayEditorContext } from '../src/components/today/editor/today-editor-context';
import { TodayOutlineSurface } from '../src/components/today/today-view';
import {
  TodayMentionStatusMenu,
  type TodayMentionStatusActions,
} from '../src/components/today/today-mention-status-menu';
import { SessionMentionDropLayer } from '../src/components/sessions/session-mention-drop-layer';
import { docMetaCacheReadyAtom, sessionMetaCacheAtom } from '../src/atoms/doc-meta';
import {
  AuthenticatedConvexContext,
  type AuthenticatedConvexContextValue,
} from '../src/hooks/use-authenticated-convex';
import type { TodayPageStoreCache } from '../src/providers/today-page-store-cache';
import { createTodayPageStore } from '../src/lib/today/today-page-store';
import { createTestI18n, withTestI18n } from './test-i18n';
import { resolveMentionKey } from '../src/components/today/editor/mention-keys';
import { resolveOutlineKey } from '../src/components/today/editor/outline-keys';
import {
  safeRichDiff,
  safeTextDiff,
  transformOffset,
} from '../src/components/today/editor/text-diff';
import {
  $readComposerValue,
  $readSelectionOffsets,
  $setSelectionOffsets,
  $writeComposerValue,
} from '../src/ui/mention/composer-document';
import { MentionDecoratorNode } from '../src/ui/mention/mention-node';
import {
  clearSessionMentionDrag,
  getInFlightSessionMentionDragId,
  SESSION_MENTION_DRAG_TYPE,
  startSessionMentionDrag,
} from '../src/lib/session-mention-drag';
import { createSessionMentionTransfer } from './helpers/session-mention-transfer';

describe('Today text diff', () => {
  it('never splits a surrogate pair', () => {
    expect(safeTextDiff('a😀b', 'a😁b')).toEqual({ start: 1, deleteCount: 2, insert: '😁' });
  });

  it('tells two adjacent mentions apart by their conversation, not just their character', () => {
    const a = { start: 0, kind: 'session', id: 'A' };
    const b = { start: 1, kind: 'session', id: 'B' };
    expect(
      safeRichDiff(
        { text: `${M}${M}`, mentions: [a, b] },
        { text: M, mentions: [{ ...b, start: 0 }] }
      )
    ).toEqual({ start: 0, deleteCount: 1, insert: { text: '', mentions: [] } });
    expect(
      safeRichDiff(
        { text: `x${M}`, mentions: [{ ...a, start: 1 }] },
        { text: `x${M}`, mentions: [{ ...b, start: 1 }] }
      )
    ).toEqual({
      start: 1,
      deleteCount: 1,
      insert: { text: M, mentions: [{ start: 0, kind: 'session', id: 'B' }] },
    });
  });

  it('keeps a caret before text a peer inserts at the caret, and after text inserted before it', () => {
    expect(transformOffset(3, [{ retain: 3 }, { insert: 'xy' }])).toBe(3);
    expect(transformOffset(3, [{ retain: 1 }, { insert: 'xy' }])).toBe(5);
    expect(transformOffset(3, [{ retain: 1 }, { delete: 4 }])).toBe(1);
  });
});

describe('Today outline keys', () => {
  const base = {
    composing: false,
    offset: 0,
    length: 3,
    hasSelection: false,
    onFirstLine: true,
    onLastLine: true,
  };
  const key = (k: string, mods: Partial<KeyboardEventInit> = {}) => ({
    key: k,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    ctrlKey: false,
    isComposing: false,
    keyCode: 0,
    ...mods,
  });

  it('ignores every outline key while an IME composition is confirming', () => {
    expect(resolveOutlineKey(key('Enter', { isComposing: true }), base, 'mac')).toBeNull();
    expect(resolveOutlineKey(key('Enter', { keyCode: 229 }), base, 'mac')).toBeNull();
    expect(resolveOutlineKey(key('Process'), base, 'mac')).toBeNull();
  });

  it('maps Enter, Shift+Enter, Tab and boundary Backspace/Delete', () => {
    expect(resolveOutlineKey(key('Enter'), { ...base, offset: 2 }, 'mac')).toEqual({
      type: 'split',
    });
    expect(resolveOutlineKey(key('Enter'), { ...base, length: 0 }, 'mac')).toEqual({
      type: 'enter-empty',
    });
    expect(resolveOutlineKey(key('Enter', { shiftKey: true }), base, 'mac')).toBeNull();
    expect(resolveOutlineKey(key('Tab', { shiftKey: true }), base, 'mac')).toEqual({
      type: 'outdent',
    });
    expect(resolveOutlineKey(key('Backspace'), base, 'mac')).toEqual({ type: 'merge-previous' });
    expect(resolveOutlineKey(key('Backspace'), { ...base, offset: 1 }, 'mac')).toBeNull();
    expect(resolveOutlineKey(key('Delete'), { ...base, offset: 3 }, 'mac')).toEqual({
      type: 'merge-next',
    });
  });

  it('moves nodes with Mod+Shift+arrows, folds with Mod+arrows, crosses nodes only at line edges', () => {
    expect(
      resolveOutlineKey(key('ArrowUp', { metaKey: true, shiftKey: true }), base, 'mac')
    ).toEqual({ type: 'move-up' });
    expect(resolveOutlineKey(key('ArrowDown', { ctrlKey: true }), base, 'other')).toEqual({
      type: 'expand',
    });
    expect(resolveOutlineKey(key('ArrowUp', { metaKey: true }), base, 'mac')).toEqual({
      type: 'collapse',
    });
    expect(resolveOutlineKey(key('ArrowDown'), { ...base, onLastLine: false }, 'mac')).toBeNull();
    expect(resolveOutlineKey(key('ArrowDown'), base, 'mac')).toEqual({ type: 'focus-next' });
    expect(resolveOutlineKey(key('Escape'), base, 'mac')).toEqual({ type: 'block-select' });
  });

  it("⌥→/⌥← zoom elsewhere, but on the Mac only from the node's end or start (word moves stay)", () => {
    const alt = { altKey: true };
    expect(resolveOutlineKey(key('ArrowRight', alt), { ...base, offset: 1 }, 'other')).toEqual({
      type: 'zoom-in',
    });
    expect(resolveOutlineKey(key('ArrowRight', alt), { ...base, offset: 1 }, 'mac')).toBeNull();
    expect(resolveOutlineKey(key('ArrowRight', alt), { ...base, offset: 3 }, 'mac')).toEqual({
      type: 'zoom-in',
    });
    expect(resolveOutlineKey(key('ArrowLeft', alt), { ...base, offset: 0 }, 'mac')).toEqual({
      type: 'zoom-out',
    });
    expect(resolveOutlineKey(key('ArrowLeft', alt), { ...base, offset: 2 }, 'mac')).toBeNull();
  });

  it('Mod+A leaves a partial text selection to the editor, then selects the node', () => {
    const mod = { metaKey: true };
    expect(resolveOutlineKey(key('a', mod), { ...base, offset: 1 }, 'mac')).toBeNull();
    expect(
      resolveOutlineKey(
        key('a', mod),
        { ...base, offset: 0, anchor: 0, focus: 3, hasSelection: true },
        'mac'
      )
    ).toEqual({ type: 'select-from-text' });
    expect(resolveOutlineKey(key('a', mod), { ...base, length: 0 }, 'mac')).toEqual({
      type: 'select-from-text',
    });
    expect(
      resolveOutlineKey(key('a', { ctrlKey: true }), { ...base, length: 0 }, 'mac')
    ).toBeNull();
  });
});

describe('Today LoroText binding', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  function setup(initial: string) {
    const doc = new LoroDoc();
    const outline = openTodayOutline(doc);
    const focus = outline.insertFirst(initial) as { nodeId: never };
    const text = outline.getText(focus.nodeId)!;
    const undo = createTodayPageUndo(doc, { setTimer: () => () => {} });
    const root = document.createElement('div');
    root.contentEditable = 'true';
    document.body.append(root);
    const editor = createEditor({
      namespace: 'today-test',
      nodes: [MentionDecoratorNode],
      onError: (error) => {
        throw error;
      },
    });
    editor.setRootElement(root);
    cleanups.push(registerPlainText(editor), () => root.remove());
    const binding = bindLoroText({ editor, text, undo, isComposing: () => false });
    cleanups.push(binding.dispose);
    return { doc, outline, nodeId: focus.nodeId, text, editor, undo };
  }

  const editorMentions = (editor: ReturnType<typeof setup>['editor']) =>
    editor
      .getEditorState()
      .read(() =>
        $readComposerValue().mentions.map((mention) => [mention.start, mention.kind, mention.value])
      );

  it('shows mentions as chips and deletes exactly the one removed when two sit side by side', () => {
    const { outline, nodeId, text, editor } = setup('x');
    outline.insertMention(nodeId, 1, 0, { kind: 'session', id: 'A' });
    outline.insertMention(nodeId, 2, 0, { kind: 'session', id: 'B' });
    expect(editorMentions(editor)).toEqual([
      [1, 'session', 'A'],
      [2, 'session', 'B'],
    ]);
    editor.update(
      () => {
        $setSelectionOffsets(1, 2);
        const selection = $getSelection();
        if ($isRangeSelection(selection)) selection.removeText();
      },
      { discrete: true }
    );
    expect(readTodayText(text).mentions).toEqual([{ start: 1, kind: 'session', id: 'B' }]);
  });

  it('writes a mention replaced in place, although the text is unchanged', () => {
    const { outline, nodeId, text, editor } = setup('x');
    outline.insertMention(nodeId, 1, 0, { kind: 'session', id: 'A' });
    editor.update(
      () => $writeComposerValue(`x${M}`, [{ start: 1, end: 2, value: 'B', kind: 'session' }]),
      { discrete: true }
    );
    expect(readTodayText(text)).toEqual({
      text: `x${M}`,
      mentions: [{ start: 1, kind: 'session', id: 'B' }],
    });
    expect(editorMentions(editor)).toEqual([[1, 'session', 'B']]);
  });

  it('writes local typing into the node text as one undoable step', () => {
    const { text, editor, undo } = setup('ab');
    editor.update(() => $setSelectionOffsets(2), { discrete: true });
    editor.update(
      () => {
        const selection = $getSelection();
        if ($isRangeSelection(selection)) selection.insertText('c');
      },
      { discrete: true }
    );
    expect(text.toString()).toBe('abc');
    undo.undo();
    expect(text.toString()).toBe('ab');
    expect(editor.getEditorState().read(() => $getRoot().getTextContent())).toBe('ab');
  });

  it('applies a peer’s edit before the caret and keeps the caret on the same character', () => {
    const { doc, text, editor } = setup('hello');
    editor.update(() => $setSelectionOffsets(5), { discrete: true });
    const peer = new LoroDoc();
    peer.import(doc.export({ mode: 'snapshot' }));
    const peerText = peer.getContainerById(text.id) as typeof text;
    peerText.insert(0, '>> ');
    peer.commit();
    doc.import(peer.export({ mode: 'update', from: doc.oplogVersion() }));
    expect(editor.getEditorState().read(() => $getRoot().getTextContent())).toBe('>> hello');
    expect(editor.getEditorState().read(() => $readSelectionOffsets())).toEqual({
      start: 8,
      end: 8,
    });
  });
});

describe('Today session picker', () => {
  it('replaces an `@query` mid-sentence with a mention in place, and one undo brings it back', async () => {
    const { createTodayPageStoreCache } = await import('../src/providers/today-page-store-cache');
    const { TodayEditorController } =
      await import('../src/components/today/editor/today-editor-controller');
    const { getTodayDocId } = await import('@lody/shared');
    const cache = createTodayPageStoreCache({
      releaseDelayMs: 1000,
      idleCap: 2,
      setTimer: () => () => {},
      retryDelayMs: () => 1000,
      repo: {
        openDoc: async () => ({ doc: new LoroDoc(), joinRoom: async () => null }),
        isRegistered: async () => true,
        upsertDocMeta: async () => {},
        unloadDoc: async () => {},
        observeDocs: () => ({ docIds: [], unsubscribe: () => {} }),
      },
    });
    const store = await cache.acquire(getTodayDocId('me', '2026-11-20' as never));
    const controller = new TodayEditorController(cache);
    const root = document.createElement('div');
    root.contentEditable = 'true';
    document.body.append(root);
    controller.startPage(store);
    controller.attachRoot(root);
    controller.editor.update(
      () => {
        const selection = $getSelection();
        if ($isRangeSelection(selection)) selection.insertText('ask @fix later');
      },
      { discrete: true }
    );
    expect(store.getSnapshot().visible.map((n) => n.text)).toEqual(['ask @fix later']);
    // The caret right after `@fix`, mid-sentence.
    controller.editor.update(() => $setSelectionOffsets(8), { discrete: true });
    // While an IME composes (a full-width ＠ typed through it), the menu waits.
    controller.editor.update(() => $setCompositionKey($getRoot().getFirstDescendant()!.getKey()), {
      discrete: true,
    });
    controller.editor.update(() => $getRoot().getFirstDescendant()!.markDirty(), {
      discrete: true,
    });
    expect(controller.getPicker()).toBeNull();
    controller.editor.update(() => $setCompositionKey(null), { discrete: true });
    controller.editor.update(() => $getRoot().getFirstDescendant()!.markDirty(), {
      discrete: true,
    });
    expect(controller.getPicker()).toMatchObject({ query: 'fix', start: 4 });
    controller.pickerItems = [{ kind: 'session', id: 'sess-1' }];
    controller.acceptPicker({ kind: 'session', id: 'sess-1' });
    const [node] = store.getSnapshot().visible;
    expect(node).toMatchObject({
      text: `ask ${M} later`,
      mentions: [{ start: 4, kind: 'session', id: 'sess-1' }],
    });
    store.undo.undo();
    expect(store.getSnapshot().visible[0]).toMatchObject({ text: 'ask @fix later', mentions: [] });
    controller.dispose();
    root.remove();
  });
});

describe('Today @ picker with people', () => {
  it('lists people with avatars beside conversations, and a picked person becomes a chip that opens their Today', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const { TodayEditorController } =
      await import('../src/components/today/editor/today-editor-controller');
    const { TodayEditorContext } =
      await import('../src/components/today/editor/today-editor-context');
    const { TodayMembersContext } = await import('../src/components/today/today-members');
    const { TodaySessionPicker } = await import('../src/components/today/today-mention-picker');
    const { parseTodayPasteText } = await import('@lody/shared');
    const store = createTodayPageStore({
      docId: 'today-u1-2026-11-17',
      doc: new LoroDoc(),
      registered: true,
      join: async () => ({ room: { unsubscribe: () => {} }, synced: Promise.resolve() }),
      register: async () => {},
      setTimer: () => () => {},
      retryDelayMs: () => 1000,
    });
    store.outline.paste({ kind: 'page-start' }, parseTodayPasteText('ask'));
    const cache = {
      peek: () => store,
      acquire: async () => store,
      releaseRef: () => {},
    } as unknown as TodayPageStoreCache;
    const controller = new TodayEditorController(cache);
    const opened: string[] = [];
    controller.onOpenMember = (userId) => opened.push(userId);
    const members = new Map([
      ['u1', { userId: 'u1', name: 'Me' }],
      ['u2', { userId: 'u2', name: 'Alice Wong', image: 'https://example.invalid/a.png' }],
      ['u3', { userId: 'u3', name: 'Bob' }],
    ]);
    const sessions = [
      {
        slug: 's',
        sessionId: 'sess-al' as never,
        title: 'Align the release',
        activityAt: 1,
        projectKey: 'chat' as const,
      },
    ];
    const surface = document.createElement('div');
    document.body.append(surface);
    const root = createRoot(surface);
    await act(async () =>
      root.render(
        withTestI18n(
          createElement(
            TodayEditorContext.Provider,
            { value: controller },
            createElement(
              TodayMembersContext.Provider,
              { value: members },
              createElement(TodayDaySection, {
                cache,
                userId: 'u1',
                date: '2026-11-17' as never,
                today: '2026-11-17' as never,
                isTop: true,
                onEmptyChange: () => {},
              }),
              createElement(TodaySessionPicker, { items: sessions })
            )
          ),
          createTestI18n()
        )
      )
    );
    const id = store.getSnapshot().visible[0]!.id;
    await act(async () => controller.activate(store, id, 'end'));
    await act(async () =>
      controller.editor.update(
        () => {
          $setSelectionOffsets(3);
          const selection = $getSelection();
          if ($isRangeSelection(selection)) selection.insertText(' @al');
        },
        { discrete: true }
      )
    );
    const options = () =>
      [...surface.querySelectorAll<HTMLElement>('[role="option"]')].map((option) => [
        option.dataset.todayPickerKind,
        option.textContent,
      ]);
    expect(options()).toEqual([
      ['member', 'AWAlice Wong'],
      ['session', 'Align the release'],
    ]);
    const tab = (label: string) =>
      [...surface.querySelectorAll<HTMLElement>('[role="tab"]')].find(
        (t) => t.textContent === label
      )!;
    await act(async () => tab('Sessions').click());
    expect(options()).toEqual([['session', 'Align the release']]);
    await act(async () => tab('People').click());
    expect(options()).toEqual([['member', 'AWAlice Wong']]);
    const editable = surface.querySelector<HTMLElement>('[contenteditable="true"]')!;
    await act(async () => {
      window.getSelection()?.removeAllRanges();
      editable.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      );
      await Promise.resolve();
    });
    expect(store.getSnapshot().visible[0]).toMatchObject({
      text: `ask ${M}`,
      mentions: [{ start: 4, kind: 'member', id: 'u2' }],
    });
    await act(async () => controller.deactivate());
    const chip = surface.querySelector<HTMLElement>('[data-today-member="u2"]')!;
    expect(chip.textContent).toBe('AWAlice Wong');
    await act(async () => chip.click());
    expect(opened).toEqual(['u2']);
    // A member who left the workspace keeps the chip, named as unknown.
    members.delete('u2');
    await act(async () => void store.outline.insertMention(id, 0, 0, { kind: 'member', id: 'u2' }));
    expect(surface.querySelector('[data-today-member="u2"]')?.textContent).toBe('Unknown member');
    act(() => root.unmount());
    controller.dispose();
    store.dispose();
    surface.remove();
  });
});

describe('Today LoroText binding under IME', () => {
  it('shows a peer edit made during a composition that ends without change, and later typing lands where typed', async () => {
    const doc = new LoroDoc();
    const outline = openTodayOutline(doc);
    const focus = outline.insertFirst('abc') as { nodeId: never };
    const text = outline.getText(focus.nodeId)!;
    const undo = createTodayPageUndo(doc, { setTimer: () => () => {} });
    const root = document.createElement('div');
    root.contentEditable = 'true';
    document.body.append(root);
    const editor = createEditor({
      namespace: 'today-ime',
      onError: (error) => {
        throw error;
      },
    });
    editor.setRootElement(root);
    const stopPlain = registerPlainText(editor);
    let composing = false;
    const binding = bindLoroText({ editor, text, undo, isComposing: () => composing });
    const peer = new LoroDoc();
    peer.import(doc.export({ mode: 'snapshot' }));
    const peerText = peer.getContainerById(text.id) as typeof text;
    const sync = () => doc.import(peer.export({ mode: 'update', from: doc.oplogVersion() }));

    composing = true;
    peerText.insert(0, 'X');
    peer.commit();
    sync();
    composing = false;
    root.dispatchEvent(new Event('compositionend'));
    await Promise.resolve();
    expect(editor.getEditorState().read(() => $getRoot().getTextContent())).toBe('Xabc');

    peerText.insert(4, 'Y');
    peer.commit();
    sync();
    editor.update(() => $setSelectionOffsets(1), { discrete: true });
    editor.update(
      () => {
        const selection = $getSelection();
        if ($isRangeSelection(selection)) selection.insertText('!');
      },
      { discrete: true }
    );
    expect(text.toString()).toBe('X!abcY');
    binding.dispose();
    stopPlain();
    root.remove();
  });
  it('a composition committed after a peer edit keeps the caret right after the composed text', () => {
    const doc = new LoroDoc();
    const outline = openTodayOutline(doc);
    const focus = outline.insertFirst('abc') as { nodeId: never };
    const text = outline.getText(focus.nodeId)!;
    const undo = createTodayPageUndo(doc, { setTimer: () => () => {} });
    const root = document.createElement('div');
    root.contentEditable = 'true';
    document.body.append(root);
    const editor = createEditor({
      namespace: 'today-ime-commit',
      onError: (error) => {
        throw error;
      },
    });
    editor.setRootElement(root);
    const stopPlain = registerPlainText(editor);
    let composing = false;
    const binding = bindLoroText({ editor, text, undo, isComposing: () => composing });
    const peer = new LoroDoc();
    peer.import(doc.export({ mode: 'snapshot' }));
    const peerText = peer.getContainerById(text.id) as typeof text;

    // The IME composes `Z` after `a` while a peer appends `X`.
    composing = true;
    editor.update(() => $setSelectionOffsets(1), { discrete: true });
    editor.update(
      () => {
        const selection = $getSelection();
        if ($isRangeSelection(selection)) selection.insertText('Z');
      },
      { discrete: true }
    );
    peerText.insert(3, 'X');
    peer.commit();
    doc.import(peer.export({ mode: 'update', from: doc.oplogVersion() }));
    // The composition commits.
    composing = false;
    editor.update(() => $getRoot().getFirstDescendant()?.markDirty(), { discrete: true });
    expect(text.toString()).toBe('aZbcX');
    expect(editor.getEditorState().read(() => $getRoot().getTextContent())).toBe('aZbcX');
    expect(editor.getEditorState().read(() => $readSelectionOffsets())).toEqual({
      start: 2,
      end: 2,
    });
    binding.dispose();
    stopPlain();
    root.remove();
  });
});

describe('Today outline keys read the live caret', () => {
  it('merges on Backspace right after the caret moved to the start, before Lexical saw it', async () => {
    const { createTodayPageStoreCache } = await import('../src/providers/today-page-store-cache');
    const { TodayEditorController } =
      await import('../src/components/today/editor/today-editor-controller');
    const { getTodayDocId, parseTodayPasteText } = await import('@lody/shared');
    const cache = createTodayPageStoreCache({
      releaseDelayMs: 1000,
      idleCap: 2,
      setTimer: () => () => {},
      retryDelayMs: () => 1000,
      repo: {
        openDoc: async () => ({ doc: new LoroDoc(), joinRoom: async () => null }),
        isRegistered: async () => true,
        upsertDocMeta: async () => {},
        unloadDoc: async () => {},
        observeDocs: () => ({ docIds: [], unsubscribe: () => {} }),
      },
    });
    const store = await cache.acquire(getTodayDocId('me', '2026-11-21' as never));
    store.outline.paste({ kind: 'page-start' }, parseTodayPasteText('one\ntwo'));
    const [, second] = store.getSnapshot().visible;
    const controller = new TodayEditorController(cache);
    const root = document.createElement('div');
    root.contentEditable = 'true';
    document.body.append(root);
    controller.activate(store, second!.id, 'end');
    controller.attachRoot(root);
    // The browser moved the caret (Home) but Lexical has not synced it yet.
    const textNode = root.querySelector('span')?.firstChild ?? root.firstChild!;
    window.getSelection()!.collapse(textNode, 0);
    root.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true })
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getSnapshot().visible.map((node) => node.text)).toEqual(['onetwo']);
    controller.dispose();
    root.remove();
  });

  it('keeps text an IME was still composing when a click moves editing to another node', async () => {
    const { createTodayPageStoreCache } = await import('../src/providers/today-page-store-cache');
    const { TodayEditorController } =
      await import('../src/components/today/editor/today-editor-controller');
    const { getTodayDocId, parseTodayPasteText } = await import('@lody/shared');
    const cache = createTodayPageStoreCache({
      releaseDelayMs: 1000,
      idleCap: 2,
      setTimer: () => () => {},
      retryDelayMs: () => 1000,
      repo: {
        openDoc: async () => ({ doc: new LoroDoc(), joinRoom: async () => null }),
        isRegistered: async () => true,
        upsertDocMeta: async () => {},
        unloadDoc: async () => {},
        observeDocs: () => ({ docIds: [], unsubscribe: () => {} }),
      },
    });
    const store = await cache.acquire(getTodayDocId('me', '2026-11-19' as never));
    store.outline.paste({ kind: 'page-start' }, parseTodayPasteText('one\ntwo'));
    const [first, second] = store.getSnapshot().visible;
    const controller = new TodayEditorController(cache);
    const editable = () => {
      const root = document.createElement('div');
      root.contentEditable = 'true';
      document.body.append(root);
      return root;
    };
    const type = (value: string, compose: boolean) =>
      controller.editor.update(
        () => {
          const selection = $getSelection();
          if (!$isRangeSelection(selection)) throw new Error('no caret');
          if (compose) $setCompositionKey(selection.anchor.key);
          selection.insertText(value);
        },
        { discrete: true }
      );
    const rootA = editable();
    controller.activate(store, first!.id, 'end');
    controller.attachRoot(rootA);
    // The preedit is on screen but not yet in the document.
    type('你好', true);
    expect(store.getSnapshot().visible[0]!.text).toBe('one');
    // The click activates the other row: React unmounts this editable and mounts that one.
    controller.activate(store, second!.id, 'end');
    controller.attachRoot(null);
    const rootB = editable();
    controller.attachRoot(rootB);
    type('!', false);
    expect(store.getSnapshot().visible.map((node) => node.text)).toEqual(['one你好', 'two!']);
    store.undo.undo();
    store.undo.undo();
    expect(store.getSnapshot().visible.map((node) => node.text)).toEqual(['one', 'two']);
    controller.dispose();
    rootA.remove();
    rootB.remove();
  });

  it('Enter over a selected range replaces it with the line break', async () => {
    const { createTodayPageStoreCache } = await import('../src/providers/today-page-store-cache');
    const { TodayEditorController } =
      await import('../src/components/today/editor/today-editor-controller');
    const { getTodayDocId, parseTodayPasteText } = await import('@lody/shared');
    const cache = createTodayPageStoreCache({
      releaseDelayMs: 1000,
      idleCap: 2,
      setTimer: () => () => {},
      retryDelayMs: () => 1000,
      repo: {
        openDoc: async () => ({ doc: new LoroDoc(), joinRoom: async () => null }),
        isRegistered: async () => true,
        upsertDocMeta: async () => {},
        unloadDoc: async () => {},
        observeDocs: () => ({ docIds: [], unsubscribe: () => {} }),
      },
    });
    const store = await cache.acquire(getTodayDocId('me', '2026-11-22' as never));
    store.outline.paste({ kind: 'page-start' }, parseTodayPasteText('abcdef'));
    const [only] = store.getSnapshot().visible;
    const controller = new TodayEditorController(cache);
    const root = document.createElement('div');
    root.contentEditable = 'true';
    document.body.append(root);
    controller.activate(store, only!.id, 'end');
    controller.attachRoot(root);
    const textNode = root.querySelector('span')?.firstChild ?? root.firstChild!;
    window.getSelection()!.setBaseAndExtent(textNode, 2, textNode, 4);
    root.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getSnapshot().visible.map((node) => node.text)).toEqual(['ab', 'ef']);
    controller.dispose();
    root.remove();
  });
});

describe('Today Shift+Up/Down while editing', () => {
  const key = (k: string, mods: Partial<KeyboardEventInit> = {}) => ({
    key: k,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    ctrlKey: false,
    isComposing: false,
    keyCode: 0,
    ...mods,
  });
  const caret = (anchor: number, focus: number, length: number, first = true, last = true) => ({
    offset: Math.min(anchor, focus),
    anchor,
    focus,
    length,
    hasSelection: anchor !== focus,
    onFirstLine: first,
    onLastLine: last,
  });

  it('first selects to the node edge, and only a further press selects the node', () => {
    expect(resolveOutlineKey(key('ArrowUp', { shiftKey: true }), caret(4, 4, 9), 'mac')).toEqual({
      type: 'extend-text',
      anchor: 4,
      focus: 0,
    });
    expect(resolveOutlineKey(key('ArrowUp', { shiftKey: true }), caret(4, 0, 9), 'mac')).toEqual({
      type: 'select-from-text',
    });
    expect(resolveOutlineKey(key('ArrowDown', { shiftKey: true }), caret(2, 5, 9), 'mac')).toEqual({
      type: 'extend-text',
      anchor: 2,
      focus: 9,
    });
    expect(resolveOutlineKey(key('ArrowDown', { shiftKey: true }), caret(0, 0, 0), 'mac')).toEqual({
      type: 'select-from-text',
    });
  });

  it('leaves Shift+arrows inside a node to the browser away from its first/last line', () => {
    expect(
      resolveOutlineKey(key('ArrowUp', { shiftKey: true }), caret(20, 20, 40, false, false), 'mac')
    ).toBeNull();
    expect(
      resolveOutlineKey(
        key('ArrowUp', { shiftKey: true, isComposing: true }),
        caret(4, 0, 9),
        'mac'
      )
    ).toBeNull();
  });

  it('keeps Mod+Shift for moving nodes and gives Option+Shift back to the Mac', () => {
    expect(
      resolveOutlineKey(key('ArrowUp', { shiftKey: true, metaKey: true }), caret(0, 0, 3), 'mac')
    ).toEqual({ type: 'move-up' });
    expect(
      resolveOutlineKey(key('ArrowUp', { shiftKey: true, altKey: true }), caret(0, 0, 3), 'mac')
    ).toBeNull();
    expect(
      resolveOutlineKey(key('ArrowUp', { shiftKey: true, altKey: true }), caret(0, 0, 3), 'other')
    ).toEqual({ type: 'move-up' });
  });

  it('Esc after a Shift+Up selection returns to the text selection it came from', async () => {
    const { createTodayPageStoreCache } = await import('../src/providers/today-page-store-cache');
    const { TodayEditorController } =
      await import('../src/components/today/editor/today-editor-controller');
    const { getTodayDocId, parseTodayPasteText } = await import('@lody/shared');
    const cache = createTodayPageStoreCache({
      releaseDelayMs: 1000,
      idleCap: 2,
      setTimer: () => () => {},
      retryDelayMs: () => 1000,
      repo: {
        openDoc: async () => ({ doc: new LoroDoc(), joinRoom: async () => null }),
        isRegistered: async () => true,
        upsertDocMeta: async () => {},
        unloadDoc: async () => {},
        observeDocs: () => ({ docIds: [], unsubscribe: () => {} }),
      },
    });
    const store = await cache.acquire(getTodayDocId('me', '2026-11-22' as never));
    store.outline.paste({ kind: 'page-start' }, parseTodayPasteText('one\nhello'));
    const [, second] = store.getSnapshot().visible;
    const controller = new TodayEditorController(cache);
    const root = document.createElement('div');
    root.contentEditable = 'true';
    document.body.append(root);
    controller.activate(store, second!.id, 'end');
    controller.attachRoot(root);
    const textNode = () => root.querySelector('span')?.firstChild ?? root.firstChild!;
    const press = async () => {
      root.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowUp',
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        })
      );
      await Promise.resolve();
      await Promise.resolve();
    };
    window.getSelection()!.setBaseAndExtent(textNode(), 3, textNode(), 1);
    await press();
    expect(controller.editor.read(() => $readSelectionOffsets())).toEqual({ start: 0, end: 3 });
    expect(controller.getBlockSelection()).toBeNull();
    window.getSelection()!.setBaseAndExtent(textNode(), 3, textNode(), 0);
    await press();
    expect(controller.getBlockSelection()?.ids).toEqual([second!.id]);
    controller.onBlockKey(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(controller.getBlockSelection()).toBeNull();
    expect(controller.isActive(store, second!.id)).toBe(true);
    controller.attachRoot(root);
    expect(controller.editor.read(() => $readSelectionOffsets())).toEqual({ start: 0, end: 3 });
    controller.dispose();
    root.remove();
  });
});

describe('Today @ trigger', () => {
  it('opens at a line start or after a space or mention, never inside a word or across lines', async () => {
    const { findPickerTrigger } =
      await import('../src/components/today/editor/today-editor-controller');
    expect(findPickerTrigger('@fi', 3)).toEqual({ start: 0, query: 'fi' });
    expect(findPickerTrigger('see ＠fix the bug', 16)).toEqual({ start: 4, query: 'fix the bug' });
    expect(findPickerTrigger(`${M}@x`, 3)).toEqual({ start: 1, query: 'x' });
    expect(findPickerTrigger('mail a@b', 8)).toBeNull();
    expect(findPickerTrigger('@a\nb', 4)).toBeNull();
    expect(findPickerTrigger('@fix later', 4)).toEqual({ start: 0, query: 'fix' });
  });
});

describe('Today mention keys', () => {
  const key = (k: string, mods: Partial<KeyboardEventInit> = {}) => ({
    key: k,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    ctrlKey: false,
    isComposing: false,
    keyCode: 0,
    ...mods,
  });
  const at = (anchor: number, focus = anchor) => ({ anchor, focus });

  it('← and Backspace after a mention select it first; ← again moves before it', () => {
    expect(resolveMentionKey(key('ArrowLeft'), at(3), [2])).toEqual({
      type: 'select',
      anchor: 3,
      focus: 2,
    });
    expect(resolveMentionKey(key('Backspace'), at(3), [2])).toEqual({
      type: 'select',
      anchor: 3,
      focus: 2,
    });
    expect(resolveMentionKey(key('ArrowLeft'), at(3, 2), [2])).toEqual({
      type: 'collapse',
      offset: 2,
    });
    // A selected mention is deleted by the editor itself.
    expect(resolveMentionKey(key('Backspace'), at(3, 2), [2])).toBeNull();
    expect(resolveMentionKey(key('ArrowLeft'), at(4), [2])).toBeNull();
  });

  it('→ and Delete before a mention are symmetric', () => {
    expect(resolveMentionKey(key('ArrowRight'), at(2), [2])).toEqual({
      type: 'select',
      anchor: 2,
      focus: 3,
    });
    expect(resolveMentionKey(key('Delete'), at(2), [2])).toEqual({
      type: 'select',
      anchor: 2,
      focus: 3,
    });
    expect(resolveMentionKey(key('ArrowRight'), at(2, 3), [2])).toEqual({
      type: 'collapse',
      offset: 3,
    });
  });

  it('leaves word deletion, Shift extension and IME to the editor; Enter opens a selected mention', () => {
    expect(resolveMentionKey(key('Backspace', { altKey: true }), at(3), [2])).toBeNull();
    expect(resolveMentionKey(key('Backspace', { metaKey: true }), at(3), [2])).toBeNull();
    expect(resolveMentionKey(key('ArrowLeft', { shiftKey: true }), at(3), [2])).toBeNull();
    expect(resolveMentionKey(key('ArrowLeft', { keyCode: 229 }), at(3), [2])).toBeNull();
    expect(resolveMentionKey(key('Enter'), at(2, 3), [2])).toEqual({ type: 'open', start: 2 });
    expect(resolveMentionKey(key('Enter', { altKey: true }), at(3, 2), [2])).toEqual({
      type: 'menu',
      start: 2,
    });
    expect(resolveMentionKey(key('Enter'), at(3), [2])).toBeNull();
  });
});

describe('Today editor around mentions', () => {
  async function mount(lines: string) {
    const { createTodayPageStoreCache } = await import('../src/providers/today-page-store-cache');
    const { TodayEditorController } =
      await import('../src/components/today/editor/today-editor-controller');
    const { getTodayDocId, parseTodayPasteText } = await import('@lody/shared');
    const cache = createTodayPageStoreCache({
      releaseDelayMs: 1000,
      idleCap: 2,
      setTimer: () => () => {},
      retryDelayMs: () => 1000,
      repo: {
        openDoc: async () => ({ doc: new LoroDoc(), joinRoom: async () => null }),
        isRegistered: async () => true,
        upsertDocMeta: async () => {},
        unloadDoc: async () => {},
        observeDocs: () => ({ docIds: [], unsubscribe: () => {} }),
      },
    });
    const store = await cache.acquire(getTodayDocId('me', '2026-11-23' as never));
    store.outline.paste({ kind: 'page-start' }, parseTodayPasteText(lines));
    const [node] = store.getSnapshot().visible;
    const controller = new TodayEditorController(cache);
    const root = document.createElement('div');
    root.contentEditable = 'true';
    document.body.append(root);
    const opened: string[] = [];
    controller.onOpenSession = (sessionId) => opened.push(sessionId);
    const press = async (k: string) => {
      // jsdom does not mirror Lexical's selection into the DOM as a browser
      // does; without a DOM selection the controller reads Lexical's.
      window.getSelection()?.removeAllRanges();
      root.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
    };
    const selection = () => controller.editor.read(() => $readSelectionOffsets());
    const done = () => {
      controller.dispose();
      root.remove();
    };
    return { store, nodeId: node!.id, controller, root, press, selection, opened, done };
  }

  it('walks past a mention in two steps each way, and Enter on it opens the conversation', async () => {
    const ctx = await mount('ab');
    ctx.store.outline.insertMention(ctx.nodeId, 1, 0, { kind: 'session', id: 's1' });
    ctx.controller.activate(ctx.store, ctx.nodeId, 2);
    ctx.controller.attachRoot(ctx.root);
    await ctx.press('ArrowLeft');
    expect(ctx.selection()).toEqual({ start: 1, end: 2 });
    await ctx.press('Enter');
    expect(ctx.opened).toEqual(['s1']);
    expect(ctx.store.getSnapshot().visible).toHaveLength(1);
    await ctx.press('ArrowLeft');
    expect(ctx.selection()).toEqual({ start: 1, end: 1 });
    await ctx.press('ArrowRight');
    expect(ctx.selection()).toEqual({ start: 1, end: 2 });
    await ctx.press('ArrowRight');
    expect(ctx.selection()).toEqual({ start: 2, end: 2 });
    ctx.done();
  });

  it('a mention dragged out while editing carries no text drag of the editor', async () => {
    const ctx = await mount('ab');
    ctx.store.outline.insertMention(ctx.nodeId, 1, 0, { kind: 'session', id: 's1' });
    ctx.controller.activate(ctx.store, ctx.nodeId, 2);
    ctx.controller.attachRoot(ctx.root);
    // A ranged selection is what the editor would otherwise mark as its drag source.
    await ctx.press('ArrowLeft');
    expect(ctx.selection()).toEqual({ start: 1, end: 2 });
    const dragStart = (target: Element) => {
      const transfer = createSessionMentionTransfer();
      const event = new Event('dragstart', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', { value: transfer });
      target.dispatchEvent(event);
      return transfer.types;
    };
    const chip = document.createElement('span');
    chip.setAttribute('data-today-mention', '');
    ctx.root.querySelector('[data-lexical-decorator]')!.append(chip);
    expect(dragStart(chip)).not.toContain('application/x-lexical-drag');
    // Dragging the selected text itself stays the editor's own drag.
    expect(dragStart(ctx.root.querySelector('[data-lexical-text]') ?? ctx.root)).toContain(
      'application/x-lexical-drag'
    );
    ctx.done();
  });

  it('Backspace after a mention selects it, and only a second Backspace deletes it', async () => {
    const ctx = await mount('ab');
    ctx.store.outline.insertMention(ctx.nodeId, 1, 0, { kind: 'session', id: 's1' });
    ctx.controller.activate(ctx.store, ctx.nodeId, 2);
    ctx.controller.attachRoot(ctx.root);
    await ctx.press('Backspace');
    expect(ctx.store.outline.getNode(ctx.nodeId)?.mentions).toHaveLength(1);
    expect(ctx.selection()).toEqual({ start: 1, end: 2 });
    await ctx.press('Backspace');
    expect(ctx.store.outline.getNode(ctx.nodeId)).toMatchObject({ text: 'ab', mentions: [] });
    ctx.done();
  });
});

describe('Today mention drag-out', () => {
  afterEach(() => clearSessionMentionDrag());

  async function setup() {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const { createTodayPageStoreCache } = await import('../src/providers/today-page-store-cache');
    const { TodayEditorController } =
      await import('../src/components/today/editor/today-editor-controller');
    const { getTodayDocId, parseTodayPasteText } = await import('@lody/shared');
    const cache = createTodayPageStoreCache({
      releaseDelayMs: 1000,
      idleCap: 2,
      setTimer: () => () => {},
      retryDelayMs: () => 1000,
      repo: {
        openDoc: async () => ({ doc: new LoroDoc(), joinRoom: async () => null }),
        isRegistered: async () => true,
        upsertDocMeta: async () => {},
        unloadDoc: async () => {},
        observeDocs: () => ({ docIds: [], unsubscribe: () => {} }),
      },
    });
    const date = '2026-11-20' as never;
    const store = await cache.acquire(getTodayDocId('u1', date));
    store.outline.paste({ kind: 'page-start' }, parseTodayPasteText('ask \nlater'));
    const [first] = store.getSnapshot().visible;
    store.outline.insertMention(first!.id, 4, 0, { kind: 'session', id: 's1' });
    store.outline.insertMention(first!.id, 5, 0, { kind: 'session', id: 's9' });
    const controller = new TodayEditorController(cache);
    const opened: string[] = [];
    const menus: string[] = [];
    controller.onOpenSession = (sessionId) => opened.push(sessionId);
    controller.onMentionMenu = (sessionId) => menus.push(sessionId);
    const jotai = createStore();
    jotai.set(sessionMetaCacheAtom, {
      [getSessionRoomId('s1')]: { title: 'Fix login' } as never,
    });
    // Metadata has settled: `s9` is a deleted conversation.
    jotai.set(docMetaCacheReadyAtom, true);
    const dropped: string[] = [];
    const layer = (testId: string, excludeSessionId: string) =>
      createElement(
        'div',
        { 'data-testid': testId },
        createElement(SessionMentionDropLayer, {
          enabled: true,
          excludeSessionId,
          onDropSessionId: (sessionId: string) => dropped.push(sessionId),
          children: createElement('div', null, 'conversation'),
        })
      );
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    await act(async () =>
      root.render(
        withTestI18n(
          createElement(
            Provider,
            { store: jotai },
            createElement(
              TodayEditorContext.Provider,
              { value: controller },
              createElement(TodayOutlineSurface, {
                controller,
                children: createElement(TodayDaySection, {
                  cache,
                  userId: 'u1',
                  date,
                  today: date,
                  isTop: true,
                  onEmptyChange: () => {},
                }),
              }),
              layer('other-conversation', 'sess_open'),
              layer('same-conversation', 's1')
            )
          ),
          createTestI18n()
        )
      )
    );
    const transfer = () => Object.assign(createSessionMentionTransfer(), { dropEffect: 'none' });
    const fire = (target: EventTarget, type: string, dataTransfer: ReturnType<typeof transfer>) => {
      const event = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX: 0,
        clientY: 0,
      });
      Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
      act(() => void target.dispatchEvent(event));
      return event;
    };
    const overlay = (testId: string) =>
      container.querySelector(
        `[data-testid="${testId}"] [data-testid="conversation-drop-overlay"]`
      ) !== null;
    const row = () => container.querySelector('[data-today-node]')!;
    const mentions = () =>
      store.getSnapshot().visible.flatMap((node) => node.mentions.map((mention) => mention.id));
    const done = () => {
      act(() => root.unmount());
      container.remove();
      controller.dispose();
    };
    return {
      container,
      controller,
      dropped,
      opened,
      menus,
      transfer,
      fire,
      overlay,
      row,
      mentions,
      done,
    };
  }

  it('drags a mention to a conversation like a sidebar row, and Today never takes it back', async () => {
    const ctx = await setup();
    const chip = ctx.container.querySelector('[data-today-session="s1"]')!;
    expect(chip.getAttribute('draggable')).toBe('true');
    const dragged = ctx.transfer();
    ctx.fire(chip, 'dragstart', dragged);
    expect(dragged.getData(SESSION_MENTION_DRAG_TYPE)).toBe('s1');
    expect(dragged.getData('text/plain')).toBe('Fix login');
    // Picked up: other conversations light up at once; the conversation itself does not.
    expect(ctx.overlay('other-conversation')).toBe(true);
    expect(ctx.overlay('same-conversation')).toBe(false);

    // Over Today, its own mention draws no line, is refused, and never reaches the editor.
    const over = ctx.fire(ctx.row(), 'dragover', dragged);
    expect(over.defaultPrevented).toBe(true);
    expect(dragged.dropEffect).toBe('none');
    expect(ctx.controller.getDropIndicator()).toBeNull();
    const drop = ctx.fire(ctx.row(), 'drop', dragged);
    expect(drop.defaultPrevented).toBe(true);
    expect(ctx.mentions()).toEqual(['s1', 's9']);

    ctx.fire(window, 'dragend', dragged);
    expect(ctx.overlay('other-conversation')).toBe(false);

    // The same place takes a conversation dragged from the sidebar.
    const fromSidebar = ctx.transfer();
    act(() => startSessionMentionDrag({ dataTransfer: fromSidebar }, { sessionId: 's2' }));
    ctx.fire(ctx.row(), 'dragover', fromSidebar);
    expect(fromSidebar.dropEffect).toBe('copy');
    ctx.fire(ctx.row(), 'drop', fromSidebar);
    expect(ctx.mentions()).toContain('s2');
    ctx.done();
  });

  it('keeps the status icon and title clicks, and a deleted conversation does not drag', async () => {
    const ctx = await setup();
    const chip = ctx.container.querySelector('[data-today-session="s1"]')!;
    const status = chip.querySelector('[data-today-mention-status]')!;
    act(
      () => void status.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }))
    );
    const fromStatus = ctx.fire(chip, 'dragstart', ctx.transfer());
    expect(fromStatus.defaultPrevented).toBe(true);
    expect(getInFlightSessionMentionDragId()).toBeNull();
    act(() => (status as HTMLElement).click());
    expect(ctx.menus).toEqual(['s1']);
    act(() => (chip.querySelector('[role="button"]') as HTMLElement).click());
    expect(ctx.opened).toEqual(['s1']);
    // A press on the title arms the drag again.
    act(
      () => void chip.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }))
    );
    expect(ctx.fire(chip, 'dragstart', ctx.transfer()).defaultPrevented).toBe(false);
    expect(getInFlightSessionMentionDragId()).toBe('s1');

    const missing = ctx.container.querySelector('[data-today-session="s9"]')!;
    expect(missing.textContent).toBe('Session deleted / No access');
    expect(missing.hasAttribute('draggable')).toBe(false);
    ctx.done();
  });
});

describe('Today day section opening', () => {
  it('reports a day found empty after syncing, and reports it again once it holds content', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const date = '2026-11-19' as never;
    const store = createTodayPageStore({
      docId: 'today-u1-2026-11-19',
      doc: new LoroDoc(),
      registered: true,
      join: async () => ({ room: { unsubscribe: () => {} }, synced: Promise.resolve() }),
      register: async () => {},
      setTimer: () => () => {},
      retryDelayMs: () => 1000,
    });
    const cache = {
      peek: () => store,
      acquire: async () => store,
      releaseRef: () => {},
    } as unknown as TodayPageStoreCache;
    const reports: Array<[string, boolean]> = [];
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    await act(async () =>
      root.render(
        withTestI18n(
          createElement(TodayDaySection, {
            cache,
            userId: 'u1',
            date,
            today: '2026-11-20' as never,
            isTop: false,
            onEmptyChange: (day: string, empty: boolean) => reports.push([day, empty]),
          }),
          createTestI18n()
        )
      )
    );
    expect(reports).toEqual([['2026-11-19', true]]);
    await act(async () => void store.outline.insertFirst('written later'));
    expect(reports.at(-1)).toEqual(['2026-11-19', false]);
    act(() => root.unmount());
    container.remove();
    store.dispose();
  });

  it('shows a failed open with Retry, and Retry opens the day', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const date = '2026-11-20' as never;
    let failNext = true;
    const store = createTodayPageStore({
      docId: 'today-u1-2026-11-20',
      doc: new LoroDoc(),
      registered: false,
      join: async () => null,
      register: async () => {},
      setTimer: () => () => {},
      retryDelayMs: () => 1000,
    });
    store.outline.insertFirst('opened');
    const cache = {
      peek: () => undefined,
      acquire: async () => {
        if (failNext) {
          failNext = false;
          throw new Error('storage unavailable');
        }
        return store;
      },
      releaseRef: () => {},
    } as unknown as TodayPageStoreCache;
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const i18n = createTestI18n();
    await act(async () =>
      root.render(
        withTestI18n(
          createElement(TodayDaySection, {
            cache,
            userId: 'u1',
            date,
            today: date,
            isTop: true,
            onEmptyChange: () => {},
          }),
          i18n
        )
      )
    );
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Couldn't open this day.");
    await act(async () => alert!.querySelector('button')!.click());
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain('opened');
    act(() => root.unmount());
    container.remove();
    store.dispose();
  });

  it('drops and unregisters a day when it leaves the viewport so an evicted store cannot take drops or mask reopen failure', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const { createTodayPageStoreCache } = await import('../src/providers/today-page-store-cache');
    const { TodayEditorController } =
      await import('../src/components/today/editor/today-editor-controller');

    let observerCallback: IntersectionObserverCallback | undefined;
    const previousObserver = globalThis.IntersectionObserver;
    class FakeIntersectionObserver {
      constructor(callback: IntersectionObserverCallback) {
        observerCallback = callback;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
      readonly root = null;
      readonly rootMargin = '';
      readonly thresholds = [];
    }
    globalThis.IntersectionObserver =
      FakeIntersectionObserver as unknown as typeof IntersectionObserver;

    const date = '2026-11-19' as never;
    const firstDoc = new LoroDoc();
    openTodayOutline(firstDoc).insertFirst('first version');
    const reopenedDoc = new LoroDoc();
    openTodayOutline(reopenedDoc).insertFirst('reopened version');

    let openCount = 0;
    let rejectReopen: ((error: Error) => void) | null = null;
    const unloaded: string[] = [];
    const cache = createTodayPageStoreCache({
      repo: {
        openDoc: async () => {
          openCount += 1;
          if (openCount === 1) {
            return { doc: firstDoc, joinRoom: async () => null };
          }
          if (openCount === 2) {
            await new Promise<void>((_, reject) => {
              rejectReopen = reject;
            });
          }
          return { doc: reopenedDoc, joinRoom: async () => null };
        },
        isRegistered: async () => false,
        upsertDocMeta: async () => {},
        unloadDoc: async (id) => {
          unloaded.push(id);
        },
        observeDocs: () => ({ docIds: [], unsubscribe: () => {} }),
      },
      releaseDelayMs: 60_000,
      idleCap: 10,
      setTimer: () => () => {},
      retryDelayMs: () => 1000,
    });

    const controller = new TodayEditorController(cache);
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const i18n = createTestI18n();
    const setIntersecting = (isIntersecting: boolean) =>
      act(async () => {
        observerCallback?.(
          [{ isIntersecting } as IntersectionObserverEntry],
          {} as IntersectionObserver
        );
      });

    try {
      await act(async () =>
        root.render(
          withTestI18n(
            createElement(
              TodayEditorContext.Provider,
              { value: controller },
              createElement(TodayDaySection, {
                cache,
                userId: 'u1',
                date,
                today: '2026-11-20' as never,
                isTop: false,
                onEmptyChange: () => {},
              })
            ),
            i18n
          )
        )
      );
      expect(container.textContent).not.toContain('first version');

      await setIntersecting(true);
      expect(container.textContent).toContain('first version');
      expect((controller as unknown as { days: Map<string, unknown> }).days.has(date)).toBe(true);

      await setIntersecting(false);
      expect(container.textContent).not.toContain('first version');
      expect((controller as unknown as { days: Map<string, unknown> }).days.has(date)).toBe(false);

      await cache.releaseIdle();
      expect(unloaded).toEqual(['today-u1-2026-11-19']);

      await setIntersecting(true);
      expect(container.textContent).not.toContain('first version');
      expect((controller as unknown as { days: Map<string, unknown> }).days.has(date)).toBe(false);

      await act(async () => {
        rejectReopen?.(new Error('storage offline'));
      });
      const alert = container.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain("Couldn't open this day.");
      expect(container.textContent).not.toContain('first version');
      expect((controller as unknown as { days: Map<string, unknown> }).days.has(date)).toBe(false);

      await act(async () => alert!.querySelector('button')!.click());
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(container.textContent).toContain('reopened version');
      expect((controller as unknown as { days: Map<string, unknown> }).days.has(date)).toBe(true);
    } finally {
      act(() => root.unmount());
      controller.dispose();
      await cache.disposeAll();
      container.remove();
      globalThis.IntersectionObserver = previousObserver;
    }
  });
});

async function renderTodayDay(lines: string) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const { TodayEditorController } =
    await import('../src/components/today/editor/today-editor-controller');
  const { TodayEditorContext } =
    await import('../src/components/today/editor/today-editor-context');
  const { TodaySelectionBar } = await import('../src/components/today/today-selection-bar');
  const { parseTodayPasteText } = await import('@lody/shared');
  const store = createTodayPageStore({
    docId: 'today-u1-2026-11-18',
    doc: new LoroDoc(),
    registered: true,
    join: async () => ({ room: { unsubscribe: () => {} }, synced: Promise.resolve() }),
    register: async () => {},
    setTimer: () => () => {},
    retryDelayMs: () => 1000,
  });
  store.outline.paste({ kind: 'page-start' }, parseTodayPasteText(lines));
  const cache = {
    peek: () => store,
    acquire: async () => store,
    releaseRef: () => {},
  } as unknown as TodayPageStoreCache;
  const controller = new TodayEditorController(cache);
  const surface = document.createElement('div');
  surface.tabIndex = -1;
  document.body.append(surface);
  controller.attachSurface(surface);
  const converted: string[] = [];
  const root = createRoot(surface);
  await act(async () =>
    root.render(
      withTestI18n(
        createElement(
          TodayEditorContext.Provider,
          { value: controller },
          createElement(TodayDaySection, {
            cache,
            userId: 'u1',
            date: '2026-11-18' as never,
            today: '2026-11-18' as never,
            isTop: true,
            onEmptyChange: () => {},
          }),
          createElement(TodaySelectionBar, {
            onConvert: (_store: unknown, nodeId: string) => converted.push(nodeId),
          })
        ),
        createTestI18n()
      )
    )
  );
  const rows = () => store.getSnapshot().visible.map((node) => [node.text, node.todo]);
  const row = (index: number) => surface.querySelectorAll<HTMLElement>('[data-today-node]')[index]!;
  const bar = () => surface.querySelector<HTMLElement>('[role="toolbar"]');
  const barButton = (label: string) =>
    [...(bar()?.querySelectorAll('button') ?? [])].find(
      (button) => button.getAttribute('aria-label') === label || button.textContent === label
    )!;
  const click = (element: Element) =>
    act(async () => {
      element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
  const done = () => {
    act(() => root.unmount());
    controller.dispose();
    store.dispose();
    surface.remove();
  };
  return { store, controller, surface, rows, row, bar, barButton, click, converted, done };
}

describe('Today to-dos and the selection bar', () => {
  const render = renderTodayDay;

  const pointer = (type: string, init: MouseEventInit = {}) => {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init });
    return event;
  };

  it('a bullet click selects the node and offers its actions; the bar turns it into a to-do, marks it done, and back', async () => {
    const ctx = await render('write the spec\nb');
    expect(ctx.bar()).toBeNull();
    const bullet = ctx.row(0).querySelector('[data-today-bullet]')!;
    await act(async () => {
      bullet.dispatchEvent(pointer('pointerdown', { clientX: 5, clientY: 5 }));
      window.dispatchEvent(pointer('pointerup', { clientX: 5, clientY: 5 }));
    });
    expect(ctx.row(0).getAttribute('aria-selected')).toBe('true');
    expect(ctx.bar()).not.toBeNull();
    await ctx.click(ctx.barButton('Turn into to-do'));
    expect(ctx.rows()[0]).toEqual(['write the spec', 'todo']);
    expect(ctx.row(0).querySelector('[data-today-bullet]')).toBeNull();
    expect(ctx.row(0).querySelector('[role="checkbox"]')?.getAttribute('aria-checked')).toBe(
      'false'
    );
    await ctx.click(ctx.barButton('Mark as done'));
    expect(ctx.row(0).querySelector('[data-today-bullet]')).toBeNull();
    expect(ctx.row(0).querySelector('[role="checkbox"]')?.getAttribute('aria-checked')).toBe(
      'true'
    );
    await ctx.click(ctx.barButton('Back to plain text'));
    expect(ctx.rows()[0]).toEqual(['write the spec', undefined]);
    expect(ctx.row(0).querySelector('[role="checkbox"]')).toBeNull();
    expect(ctx.row(0).querySelector('[data-today-bullet]')).not.toBeNull();
    await ctx.click(ctx.barButton('Convert to task'));
    expect(ctx.converted).toEqual([ctx.store.getSnapshot().visible[0]!.id]);
    await ctx.click(ctx.barButton('Delete'));
    expect(ctx.rows()).toEqual([['b', undefined]]);
    expect(ctx.bar()).toBeNull();
    ctx.done();
  });

  it('waits for a drag-selection to be released, then acts on every selected row', async () => {
    const ctx = await render('a\n- [ ] b\nc');
    const ids = ctx.store.getSnapshot().visible.map((node) => node.id);
    const text = ctx.row(0).lastElementChild as HTMLElement;
    await act(async () => {
      ctx.controller.pointerDown(ctx.store, ids[0]!, text, {
        clientX: 0,
        clientY: 0,
        shiftKey: false,
      });
      ctx.controller.selectBlocks(ctx.store, [ids[0]!, ids[1]!]);
    });
    expect(ctx.bar()).toBeNull();
    await act(async () => {
      window.dispatchEvent(pointer('pointerup'));
    });
    expect(ctx.bar()).not.toBeNull();
    expect(ctx.barButton('Convert to task').disabled).toBe(true);
    const mod = navigator.platform.includes('Mac') ? { metaKey: true } : { ctrlKey: true };
    await act(async () => {
      ctx.controller.onBlockKey(new KeyboardEvent('keydown', { key: 'Enter', ...mod }));
    });
    expect(ctx.rows()).toEqual([
      ['a', 'todo'],
      ['b', 'done'],
      ['c', undefined],
    ]);
    ctx.done();
  });

  it('the checkbox swaps to-do and done, and an empty line hides its dot until edited', async () => {
    const ctx = await render('- [ ] a');
    await ctx.click(ctx.row(0).querySelector('[role="checkbox"]')!);
    expect(ctx.rows()).toEqual([['a', 'done']]);
    await ctx.click(ctx.row(0).querySelector('[role="checkbox"]')!);
    expect(ctx.rows()).toEqual([['a', 'todo']]);
    const id = ctx.store.getSnapshot().visible[0]!.id;
    await act(async () => void ctx.store.outline.split(id, 1));
    const empty = ctx.store.getSnapshot().visible[1]!.id;
    const quiet = () => ctx.row(1).querySelector('[data-today-dot="quiet"]');
    expect(quiet()).toBeNull();
    await act(async () => void ctx.store.outline.enterOnEmpty(empty));
    expect(quiet()).not.toBeNull();
    await act(async () => ctx.controller.activate(ctx.store, empty, 'end'));
    expect(quiet()).toBeNull();
    ctx.done();
  });

  it('replaces the bullet with a single checkbox on desktop to-dos while keeping selection-bar anchoring, context menu, and drag-to-reorder', async () => {
    const ctx = await render('- [ ] first task\nplain note');
    const [firstId, secondId] = ctx.store.getSnapshot().visible.map((node) => node.id);
    const todoRow = ctx.row(0);
    const plainRow = ctx.row(1);
    const checkbox = todoRow.querySelector<HTMLElement>('[role="checkbox"]')!;
    expect(todoRow.querySelector('[data-today-bullet]')).toBeNull();
    expect(checkbox).not.toBeNull();
    expect(plainRow.querySelector('[data-today-bullet]')).not.toBeNull();
    expect(plainRow.querySelector('[role="checkbox"]')).toBeNull();

    // Selection bar anchors to the checkbox rather than falling back to the outer row edge.
    ctx.surface.getBoundingClientRect = () => new DOMRect(0, 0, 500, 400);
    todoRow.getBoundingClientRect = () => new DOMRect(40, 100, 400, 28);
    plainRow.getBoundingClientRect = () => new DOMRect(40, 128, 400, 28);
    checkbox.getBoundingClientRect = () => new DOMRect(52, 100, 16, 28);
    await act(async () => ctx.controller.selectBlocks(ctx.store, [firstId!]));
    expect(ctx.bar()?.style.left).toBe('52px');

    // Right-clicking the checkbox opens the node menu at the pointer coordinates.
    const menus: Array<[string, unknown]> = [];
    ctx.controller.onNodeMenu = (_store, nodeId, anchor) => menus.push([nodeId, anchor]);
    await act(async () => {
      checkbox.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: 60,
          clientY: 112,
        })
      );
    });
    expect(menus).toEqual([[firstId!, { x: 60, y: 112 }]]);

    // A non-drag pointer click on the checkbox toggles done without zooming or block-selecting.
    const zoomed: string[] = [];
    ctx.controller.onZoom = (_store, nodeId) => zoomed.push(nodeId);
    await act(async () => ctx.controller.clearBlockSelection());
    await act(async () => {
      checkbox.dispatchEvent(pointer('pointerdown', { clientX: 56, clientY: 112, buttons: 1 }));
      window.dispatchEvent(pointer('pointerup', { clientX: 56, clientY: 112, buttons: 0 }));
      checkbox.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(ctx.store.outline.getNode(firstId!)?.todo).toBe('done');
    expect(zoomed).toEqual([]);
    expect(ctx.controller.getBlockSelection()).toBeNull();
    await ctx.click(checkbox);
    expect(ctx.store.outline.getNode(firstId!)?.todo).toBe('todo');

    // Dragging the checkbox past the threshold reorders the to-do without toggling its checked state.
    const day = ctx.surface.querySelector<HTMLElement>('[data-today-date]')!;
    day.getBoundingClientRect = () => new DOMRect(0, 80, 500, 200);
    const prevElementsFromPoint = document.elementsFromPoint;
    document.elementsFromPoint = () => [plainRow, day];
    try {
      await act(async () => {
        checkbox.dispatchEvent(pointer('pointerdown', { clientX: 56, clientY: 112, buttons: 1 }));
        window.dispatchEvent(pointer('pointermove', { clientX: 56, clientY: 150, buttons: 1 }));
        window.dispatchEvent(pointer('pointerup', { clientX: 56, clientY: 150, buttons: 0 }));
        checkbox.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      });
    } finally {
      document.elementsFromPoint = prevElementsFromPoint;
    }
    expect(ctx.store.getSnapshot().visible.map((node) => node.id)).toEqual([secondId, firstId]);
    expect(ctx.store.outline.getNode(firstId!)?.todo).toBe('todo');
    ctx.done();
  });

  it('Mod+Enter while editing cycles the node, which stays in editing', async () => {
    const ctx = await render('abc');
    const id = ctx.store.getSnapshot().visible[0]!.id;
    await act(async () => ctx.controller.activate(ctx.store, id, 1));
    const editable = ctx.row(0).querySelector<HTMLElement>('[contenteditable]')!;
    const mod = navigator.platform.includes('Mac') ? { metaKey: true } : { ctrlKey: true };
    const press = () =>
      act(async () => {
        window.getSelection()?.removeAllRanges();
        editable.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...mod })
        );
        await Promise.resolve();
        await Promise.resolve();
      });
    await press();
    expect(ctx.rows()).toEqual([['abc', 'todo']]);
    await press();
    expect(ctx.rows()).toEqual([['abc', 'done']]);
    expect(ctx.controller.isActive(ctx.store, id)).toBe(true);
    await press();
    expect(ctx.rows()).toEqual([['abc', undefined]]);
    ctx.done();
  });

  it('Backspace at the start of a to-do or done node makes it plain text before merging', async () => {
    const ctx = await render('a\n- [x] b\n- [ ] c');
    const [, done, todo] = ctx.store.getSnapshot().visible.map((node) => node.id);
    const backspace = async (id: string) => {
      await act(async () => ctx.controller.activate(ctx.store, id, 0));
      await act(async () => {
        const editable = ctx.surface.querySelector<HTMLElement>('[contenteditable]')!;
        window.getSelection()?.removeAllRanges();
        editable.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true })
        );
        await Promise.resolve();
        await Promise.resolve();
      });
    };
    await backspace(done!);
    expect(ctx.rows()).toEqual([
      ['a', undefined],
      ['b', undefined],
      ['c', 'todo'],
    ]);
    expect(ctx.controller.isActive(ctx.store, done!)).toBe(true);
    await backspace(todo!);
    expect(ctx.rows()).toEqual([
      ['a', undefined],
      ['b', undefined],
      ['c', undefined],
    ]);
    await backspace(todo!);
    expect(ctx.rows()).toEqual([
      ['a', undefined],
      ['bc', undefined],
    ]);
    ctx.done();
  });
});

describe('Today focus view', () => {
  async function zoomed(lines: string, rootText: string | null) {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const { TodayEditorController } =
      await import('../src/components/today/editor/today-editor-controller');
    const { TodayEditorContext } =
      await import('../src/components/today/editor/today-editor-context');
    const { parseTodayPasteText } = await import('@lody/shared');
    const store = createTodayPageStore({
      docId: 'today-u1-2026-11-16',
      doc: new LoroDoc(),
      registered: true,
      join: async () => ({ room: { unsubscribe: () => {} }, synced: Promise.resolve() }),
      register: async () => {},
      setTimer: () => () => {},
      retryDelayMs: () => 1000,
    });
    store.outline.paste({ kind: 'page-start' }, parseTodayPasteText(lines));
    const id = (text: string) => store.outline.getAllNodes().find((n) => n.text === text)!.id;
    const cache = {
      peek: () => store,
      acquire: async () => store,
      releaseRef: () => {},
    } as unknown as TodayPageStoreCache;
    const controller = new TodayEditorController(cache);
    const events: string[] = [];
    controller.onZoom = (_store, nodeId) => events.push(`zoom:${nodeId}`);
    controller.onZoomOut = () => events.push('out');
    controller.onNodeMenu = (_store, nodeId) => events.push(`menu:${nodeId}`);
    const root = rootText ? id(rootText) : null;
    controller.setFocus({ date: '2026-11-16' as never, rootId: root });
    const surface = document.createElement('div');
    surface.tabIndex = -1;
    document.body.append(surface);
    controller.attachSurface(surface);
    const reactRoot = createRoot(surface);
    await act(async () =>
      reactRoot.render(
        withTestI18n(
          createElement(
            TodayEditorContext.Provider,
            { value: controller },
            createElement(TodayDaySection, {
              cache,
              userId: 'u1',
              date: '2026-11-16' as never,
              today: '2026-11-16' as never,
              isTop: true,
              onEmptyChange: () => {},
              zoomRoot: root,
            })
          ),
          createTestI18n()
        )
      )
    );
    const rows = () =>
      [...surface.querySelectorAll<HTMLElement>('[data-today-node]')].map((row) =>
        row.textContent?.replaceAll('\u200b', '')
      );
    const mod = navigator.platform.includes('Mac') ? { metaKey: true } : { ctrlKey: true };
    const pressIn = async (key: string, init: KeyboardEventInit = {}) =>
      act(async () => {
        window.getSelection()?.removeAllRanges();
        surface
          .querySelector<HTMLElement>('[contenteditable="true"]')!
          .dispatchEvent(
            new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
          );
        await Promise.resolve();
        await Promise.resolve();
      });
    const done = () => {
      act(() => reactRoot.unmount());
      controller.dispose();
      store.dispose();
      surface.remove();
    };
    return { store, controller, surface, id, root, rows, events, mod, pressIn, done };
  }

  it('a bullet click zooms in and "⋯" opens the node menu', async () => {
    const ctx = await zoomed('a\n  b', null);
    const row = ctx.surface.querySelectorAll<HTMLElement>('[data-today-node]')[1]!;
    await act(async () => {
      row
        .querySelector('[data-today-bullet]')!
        .dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 5, clientY: 5 })
        );
      window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 5, clientY: 5 }));
    });
    await act(async () => row.querySelector<HTMLElement>('[data-today-more]')!.click());
    expect(ctx.events).toEqual([`zoom:${ctx.id('b')}`, `menu:${ctx.id('b')}`]);
    ctx.done();
  });

  it('shows the zoomed node as the title over its subtree and keeps keys inside it', async () => {
    const ctx = await zoomed('a\n  b\n    c\n  d\ne', 'b');
    expect(ctx.rows()).toEqual(['b', 'c']);
    await act(async () => ctx.controller.activate(ctx.store, ctx.id('b'), 1));
    await ctx.pressIn('Enter');
    expect(ctx.rows()).toEqual(['b', '', 'c']);
    await act(async () => ctx.controller.activate(ctx.store, ctx.id('b'), 0));
    await ctx.pressIn('Enter');
    expect(ctx.rows()).toEqual(['b', '', '', 'c']);
    expect(ctx.store.outline.getNode(ctx.id('b'))?.parentId).toBe(ctx.id('a'));
    await act(async () => ctx.controller.activate(ctx.store, ctx.id('c'), 'end'));
    await ctx.pressIn('Tab', { shiftKey: true });
    expect(ctx.store.outline.getNode(ctx.id('c'))?.parentId).toBe(ctx.id('b'));
    await act(async () => ctx.controller.activate(ctx.store, ctx.id('b'), 0));
    await ctx.pressIn('ArrowUp');
    expect(ctx.controller.isActive(ctx.store, ctx.id('b'))).toBe(true);
    await ctx.pressIn('Backspace');
    expect(ctx.store.outline.getNode(ctx.id('b'))?.text).toBe('b');
    await act(async () => ctx.controller.selectBlocks(ctx.store, [ctx.id('c')]));
    const block = (key: string, init: KeyboardEventInit) =>
      act(
        async () => void ctx.controller.onBlockKey(new KeyboardEvent('keydown', { key, ...init }))
      );
    await block('a', ctx.mod);
    expect(ctx.controller.getBlockSelection()?.ids).toEqual([ctx.id('b')]);
    await block('a', ctx.mod);
    expect(ctx.controller.getBlockSelection()?.ids).toEqual([ctx.id('b')]);
    await block('Backspace', {});
    expect(ctx.store.outline.getNode(ctx.id('b'))).toBeDefined();
    await block('ArrowLeft', { altKey: true });
    expect(ctx.events).toEqual(['out']);
    ctx.done();
  });

  it('keeps an interactive checkbox (without a bullet) on a zoomed desktop to-do title', async () => {
    const ctx = await zoomed('- [ ] launch checklist\n  subtask', 'launch checklist');
    const titleRow = ctx.surface.querySelectorAll<HTMLElement>('[data-today-node]')[0]!;
    const checkbox = titleRow.querySelector<HTMLElement>('[role="checkbox"]')!;
    expect(titleRow.querySelector('[data-today-bullet]')).toBeNull();
    expect(checkbox.getAttribute('aria-checked')).toBe('false');
    await act(async () => checkbox.click());
    expect(ctx.store.outline.getNode(ctx.id('launch checklist'))?.todo).toBe('done');
    expect(checkbox.getAttribute('aria-checked')).toBe('true');
    ctx.done();
  });

  it('a zoomed node without children starts its first child from the "+" or a press on the empty surface', async () => {
    const ctx = await zoomed('a\n  b\nc', 'b');
    expect(ctx.rows()).toEqual(['b']);
    await act(async () =>
      ctx.surface.querySelector<HTMLElement>('[data-today-add-child]')!.click()
    );
    const [child] = ctx.store.outline.childIds(ctx.id('b'));
    expect(ctx.rows()).toEqual(['b', '']);
    expect(ctx.controller.isActive(ctx.store, child!)).toBe(true);
    expect(ctx.surface.querySelector('[data-today-add-child]')).toBeNull();
    await act(async () => void ctx.store.undo.undo());
    expect(ctx.rows()).toEqual(['b']);
    const press = (target: Element) =>
      act(
        async () =>
          void target.dispatchEvent(
            new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 })
          )
      );
    await press(ctx.surface.querySelector('[data-today-node]')!);
    expect(ctx.rows()).toEqual(['b']);
    await press(ctx.surface.querySelector('section') ?? ctx.surface);
    const [pressed] = ctx.store.outline.childIds(ctx.id('b'));
    expect(ctx.rows()).toEqual(['b', '']);
    expect(ctx.controller.isActive(ctx.store, pressed!)).toBe(true);
    ctx.done();
  });

  it('shows what was typed in a folded node’s subtree once the caret leaves the line', async () => {
    const folded = await zoomed('a\n  b\n  c', 'a');
    await act(async () => void folded.store.outline.setCollapsed(folded.id('a'), true));
    const type = (value: string) =>
      act(async () =>
        folded.controller.editor.update(
          () => {
            $setSelectionOffsets($readComposerValue().text.length);
            const selection = $getSelection();
            if ($isRangeSelection(selection)) selection.insertText(value);
          },
          { discrete: true }
        )
      );
    const blank = await act(async () => folded.store.outline.split(folded.id('c'), 1)!.nodeId);
    expect(folded.surface.querySelector('[data-today-dot="quiet"]')).not.toBeNull();
    await act(async () => folded.controller.activate(folded.store, blank, 'end'));
    await type('new');
    await act(async () => folded.controller.activate(folded.store, folded.id('b'), 'end'));
    await type('!');
    await act(async () => folded.controller.activate(folded.store, folded.id('a'), 'end'));
    expect(folded.rows()).toEqual(['a', 'b!', 'c', 'new']);
    expect(folded.surface.querySelector('[data-today-dot="quiet"]')).toBeNull();
    folded.done();
  });

  it('repeated Enter on empty lines and Shift+Tab keep every line inside the zoomed node', async () => {
    const ctx = await zoomed('a\n  b\n    c\n      d\ne', 'b');
    const inside = () =>
      ctx.store.outline.getAllNodes().every((node) => {
        if (['a', 'b', 'e'].includes(node.text)) return true;
        for (let id = node.parentId; id; id = ctx.store.outline.getNode(id)?.parentId ?? null) {
          if (id === ctx.id('b')) return true;
        }
        return false;
      });
    const blank = await act(async () => ctx.store.outline.split(ctx.id('d'), 1)!.nodeId);
    await act(async () => ctx.controller.activate(ctx.store, blank, 0));
    for (let press = 0; press < 3; press += 1) {
      await ctx.pressIn('Enter');
      expect(inside()).toBe(true);
    }
    expect(ctx.rows()).toEqual(['b', 'c', 'd', '', '', '']);
    for (const id of [ctx.id('d'), ctx.store.outline.childIds(ctx.id('b')).at(-1)!]) {
      await act(async () => ctx.controller.activate(ctx.store, id, 0));
      for (let press = 0; press < 3; press += 1) {
        await ctx.pressIn('Tab', { shiftKey: true });
        expect(inside()).toBe(true);
      }
      expect(ctx.store.outline.getNode(id)?.parentId).toBe(ctx.id('b'));
    }
    await act(async () => ctx.controller.selectBlocks(ctx.store, [ctx.id('c'), ctx.id('d')]));
    await act(
      async () =>
        void ctx.controller.onBlockKey(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true }))
    );
    expect(inside()).toBe(true);
    ctx.done();
  });

  it('inside a zoomed node, folded or not, merges and deletion take neighbours from its subtree', async () => {
    const ctx = await zoomed('a\n  b\n  c\n  d\ne', 'a');
    const press = async (key: string, atEnd: boolean) =>
      act(async () => {
        const editable = ctx.surface.querySelector<HTMLElement>('[contenteditable="true"]')!;
        const text = editable.querySelector('span')!.firstChild!;
        window.getSelection()!.collapse(text, atEnd ? text.textContent!.length : 0);
        editable.dispatchEvent(
          new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
        );
        await Promise.resolve();
        await Promise.resolve();
      });
    await act(async () => ctx.controller.activate(ctx.store, ctx.id('d'), 'end'));
    await press('Delete', true);
    expect(ctx.store.outline.getAllNodes().map((node) => node.text)).toEqual([
      'a',
      'b',
      'c',
      'd',
      'e',
    ]);
    await act(async () => void ctx.store.outline.setCollapsed(ctx.id('a'), true));
    await act(async () => ctx.controller.activate(ctx.store, ctx.id('c'), 0));
    await press('Backspace', false);
    expect(ctx.rows()).toEqual(['a', 'bc', 'd']);
    await act(async () => ctx.controller.selectBlocks(ctx.store, [ctx.id('d')]));
    await act(
      async () => void ctx.controller.onBlockKey(new KeyboardEvent('keydown', { key: 'Backspace' }))
    );
    expect(ctx.rows()).toEqual(['a', 'bc']);
    expect(ctx.controller.isActive(ctx.store, ctx.id('bc'))).toBe(true);
    ctx.done();
  });

  it('says the zoomed node is gone when a peer deletes it, and offers the way back', async () => {
    const ctx = await zoomed('a\n  b', 'b');
    await act(async () => void ctx.store.outline.deleteNodes([ctx.id('b')]));
    expect(ctx.surface.textContent).toContain('This node was deleted.');
    await act(async () =>
      [...ctx.surface.querySelectorAll('button')]
        .find((b) => b.textContent === 'Back to the parent')!
        .click()
    );
    expect(ctx.events).toEqual(['out']);
    ctx.done();
  });
});

describe('Today block selection on the surface', () => {
  async function setup() {
    const { createTodayPageStoreCache } = await import('../src/providers/today-page-store-cache');
    const { TodayEditorController } =
      await import('../src/components/today/editor/today-editor-controller');
    const { getTodayDocId, parseTodayPasteText } = await import('@lody/shared');
    const unloaded: string[] = [];
    const cache = createTodayPageStoreCache({
      releaseDelayMs: 1000,
      idleCap: 2,
      setTimer: () => () => {},
      retryDelayMs: () => 1000,
      repo: {
        openDoc: async () => ({ doc: new LoroDoc(), joinRoom: async () => null }),
        isRegistered: async () => true,
        upsertDocMeta: async () => {},
        unloadDoc: async (docId) => void unloaded.push(docId),
        observeDocs: () => ({ docIds: [], unsubscribe: () => {} }),
      },
    });
    const docId = getTodayDocId('me', '2026-11-20' as never);
    const store = await cache.acquire(docId);
    store.outline.paste({ kind: 'page-start' }, parseTodayPasteText('a\nb'));
    const controller = new TodayEditorController(cache);
    const surface = document.createElement('div');
    document.body.append(surface);
    controller.attachSurface(surface);
    const ids = store.getSnapshot().visible.map((node) => node.id);
    const press = (key: string, mods: KeyboardEventInit = {}) =>
      controller.onBlockKey(new KeyboardEvent('keydown', { key, ...mods }));
    const texts = () => store.getSnapshot().visible.map((node) => node.text);
    return { cache, controller, docId, store, surface, ids, press, texts, unloaded };
  }

  it('undoes and redoes a deleted selection with the keyboard, even though nothing is selected after', async () => {
    const ctx = await setup();
    ctx.controller.selectBlocks(ctx.store, ctx.ids);
    ctx.press('Backspace');
    expect(ctx.texts()).toEqual([]);
    const mod = navigator.platform.includes('Mac') ? { metaKey: true } : { ctrlKey: true };
    expect(ctx.press('z', mod)).toBe(true);
    await Promise.resolve();
    expect(ctx.texts()).toEqual(['a', 'b']);
    expect(ctx.press('z', { ...mod, shiftKey: true })).toBe(true);
    await Promise.resolve();
    expect(ctx.texts()).toEqual([]);
    ctx.controller.dispose();
    ctx.surface.remove();
  });

  it('a read-only page keeps block selection and copy but Delete, Cut, Paste and moves write nothing', async () => {
    const ctx = await setup();
    ctx.controller.readOnly = true;
    ctx.controller.selectBlocks(ctx.store, ctx.ids);
    expect(ctx.controller.getBlockSelection()?.ids).toEqual(ctx.ids);
    const before = JSON.stringify(ctx.store.outline.getAllNodes());

    ctx.press('Backspace');
    ctx.press('Delete');
    ctx.press('Tab');
    ctx.press('Tab', { shiftKey: true });
    ctx.press('ArrowUp', { altKey: true, shiftKey: true });

    const written: Record<string, string> = {};
    const clipboard = (type: 'cut' | 'paste') => {
      const event = new Event(type, { cancelable: true }) as ClipboardEvent;
      Object.defineProperty(event, 'clipboardData', {
        value: {
          getData: (t: string) => (t === 'text/plain' ? 'pasted line' : ''),
          setData: (t: string, value: string) => void (written[t] = value),
          types: ['text/plain'],
          files: [],
          items: [],
        },
      });
      return event;
    };
    expect(ctx.controller.onBlockClipboard(clipboard('cut'), true)).toBe(true);
    expect(written['text/plain']).toContain('a');
    ctx.controller.onBlockPaste(clipboard('paste'));
    ctx.controller.deleteSelection();

    expect(JSON.stringify(ctx.store.outline.getAllNodes())).toBe(before);
    expect(ctx.texts()).toEqual(['a', 'b']);
    expect(ctx.controller.getBlockSelection()?.ids).toEqual(ctx.ids);
    ctx.controller.dispose();
    ctx.surface.remove();
  });

  it('clears the selection in the window that owns the outline', async () => {
    const ctx = await setup();
    const frame = document.createElement('iframe');
    document.body.append(frame);
    const child = frame.contentDocument!;
    const text = child.createTextNode('selected in Today');
    child.body.append(ctx.surface);
    ctx.surface.append(text);
    const selection = child.getSelection()!;
    selection.selectAllChildren(ctx.surface);
    try {
      expect(selection.toString()).toBe('selected in Today');
      ctx.controller.selectBlocks(ctx.store, [ctx.ids[0]!]);
      expect(selection.rangeCount).toBe(0);
    } finally {
      ctx.controller.dispose();
      frame.remove();
    }
  });

  it('pasting lines over a block selection turns this workspace’s deep links and conversation URLs into mentions', async () => {
    const ctx = await setup();
    ctx.controller.workspaceId = 'ws1';
    ctx.controller.workspaceSlug = 'acme';
    ctx.controller.selectBlocks(ctx.store, [ctx.ids[0]!]);
    // jsdom has no DataTransfer: a minimal clipboard with only plain text.
    const items: Record<string, string> = {
      'text/plain':
        'see lody://session/s1?workspace=ws1 and https://lody.ai/acme/sessions/s2\nother https://lody.ai/foreign/sessions/s3',
    };
    const event = new Event('paste', { cancelable: true }) as ClipboardEvent;
    Object.defineProperty(event, 'clipboardData', {
      value: { getData: (type: string) => items[type] ?? '' },
    });
    expect(ctx.controller.onBlockPaste(event)).toBe(true);
    const firstPasted = ctx.store.getSnapshot().visible[1]!;
    const secondPasted = ctx.store.getSnapshot().visible[2]!;
    expect(firstPasted.mentions).toEqual([
      { start: 4, kind: 'session', id: 's1' },
      { start: 10, kind: 'session', id: 's2' },
    ]);
    expect(secondPasted.mentions).toEqual([]);
    expect(secondPasted.text).toBe('other https://lody.ai/foreign/sessions/s3');

    // Cmd/Ctrl+Shift+V keeps conversation links as plain text.
    ctx.controller.selectBlocks(ctx.store, [ctx.ids[0]!]);
    const plainEvent = new Event('paste', { cancelable: true }) as ClipboardEvent;
    Object.defineProperty(plainEvent, 'shiftKey', { value: true });
    Object.defineProperty(plainEvent, 'metaKey', { value: true });
    Object.defineProperty(plainEvent, 'clipboardData', {
      value: {
        getData: (type: string) =>
          type === 'text/plain' ? 'https://lody.ai/acme/sessions/s9' : '',
      },
    });
    expect(ctx.controller.onBlockPaste(plainEvent)).toBe(true);
    const plainPasted = ctx.store.getSnapshot().visible[1]!;
    expect(plainPasted.mentions).toEqual([]);
    expect(plainPasted.text).toBe('https://lody.ai/acme/sessions/s9');
    ctx.controller.dispose();
    ctx.surface.remove();
  });

  it('a conversation dropped in the gutter beside the readable column lands in the day at that height', async () => {
    const ctx = await setup();
    const rect = (left: number, top: number, right: number, bottom: number) =>
      ({
        left,
        top,
        right,
        bottom,
        width: right - left,
        height: bottom - top,
        x: left,
        y: top,
      }) as DOMRect;
    const day = document.createElement('section');
    day.dataset.todayDate = '2026-11-20';
    day.getBoundingClientRect = () => rect(440, 0, 1160, 100);
    ctx.ids.forEach((id, index) => {
      const row = document.createElement('div');
      row.dataset.todayNode = id;
      row.getBoundingClientRect = () => rect(440, index * 28, 1160, index * 28 + 28);
      day.append(row);
    });
    ctx.surface.append(day);
    ctx.controller.registerDay('2026-11-20' as never, ctx.store);
    // Nothing of the day is under the pointer: it is in the gutter, left of the column.
    const elementsFromPoint = document.elementsFromPoint;
    document.elementsFromPoint = () => [ctx.surface];
    try {
      ctx.controller.dropExternal('s1', 100, 50);
    } finally {
      document.elementsFromPoint = elementsFromPoint;
    }
    expect(
      ctx.store.getSnapshot().visible.map((node) => node.mentions[0]?.id ?? node.text)
    ).toEqual(['a', 'b', 's1']);
    ctx.controller.dispose();
    ctx.surface.remove();
  });

  it('a sidebar conversation lands at the depth of its dragged card’s left edge, not of the pointer', async () => {
    const ctx = await setup();
    const rect = (left: number, top: number, right: number, bottom: number) =>
      ({
        left,
        top,
        right,
        bottom,
        width: right - left,
        height: bottom - top,
        x: left,
        y: top,
      }) as DOMRect;
    const day = document.createElement('section');
    day.dataset.todayDate = '2026-11-20';
    day.getBoundingClientRect = () => rect(440, 0, 1160, 100);
    ctx.ids.forEach((id, index) => {
      const row = document.createElement('div');
      row.dataset.todayNode = id;
      row.getBoundingClientRect = () => rect(440, index * 28, 1160, index * 28 + 28);
      day.append(row);
    });
    ctx.surface.append(day);
    ctx.controller.registerDay('2026-11-20' as never, ctx.store);
    // The sidebar row was grabbed 60px right of its left edge.
    const sidebarRow = document.createElement('div');
    sidebarRow.getBoundingClientRect = () => rect(0, 0, 240, 28);
    const dragFrom = (sessionId: string) =>
      startSessionMentionDrag(
        {
          dataTransfer: { setData: () => undefined, effectAllowed: 'none' },
          clientX: 60,
          currentTarget: sidebarRow,
        },
        { sessionId }
      );
    const elementsFromPoint = document.elementsFromPoint;
    document.elementsFromPoint = () => [day];
    try {
      // The card's left edge sits at the rows' left edge, under `b`.
      dragFrom('s1');
      ctx.controller.dropExternal('s1', 440 + 60 + 5, 50);
      clearSessionMentionDrag();
      // One indent further right at the same line, it nests under `b`.
      dragFrom('s2');
      ctx.controller.dropExternal('s2', 440 + 60 + 22, 50);
    } finally {
      clearSessionMentionDrag();
      document.elementsFromPoint = elementsFromPoint;
    }
    expect(
      ctx.store.getSnapshot().visible.map((node) => [node.mentions[0]?.id ?? node.text, node.depth])
    ).toEqual([
      ['a', 0],
      ['b', 0],
      ['s2', 1],
      ['s1', 0],
    ]);
    ctx.controller.dispose();
    ctx.surface.remove();
  });

  it('aligns the drop handle on an empty day, in blank space below it, and on a zoomed empty node', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const { TodayEditorController } =
      await import('../src/components/today/editor/today-editor-controller');
    const date = '2026-11-20' as never;
    const rect = (left: number, top: number, right: number, bottom: number) =>
      ({
        left,
        top,
        right,
        bottom,
        width: right - left,
        height: bottom - top,
        x: left,
        y: top,
      }) as DOMRect;
    const store = createTodayPageStore({
      docId: 'today-u1-2026-11-20',
      doc: new LoroDoc(),
      registered: true,
      join: async () => ({ room: { unsubscribe: () => {} }, synced: Promise.resolve() }),
      register: async () => {},
      setTimer: () => () => {},
      retryDelayMs: () => 1000,
    });
    const cache = {
      peek: () => store,
      acquire: async () => store,
      releaseRef: () => {},
    } as unknown as TodayPageStoreCache;
    const controller = new TodayEditorController(cache);
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const renderSurface = (
      zoomRoot: ReturnType<typeof store.getSnapshot>['visible'][number]['id'] | null = null
    ) =>
      act(async () =>
        root.render(
          withTestI18n(
            createElement(
              TodayEditorContext.Provider,
              { value: controller },
              createElement(TodayOutlineSurface, {
                controller,
                children: createElement(TodayDaySection, {
                  cache,
                  userId: 'u1',
                  date,
                  today: date,
                  isTop: true,
                  zoomRoot,
                  onEmptyChange: () => {},
                }),
              })
            ),
            createTestI18n()
          )
        )
      );
    const elementsFromPoint = document.elementsFromPoint;
    try {
      await renderSurface();
      const scroller = container.querySelector<HTMLElement>('[data-today-scroller]')!;
      const section = container.querySelector<HTMLElement>('[data-today-date]')!;
      const placeholder = container.querySelector<HTMLElement>('[data-today-empty-row]')!;
      expect(placeholder).not.toBeNull();
      expect(placeholder.hasAttribute('data-today-node')).toBe(false);
      scroller.getBoundingClientRect = () => rect(400, 44, 1200, 800);
      section.getBoundingClientRect = () => rect(440, 56, 1160, 140);
      placeholder.getBoundingClientRect = () => rect(440 - 17, 92, 1160, 120);

      // Over the empty day itself.
      document.elementsFromPoint = () => [placeholder, section, scroller];
      await act(async () => void controller.hoverExternal(500, 100));
      expect(controller.getDropIndicator()).toEqual({
        kind: 'line',
        top: 92,
        left: 443,
        width: 717,
        parentId: null,
        depth: 0,
      });
      const line = [...scroller.querySelectorAll<HTMLElement>('div')].find(
        (el) => el.style.top === '91px' && el.style.left === '443px'
      );
      expect(line).toBeDefined();
      expect(line!.style.width).toBe('717px');

      // Blank canvas below the last day inside the scroller snaps to the same line.
      document.elementsFromPoint = () => [scroller];
      await act(async () => void controller.hoverExternal(500, 400));
      expect(controller.getDropIndicator()).toEqual({
        kind: 'line',
        top: 92,
        left: 443,
        width: 717,
        parentId: null,
        depth: 0,
      });

      // Dropping outside the scroller does nothing.
      document.elementsFromPoint = () => [document.body];
      await act(async () => void controller.hoverExternal(100, 400));
      expect(controller.getDropIndicator()).toBeNull();

      // Dropping in the blank area below the empty day inserts the session mention.
      document.elementsFromPoint = () => [scroller];
      await act(async () => controller.dropExternal('s1', 500, 400));
      expect(store.getSnapshot().visible.map((node) => node.mentions[0]?.id)).toEqual(['s1']);

      // Zoomed node with no children aligns with [data-today-add-child] and inserts a child.
      const zoomRoot = store.getSnapshot().visible[0]!.id;
      controller.setFocus({ date, rootId: zoomRoot });
      await renderSurface(zoomRoot);
      const zoomedSection = container.querySelector<HTMLElement>('[data-today-date]')!;
      const addChild = container.querySelector<HTMLElement>('[data-today-add-child]')!;
      expect(addChild).not.toBeNull();
      zoomedSection.getBoundingClientRect = () => rect(440, 56, 1160, 140);
      addChild.getBoundingClientRect = () => rect(440 - 17, 92, 1160, 120);
      document.elementsFromPoint = () => [addChild, zoomedSection, scroller];
      await act(async () => void controller.hoverExternal(500, 100));
      expect(controller.getDropIndicator()).toEqual({
        kind: 'line',
        top: 92,
        left: 443,
        width: 717,
        parentId: null,
        depth: 0,
      });
      await act(async () => controller.dropExternal('s2', 500, 100));
      const children = store.outline.childIds(zoomRoot);
      expect(children).toHaveLength(1);
      expect(store.outline.getNode(children[0]!)?.mentions[0]?.id).toBe('s2');
    } finally {
      document.elementsFromPoint = elementsFromPoint;
      clearSessionMentionDrag();
      act(() => root.unmount());
      controller.dispose();
      store.dispose();
      container.remove();
    }
  });

  it('a page pinned and released before its acquire lands is not left held', async () => {
    const ctx = await setup();
    ctx.controller.selectBlocks(ctx.store, [ctx.ids[0]!]);
    // Disposed in the same tick, before the pin's acquire resolved.
    ctx.controller.dispose();
    await new Promise((resolve) => setTimeout(resolve, 0));
    ctx.cache.releaseRef(ctx.docId);
    await ctx.cache.releaseIdle();
    expect(ctx.unloaded).toEqual([ctx.docId]);
    ctx.surface.remove();
  });
});

describe('Today moves between days', () => {
  const rect = (left: number, top: number, right: number, bottom: number) =>
    ({
      left,
      top,
      right,
      bottom,
      width: right - left,
      height: bottom - top,
      x: left,
      y: top,
    }) as DOMRect;

  /** Today (2026-11-20) above yesterday, each a section of 28px rows in the column at x 440–1160. */
  async function setup(options: { todayShown?: boolean } = {}) {
    const { createTodayPageStoreCache } = await import('../src/providers/today-page-store-cache');
    const { TodayEditorController } =
      await import('../src/components/today/editor/today-editor-controller');
    const { getTodayDocId, parseTodayPasteText } = await import('@lody/shared');
    const docs = new Map<string, LoroDoc>();
    const cache = createTodayPageStoreCache({
      releaseDelayMs: 1000,
      idleCap: 4,
      setTimer: () => () => {},
      retryDelayMs: () => 1000,
      repo: {
        openDoc: async (docId) => {
          const doc = docs.get(docId) ?? new LoroDoc();
          docs.set(docId, doc);
          return { doc, joinRoom: async () => null };
        },
        isRegistered: async () => true,
        upsertDocMeta: async () => {},
        unloadDoc: async () => {},
        observeDocs: () => ({ docIds: [], unsubscribe: () => {} }),
      },
    });
    const yesterday = await cache.acquire(getTodayDocId('me', '2026-11-19' as never));
    yesterday.outline.paste({ kind: 'page-start' }, parseTodayPasteText('keep\nwish\n  detail'));
    yesterday.undo.clear();
    const today = await cache.acquire(getTodayDocId('me', '2026-11-20' as never));
    today.outline.paste({ kind: 'page-start' }, parseTodayPasteText('first'));
    today.undo.clear();
    const controller = new TodayEditorController(cache);
    controller.today = '2026-11-20' as never;
    const surface = document.createElement('div');
    document.body.append(surface);
    controller.attachSurface(surface);
    const sections = new Map<Element, typeof today>();
    const section = (store: typeof today, top: number) => {
      const day = document.createElement('section');
      day.dataset.todayDate = store.date;
      const rows = store.getSnapshot().visible;
      day.getBoundingClientRect = () => rect(440, top, 1160, top + 28 * rows.length + 4);
      rows.forEach((node, index) => {
        const row = document.createElement('div');
        row.dataset.todayNode = node.id;
        row.getBoundingClientRect = () =>
          rect(440 + node.depth * 22, top + index * 28, 1160, top + index * 28 + 28);
        day.append(row);
      });
      surface.append(day);
      sections.set(day, store);
      controller.registerDay(store.date, store);
      return day;
    };
    if (options.todayShown !== false) section(today, 0);
    const yesterdayDay = section(yesterday, 100);
    const elementsFromPoint = document.elementsFromPoint;
    document.elementsFromPoint = (_x: number, y: number) =>
      [...sections.keys()].filter((day) => {
        const box = day.getBoundingClientRect();
        return y >= box.top && y <= box.bottom;
      });
    const id = (store: typeof today, text: string) =>
      store.outline.getAllNodes().find((node) => node.text === text)!.id;
    const render = (store: typeof today) =>
      store.outline
        .getAllNodes()
        .map((node) => `${'  '.repeat(node.depth)}${node.text}`)
        .join('\n');
    const mod = navigator.platform.includes('Mac') ? { metaKey: true } : { ctrlKey: true };
    const press = async (key: string, init: KeyboardEventInit = {}) => {
      const handled = controller.onBlockKey(new KeyboardEvent('keydown', { key, ...init }));
      await Promise.resolve();
      return handled;
    };
    const pointer = (type: string, x: number, y: number) =>
      window.dispatchEvent(new MouseEvent(type, { clientX: x, clientY: y, buttons: 1 }));
    /** Press the bullet of `text` in yesterday, then move through `points`. */
    const drag = (text: string, points: Array<[number, number]>) => {
      const bullet = document.createElement('span');
      [...yesterdayDay.querySelectorAll<HTMLElement>('[data-today-node]')]
        .find((row) => row.dataset.todayNode === id(yesterday, text))!
        .append(bullet);
      controller.beginNodeDrag(yesterday, id(yesterday, text), bullet, {
        clientX: 450,
        clientY: 142,
      });
      for (const [x, y] of points) pointer('pointermove', x, y);
    };
    const done = () => {
      document.elementsFromPoint = elementsFromPoint;
      controller.dispose();
      surface.remove();
    };
    return { cache, controller, yesterday, today, id, render, mod, press, pointer, drag, done };
  }

  it('a read-only page moves nothing: selection moves, Move to Today, drags and menu to-dos are no-ops', async () => {
    const ctx = await setup();
    const before = { yesterday: ctx.render(ctx.yesterday), today: ctx.render(ctx.today) };
    const todos = () => ctx.yesterday.outline.getAllNodes().map((node) => node.todo ?? null);
    const todosBefore = todos();
    ctx.controller.readOnly = true;
    const wish = ctx.id(ctx.yesterday, 'wish');
    ctx.controller.selectBlocks(ctx.yesterday, [wish]);

    for (const type of ['indent', 'outdent', 'move-up', 'move-down'] as const) {
      ctx.controller.runSelectionMove(type);
    }
    expect(ctx.controller.canMoveToToday(ctx.yesterday)).toBe(false);
    expect(await ctx.controller.moveToToday(ctx.yesterday, [wish])).toEqual([]);
    expect(await ctx.controller.moveSelectionToToday()).toEqual([]);
    ctx.drag('wish', [
      [450, 150],
      [450, 10],
    ]);
    ctx.pointer('pointerup', 450, 10);
    ctx.controller.cycleNodeTodo(ctx.yesterday, wish);
    ctx.controller.cycleSelectionTodo();

    expect(ctx.render(ctx.yesterday)).toBe(before.yesterday);
    expect(ctx.render(ctx.today)).toBe(before.today);
    expect(todos()).toEqual(todosBefore);

    // Writable again, the same menu toggle writes the to-do.
    ctx.controller.readOnly = false;
    ctx.controller.cycleNodeTodo(ctx.yesterday, wish);
    expect(ctx.yesterday.outline.getNode(wish)?.todo).toBe('todo');
    ctx.done();
  });

  it('drags a node with its children into another day, and one undo puts both days back', async () => {
    const ctx = await setup();
    ctx.drag('wish', [
      [450, 120],
      [450, 20],
    ]);
    expect(ctx.controller.getDropIndicator()?.kind).toBe('line');
    ctx.pointer('pointerup', 450, 20);

    expect(ctx.render(ctx.yesterday)).toBe('keep');
    expect(ctx.render(ctx.today)).toBe('first\nwish\n  detail');
    expect(ctx.controller.getBlockSelection()?.store).toBe(ctx.today);

    expect(await ctx.press('z', ctx.mod)).toBe(true);
    expect(ctx.render(ctx.yesterday)).toBe('keep\nwish\n  detail');
    expect(ctx.render(ctx.today)).toBe('first');
    expect(ctx.controller.getBlockSelection()).toMatchObject({
      store: ctx.yesterday,
      ids: [ctx.id(ctx.yesterday, 'wish')],
    });

    expect(await ctx.press('z', { ...ctx.mod, shiftKey: true })).toBe(true);
    expect(ctx.render(ctx.yesterday)).toBe('keep');
    expect(ctx.render(ctx.today)).toBe('first\nwish\n  detail');
    ctx.done();
  });

  it('shows the drag blocked between days, and dropping there changes nothing', async () => {
    const ctx = await setup();
    ctx.drag('wish', [
      [450, 120],
      [450, 70],
    ]);
    expect(ctx.controller.getDropIndicator()?.kind).toBe('blocked');
    ctx.pointer('pointerup', 450, 70);
    expect(ctx.render(ctx.yesterday)).toBe('keep\nwish\n  detail');
    expect(ctx.render(ctx.today)).toBe('first');
    ctx.done();
  });

  it('keeps the drop line at the row top when dragging the only node in a day', async () => {
    const ctx = await setup();
    ctx.today.outline.getAllNodes().forEach((node) => ctx.today.outline.deleteNodes([node.id]));
    const first = ctx.today.outline.insertFirst('only');
    const day = document.querySelector<HTMLElement>('[data-today-date="2026-11-20"]')!;
    day.innerHTML = '';
    day.getBoundingClientRect = () => rect(440, 100, 1160, 132);
    const row = document.createElement('div');
    row.dataset.todayNode = first!.nodeId;
    row.getBoundingClientRect = () => rect(423, 100, 1160, 128);
    const bullet = document.createElement('span');
    row.append(bullet);
    day.append(row);
    // Keep yesterday away from the pointer so the drag stays over today.
    const yesterdayDay = document.querySelector<HTMLElement>('[data-today-date="2026-11-19"]')!;
    yesterdayDay.getBoundingClientRect = () => rect(440, 200, 1160, 300);

    ctx.controller.beginNodeDrag(ctx.today, first!.nodeId, bullet, {
      clientX: 443,
      clientY: 114,
    });
    ctx.pointer('pointermove', 443, 122);
    expect(ctx.controller.getDropIndicator()).toEqual({
      kind: 'line',
      top: 100,
      left: 443,
      width: 717,
      parentId: null,
      depth: 0,
    });
    ctx.pointer('pointerup', 443, 122);
    ctx.done();
  });

  it('aligns the drop handle when dragging a node from another day into an empty day', async () => {
    const ctx = await setup();
    ctx.today.outline.getAllNodes().forEach((node) => ctx.today.outline.deleteNodes([node.id]));
    const todayDay = document.querySelector<HTMLElement>('[data-today-date="2026-11-20"]')!;
    todayDay.innerHTML = '';
    todayDay.getBoundingClientRect = () => rect(440, 0, 1160, 84);
    const placeholder = document.createElement('div');
    placeholder.setAttribute('data-today-empty-row', '');
    placeholder.getBoundingClientRect = () => rect(423, 36, 1160, 64);
    todayDay.append(placeholder);

    ctx.drag('wish', [
      [450, 120],
      [450, 50],
    ]);
    expect(ctx.controller.getDropIndicator()).toEqual({
      kind: 'line',
      top: 36,
      left: 443,
      width: 717,
      parentId: null,
      depth: 0,
    });
    ctx.pointer('pointerup', 450, 50);
    expect(ctx.render(ctx.yesterday)).toBe('keep');
    expect(ctx.render(ctx.today)).toBe('wish\n  detail');
    ctx.done();
  });

  it('Move to today appends the nodes to the end of today, selected, and one undo moves them back', async () => {
    const ctx = await setup();
    ctx.controller.selectBlocks(ctx.yesterday, [
      ctx.id(ctx.yesterday, 'keep'),
      ctx.id(ctx.yesterday, 'wish'),
    ]);
    expect(ctx.controller.canMoveToToday(ctx.yesterday)).toBe(true);
    expect(ctx.controller.canMoveToToday(ctx.today)).toBe(false);
    await ctx.controller.moveSelectionToToday();

    expect(ctx.render(ctx.yesterday)).toBe('');
    expect(ctx.render(ctx.today)).toBe('first\nkeep\nwish\n  detail');
    expect(ctx.controller.getBlockSelection()).toMatchObject({
      store: ctx.today,
      ids: [ctx.id(ctx.today, 'keep'), ctx.id(ctx.today, 'wish')],
    });
    await ctx.press('z', ctx.mod);
    expect(ctx.render(ctx.yesterday)).toBe('keep\nwish\n  detail');
    expect(ctx.render(ctx.today)).toBe('first');
    ctx.done();
  });

  it('a node moved to another day leaves a redirect that links and mentions follow', async () => {
    const ctx = await setup();
    ctx.controller.workspaceId = 'ws1';
    ctx.controller.pageSyncWaitMs = 0;
    const wish = ctx.id(ctx.yesterday, 'wish');
    ctx.controller.selectBlocks(ctx.yesterday, [wish]);
    await ctx.controller.moveSelectionToToday();
    const moved = ctx.id(ctx.today, 'wish');
    const old = { workspaceId: 'ws1', userId: 'me', date: '2026-11-19', focus: wish } as never;

    expect(ctx.yesterday.outline.redirectOf(wish)).toBe(
      `lody://today/me/2026-11-20?workspace=ws1&focus=${encodeURIComponent(moved)}`
    );
    expect(await ctx.controller.resolveTodayLink(old)).toEqual({
      link: { workspaceId: 'ws1', userId: 'me', date: '2026-11-20', focus: moved },
      moved: true,
    });
    // A mention of the old place shows the node's current text.
    expect(ctx.controller.todayLinkText(old)).toBe('wish');
    // A node still in place resolves to itself.
    const keep = ctx.id(ctx.yesterday, 'keep');
    expect(
      await ctx.controller.resolveTodayLink({ ...(old as object), focus: keep } as never)
    ).toEqual({
      link: { workspaceId: 'ws1', userId: 'me', date: '2026-11-19', focus: keep },
      moved: false,
    });
    ctx.done();
  });

  it('the node menu offers Move to today on an earlier day only, and it moves the node', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const { TodayNodeActions } = await import('../src/components/today/today-view');
    const ctx = await setup();
    const host = document.createElement('div');
    document.body.append(host);
    const reactRoot = createRoot(host);
    await act(async () =>
      reactRoot.render(
        withTestI18n(
          createElement(
            TodayEditorContext.Provider,
            { value: ctx.controller },
            createElement(TodayNodeActions, { pinned: false, ConvertDialog: () => null })
          ),
          createTestI18n()
        )
      )
    );
    const menuItem = () =>
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (item) => item.textContent === 'Move to today'
      );
    const openMenu = (store: typeof ctx.today, text: string) =>
      act(async () => ctx.controller.onNodeMenu?.(store, ctx.id(store, text), { x: 10, y: 10 }));

    await openMenu(ctx.today, 'first');
    expect(document.querySelector('[role="menuitem"]')).not.toBeNull();
    expect(menuItem()).toBeUndefined();
    await act(async () =>
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    );

    await openMenu(ctx.yesterday, 'wish');
    await act(async () => menuItem()!.click());
    expect(ctx.render(ctx.yesterday)).toBe('keep');
    expect(ctx.render(ctx.today)).toBe('first\nwish\n  detail');
    expect(ctx.controller.getBlockSelection()).toMatchObject({
      store: ctx.today,
      ids: [ctx.id(ctx.today, 'wish')],
    });

    act(() => reactRoot.unmount());
    host.remove();
    ctx.done();
  });

  it('the selection bar offers Move to today for several sibling nodes, and moves them all', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const { TodayNodeActions } = await import('../src/components/today/today-view');
    const ctx = await setup();
    const host = document.createElement('div');
    document.body.append(host);
    const reactRoot = createRoot(host);
    await act(async () =>
      reactRoot.render(
        withTestI18n(
          createElement(
            TodayEditorContext.Provider,
            { value: ctx.controller },
            createElement(TodayNodeActions, { pinned: false, ConvertDialog: () => null })
          ),
          createTestI18n()
        )
      )
    );
    await act(async () =>
      ctx.controller.selectBlocks(ctx.yesterday, [
        ctx.id(ctx.yesterday, 'keep'),
        ctx.id(ctx.yesterday, 'wish'),
      ])
    );
    const button = document.querySelector<HTMLElement>('[aria-label="Move to today"]');
    expect(button).not.toBeNull();
    await act(async () => button!.click());
    expect(ctx.render(ctx.yesterday)).toBe('');
    expect(ctx.render(ctx.today)).toBe('first\nkeep\nwish\n  detail');

    act(() => reactRoot.unmount());
    host.remove();
    ctx.done();
  });

  it('the mobile node sheet enters multi-select on Select, and its batch bar moves the nodes to today', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const { TodayNodeActions } = await import('../src/components/today/today-view');
    const { TodayMobileContext } = await import('../src/components/today/outline.stylex');
    const ctx = await setup();
    ctx.controller.mobile = true;
    const host = document.createElement('div');
    document.body.append(host);
    const reactRoot = createRoot(host);
    await act(async () =>
      reactRoot.render(
        withTestI18n(
          createElement(
            TodayMobileContext.Provider,
            { value: true },
            createElement(
              TodayEditorContext.Provider,
              { value: ctx.controller },
              createElement(TodayNodeActions, { pinned: false, ConvertDialog: () => null })
            )
          ),
          createTestI18n()
        )
      )
    );
    const button = (label: string) =>
      [...document.querySelectorAll<HTMLElement>('button')].find(
        (candidate) =>
          candidate.textContent?.trim() === label || candidate.getAttribute('aria-label') === label
      );
    await act(async () =>
      ctx.controller.onNodeMenu?.(ctx.yesterday, ctx.id(ctx.yesterday, 'keep'), { x: 10, y: 10 })
    );
    await act(async () => button('Select')!.click());
    expect(ctx.controller.getBlockSelection()).toMatchObject({
      store: ctx.yesterday,
      ids: [ctx.id(ctx.yesterday, 'keep')],
    });
    expect(ctx.controller.isMultiSelecting()).toBe(true);
    await act(async () =>
      ctx.controller.toggleBlockSelection(ctx.yesterday, ctx.id(ctx.yesterday, 'wish'))
    );
    await act(async () => button('Move to today')!.click());
    expect(ctx.render(ctx.yesterday)).toBe('');
    expect(ctx.render(ctx.today)).toBe('first\nkeep\nwish\n  detail');
    expect(ctx.controller.getBlockSelection()?.store).toBe(ctx.today);
    expect(ctx.controller.isMultiSelecting()).toBe(true);

    act(() => reactRoot.unmount());
    host.remove();
    ctx.done();
  });

  it('the mobile node sheet moves one node to today without entering multi-select', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const { TodayNodeActions } = await import('../src/components/today/today-view');
    const { TodayMobileContext } = await import('../src/components/today/outline.stylex');
    const { Toast } = await import('@lody/ui');
    const { toastManager } = await import('../src/lib/toast');
    const ctx = await setup();
    ctx.controller.mobile = true;
    const host = document.createElement('div');
    document.body.append(host);
    const reactRoot = createRoot(host);
    await act(async () =>
      reactRoot.render(
        withTestI18n(
          createElement(
            TodayMobileContext.Provider,
            { value: true },
            createElement(Toast.Provider, { manager: toastManager }),
            createElement(
              TodayEditorContext.Provider,
              { value: ctx.controller },
              createElement(TodayNodeActions, { pinned: false, ConvertDialog: () => null })
            )
          ),
          createTestI18n()
        )
      )
    );
    await act(async () =>
      ctx.controller.onNodeMenu?.(ctx.yesterday, ctx.id(ctx.yesterday, 'wish'), { x: 10, y: 10 })
    );
    const move = [...document.querySelectorAll<HTMLElement>('button')].find(
      (candidate) => candidate.textContent?.trim() === 'Move to today'
    );
    await act(async () => move!.click());
    expect(ctx.render(ctx.yesterday)).toBe('keep');
    expect(ctx.render(ctx.today)).toBe('first\nwish\n  detail');
    expect(ctx.controller.getBlockSelection()).toBeNull();
    expect(ctx.controller.isMultiSelecting()).toBe(false);
    expect(document.body.textContent).toContain('Moved to today');

    act(() => reactRoot.unmount());
    host.remove();
    ctx.done();
  });

  it('Move to today reaches today even when the stream starts at an earlier day', async () => {
    const ctx = await setup({ todayShown: false });
    ctx.controller.selectBlocks(ctx.yesterday, [ctx.id(ctx.yesterday, 'wish')]);
    await ctx.controller.moveSelectionToToday();
    expect(ctx.render(ctx.yesterday)).toBe('keep');
    expect(ctx.render(ctx.today)).toBe('first\nwish\n  detail');
    ctx.done();
  });
});

describe('Open Today command', () => {
  it('registers as a built-in command regardless of legacy experimental preferences and yields to the mounted command', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const {
      commands,
      getCommandKeybindings,
      registerBuiltInCommands,
      unregisterBuiltInCommands,
      useCommand,
    } = await import('../src/lib/commands');
    localStorage.setItem('lody-experimental-features-enabled', 'false');
    localStorage.setItem('lody-today-enabled', 'false');
    let opened = 0;
    // Stands in for the sidebar: the real command, mounted over the built-in placeholder.
    function RealTodayCommand() {
      useCommand({
        id: 'today.open',
        title: 'Open Today',
        category: 'Navigation',
        keybindings: getCommandKeybindings('today.open'),
        run: () => {
          opened += 1;
        },
      });
      return null;
    }
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      registerBuiltInCommands();
      expect(commands.get('today.open')?.title).toBe('Open Today');
      expect(commands.getDefaultKeybindingsFor('today.open')).toEqual(['Mod+Shift+d']);
      expect(commands.execute('today.open')).toBe(false);

      await act(async () => root.render(createElement(RealTodayCommand)));
      expect(commands.execute('today.open')).toBe(true);
      expect(opened).toBe(1);

      act(() => root.unmount());
      // Unmounting the real command restores the inert built-in placeholder.
      expect(commands.get('today.open')?.title).toBe('Open Today');
      expect(commands.execute('today.open')).toBe(false);
    } finally {
      unregisterBuiltInCommands();
      localStorage.removeItem('lody-experimental-features-enabled');
      localStorage.removeItem('lody-today-enabled');
    }
  });
});

describe('Today mobile surface', () => {
  async function renderMobile(lines: string) {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const { TodayEditorController } =
      await import('../src/components/today/editor/today-editor-controller');
    const { TodayEditorContext } =
      await import('../src/components/today/editor/today-editor-context');
    const { TodayMobileContext } = await import('../src/components/today/outline.stylex');
    const { TodayMobileHeader, TodayMobileKeyboardBar, TodayMobileBatchBar } =
      await import('../src/components/today/today-mobile-chrome');
    const { parseTodayPasteText } = await import('@lody/shared');
    const store = createTodayPageStore({
      docId: 'today-u1-2026-11-29',
      doc: new LoroDoc(),
      registered: true,
      join: async () => ({ room: { unsubscribe: () => {} }, synced: Promise.resolve() }),
      register: async () => {},
      setTimer: () => () => {},
      retryDelayMs: () => 1000,
    });
    if (lines) store.outline.paste({ kind: 'page-start' }, parseTodayPasteText(lines));
    const cache = {
      peek: () => store,
      acquire: async () => store,
      releaseRef: () => {},
    } as unknown as TodayPageStoreCache;
    const controller = new TodayEditorController(cache);
    controller.mobile = true;
    const events: string[] = [];
    controller.onZoom = (_s, nodeId) => events.push(`zoom:${nodeId}`);
    controller.onNodeMenu = (_s, nodeId) => events.push(`menu:${nodeId}`);
    controller.onOpenSession = (sessionId) => events.push(`open:${sessionId}`);
    controller.onSessionMentionTap = (sessionId, _el, mode) => {
      events.push(`mention:${mode}:${sessionId}`);
      if (mode === 'edit') controller.selectMentionInEditor(sessionId);
    };
    const host = document.createElement('div');
    document.body.append(host);
    const reactRoot = createRoot(host);
    await act(async () =>
      reactRoot.render(
        withTestI18n(
          createElement(
            TodayMobileContext.Provider,
            { value: true },
            createElement(
              TodayEditorContext.Provider,
              { value: controller },
              createElement(TodayMobileHeader, {
                title: 'Today',
                isFocus: false,
                onBack: () => events.push('back'),
                onOpenCalendar: () => events.push('calendar'),
                onOpenMore: () => events.push('more'),
              }),
              createElement(TodayDaySection, {
                cache,
                userId: 'u1',
                date: '2026-11-29' as never,
                today: '2026-11-29' as never,
                isTop: true,
                onEmptyChange: () => {},
              }),
              createElement(TodayMobileKeyboardBar, {
                onConvert: (_s, id) => events.push(`convert:${id}`),
                onOpenNodeMenu: (_s, id) => events.push(`toolbar-menu:${id}`),
                onOpenMentionSheet: (id) => events.push(`mention-sheet:${id}`),
              }),
              createElement(TodayMobileBatchBar, {
                onConvert: (_s, id) => events.push(`batch-convert:${id}`),
              })
            )
          ),
          createTestI18n()
        )
      )
    );
    const done = () => {
      act(() => reactRoot.unmount());
      controller.dispose();
      store.dispose();
      host.remove();
    };
    return { store, controller, host, events, done };
  }

  it('a read-only page has no empty-area tap that appends a node', async () => {
    const ctx = await renderMobile('first');
    const zone = () => ctx.host.querySelector<HTMLElement>('[data-today-mobile-append]');
    expect(zone()).not.toBeNull();
    await act(async () => {
      ctx.controller.readOnly = true;
    });
    const before = ctx.store.outline.getAllNodes().length;
    zone()?.click();
    expect(ctx.store.outline.getAllNodes()).toHaveLength(before);
    ctx.done();
  });

  it('a node selected for its menu leaves the page as it is; only multi-select puts every row in select mode', async () => {
    const ctx = await renderMobile('first\nsecond\nthird');
    const id = (text: string) => ctx.store.outline.getAllNodes().find((n) => n.text === text)!.id;
    const row = (text: string) =>
      [...ctx.host.querySelectorAll<HTMLElement>('[data-today-node]')].find(
        (candidate) => candidate.dataset.todayNode === id(text)
      )!;
    const batchBar = () => ctx.host.querySelector('[data-testid="today-mobile-batch-bar"]');
    await act(async () => ctx.controller.selectBlocks(ctx.store, [id('first')]));
    expect(ctx.host.querySelectorAll('[data-today-mobile-select]')).toHaveLength(0);
    expect(batchBar()).toBeNull();
    expect(ctx.host.textContent).not.toContain('1 selected');

    await act(async () => ctx.controller.beginMultiSelect(ctx.store, [id('first')]));
    expect(ctx.host.querySelectorAll('[data-today-mobile-select]')).toHaveLength(3);
    expect(batchBar()).not.toBeNull();
    await act(async () =>
      row('third').querySelector<HTMLElement>('[data-today-mobile-select]')!.click()
    );
    expect(ctx.controller.getBlockSelection()?.ids).toEqual([id('first'), id('third')]);
    expect(ctx.controller.getActive()).toBeNull();
    ctx.done();
  });

  it('gives plain rows a bullet, parents a fold toggle, and leaf to-dos a single checkbox without a duplicate bullet', async () => {
    const ctx = await renderMobile(
      '- [ ] parent task\n  child one\n  child two\n- [ ] leaf task\nplain item'
    );
    const rows = () => [...ctx.host.querySelectorAll<HTMLElement>('[data-today-node]')];
    expect(rows()).toHaveLength(5);
    const parent = rows()[0]!;
    expect(parent.querySelector('[data-today-bullet]')).toBeNull();
    expect(parent.querySelector('[data-today-mobile-fold]')?.getAttribute('aria-expanded')).toBe(
      'true'
    );
    expect(parent.querySelector('[data-today-mobile-todo-gutter]')).not.toBeNull();
    const leafTodo = rows()[3]!;
    expect(leafTodo.querySelector('[data-today-bullet]')).toBeNull();
    expect(leafTodo.querySelector('[data-today-mobile-todo-gutter]')).not.toBeNull();
    expect(leafTodo.querySelector('[data-today-mobile-fold]')).toBeNull();
    const plain = rows()[4]!;
    expect(plain.querySelector('[data-today-bullet]')).not.toBeNull();
    expect(plain.querySelector('[data-today-mobile-fold]')).toBeNull();
    expect(plain.querySelector('[data-today-mobile-todo-gutter]')).toBeNull();
    expect(plain.querySelector('[data-today-more]')).toBeNull();

    await act(async () => parent.querySelector<HTMLElement>('[role="checkbox"]')!.click());
    expect(ctx.store.getSnapshot().visible[0]?.todo).toBe('done');
    expect(ctx.store.getSnapshot().visible).toHaveLength(5);
    expect(ctx.controller.getActive()).toBeNull();

    await act(async () =>
      rows()[0]!.querySelector<HTMLElement>('[data-today-mobile-fold]')!.click()
    );
    expect(ctx.store.getSnapshot().visible).toHaveLength(3);
    expect(
      rows()[0]!.querySelector('[data-today-mobile-fold]')?.getAttribute('aria-expanded')
    ).toBe('false');
    expect(ctx.events).toEqual([]);

    await act(async () => rows()[1]!.querySelector<HTMLElement>('[role="checkbox"]')!.click());
    expect(ctx.store.getSnapshot().visible[1]?.todo).toBe('done');
    await act(async () => rows()[2]!.querySelector<HTMLElement>('[data-today-bullet]')!.click());
    const visible = ctx.store.getSnapshot().visible;
    expect(ctx.events).toEqual([`zoom:${visible[2]!.id}`]);

    // Multi-select keeps both the select circle and the to-do checkbox on leaf to-dos.
    await act(async () => ctx.controller.beginMultiSelect(ctx.store, [visible[1]!.id]));
    const selectedLeafTodo = rows()[1]!;
    expect(selectedLeafTodo.querySelector('[data-today-mobile-select]')).not.toBeNull();
    expect(selectedLeafTodo.querySelector('[role="checkbox"]')).not.toBeNull();
    ctx.done();
  });

  it('drives structural edits from the keyboard bar and undo/redo/done from the editing header', async () => {
    const ctx = await renderMobile('alpha\nbeta');
    expect(ctx.host.querySelector('[data-testid="today-mobile-keyboard-bar"]')).toBeNull();

    const betaId = ctx.store.getSnapshot().visible[1]!.id;
    await act(async () => ctx.controller.activate(ctx.store, betaId, 'end'));
    expect(ctx.host.querySelector('[data-testid="today-mobile-keyboard-bar"]')).not.toBeNull();
    expect(ctx.host.querySelector('[data-testid="today-mobile-done"]')).not.toBeNull();

    await act(async () =>
      ctx.host.querySelector<HTMLElement>('[data-testid="today-mobile-indent"]')!.click()
    );
    expect(ctx.store.outline.getNode(betaId)?.depth).toBe(1);

    await act(async () =>
      ctx.host.querySelector<HTMLElement>('[data-testid="today-mobile-todo"]')!.click()
    );
    expect(ctx.store.outline.getNode(betaId)?.todo).toBe('todo');

    await act(async () =>
      ctx.host.querySelector<HTMLElement>('[data-testid="today-mobile-zoom"]')!.click()
    );
    expect(ctx.events.at(-1)).toBe(`zoom:${betaId}`);

    await act(async () => {
      ctx.host.querySelector<HTMLElement>('[data-testid="today-mobile-undo"]')!.click();
      await Promise.resolve();
    });
    expect(ctx.store.outline.getNode(betaId)?.todo).toBeUndefined();

    await act(async () =>
      ctx.host.querySelector<HTMLElement>('[data-testid="today-mobile-done"]')!.click()
    );
    expect(ctx.controller.getActive()).toBeNull();
    expect(ctx.host.querySelector('[data-testid="today-mobile-keyboard-bar"]')).toBeNull();
    ctx.done();
  });

  it('separates browse-mode micro-sheet taps from edit-mode mention selection on session pills', async () => {
    const { Provider, createStore } = await import('jotai');
    const { getSessionRoomId } = await import('@lody/shared');
    const { TodayEditorController } =
      await import('../src/components/today/editor/today-editor-controller');
    const { TodayEditorContext } =
      await import('../src/components/today/editor/today-editor-context');
    const { TodayMobileContext } = await import('../src/components/today/outline.stylex');
    const { TodayMobileKeyboardBar } = await import('../src/components/today/today-mobile-chrome');
    const jotaiStore = createStore();
    jotaiStore.set(sessionMetaCacheAtom, {
      [getSessionRoomId('s1' as never)]: { title: 'Fix mobile keyboard' } as never,
    });
    jotaiStore.set(docMetaCacheReadyAtom, true);
    const pageStore = createTodayPageStore({
      docId: 'today-u1-2026-11-29',
      doc: new LoroDoc(),
      registered: true,
      join: async () => ({ room: { unsubscribe: () => {} }, synced: Promise.resolve() }),
      register: async () => {},
      setTimer: () => () => {},
      retryDelayMs: () => 1000,
    });
    pageStore.outline.insertMentionNode(
      { parentId: null, index: 0 },
      { kind: 'session', id: 's1' }
    );
    const cache = {
      peek: () => pageStore,
      acquire: async () => pageStore,
      releaseRef: () => {},
    } as unknown as TodayPageStoreCache;
    const controller = new TodayEditorController(cache);
    controller.mobile = true;
    const events: string[] = [];
    controller.onOpenSession = (id) => events.push(`open:${id}`);
    controller.onSessionMentionTap = (sessionId, _el, mode) => {
      events.push(`tap:${mode}:${sessionId}`);
      if (mode === 'edit') controller.selectMentionInEditor(sessionId);
    };
    const host = document.createElement('div');
    document.body.append(host);
    const reactRoot = createRoot(host);
    await act(async () =>
      reactRoot.render(
        createElement(
          Provider,
          { store: jotaiStore },
          withTestI18n(
            createElement(
              TodayMobileContext.Provider,
              { value: true },
              createElement(
                TodayEditorContext.Provider,
                { value: controller },
                createElement(TodayDaySection, {
                  cache,
                  userId: 'u1',
                  date: '2026-11-29' as never,
                  today: '2026-11-29' as never,
                  isTop: true,
                  onEmptyChange: () => {},
                }),
                createElement(TodayMobileKeyboardBar, {
                  onConvert: () => {},
                  onOpenNodeMenu: () => {},
                  onOpenMentionSheet: (id) => events.push(`status-sheet:${id}`),
                })
              )
            ),
            createTestI18n()
          )
        )
      )
    );

    // Browse mode: tapping pill invokes browse handler without opening the editor.
    await act(async () => host.querySelector<HTMLElement>('[data-today-session="s1"]')!.click());
    expect(events).toEqual(['tap:browse:s1']);
    expect(controller.getActive()).toBeNull();

    // Edit mode: tapping pill highlights it and surfaces Open & Status buttons on the keyboard bar.
    const nodeId = pageStore.getSnapshot().visible[0]!.id;
    await act(async () => controller.activate(pageStore, nodeId, 'end'));
    await act(async () => host.querySelector<HTMLElement>('[data-today-session="s1"]')!.click());
    expect(events).toEqual(['tap:browse:s1', 'tap:edit:s1']);
    expect(host.querySelector('[data-testid="today-mobile-mention-open"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="today-mobile-mention-status"]')).not.toBeNull();

    await act(async () =>
      host.querySelector<HTMLElement>('[data-testid="today-mobile-mention-status"]')!.click()
    );
    expect(events.at(-1)).toBe('status-sheet:s1');

    act(() => reactRoot.unmount());
    controller.dispose();
    pageStore.dispose();
    host.remove();
  });

  it('appends a conversation mention to Today via appendSessionToToday and diminishes deep mobile indents', async () => {
    const { appendSessionToToday } = await import('../src/lib/today/append-session-to-today');
    const { todayMobileIndentPx } = await import('../src/components/today/outline.stylex');
    expect([0, 1, 2, 3, 4, 5, 6, 7].map(todayMobileIndentPx)).toEqual([
      0, 18, 36, 54, 72, 90, 108, 126,
    ]);

    const store = createTodayPageStore({
      docId: 'today-u1-2026-11-29',
      doc: new LoroDoc(),
      registered: true,
      join: async () => ({ room: { unsubscribe: () => {} }, synced: Promise.resolve() }),
      register: async () => {},
      setTimer: () => () => {},
      retryDelayMs: () => 1000,
    });
    let released = 0;
    const cache = {
      acquire: async () => store,
      releaseRef: () => {
        released += 1;
      },
    } as unknown as TodayPageStoreCache;
    await appendSessionToToday({
      todayPages: cache,
      userId: 'u1',
      sessionId: 'sess-42' as never,
      now: new Date(2026, 10, 29, 10, 0),
    });
    expect(released).toBe(1);
    const nodes = store.getSnapshot().visible;
    expect(nodes).toHaveLength(1);
    expect(nodes[0]?.mentions).toEqual([{ start: 0, kind: 'session', id: 'sess-42' }]);
    store.dispose();
  });
});

describe('Today links and embeds', () => {
  const press = (target: Element, init: MouseEventInit = {}) =>
    act(async () => {
      target.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, ...init })
      );
      target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init }));
    });

  function captureOpened() {
    const opened: string[] = [];
    const original = window.open;
    window.open = ((url?: string | URL, _target?: string, features?: string) => {
      if (features?.includes('noopener') || features?.includes('noreferrer')) return null;
      if (url === '' || url === 'about:blank') {
        return {
          opener: window as Window | null,
          document: document.implementation.createHTMLDocument(''),
          location: {
            replace: (next: string) => {
              opened.push(next);
            },
          },
        } as unknown as Window;
      }
      opened.push(String(url));
      return null;
    }) as typeof window.open;
    return { opened, restore: () => void (window.open = original) };
  }

  it('shows an address in a note as a link that opens in the browser without editing the row', async () => {
    const ctx = await renderTodayDay('read https://lody.ai/docs, then reply');
    const link = ctx.row(0).querySelector<HTMLAnchorElement>('[data-today-link]')!;
    expect(link.textContent).toBe('https://lody.ai/docs');
    expect(ctx.row(0).textContent).toBe('read https://lody.ai/docs, then reply');
    const browser = captureOpened();
    try {
      await press(link);
      expect(browser.opened).toEqual(['https://lody.ai/docs']);
      expect(ctx.row(0).querySelector('[contenteditable]')).toBeNull();
    } finally {
      browser.restore();
    }
    await press(ctx.row(0).querySelector('[data-today-link]')!.parentElement!);
    expect(ctx.row(0).querySelector('[contenteditable]')).not.toBeNull();
    ctx.done();
  });

  it('draws the links of the node being edited over its own text', async () => {
    const { todayLinkRanges } = await import('../src/components/today/editor/link-highlights');
    const before = 'see www.notion.so/page and ';
    const ctx = await renderTodayDay(`${before} https://x.com/a/status/1`);
    const nodeId = ctx.store.getSnapshot().visible[0]!.id;
    await act(async () =>
      ctx.store.outline.insertMention(nodeId, before.length, 0, { kind: 'session', id: 'A' })
    );
    await press(ctx.row(0).querySelector('[data-today-link]')!.parentElement!);
    const editor = ctx.row(0).querySelector<HTMLElement>('[contenteditable]')!;
    expect(editor.querySelector('[data-today-mention]')).not.toBeNull();
    expect(todayLinkRanges(editor).map(({ range, href }) => [range.toString(), href])).toEqual([
      ['www.notion.so/page', 'https://www.notion.so/page'],
      ['https://x.com/a/status/1', 'https://x.com/a/status/1'],
    ]);
    ctx.done();
  });

  it('embeds a YouTube video or X post only for a node that is just its address', async () => {
    const ctx = await renderTodayDay(
      'https://youtu.be/dQw4w9WgXcQ\nhttps://x.com/jack/status/20\nwatch https://youtu.be/dQw4w9WgXcQ'
    );
    const frame = (index: number) =>
      ctx.row(index).querySelector<HTMLIFrameElement>('[data-today-embed] iframe');
    expect(new URL(frame(0)!.src).origin).toBe('https://www.youtube-nocookie.com');
    expect(new URL(frame(1)!.src).origin).toBe('https://platform.twitter.com');
    expect(ctx.row(2).querySelector('[data-today-embed]')).toBeNull();
    expect(ctx.row(0).querySelector('[data-today-link]')?.textContent).toBe(
      'https://youtu.be/dQw4w9WgXcQ'
    );
    ctx.done();
  });
});

describe('Today mention status menu', () => {
  class MousePointerEvent extends MouseEvent {
    readonly pointerType: string;
    readonly pointerId = 1;
    constructor(type: string, init: MouseEventInit & { pointerType?: string } = {}) {
      super(type, init);
      this.pointerType = init.pointerType ?? '';
    }
  }

  it('keeps the Later submenu open when the pointer crosses from Later into the submenu', async () => {
    vi.useFakeTimers();
    const prevActEnv = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT;
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    const prevPointerEvent = globalThis.PointerEvent;
    Object.defineProperty(globalThis, 'PointerEvent', {
      configurable: true,
      value: MousePointerEvent,
    });
    const prevScrollIntoView = Element.prototype.scrollIntoView;
    if (!Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = () => {};
    }

    const container = document.createElement('div');
    const anchor = document.createElement('button');
    anchor.type = 'button';
    container.append(anchor);
    document.body.append(container);
    const root = createRoot(container);

    const snoozed: Array<{ sessionId: string; until: number }> = [];
    const actions: TodayMentionStatusActions = {
      markRead: () => {},
      markUnread: () => {},
      snooze: (sessionId, until) => {
        snoozed.push({ sessionId, until });
      },
      settle: () => {},
      moveToFocus: () => {},
    };

    const platform = createLocalPlatformProvider({
      session: createStaticStore({
        status: 'authenticated',
        user: { id: 'u1', name: 'Test', email: 'test@lody.local' },
      }),
      workspaces: createStaticStore({
        status: 'ready',
        workspaces: [{ id: 'w1', slug: 'local', name: 'Local', role: 'owner' }],
        activeWorkspaceId: 'w1',
      }),
    });

    const jotai = createStore();
    jotai.set(sessionMetaCacheAtom, {
      [getSessionRoomId('s1')]: {
        id: 's1',
        title: 'Weekly review',
        lastMessageAt: 1_000,
        lastReadAt: 2_000,
      } as never,
    });
    jotai.set(docMetaCacheReadyAtom, true);

    const cache = {
      acquire: async () => {
        throw new Error('unused');
      },
      releaseRef: () => {},
    } as unknown as TodayPageStoreCache;
    const { TodayEditorController } =
      await import('../src/components/today/editor/today-editor-controller');
    const controller = new TodayEditorController(cache);

    const flush = async () => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
    };

    const convexAuth: AuthenticatedConvexContextValue = {
      isReady: false,
      isAuthenticated: false,
      isLoading: false,
      authSessionId: null,
      confirmedUnauthenticated: false,
      isRecovering: false,
      claimAutomaticCommand: () => false,
      requestAuthRecovery: () => {},
    };

    try {
      await act(async () => {
        root.render(
          withTestI18n(
            createElement(
              PlatformContext.Provider,
              { value: platform },
              createElement(
                AuthenticatedConvexContext.Provider,
                { value: convexAuth },
                createElement(
                  Provider,
                  { store: jotai },
                  createElement(
                    TodayEditorContext.Provider,
                    { value: controller },
                    createElement(TodayMentionStatusMenu, { actions })
                  )
                )
              )
            ),
            createTestI18n()
          )
        );
      });

      await act(async () => {
        controller.onMentionMenu?.('s1', anchor);
      });
      await flush();

      const outerMenu = document.querySelector<HTMLElement>('[role="menu"]');
      expect(outerMenu).not.toBeNull();
      const laterRow = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
        el.textContent?.includes('Later')
      );
      expect(laterRow).toBeDefined();

      // Open the Later submenu by hovering the Later row.
      await act(async () => {
        outerMenu!.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
        laterRow!.dispatchEvent(
          new MousePointerEvent('pointerenter', { bubbles: true, pointerType: 'mouse' })
        );
        laterRow!.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
        laterRow!.dispatchEvent(
          new MousePointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' })
        );
        laterRow!.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
      });
      await flush();

      const menus = [...document.querySelectorAll<HTMLElement>('[role="menu"]')];
      expect(menus).toHaveLength(2);
      const submenu = menus[1]!;
      const submenuPositioner = submenu.parentElement!;
      const oneHourRow = [...submenu.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (el) => el.textContent?.includes('In 1 hour')
      );
      expect(oneHourRow).toBeDefined();

      // Give the Later trigger and submenu realistic side-by-side rects (4px gap)
      // so safePolygon checks the exact horizontal crossing into the submenu.
      laterRow!.getBoundingClientRect = () => new DOMRect(139, 116, 192, 28);
      submenuPositioner.getBoundingClientRect = () => new DOMRect(335, 116, 200, 157);
      submenu.getBoundingClientRect = () => new DOMRect(335, 116, 200, 157);

      // Leaving Later toward the submenu blurs Later back to the outer menu popup
      // (Base UI's useListNavigation onPointerLeave) while the pointer enters the 4px gap.
      // Without a FloatingTree parent node ID on the outer menu, FloatingFocusManager
      // treats the outer menu popup as unrelated and closes the submenu on focus-out.
      await act(async () => {
        laterRow!.focus();
        laterRow!.dispatchEvent(
          new MousePointerEvent('pointerleave', {
            bubbles: false,
            pointerType: 'mouse',
            clientX: 333,
            clientY: 130,
          })
        );
        outerMenu!.focus();
        laterRow!.dispatchEvent(
          new MouseEvent('mouseleave', {
            bubbles: false,
            clientX: 333,
            clientY: 130,
            relatedTarget: outerMenu!.parentElement,
          })
        );
      });
      await flush();

      expect(submenu.hasAttribute('data-open')).toBe(true);
      expect(document.querySelectorAll('[role="menu"]')).toHaveLength(2);

      // Selecting a preset inside the submenu snoozes the conversation and closes both menus.
      await act(async () => {
        oneHourRow!.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })
        );
      });
      await flush();

      expect(snoozed).toHaveLength(1);
      expect(snoozed[0]?.sessionId).toBe('s1');
      expect(document.querySelectorAll('[role="menu"]')).toHaveLength(0);
    } finally {
      await act(async () => {
        root.unmount();
      });
      controller.dispose();
      container.remove();
      Object.defineProperty(globalThis, 'PointerEvent', {
        configurable: true,
        value: prevPointerEvent,
      });
      (
        globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
      ).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
      Element.prototype.scrollIntoView = prevScrollIntoView;
      vi.useRealTimers();
    }
  });
});

describe('Today code blocks and node links in the editor', () => {
  async function mount(lines: string) {
    const { createTodayPageStoreCache } = await import('../src/providers/today-page-store-cache');
    const { TodayEditorController } =
      await import('../src/components/today/editor/today-editor-controller');
    const { getTodayDocId, parseTodayPasteText } = await import('@lody/shared');
    const cache = createTodayPageStoreCache({
      releaseDelayMs: 1000,
      idleCap: 2,
      setTimer: () => () => {},
      retryDelayMs: () => 1000,
      repo: {
        openDoc: async () => ({ doc: new LoroDoc(), joinRoom: async () => null }),
        isRegistered: async () => true,
        upsertDocMeta: async () => {},
        unloadDoc: async () => {},
        observeDocs: () => ({ docIds: [], unsubscribe: () => {} }),
      },
    });
    const store = await cache.acquire(getTodayDocId('me', '2026-12-17' as never));
    store.outline.paste({ kind: 'page-start' }, parseTodayPasteText(lines));
    const controller = new TodayEditorController(cache);
    controller.workspaceId = 'ws1';
    controller.workspaceSlug = 'acme';
    const root = document.createElement('div');
    root.contentEditable = 'true';
    document.body.append(root);
    const edit = (nodeId: string, caret: number | 'end') => {
      controller.activate(store, nodeId as never, caret);
      controller.attachRoot(root);
    };
    const press = async (key: string, init: KeyboardEventInit = {}) => {
      window.getSelection()?.removeAllRanges();
      root.dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    };
    const paste = async (text: string) => {
      const { PASTE_COMMAND } = await import('lexical');
      const event = new Event('paste', { cancelable: true }) as ClipboardEvent;
      Object.defineProperty(event, 'clipboardData', {
        value: { getData: (type: string) => (type === 'text/plain' ? text : '') },
      });
      controller.editor.dispatchCommand(PASTE_COMMAND, event);
      await Promise.resolve();
      await Promise.resolve();
    };
    const rows = () => store.getSnapshot().visible;
    const done = () => {
      controller.dispose();
      root.remove();
    };
    return { store, controller, root, edit, press, paste, rows, done };
  }
  const mod = navigator.platform.includes('Mac') ? { metaKey: true } : { ctrlKey: true };

  it('``` and Enter in an empty node starts a code block that takes Enter and Tab as text', async () => {
    const ctx = await mount('```ts');
    const id = ctx.rows()[0]!.id;
    ctx.edit(id, 'end');
    await ctx.press('Enter');
    expect(ctx.rows()).toMatchObject([{ id, text: '', block: { kind: 'code', lang: 'ts' } }]);

    ctx.controller.editor.update(() => $getSelection()?.insertText('a'), { discrete: true });
    await ctx.press('Enter');
    await ctx.press('Tab');
    ctx.controller.editor.update(() => $getSelection()?.insertText('b'), { discrete: true });
    expect(ctx.rows()).toMatchObject([{ id, text: 'a\n  b', block: { kind: 'code' } }]);

    // Shift+Tab takes the indent back off the caret's line.
    await ctx.press('Tab', { shiftKey: true });
    expect(ctx.rows()[0]!.text).toBe('a\nb');
    ctx.done();
  });

  it('Mod+Enter leaves a code block for a new text node; Backspace in an empty block makes it text', async () => {
    const ctx = await mount('x');
    const id = ctx.rows()[0]!.id;
    ctx.store.outline.setBlock(id, { kind: 'code', lang: '' });
    ctx.edit(id, 'end');
    await ctx.press('Enter', mod);
    expect(ctx.rows().map((row) => [row.text, row.block?.kind ?? 'text'])).toEqual([
      ['x', 'code'],
      ['', 'text'],
    ]);
    expect(ctx.controller.getActive()?.nodeId).toBe(ctx.rows()[1]!.id);

    // Backspace at the start of the line below never merges it into the code.
    ctx.controller.attachRoot(null);
    ctx.edit(ctx.rows()[1]!.id, 0);
    await ctx.press('Backspace');
    expect(ctx.rows()).toHaveLength(1);
    expect(ctx.rows()[0]!.text).toBe('x');

    ctx.store.outline.replaceText(id, { text: '', mentions: [] });
    ctx.edit(id, 0);
    await ctx.press('Backspace');
    expect(ctx.rows()[0]!.block).toBeUndefined();
    ctx.done();
  });

  it('a pasted Today link of this workspace becomes a mention labelled with the node text', async () => {
    const ctx = await mount('target\nhere');
    const [target, here] = ctx.rows();
    ctx.edit(here!.id, 'end');
    const web = `https://lody.ai/acme/today?member=me&date=2026-12-17&workspace=ws1&focus=${encodeURIComponent(target!.id)}`;
    await ctx.paste(web);
    expect(ctx.rows()[1]!.mentions).toEqual([
      {
        start: 4,
        kind: 'today',
        id: `lody://today/me/2026-12-17?workspace=ws1&focus=${encodeURIComponent(target!.id)}`,
        label: 'target',
      },
    ]);

    ctx.done();
  });

  it('Copy link writes the https address in a cloud workspace and the lody link in a local one', async () => {
    const ctx = await mount('Plan <b>');
    const [row] = ctx.rows();
    ctx.controller.webLinks = true;
    const cloud = ctx.controller.nodeLink(ctx.store, row!.id)!;
    expect(cloud.label).toBe('Plan <b>');
    expect(cloud.url).toMatch(
      /^https?:\/\/[^/]+\/acme\/today\?member=me&date=2026-12-17&workspace=ws1&focus=/
    );
    ctx.controller.webLinks = false;
    expect(ctx.controller.nodeLink(ctx.store, row!.id)!.url).toBe(
      `lody://today/me/2026-12-17?workspace=ws1&focus=${encodeURIComponent(row!.id)}`
    );
    ctx.done();
  });

  it('Turn into makes text, to-dos, code and tables, each conversion one undo step', async () => {
    const ctx = await mount('Owner');
    ctx.controller.appendNode(ctx.store);
    ctx.store.undo.clear();
    const [word, empty] = ctx.rows();
    // An empty node becomes a 2×2 table whose first header cell edits next.
    ctx.controller.turnInto(ctx.store, empty!.id, 'table');
    expect(parseTodayTable(ctx.store.outline.getNode(empty!.id)!.text)).toEqual({
      header: ['', ''],
      align: [null, null],
      rows: [['', '']],
    });
    expect(ctx.controller.takePendingTableCell(ctx.store, empty!.id)).toEqual({ row: 0, col: 0 });
    expect(ctx.controller.takePendingTableCell(ctx.store, empty!.id)).toBeNull();
    ctx.store.undo.undo();
    expect(ctx.store.outline.getNode(empty!.id)).toMatchObject({ text: '' });
    expect(ctx.store.outline.getNode(empty!.id)!.block).toBeUndefined();

    // Other text becomes the first header cell; back to text keeps the projection.
    ctx.controller.turnInto(ctx.store, word!.id, 'table');
    expect(parseTodayTable(ctx.store.outline.getNode(word!.id)!.text)?.header).toEqual(['Owner']);
    ctx.controller.turnInto(ctx.store, word!.id, 'text');
    expect(ctx.store.outline.getNode(word!.id)).toMatchObject({ text: '| Owner |\n| --- |' });
    ctx.store.undo.undo();
    expect(ctx.store.outline.getNode(word!.id)!.block).toEqual({ kind: 'table' });

    ctx.controller.turnInto(ctx.store, word!.id, 'code');
    expect(ctx.store.outline.getNode(word!.id)!.block).toEqual({ kind: 'code', lang: '' });
    ctx.controller.setCodeLang(ctx.store, word!.id, 'Python script');
    expect(ctx.store.outline.getNode(word!.id)!.block).toEqual({ kind: 'code', lang: 'python' });
    ctx.store.undo.undo();
    expect(ctx.store.outline.getNode(word!.id)!.block).toEqual({ kind: 'code', lang: '' });
    ctx.controller.turnInto(ctx.store, word!.id, 'todo');
    expect(ctx.store.outline.getNode(word!.id)).toMatchObject({ todo: 'todo' });
    expect(ctx.store.outline.getNode(word!.id)!.block).toBeUndefined();
    ctx.done();
  });

  it('a typed GFM header row and Enter becomes a table in one undo step', async () => {
    const { todayTypedTableHeader } =
      await import('../src/components/today/editor/today-editor-controller');
    expect(todayTypedTableHeader('| Owner | Due |')).toEqual(['Owner', 'Due']);
    expect(todayTypedTableHeader('| a \\| b | c |')).toEqual(['a | b', 'c']);
    expect(todayTypedTableHeader('| a\\|b || c |')).toEqual(['a|b', '', 'c']);
    expect(todayTypedTableHeader('| a\\|b |')).toBeNull();
    expect(todayTypedTableHeader('| one |')).toBeNull();
    expect(todayTypedTableHeader('a | b')).toBeNull();
    const ctx = await mount('| Owner | Due |');
    const id = ctx.rows()[0]!.id;
    ctx.edit(id, 'end');
    await ctx.press('Enter');
    expect(ctx.rows()).toHaveLength(1);
    expect(parseTodayTable(ctx.rows()[0]!.text)).toEqual({
      header: ['Owner', 'Due'],
      align: [null, null],
      rows: [['', '']],
    });
    expect(ctx.controller.getActive()).toBeNull();
    expect(ctx.controller.takePendingTableCell(ctx.store, id)).toEqual({ row: 1, col: 0 });
    ctx.store.undo.undo();
    expect(ctx.rows()[0]).toMatchObject({ text: '| Owner | Due |' });
    expect(ctx.rows()[0]!.block).toBeUndefined();
    ctx.done();
  });

  it('a third Enter on two blank trailing lines leaves the code block in one undo step', async () => {
    const ctx = await mount('x');
    const id = ctx.rows()[0]!.id;
    ctx.store.outline.setBlock(id, { kind: 'code', lang: '' });
    ctx.store.undo.clear();
    ctx.edit(id, 'end');
    await ctx.press('Enter');
    await ctx.press('Enter');
    expect(ctx.rows()).toHaveLength(1);
    await ctx.press('Enter');
    expect(ctx.rows().map((row) => [row.text, row.block?.kind ?? 'text'])).toEqual([
      ['x', 'code'],
      ['', 'text'],
    ]);
    expect(ctx.controller.getActive()?.nodeId).toBe(ctx.rows()[1]!.id);
    ctx.store.undo.undo();
    expect(ctx.rows().map((row) => row.text)).toEqual(['x\n\n']);
    ctx.done();
  });

  it('the "+" after the last node adds an empty top-level node and edits it', async () => {
    const ctx = await mount('a\n  b');
    ctx.controller.appendNode(ctx.store);
    expect(ctx.rows().map((row) => [row.text, row.depth])).toEqual([
      ['a', 0],
      ['b', 1],
      ['', 0],
    ]);
    expect(ctx.controller.getActive()?.nodeId).toBe(ctx.rows()[2]!.id);
    ctx.done();
  });

  it('Markdown in text/plain wins over the HTML a chat UI puts beside it', async () => {
    const ctx = await mount('here');
    ctx.edit(ctx.rows()[0]!.id, 'end');
    const { PASTE_COMMAND } = await import('lexical');
    const event = new Event('paste', { cancelable: true }) as ClipboardEvent;
    const markdown = '## Plan\n- ship\n\n```ts\nconst a = 1;\n```';
    Object.defineProperty(event, 'clipboardData', {
      value: {
        types: ['text/html', 'text/plain'],
        getData: (type: string) =>
          type === 'text/plain'
            ? markdown
            : type === 'text/html'
              ? '<h2>Plan</h2><ul><li>ship</li></ul><pre>const a = 1;</pre>'
              : '',
      },
    });
    ctx.controller.editor.dispatchCommand(PASTE_COMMAND, event);
    await Promise.resolve();
    await Promise.resolve();
    expect(ctx.rows().map((row) => [row.text, row.block?.kind ?? 'text'])).toEqual([
      ['herePlan', 'text'],
      ['ship', 'text'],
      ['const a = 1;', 'code'],
    ]);
    ctx.done();
  });

  it('a table cell edits in place: Enter writes it, Tab on the last cell adds a row, one undo step each', async () => {
    const { parseTodayPaste } = await import('@lody/shared');
    const ctx = await mount('x');
    ctx.store.outline.paste(
      { kind: 'page-end' },
      parseTodayPaste('| a | b |\n| --- | --- |\n| 1 | 2 |\n\n## Notes\n- one')
    );
    const table = ctx.rows().find((row) => row.block?.kind === 'table')!;
    const cells = () => {
      const view = ctx.store.outline.getNode(table.id)!;
      return parseTodayTable(view.text);
    };
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement('div');
    document.body.append(host);
    const reactRoot = createRoot(host);
    const cache = {
      peek: () => ctx.store,
      acquire: async () => ctx.store,
      releaseRef: () => {},
    } as unknown as TodayPageStoreCache;
    const render = () =>
      reactRoot.render(
        withTestI18n(
          createElement(
            TodayEditorContext.Provider,
            { value: ctx.controller },
            createElement(TodayDaySection, {
              cache,
              userId: 'me',
              date: '2026-12-17' as never,
              today: '2026-12-17' as never,
              isTop: true,
              onEmptyChange: () => {},
            })
          ),
          createTestI18n()
        )
      );
    await act(async () => render());
    const cell = (at: string) =>
      host.querySelector<HTMLElement>(`[data-today-table-cell="${at}"]`)!;
    const input = () => host.querySelector<HTMLTextAreaElement>('textarea')!;
    const key = async (key: string, init: KeyboardEventInit = {}) =>
      act(async () => {
        input().dispatchEvent(
          new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
        );
      });
    const type = (value: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(input(), value);
    };

    await act(async () => {
      cell('1:0').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
    });
    expect(input().value).toBe('1');
    type('one');
    await key('Enter');
    expect(cells()?.rows).toEqual([['one', '2']]);
    expect(host.querySelector('textarea')).toBeNull();

    // Tab from the last cell writes it and adds a body row, editing its first cell.
    await act(async () => {
      cell('1:1').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
    });
    type('two');
    await key('Tab');
    expect(cells()?.rows).toEqual([
      ['one', 'two'],
      ['', ''],
    ]);
    expect(input().closest('[data-today-table-cell]')!.getAttribute('data-today-table-cell')).toBe(
      '2:0'
    );
    await key('Escape');

    // The structure holds the table; the node text is only its projection.
    const data = ctx.store.outline.getNode(table.id)!;
    expect(data.block?.kind).toBe('table');
    ctx.store.undo.undo();
    expect(cells()?.rows).toEqual([['one', 'two']]);
    ctx.store.undo.undo();
    expect(cells()?.rows).toEqual([['one', '2']]);
    ctx.store.undo.undo();
    expect(cells()?.rows).toEqual([['1', '2']]);
    act(() => reactRoot.unmount());
    host.remove();
    ctx.done();
  });

  it('clicking another cell in the same table commits the current edit and Escape cancels only the active cell', async () => {
    const ctx = await mount('');
    ctx.controller.appendNode(ctx.store);
    const rowId = ctx.rows()[0]!.id;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement('div');
    document.body.append(host);
    const reactRoot = createRoot(host);
    const cache = {
      peek: () => ctx.store,
      acquire: async () => ctx.store,
      releaseRef: () => {},
    } as unknown as TodayPageStoreCache;
    await act(async () => {
      reactRoot.render(
        withTestI18n(
          createElement(
            TodayEditorContext.Provider,
            { value: ctx.controller },
            createElement(TodayDaySection, {
              cache,
              userId: 'me',
              date: '2026-12-17' as never,
              today: '2026-12-17' as never,
              isTop: true,
              onEmptyChange: () => {},
            })
          ),
          createTestI18n()
        )
      );
    });
    const cell = (at: string) =>
      host.querySelector<HTMLElement>(`[data-today-table-cell="${at}"]`)!;
    const input = () => host.querySelector<HTMLTextAreaElement>('textarea')!;
    const type = (value: string) => {
      const target = input();
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(target, value);
      target.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const key = async (name: string) =>
      act(async () => {
        input().dispatchEvent(
          new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })
        );
      });
    const clickCell = async (at: string) =>
      act(async () => {
        cell(at).dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
      });

    // Turn into → Table starts editing the first header cell (0:0).
    await act(async () => {
      ctx.controller.turnInto(ctx.store, rowId, 'table');
    });
    expect(input().closest('[data-today-table-cell]')!.getAttribute('data-today-table-cell')).toBe(
      '0:0'
    );
    await act(async () => type('Owner'));

    // Clicking the second header cell commits "Owner" and starts editing 0:1.
    await clickCell('0:1');
    expect(input().closest('[data-today-table-cell]')!.getAttribute('data-today-table-cell')).toBe(
      '0:1'
    );
    expect(parseTodayTable(ctx.store.outline.getNode(rowId)!.text)?.header).toEqual(['Owner', '']);
    await act(async () => type('Due'));
    await key('Enter');
    expect(parseTodayTable(ctx.store.outline.getNode(rowId)!.text)?.header).toEqual([
      'Owner',
      'Due',
    ]);

    // Clicking back into 0:0 confirms "Owner" was kept; modifying an existing cell
    // and clicking another cell commits the change; Escape in 0:1 cancels only 0:1.
    await clickCell('0:0');
    expect(input().value).toBe('Owner');
    await act(async () => type('Lead'));
    await clickCell('0:1');
    expect(input().value).toBe('Due');
    expect(parseTodayTable(ctx.store.outline.getNode(rowId)!.text)?.header).toEqual([
      'Lead',
      'Due',
    ]);
    await act(async () => type('Discarded'));
    await key('Escape');
    expect(host.querySelector('textarea')).toBeNull();
    expect(parseTodayTable(ctx.store.outline.getNode(rowId)!.text)?.header).toEqual([
      'Lead',
      'Due',
    ]);

    // Undo steps back one committed cell edit at a time ("Lead" -> "Owner").
    await act(async () => {
      ctx.store.undo.undo();
    });
    expect(parseTodayTable(ctx.store.outline.getNode(rowId)!.text)?.header).toEqual([
      'Owner',
      'Due',
    ]);

    // Converting back to text keeps the Markdown header "| Owner | Due |".
    await act(async () => {
      ctx.controller.turnInto(ctx.store, rowId, 'text');
    });
    expect(ctx.store.outline.getNode(rowId)!.text.split('\n')[0]).toBe('| Owner | Due |');

    act(() => reactRoot.unmount());
    host.remove();
    ctx.done();
  });

  it('a read-only controller writes no table, code language, block kind or image change', async () => {
    const { parseTodayPaste } = await import('@lody/shared');
    const ctx = await mount('x');
    ctx.store.outline.paste(
      { kind: 'page-end' },
      parseTodayPaste('| a | b |\n| --- | --- |\n| 1 | 2 |')
    );
    const tableId = ctx.rows().find((row) => row.block?.kind === 'table')!.id;
    const textId = ctx.rows()[0]!.id;
    const imageRef = {
      assetId: 'ta_01JRDVNYTESTAAAAAAAAAAAAAA',
      transport: 'cloud' as const,
      mime: 'image/jpeg' as const,
      bytes: 1000,
      width: 800,
      height: 600,
    };
    ctx.store.outline.setImage(textId, imageRef as never);
    const before = JSON.stringify(ctx.store.outline.getAllNodes());

    ctx.controller.readOnly = true;
    expect(ctx.controller.editTable(ctx.store, tableId, { type: 'insertColumn', index: 1 })).toBe(
      false
    );
    expect(
      ctx.controller.commitTableCell(ctx.store, tableId, { row: 1, col: 1 }, 'changed', 'next')
    ).toBeNull();
    ctx.controller.setCodeLang(ctx.store, tableId, 'ts');
    ctx.controller.setNodeBlockKind(ctx.store, textId, 'code');
    ctx.controller.setNodeImageWidth(ctx.store, textId, 320);
    ctx.controller.setNodeImageAlt(ctx.store, textId, 'renamed');
    ctx.controller.removeNodeImage(ctx.store, textId);
    expect(JSON.stringify(ctx.store.outline.getAllNodes())).toBe(before);

    // Writable again, the same calls change the page.
    ctx.controller.readOnly = false;
    ctx.controller.removeNodeImage(ctx.store, textId);
    expect(ctx.store.outline.getNode(textId)?.image).toBeUndefined();
    ctx.done();
  });

  it('row and column actions each write one table edit and one undo step', async () => {
    const { parseTodayPaste } = await import('@lody/shared');
    const ctx = await mount('x');
    ctx.store.outline.paste(
      { kind: 'page-end' },
      parseTodayPaste('| a | b |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |')
    );
    const id = ctx.rows().find((row) => row.block?.kind === 'table')!.id;
    const read = () => parseTodayTable(ctx.store.outline.getNode(id)!.text)!;
    ctx.controller.editTable(ctx.store, id, { type: 'moveRow', from: 2, to: 1 });
    ctx.controller.editTable(ctx.store, id, { type: 'insertColumn', index: 1 });
    ctx.controller.editTable(ctx.store, id, { type: 'align', col: 0, align: 'right' });
    expect(read()).toEqual({
      header: ['a', '', 'b'],
      align: ['right', null, null],
      rows: [
        ['3', '', '4'],
        ['1', '', '2'],
      ],
    });
    // The header row never goes, nor the last column.
    expect(ctx.controller.editTable(ctx.store, id, { type: 'deleteRow', row: 0 })).toBe(false);
    ctx.store.undo.undo();
    expect(read().align).toEqual([null, null, null]);
    ctx.store.undo.undo();
    expect(read().header).toEqual(['a', 'b']);
    ctx.store.undo.undo();
    expect(read().rows).toEqual([
      ['1', '2'],
      ['3', '4'],
    ]);
    ctx.done();
  });
});

describe('Today images in the editor', () => {
  // jsdom's Blob has no promise readers (uploads hash the picked bytes). Only
  // here: undici's Response takes any Blob with them for its own and streams it.
  const hadArrayBuffer = Object.getOwnPropertyDescriptor(Blob.prototype, 'arrayBuffer');
  beforeAll(() => {
    if (hadArrayBuffer) return;
    Object.defineProperty(Blob.prototype, 'arrayBuffer', {
      configurable: true,
      writable: true,
      value(this: Blob): Promise<ArrayBuffer> {
        return new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result as ArrayBuffer);
          reader.onerror = () => reject(reader.error);
          reader.readAsArrayBuffer(this);
        });
      },
    });
  });
  afterAll(() => {
    if (!hadArrayBuffer) delete (Blob.prototype as { arrayBuffer?: unknown }).arrayBuffer;
  });
  async function mount(lines: string) {
    const { createTodayPageStoreCache } = await import('../src/providers/today-page-store-cache');
    const { TodayEditorController } =
      await import('../src/components/today/editor/today-editor-controller');
    const { getTodayDocId, parseTodayPasteText } = await import('@lody/shared');
    const cache = createTodayPageStoreCache({
      releaseDelayMs: 1000,
      idleCap: 2,
      setTimer: () => () => {},
      retryDelayMs: () => 1000,
      repo: {
        openDoc: async () => ({ doc: new LoroDoc(), joinRoom: async () => null }),
        isRegistered: async () => true,
        upsertDocMeta: async () => {},
        unloadDoc: async () => {},
        observeDocs: () => ({ docIds: [], unsubscribe: () => {} }),
      },
    });
    const date = '2026-12-17' as never;
    const store = await cache.acquire(getTodayDocId('me', date));
    if (lines) store.outline.paste({ kind: 'page-start' }, parseTodayPasteText(lines));
    const controller = new TodayEditorController(cache);
    const unregister = controller.registerDay(date, store);
    controller.imageEnv = {
      workspaceId: 'ws1',
      storage: 'cloud',
      encrypted: false,
      localMachineId: null,
      token: () => 'token',
    };
    const failures: unknown[] = [];
    controller.onImageError = (error) => failures.push(error);
    controller.uploadStoredHoldMs = 0;
    controller.prepareImage = async (file) => {
      if (file.size === 0) throw new Error('rejected');
      return { blob: file, mime: 'image/png', width: 800, height: 600 };
    };
    const stored: string[] = [];
    controller.storeImage = async (_env, prepared, { assetId }) => {
      stored.push(assetId);
      return {
        assetId,
        transport: 'cloud',
        mime: 'image/png',
        bytes: prepared.blob.size,
        width: 800,
        height: 600,
      };
    };
    const rows = () => store.getSnapshot().visible;
    const done = () => {
      unregister();
      controller.dispose();
    };
    return { store, controller, rows, failures, stored, done };
  }
  let pngSeed = 0;
  /** A distinct picture per call unless `fill` repeats one. */
  const png = (size = 4, fill = ++pngSeed) =>
    new Blob([new Uint8Array(size).fill(fill % 256)], { type: 'image/png' });
  /** A store call the test settles, reporting progress on the way. */
  const gatedStore = (ctx: Awaited<ReturnType<typeof mount>>) => {
    const calls: {
      assetId: string;
      progress: (fraction: number) => void;
      succeed: () => void;
      fail: () => void;
    }[] = [];
    ctx.controller.storeImage = (_env, prepared, { assetId, onProgress }) =>
      new Promise((resolve, reject) => {
        calls.push({
          assetId,
          progress: (fraction) => onProgress?.(fraction),
          succeed: () =>
            resolve({
              assetId,
              transport: 'cloud',
              mime: 'image/png',
              bytes: prepared.blob.size,
              width: 800,
              height: 600,
            }),
          fail: () => reject(new TodayAssetError('unavailable', 'today_asset_http_503')),
        });
      });
    return calls;
  };
  const until = async (check: () => boolean) => {
    for (let turn = 0; turn < 50 && !check(); turn += 1) await Promise.resolve();
    for (let turn = 0; turn < 20 && !check(); turn += 1)
      await new Promise((resolve) => setTimeout(resolve, 0));
    expect(check()).toBe(true);
  };

  it('shows an upload with its progress at its node and writes nothing until it is stored', async () => {
    const ctx = await mount('Notes');
    const calls = gatedStore(ctx);
    const [notes] = ctx.rows();
    const pending = ctx.controller.insertImages(ctx.store, notes!.id, [png(), png()]);
    const list = () => ctx.controller.uploads.list(ctx.store, notes!.id);
    await until(() => calls.length === 2);
    expect(list().map((upload) => upload.phase)).toEqual(['uploading', 'uploading']);
    expect(ctx.controller.uploads.count).toBe(2);
    // Each image's digest runs on the thread pool, so the stores can start in either
    // order; find the upload this call drives instead of assuming it is the first.
    calls[0]!.progress(0.426);
    const driven = list().findIndex((upload) => upload.progress === 0.42);
    expect(driven).not.toBe(-1);
    expect(list()[1 - driven]!.progress).toBe(0);
    const inPageOrder = driven === 0 ? [calls[0]!, calls[1]!] : [calls[1]!, calls[0]!];
    calls[0]!.succeed();
    await until(() => list()[driven]!.phase === 'stored');
    // The batch waits for its other image: still nothing in the page.
    expect(ctx.rows()).toHaveLength(1);
    expect(ctx.store.outline.getAllNodes().some((node) => node.image)).toBe(false);
    calls[1]!.succeed();
    await pending;
    expect(ctx.rows().map((row) => row.image?.assetId)).toEqual([
      undefined,
      inPageOrder[0]!.assetId,
      inPageOrder[1]!.assetId,
    ]);
    expect(list()).toEqual([]);
    expect(ctx.controller.uploads.count).toBe(0);
    ctx.store.undo.undo();
    expect(ctx.rows()).toHaveLength(1);
    ctx.done();
  });

  it('keeps a failed upload pending, retries it under the same asset id, then writes it alone', async () => {
    const ctx = await mount('Notes');
    const calls = gatedStore(ctx);
    const [notes] = ctx.rows();
    const first = ctx.controller.insertImages(ctx.store, notes!.id, [png()]);
    await until(() => calls.length === 1);
    calls[0]!.fail();
    await first;
    const [failed] = ctx.controller.uploads.list(ctx.store, notes!.id);
    expect(failed).toMatchObject({ phase: 'failed', failure: 'unavailable' });
    expect(ctx.rows()).toHaveLength(1);
    expect(ctx.failures).toHaveLength(1);
    const retried = ctx.controller.uploads.retry(failed!.id);
    await until(() => calls.length === 2);
    expect(calls[1]!.assetId).toBe(calls[0]!.assetId);
    calls[1]!.succeed();
    await retried;
    expect(ctx.rows()[1]!.image?.assetId).toBe(calls[0]!.assetId);
    expect(ctx.controller.uploads.count).toBe(0);
    ctx.done();
  });

  it('never writes an upload that was removed while it was running', async () => {
    const ctx = await mount('Notes');
    const calls = gatedStore(ctx);
    const [notes] = ctx.rows();
    const pending = ctx.controller.insertImages(ctx.store, notes!.id, [png()]);
    await until(() => calls.length === 1);
    const [upload] = ctx.controller.uploads.list(ctx.store, notes!.id);
    ctx.controller.uploads.remove(upload!.id);
    calls[0]!.succeed();
    await pending;
    expect(ctx.rows()).toHaveLength(1);
    expect(ctx.controller.uploads.count).toBe(0);
    ctx.done();
  });

  it('reuses the stored asset when the same picture is pasted again', async () => {
    const ctx = await mount('Notes');
    const [notes] = ctx.rows();
    await ctx.controller.insertImages(ctx.store, notes!.id, [png(4, 9)]);
    await ctx.controller.insertImages(ctx.store, notes!.id, [png(4, 9)]);
    expect(ctx.stored).toHaveLength(1);
    expect(ctx.rows().map((row) => row.image?.assetId)).toEqual([
      undefined,
      ctx.stored[0],
      ctx.stored[0],
    ]);
    ctx.done();
  });

  it('fills an empty node with the first image and adds the rest as siblings, as one undo step', async () => {
    const ctx = await mount('Notes');
    const [notes] = ctx.rows();
    ctx.store.outline.paste({ kind: 'after', nodeId: notes!.id }, [{ text: '', children: [] }]);
    const [, empty] = ctx.rows();
    await ctx.controller.insertImages(ctx.store, empty!.id, [png(), png(), png(0)]);
    const after = ctx.rows();
    expect(after.map((row) => [row.text, !!row.image])).toEqual([
      ['Notes', false],
      ['', true],
      ['', true],
    ]);
    expect(after[1]!.id).toBe(empty!.id);
    expect(ctx.failures).toHaveLength(1);
    ctx.store.undo.undo();
    expect(ctx.rows().map((row) => !!row.image)).toEqual([false, false]);
    ctx.done();
  });

  it('puts images after a node with text, and resizes then removes one as single undo steps', async () => {
    const ctx = await mount('Notes');
    const [notes] = ctx.rows();
    await ctx.controller.insertImages(ctx.store, notes!.id, [png()]);
    const [, imageRow] = ctx.rows();
    expect(ctx.rows()[0]!.image).toBeUndefined();
    expect(imageRow!.image).toMatchObject({ width: 800, height: 600 });
    ctx.controller.setNodeImageWidth(ctx.store, imageRow!.id, 320);
    expect(ctx.store.outline.getNode(imageRow!.id)?.image).toMatchObject({ displayWidth: 320 });
    ctx.controller.setNodeImageWidth(ctx.store, imageRow!.id, 300);
    ctx.store.undo.undo();
    expect(ctx.store.outline.getNode(imageRow!.id)?.image?.displayWidth).toBe(320);
    // Reset to the natural width, also dropping a free height another client wrote.
    ctx.store.outline.setImage(imageRow!.id, {
      ...ctx.store.outline.getNode(imageRow!.id)!.image!,
      displayHeight: 100,
    });
    ctx.controller.setNodeImageWidth(ctx.store, imageRow!.id, undefined);
    const reset = ctx.store.outline.getNode(imageRow!.id)?.image;
    expect(reset?.displayWidth).toBeUndefined();
    expect(reset?.displayHeight).toBeUndefined();
    ctx.controller.removeNodeImage(ctx.store, imageRow!.id);
    expect(ctx.store.outline.getNode(imageRow!.id)?.image).toBeUndefined();
    ctx.done();
  });

  it('writes nothing when the page closed while uploading', async () => {
    const ctx = await mount('Notes');
    const [notes] = ctx.rows();
    const pending = ctx.controller.insertImages(ctx.store, notes!.id, [png()]);
    ctx.done();
    await pending;
    expect(ctx.rows()).toHaveLength(1);
  });
});

describe('Today asset upload progress over HTTP', () => {
  /** An XHR that answers like the upload route, reporting body progress first. */
  const fakeXhr = (status: number, steps: number[], body: unknown) => {
    const sent: { url: string; headers: Record<string, string> }[] = [];
    class FakeXhr {
      upload: { onprogress: ((event: { loaded: number }) => void) | null } = { onprogress: null };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      status = 0;
      responseText = '';
      private url = '';
      private headers: Record<string, string> = {};
      open(_method: string, url: string) {
        this.url = url;
      }
      setRequestHeader(name: string, value: string) {
        this.headers[name] = value;
      }
      getResponseHeader() {
        return 'application/json';
      }
      abort() {
        this.onabort?.();
      }
      send() {
        sent.push({ url: this.url, headers: this.headers });
        queueMicrotask(() => {
          for (const loaded of steps) this.upload.onprogress?.({ loaded });
          this.status = status;
          this.responseText = JSON.stringify(body);
          this.onload?.();
        });
      }
    }
    return { XHR: FakeXhr as unknown as typeof XMLHttpRequest, sent };
  };

  it('reports the bytes sent while a plaintext image uploads, then checks the receipt', async () => {
    const { createTodayAssetHttpTransport } = await import('@lody/cloud-api/today-assets');
    const { createTodayAssetId, uploadTodayAsset } = await import('@lody/shared');
    const assetId = createTodayAssetId(7);
    const bytes = new Uint8Array(1000);
    const { XHR, sent } = fakeXhr(200, [250, 900, 1200], {
      asset: { assetId, mime: 'image/png', bytes: 1000 },
    });
    const transport = createTodayAssetHttpTransport({
      apiBaseUrl: 'https://api.example',
      token: async () => 'tok',
      xhr: XHR,
    });
    const progress: number[] = [];
    await uploadTodayAsset({
      transport,
      workspaceId: 'ws1',
      assetId,
      mime: 'image/png',
      bytes,
      encrypted: false,
      onProgress: (sentBytes, total) => progress.push(sentBytes / total),
    });
    expect(progress).toEqual([0.25, 0.9, 1, 1]);
    expect(sent).toEqual([
      {
        url: 'https://api.example/api/workspaces/ws1/today-assets/upload',
        headers: { Authorization: 'Bearer tok' },
      },
    ]);
    const refused = fakeXhr(413, [100], {});
    await expect(
      uploadTodayAsset({
        transport: createTodayAssetHttpTransport({
          apiBaseUrl: 'https://api.example',
          token: async () => 'tok',
          xhr: refused.XHR,
        }),
        workspaceId: 'ws1',
        assetId,
        mime: 'image/png',
        bytes,
        encrypted: false,
        onProgress: () => {},
      })
    ).rejects.toMatchObject({ reason: 'too-large' });
  });
});

describe('Today image compression before upload', () => {
  type Encode = { width: number; height: number; mime: string; quality: number };
  /**
   * Encoded size is area × quality × `perPixel`; `webp: false` mimics Safari,
   * whose encoder answers a WebP request with PNG.
   */
  const codec = (
    source: { width: number; height: number; hasAlpha?: boolean },
    options: { webp?: boolean; perPixel?: number } = {}
  ) => {
    const calls: Encode[] = [];
    const thumbs: number[] = [];
    return {
      calls,
      thumbs,
      measure: async () => source,
      encode: async (_blob: Blob, target: Encode) => {
        calls.push(target);
        const type =
          target.mime === 'image/webp' && options.webp === false ? 'image/png' : target.mime;
        const size = Math.round(
          target.width * target.height * target.quality * (options.perPixel ?? 0.5)
        );
        return new Blob([new Uint8Array(size)], { type });
      },
      pixels: async (_blob: Blob, maxSide: number) => {
        thumbs.push(maxSide);
        const rgba = new Uint8Array(4 * 4 * 4);
        for (let index = 0; index < rgba.length; index += 4) rgba.set([200, 80, 40, 255], index);
        return { width: 4, height: 4, rgba };
      },
    };
  };
  const file = (bytes: number, type = 'image/png') => new Blob([new Uint8Array(bytes)], { type });
  const MB = 1024 * 1024;

  it('uploads small images unchanged with a ThumbHash, and refuses what §3 refuses', async () => {
    const { prepareTodayImage, todayThumbHashDataUrl } =
      await import('../src/components/today/today-image-assets');
    const { rgbaToThumbHash } = await import('thumbhash');
    const small = file(1000, 'image/jpeg');
    const fake = codec({ width: 800, height: 600 });
    const prepared = await prepareTodayImage(small, fake);
    expect(prepared).toMatchObject({ blob: small, mime: 'image/jpeg', width: 800, height: 600 });
    expect(fake.calls).toEqual([]);
    // The hash of the image scaled to ≤ 100 px, as standard base64.
    expect(fake.thumbs).toEqual([100]);
    const rgba = new Uint8Array(64);
    for (let index = 0; index < 64; index += 4) rgba.set([200, 80, 40, 255], index);
    expect(prepared.thumbhash).toBe(btoa(String.fromCharCode(...rgbaToThumbHash(4, 4, rgba))));
    expect(todayThumbHashDataUrl(prepared.thumbhash)).toMatch(/^data:image\/png;base64,/);
    expect(todayThumbHashDataUrl('not base64!')).toBeNull();

    await expect(
      prepareTodayImage(file(10, 'image/svg+xml'), codec({ width: 1, height: 1 }))
    ).rejects.toMatchObject({ reason: 'unsupported-type' });
    await expect(
      prepareTodayImage(file(10 * MB + 1, 'image/gif'), codec({ width: 1, height: 1 }))
    ).rejects.toMatchObject({ reason: 'too-large' });
    await expect(
      prepareTodayImage(file(50 * MB + 1, 'image/jpeg'), codec({ width: 100, height: 100 }))
    ).rejects.toMatchObject({ reason: 'too-large' });
  });

  it('tries lossless first for PNG, then WebP, falling back to JPEG when the output type is not WebP', async () => {
    const { prepareTodayImage } = await import('../src/components/today/today-image-assets');
    // A screenshot whose lossless encode fits stays PNG at the planned size.
    const shot = codec({ width: 3000, height: 2000 }, { perPixel: 0.8 });
    expect(await prepareTodayImage(file(6 * MB), shot)).toMatchObject({
      mime: 'image/png',
      width: 3000,
      height: 2000,
    });
    expect(shot.calls).toEqual([{ width: 3000, height: 2000, mime: 'image/png', quality: 1 }]);

    // A photo too big losslessly goes lossy; Safari's PNG answer switches to JPEG.
    const safari = codec({ width: 6000, height: 3000 }, { webp: false });
    const photo = await prepareTodayImage(file(20 * MB, 'image/jpeg'), safari);
    expect(photo).toMatchObject({ mime: 'image/jpeg', width: 4096, height: 2048 });
    expect(safari.calls.slice(0, 2).map((call) => [call.mime, call.quality])).toEqual([
      ['image/webp', 0.92],
      ['image/jpeg', 0.92],
    ]);
    expect(safari.calls.slice(2).every((call) => call.mime === 'image/jpeg')).toBe(true);
  });

  it('bisects quality within 0.6–0.92 before it scales down by 0.85 steps', async () => {
    const { prepareTodayImage } = await import('../src/components/today/today-image-assets');
    // 4000² (the 16 MP budget) at 0.5 bytes a pixel fits 5 MB only up to quality 0.655.
    const bisect = codec({ width: 4000, height: 4000 });
    const fitted = await prepareTodayImage(file(30 * MB, 'image/jpeg'), bisect);
    expect(fitted).toMatchObject({ mime: 'image/webp', width: 4000 });
    expect(fitted.blob.size).toBeLessThanOrEqual(5 * MB);
    const quality = bisect.calls.at(-1)!.quality;
    const chosen = bisect.calls.find((call) => {
      const size = Math.round(call.width * call.height * call.quality * 0.5);
      return size === fitted.blob.size;
    })!.quality;
    expect(chosen).toBeGreaterThan(0.6);
    expect(chosen).toBeLessThanOrEqual(0.655);
    expect(quality).toBeGreaterThanOrEqual(0.6);
    expect(bisect.calls.every((call) => call.width === 4000)).toBe(true);

    // Even quality 0.6 is too big at 1 byte a pixel: scale by 0.85 until it fits.
    const scale = codec({ width: 4000, height: 4000 }, { perPixel: 1 });
    const scaled = await prepareTodayImage(file(30 * MB, 'image/jpeg'), scale);
    expect([...new Set(scale.calls.map((call) => call.width))]).toEqual([4000, 3400, 2890]);
    expect(scaled).toMatchObject({ width: 2890, height: 2890 });
    expect(scaled.blob.size).toBeLessThanOrEqual(5 * MB);
  });

  it('draws the stored ThumbHash in the reserved box until the picture loads', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const { prepareTodayImage, seedTodayImage } =
      await import('../src/components/today/today-image-assets');
    const { TodayImageView } = await import('../src/components/today/today-image-view');
    const { thumbhash } = await prepareTodayImage(
      file(1000, 'image/jpeg'),
      codec({ width: 800, height: 600 })
    );
    const image = {
      assetId: 'a_thumbhashview01',
      transport: 'cloud' as const,
      mime: 'image/jpeg' as const,
      bytes: 1000,
      width: 800,
      height: 600,
      thumbhash,
    };
    const env = {
      workspaceId: 'ws1',
      storage: 'cloud' as const,
      encrypted: false,
      localMachineId: null,
      token: () => 'token',
    };
    seedTodayImage('ws1', image, new Blob([new Uint8Array(4)], { type: 'image/jpeg' }));
    class Observer {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    }
    vi.stubGlobal('ResizeObserver', Observer);
    vi.stubGlobal('IntersectionObserver', Observer);
    const host = document.createElement('div');
    document.body.append(host);
    const reactRoot = createRoot(host);
    await act(async () =>
      reactRoot.render(
        withTestI18n(createElement(TodayImageView, { image, env }), createTestI18n())
      )
    );
    const placeholder = () => host.querySelector('[data-today-image-thumbhash]');
    expect(placeholder()?.getAttribute('src')).toMatch(/^data:image\/png;base64,/);
    const picture = [...host.querySelectorAll('img')].find((img) => img !== placeholder())!;
    await act(async () => void picture.dispatchEvent(new Event('load')));
    expect(placeholder()).toBeNull();
    act(() => reactRoot.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it('on touch screens a tap shows the image toolbar, and a tap elsewhere hides it', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const { seedTodayImage } = await import('../src/components/today/today-image-assets');
    const { TodayImageView } = await import('../src/components/today/today-image-view');
    const image = {
      assetId: 'a_touchtoolbar01',
      transport: 'cloud' as const,
      mime: 'image/png' as const,
      bytes: 4,
      width: 800,
      height: 600,
    };
    const env = {
      workspaceId: 'ws1',
      storage: 'cloud' as const,
      encrypted: false,
      localMachineId: null,
      token: () => 'token',
    };
    seedTodayImage('ws1', image, new Blob([new Uint8Array(4)], { type: 'image/png' }));
    class Observer {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    }
    vi.stubGlobal('ResizeObserver', Observer);
    vi.stubGlobal('IntersectionObserver', Observer);
    const host = document.createElement('div');
    const outside = document.createElement('button');
    document.body.append(host, outside);
    const reactRoot = createRoot(host);
    const render = (touch: boolean) =>
      act(async () =>
        reactRoot.render(
          withTestI18n(
            createElement(TodayImageView, { image, env, touch, onRemove: () => {} }),
            createTestI18n()
          )
        )
      );
    const toolbar = () => host.querySelector('[data-today-image-toolbar]');
    const frame = () => host.querySelector<HTMLElement>('[role="button"]')!;
    await render(false);
    // Desktop: the toolbar is always laid out (CSS shows it on hover or focus).
    expect(toolbar()).not.toBeNull();
    await render(true);
    expect(toolbar()).toBeNull();
    await act(async () => frame().click());
    expect(toolbar()).not.toBeNull();
    // The tap showed the toolbar instead of opening the viewer.
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => {
      outside.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    });
    expect(toolbar()).toBeNull();
    act(() => reactRoot.unmount());
    host.remove();
    outside.remove();
    vi.unstubAllGlobals();
  });

  it('names a downloaded image after its alt text, safely, with the stored type', async () => {
    const { todayImageFileName } = await import('../src/components/today/today-image-assets');
    const ref = { assetId: 'ta_01JTEST', mime: 'image/jpeg' };
    expect(todayImageFileName(ref)).toBe('ta_01JTEST.jpg');
    expect(todayImageFileName({ ...ref, alt: 'Q3 / plan: "final"?' })).toBe('Q3 plan final.jpg');
    expect(todayImageFileName({ ...ref, alt: '../../etc/passwd' })).toBe('etc passwd.jpg');
    expect(todayImageFileName({ ...ref, alt: 'shot.JPG' })).toBe('shot.JPG');
    expect(todayImageFileName({ ...ref, alt: '   ' })).toBe('ta_01JTEST.jpg');
  });

  it('keeps the original when it is within the limits and the re-encode saves under 10 %', async () => {
    const { prepareTodayImage } = await import('../src/components/today/today-image-assets');
    const original = file(5.5 * MB, 'image/jpeg');
    // 2000² at quality 0.92 encodes to ~5.07 MB: fits, but saves only ~8 %.
    const kept = await prepareTodayImage(
      original,
      codec({ width: 2000, height: 2000 }, { perPixel: 1.445 })
    );
    expect(kept.blob).toBe(original);
    // A bigger saving uploads the re-encode.
    const smaller = await prepareTodayImage(original, codec({ width: 2000, height: 2000 }));
    expect(smaller.blob).not.toBe(original);
    expect(smaller.mime).toBe('image/webp');
  });
});
