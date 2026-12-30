import { createHash } from 'node:crypto';
import {
  BOT_INBOX_CARD_VERSION,
  buildPermissionSubjectRef,
  getServerNow,
  normalizeBotInboxCardDoc,
  type BotInboxCardDoc,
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
      () => card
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
