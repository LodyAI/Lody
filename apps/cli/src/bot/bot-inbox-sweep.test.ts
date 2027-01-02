import { afterEach, describe, expect, it } from 'vitest';
import { LoroRepo } from 'loro-repo';
import {
  WORKSPACE_BOT_VERSION,
  createAgentInboxCardDoc,
  createBotChildWatchDoc,
  createBotPromiseDoc,
  getSessionRoomId,
  getWorkspaceFlockDocId,
  writeWorkspaceBotToFlock,
  type BotId,
  type MachineId,
  type SessionId,
  type SessionMeta,
  type WorkspaceBot,
  type WorkspaceId,
} from '@lody/shared';
import { SessionDocument, type LoroDocumentManager } from '@/lib/loro/doc';
import type { Logger } from '@/utils/logger';
import { composeTestSessionDoc } from '../../tests/session-doc-fixture';
import {
  readBotChildWatchesFromRepo,
  readBotPromisesFromRepo,
  upsertBotChildWatchInRepo,
  upsertBotInboxCardInRepo,
  upsertBotPromiseInRepo,
} from './bot-catalog';
import { BotInboxSweep } from './bot-inbox-sweep';

const noop = () => {};
const silentLogger: Logger = {
  debug: noop,
  trace: noop,
  info: noop,
  warn: noop,
  error: noop,
  success: noop,
  setLevel: noop,
  setDebug: noop,
  child: () => silentLogger,
  close: async () => {},
};
const workspaceId = 'ws-sweep' as WorkspaceId;
const machineId = 'machine-1' as MachineId;
const sessionId = 'sess-sweep' as SessionId;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function harness() {
  const repo = await LoroRepo.create({});
  const docs = new Map<SessionId, SessionDocument>();
  const manager = {
    repo,
    isEncryptedWorkspace: () => false,
    getOrCreateSessionDoc: async (id: SessionId) => {
      let doc = docs.get(id);
      if (!doc) {
        doc = new SessionDocument(repo, id, async () => {}, silentLogger);
        composeTestSessionDoc(doc);
        docs.set(id, doc);
      }
      return doc;
    },
  } as unknown as LoroDocumentManager;
  cleanups.push(async () => {
    for (const doc of docs.values()) await doc.destroy();
    await repo.destroy();
  });
  const meta: SessionMeta = {
    id: sessionId,
    machineId,
    userId: 'alice',
    createdAt: '2026-12-20T00:00:00.000Z',
    cliType: 'builtin',
    agentType: 'sorbet',
    bot: { version: 1, botId: 'bot:primary:ws-sweep:alice' as BotId },
  };
  await repo.upsertDocMeta(getSessionRoomId(sessionId), meta as never);
  return { repo, manager, meta };
}

describe('BotInboxSweep', () => {
  it('expires due snoozes, wakes the root, and persists pacing state', async () => {
    const h = await harness();
    const base = {
      forUserId: 'alice',
      botId: 'bot:primary:ws-sweep:alice' as BotId,
      sourceSessionId: sessionId,
      kind: 'fyi' as const,
      createdAt: 1000,
    };
    const due = {
      ...createAgentInboxCardDoc({
        ...base,
        id: 'due',
        title: 'Due',
        status: 'snoozed',
        snoozeUntil: 2000,
        createdAt: 1000,
      }),
    };
    const cards = [
      due,
      ...['a', 'b', 'c', 'd'].map((id, index) =>
        createAgentInboxCardDoc({
          ...base,
          id,
          title: id,
          priority: 10 - index,
          createdAt: 1000 + index,
        })
      ),
    ];
    for (const card of cards) {
      await upsertBotInboxCardInRepo(h.repo, workspaceId, 'alice', card.id, () => card);
    }
    const sweep = new BotInboxSweep({
      workspaceId,
      machineId,
      userId: 'alice',
      manager: h.manager,
      logger: silentLogger,
      intervalMs: 60_000,
    });
    const result = await sweep.scanOnce(2000);
    expect(result.expired).toBe(1);
    expect(result.paced).toBeGreaterThanOrEqual(1);
    expect(result.woken).toBe(1);
    const doc = await h.manager.getOrCreateSessionDoc(sessionId);
    const queue = (await doc.getDocState())?.mq ?? [];
    expect(queue[0]).toMatchObject({
      operationId: 'botInboxSnooze:due:2000',
      author: { v: 1, kind: 'system' },
    });
    await sweep.stop();
  });

  it('resets priority for archived Bots and failed session trees', async () => {
    const h = await harness();
    const failedSessionId = 'sess-failed' as SessionId;
    await h.repo.upsertDocMeta(getSessionRoomId(failedSessionId), {
      ...h.meta,
      id: failedSessionId,
      lastHandledUserMsgId: 'u-1',
      lastFailedUserMsgId: 'u-1',
    } as never);
    const failedCard = createAgentInboxCardDoc({
      id: 'failed-card',
      forUserId: 'alice',
      botId: 'bot:primary:ws-sweep:alice' as BotId,
      sourceSessionId: failedSessionId,
      kind: 'fyi',
      title: 'Failed tree card',
      priority: 15,
      createdAt: 1000,
    });
    await upsertBotInboxCardInRepo(h.repo, workspaceId, 'alice', failedCard.id, () => failedCard);
    const sweep = new BotInboxSweep({
      workspaceId,
      machineId,
      userId: 'alice',
      manager: h.manager,
      logger: silentLogger,
      intervalMs: 60_000,
    });
    const result = await sweep.scanOnce(2000);
    expect(result.reset).toBe(1);
    expect(result.hasActionableOutcome).toBe(true);

    // Subsequent scan with no changes gates heartbeat silently.
    const quiet = await sweep.scanOnce(2001);
    expect(quiet).toEqual({
      expired: 0,
      reset: 0,
      paced: 0,
      woken: 0,
      promisesWoken: 0,
      promisesExpired: 0,
      childWatchesWoken: 0,
      hasActionableOutcome: false,
    });
    await sweep.stop();
  });

  it('wakes sleeping parents once for armed child watches and manages promise due/overdue/7d expiry', async () => {
    const h = await harness();
    const botId = 'bot:primary:ws-sweep:alice' as BotId;
    const { flock } = await h.repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
    const bot: WorkspaceBot = {
      v: WORKSPACE_BOT_VERSION,
      id: botId,
      kind: 'primary',
      ownerUserId: 'alice',
      visibility: 'private',
      name: 'Alice Bot',
      activeSessionId: sessionId,
      machineId,
      createdAt: 100,
      updatedAt: 100,
      revision: 1,
    };
    writeWorkspaceBotToFlock(flock, bot);

    // Put parent to sleep so wake must clear sleeping state.
    await h.repo.upsertDocMeta(getSessionRoomId(sessionId), {
      ...h.meta,
      bot: { version: 1, botId, turnState: 'sleeping' },
    } as never);

    // Seed a completed child and arm a one-shot watch.
    const childId = 'sess-watched-child' as SessionId;
    await h.repo.upsertDocMeta(getSessionRoomId(childId), {
      ...h.meta,
      id: childId,
      title: 'Fix auth redirect',
      bot: undefined,
      status: { type: 'idle' },
      latestUserMsgId: 'u-1',
      lastHandledUserMsgId: 'u-1',
    } as never);
    await upsertBotChildWatchInRepo(h.repo, workspaceId, botId, childId, () =>
      createBotChildWatchDoc({
        childSessionId: childId,
        parentSessionId: sessionId,
        botId,
        ownerUserId: 'alice',
        now: 1_000,
      })
    );

    // Seed a due promise and a 7d+ overdue promise.
    await upsertBotPromiseInRepo(h.repo, workspaceId, botId, 'p-due', () =>
      createBotPromiseDoc({
        id: 'p-due',
        botId,
        ownerUserId: 'alice',
        sourceSessionId: sessionId,
        outcome: 'Share staging metrics',
        dueAt: 5_000,
        now: 1_000,
      })
    );
    await upsertBotPromiseInRepo(h.repo, workspaceId, botId, 'p-old', () =>
      createBotPromiseDoc({
        id: 'p-old',
        botId,
        ownerUserId: 'alice',
        sourceSessionId: sessionId,
        outcome: 'Old commitment',
        dueAt: 2_000,
        now: 1_000,
      })
    );

    const sweep = new BotInboxSweep({
      workspaceId,
      machineId,
      userId: 'alice',
      manager: h.manager,
      logger: silentLogger,
      intervalMs: 60_000,
    });

    const first = await sweep.scanOnce(10_000);
    expect(first.childWatchesWoken).toBe(1);
    expect(first.promisesWoken).toBe(2);
    expect(first.promisesExpired).toBe(0);
    expect(first.hasActionableOutcome).toBe(true);

    const watches = await readBotChildWatchesFromRepo(h.repo, workspaceId, botId);
    expect(watches[childId]?.status).toBe('notified');

    const doc = await h.manager.getOrCreateSessionDoc(sessionId);
    const queue = (await doc.getDocState())?.mq ?? [];
    expect(queue.length).toBeGreaterThanOrEqual(3);
    for (const entry of queue) {
      expect(entry.author).toEqual({ v: 1, kind: 'system' });
    }

    // Second immediate scan does NOT double-fire child watch or promise wake.
    const second = await sweep.scanOnce(11_000);
    expect(second.childWatchesWoken).toBe(0);
    expect(second.promisesWoken).toBe(0);

    // 7 days later: p-old auto-closes as unconfirmed.
    const sevenDaysLater = 2_000 + 7 * 24 * 60 * 60_000;
    const third = await sweep.scanOnce(sevenDaysLater);
    expect(third.promisesExpired).toBe(1);
    const promises = await readBotPromisesFromRepo(h.repo, workspaceId, botId);
    expect(promises['p-old']?.status).toBe('unconfirmed');
    await sweep.stop();
  });

  it('keeps snoozed cards snoozed when wake enqueue fails and skips deleted cards', async () => {
    const h = await harness();
    const botId = 'bot:primary:ws-sweep:alice' as BotId;
    const dueCard = createAgentInboxCardDoc({
      id: 'due-fail',
      forUserId: 'alice',
      botId,
      sourceSessionId: sessionId,
      kind: 'fyi',
      title: 'Due but enqueue fails',
      status: 'snoozed',
      snoozeUntil: 2_000,
      createdAt: 1_000,
    });
    await upsertBotInboxCardInRepo(h.repo, workspaceId, 'alice', dueCard.id, () => dueCard);
    const origGetOrCreate = h.manager.getOrCreateSessionDoc;
    h.manager.getOrCreateSessionDoc = async () => {
      throw new Error('transient enqueue failure');
    };
    const sweep = new BotInboxSweep({
      workspaceId,
      machineId,
      userId: 'alice',
      manager: h.manager,
      logger: silentLogger,
      intervalMs: 60_000,
    });
    const failed = await sweep.scanOnce(2_000);
    expect(failed.woken).toBe(0);
    const { readBotInboxCardsFromRepo } = await import('./bot-catalog');
    const afterFail = await readBotInboxCardsFromRepo(h.repo, workspaceId, 'alice');
    expect(afterFail[dueCard.id]?.status).toBe('snoozed');

    // Retry succeeds once enqueue recovers.
    h.manager.getOrCreateSessionDoc = origGetOrCreate;
    const recovered = await sweep.scanOnce(2_001);
    expect(recovered.woken).toBe(1);
    const afterRecover = await readBotInboxCardsFromRepo(h.repo, workspaceId, 'alice');
    expect(afterRecover[dueCard.id]?.status).toBe('active');
    await sweep.stop();
  });

  it('does not falsely fire completed while a watched child Bot remains blocked', async () => {
    const h = await harness();
    const botId = 'bot:primary:ws-sweep:alice' as BotId;
    const { flock } = await h.repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
    const bot: WorkspaceBot = {
      v: WORKSPACE_BOT_VERSION,
      id: botId,
      kind: 'primary',
      ownerUserId: 'alice',
      visibility: 'private',
      name: 'Alice Bot',
      activeSessionId: sessionId,
      machineId,
      createdAt: 100,
      updatedAt: 100,
      revision: 1,
    };
    writeWorkspaceBotToFlock(flock, bot);
    const childId = 'sess-child-blocked' as SessionId;
    await h.repo.upsertDocMeta(getSessionRoomId(childId), {
      id: childId,
      title: 'Blocked child',
      machineId,
      userId: 'alice',
      bot: { version: 1, botId, turnState: 'blocked', userActionRequired: 'Pick option' },
      status: { type: 'idle' },
      latestUserMsgId: 'u-1',
      lastHandledUserMsgId: 'u-1',
      isArchived: false,
    } as never);
    const { createBotChildWatchDoc } = await import('@lody/shared');
    const { upsertBotChildWatchInRepo } = await import('./bot-catalog');
    await upsertBotChildWatchInRepo(h.repo, workspaceId, botId, childId, () =>
      createBotChildWatchDoc({
        childSessionId: childId,
        parentSessionId: sessionId,
        botId,
        ownerUserId: 'alice',
        watchId: 'w-blocked-1',
        now: 1_000,
      })
    );
    const sweep = new BotInboxSweep({
      workspaceId,
      machineId,
      userId: 'alice',
      manager: h.manager,
      logger: silentLogger,
      intervalMs: 60_000,
    });

    // Sweep 1 notifies 'blocked' and keeps the watch armed.
    const first = await sweep.scanOnce(2_000);
    expect(first.childWatchesWoken).toBe(1);
    let watches = await readBotChildWatchesFromRepo(h.repo, workspaceId, botId);
    expect(watches[childId]?.status).toBe('armed');
    expect(watches[childId]?.blockedNotifiedAt).toBe(2_000);

    // Sweep 2 (60s later, child still blocked) MUST NOT falsely report 'completed'.
    const second = await sweep.scanOnce(62_000);
    expect(second.childWatchesWoken).toBe(0);
    watches = await readBotChildWatchesFromRepo(h.repo, workspaceId, botId);
    expect(watches[childId]?.status).toBe('armed');
    await sweep.stop();
  });

  it('suppresses duplicate child-watch wake when the parent already ran after a direct child settled', async () => {
    const h = await harness();
    const botId = 'bot:primary:ws-sweep:alice' as BotId;
    const { flock } = await h.repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
    const bot: WorkspaceBot = {
      v: WORKSPACE_BOT_VERSION,
      id: botId,
      kind: 'primary',
      ownerUserId: 'alice',
      visibility: 'private',
      name: 'Alice Bot',
      activeSessionId: sessionId,
      machineId,
      createdAt: 100,
      updatedAt: 100,
      revision: 1,
    };
    writeWorkspaceBotToFlock(flock, bot);

    await h.repo.upsertDocMeta(getSessionRoomId(sessionId), {
      ...h.meta,
      lastMessageAt: 5_000,
    } as never);

    const childId = 'sess-direct-child' as SessionId;
    await h.repo.upsertDocMeta(getSessionRoomId(childId), {
      ...h.meta,
      id: childId,
      title: 'Fix Windows EBUSY',
      bot: undefined,
      openedBySessionId: sessionId,
      status: { type: 'idle' },
      latestUserMsgId: 'u-1',
      lastHandledUserMsgId: 'u-1',
      lastMessageAt: 4_000,
    } as never);
    await upsertBotChildWatchInRepo(h.repo, workspaceId, botId, childId, () =>
      createBotChildWatchDoc({
        childSessionId: childId,
        parentSessionId: sessionId,
        botId,
        ownerUserId: 'alice',
        now: 1_000,
      })
    );

    const sweep = new BotInboxSweep({
      workspaceId,
      machineId,
      userId: 'alice',
      manager: h.manager,
      logger: silentLogger,
      intervalMs: 60_000,
    });
    const result = await sweep.scanOnce(6_000);
    expect(result.childWatchesWoken).toBe(0);
    const watches = await readBotChildWatchesFromRepo(h.repo, workspaceId, botId);
    expect(watches[childId]?.status).toBe('notified');
    const doc = await h.manager.getOrCreateSessionDoc(sessionId);
    expect((await doc.getDocState())?.mq ?? []).toEqual([]);
    await sweep.stop();
  });
});
