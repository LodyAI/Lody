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
  reconcilePacing,
  resetStalePriorities,
  readBotInboxCardsFromFlock,
  writeBotInboxCardToFlock,
  type BotId,
  type SessionId,
  type SessionMeta,
  type MachineId,
  type WorkspaceId,
} from '@lody/shared';
import { AutomationWakeGate } from '@/automations/wake-gate';
import { listAliveSessionMetas } from '@/lib/command-runtime';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import { getAliveDocMeta } from '@/lib/loro/repo-existence';
import { formatErrorMessage } from '@/utils/format-error';
import type { Logger } from '@/utils/logger';
import {
  patchSessionBotMarkerFresh,
  readBotChildWatchesFromRepo,
  readBotInboxCardsFromRepo,
  readBotPromisesFromRepo,
  readWorkspaceBotsFromRepo,
  upsertBotChildWatchInRepo,
  upsertBotPromiseInRepo,
  withBotInboxFlockWrite,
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
  readonly wakeGate?: AutomationWakeGate;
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
  private readonly wakeGate?: AutomationWakeGate;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private active: Promise<BotInboxSweepResult> | null = null;
  private disposed = false;

  constructor(deps: BotInboxSweepDeps) {
    this.deps = deps;
    this.now = deps.now ?? getServerNow;
    this.intervalMs = deps.intervalMs ?? 60_000;
    this.wakeGate = deps.wakeGate;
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

  private schedule(delayMs: number = this.intervalMs): void {
    if (this.disposed) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.disposed) return;
      const gate = this.wakeGate?.evaluate(this.now());
      if (gate && !gate.allowed) {
        this.schedule(gate.retryAfterMs);
        return;
      }
      void this.scanOnce()
        .catch((error) =>
          this.deps.logger.debug(`[bot-inbox-sweep] scan failed: ${formatErrorMessage(error)}`)
        )
        .finally(() => this.schedule());
    }, delayMs);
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
      const expectedUpdatedAt = snapshotUpdatedAt.get(card.id);
      const snoozeAt = dueSnoozeAt.get(card.id);

      // Enqueue due snooze wakes BEFORE flipping status to 'active' so transient
      // enqueue failures retry on the next sweep instead of silently losing the wake.
      if (snoozeAt !== undefined) {
        const liveCards = await readBotInboxCardsFromRepo(
          this.deps.manager.repo,
          this.deps.workspaceId,
          this.deps.userId
        ).catch(() => undefined);
        const live = liveCards?.[card.id];
        if (
          !live ||
          live.status !== 'snoozed' ||
          live.snoozeUntil !== snoozeAt ||
          (expectedUpdatedAt !== undefined && live.updatedAt !== expectedUpdatedAt)
        ) {
          continue;
        }
        try {
          const targetSessionId = live.sourceSessionId as SessionId;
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
              prompt: `[Inbox card due: ${live.title} (id: ${live.id})]`,
              operationId: `botInboxSnooze:${live.id}:${snoozeAt}`,
              author: { v: 1, kind: 'system' },
              enqueueSessionCheck: this.deps.enqueueSessionCheck,
            });
            await patchSessionBotMarkerFresh(this.deps.manager, targetSessionId, (current) =>
              current.turnState === 'sleeping' ? { turnState: 'working' } : null
            );
            woken += 1;
          }
        } catch (error) {
          this.deps.logger.debug(
            `[bot-inbox-sweep] snooze wake failed for ${card.id}: ${formatErrorMessage(error)}`
          );
          continue;
        }
      }

      // Never resurrect deleted/pruned cards and refuse overwriting concurrent updates.
      try {
        await withBotInboxFlockWrite(
          this.deps.manager.repo,
          this.deps.workspaceId,
          this.deps.userId,
          (flock) => {
            const latest = readBotInboxCardsFromFlock(flock)[card.id];
            if (
              !latest ||
              latest.status === 'resolved' ||
              latest.status === 'closed' ||
              (expectedUpdatedAt !== undefined && latest.updatedAt !== expectedUpdatedAt) ||
              (snoozeAt !== undefined &&
                (latest.status !== 'snoozed' || latest.snoozeUntil !== snoozeAt))
            ) {
              return false;
            }
            writeBotInboxCardToFlock(flock, card);
            return true;
          }
        );
      } catch (error) {
        this.deps.logger.debug(
          `[bot-inbox-sweep] persist failed for ${card.id}: ${formatErrorMessage(error)}`
        );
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
      const promiseMap = await readBotPromisesFromRepo(
        this.deps.manager.repo,
        this.deps.workspaceId,
        botId
      ).catch(() => ({}) as Awaited<ReturnType<typeof readBotPromisesFromRepo>>);
      const promiseActions = evaluateBotPromisesTick(Object.values(promiseMap), now);
      for (const action of promiseActions) {
        try {
          const snapshot = promiseMap[action.promise.id];
          if (!snapshot) continue;
          if (action.kind === 'expire_unconfirmed') {
            const expiredDoc = await upsertBotPromiseInRepo(
              this.deps.manager.repo,
              this.deps.workspaceId,
              botId,
              action.promise.id,
              (latest) => {
                if (
                  !latest ||
                  latest.status !== 'pending' ||
                  latest.createdAt !== snapshot.createdAt ||
                  latest.dueAt !== snapshot.dueAt ||
                  latest.rescheduleCount !== snapshot.rescheduleCount
                ) {
                  return null;
                }
                return action.promise;
              }
            );
            if (expiredDoc) promisesExpired += 1;
            continue;
          }
          const meta = await getAliveDocMeta<SessionMeta>(
            this.deps.manager,
            getSessionRoomId(action.promise.sourceSessionId)
          ).catch(() => undefined);
          if (!meta || !isBotSession(meta)) continue;

          // Enqueue BEFORE persisting lastReminderAt using a reschedule-scoped
          // deterministic operationId so enqueue failures retry cleanly and
          // reschedules never collide on operationId.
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
            operationId: `botPromise:${action.promise.id}:c${snapshot.createdAt}:r${snapshot.rescheduleCount}:${action.bucket}`,
            author: { v: 1, kind: 'system' },
            enqueueSessionCheck: this.deps.enqueueSessionCheck,
          });
          await patchSessionBotMarkerFresh(
            this.deps.manager,
            action.promise.sourceSessionId,
            (current) => (current.turnState === 'sleeping' ? { turnState: 'working' } : null)
          );
          const persisted = await upsertBotPromiseInRepo(
            this.deps.manager.repo,
            this.deps.workspaceId,
            botId,
            action.promise.id,
            (latest) => {
              if (
                !latest ||
                latest.status !== 'pending' ||
                latest.createdAt !== snapshot.createdAt ||
                latest.dueAt !== snapshot.dueAt ||
                latest.rescheduleCount !== snapshot.rescheduleCount ||
                latest.lastReminderAt !== snapshot.lastReminderAt
              ) {
                return null;
              }
              return action.promise;
            }
          );
          if (persisted) promisesWoken += 1;
        } catch (error) {
          this.deps.logger.debug(
            `[bot-inbox-sweep] promise ${action.promise.id} failed for ${botId}: ${formatErrorMessage(error)}`
          );
        }
      }

      // 2. Evaluate armed one-shot child watches (#8)
      const watchMap = await readBotChildWatchesFromRepo(
        this.deps.manager.repo,
        this.deps.workspaceId,
        botId
      ).catch(() => ({}));
      for (const watch of Object.values(watchMap)) {
        try {
          if (watch.status !== 'armed' || !watch.notifyOnResponse) continue;
          const childMeta = await getAliveDocMeta<SessionMeta>(
            this.deps.manager,
            getSessionRoomId(watch.childSessionId)
          ).catch(() => undefined);
          if (!childMeta) continue;
          const isBlocked =
            childMeta.status?.type === 'requestPermission' ||
            childMeta.bot?.turnState === 'blocked';
          const reason: 'completed' | 'failed' | 'blocked' | null =
            isBlocked && watch.blockedNotifiedAt === undefined
              ? 'blocked'
              : hasFailedLatestTurn(childMeta)
                ? 'failed'
                : !isBlocked &&
                    childMeta.status?.type === 'idle' &&
                    Boolean(childMeta.lastHandledUserMsgId) &&
                    childMeta.lastHandledUserMsgId === childMeta.latestUserMsgId
                  ? 'completed'
                  : null;
          if (!reason) continue;

          const parentMeta = await getAliveDocMeta<SessionMeta>(
            this.deps.manager,
            getSessionRoomId(watch.parentSessionId)
          ).catch(() => undefined);
          if (!parentMeta || !isBotSession(parentMeta)) continue;

          // If this is a direct delegated child whose parent already ran a turn
          // after the child's latest activity (for example via the native
          // delegated completion receipt), mark the watch notified without
          // enqueuing a redundant second wake.
          const isDirectDelegatedChild =
            childMeta.openedBySessionId === watch.parentSessionId ||
            childMeta.parentSessionId === watch.parentSessionId;
          const parentLastMsgAt =
            typeof parentMeta.lastMessageAt === 'number' ? parentMeta.lastMessageAt : 0;
          const childLastMsgAt =
            typeof childMeta.lastMessageAt === 'number' ? childMeta.lastMessageAt : 0;
          const parentAlreadyHandledDelegatedSettle =
            reason !== 'blocked' &&
            isDirectDelegatedChild &&
            childLastMsgAt > 0 &&
            parentLastMsgAt >= childLastMsgAt &&
            parentLastMsgAt >= watch.armedAt;

          if (!parentAlreadyHandledDelegatedSettle) {
            const opSuffix = reason === 'blocked' ? 'blocked' : 'settled';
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
                summary: childMeta.status?.type ? `status: ${childMeta.status.type}` : undefined,
              }),
              operationId: `botChildWatch:${watch.childSessionId}:${watch.watchId ?? watch.armedAt}:${opSuffix}`,
              author: { v: 1, kind: 'system' },
              enqueueSessionCheck: this.deps.enqueueSessionCheck,
            });
            await patchSessionBotMarkerFresh(this.deps.manager, watch.parentSessionId, (current) =>
              current.turnState === 'sleeping' ? { turnState: 'working' } : null
            );
          }
          const persisted = await upsertBotChildWatchInRepo(
            this.deps.manager.repo,
            this.deps.workspaceId,
            botId,
            watch.childSessionId,
            (latest) => {
              if (
                !latest ||
                latest.status !== 'armed' ||
                latest.armedAt !== watch.armedAt ||
                latest.watchId !== watch.watchId ||
                latest.parentSessionId !== watch.parentSessionId ||
                !latest.notifyOnResponse
              ) {
                return null;
              }
              if (reason === 'blocked') {
                if (latest.blockedNotifiedAt !== undefined) return null;
                return {
                  ...latest,
                  blockedNotifiedAt: now,
                  updatedAt: now,
                };
              }
              return {
                ...latest,
                status: 'notified',
                settledReason: reason,
                notifiedAt: now,
                updatedAt: now,
              };
            }
          );
          if (persisted && !parentAlreadyHandledDelegatedSettle) childWatchesWoken += 1;
        } catch (error) {
          this.deps.logger.debug(
            `[bot-inbox-sweep] child watch ${watch.childSessionId} failed for ${botId}: ${formatErrorMessage(error)}`
          );
        }
      }
    }

    return { promisesWoken, promisesExpired, childWatchesWoken };
  }
}
