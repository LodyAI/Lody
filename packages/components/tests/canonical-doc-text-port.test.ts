// @vitest-environment jsdom
import { $getRoot, $getSelection, $isRangeSelection, createEditor } from 'lexical';
import { registerPlainText } from '@lexical/plain-text';
import { afterEach, describe, expect, it } from 'vitest';
import { createCanonicalDocTextPort } from '../src/components/today/editor/canonical-doc-text-port';
import { bindTodayTextPort } from '../src/components/today/editor/today-text-binding';
import {
  CanonicalDocRpcError,
  type CanonicalDocEditParams,
  type CanonicalDocEditResult,
  type CanonicalDocReadParams,
  type CanonicalDocReadResult,
  type CanonicalDocTransport,
} from '../src/providers/canonical-doc-registry';
import { $readSelectionOffsets, $setSelectionOffsets } from '../src/ui/mention/composer-document';
import { MentionDecoratorNode } from '../src/ui/mention/mention-node';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('canonical-doc-text-port with real Lexical editor', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  function setup(options: {
    initialText: string;
    initialVersion: string;
    initialTicket: string | null;
    transport: CanonicalDocTransport;
    onConflict?: (err: unknown) => void;
  }) {
    const port = createCanonicalDocTextPort({
      workspaceId: 'lw_test',
      handle: 'h-1',
      anchor: 'anchor-1',
      initialText: { text: options.initialText, mentions: [] },
      initialVersion: options.initialVersion,
      initialTicket: options.initialTicket,
      transport: options.transport,
      onConflict: options.onConflict,
    });
    const root = document.createElement('div');
    root.contentEditable = 'true';
    document.body.append(root);
    const editor = createEditor({
      namespace: 'canonical-doc-text-port-test',
      nodes: [MentionDecoratorNode],
      onError: (error) => {
        throw error;
      },
    });
    editor.setRootElement(root);
    const binding = bindTodayTextPort({
      editor,
      port,
      isComposing: () => false,
    });
    cleanups.push(
      () => binding.dispose(),
      registerPlainText(editor),
      () => root.remove()
    );
    return { port, editor };
  }

  it('serializes rapid typing through single-use doc/edit tickets and refreshes via doc/read', async () => {
    const editCalls: CanonicalDocEditParams[] = [];
    const readCalls: CanonicalDocReadParams[] = [];
    const firstEdit = deferred<CanonicalDocEditResult>();
    const secondEdit = deferred<CanonicalDocEditResult>();
    let serverText = 'hello';
    let version = 'v1';

    const transport: CanonicalDocTransport = {
      open: async () => ({ handle: 'h-1' }),
      read: async (params): Promise<CanonicalDocReadResult> => {
        readCalls.push(params);
        version = 'v2';
        return {
          version,
          items: [
            {
              anchor: 'anchor-1',
              editable: true,
              depth: 0,
              text: serverText,
              truncated: false,
              todo: null,
              collapsed: false,
              hasChildren: false,
            },
          ],
          writable: true,
          appliedOperationIds: [],
          registered: true,
          next: null,
          operationId: 'ticket-2',
        };
      },
      edit: async (params) => {
        editCalls.push(params);
        if (editCalls.length === 1) {
          const res = await firstEdit.promise;
          serverText = 'hello!';
          return res;
        }
        const res = await secondEdit.promise;
        serverText = 'hello!?';
        return res;
      },
      close: async () => {},
    };

    const { port, editor } = setup({
      initialText: 'hello',
      initialVersion: 'v1',
      initialTicket: 'ticket-1',
      transport,
    });

    // Two rapid keystrokes while the first edit is still in flight.
    editor.update(() => $setSelectionOffsets(5), { discrete: true });
    editor.update(
      () => {
        const sel = $getSelection();
        if ($isRangeSelection(sel)) sel.insertText('!');
      },
      { discrete: true }
    );
    editor.update(
      () => {
        const sel = $getSelection();
        if ($isRangeSelection(sel)) sel.insertText('?');
      },
      { discrete: true }
    );

    // Confirm-at-once: editor and port immediately show both keystrokes.
    expect(editor.getEditorState().read(() => $getRoot().getTextContent())).toBe('hello!?');
    expect(port.read().text).toBe('hello!?');

    // Only the first edit is in flight until it completes and consumes ticket-1.
    expect(editCalls).toHaveLength(1);
    expect(editCalls[0]).toEqual({
      workspaceId: 'lw_test',
      handle: 'h-1',
      version: 'v1',
      operationId: 'ticket-1',
      change: { kind: 'replace', anchor: 'anchor-1', start: 5, end: 5, text: '!' },
    });

    firstEdit.resolve({ operationId: 'ticket-1', state: 'saved', anchor: 'anchor-1' });
    await viWaitFor(() => editCalls.length === 2);

    expect(readCalls).toEqual([{ workspaceId: 'lw_test', handle: 'h-1', anchor: 'anchor-1' }]);
    expect(editCalls[1]).toEqual({
      workspaceId: 'lw_test',
      handle: 'h-1',
      version: 'v2',
      operationId: 'ticket-2',
      change: { kind: 'replace', anchor: 'anchor-1', start: 6, end: 6, text: '?' },
    });

    secondEdit.resolve({ operationId: 'ticket-2', state: 'saved', anchor: 'anchor-1' });
    await port.flushPendingEdits();

    expect(port.getVersion()).toBe('v2');
    expect(port.getTicket()).toBeNull();
    expect(editor.getEditorState().read(() => $getRoot().getTextContent())).toBe('hello!?');
  });

  it('applies remote peer page updates and shifts the Lexical caret', () => {
    const transport: CanonicalDocTransport = {
      open: async () => ({ handle: 'h-1' }),
      read: async () => {
        throw new Error('unexpected read');
      },
      edit: async () => {
        throw new Error('unexpected edit');
      },
      close: async () => {},
    };

    const { port, editor } = setup({
      initialText: 'world',
      initialVersion: 'v1',
      initialTicket: 'ticket-1',
      transport,
    });

    editor.update(() => $setSelectionOffsets(5), { discrete: true });
    port.applyRemotePage({ text: 'hello world', mentions: [] }, 'v2', 'ticket-2');

    expect(editor.getEditorState().read(() => $getRoot().getTextContent())).toBe('hello world');
    expect(editor.getEditorState().read(() => $readSelectionOffsets())).toEqual({
      start: 11,
      end: 11,
    });
    expect(port.getVersion()).toBe('v2');
    expect(port.getTicket()).toBe('ticket-2');
  });

  it('rolls back optimistic text and calls onConflict when server rejects an edit', async () => {
    const conflicts: unknown[] = [];
    const transport: CanonicalDocTransport = {
      open: async () => ({ handle: 'h-1' }),
      read: async () => ({
        version: 'v3',
        items: [
          {
            anchor: 'anchor-1',
            editable: true,
            depth: 0,
            text: 'server truth',
            truncated: false,
            todo: null,
            collapsed: false,
            hasChildren: false,
          },
        ],
        writable: true,
        appliedOperationIds: [],
        registered: true,
        next: null,
        operationId: 'ticket-3',
      }),
      edit: async () => {
        throw new CanonicalDocRpcError('stale', 'document changed', { rpcCode: -32004 });
      },
      close: async () => {},
    };

    const { port, editor } = setup({
      initialText: 'local start',
      initialVersion: 'v1',
      initialTicket: 'ticket-1',
      transport,
      onConflict: (err) => conflicts.push(err),
    });

    editor.update(() => $setSelectionOffsets(11), { discrete: true });
    editor.update(
      () => {
        const sel = $getSelection();
        if ($isRangeSelection(sel)) sel.insertText('!');
      },
      { discrete: true }
    );
    expect(editor.getEditorState().read(() => $getRoot().getTextContent())).toBe('local start!');

    await port.flushPendingEdits();

    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toBeInstanceOf(CanonicalDocRpcError);
    expect((conflicts[0] as CanonicalDocRpcError).code).toBe('stale');
    expect(editor.getEditorState().read(() => $getRoot().getTextContent())).toBe('server truth');
    expect(port.read().text).toBe('server truth');
    expect(port.getVersion()).toBe('v3');
    expect(port.getTicket()).toBe('ticket-3');
  });

  it('rolls back when doc/edit returns conflict state instead of throwing', async () => {
    const conflicts: unknown[] = [];
    const transport: CanonicalDocTransport = {
      open: async () => ({ handle: 'h-1' }),
      read: async () => ({
        version: 'v4',
        items: [
          {
            anchor: 'anchor-1',
            editable: true,
            depth: 0,
            text: 'remote wins',
            truncated: false,
            todo: null,
            collapsed: false,
            hasChildren: false,
          },
        ],
        writable: true,
        appliedOperationIds: [],
        registered: true,
        next: null,
        operationId: 'ticket-4',
      }),
      edit: async () => ({
        operationId: 'ticket-1',
        state: 'conflict',
        anchor: null,
      }),
      close: async () => {},
    };

    const { port, editor } = setup({
      initialText: 'draft',
      initialVersion: 'v1',
      initialTicket: 'ticket-1',
      transport,
      onConflict: (err) => conflicts.push(err),
    });

    editor.update(() => $setSelectionOffsets(5), { discrete: true });
    editor.update(
      () => {
        const sel = $getSelection();
        if ($isRangeSelection(sel)) sel.insertText(' edit');
      },
      { discrete: true }
    );
    await port.flushPendingEdits();

    expect(conflicts).toHaveLength(1);
    expect((conflicts[0] as CanonicalDocRpcError).code).toBe('stale');
    expect(editor.getEditorState().read(() => $getRoot().getTextContent())).toBe('remote wins');
  });
});

async function viWaitFor(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 50; i += 1) {
    if (predicate()) return;
    await Promise.resolve();
  }
  throw new Error('Timed out waiting for condition');
}
