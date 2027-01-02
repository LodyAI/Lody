import { LoroMap } from 'loro-crdt';
import { LoroRepo } from 'loro-repo';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import type { MessageQueueItemInput, SessionHistoryInput, SessionId } from '@lody/shared';
import { SessionDocument } from '../src/lib/loro/doc';

const user = (id: string): SessionHistoryInput => ({
  id,
  role: 'user',
  items: [{ type: 'text', text: id }],
  fileDiff: [],
  timestamp: new Date().toISOString(),
  status: 'pending',
  read: false,
});

const queued = (task: string, userTurnId?: string): MessageQueueItemInput => ({
  task,
  userTurnId,
  project: undefined,
  userId: 'user-1',
  timestamp: new Date().toISOString(),
  isEditing: undefined,
  editingStartedAt: undefined,
  operationId: undefined,
  e2eeIntent: undefined,
  acpSessionConfig: {
    prompt: task,
    inputBlocks: [{ type: 'text', text: task }],
    cliType: 'builtin',
    agentType: 'codex',
  },
});

describe('SessionDocument auto read and queue', () => {
  let repo: LoroRepo;
  let session: SessionDocument;
  beforeEach(async () => {
    repo = await LoroRepo.create({});
    session = new SessionDocument(repo, uuidv4() as SessionId, (id) => repo.unloadDoc(id));
  });
  afterEach(async () => {
    try {
      await session.destroy({ preserveStatus: true });
    } finally {
      await repo.destroy();
    }
  });

  it('uses shallow fields for the initial acknowledgement and subsequent notifications', async () => {
    const bodies: string[] = [];
    const original = LoroMap.prototype.toJSON;
    const spy = vi.spyOn(LoroMap.prototype, 'toJSON').mockImplementation(function (this: LoroMap) {
      const id = this.get('id');
      if (typeof id === 'string') bodies.push(id);
      return original.call(this);
    });
    try {
      await session.initOffline({
        history: [
          user('earlier'),
          user('latest'),
          {
            id: 'assistant',
            role: 'assistant',
            timestamp: 'synthetic',
            items: [{ type: 'text', text: 'long body' }],
            fileDiff: [],
          },
        ],
      });
      // The guarded seen write can read its user row, never the assistant body.
      expect(bodies).not.toContain('assistant');
      bodies.length = 0;
      const doc = session.handle?.doc;
      if (!doc) throw new Error('Expected an open Loro document');
      (doc.getList('history').get(2) as LoroMap).set('finished', true);
      doc.commit();
      expect(bodies).toEqual([]);
      const [earlier, latest, assistant] = session.sessionData.history.readDirectory(0, 3);
      expect(earlier?.scalars?.status).toBe('pending');
      expect(latest?.scalars?.status).toBe('seen');
      expect(assistant?.scalars?.finished).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('acknowledges only the latest pending user after a history update', async () => {
    await session.initOffline();
    session.sessionData.writer.update(() => [user('first'), user('second')]);
    await vi.waitFor(() => {
      const [first, second] = session.sessionData.history.readAll();
      expect(first).toMatchObject({ id: 'first', status: 'pending', read: false });
      expect(second).toMatchObject({ id: 'second', status: 'seen', read: true });
    });
    await session.sessionData.commands.appendTurn(user('third'));
    await vi.waitFor(() =>
      expect(session.sessionData.history.readAll()[2]).toMatchObject({
        id: 'third',
        status: 'seen',
        read: true,
      })
    );
  });

  it('keeps paused drafts out of dispatch without blocking fresh input', async () => {
    await session.initOffline();
    const paused = ['B', 'C', 'D', 'E', 'F'];
    for (const id of paused) await session.pushMessageQueue(queued(id, id));
    await session.pauseMessageQueueItems(
      (await session.getMessageQueue()).map((item) => item.$cid)
    );
    expect(await session.popMessageQueue()).toBeNull();
    await session.pushMessageQueue(queued('G', 'G'));
    expect(await session.popMessageQueue()).toMatchObject({ userTurnId: 'G' });
    expect((await session.getMessageQueue()).map((item) => [item.userTurnId, item.paused])).toEqual(
      paused.map((id) => [id, true])
    );
    expect(await session.popMessageQueue()).toBeNull();
  });

  it('preserves the first queued message while it is being edited', async () => {
    await session.initOffline();
    await session.pushMessageQueue({
      ...queued('draft'),
      isEditing: true,
      editingStartedAt: Date.now(),
    });
    expect(await session.popMessageQueue()).toBeNull();
    expect(await session.getMessageQueue()).toMatchObject([{ task: 'draft', isEditing: true }]);
  });

  it.each(['expired', 'legacy'] as const)(
    'recovers a draft with a %s editing lease',
    async (lease) => {
      await session.initOffline();
      const id = lease === 'expired' ? 'turn-stuck' : undefined;
      await session.pushMessageQueue({
        ...queued('stuck draft', id),
        isEditing: true,
        editingStartedAt: id ? Date.now() - 10 * 60 * 1000 : undefined,
      });
      const popped = await session.popMessageQueue();
      expect(popped?.task).toBe('stuck draft');
      if (id) expect(popped?.operationId).toBe('queue:turn-stuck');
      expect(await session.getMessageQueue()).toEqual([]);
    }
  );
});
