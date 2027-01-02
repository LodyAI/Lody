import { createHash } from 'node:crypto';
import {
  BOT_INBOX_CARD_VERSION,
  BOT_INBOX_RETENTION_LIMIT,
  buildPermissionSubjectRef,
  buildPrSubjectRef,
  canonicalInboxPrKey,
  createDefaultBotPrWatchGuard,
  deleteBotInboxCardFromFlock,
  escalateInboxEffort,
  evaluateBotPrWatchObservation,
  getServerNow,
  normalizeBotInboxCardDoc,
  readBotInboxCardsFromFlock,
  selectPrunableBotInboxCardIds,
  writeBotInboxCardToFlock,
  type BotId,
  type BotInboxAttachment,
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
  withBotInboxFlockWrite,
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

const formatAutoPrCardTitle = (prUrl: string, sessionTitle?: string): string => {
  const trimmedTitle = sessionTitle?.trim();
  if (trimmedTitle) return trimmedTitle.slice(0, 120);
  const match = prUrl.match(/\/(?:pull|merge_requests)\/(\d+)/i);
  return match ? `Review PR #${match[1]}` : 'Pull request ready';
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

  /**
   * Creates or refreshes a head-pinned `pr_gate` merge-approval card for a PR
   * proposed by `lody_bot_pr(action="merge")`. Atomically supersedes any prior
   * open PR review card or stale-SHA merge card owned by the same Bot so every
   * PR has at most one active Needs-you card, and refuses if another Bot owns
   * an open card for the same PR.
   */
  async proposePrMergeCard(args: {
    sessionId: SessionId;
    botId: string;
    prUrl: string;
    title: string;
    summary?: string;
    details?: string;
    headSha: string;
    base: string;
    mergeMethod: 'merge' | 'squash' | 'rebase';
    lineCount?: number;
    attachments?: readonly BotInboxAttachment[];
  }): Promise<BotInboxCardDoc> {
    const now = this.now();
    const prKey = canonicalInboxPrKey({ subject: { kind: 'pr', url: args.prUrl } });
    if (!prKey) throw new Error('Invalid GitHub pull request URL');
    const id = prCardId(args.sessionId, args.prUrl);
    const subjectRef = buildPrSubjectRef(args.sessionId, args.prUrl);
    const subject = {
      kind: 'pr' as const,
      url: args.prUrl.trim(),
      approvalLabel: args.title.trim().slice(0, 80),
      headSha: args.headSha.trim(),
      base: args.base.trim(),
      mergeMethod: args.mergeMethod,
      actions: ['merge' as const],
      ...(args.lineCount !== undefined && Number.isFinite(args.lineCount) && args.lineCount >= 0
        ? { lineCount: Math.floor(args.lineCount) }
        : {}),
    };
    const effort = escalateInboxEffort({ kind: 'pr_gate', subject });
    const summary =
      args.summary?.trim() ||
      `Approve a ${args.mergeMethod} merge into ${args.base.trim()} at ${args.headSha.trim().slice(0, 7)}.`;

    return await withBotInboxFlockWrite(
      this.deps.manager.repo,
      this.deps.workspaceId,
      this.deps.userId,
      (flock) => {
        const current = readBotInboxCardsFromFlock(flock);
        const openForSamePr = Object.values(current).filter(
          (card) =>
            card.forUserId === this.deps.userId &&
            (card.status === 'active' || card.status === 'snoozed') &&
            canonicalInboxPrKey(card) === prKey
        );
        const otherBotCard = openForSamePr.find((card) => card.botId !== args.botId);
        if (otherBotCard) {
          throw new Error(
            `Another Bot already holds an open Inbox card for this pull request: ${otherBotCard.id}`
          );
        }

        // Reuse an identical open pr_gate card for the same pinned head & base.
        const exactSameGate = openForSamePr.find(
          (card) =>
            card.kind === 'pr_gate' &&
            card.subject?.headSha === subject.headSha &&
            card.subject?.base === subject.base
        );
        if (exactSameGate) {
          const refreshed = normalizeBotInboxCardDoc(
            {
              ...exactSameGate,
              status: 'active',
              snoozeUntil: undefined,
              automaticallyHeld: undefined,
              title: args.title.trim() || exactSameGate.title,
              summary,
              ...(args.details?.trim() ? { details: args.details.trim() } : {}),
              ...(effort ? { effort } : {}),
              ...(args.attachments?.length ? { attachments: args.attachments } : {}),
              subject,
              updatedAt: now,
            },
            exactSameGate.id
          );
          if (!refreshed) throw new Error('Invalid PR merge card');
          writeBotInboxCardToFlock(flock, refreshed);
          return refreshed;
        }

        // Supersede any existing open review or stale-SHA card for this PR,
        // preserving attachments/details if not explicitly provided.
        let inheritedAttachments: readonly BotInboxAttachment[] | undefined;
        let inheritedDetails: string | undefined;
        for (const prior of openForSamePr) {
          if (!inheritedAttachments && prior.attachments?.length) {
            inheritedAttachments = prior.attachments;
          }
          if (!inheritedDetails && prior.details) {
            inheritedDetails = prior.details;
          }
          const superseded = normalizeBotInboxCardDoc(
            {
              ...prior,
              status: 'closed',
              snoozeUntil: undefined,
              automaticallyHeld: undefined,
              resolvedAt: now,
              updatedAt: now,
              resolution: {
                settledBy: 'host',
                outcome: 'unknown',
                status: 'superseded',
                note: 'Superseded by merge approval request',
                resolvedAt: now,
              },
            },
            prior.id
          );
          if (superseded) writeBotInboxCardToFlock(flock, superseded);
        }

        const existingSameId = current[id];
        const cardId =
          existingSameId &&
          (existingSameId.status === 'resolved' || existingSameId.status === 'closed')
            ? `${id}_${subject.headSha.slice(0, 8)}`
            : id;
        const created = normalizeBotInboxCardDoc(
          {
            v: BOT_INBOX_CARD_VERSION,
            id: cardId,
            forUserId: this.deps.userId,
            botId: args.botId,
            sourceSessionId: args.sessionId,
            kind: 'pr_gate',
            status: 'active',
            priority: 10,
            isBlocking: true,
            urgency: 'blocking',
            ...(effort ? { effort } : {}),
            engagementSource: 'auto',
            engagedAt: now,
            title: args.title.trim() || 'Merge pull request',
            summary,
            ...(args.details?.trim() || inheritedDetails
              ? { details: args.details?.trim() || inheritedDetails }
              : {}),
            ...(args.attachments?.length || inheritedAttachments
              ? { attachments: args.attachments?.length ? args.attachments : inheritedAttachments }
              : {}),
            subjectRef,
            subject,
            createdAt: now,
            updatedAt: now,
          },
          cardId
        );
        if (!created) throw new Error('Invalid PR merge card');
        writeBotInboxCardToFlock(flock, created);
        const prunable = selectPrunableBotInboxCardIds(
          { ...current, [created.id]: created },
          BOT_INBOX_RETENTION_LIMIT
        );
        for (const staleId of prunable) {
          if (staleId !== created.id) deleteBotInboxCardFromFlock(flock, staleId);
        }
        return created;
      }
    );
  }

  async settlePrCardById(args: {
    cardId: string;
    outcome: 'merged' | 'closed' | 'conflict' | 'stale_head' | 'draft';
    expectedHeadSha?: string;
    settledBy?: 'human' | 'github' | 'host';
    finalHeadSha?: string;
    note?: string;
  }): Promise<BotInboxCardDoc | undefined> {
    const now = this.now();
    return await upsertBotInboxCardInRepo(
      this.deps.manager.repo,
      this.deps.workspaceId,
      this.deps.userId,
      args.cardId,
      (existing) => {
        if (!existing) throw new Error('PR inbox card not found');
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
          },
          args.cardId
        );
        if (!next) throw new Error('Invalid settled PR card');
        return next;
      }
    );
  }

  async settlePrCard(args: {
    sessionId: SessionId;
    prUrl: string;
    outcome: 'merged' | 'closed' | 'conflict' | 'stale_head' | 'draft';
    expectedHeadSha?: string;
    settledBy?: 'human' | 'github' | 'host';
    finalHeadSha?: string;
    note?: string;
  }): Promise<BotInboxCardDoc | undefined> {
    const id = prCardId(args.sessionId, args.prUrl);
    return await this.settlePrCardById({
      cardId: id,
      outcome: args.outcome,
      ...(args.expectedHeadSha ? { expectedHeadSha: args.expectedHeadSha } : {}),
      ...(args.settledBy ? { settledBy: args.settledBy } : {}),
      ...(args.finalHeadSha ? { finalHeadSha: args.finalHeadSha } : {}),
      ...(args.note ? { note: args.note } : {}),
    });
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
        // Settled permission cards are immutable; late cancellations must not overwrite approvals/rejections.
        if (existing.status === 'resolved' || existing.status === 'closed') {
          return existing;
        }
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
   * Reconciles PR Inbox cards (both `pr_gate` merge gates and review cards with
   * `subject.kind === 'pr'`) against live PR poller observations. Automatically
   * opens a live PR review card when a Bot or its child opens a new non-draft
   * PR with no existing card for that Bot, updates head SHA and conflict state
   * in place, withdraws `pr_gate` merge cards on conflict/draft/head-drift, and
   * settles cards automatically when the PR merges or closes on GitHub.
   */
  async syncPrObservations(args: {
    sessionId: SessionId;
    botId: string;
    sessionTitle?: string;
    observations: readonly {
      readonly url: string;
      readonly status: PrStatus;
      readonly headSha?: string;
      readonly mergeState: SessionPullRequestMergeState | null;
    }[];
  }): Promise<{ readonly created: number; readonly updated: number; readonly settled: number }> {
    if (args.observations.length === 0) return { created: 0, updated: 0, settled: 0 };
    const allCards = await readBotInboxCardsFromRepo(
      this.deps.manager.repo,
      this.deps.workspaceId,
      this.deps.userId
    );
    const openPrCards = new Map<string, BotInboxCardDoc[]>();
    const knownPrKeys = new Set<string>();
    for (const card of Object.values(allCards)) {
      if (card.kind !== 'pr_gate' && card.subject?.kind !== 'pr') continue;
      const key = canonicalInboxPrKey(card);
      if (!key) continue;
      const isOpen = card.status === 'active' || card.status === 'snoozed';
      if (card.sourceSessionId === args.sessionId || card.botId === args.botId) {
        knownPrKeys.add(key);
        if (isOpen) {
          const list = openPrCards.get(key) ?? [];
          list.push(card);
          openPrCards.set(key, list);
        }
      } else if (isOpen && card.forUserId === this.deps.userId) {
        // Another Bot already holds an open Inbox card for this PR.
        knownPrKeys.add(key);
      }
    }

    const now = this.now();
    try {
      const watched = await readBotWatchedPrsFromRepo(
        this.deps.manager.repo,
        this.deps.workspaceId,
        args.botId as BotId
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
          const prevGuard = prev.watchGuard ?? createDefaultBotPrWatchGuard();
          const hasConflict = obs.mergeState === 'd';
          const evaluation = evaluateBotPrWatchObservation(
            prev,
            {
              status: obs.status,
              headSha: obs.headSha,
              hasConflict,
            },
            now
          );
          const guardChanged =
            prevGuard.enabled !== evaluation.nextGuard.enabled ||
            prevGuard.pausedReason !== evaluation.nextGuard.pausedReason ||
            prevGuard.awaitingPush !== evaluation.nextGuard.awaitingPush ||
            prevGuard.ciConflictCyclesUsed !== evaluation.nextGuard.ciConflictCyclesUsed ||
            prevGuard.commentWakesUsed !== evaluation.nextGuard.commentWakesUsed;
          if (
            prev.status === obs.status &&
            (!obs.headSha || prev.headSha === obs.headSha) &&
            !guardChanged
          ) {
            continue;
          }
          await upsertBotWatchedPrInRepo(
            this.deps.manager.repo,
            this.deps.workspaceId,
            args.botId as BotId,
            prKey,
            (latest) => {
              if (!latest) return null;
              const nextEval = evaluateBotPrWatchObservation(
                latest,
                {
                  status: obs.status,
                  headSha: obs.headSha,
                  hasConflict,
                },
                now
              );
              return {
                ...latest,
                status: obs.status,
                ...(obs.headSha ? { headSha: obs.headSha } : {}),
                watchGuard: nextEval.nextGuard,
                updatedAt: now,
              };
            }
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

    let created = 0;
    let updated = 0;
    let settled = 0;
    const conflictSummary = 'Branch has merge conflicts. Rebase and re-run checks before merging.';

    for (const obs of args.observations) {
      const key = canonicalInboxPrKey({ subject: { kind: 'pr', url: obs.url } });
      if (!key) continue;
      const matches = openPrCards.get(key);
      if (!matches?.length) {
        if (obs.status !== 'open' || knownPrKeys.has(key)) continue;
        const hasConflict = obs.mergeState === 'd';
        const id = prCardId(args.sessionId, obs.url);
        const title = formatAutoPrCardTitle(obs.url, args.sessionTitle);
        const subject = {
          kind: 'pr' as const,
          url: obs.url.trim(),
          approvalLabel: title.slice(0, 80),
          ...(obs.headSha ? { headSha: obs.headSha } : {}),
          actions: hasConflict ? (['approve_pr'] as const) : (['approve_pr', 'merge'] as const),
          ...(hasConflict ? { conflictWithheldMerge: true } : {}),
        };
        const card = normalizeBotInboxCardDoc(
          {
            v: BOT_INBOX_CARD_VERSION,
            id,
            forUserId: this.deps.userId,
            botId: args.botId,
            sourceSessionId: args.sessionId,
            kind: 'freeform',
            status: 'active',
            priority: 0,
            isBlocking: false,
            urgency: hasConflict ? 'blocking' : 'important',
            engagementSource: 'auto',
            engagedAt: now,
            title,
            summary: hasConflict ? conflictSummary : 'Review the pull request before merging',
            subjectRef: buildPrSubjectRef(args.sessionId, obs.url),
            subject,
            createdAt: now,
            updatedAt: now,
          },
          id
        );
        if (!card) continue;
        let didCreate = false;
        const saved = await upsertBotInboxCardInRepo(
          this.deps.manager.repo,
          this.deps.workspaceId,
          this.deps.userId,
          id,
          (existing) => {
            if (existing) return existing;
            didCreate = true;
            return card;
          }
        ).catch(() => undefined);
        knownPrKeys.add(key);
        if (didCreate && saved) {
          created += 1;
          openPrCards.set(key, [saved]);
        }
        continue;
      }

      for (const existing of matches) {
        if (obs.status === 'merged' || obs.status === 'closed') {
          try {
            const settledCard = await this.settlePrCardById({
              cardId: existing.id,
              outcome: obs.status,
              settledBy: 'github',
              ...(obs.status === 'merged' && obs.headSha ? { finalHeadSha: obs.headSha } : {}),
            });
            if (settledCard?.resolution?.settledBy === 'github' && settledCard.resolvedAt === now) {
              settled += 1;
            }
          } catch (error) {
            this.deps.logger.debug(
              `[bot-domain-cards] skipped PR ${obs.status} settlement for ${existing.id}: ${
                error instanceof Error ? error.message : String(error)
              }`
            );
          }
          continue;
        }

        const hasConflict = obs.mergeState === 'd';
        const isClean = obs.mergeState === 'c';
        const headChanged = Boolean(obs.headSha && obs.headSha !== existing.subject?.headSha);

        // Head-pinned merge gates (`pr_gate`) must withdraw immediately on draft,
        // merge conflict, or head SHA drift so stale/conflicted commits can never merge.
        if (existing.kind === 'pr_gate') {
          const withdrawReason: {
            outcome: 'draft' | 'conflict' | 'stale_head';
            note: string;
          } | null =
            obs.status === 'draft'
              ? { outcome: 'draft', note: 'Pull request was converted to draft' }
              : hasConflict
                ? {
                    outcome: 'conflict',
                    note: 'Merge gate withheld while branch has merge conflicts',
                  }
                : headChanged && existing.subject?.headSha
                  ? {
                      outcome: 'stale_head',
                      note: 'Pull request head changed; request merge approval again',
                    }
                  : null;
          if (withdrawReason) {
            try {
              const withdrawn = await this.settlePrCardById({
                cardId: existing.id,
                outcome: withdrawReason.outcome,
                settledBy: 'github',
                note: withdrawReason.note,
              });
              if (withdrawn?.resolution?.settledBy === 'github' && withdrawn.resolvedAt === now) {
                settled += 1;
              }
            } catch (error) {
              this.deps.logger.debug(
                `[bot-domain-cards] skipped pr_gate withdrawal for ${existing.id}: ${
                  error instanceof Error ? error.message : String(error)
                }`
              );
            }
          }
          continue;
        }

        if (obs.status !== 'open') continue;

        // Non-pr_gate PR review cards (`subject.kind === 'pr'`): sync headSha and
        // conflict state; only restore `merge` on confirmed clean (`'c'`), never on `'u'`/`null`.
        const existingActions = existing.subject?.actions ?? [];
        const hadMergeWithheld = existing.subject?.conflictWithheldMerge === true;
        const shouldStripMerge = hasConflict && existingActions.includes('merge');
        const shouldRestoreMerge = isClean && hadMergeWithheld;
        const nextActions: readonly ('approve_pr' | 'merge')[] = hasConflict
          ? existingActions.filter((action) => action !== 'merge')
          : shouldRestoreMerge
            ? [...new Set([...existingActions, 'merge' as const])]
            : existingActions;
        const nextUrgency = hasConflict
          ? 'blocking'
          : isClean && existing.urgency === 'blocking' && hadMergeWithheld
            ? 'important'
            : existing.urgency;
        const nextConflictWithheld = hasConflict
          ? shouldStripMerge || hadMergeWithheld
          : isClean
            ? false
            : hadMergeWithheld;
        const conflictChanged =
          shouldStripMerge ||
          shouldRestoreMerge ||
          nextUrgency !== existing.urgency ||
          nextConflictWithheld !== hadMergeWithheld;
        if (!headChanged && !conflictChanged) continue;

        const nextSummary = hasConflict
          ? conflictSummary
          : isClean && existing.summary === conflictSummary
            ? 'Review the pull request before merging'
            : existing.summary;
        const updatedCard = await upsertBotInboxCardInRepo(
          this.deps.manager.repo,
          this.deps.workspaceId,
          this.deps.userId,
          existing.id,
          (latest) => {
            if (
              !latest ||
              latest.status === 'resolved' ||
              latest.status === 'closed' ||
              latest.updatedAt !== existing.updatedAt ||
              latest.subject?.kind !== 'pr'
            ) {
              return latest ?? existing;
            }
            const nextSubject = {
              ...latest.subject,
              ...(obs.headSha ? { headSha: obs.headSha } : {}),
              ...(nextActions.length > 0 ? { actions: nextActions } : {}),
              ...(nextConflictWithheld ? { conflictWithheldMerge: true } : {}),
            };
            if (!nextConflictWithheld) {
              delete (nextSubject as { conflictWithheldMerge?: boolean }).conflictWithheldMerge;
            }
            if (nextActions.length === 0) {
              delete (nextSubject as { actions?: readonly ('approve_pr' | 'merge')[] }).actions;
            }
            return (
              normalizeBotInboxCardDoc(
                {
                  ...latest,
                  ...(nextSummary !== undefined ? { summary: nextSummary } : {}),
                  urgency: nextUrgency,
                  subject: nextSubject,
                  updatedAt: now,
                },
                latest.id
              ) ?? latest
            );
          }
        ).catch(() => undefined);
        if (updatedCard && updatedCard.updatedAt === now) updated += 1;
      }
    }
    return { created, updated, settled };
  }
}
