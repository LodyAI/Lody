import { createHash } from 'node:crypto';
import {
  BOT_INBOX_CARD_VERSION,
  buildPermissionSubjectRef,
  buildPrSubjectRef,
  escalateInboxEffort,
  getServerNow,
  normalizeBotInboxCardDoc,
  type BotInboxCardDoc,
  type BotInboxEffort,
  type MachineId,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import type { Logger } from '@/utils/logger';
import { upsertBotInboxCardInRepo } from './bot-catalog';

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

const prCardId = (sessionId: SessionId, prUrl: string): string =>
  `pr_${createHash('sha256').update(`${sessionId}:${prUrl.trim().toLowerCase()}`).digest('hex').slice(0, 24)}`;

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
  }): Promise<BotInboxCardDoc | undefined> {
    const now = this.now();
    const id = prCardId(args.sessionId, args.prUrl);
    const subjectRef = buildPrSubjectRef(args.sessionId, args.prUrl);
    const hasConflict = args.mergeable === false || args.mergeableState === 'dirty';
    const rawActions = args.actions ? [...new Set(args.actions)] : undefined;
    const effectiveActions = rawActions
      ? hasConflict
        ? rawActions.filter((action) => action !== 'merge')
        : rawActions
      : undefined;
    const subject = {
      kind: 'pr' as const,
      url: args.prUrl.trim(),
      ...(args.title?.trim() ? { approvalLabel: args.title.trim().slice(0, 80) } : {}),
      ...(args.headSha ? { headSha: args.headSha } : {}),
      ...(args.base ? { base: args.base } : {}),
      ...(args.mergeMethod ? { mergeMethod: args.mergeMethod } : {}),
      ...(effectiveActions && effectiveActions.length > 0 ? { actions: effectiveActions } : {}),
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
        return card;
      }
    );
  }

  async settlePrCard(args: {
    sessionId: SessionId;
    prUrl: string;
    outcome: 'merged' | 'closed' | 'conflict';
    expectedHeadSha?: string;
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
        if (
          args.outcome === 'merged' &&
          args.expectedHeadSha &&
          existing.subject?.headSha &&
          existing.subject.headSha !== args.expectedHeadSha
        ) {
          throw new Error('PR head commit changed; refusing stale merge settlement');
        }
        const resolved = args.outcome === 'merged';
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
}
