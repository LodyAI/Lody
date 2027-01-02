import { afterEach, describe, expect, it } from 'vitest';
import { LoroRepo } from 'loro-repo';
import {
  createAgentInboxCardDoc,
  getSessionRoomId,
  type BotId,
  type MachineId,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import { SessionDocument, type LoroDocumentManager } from '@/lib/loro/doc';
import type { Logger } from '@/utils/logger';
import { composeTestSessionDoc } from '../../tests/session-doc-fixture';
import { upsertBotInboxCardInRepo } from './bot-catalog';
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
    expect(queue[0]).toMatchObject({ operationId: 'botInboxSnooze:due:2000' });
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
      hasActionableOutcome: false,
    });
    await sweep.stop();
  });
});
