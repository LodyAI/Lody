// @vitest-environment jsdom
// A failed pending send is an ordinary user message, not an error report: the
// same reason must appear exactly ONCE (on the attachment that failed), the
// message level must stay a short status, and an attachment that finished must
// not be dragged into the failure. Regressions here are what made the row read
// like a debug panel.

// A failed pending send is an ordinary user message, not an error report: the
// same reason must appear exactly ONCE (on the attachment that failed), the
// message level must stay a short status, and an attachment that finished must
// not be dragged into the failure. Regressions here are what made the row read
// like a debug panel.
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  inputBlocksToHistoryItems,
  type SessionHistory,
  type SessionHistoryParsed,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';

import { Provider, createStore } from 'jotai';
import {
  addRpcDeliveredTurn,
  getRpcDeliveredTurnKey,
  rpcDeliveredTurnsAtom,
} from '../src/atoms/session-dispatch-delivery';

import { authTokenAtom, runtimeAtom } from '../src/atoms/runtime';
import { MessageRowView } from '../src/components/ai-gui/view';
import { ForceDesktopLayoutProvider } from '../src/hooks/use-mobile';

import {
  PendingMessageRow,
  SessionPendingMessages,
  useSessionPendingMessages,
} from '../src/components/chat/session-pending-messages';
import type { SessionAttachmentDraft } from '../src/lib/session-attachment-draft';
import { preparedDraftInput, snapshotAttachmentDrafts } from '../src/lib/session-attachment-draft';
import {
  extractPendingSendComposerDraft,
  mergeRestoredTextAndMentions,
  revokeRestoredDraftPreviews,
} from '../src/lib/pending-send-draft-restore';
import { getDroppedFileLocalPath } from '../src/lib/dropped-local-path';
import { formatAttachmentMentionToken } from '../src/components/mentions/mention-attachment-source';
import {
  createPendingSessionSends,
  type PendingSessionSend,
} from '../src/lib/session-pending-sends';
import {
  clearSessionImageCache,
  seedSessionImageCache,
  peekSessionImageUrl,
} from '../src/lib/session-image-cache';
import { currentWorkspaceIdAtom } from '../src/atoms/workspace-context';

import { initI18n } from '../src/i18n';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const REASON = 'Network error while preparing the file';
const sessionId = 'pending-row-session' as SessionId;

const readyImage: SessionAttachmentDraft = {
  id: 'ready-image',
  kind: 'image',
  source: new Blob(['image']),
  name: 'design.png',
  mimeType: 'image/png',
  lastModified: 0,
  ready: { type: 'image', imageId: 'uploaded', mimeType: 'image/png', sizeBytes: 16 },
  progress: 100,
};

const readyFile: SessionAttachmentDraft = {
  id: 'ready-file',
  kind: 'file',
  source: new Blob(['notes']),
  name: 'notes.md',
  mimeType: 'text/markdown',
  lastModified: 0,
  ready: { type: 'file', fileId: 'uploaded-file', fileName: 'notes.md', sizeBytes: 5 },
  progress: 100,
} as SessionAttachmentDraft;

const failedFile: SessionAttachmentDraft = {
  id: 'failed-file',
  kind: 'file',
  source: new Blob(['archive']),
  name: 'evidence.zip',
  mimeType: 'application/zip',
  lastModified: 0,
  error: REASON,
  progress: 0,
};

const record = (overrides: Partial<PendingSessionSend> = {}): PendingSessionSend =>
  ({
    id: 'pending-turn',
    sessionId,
    workspaceId: 'pending-row-workspace' as WorkspaceId,
    sequence: 1,
    attachments: [],
    entry: {
      id: 'pending-turn',
      role: 'user',
      userId: 'tester',
      timestamp: '2026-09-15T00:00:00.000Z',
      status: 'pending',
      read: false,
      finished: true,
      items: [{ type: 'text', text: 'Take a look at these.' }],
      fileDiff: [],
    } as unknown as SessionHistory,
    delivery: { kind: 'dispatch' },
    ...overrides,
  }) as PendingSessionSend;

describe('PendingMessageRow failure presentation', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;
  const onRetry = vi.fn();
  const onCancel = vi.fn();

  it('shows already prepared media from the immutable message without attachment drafts', async () => {
    const identity = {
      workspaceId: 'pending-row-workspace' as WorkspaceId,
      sessionId,
      imageId: 'prepared-image',
    };
    await seedSessionImageCache(identity, new Blob(['image']));
    const base = record();
    const store = createStore();
    store.set(currentWorkspaceIdAtom, identity.workspaceId);
    store.set(authTokenAtom, 'synthetic-preview-token');
    const html = renderToStaticMarkup(
      createElement(
        Provider,
        { store },
        createElement(PendingMessageRow, {
          record: record({
            inputState: 'sending',
            persisted: true,
            historyBackend: 'roost',
            attachments: [],
            entry: {
              ...base.entry,
              items: inputBlocksToHistoryItems([
                { type: 'image', imageId: 'prepared-image', mimeType: 'image/png', sizeBytes: 5 },
                {
                  type: 'file',
                  fileId: 'prepared-file',
                  fileName: 'prepared.txt',
                  mimeType: 'text/plain',
                  sizeBytes: 5,
                },
              ]),
            },
          }),
          onRetry,
          onCancel,
        })
      )
    );
    const content = document.createElement('div');
    content.innerHTML = html;
    expect(content.textContent).toContain('prepared.txt');
    expect(content.querySelector('img')?.getAttribute('src')).toBe(peekSessionImageUrl(identity));
    expect(content.querySelector('[role="status"]')).toBeNull();
  });

  beforeEach(async () => {
    await initI18n('en');
    // jsdom ships no object-URL support; the image card needs one to preview.
    let nextUrl = 0;
    vi.stubGlobal(
      'URL',
      class extends URL {
        static createObjectURL() {
          return `blob:pending-row-${++nextUrl}`;
        }
        static revokeObjectURL() {}
      }
    );
    onRetry.mockClear();
    onCancel.mockClear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = undefined;
    }
    container?.remove();
    container = undefined;
    clearSessionImageCache();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const render = async (value: PendingSessionSend) => {
    await act(async () => {
      root?.render(createElement(PendingMessageRow, { record: value, onRetry, onCancel }));
    });
    return container!;
  };

  it('keeps the delivery circle from local admission through history handoff and only checks a delivered turn', async () => {
    for (const inputState of ['saving', 'sending', 'unknown', 'confirmed'] as const) {
      const host = await render(record({ inputState, historyBackend: 'roost' }));
      expect(host.textContent).toContain('Take a look at these.');
      expect(host.querySelector('[title="Sending"] svg circle')).not.toBeNull();
      expect(host.querySelector('[title="Delivered"]')).toBeNull();
      expect(host.querySelector('[role="status"]')).toBeNull();
      expect(host.querySelector('button')).toBeNull();
    }

    const renderHistory = async (status: 'pending' | 'seen') => {
      await act(async () => {
        root?.render(
          createElement(MessageRowView, {
            sessionId,
            message: { ...record().entry, status } as unknown as SessionHistoryParsed,
          })
        );
      });
    };
    await renderHistory('pending');
    expect(container?.querySelector('[title="Sending"] svg circle')).not.toBeNull();
    expect(container?.querySelector('[title="Delivered"]')).toBeNull();

    await renderHistory('seen');
    expect(container?.querySelector('[title="Sending"]')).toBeNull();
    expect(container?.querySelector('[title="Delivered"] svg')).not.toBeNull();
  });

  it('shows owner confirmation on the local row and keeps the check across pending history handoff', async () => {
    const store = createStore();
    const input = record({ inputState: 'sending', historyBackend: 'roost' });
    const draw = async (row: ReturnType<typeof createElement>) =>
      act(async () => {
        root?.render(createElement(Provider, { store }, row));
      });
    await draw(createElement(PendingMessageRow, { record: input, onRetry, onCancel }));
    expect(container?.querySelector('[title="Sending"] svg circle')).not.toBeNull();
    await act(async () => {
      store.set(rpcDeliveredTurnsAtom, (previous) =>
        addRpcDeliveredTurn(previous, getRpcDeliveredTurnKey(sessionId, input.id))
      );
    });
    expect(container?.querySelector('[title="Delivered"] svg')).not.toBeNull();
    expect(container?.querySelector('[title="Sending"]')).toBeNull();
    await draw(
      createElement(MessageRowView, {
        sessionId,
        message: { ...input.entry, status: 'pending' } as unknown as SessionHistoryParsed,
      })
    );
    expect(container?.querySelector('[title="Delivered"] svg')).not.toBeNull();
    expect(container?.querySelector('[title="Sending"]')).toBeNull();
  });

  /**
   * Counts only LEAF elements carrying the reason. An ancestor inherits the same
   * textContent, so counting every element would report a container plus its own
   * text as two separate displays of one reason.
   */
  const reasonNodes = (host: HTMLElement) =>
    [...host.querySelectorAll('*')].filter(
      (node) => node.childElementCount === 0 && node.textContent?.trim() === REASON
    );

  it('prints the attachment reason once and keeps the message status short', async () => {
    const host = await render(record({ error: REASON, attachments: [readyImage, failedFile] }));

    expect(reasonNodes(host)).toHaveLength(1);
    expect(host.querySelector('[role="status"]')?.textContent).toBe('Not sent');
  });

  it('shows the record reason only when no attachment carries one', async () => {
    const host = await render(record({ error: REASON, attachments: [readyImage] }));

    expect(reasonNodes(host)).toHaveLength(1);
    // The reason is not inside the image's own frame: the image card says
    // what failed, the row notice says why.
    const reason = reasonNodes(host)[0];
    const image = host.querySelector('img');
    expect(reason?.contains(image)).toBe(false);
    expect(image?.contains(reason)).toBe(false);
  });

  // Image frames match the delivered image and carry no caption, so a failed
  // image's reason must still reach the reader through the row notice.
  it('explains a failed image through the row notice', async () => {
    const host = await render(
      record({
        error: REASON,
        attachments: [{ ...readyImage, id: 'failed-image', ready: undefined, error: REASON }],
      })
    );

    expect(reasonNodes(host)).toHaveLength(1);
  });

  it('retains the image after preparation releases the source, including remounts', async () => {
    const held = record({ attachments: [{ ...readyImage, ready: undefined, progress: 40 }] });
    const host = await render(held);
    const image = host.querySelector('img');
    const frame = image?.parentElement;
    expect(image?.getAttribute('src')).toBe('blob:pending-row-1');
    await seedSessionImageCache(
      { workspaceId: held.workspaceId as WorkspaceId, sessionId, imageId: 'uploaded' },
      readyImage.source!
    );
    const url = peekSessionImageUrl({
      workspaceId: held.workspaceId as WorkspaceId,
      sessionId,
      imageId: 'uploaded',
    });
    const prepared = record({ attachments: [{ ...readyImage, source: undefined }] });
    await render(prepared);
    expect(host.querySelector('img')).toBe(image);
    expect(image?.parentElement).toBe(frame);
    expect(image?.getAttribute('src')).toBe(url);
    expect(host.querySelector('[role="progressbar"]')).toBeNull();

    await act(async () => root?.render(null));
    await render(prepared);
    expect(host.querySelector('img')?.getAttribute('src')).toBe(url);
  });

  it('preserves sender name and desktop profile trigger across uploading, accepted local input and committed history', async () => {
    const sender = { name: 'Maya Chen', email: 'maya.chen@example.com', image: null };
    const draw = async (node: ReturnType<typeof createElement>) => {
      await act(async () => {
        root?.render(createElement(ForceDesktopLayoutProvider, null, node));
      });
    };

    await draw(
      createElement(PendingMessageRow, {
        record: record({
          attachments: [{ ...readyImage, ready: undefined, progress: 30 }],
        }),
        user: sender,
        showSenderIdentity: true,
        onRetry,
        onCancel,
      })
    );
    expect(
      container?.querySelector('[data-testid="user-message-metadata"]')?.textContent
    ).toContain('Maya Chen');
    expect(
      container?.querySelector('button[aria-label="View profile for Maya Chen"]')
    ).not.toBeNull();

    await draw(
      createElement(PendingMessageRow, {
        record: record({ inputState: 'sending', historyBackend: 'roost' }),
        user: sender,
        showSenderIdentity: true,
        onRetry,
        onCancel,
      })
    );
    expect(
      container?.querySelector('[data-testid="user-message-metadata"]')?.textContent
    ).toContain('Maya Chen');
    expect(
      container?.querySelector('button[aria-label="View profile for Maya Chen"]')
    ).not.toBeNull();

    await draw(
      createElement(MessageRowView, {
        sessionId,
        message: { ...record().entry, status: 'seen' } as unknown as SessionHistoryParsed,
        user: sender,
        showSenderIdentity: true,
      })
    );
    expect(
      container?.querySelector('[data-testid="user-message-metadata"]')?.textContent
    ).toContain('Maya Chen');
    expect(
      container?.querySelector('button[aria-label="View profile for Maya Chen"]')
    ).not.toBeNull();
  });

  it('renders GitHub reference chips and mention spans in unaccepted pending messages without raw text jump', async () => {
    const prompt = 'https://github.com/LodyAI/Lody/issues/5715 check #5715';
    const hashStart = prompt.indexOf('#5715');
    const host = await render(
      record({
        attachments: [{ ...readyImage, ready: undefined, progress: 25 }],
        entry: {
          ...record().entry,
          items: [
            {
              type: 'text',
              text: prompt,
              spans: [
                {
                  start: hashStart,
                  end: hashStart + 5,
                  kind: 'issue',
                  label: '#5715',
                  target: '#5715',
                },
              ],
            },
          ],
        } as unknown as SessionHistory,
      })
    );
    expect(host.querySelector('[data-github-reference="issue"]')?.textContent).toBe(
      'LodyAI/Lody#5715'
    );
    expect(host.querySelectorAll('.markdown-reference-chip').length).toBeGreaterThanOrEqual(2);
  });
});

// The write reaches the conversation view before the held send is removed; in
// between, the turn must show once, as the history row, not also as a pending
// row beneath it.
describe('SessionPendingMessages', () => {
  it('exposes keyed local rows and truthful sending state through failure, retry, receipt and cancel', async () => {
    await initI18n('en');
    const first = Promise.withResolvers<void>();
    const retry = Promise.withResolvers<void>();
    let attempt = 0;
    const pendingSends = createPendingSessionSends({
      prepare: async (send) => send,
      write: async () => {
        attempt += 1;
        await (attempt === 1 ? first.promise : retry.promise);
      },
      deliver: async () => {},
    });
    const store = createStore();
    store.set(runtimeAtom, { workspaceId: 'pending-row-workspace', pendingSends } as never);
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    function Surface() {
      const model = useSessionPendingMessages({ sessionId });
      return (
        <>
          <output data-sending={String(model.isSending)} />
          <div data-local>
            {model.localUserMessages.map((row) => (
              <div key={row.id} data-input={row.id}>
                {row.content}
              </div>
            ))}
          </div>
          <div data-held>{model.trailingContent}</div>
        </>
      );
    }
    try {
      await act(async () => {
        root.render(
          <Provider store={store}>
            <Surface />
          </Provider>
        );
        pendingSends.enqueue(record({ inputState: 'saving', historyBackend: 'roost' }));
      });
      expect(container.querySelector('output')?.dataset.sending).toBe('true');
      expect(container.querySelectorAll('[data-input="pending-turn"]')).toHaveLength(1);
      expect(container.querySelector('[data-held]')?.textContent).toBe('');
      expect(container.querySelector('[title="Delivered"]')).toBeNull();
      await act(async () => first.reject(new Error('owner unavailable')));
      expect(container.querySelector('output')?.dataset.sending).toBe('false');
      expect(container.textContent).toContain('owner unavailable');
      await act(async () => pendingSends.retry('pending-turn'));
      expect(container.querySelector('output')?.dataset.sending).toBe('true');
      expect(container.textContent).not.toContain('owner unavailable');
      await act(async () => {
        store.set(
          rpcDeliveredTurnsAtom,
          addRpcDeliveredTurn(
            store.get(rpcDeliveredTurnsAtom),
            getRpcDeliveredTurnKey(sessionId, 'pending-turn')
          )
        );
      });
      expect(container.querySelector('output')?.dataset.sending).toBe('false');
      expect(container.querySelector('[title="Delivered"]')).not.toBeNull();
      await act(async () => {
        const canceled = pendingSends.cancel('pending-turn');
        retry.resolve();
        await canceled;
      });
      expect(container.querySelector('[data-local]')?.textContent).toBe('');
      expect(pendingSends.getSnapshot()).toEqual([]);
    } finally {
      first.resolve();
      retry.resolve();
      await act(async () => root.unmount());
      container.remove();
      pendingSends.dispose();
    }
  });

  it('keeps the local body until history is hydrated, then hands off once', async () => {
    await initI18n('en');
    URL.createObjectURL = () => 'blob:pending-row';
    URL.revokeObjectURL = () => {};
    const historyIds = new Set<string>();
    let hydrated = false;
    const listeners = new Set<() => void>();
    const history = {
      indexOf: (id: string) => (historyIds.has(id) ? 0 : -1),
      turn: () => (hydrated ? record().entry : undefined),
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };
    const writing = Promise.withResolvers<void>();
    const finishWrite = Promise.withResolvers<void>();
    const pendingSends = createPendingSessionSends({
      prepare: async (send) => ({
        entry: send.entry,
        queue: send.queue,
        attachments: send.attachments.map((attachment) => ({ ...attachment, ...readyImage })),
      }),
      write: async (send) => {
        historyIds.add(send.id);
        for (const listener of listeners) listener();
        writing.resolve();
        await finishWrite.promise;
      },
      deliver: async () => {},
    });
    const store = createStore();
    store.set(runtimeAtom, {
      workspaceId: 'pending-row-workspace',
      workspaceSlug: 'pending-row-workspace',
      pendingSends,
    } as never);
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        createElement(
          Provider,
          { store },
          createElement(SessionPendingMessages, { sessionId, history })
        )
      );
    });

    const held = record({
      attachments: [{ ...readyImage, ready: undefined, progress: 0 }],
    });
    await act(async () => {
      pendingSends.enqueue(held);
      await writing.promise;
    });
    expect(pendingSends.has(held.id)).toBe(true);
    expect(container.textContent).toContain('Take a look at these.');
    await act(async () => {
      hydrated = true;
      for (const listener of listeners) listener();
    });
    expect(container.textContent).toBe('');

    await act(async () => {
      finishWrite.resolve();
    });
    expect(pendingSends.has(held.id)).toBe(false);
    expect(container.textContent).toBe('');

    await act(async () => root.unmount());
    container.remove();
    pendingSends.dispose();
  });

  it('offers Edit on failed pending messages and omits it while uploading', async () => {
    await initI18n('en');
    URL.createObjectURL = () => 'blob:pending-edit';
    URL.revokeObjectURL = () => {};
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const edits: string[] = [];
    const uploadingRecord = record({
      attachments: [{ ...readyImage, ready: undefined, progress: 40 }],
    });
    const failedRecord = record({
      error: REASON,
      attachments: [
        readyImage,
        {
          id: 'failed-image',
          kind: 'image',
          source: new Blob(['broken']),
          name: 'broken.png',
          mimeType: 'image/png',
          lastModified: 0,
          error: REASON,
          progress: 0,
        },
      ],
    });
    try {
      await act(async () => {
        root.render(
          createElement(PendingMessageRow, {
            record: uploadingRecord,
            onRetry: () => {},
            onEdit: () => edits.push(uploadingRecord.id),
            onCancel: () => {},
          })
        );
      });
      expect(
        Array.from(container.querySelectorAll('button')).map((btn) => btn.textContent)
      ).toEqual(['Cancel send']);

      await act(async () => {
        root.render(
          createElement(PendingMessageRow, {
            record: failedRecord,
            onRetry: () => {},
            onEdit: () => edits.push(failedRecord.id),
            onCancel: () => {},
          })
        );
      });
      const buttons = Array.from(container.querySelectorAll('button'));
      expect(buttons.map((btn) => btn.textContent)).toEqual([
        'Cancel send',
        'Edit',
        'Continue sending',
      ]);
      await act(async () => {
        buttons[1]!.click();
      });
      expect(edits).toEqual(['pending-turn']);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it('restores failed mixed image-text sends with inline chips, partial uploads, and exact attachment order', () => {
    let nextUrl = 0;
    const revoked: string[] = [];
    vi.stubGlobal(
      'URL',
      class extends URL {
        static createObjectURL() {
          return `blob:restore-${++nextUrl}`;
        }
        static revokeObjectURL(url: string) {
          revoked.push(url);
        }
      }
    );
    try {
      const prompt =
        'Compare [Image #1: first.png] with [Image #2: broken.png] and [File #3: notes.md]';
      const firstStart = prompt.indexOf('[Image #1: first.png]');
      const brokenStart = prompt.indexOf('[Image #2: broken.png]');
      const fileStart = prompt.indexOf('[File #3: notes.md]');
      const failedSend = record({
        error: REASON,
        entry: {
          ...record().entry,
          inputConfig: {
            prompt,
            inputBlocks: [
              {
                type: 'text',
                text: prompt,
                spans: [
                  {
                    kind: 'attachment',
                    label: 'first.png',
                    target: '0',
                    start: firstStart,
                    end: firstStart + '[Image #1: first.png]'.length,
                  },
                  {
                    kind: 'attachment',
                    label: 'broken.png',
                    target: '1',
                    start: brokenStart,
                    end: brokenStart + '[Image #2: broken.png]'.length,
                  },
                  {
                    kind: 'attachment',
                    label: 'notes.md',
                    target: '2',
                    start: fileStart,
                    end: fileStart + '[File #3: notes.md]'.length,
                  },
                ],
              },
            ],
          },
        } as unknown as SessionHistory,
        attachments: [
          {
            ...readyImage,
            id: 'att-first',
            name: 'first.png',
          },
          {
            id: 'att-broken',
            kind: 'image',
            source: new Blob(['broken-bytes']),
            localSourcePath: '/tmp/broken.png',
            name: 'broken.png',
            mimeType: 'image/png',
            lastModified: 123,
            error: REASON,
            progress: 0,
          },
          {
            ...readyFile,
            id: 'att-notes',
            name: 'notes.md',
            ready: {
              type: 'file',
              fileId: 'uploaded-file',
              fileName: 'notes.md',
              mimeType: 'text/markdown',
              sizeBytes: 5,
              sha256: 'a'.repeat(64),
              textPreview: true,
              transport: 'r2',
              uploadedAt: 1700000000000,
            },
          },
        ],
      });

      const restored = extractPendingSendComposerDraft(failedSend, {
        restoreInlineAttachments: true,
      });

      expect(restored.images).toHaveLength(2);
      expect(restored.files).toHaveLength(1);
      expect(restored.images[0]).toMatchObject({
        localId: 'att-first',
        source: 'restored',
        status: 'uploaded',
        uploaded: { imageId: 'uploaded', mimeType: 'image/png', sizeBytes: 16 },
      });
      expect(restored.images[1]).toMatchObject({
        localId: 'att-broken',
        source: 'restored',
        status: 'failed',
        error: REASON,
      });
      expect(getDroppedFileLocalPath(restored.images[1]!.file)).toBe('/tmp/broken.png');
      expect(restored.files[0]).toMatchObject({
        localId: 'att-notes',
        source: 'restored',
        status: 'uploaded',
        uploaded: { fileId: 'uploaded-file', fileName: 'notes.md', sizeBytes: 5 },
      });

      expect(restored.text).toBe(
        `Compare ${formatAttachmentMentionToken('first.png')} with ${formatAttachmentMentionToken('broken.png')} and ${formatAttachmentMentionToken('notes.md')}`
      );
      expect(restored.mentions).toEqual([
        expect.objectContaining({ value: 'att-first', kind: 'attachment' }),
        expect.objectContaining({ value: 'att-broken', kind: 'attachment' }),
        expect.objectContaining({ value: 'att-notes', kind: 'attachment' }),
      ]);

      // Re-snapshotting keeps already-uploaded attachments in their exact order so
      // inline span targets (0, 1, 2) still point to [first.png, broken.png, notes.md].
      const reSnapshot = snapshotAttachmentDrafts(restored.images, restored.files);
      expect(reSnapshot.map((item) => ({ id: item.id, hasReady: Boolean(item.ready) }))).toEqual([
        { id: 'att-first', hasReady: true },
        { id: 'att-broken', hasReady: false },
        { id: 'att-notes', hasReady: true },
      ]);
      const finalizedBlocks = preparedDraftInput(
        {
          inputBlocks: [
            { type: 'image', ...restored.images[0]!.uploaded! },
            { type: 'file', ...restored.files[0]!.uploaded! },
            { type: 'text', text: prompt },
          ],
        },
        reSnapshot.map((item) =>
          item.ready
            ? item
            : {
                ...item,
                ready: {
                  type: 'image',
                  imageId: 're-uploaded-broken',
                  mimeType: 'image/png',
                  sizeBytes: 12,
                },
              }
        )
      );
      expect(
        finalizedBlocks.map((block) =>
          block.type === 'image' ? block.imageId : block.type === 'file' ? block.fileId : block.type
        )
      ).toEqual(['uploaded', 're-uploaded-broken', 'uploaded-file', 'text']);

      // Removing the failed image leaves only uploaded attachments: fast path (no pending queue).
      expect(snapshotAttachmentDrafts([restored.images[0]!], restored.files)).toEqual([]);

      // Merging into a non-empty composer draft shifts existing mentions safely.
      const merged = mergeRestoredTextAndMentions({
        restoredText: restored.text,
        restoredMentions: restored.mentions,
        existingText: 'also check @app.ts',
        existingMentions: [{ start: 11, end: 18, value: 'app.ts', kind: 'file' }],
      });
      expect(merged.text).toBe(`${restored.text}\n\nalso check @app.ts`);
      expect(merged.mentions.at(-1)).toEqual({
        start: restored.text.length + 2 + 11,
        end: restored.text.length + 2 + 18,
        value: 'app.ts',
        kind: 'file',
      });

      revokeRestoredDraftPreviews(restored);
      expect(revoked).toEqual(['blob:restore-1', 'blob:restore-2']);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('holds Retry button feedback for 600ms and exposes bounded hasUnlandedDispatch for confirmed inputs', async () => {
    vi.useFakeTimers();
    const now = Date.parse('2026-09-15T00:00:00.000Z');
    vi.setSystemTime(now);
    const onRetry = vi.fn();
    const onCancel = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await initI18n('en');
      await act(async () => {
        root.render(
          createElement(PendingMessageRow, {
            record: record({ error: REASON }),
            onRetry,
            onCancel,
          })
        );
      });
      const retryButton = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
        (button) => button.textContent?.includes('Continue sending')
      )!;
      expect(retryButton.disabled).toBe(false);
      await act(async () => retryButton.click());
      expect(onRetry).toHaveBeenCalledTimes(1);
      expect(retryButton.disabled).toBe(true);
      expect(retryButton.getAttribute('aria-busy')).toBe('true');

      await act(async () => {
        vi.advanceTimersByTime(600);
      });
      expect(retryButton.disabled).toBe(false);
      expect(retryButton.getAttribute('aria-busy')).toBe('false');

      // Confirmed Roost input not yet in history keeps hasUnlandedDispatch true until 30s timeout.
      const store = createStore();
      let snapshot: PendingSessionSend[] = [
        record({
          inputState: 'confirmed',
          historyBackend: 'roost',
          entry: { ...record().entry, timestamp: new Date(now).toISOString() },
        }),
      ];
      const listeners = new Set<() => void>();
      store.set(runtimeAtom, {
        pendingSends: {
          getSnapshot: () => snapshot,
          subscribe: (fn: () => void) => {
            listeners.add(fn);
            return () => listeners.delete(fn);
          },
        },
      } as never);
      let latest: ReturnType<typeof useSessionPendingMessages> | undefined;
      function Probe() {
        latest = useSessionPendingMessages({ sessionId, history: null });
        return null;
      }
      await act(async () => {
        root.render(createElement(Provider, { store }, createElement(Probe)));
      });
      expect(latest?.isSending).toBe(false);
      expect(latest?.hasUnlandedDispatch).toBe(true);

      await act(async () => {
        vi.advanceTimersByTime(30_000);
      });
      expect(latest?.hasUnlandedDispatch).toBe(false);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.useRealTimers();
    }
  });
});
