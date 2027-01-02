import { afterEach, describe, expect, it } from 'vitest';
import { LoroRepo } from 'loro-repo';
import {
  WORKSPACE_BOT_VERSION,
  getSessionRoomId,
  getWorkspaceFlockDocId,
  writeWorkspaceBotToFlock,
  type MachineId,
  type SessionId,
  type SessionMeta,
  type WorkspaceBot,
  type WorkspaceId,
} from '@lody/shared';
import { SessionDocument, type LoroDocumentManager } from '@/lib/loro/doc';
import type { Logger } from '@/utils/logger';
import { composeTestSessionDoc } from '../../tests/session-doc-fixture';
import { BotQuestionService } from './bot-question-service';
import { isToolAllowedForBotExposure } from './bot-tools-policy';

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
const workspaceId = 'ws-q-1' as WorkspaceId;
const machineId = 'machine-alice' as MachineId;
const sessionId = 'sess-q-bot' as SessionId;
const botId = 'bot:primary:ws-q-1:alice' as const;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function harness(now: { value: number }) {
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
    docs.clear();
    await repo.destroy();
  });
  const meta: SessionMeta = {
    id: sessionId,
    machineId,
    userId: 'alice',
    createdAt: '2026-12-20T00:00:00.000Z',
    cliType: 'builtin',
    agentType: 'sorbet',
    bot: { version: 1, botId },
  };
  await repo.upsertDocMeta(getSessionRoomId(sessionId), meta as never);
  const bot: WorkspaceBot = {
    v: WORKSPACE_BOT_VERSION,
    id: botId,
    kind: 'primary',
    ownerUserId: 'alice',
    name: 'Alice Assistant',
    visibility: 'private',
    machineId,
    activeSessionId: sessionId,
    createdAt: 100,
    updatedAt: 100,
    revision: 1,
  };
  const { flock } = await repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
  writeWorkspaceBotToFlock(flock, bot);
  const service = new BotQuestionService({
    workspaceId,
    machineId,
    userId: 'alice',
    manager,
    logger: silentLogger,
    now: () => now.value,
  });
  const readQueue = async () =>
    (await (await manager.getOrCreateSessionDoc(sessionId)).getDocState())?.mq ?? [];
  return { service, meta, manager, readQueue, repo };
}

const questions = [
  {
    id: 'target',
    header: 'Target',
    question: 'Which target?',
    options: [{ label: 'Staging' }, { label: 'Production' }],
    multiSelect: false,
  },
];

describe('BotQuestionService', () => {
  it('asks one open question at a time, resolves it, and wakes with deterministic answers', async () => {
    const now = { value: 1000 };
    const h = await harness(now);
    const asked = await h.service.ask({ sessionId, meta: h.meta, questions });
    expect(asked.status).toBe('open');
    expect(asked.id).toMatch(/^q_/);
    await expect(h.service.ask({ sessionId, meta: h.meta, questions })).rejects.toThrow(
      /already open/
    );
    const metaAfterAsk = (await h.repo.getDocMeta(getSessionRoomId(sessionId)))
      ?.meta as SessionMeta;
    expect(metaAfterAsk.bot?.turnState).toBe('blocked');

    now.value = 2000;
    const answered = await h.service.handleAction(sessionId, {
      kind: 'answer',
      questionId: asked.id,
      answers: { target: 'Staging' },
      note: 'use staging',
    });
    expect(answered.ok).toBe(true);
    expect(answered.question).toMatchObject({
      status: 'answered',
      answers: { target: 'Staging' },
      note: 'use staging',
    });
    const metaAfterAnswer = (await h.repo.getDocMeta(getSessionRoomId(sessionId)))
      ?.meta as SessionMeta;
    expect(metaAfterAnswer.bot?.turnState).toBe('working');
    const queue = await h.readQueue();
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({ operationId: `botQuestionAnswer:${asked.id}` });
    expect(queue[0]?.task).toContain('[Inline question answered:');
    expect(queue[0]?.task).toContain('Target: Staging');

    const retried = await h.service.handleAction(sessionId, {
      kind: 'answer',
      questionId: asked.id,
      answers: { target: 'Staging' },
      note: 'use staging',
    });
    expect(retried.ok).toBe(true);
    expect(await h.readQueue()).toHaveLength(1);
    const conflict = await h.service.handleAction(sessionId, {
      kind: 'answer',
      questionId: asked.id,
      answers: { target: 'Production' },
    });
    expect(conflict.ok).toBe(false);
  });

  it('supports cancel and optional skip, and keeps tool exposure owner-only', async () => {
    const now = { value: 1000 };
    const h = await harness(now);
    const asked = await h.service.ask({ sessionId, meta: h.meta, questions });
    const cancelled = await h.service.cancel({ sessionId, meta: h.meta, questionId: asked.id });
    expect(cancelled.status).toBe('withdrawn');
    expect((await h.readQueue()).length).toBe(0);

    const optional = await h.service.ask({
      sessionId,
      meta: h.meta,
      questions: [{ ...questions[0], optional: true }],
    });
    const skipped = await h.service.handleAction(sessionId, {
      kind: 'skip',
      questionId: optional.id,
    });
    expect(skipped.ok).toBe(true);
    expect(skipped.question?.status).toBe('skipped');
    expect((await h.readQueue())[0]?.operationId).toBe(`botQuestionAnswer:${optional.id}`);

    expect(isToolAllowedForBotExposure('owner_primary', 'lody_bot_question')).toBe(true);
    expect(isToolAllowedForBotExposure('owner_specialist', 'lody_bot_question')).toBe(true);
    expect(isToolAllowedForBotExposure('member', 'lody_bot_question')).toBe(false);
    expect(isToolAllowedForBotExposure('trigger', 'lody_bot_question')).toBe(false);
    expect(isToolAllowedForBotExposure('collab_request', 'lody_bot_question')).toBe(false);
  });
});
