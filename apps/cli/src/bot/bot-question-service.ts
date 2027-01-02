import { randomUUID } from 'node:crypto';
import {
  createBotQuestionDoc,
  getServerNow,
  getSessionRoomId,
  isBotSession,
  patchSessionBotMarker,
  settleBotQuestionDoc,
  type BotInboxAttachment,
  type BotQuestionAnswerValue,
  type BotQuestionDoc,
  type BotQuestionHumanAction,
  type MachineId,
  type SessionBotQuestionResponse,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import { getAliveDocMeta } from '@/lib/loro/repo-existence';
import { patchSessionBotMarkerFresh } from './bot-catalog';
import { formatErrorMessage } from '@/utils/format-error';
import type { Logger } from '@/utils/logger';
import { createSessionBackend } from '@/session/session-backend';
import { enqueueBotSessionTurn } from './bot-turn-enqueue';

export interface BotQuestionServiceDeps {
  readonly workspaceId: WorkspaceId;
  readonly machineId: MachineId;
  readonly userId: string;
  readonly manager: LoroDocumentManager;
  readonly logger: Logger;
  readonly now?: () => number;
  readonly enqueueSessionCheck?: (sessionId: SessionId) => void;
}

const response = (
  sessionId: SessionId,
  payload: Omit<SessionBotQuestionResponse, 'type' | 'sessionId'>
): SessionBotQuestionResponse => ({
  type: 'session/bot-question_response',
  sessionId,
  ...payload,
});

export class BotQuestionService {
  private readonly deps: BotQuestionServiceDeps;
  private readonly now: () => number;
  private readonly sessionLocks = new Map<SessionId, Promise<unknown>>();

  constructor(deps: BotQuestionServiceDeps) {
    this.deps = deps;
    this.now = deps.now ?? getServerNow;
  }

  private async withSessionLock<T>(sessionId: SessionId, fn: () => Promise<T>): Promise<T> {
    const prev = this.sessionLocks.get(sessionId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    this.sessionLocks.set(sessionId, run);
    try {
      return await run;
    } finally {
      if (this.sessionLocks.get(sessionId) === run) {
        this.sessionLocks.delete(sessionId);
      }
    }
  }

  private async readMeta(sessionId: SessionId): Promise<SessionMeta | undefined> {
    return await getAliveDocMeta<SessionMeta>(this.deps.manager, getSessionRoomId(sessionId)).catch(
      () => undefined
    );
  }

  private async setTurnState(sessionId: SessionId, _meta: SessionMeta, blocked: boolean) {
    await patchSessionBotMarkerFresh(this.deps.manager, sessionId, (current) => {
      if (blocked) return { turnState: 'blocked', userActionRequired: 'Answer question' };
      return current.turnState === 'blocked'
        ? { turnState: 'working', userActionRequired: null }
        : null;
    });
  }

  async ask(args: {
    sessionId: SessionId;
    meta: SessionMeta;
    questions: readonly unknown[];
    body?: string;
    attachments?: readonly BotInboxAttachment[];
    turnId?: string;
  }): Promise<BotQuestionDoc> {
    if (!isBotSession(args.meta)) throw new Error('Bot question requires a Bot session');
    const owner = args.meta.userId?.trim();
    if (!owner || owner !== this.deps.userId) {
      throw new Error('Bot question is only available on the Bot owner daemon');
    }
    return await this.withSessionLock(args.sessionId, async () => {
      const doc = await this.deps.manager.getOrCreateSessionDoc(args.sessionId);
      const current = doc.readBotQuestion();
      if (current?.status === 'open') {
        throw new Error('An inline question is already open in this session');
      }
      const question = createBotQuestionDoc({
        id: `q_${randomUUID()}`,
        sessionId: args.sessionId,
        questions: args.questions,
        ...(args.attachments ? { attachments: args.attachments } : {}),
        ...(args.turnId ? { requestedByTurnId: args.turnId } : {}),
        createdAt: this.now(),
      });
      doc.setBotQuestion(question);
      try {
        const backend = await createSessionBackend(doc, args.meta);
        const persisted = await backend.applyHistoryAction({
          ...(args.turnId ? { turnId: args.turnId } : {}),
          kind: 'bot-question-asked',
          question,
          ...(args.body ? { body: args.body } : {}),
        });
        if (!persisted.matched) {
          this.deps.logger.debug(`[bot-question] history entry not matched for ask ${question.id}`);
        }
      } catch (error) {
        doc.setBotQuestion(current);
        throw error;
      }
      await this.setTurnState(args.sessionId, args.meta, true);
      return question;
    });
  }

  async cancel(args: {
    sessionId: SessionId;
    meta: SessionMeta;
    questionId?: string;
  }): Promise<BotQuestionDoc> {
    if (!isBotSession(args.meta)) throw new Error('Bot question requires a Bot session');
    const owner = args.meta.userId?.trim();
    if (!owner || owner !== this.deps.userId) {
      throw new Error('Bot question is only available on the Bot owner daemon');
    }
    return await this.withSessionLock(args.sessionId, async () => {
      const doc = await this.deps.manager.getOrCreateSessionDoc(args.sessionId);
      const current = doc.readBotQuestion();
      if (!current || current.status !== 'open') {
        throw new Error('No open inline question to cancel');
      }
      if (args.questionId && current.id !== args.questionId) {
        throw new Error('Inline question id does not match the open question');
      }
      const settled = settleBotQuestionDoc(current, { status: 'withdrawn' }, this.now());
      doc.setBotQuestion(settled);
      try {
        const backend = await createSessionBackend(doc, args.meta);
        const persisted = await backend.applyHistoryAction({
          kind: 'bot-question-settled',
          questionId: settled.id,
          status: settled.status === 'open' ? 'withdrawn' : settled.status,
          settledAt: settled.settledAt ?? this.now(),
        });
        if (!persisted.matched) {
          this.deps.logger.debug(
            `[bot-question] history entry not matched for cancel ${settled.id}`
          );
        }
      } catch (error) {
        doc.setBotQuestion(current);
        throw error;
      }
      await this.setTurnState(args.sessionId, args.meta, false);
      return settled;
    });
  }

  private async wakeAnswer(question: BotQuestionDoc, meta: SessionMeta): Promise<void> {
    const lines = [
      question.status === 'skipped'
        ? `[Inline question skipped: ${question.id}]`
        : `[Inline question answered: ${question.id}]`,
    ];
    for (const item of question.questions) {
      const value = question.answers?.[item.id];
      if (value === undefined) continue;
      const answer = Array.isArray(value) ? value.join(', ') : value;
      lines.push(`${item.header}: ${answer}`);
    }
    if (question.note) lines.push(`note: ${question.note}`);
    await enqueueBotSessionTurn({
      manager: this.deps.manager,
      workspaceId: this.deps.workspaceId,
      sessionId: question.sessionId as SessionId,
      machineId: this.deps.machineId,
      meta,
      userId: this.deps.userId,
      prompt: lines.join('\n'),
      operationId: `botQuestionAnswer:${question.id}`,
      author: { v: 1, kind: 'system' },
      enqueueSessionCheck: this.deps.enqueueSessionCheck,
    });
  }

  async handleAction(
    sessionId: SessionId,
    action: BotQuestionHumanAction
  ): Promise<SessionBotQuestionResponse> {
    return await this.withSessionLock(sessionId, async () => {
      const meta = await this.readMeta(sessionId);
      if (!meta || !isBotSession(meta)) {
        return response(sessionId, { ok: false, error: 'Bot question access denied' });
      }
      const owner = meta.userId?.trim();
      if (!owner || owner !== this.deps.userId) {
        return response(sessionId, { ok: false, error: 'Bot question access denied' });
      }
      const doc = await this.deps.manager.getOrCreateSessionDoc(sessionId);
      const current = doc.readBotQuestion();
      if (!current) return response(sessionId, { ok: false, error: 'Inline question not found' });
      if (current.id !== action.questionId) {
        return response(sessionId, { ok: false, error: 'Inline question id does not match' });
      }
      if (current.status === 'withdrawn') {
        return response(sessionId, { ok: false, error: 'Inline question was withdrawn' });
      }
      if (current.status !== 'open') {
        const same =
          action.kind === 'skip'
            ? current.status === 'skipped'
            : current.status === 'answered' &&
              JSON.stringify(current.answers ?? {}) === JSON.stringify(action.answers) &&
              (current.note ?? '') === (action.kind === 'answer' ? (action.note ?? '') : '');
        if (!same) {
          return response(sessionId, { ok: false, error: 'Inline question is already settled' });
        }
        try {
          await this.wakeAnswer(current, meta);
        } catch (error) {
          return response(sessionId, {
            ok: false,
            error: formatErrorMessage(error),
            questionId: current.id,
            question: current,
          });
        }
        return response(sessionId, { ok: true, questionId: current.id, question: current });
      }

      let settled: BotQuestionDoc;
      try {
        if (action.kind === 'skip') {
          if (current.questions.some((question) => !question.optional)) {
            throw new Error('Required questions cannot be skipped');
          }
          settled = settleBotQuestionDoc(
            current,
            { status: 'skipped', ...(action.note ? { note: action.note } : {}) },
            this.now()
          );
        } else {
          settled = settleBotQuestionDoc(
            current,
            {
              status: 'answered',
              answers: action.answers as Record<string, BotQuestionAnswerValue>,
              ...(action.note ? { note: action.note } : {}),
            },
            this.now()
          );
        }
      } catch (error) {
        return response(sessionId, { ok: false, error: formatErrorMessage(error) });
      }
      doc.setBotQuestion(settled);
      try {
        const backend = await createSessionBackend(doc, meta);
        const persisted = await backend.applyHistoryAction({
          kind: 'bot-question-settled',
          questionId: settled.id,
          status: settled.status === 'open' ? 'withdrawn' : settled.status,
          ...(settled.answers ? { answers: settled.answers } : {}),
          ...(settled.note ? { note: settled.note } : {}),
          settledAt: settled.settledAt ?? this.now(),
        });
        if (!persisted.matched) {
          this.deps.logger.debug(
            `[bot-question] history entry not matched for settle ${settled.id}`
          );
        }
      } catch (error) {
        doc.setBotQuestion(current);
        return response(sessionId, { ok: false, error: formatErrorMessage(error) });
      }
      await this.setTurnState(sessionId, meta, false);
      try {
        await this.wakeAnswer(settled, meta);
      } catch (error) {
        this.deps.logger.debug(`[bot-question] wake failed: ${formatErrorMessage(error)}`);
        return response(sessionId, {
          ok: false,
          error: formatErrorMessage(error),
          questionId: settled.id,
          question: settled,
        });
      }
      return response(sessionId, { ok: true, questionId: settled.id, question: settled });
    });
  }
}
