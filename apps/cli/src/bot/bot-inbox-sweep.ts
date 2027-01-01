import {
  evaluateBotPromisesTick,
  expireDueSnoozedCards,
  formatBotChildWatchWakePrompt,
  formatBotPromiseWakePrompt,
  getServerNow,
  getSessionRoomId,
  hasActionableInboxSweepOutcome,
  hasFailedLatestTurn,
  isBotSession,
  patchSessionBotMarker,
  reconcilePacing,
  resetStalePriorities,
  type BotId,
  type SessionId,
  type SessionMeta,
  type MachineId,
  type WorkspaceId,
} from '@lody/shared';
import { listAliveSessionMetas } from '@/lib/command-runtime';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import { getAliveDocMeta } from '@/lib/loro/repo-existence';
import { formatErrorMessage } from '@/utils/format-error';
import type { Logger } from '@/utils/logger';
import {
  readBotChildWatchesFromRepo,
  readBotInboxCardsFromRepo,
  readBotPromisesFromRepo,
  readWorkspaceBotsFromRepo,
  upsertBotChildWatchInRepo,
  upsertBotInboxCardInRepo,
  upsertBotPromiseInRepo,
} from './bot-catalog';
import { enqueueBotSessionTurn } from './bot-turn-enqueue';

export interface BotInboxSweepDeps {
  readonly workspaceId: WorkspaceId;
  readonly machineId: MachineId;
  readonly userId: string;
  readonly manager: LoroDocumentManager;
  readonly logger: Logger;
  readonly now?: () => number;
  readonly intervalMs?: number;
  readonly enqueueSessionCheck?: (sessionId: SessionId) => void;
}

export interface BotInboxSweepResult {
  readonly expired: number;
  readonly reset: number;
  readonly paced: number;
  readonly woken: number;
  readonly promisesWoken?: number;
  readonly promisesExpired?: number;
  readonly childWatchesWoken?: number;
  readonly hasActionableOutcome: boolean;
}

const EMPTY_RESULT: BotInboxSweepResult = {
  expired: 0,
  reset: 0,
  paced: 0,
  woken: 0,
  hasActionableOutcome: false,
};

export class BotInboxSweep {
  private readonly deps: BotInboxSweepDeps;
  private readonly now: () => number;
  private readonly intervalMs: number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private active: Promise<BotInboxSweepResult> | null = null;
  private disposed = false;

  constructor(deps: BotInboxSweepDeps) {
    this.deps = deps;
    this.now = deps.now ?? getServerNow;
    this.intervalMs = deps.intervalMs ?? 60_000;
  }

  start(): void {
    if (this.disposed || this.timer) return;
    this.schedule();
  }

  async stop(): Promise<void> {
    this.disposed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.active) await this.active.catch(() => undefined);
  }

  private schedule(): void {
    if (this.disposed) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.disposed) return;
      void this.scanOnce()
        .catch((error) =>
          this.deps.logger.debug(`[bot-inbox-sweep] scan failed: ${formatErrorMessage(error)}`)
        )
        .finally(() => this.schedule());
    }, this.intervalMs);
    this.timer.unref?.();
  }

  async scanOnce(now: number = this.now()): Promise<BotInboxSweepResult> {
    if (this.disposed) return EMPTY_RESULT;
    if (this.active) return await this.active;
    const run = this.runScan(now);
    this.active = run;
    try {
      return await run;
    } finally {
      if (this.active === run) this.active = null;
    }
  }

  private async runScan(now: number): Promise<BotInboxSweepResult> {
    const cards = await readBotInboxCardsFromRepo(
      this.deps.manager.repo,
      this.deps.workspaceId,
      this.deps.userId
    );
    const list = Object.values(cards);

    const { promisesWoken, promisesExpired, childWatchesWoken } =
      await this.sweepOwnedBotWorkflows(now);
    const workflowOutcome = promisesWoken > 0 || promisesExpired > 0 || childWatchesWoken > 0;

    if (list.length === 0) {
      return {
        expired: 0,
        reset: 0,
        paced: 0,
        woken: 0,
        promisesWoken,
        promisesExpired,
        childWatchesWoken,
        hasActionableOutcome: workflowOutcome,
      };
    }

    const dueSnoozeAt = new Map<string, number>();
    for (const card of list) {
      if (
        card.status === 'snoozed' &&
        card.automaticallyHeld !== true &&
        card.snoozeUntil !== undefined &&
        card.snoozeUntil <= now
      ) {
        dueSnoozeAt.set(card.id, card.snoozeUntil);
      }
    }

    const archivedBotIds = new Set<string>();
    const failedTreeIds = new Set<string>();
    try {
      const bots = await readWorkspaceBotsFromRepo(this.deps.manager.repo, this.deps.workspaceId);
      for (const bot of Object.values(bots)) {
        if (bot?.isArchived && bot.id) archivedBotIds.add(bot.id);
      }
    } catch (error) {
      this.deps.logger.debug(
        `[bot-inbox-sweep] bot archive lookup skipped: ${formatErrorMessage(error)}`
      );
    }
    try {
      const sessions = await listAliveSessionMetas(this.deps.manager);
      for (const entry of sessions) {
        if (entry.meta.id && hasFailedLatestTurn(entry.meta)) {
          failedTreeIds.add(entry.meta.id);
        }
      }
    } catch (error) {
      this.deps.logger.debug(
        `[bot-inbox-sweep] failed session lookup skipped: ${formatErrorMessage(error)}`
      );
    }

    const snapshotUpdatedAt = new Map<string, number>(
      list.map((card) => [card.id, card.updatedAt])
    );
    const expiredResult = expireDueSnoozedCards(list, now);
    const resetResult = resetStalePriorities(expiredResult.cards, now, {
      archivedBotIds,
      failedTreeIds,
    });
    const pacingResult = reconcilePacing(resetResult.cards, now);

    const changedIds = new Set<string>([
      ...expiredResult.due.map((card) => card.id),
      ...resetResult.changed.map((card) => card.id),
      ...pacingResult.changedIds,
    ]);
    let woken = 0;
    for (const card of pacingResult.cards) {
      if (!changedIds.has(card.id)) continue;
      let applied = false;
      const expectedUpdatedAt = snapshotUpdatedAt.get(card.id);
      const saved = await upsertBotInboxCardInRepo(
        this.deps.manager.repo,
        this.deps.workspaceId,
        this.deps.userId,
        card.id,
        (latest) => {
          if (!latest) return card;
          if (
            latest.status === 'resolved' ||
            latest.status === 'closed' ||
            (expectedUpdatedAt !== undefined && latest.updatedAt !== expectedUpdatedAt)
          ) {
            return latest;
          }
          applied = true;
          return card;
        }
      );
      if (!applied) continue;
      const snoozeAt = dueSnoozeAt.get(saved.id);
      if (snoozeAt !== undefined) {
        try {
          const targetSessionId = card.sourceSessionId as SessionId;
          const meta = await getAliveDocMeta<SessionMeta>(
            this.deps.manager,
            getSessionRoomId(targetSessionId)
          ).catch(() => undefined);
          if (meta && isBotSession(meta)) {
            await enqueueBotSessionTurn({
              manager: this.deps.manager,
              workspaceId: this.deps.workspaceId,
              machineId: this.deps.machineId,
              sessionId: targetSessionId,
              meta,
              userId: this.deps.userId,
              prompt: `[Inbox card due: ${card.title} (id: ${card.id})]`,
              operationId: `botInboxSnooze:${card.id}:${snoozeAt}`,
              enqueueSessionCheck: this.deps.enqueueSessionCheck,
            });
            woken += 1;
          }
        } catch (error) {
          this.deps.logger.debug(
            `[bot-inbox-sweep] snooze wake failed for ${card.id}: ${formatErrorMessage(error)}`
          );
        }
      }
    }

    const outcome = {
      expired: expiredResult.due.length,
      reset: resetResult.changed.length,
      paced: pacingResult.changedIds.length,
      woken,
    };
    return {
      ...outcome,
      promisesWoken,
      promisesExpired,
      childWatchesWoken,
      hasActionableOutcome: hasActionableInboxSweepOutcome(outcome) || workflowOutcome,
    };
  }

  private async sweepOwnedBotWorkflows(
    now: number
  ): Promise<{ promisesWoken: number; promisesExpired: number; childWatchesWoken: number }> {
    let promisesWoken = 0;
    let promisesExpired = 0;
    let childWatchesWoken = 0;
    let bots: Array<{ id?: string; ownerUserId?: string; isArchived?: boolean } | undefined> = [];
    try {
      bots = await readWorkspaceBotsFromRepo(this.deps.manager.repo, this.deps.workspaceId);
    } catch {
      return { promisesWoken, promisesExpired, childWatchesWoken };
    }
    const ownedBotIds = bots
      .filter((b) => b?.id && !b.isArchived && b.ownerUserId === this.deps.userId)
      .map((b) => b!.id as BotId);

    for (const botId of ownedBotIds) {
      // 1. Evaluate due / overdue / 7d-expired promises (#9)
      try {
        const promiseMap = await readBotPromisesFromRepo(
          this.deps.manager.repo,
          this.deps.workspaceId,
          botId
        );
        const actions = evaluateBotPromisesTick(Object.values(promiseMap), now);
        for (const action of actions) {
          if (action.kind === 'expire_unconfirmed') {
            await upsertBotPromiseInRepo(
              this.deps.manager.repo,
              this.deps.workspaceId,
              botId,
              action.promise.id,
              (latest) =>
                latest && latest.status === 'pending' ? action.promise : (latest ?? action.promise)
            );
            promisesExpired += 1;
            continue;
          }
          let applied = false;
          await upsertBotPromiseInRepo(
            this.deps.manager.repo,
            this.deps.workspaceId,
            botId,
            action.promise.id,
            (latest) => {
              if (!latest || latest.status !== 'pending') return latest ?? action.promise;
              if (latest.lastReminderAt === action.promise.lastReminderAt) return latest;
              applied = true;
              return action.promise;
            }
          );
          if (!applied) continue;
          const meta = await getAliveDocMeta<SessionMeta>(
            this.deps.manager,
            getSessionRoomId(action.promise.sourceSessionId)
          ).catch(() => undefined);
          if (meta && isBotSession(meta)) {
            if (meta.bot?.turnState === 'sleeping') {
              await this.deps.manager.repo
                .upsertDocMeta(getSessionRoomId(meta.id), {
                  bot: patchSessionBotMarker(meta.bot, { turnState: 'working' }),
                })
                .catch(() => undefined);
            }
            await enqueueBotSessionTurn({
              manager: this.deps.manager,
              workspaceId: this.deps.workspaceId,
              machineId: this.deps.machineId,
              sessionId: action.promise.sourceSessionId,
              meta,
              userId: this.deps.userId,
              prompt: formatBotPromiseWakePrompt({
                promise: action.promise,
                overdueDays: action.overdueDays,
              }),
              operationId: `botPromise:${action.promise.id}:${action.bucket}`,
              enqueueSessionCheck: this.deps.enqueueSessionCheck,
            });
            promisesWoken += 1;
          }
        }
      } catch (error) {
        this.deps.logger.debug(
          `[bot-inbox-sweep] promise sweep failed for ${botId}: ${formatErrorMessage(error)}`
        );
      }

      // 2. Evaluate armed one-shot child watches (#8)
      try {
        const watchMap = await readBotChildWatchesFromRepo(
          this.deps.manager.repo,
          this.deps.workspaceId,
          botId
        );
        for (const watch of Object.values(watchMap)) {
          if (watch.status !== 'armed' || !watch.notifyOnResponse) continue;
          const childMeta = await getAliveDocMeta<SessionMeta>(
            this.deps.manager,
            getSessionRoomId(watch.childSessionId)
          ).catch(() => undefined);
          if (!childMeta) continue;
          const reason: 'completed' | 'failed' | 'blocked' | null =
            childMeta.status?.type === 'requestPermission' || childMeta.bot?.turnState === 'blocked'
              ? 'blocked'
              : hasFailedLatestTurn(childMeta)
                ? 'failed'
                : childMeta.status?.type === 'idle' &&
                    Boolean(childMeta.lastHandledUserMsgId) &&
                    childMeta.lastHandledUserMsgId === childMeta.latestUserMsgId
                  ? 'completed'
                  : null;
          if (!reason) continue;
          let claimed = false;
          await upsertBotChildWatchInRepo(
            this.deps.manager.repo,
            this.deps.workspaceId,
            botId,
            watch.childSessionId,
            (latest) => {
              if (!latest || latest.status !== 'armed') return latest ?? watch;
              claimed = true;
              return {
                ...latest,
                status: 'notified',
                settledReason: reason,
                notifiedAt: now,
                updatedAt: now,
              };
            }
          );
          if (!claimed) continue;
          const parentMeta = await getAliveDocMeta<SessionMeta>(
            this.deps.manager,
            getSessionRoomId(watch.parentSessionId)
          ).catch(() => undefined);
          if (parentMeta && isBotSession(parentMeta)) {
            if (parentMeta.bot?.turnState === 'sleeping') {
              await this.deps.manager.repo
                .upsertDocMeta(getSessionRoomId(parentMeta.id), {
                  bot: patchSessionBotMarker(parentMeta.bot, { turnState: 'working' }),
                })
                .catch(() => undefined);
            }
            await enqueueBotSessionTurn({
              manager: this.deps.manager,
              workspaceId: this.deps.workspaceId,
              machineId: this.deps.machineId,
              sessionId: watch.parentSessionId,
              meta: parentMeta,
              userId: this.deps.userId,
              prompt: formatBotChildWatchWakePrompt({
                childSessionId: watch.childSessionId,
                childTitle: childMeta.title,
                reason,
                note: watch.note,
              }),
              operationId: `botChildWatch:${watch.childSessionId}:${watch.armedAt}`,
              enqueueSessionCheck: this.deps.enqueueSessionCheck,
            });
            childWatchesWoken += 1;
          }
        }
      } catch (error) {
        this.deps.logger.debug(
          `[bot-inbox-sweep] child watch sweep failed for ${botId}: ${formatErrorMessage(error)}`
        );
      }
    }

    return { promisesWoken, promisesExpired, childWatchesWoken };
  }
}
