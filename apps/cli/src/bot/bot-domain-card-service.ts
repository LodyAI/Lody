import { createHash } from 'node:crypto';
import {
  BOT_INBOX_CARD_VERSION,
  buildPermissionSubjectRef,
  buildPrSubjectRef,
  canonicalInboxPrKey,
  escalateInboxEffort,
  getServerNow,
  normalizeBotInboxCardDoc,
  type BotInboxCardDoc,
  type BotInboxEffort,
  type MachineId,
  type PrStatus,
  type SessionId,
  type SessionPullRequestMergeState,
  type WorkspaceId,
} from '@lody/shared';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import type { Logger } from '@/utils/logger';
import {
  readBotInboxCardsFromRepo,
  readBotWatchedPrsFromRepo,
  upsertBotInboxCardInRepo,
  upsertBotWatchedPrInRepo,
} from './bot-catalog';

export interface BotDomainCardServiceDeps {
  readonly workspaceId: WorkspaceId;
  readonly machineId: MachineId;
  readonly userId: string;
  readonly manager: LoroDocumentManager;
  readonly logger: Logger;
  readonly now?: () => number;
}

const permissionCardId = (sessionId: SessionId, interactionId: string): string =>
  `permission_${createHash('sha256').update(`${sessionId}:${interactionId}`).digest('hex').slice(0, 24)}`;

const prCardId = (sessionId: SessionId, prUrl: string): string => {
  const canonical =
    canonicalInboxPrKey({ subject: { kind: 'pr', url: prUrl } }) ?? prUrl.trim().toLowerCase();
  return `pr_${createHash('sha256').update(`${sessionId}:${canonical}`).digest('hex').slice(0, 24)}`;
};

export class BotDomainCardService {
  private readonly deps: BotDomainCardServiceDeps;
  private readonly now: () => number;

  constructor(deps: BotDomainCardServiceDeps) {
    this.deps = deps;
    this.now = deps.now ?? getServerNow;
  }

  async syncPermissionRequest(args: {
    sessionId: SessionId;
    botId: string;
    interactionId: string;
    title?: string;
    summary?: string;
  }): Promise<BotInboxCardDoc | undefined> {
    const now = this.now();
    const id = permissionCardId(args.sessionId, args.interactionId);
    const raw = {
      v: BOT_INBOX_CARD_VERSION,
      id,
      forUserId: this.deps.userId,
      botId: args.botId,
      sourceSessionId: args.sessionId,
      kind: 'permission',
      status: 'active',
      priority: 10,
      isBlocking: true,
      urgency: 'blocking',
      engagementSource: 'auto',
      engagedAt: now,
      title: args.title?.trim() || 'Permission required',
      summary: args.summary?.trim() || 'Review the requested action',
      subjectRef: buildPermissionSubjectRef(args.sessionId, args.interactionId),
      createdAt: now,
      updatedAt: now,
    };
    const card = normalizeBotInboxCardDoc(raw, id);
    if (!card) return undefined;
    return await upsertBotInboxCardInRepo(
      this.deps.manager.repo,
      this.deps.workspaceId,
      this.deps.userId,
      id,
      (existing) => {
        if (existing) {
          if (existing.status === 'resolved' || existing.status === 'closed') {
            return existing;
          }
          return (
            normalizeBotInboxCardDoc(
              {
                ...existing,
                title: card.title,
                summary: card.summary,
                updatedAt: now,
              },
              id
            ) ?? existing
          );
        }
        return card;
      }
    );
  }

  async syncPrCard(args: {
    sessionId: SessionId;
    botId: string;
    prUrl: string;
    title?: string;
    summary?: string;
    details?: string;
    headSha?: string;
    base?: string;
    mergeMethod?: 'merge' | 'squash' | 'rebase';
    actions?: readonly ('approve_pr' | 'merge')[];
    lineCount?: number;
    effort?: BotInboxEffort;
    mergeable?: boolean | null;
    mergeableState?: string;
    conflictWithheldMerge?: boolean;
    onlyUpdateExisting?: boolean;
    expectedUpdatedAt?: number;
  }): Promise<BotInboxCardDoc | undefined> {
    const now = this.now();
    const id = prCardId(args.sessionId, args.prUrl);
    const subjectRef = buildPrSubjectRef(args.sessionId, args.prUrl);
    const hasConflict = args.mergeable === false || args.mergeableState === 'dirty';
    const rawActions = args.actions ? [...new Set(args.actions)] : undefined;
    const strippedMerge = Boolean(hasConflict && rawActions?.includes('merge'));
    const effectiveActions = rawActions
      ? hasConflict
        ? rawActions.filter((action) => action !== 'merge')
        : rawActions
      : undefined;
    const conflictWithheldMerge = hasConflict
      ? strippedMerge || args.conflictWithheldMerge === true
      : false;
    const subject = {
      kind: 'pr' as const,
      url: args.prUrl.trim(),
      ...(args.title?.trim() ? { approvalLabel: args.title.trim().slice(0, 80) } : {}),
      ...(args.headSha ? { headSha: args.headSha } : {}),
      ...(args.base ? { base: args.base } : {}),
      ...(args.mergeMethod ? { mergeMethod: args.mergeMethod } : {}),
      ...(effectiveActions && effectiveActions.length > 0 ? { actions: effectiveActions } : {}),
      ...(conflictWithheldMerge ? { conflictWithheldMerge: true } : {}),
      ...(args.lineCount !== undefined && Number.isFinite(args.lineCount) && args.lineCount >= 0
        ? { lineCount: Math.floor(args.lineCount) }
        : {}),
    };
    const effort = escalateInboxEffort({
      kind: 'pr_gate',
      effort: args.effort,
      subject,
    });
    const summary =
      args.summary?.trim() ||
      (hasConflict
        ? 'Branch has merge conflicts. Rebase and re-run checks before merging.'
        : 'Review the pull request before merging');
    const raw = {
      v: BOT_INBOX_CARD_VERSION,
      id,
      forUserId: this.deps.userId,
      botId: args.botId,
      sourceSessionId: args.sessionId,
      kind: 'pr_gate',
      status: 'active',
      priority: 5,
      isBlocking: true,
      urgency: hasConflict ? 'blocking' : 'important',
      ...(effort ? { effort } : {}),
      engagementSource: 'auto',
      engagedAt: now,
      title: args.title?.trim() || 'Pull request ready',
      summary,
      ...(args.details?.trim() ? { details: args.details.trim() } : {}),
      subjectRef,
      subject,
      createdAt: now,
      updatedAt: now,
    };
    const card = normalizeBotInboxCardDoc(raw, id);
    if (!card) return undefined;
    let skipped = false;
    const saved = await upsertBotInboxCardInRepo(
      this.deps.manager.repo,
      this.deps.workspaceId,
      this.deps.userId,
      id,
      (existing) => {
        if (existing) {
          if (
            existing.status === 'resolved' ||
            existing.status === 'closed' ||
            (args.expectedUpdatedAt !== undefined && existing.updatedAt !== args.expectedUpdatedAt)
          ) {
            if (args.onlyUpdateExisting) skipped = true;
            return existing;
          }
          return (
            normalizeBotInboxCardDoc(
              {
                ...existing,
                title: card.title,
                summary: card.summary,
                ...(card.details ? { details: card.details } : {}),
                ...(card.effort ? { effort: card.effort } : {}),
                urgency: card.urgency,
                subject: card.subject,
                updatedAt: now,
              },
              id
            ) ?? existing
          );
        }
        if (args.onlyUpdateExisting) {
          skipped = true;
          throw new Error('PR inbox card no longer exists');
        }
        return card;
      }
    ).catch((error) => {
      if (args.onlyUpdateExisting) {
        skipped = true;
        return undefined;
      }
      throw error;
    });
    return skipped ? undefined : saved;
  }

  async settlePrCard(args: {
    sessionId: SessionId;
    prUrl: string;
    outcome: 'merged' | 'closed' | 'conflict';
    expectedHeadSha?: string;
    settledBy?: 'human' | 'github' | 'host';
    finalHeadSha?: string;
    note?: string;
  }): Promise<BotInboxCardDoc | undefined> {
    const now = this.now();
    const id = prCardId(args.sessionId, args.prUrl);
    const subjectRef = buildPrSubjectRef(args.sessionId, args.prUrl);
    return await upsertBotInboxCardInRepo(
      this.deps.manager.repo,
      this.deps.workspaceId,
      this.deps.userId,
      id,
      (existing) => {
        if (!existing) throw new Error('PR inbox card not found');
        // Settled PR cards (resolved/closed) are immutable; never overwrite their resolution.
        if (existing.status === 'resolved' || existing.status === 'closed') {
          return existing;
        }
        if (
          args.outcome === 'merged' &&
          args.expectedHeadSha &&
          existing.subject?.headSha &&
          existing.subject.headSha !== args.expectedHeadSha
        ) {
          throw new Error('PR head commit changed; refusing stale merge settlement');
        }
        const resolved = args.outcome === 'merged';
        const nextSubject =
          args.finalHeadSha && existing.subject
            ? { ...existing.subject, headSha: args.finalHeadSha }
            : existing.subject;
        const next = normalizeBotInboxCardDoc(
          {
            ...existing,
            status: resolved ? 'resolved' : 'closed',
            snoozeUntil: undefined,
            automaticallyHeld: undefined,
            resolvedAt: now,
            updatedAt: now,
            ...(nextSubject ? { subject: nextSubject } : {}),
            resolution: {
              settledBy: args.settledBy ?? (resolved ? 'human' : 'host'),
              outcome: resolved ? 'succeeded' : 'unknown',
              status: args.outcome,
              ...(args.note ? { note: args.note } : {}),
              resolvedAt: now,
            },
            subjectRef,
          },
          id
        );
        if (!next) throw new Error('Invalid settled PR card');
        return next;
      }
    );
  }

  async settlePermissionInteraction(args: {
    sessionId: SessionId;
    interactionId: string;
    outcome: 'approved' | 'rejected' | 'expired' | 'cancelled';
    note?: string;
  }): Promise<BotInboxCardDoc | undefined> {
    const now = this.now();
    const id = permissionCardId(args.sessionId, args.interactionId);
    const subjectRef = buildPermissionSubjectRef(args.sessionId, args.interactionId);
    return await upsertBotInboxCardInRepo(
      this.deps.manager.repo,
      this.deps.workspaceId,
      this.deps.userId,
      id,
      (existing) => {
        if (!existing) throw new Error('Permission inbox card not found');
        const resolved = args.outcome === 'approved' || args.outcome === 'rejected';
        const next = normalizeBotInboxCardDoc(
          {
            ...existing,
            status: resolved ? 'resolved' : 'closed',
            snoozeUntil: undefined,
            automaticallyHeld: undefined,
            resolvedAt: now,
            updatedAt: now,
            resolution: {
              settledBy: resolved ? 'human' : 'host',
              outcome:
                args.outcome === 'approved'
                  ? 'succeeded'
                  : args.outcome === 'rejected'
                    ? 'failed'
                    : 'unknown',
              status: args.outcome,
              ...(args.note ? { note: args.note } : {}),
              resolvedAt: now,
            },
            subjectRef,
          },
          id
        );
        if (!next) throw new Error('Invalid settled permission card');
        return next;
      }
    );
  }

  /**
   * Reconciles existing open `pr_gate` Inbox cards against live PR poller observations.
   * Never creates unsolicited cards for PRs that do not already have an open card;
   * settles merged/closed cards and updates conflict gating (`merge` stripped on dirty,
   * restored when clean) on open cards.
   */
  async syncPrObservations(args: {
    sessionId: SessionId;
    botId: string;
    observations: readonly {
      readonly url: string;
      readonly status: PrStatus;
      readonly headSha?: string;
      readonly mergeState: SessionPullRequestMergeState | null;
    }[];
  }): Promise<{ readonly updated: number; readonly settled: number }> {
    if (args.observations.length === 0) return { updated: 0, settled: 0 };
    const allCards = await readBotInboxCardsFromRepo(
      this.deps.manager.repo,
      this.deps.workspaceId,
      this.deps.userId
    );
    const openPrCards = new Map<string, BotInboxCardDoc[]>();
    for (const card of Object.values(allCards)) {
      if (card.kind !== 'pr_gate') continue;
      if (card.status !== 'active' && card.status !== 'snoozed') continue;
      if (card.sourceSessionId !== args.sessionId && card.botId !== args.botId) continue;
      const key = canonicalInboxPrKey(card);
      if (!key) continue;
      const list = openPrCards.get(key) ?? [];
      list.push(card);
      openPrCards.set(key, list);
    }

    const now = this.now();
    try {
      const watched = await readBotWatchedPrsFromRepo(
        this.deps.manager.repo,
        this.deps.workspaceId,
        args.botId as import('@lody/shared').BotId
      );
      if (Object.keys(watched).length > 0) {
        const watchedByUrl = new Map<string, string>();
        for (const doc of Object.values(watched)) {
          const urlKey = canonicalInboxPrKey({ subject: { kind: 'pr', url: doc.url } });
          if (urlKey) watchedByUrl.set(urlKey, doc.key);
        }
        for (const obs of args.observations) {
          const urlKey = canonicalInboxPrKey({ subject: { kind: 'pr', url: obs.url } });
          const prKey = urlKey ? watchedByUrl.get(urlKey) : undefined;
          if (!prKey) continue;
          const prev = watched[prKey];
          if (!prev) continue;
          if (prev.status === obs.status && (!obs.headSha || prev.headSha === obs.headSha))
            continue;
          await upsertBotWatchedPrInRepo(
            this.deps.manager.repo,
            this.deps.workspaceId,
            args.botId as import('@lody/shared').BotId,
            prKey,
            (latest) => ({
              ...(latest ?? prev),
              status: obs.status,
              ...(obs.headSha ? { headSha: obs.headSha } : {}),
              updatedAt: now,
            })
          );
        }
      }
    } catch (error) {
      this.deps.logger.debug(
        `[bot-domain-cards] watched PR sync skipped: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }

    if (openPrCards.size === 0) return { updated: 0, settled: 0 };

    let updated = 0;
    let settled = 0;
    const conflictSummary = 'Branch has merge conflicts. Rebase and re-run checks before merging.';

    for (const obs of args.observations) {
      const key = canonicalInboxPrKey({ subject: { kind: 'pr', url: obs.url } });
      if (!key) continue;
      const matches = openPrCards.get(key);
      if (!matches?.length) continue;

      for (const existing of matches) {
        const cardSessionId = existing.sourceSessionId as SessionId;

        if (obs.status === 'merged') {
          try {
            const settledCard = await this.settlePrCard({
              sessionId: cardSessionId,
              prUrl: existing.subject?.url ?? obs.url,
              outcome: 'merged',
              settledBy: 'github',
              ...(obs.headSha ? { finalHeadSha: obs.headSha } : {}),
            });
            if (settledCard?.resolution?.settledBy === 'github' && settledCard.resolvedAt === now) {
              settled += 1;
            }
          } catch (error) {
            this.deps.logger.debug(
              `[bot-domain-cards] skipped PR merge settlement for ${existing.id}: ${
                error instanceof Error ? error.message : String(error)
              }`
            );
          }
          continue;
        }
        if (obs.status === 'closed') {
          try {
            const settledCard = await this.settlePrCard({
              sessionId: cardSessionId,
              prUrl: existing.subject?.url ?? obs.url,
              outcome: 'closed',
              settledBy: 'github',
            });
            if (settledCard?.resolution?.settledBy === 'github' && settledCard.resolvedAt === now) {
              settled += 1;
            }
          } catch (error) {
            this.deps.logger.debug(
              `[bot-domain-cards] skipped PR close settlement for ${existing.id}: ${
                error instanceof Error ? error.message : String(error)
              }`
            );
          }
          continue;
        }
        if (obs.status !== 'open') continue;

        const hasConflict = obs.mergeState === 'd';
        const mergeable = obs.mergeState === 'd' ? false : obs.mergeState === 'c' ? true : null;
        const existingActions = existing.subject?.actions ?? [];
        const hadMergeWithheld = existing.subject?.conflictWithheldMerge === true;
        const baseActions: readonly ('approve_pr' | 'merge')[] = hasConflict
          ? existingActions
          : hadMergeWithheld
            ? [...new Set([...existingActions, 'merge' as const])]
            : existingActions;
        const headChanged = Boolean(obs.headSha && obs.headSha !== existing.subject?.headSha);
        const conflictChanged = hasConflict
          ? existingActions.includes('merge') || existing.urgency !== 'blocking'
          : existing.urgency === 'blocking' || hadMergeWithheld;
        if (!headChanged && !conflictChanged) continue;

        const nextSummary = hasConflict
          ? conflictSummary
          : existing.summary === conflictSummary
            ? 'Review the pull request before merging'
            : existing.summary;

        const synced = await this.syncPrCard({
          sessionId: cardSessionId,
          botId: existing.botId || args.botId,
          prUrl: existing.subject?.url ?? obs.url,
          title: existing.title,
          summary: nextSummary,
          ...(existing.details ? { details: existing.details } : {}),
          ...((obs.headSha ?? existing.subject?.headSha)
            ? { headSha: obs.headSha ?? existing.subject?.headSha }
            : {}),
          ...(existing.subject?.base ? { base: existing.subject.base } : {}),
          ...(existing.subject?.mergeMethod ? { mergeMethod: existing.subject.mergeMethod } : {}),
          ...(existing.subject?.lineCount !== undefined
            ? { lineCount: existing.subject.lineCount }
            : {}),
          ...(existing.effort ? { effort: existing.effort } : {}),
          actions: baseActions,
          conflictWithheldMerge:
            hasConflict && (existingActions.includes('merge') || hadMergeWithheld),
          mergeable,
          ...(hasConflict ? { mergeableState: 'dirty' } : {}),
          onlyUpdateExisting: true,
          expectedUpdatedAt: existing.updatedAt,
        });
        if (synced) updated += 1;
      }
    }
    return { updated, settled };
  }
}
