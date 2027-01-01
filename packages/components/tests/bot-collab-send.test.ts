import type {
  BotCollabRequestDoc,
  BotId,
  MachineId,
  SessionId,
  WorkspaceBot,
  WorkspaceId,
} from '@lody/shared';
import { botRequestsFlockKeys } from '@lody/shared';
import { Flock } from '@loro-dev/flock-wasm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceRuntime } from '@/atoms/runtime';
import {
  resendColleagueRequest,
  sendColleagueRequest,
} from '@/components/bot/bot-collab-request-send';
import { waitForBotCollabRequestChange } from '@/components/bot/bot-collab-actions';
import type { SessionAttachmentDraft } from '@/lib/session-attachment-draft';

const upload = vi.hoisted(() => ({ texts: [] as string[], fail: false, failName: '' }));
vi.mock('../src/lib/session-file-upload', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/session-file-upload')>()),
  uploadSessionFile: async ({ file }: { file: File }) => {
    if (upload.fail || file.name === upload.failName) throw new Error('upload stopped');
    upload.texts.push(await file.text());
    return {
      type: 'file',
      fileId: `file-${upload.texts.length}`,
      fileName: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
      sha256: 'sha',
      textPreview: true,
      transport: 'r2',
      uploadedAt: 1,
    };
  },
}));

const targetBot = {
  id: 'bot-alice' as BotId,
  ownerUserId: 'alice',
  name: 'Atlas',
  machineId: 'machine' as MachineId,
} as WorkspaceBot;

function fixture(contentMode: 'plaintext' | 'e2ee' = 'plaintext') {
  const flock = new Flock();
  const runtime = {
    workspaceId: 'ws' as WorkspaceId,
    contentMode,
    sendResources: {
      run: (work: (signal: AbortSignal) => Promise<unknown>) => work(new AbortController().signal),
    },
    writer: {
      flockRowPut: async (_doc: string, key: never, value: never) => flock.put(key, value),
    },
    repo: {
      openFlockDoc: async () => ({
        flock,
        syncOnce: async () => {},
        joinRoom: async () => ({
          unsubscribe: () => {},
          firstSyncedWithRemote: Promise.resolve(),
        }),
      }),
    },
  } as unknown as WorkspaceRuntime;
  const rows = () => flock.scan().map((row) => row.value as BotCollabRequestDoc);
  const send = (
    text: string,
    attachments: SessionAttachmentDraft[] = [],
    onAttachments?: (next: SessionAttachmentDraft[]) => void
  ) =>
    sendColleagueRequest({
      runtime,
      targetBot,
      kind: 'request',
      text,
      attachments,
      onAttachments,
      token: 'token',
      fromUserId: 'me',
      fromSessionId: 'mine' as SessionId,
    });
  return { flock, runtime, rows, send };
}

const file = (): SessionAttachmentDraft => ({
  id: 'draft',
  kind: 'file',
  source: new Blob(['trace'], { type: 'text/plain' }),
  name: 'trace.txt',
  mimeType: 'text/plain',
  lastModified: 1,
});

beforeEach(() => Object.assign(upload, { texts: [], fail: false, failName: '' }));
afterEach(() => vi.useRealTimers());

describe('sending to a colleague', () => {
  it('delivers a 20,000 character message in full as a file', async () => {
    const { rows, send } = fixture();
    const text = '长'.repeat(20_000);
    await send(text);
    expect(upload.texts).toEqual([text]);
    const [row] = rows();
    expect(row?.prompt.length).toBeLessThan(8_000);
    expect(row?.attachments).toHaveLength(1);
    expect(row?.attachments?.[0]).toMatchObject({
      fileId: row?.promptFileId,
      storageSessionId: 'mine',
    });
  });

  it('accepts a file without any text', async () => {
    const { rows, send } = fixture();
    await send('', [file()]);
    expect(rows()).toMatchObject([{ status: 'pending', attachments: [{ fileName: 'trace.txt' }] }]);
  });

  it('writes no request when an upload fails', async () => {
    const { rows, send } = fixture();
    upload.fail = true;
    await expect(send('see file', [file()])).rejects.toThrow();
    expect(rows()).toEqual([]);
  });

  it('continues from finished uploads when the sender tries again', async () => {
    const { rows, send } = fixture();
    let kept = [file(), { ...file(), id: 'second', name: 'second.txt' }];
    upload.failName = 'second.txt';
    await expect(send('two files', kept, (next) => (kept = next))).rejects.toThrow();
    upload.failName = '';
    await send('two files', kept);
    expect(upload.texts).toHaveLength(2);
    expect(rows()).toMatchObject([
      { attachments: [{ fileName: 'trace.txt' }, { fileName: 'second.txt' }] },
    ]);
  });

  it('sends short text in an encrypted workspace and refuses what it cannot protect', async () => {
    const { rows, send } = fixture('e2ee');
    await expect(send('x', [file()])).rejects.toMatchObject({ code: 'encrypted_attachments' });
    await expect(send('x'.repeat(9_000))).rejects.toMatchObject({ code: 'encrypted_long_text' });
    expect(rows()).toEqual([]);
    expect(upload.texts).toEqual([]);
    await send('short');
    expect(rows()).toMatchObject([{ prompt: 'short' }]);
  });

  it('repeats a failed message as a new pending request with the same content', async () => {
    const { runtime, rows, send } = fixture();
    const sent = await send('look', [file()]);
    await resendColleagueRequest(runtime, {
      ...sent,
      reviewBeforeSend: true,
      status: 'failed',
      error: 'x',
      completedAt: 2,
    });
    const again = rows().find((row) => row.id !== sent.id);
    expect(again).toMatchObject({ status: 'pending', prompt: 'look' });
    expect(again?.attachments).toEqual(sent.attachments);
    expect(again?.reviewBeforeSend).toBeUndefined();
    expect(upload.texts).toHaveLength(1);
  });
});

describe('waiting for an unconfirmed decision', () => {
  it('settles when the synced row changes, and reports no change after the wait', async () => {
    const { flock, runtime, send } = fixture();
    const sent = await send('look');
    const target = { toBotId: sent.toBotId, requestId: sent.id };
    vi.useFakeTimers();

    const unchanged = waitForBotCollabRequestChange(runtime, target, 'pending', 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await unchanged).toBe(false);

    const changed = waitForBotCollabRequestChange(runtime, target, 'pending', 1_000);
    await vi.advanceTimersByTimeAsync(10);
    flock.put(
      botRequestsFlockKeys.request(sent.toBotId, sent.id) as never,
      {
        ...sent,
        status: 'rejected',
        updatedAt: 9,
      } as never
    );
    await vi.advanceTimersByTimeAsync(10);
    expect(await changed).toBe(true);
  });
});
