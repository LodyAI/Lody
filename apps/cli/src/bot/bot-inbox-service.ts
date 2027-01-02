import { randomUUID } from 'node:crypto';
import {
  BOT_INBOX_PRIORITY_MAX,
  BOT_INBOX_PRIORITY_MIN,
  BOT_INBOX_RETENTION_LIMIT,
  applyAgentInboxMutation,
  applyHumanInboxAction,
  buildWatchedPrKey,
  canonicalInboxPrKey,
  createAgentInboxCardDoc,
  deleteBotInboxCardFromFlock,
  escalateInboxEffort,
  findOpenPrCardConflict,
  getServerNow,
  getSessionRoomId,
  isBotSession,
  isGenericInboxSettleAllowed,
  isPrGateHumanActionAllowed,
  isSecretHumanActionAllowed,
  normalizeBotInboxCardDoc,
  parseAutoMergeFenceSubjectRef,
  parseGitHubPrCoordinate,
  parseMetricBudgetSubjectRef,
  parseMetricProposalSubjectRef,
  parseSecretSubjectRef,
  readBotInboxCardsFromFlock,
  readSessionBotContextKind,
  readSessionBotId,
  selectPrunableBotInboxCardIds,
  sortBotInboxCards,
  writeBotInboxCardToFlock,
  type BotId,
  type BotInboxAttachment,
  type BotInboxCardDoc,
  type BotInboxCardKind,
  type BotInboxEffort,
  type BotInboxHumanAction,
  type BotInboxHumanActionRequest,
  type BotInboxOption,
  type BotInboxSubject,
  type BotInboxUrgency,
  type GitHubMergeMethod,
  type MachineId,
  type SessionBotInboxResponse,
  type SessionId,
  type SessionMeta,
  type VerifiedWorkspaceBot,
  type WorkspaceId,
} from '@lody/shared';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import { getAliveDocMeta } from '@/lib/loro/repo-existence';
import { formatErrorMessage } from '@/utils/format-error';
import type { Logger } from '@/utils/logger';
import {
  mutateBotBudgetsInRepo,
  patchSessionBotMarkerFresh,
  readBotInboxCardsFromRepo,
  readVerifiedWorkspaceBotByIdStrict,
  upsertBotAutoMergeFenceInRepo,
  upsertBotInboxCardInRepo,
  upsertBotMetricInRepo,
  upsertBotWatchedPrInRepo,
  withBotInboxFlockWrite,
} from './bot-catalog';
import { botFetchPrDetails, botMergePr, resolveBotGitHubToken } from './bot-pr-actions';
import { formatBotSecretHandle, setBotSecret } from './bot-secret-store';
import { enqueueBotSessionTurn } from './bot-turn-enqueue';

const MAX_LIST_ITEMS = 100;
const MAX_SNOOZE_MS = 365 * 24 * 60 * 60 * 1000;

export interface BotInboxManageRequest {
  readonly action: 'list' | 'create' | 'update' | 'adjust' | 'snooze' | 'close';
  readonly state?: 'open' | 'on_hold' | 'handled' | 'all';
  readonly itemId?: string;
  readonly kind?: BotInboxCardKind;
  readonly status?: 'active' | 'snoozed';
  readonly title?: string;
  readonly summary?: string;
  readonly details?: string;
  readonly urgency?: BotInboxUrgency;
  readonly isBlocking?: boolean;
  readonly effort?: BotInboxEffort;
  readonly priority?: number;
  readonly delta?: number;
  readonly engagedAt?: number;
  readonly options?: readonly BotInboxOption[];
  readonly subject?: BotInboxSubject;
  readonly attachments?: readonly BotInboxAttachment[];
  readonly tickets?: readonly string[];
  readonly connections?: readonly string[];
  readonly until?: number;
  readonly reason?: string;
}

export interface BotInboxManageResult {
  readonly item?: BotInboxCardDoc;
  readonly items?: readonly BotInboxCardDoc[];
  readonly warnings?: readonly string[];
}

export interface BotInboxServiceDeps {
  readonly workspaceId: WorkspaceId;
  readonly machineId: MachineId;
  readonly userId: string;
  readonly manager: LoroDocumentManager;
  readonly logger: Logger;
  readonly now?: () => number;
  readonly enqueueSessionCheck?: (sessionId: SessionId) => void;
  readonly resolveGitHubToken?: (repoFullName: string) => Promise<string>;
  readonly fetchPrDetails?: typeof botFetchPrDetails;
  readonly mergePr?: typeof botMergePr;
}

export interface BotInboxManageContext {
  readonly sessionId: SessionId;
  readonly meta: SessionMeta;
  readonly bot: VerifiedWorkspaceBot | null;
  readonly turnId?: string;
}

const response = (
  sessionId: SessionId,
  payload: Omit<SessionBotInboxResponse, 'type' | 'sessionId'>
): SessionBotInboxResponse => ({
  type: 'session/bot-inbox_response',
  sessionId,
  ...payload,
});

const toHumanAction = (action: BotInboxHumanActionRequest): BotInboxHumanAction => {
  switch (action.kind) {
    case 'resolve':
      return {
        kind: 'resolve',
        ...(action.optionId ? { optionId: action.optionId } : {}),
        ...(action.note ? { note: action.note } : {}),
        ...(action.outcome ? { outcome: action.outcome } : {}),
        ...(action.notifyAgent !== undefined ? { notifyAgent: action.notifyAgent } : {}),
      };
    case 'dismiss':
      return { kind: 'dismiss', ...(action.reason ? { reason: action.reason } : {}) };
    case 'snooze':
      return { kind: 'snooze', until: action.until };
    case 'unsnooze':
      return { kind: 'unsnooze' };
    case 'approve_merge':
      return {
        kind: 'approve_merge',
        ...(action.mergeMethod ? { mergeMethod: action.mergeMethod } : {}),
      };
    case 'submit_secret':
      return { kind: 'submit_secret', secretValue: action.secretValue };
    case 'decline_secret':
      return { kind: 'decline_secret', ...(action.reason ? { reason: action.reason } : {}) };
  }
};

const normalizeNote = (value: string | undefined): string | undefined => value?.trim() || undefined;

export class BotInboxService {
  private readonly deps: BotInboxServiceDeps;
  private readonly now: () => number;

  constructor(deps: BotInboxServiceDeps) {
    this.deps = deps;
    this.now = deps.now ?? getServerNow;
  }

  async readCards(): Promise<BotInboxCardDoc[]> {
    const cards = await readBotInboxCardsFromRepo(
      this.deps.manager.repo,
      this.deps.workspaceId,
      this.deps.userId
    );
    return sortBotInboxCards(Object.values(cards));
  }

  private async readCard(cardId: string): Promise<BotInboxCardDoc | undefined> {
    const cards = await readBotInboxCardsFromRepo(
      this.deps.manager.repo,
      this.deps.workspaceId,
      this.deps.userId
    );
    return cards[cardId];
  }

  private resolveContext(context: BotInboxManageContext): {
    sourceSessionId: SessionId;
    sourceTurnId?: string;
    botId: string;
    isChildCaller: boolean;
  } {
    const metaOwner = context.meta.userId?.trim();
    if (metaOwner && metaOwner !== this.deps.userId) {
      throw new Error('lody_bot_inbox is only available on the Bot owner daemon');
    }
    const isBot = isBotSession(context.meta);
    const botId =
      context.bot?.id ??
      readSessionBotId(context.meta) ??
      (!isBot ? context.meta.openedByBotId?.trim() : undefined);
    if (!botId) throw new Error('lody_bot_inbox requires a Bot or Bot-child session');
    if (!isBot) {
      return {
        sourceSessionId: context.sessionId,
        sourceTurnId: context.turnId,
        botId,
        isChildCaller: true,
      };
    }
    const contextKind = readSessionBotContextKind(context.meta);
    const activeSessionId = context.bot?.activeSessionId;
    const sourceSessionId =
      contextKind === 'chat' ? context.sessionId : (activeSessionId ?? context.sessionId);
    const sourceTurnId = sourceSessionId === context.sessionId ? context.turnId : undefined;
    return { sourceSessionId, sourceTurnId, botId, isChildCaller: false };
  }

  private async echoChildInboxWriteToParentBot(args: {
    readonly action: Exclude<BotInboxManageRequest['action'], 'list'>;
    readonly card: BotInboxCardDoc;
    readonly context: BotInboxManageContext;
    readonly botId: string;
    readonly now: number;
  }): Promise<void> {
    try {
      let parentSessionId = args.context.bot?.activeSessionId;
      if (!parentSessionId) {
        const read = await readVerifiedWorkspaceBotByIdStrict(
          this.deps.manager.repo,
          this.deps.workspaceId,
          args.botId as BotId
        );
        if (read.status === 'ok' && !read.bot.isArchived) {
          parentSessionId = read.bot.activeSessionId;
        }
      }
      if (!parentSessionId || parentSessionId === args.context.sessionId) return;
      const parentMeta = await this.readSessionMeta(parentSessionId);
      if (!parentMeta || !isBotSession(parentMeta)) return;
      const owner = parentMeta.userId?.trim();
      if (owner && owner !== this.deps.userId) return;
      const childTitle = args.context.meta.title?.trim() || 'Child session';
      const subjectUrl =
        args.card.subject?.kind === 'pr' ||
        args.card.subject?.kind === 'doc' ||
        args.card.subject?.kind === 'preview'
          ? args.card.subject.url
          : undefined;
      const lines = [
        `[Inbox child update: child "${childTitle}" (${args.context.sessionId}) performed "${args.action}" on card "${args.card.title}" (id: ${args.card.id})]`,
        `kind: ${args.card.kind} | status: ${args.card.status}${subjectUrl ? ` | url: ${subjectUrl}` : ''}`,
      ];
      if (args.card.summary?.trim()) {
        lines.push(`summary: ${args.card.summary.trim()}`);
      }
      await enqueueBotSessionTurn({
        manager: this.deps.manager,
        workspaceId: this.deps.workspaceId,
        sessionId: parentSessionId,
        machineId: this.deps.machineId,
        meta: parentMeta,
        userId: this.deps.userId,
        prompt: lines.join('\n'),
        operationId: `botInboxChildEcho:${args.card.id}:${args.action}:${args.now}`,
        author: { v: 1, kind: 'system' },
        now: args.now,
        enqueueSessionCheck: this.deps.enqueueSessionCheck,
      });
      await patchSessionBotMarkerFresh(this.deps.manager, parentSessionId, (current) =>
        current.turnState === 'sleeping' ? { turnState: 'working' } : null
      );
    } catch (error) {
      this.deps.logger.debug(
        `[bot-inbox] skipped child-write parent echo for ${args.card.id}: ${formatErrorMessage(error)}`
      );
    }
  }

  async manage(
    input: BotInboxManageRequest,
    context: BotInboxManageContext
  ): Promise<BotInboxManageResult> {
    const now = this.now();
    const { sourceSessionId, sourceTurnId, botId, isChildCaller } = this.resolveContext(context);
    switch (input.action) {
      case 'list': {
        const state = input.state ?? 'open';
        const all = (await this.readCards()).filter((card) => card.botId === botId);
        const filtered = all.filter((card) => {
          if (state === 'all') return true;
          if (state === 'open') return card.status === 'active';
          if (state === 'on_hold') return card.status === 'snoozed';
          return card.status === 'resolved' || card.status === 'closed';
        });
        return {
          items: filtered.slice(0, MAX_LIST_ITEMS),
          ...(filtered.length > MAX_LIST_ITEMS
            ? { warnings: [`Showing ${MAX_LIST_ITEMS} of ${filtered.length} cards`] }
            : {}),
        };
      }
      case 'create': {
        if (!input.kind) throw new Error('kind is required for create');
        if (!input.title?.trim()) throw new Error('title is required for create');
        const cardId = randomUUID();
        const prKey = input.subject ? canonicalInboxPrKey({ subject: input.subject }) : null;
        const saved = await withBotInboxFlockWrite(
          this.deps.manager.repo,
          this.deps.workspaceId,
          this.deps.userId,
          (flock) => {
            const current = readBotInboxCardsFromFlock(flock);
            if (prKey) {
              const allCards = Object.values(current);
              const conflict = findOpenPrCardConflict(allCards, {
                id: cardId,
                forUserId: this.deps.userId,
                botId,
                subject: input.subject,
              });
              if (conflict) {
                throw new Error(
                  `a conflicting open Inbox card already exists for this pull request: ${conflict.id}`
                );
              }
              const sameIdentity = allCards.find(
                (card) =>
                  card.forUserId === this.deps.userId &&
                  card.botId === botId &&
                  (card.status === 'active' || card.status === 'snoozed') &&
                  canonicalInboxPrKey(card) === prKey
              );
              if (sameIdentity) {
                if (!isGenericInboxSettleAllowed(sameIdentity)) {
                  throw new Error(
                    `an open merge gate card already exists for this pull request: ${sameIdentity.id}`
                  );
                }
                const nextEffort = escalateInboxEffort({
                  kind: sameIdentity.kind,
                  effort: input.effort ?? sameIdentity.effort,
                  subject: input.subject ?? sameIdentity.subject,
                  options: input.options ?? sameIdentity.options,
                });
                const updated = applyAgentInboxMutation(
                  sameIdentity,
                  {
                    title: input.title,
                    ...(input.summary !== undefined ? { summary: input.summary } : {}),
                    ...(input.details !== undefined ? { details: input.details } : {}),
                    ...(input.options !== undefined ? { options: input.options } : {}),
                    ...(input.subject !== undefined ? { subject: input.subject } : {}),
                    ...(input.attachments !== undefined ? { attachments: input.attachments } : {}),
                    ...(input.tickets !== undefined ? { tickets: input.tickets } : {}),
                    ...(input.connections !== undefined ? { connections: input.connections } : {}),
                    ...(input.priority !== undefined ? { priority: input.priority } : {}),
                    ...(input.isBlocking !== undefined ? { isBlocking: input.isBlocking } : {}),
                    ...(input.urgency !== undefined ? { urgency: input.urgency } : {}),
                    ...(nextEffort !== undefined ? { effort: nextEffort } : {}),
                  },
                  now
                );
                writeBotInboxCardToFlock(flock, updated);
                return updated;
              }
            }
            const effort = escalateInboxEffort({
              kind: input.kind!,
              effort: input.effort,
              subject: input.subject,
              options: input.options,
            });
            const card = createAgentInboxCardDoc({
              id: cardId,
              forUserId: this.deps.userId,
              botId,
              sourceSessionId,
              ...(sourceTurnId ? { sourceTurnId } : {}),
              kind: input.kind!,
              title: input.title!,
              ...(input.summary !== undefined ? { summary: input.summary } : {}),
              ...(input.details !== undefined ? { details: input.details } : {}),
              ...(input.status !== undefined ? { status: input.status } : {}),
              ...(input.priority !== undefined ? { priority: input.priority } : {}),
              ...(input.isBlocking !== undefined ? { isBlocking: input.isBlocking } : {}),
              ...(input.urgency !== undefined ? { urgency: input.urgency } : {}),
              ...(effort !== undefined ? { effort } : {}),
              ...(input.engagedAt !== undefined ? { engagedAt: input.engagedAt } : {}),
              ...(input.options !== undefined ? { options: input.options } : {}),
              ...(input.subject !== undefined ? { subject: input.subject } : {}),
              ...(input.attachments !== undefined ? { attachments: input.attachments } : {}),
              ...(input.tickets !== undefined ? { tickets: input.tickets } : {}),
              ...(input.connections !== undefined ? { connections: input.connections } : {}),
              ...(input.until !== undefined ? { snoozeUntil: input.until } : {}),
              createdAt: now,
            });
            writeBotInboxCardToFlock(flock, card);
            const prunable = selectPrunableBotInboxCardIds(
              { ...current, [card.id]: card },
              BOT_INBOX_RETENTION_LIMIT
            );
            for (const staleId of prunable) {
              if (staleId !== card.id) deleteBotInboxCardFromFlock(flock, staleId);
            }
            return card;
          }
        );
        if (isChildCaller) {
          await this.echoChildInboxWriteToParentBot({
            action: 'create',
            card: saved,
            context,
            botId,
            now,
          });
        }
        return { item: saved };
      }
      case 'update': {
        const itemId = input.itemId?.trim();
        if (!itemId) throw new Error('itemId is required for update');
        const saved = await upsertBotInboxCardInRepo(
          this.deps.manager.repo,
          this.deps.workspaceId,
          this.deps.userId,
          itemId,
          (latest) => {
            if (!latest) throw new Error('Inbox card not found');
            if (latest.botId !== botId) throw new Error('Inbox card belongs to another Bot');
            return applyAgentInboxMutation(
              latest,
              {
                ...(input.title !== undefined ? { title: input.title } : {}),
                ...(input.summary !== undefined ? { summary: input.summary } : {}),
                ...(input.details !== undefined ? { details: input.details } : {}),
                ...(input.options !== undefined ? { options: input.options } : {}),
                ...(input.subject !== undefined ? { subject: input.subject } : {}),
                ...(input.attachments !== undefined ? { attachments: input.attachments } : {}),
                ...(input.tickets !== undefined ? { tickets: input.tickets } : {}),
                ...(input.connections !== undefined ? { connections: input.connections } : {}),
                ...(input.priority !== undefined ? { priority: input.priority } : {}),
                ...(input.isBlocking !== undefined ? { isBlocking: input.isBlocking } : {}),
                ...(input.urgency !== undefined ? { urgency: input.urgency } : {}),
                ...(input.effort !== undefined ? { effort: input.effort } : {}),
                ...(input.status !== undefined ? { status: input.status } : {}),
                ...(input.until !== undefined ? { snoozeUntil: input.until } : {}),
              },
              now
            );
          }
        );
        if (isChildCaller) {
          await this.echoChildInboxWriteToParentBot({
            action: 'update',
            card: saved,
            context,
            botId,
            now,
          });
        }
        return { item: saved };
      }
      case 'adjust': {
        const itemId = input.itemId?.trim();
        if (!itemId) throw new Error('itemId is required for adjust');
        if (
          input.priority === undefined &&
          input.delta === undefined &&
          input.engagedAt === undefined
        ) {
          throw new Error('priority, delta, or engagedAt is required for adjust');
        }
        const saved = await upsertBotInboxCardInRepo(
          this.deps.manager.repo,
          this.deps.workspaceId,
          this.deps.userId,
          itemId,
          (latest) => {
            if (!latest) throw new Error('Inbox card not found');
            if (latest.botId !== botId) throw new Error('Inbox card belongs to another Bot');
            const patch: { priority?: number; engagedAt?: number } = {};
            if (input.priority !== undefined || input.delta !== undefined) {
              const rawPriority =
                input.priority !== undefined
                  ? input.priority
                  : latest.priority + (input.delta ?? 0);
              patch.priority = Math.min(
                BOT_INBOX_PRIORITY_MAX,
                Math.max(BOT_INBOX_PRIORITY_MIN, rawPriority)
              );
            }
            if (input.engagedAt !== undefined) {
              patch.engagedAt = input.engagedAt;
            }
            return applyAgentInboxMutation(latest, patch, now);
          }
        );
        if (isChildCaller) {
          await this.echoChildInboxWriteToParentBot({
            action: 'adjust',
            card: saved,
            context,
            botId,
            now,
          });
        }
        return { item: saved };
      }
      case 'snooze': {
        const itemId = input.itemId?.trim();
        if (!itemId) throw new Error('itemId is required for snooze');
        const until = input.until;
        if (
          until === undefined ||
          !Number.isFinite(until) ||
          until <= now ||
          until > now + MAX_SNOOZE_MS
        ) {
          throw new Error('until must be a future timestamp within one year');
        }
        const saved = await upsertBotInboxCardInRepo(
          this.deps.manager.repo,
          this.deps.workspaceId,
          this.deps.userId,
          itemId,
          (latest) => {
            if (!latest) throw new Error('Inbox card not found');
            if (latest.botId !== botId) throw new Error('Inbox card belongs to another Bot');
            return applyAgentInboxMutation(latest, { status: 'snoozed', snoozeUntil: until }, now);
          }
        );
        if (isChildCaller) {
          await this.echoChildInboxWriteToParentBot({
            action: 'snooze',
            card: saved,
            context,
            botId,
            now,
          });
        }
        return { item: saved };
      }
      case 'close': {
        const itemId = input.itemId?.trim();
        if (!itemId) throw new Error('itemId is required for close');
        const reason = input.reason?.trim();
        if (!reason) throw new Error('reason is required for close');
        const saved = await upsertBotInboxCardInRepo(
          this.deps.manager.repo,
          this.deps.workspaceId,
          this.deps.userId,
          itemId,
          (latest) => {
            if (!latest) throw new Error('Inbox card not found');
            if (latest.botId !== botId) throw new Error('Inbox card belongs to another Bot');
            return applyAgentInboxMutation(latest, { close: { reason } }, now);
          }
        );
        if (isChildCaller) {
          await this.echoChildInboxWriteToParentBot({
            action: 'close',
            card: saved,
            context,
            botId,
            now,
          });
        }
        return { item: saved };
      }
    }
  }

  private async readSessionMeta(sessionId: SessionId): Promise<SessionMeta | undefined> {
    return await getAliveDocMeta<SessionMeta>(this.deps.manager, getSessionRoomId(sessionId)).catch(
      () => undefined
    );
  }

  private async wakeSessionForCard(
    card: BotInboxCardDoc,
    promptLines: readonly string[],
    operationId: string
  ): Promise<void> {
    let targetSessionId = card.sourceSessionId as SessionId;
    let targetMeta = await this.readSessionMeta(targetSessionId);
    if (!targetMeta || !isBotSession(targetMeta)) {
      // Cards created by a child session resolve back to the owning Bot's active conversation.
      const read = await readVerifiedWorkspaceBotByIdStrict(
        this.deps.manager.repo,
        this.deps.workspaceId,
        card.botId as BotId
      );
      if (read.status === 'ok' && !read.bot.isArchived && read.bot.activeSessionId) {
        targetSessionId = read.bot.activeSessionId;
        targetMeta = await this.readSessionMeta(targetSessionId);
      }
    }
    if (!targetMeta) throw new Error('Inbox source session is unavailable');
    if (!isBotSession(targetMeta)) throw new Error('Inbox source session is not a Bot session');
    const owner = targetMeta.userId?.trim();
    if (owner && owner !== this.deps.userId) {
      throw new Error('Inbox source session belongs to another user');
    }
    await enqueueBotSessionTurn({
      manager: this.deps.manager,
      workspaceId: this.deps.workspaceId,
      sessionId: targetSessionId,
      machineId: this.deps.machineId,
      meta: targetMeta,
      userId: this.deps.userId,
      prompt: promptLines.join('\n'),
      operationId,
      author: { v: 1, kind: 'system' },
      enqueueSessionCheck: this.deps.enqueueSessionCheck,
    });
    await patchSessionBotMarkerFresh(this.deps.manager, targetSessionId, (current) =>
      current.turnState === 'sleeping' ? { turnState: 'working' } : null
    );
  }

  private async maybeWakeForResolution(card: BotInboxCardDoc): Promise<void> {
    if (
      card.kind === 'fyi' ||
      card.kind === 'permission' ||
      card.kind === 'secret' ||
      card.kind === 'pr_gate' ||
      card.kind === 'question' ||
      parseAutoMergeFenceSubjectRef(card.subjectRef) !== null ||
      parseMetricProposalSubjectRef(card.subjectRef) !== null ||
      parseMetricBudgetSubjectRef(card.subjectRef) !== null
    ) {
      return;
    }
    const optionId = card.resolution?.optionId;
    const option = optionId
      ? card.options?.find((candidate) => candidate.id === optionId)
      : undefined;
    const lines = [`[Inbox card answered: ${card.title} (id: ${card.id})]`];
    if (optionId) {
      lines.push(`selected option: ${optionId}${option ? ` — ${option.label}` : ''}`);
    }
    const note = normalizeNote(card.resolution?.note);
    if (note) lines.push(`note: ${note}`);
    await this.wakeSessionForCard(card, lines, `botInboxResolve:${card.id}`);
  }

  private async handlePrMergeApproval(
    sessionId: SessionId,
    existing: BotInboxCardDoc,
    requestedMethod?: GitHubMergeMethod
  ): Promise<SessionBotInboxResponse> {
    if (existing.status === 'resolved' || existing.status === 'closed') {
      if (existing.status === 'resolved' && existing.resolution?.status === 'merged') {
        return response(sessionId, { ok: true, cardId: existing.id, card: existing });
      }
      return response(sessionId, { ok: false, error: 'Merge card is already settled' });
    }
    const prUrl = existing.subject?.kind === 'pr' ? existing.subject.url : undefined;
    const pinnedHeadSha = existing.subject?.headSha?.trim();
    const pinnedBase = existing.subject?.base?.trim();
    const coord = prUrl ? parseGitHubPrCoordinate(prUrl) : null;
    const requirePinnedBase = existing.kind === 'pr_gate';
    if (!coord || !pinnedHeadSha || (requirePinnedBase && !pinnedBase)) {
      return response(sessionId, {
        ok: false,
        error: 'Merge card is missing pinned PR head commit or base branch',
      });
    }
    const method: GitHubMergeMethod = requestedMethod ?? existing.subject?.mergeMethod ?? 'squash';
    const resolveToken =
      this.deps.resolveGitHubToken ??
      ((repoFullName: string) => resolveBotGitHubToken({ repoFullName }));
    const fetchDetails = this.deps.fetchPrDetails ?? botFetchPrDetails;
    const mergePr = this.deps.mergePr ?? botMergePr;
    const now = this.now();

    let token: string;
    try {
      token = await resolveToken(coord.repoFullName);
    } catch (error) {
      return response(sessionId, { ok: false, error: formatErrorMessage(error) });
    }

    let live;
    try {
      live = await fetchDetails(token, coord.repoFullName, coord.prNumber);
    } catch (error) {
      return response(sessionId, { ok: false, error: formatErrorMessage(error) });
    }

    if (live.merged) {
      const settled = await upsertBotInboxCardInRepo(
        this.deps.manager.repo,
        this.deps.workspaceId,
        this.deps.userId,
        existing.id,
        (latest) => {
          if (!latest || latest.status === 'resolved' || latest.status === 'closed') {
            return latest ?? existing;
          }
          return (
            normalizeBotInboxCardDoc(
              {
                ...latest,
                status: 'resolved',
                snoozeUntil: undefined,
                automaticallyHeld: undefined,
                resolvedAt: now,
                updatedAt: now,
                resolution: {
                  settledBy: 'github',
                  outcome: 'succeeded',
                  status: 'merged',
                  note: 'Pull request was already merged on GitHub.',
                  resolvedAt: now,
                },
              },
              latest.id
            ) ?? latest
          );
        }
      );
      return response(sessionId, { ok: true, cardId: settled.id, card: settled });
    }

    if (live.state !== 'open' || live.draft) {
      const statusReason = live.draft ? 'draft' : 'closed';
      const note = live.draft
        ? 'Pull request is currently a draft and cannot be merged.'
        : 'Pull request is closed on GitHub.';
      await upsertBotInboxCardInRepo(
        this.deps.manager.repo,
        this.deps.workspaceId,
        this.deps.userId,
        existing.id,
        (latest) => {
          if (!latest || latest.status === 'resolved' || latest.status === 'closed') {
            return latest ?? existing;
          }
          return (
            normalizeBotInboxCardDoc(
              {
                ...latest,
                status: 'closed',
                snoozeUntil: undefined,
                automaticallyHeld: undefined,
                resolvedAt: now,
                updatedAt: now,
                resolution: {
                  settledBy: 'github',
                  outcome: 'unknown',
                  status: statusReason,
                  note,
                  resolvedAt: now,
                },
              },
              latest.id
            ) ?? latest
          );
        }
      ).catch(() => undefined);
      return response(sessionId, { ok: false, error: note });
    }

    if (live.mergeable === false || live.mergeableState === 'dirty') {
      const note = 'Pull request has merge conflicts; resolve conflicts before merging.';
      await upsertBotInboxCardInRepo(
        this.deps.manager.repo,
        this.deps.workspaceId,
        this.deps.userId,
        existing.id,
        (latest) => {
          if (!latest || latest.status === 'resolved' || latest.status === 'closed') {
            return latest ?? existing;
          }
          return (
            normalizeBotInboxCardDoc(
              {
                ...latest,
                status: 'closed',
                snoozeUntil: undefined,
                automaticallyHeld: undefined,
                resolvedAt: now,
                updatedAt: now,
                resolution: {
                  settledBy: 'github',
                  outcome: 'failed',
                  status: 'conflict',
                  note,
                  resolvedAt: now,
                },
              },
              latest.id
            ) ?? latest
          );
        }
      ).catch(() => undefined);
      return response(sessionId, { ok: false, error: note });
    }

    if (live.headSha !== pinnedHeadSha || (pinnedBase && live.baseRef !== pinnedBase)) {
      const note =
        'Pull request head or base branch changed after this card was created; ask for merge approval again.';
      await upsertBotInboxCardInRepo(
        this.deps.manager.repo,
        this.deps.workspaceId,
        this.deps.userId,
        existing.id,
        (latest) => {
          if (!latest || latest.status === 'resolved' || latest.status === 'closed') {
            return latest ?? existing;
          }
          return (
            normalizeBotInboxCardDoc(
              {
                ...latest,
                status: 'closed',
                snoozeUntil: undefined,
                automaticallyHeld: undefined,
                resolvedAt: now,
                updatedAt: now,
                resolution: {
                  settledBy: 'github',
                  outcome: 'failed',
                  status: 'stale_head',
                  note,
                  resolvedAt: now,
                },
              },
              latest.id
            ) ?? latest
          );
        }
      ).catch(() => undefined);
      return response(sessionId, { ok: false, error: note });
    }

    let mergeResult;
    try {
      mergeResult = await mergePr(token, coord.repoFullName, coord.prNumber, {
        method,
        sha: pinnedHeadSha,
      });
    } catch (error) {
      return response(sessionId, { ok: false, error: formatErrorMessage(error) });
    }

    const mergedSha = mergeResult.merged ? mergeResult.sha : undefined;
    const resolutionNote = mergeResult.merged
      ? `Merged via ${method}${mergedSha ? ` (${mergedSha.slice(0, 7)})` : ''}.`
      : `Queued for merge via ${method}.`;
    const saved = await upsertBotInboxCardInRepo(
      this.deps.manager.repo,
      this.deps.workspaceId,
      this.deps.userId,
      existing.id,
      (latest) => {
        if (!latest || latest.status === 'resolved' || latest.status === 'closed') {
          return latest ?? existing;
        }
        return (
          normalizeBotInboxCardDoc(
            {
              ...latest,
              status: 'resolved',
              snoozeUntil: undefined,
              automaticallyHeld: undefined,
              engagementSource: 'human',
              engagedAt: now,
              resolvedAt: now,
              updatedAt: now,
              subject: latest.subject ? { ...latest.subject, mergeMethod: method } : latest.subject,
              resolution: {
                settledBy: 'human',
                outcome: 'succeeded',
                status: 'merged',
                note: resolutionNote,
                resolvedAt: now,
              },
            },
            latest.id
          ) ?? latest
        );
      }
    );

    const watchedKey = buildWatchedPrKey(coord.repoFullName, coord.prNumber);
    await upsertBotWatchedPrInRepo(
      this.deps.manager.repo,
      this.deps.workspaceId,
      existing.botId as BotId,
      watchedKey,
      (latest) => {
        if (!latest) return null;
        return {
          ...latest,
          status: mergeResult.merged ? 'merged' : latest.status,
          ...(mergedSha ? { headSha: mergedSha } : {}),
          updatedAt: now,
        };
      }
    ).catch(() => undefined);

    await this.wakeSessionForCard(
      saved,
      [
        `[Pull request merged by owner: ${coord.repoFullName}#${coord.prNumber} (card: ${saved.id})]`,
        `method: ${method}`,
        `url: ${coord.url}`,
      ],
      `botInboxPrMerge:${saved.id}`
    ).catch((error) => {
      this.deps.logger.debug(`[bot-inbox] post-merge wake skipped: ${formatErrorMessage(error)}`);
    });

    return response(sessionId, { ok: true, cardId: saved.id, card: saved });
  }

  private async handleSecretAction(
    sessionId: SessionId,
    existing: BotInboxCardDoc,
    action: Extract<BotInboxHumanActionRequest, { kind: 'submit_secret' | 'decline_secret' }>
  ): Promise<SessionBotInboxResponse> {
    if (existing.status === 'resolved' || existing.status === 'closed') {
      return response(sessionId, { ok: false, error: 'Secret request card is already settled' });
    }
    const parsedRef = parseSecretSubjectRef(existing.subjectRef);
    if (!parsedRef || parsedRef.botId !== existing.botId) {
      return response(sessionId, { ok: false, error: 'Invalid secret card subject reference' });
    }
    const now = this.now();
    if (action.kind === 'submit_secret') {
      const value = action.secretValue;
      if (!value) {
        return response(sessionId, { ok: false, error: 'Secret value is required' });
      }
      setBotSecret({
        workspaceId: this.deps.workspaceId,
        botId: existing.botId as BotId,
        variable: parsedRef.variable,
        value,
        purpose: existing.summary,
        now,
      });
      const handle = formatBotSecretHandle(existing.botId, parsedRef.variable);
      const saved = await upsertBotInboxCardInRepo(
        this.deps.manager.repo,
        this.deps.workspaceId,
        this.deps.userId,
        existing.id,
        (latest) => {
          if (!latest || latest.status === 'resolved' || latest.status === 'closed') {
            return latest ?? existing;
          }
          return (
            normalizeBotInboxCardDoc(
              {
                ...latest,
                status: 'resolved',
                snoozeUntil: undefined,
                automaticallyHeld: undefined,
                engagementSource: 'human',
                engagedAt: now,
                resolvedAt: now,
                updatedAt: now,
                resolution: {
                  settledBy: 'human',
                  outcome: 'succeeded',
                  status: 'granted',
                  note: `Stored securely as ${parsedRef.variable}.`,
                  resolvedAt: now,
                },
              },
              latest.id
            ) ?? latest
          );
        }
      );
      await this.wakeSessionForCard(
        saved,
        [
          `[Secret granted: ${parsedRef.variable} (handle: ${handle}, card: ${saved.id})]`,
          'The credential is stored on the host machine and ready for use.',
        ],
        `botInboxSecretGrant:${saved.id}`
      ).catch((error) => {
        this.deps.logger.debug(
          `[bot-inbox] secret grant wake skipped: ${formatErrorMessage(error)}`
        );
      });
      return response(sessionId, { ok: true, cardId: saved.id, card: saved });
    }

    const reason = normalizeNote(action.reason);
    const saved = await upsertBotInboxCardInRepo(
      this.deps.manager.repo,
      this.deps.workspaceId,
      this.deps.userId,
      existing.id,
      (latest) => {
        if (!latest || latest.status === 'resolved' || latest.status === 'closed') {
          return latest ?? existing;
        }
        return (
          normalizeBotInboxCardDoc(
            {
              ...latest,
              status: 'closed',
              snoozeUntil: undefined,
              automaticallyHeld: undefined,
              engagementSource: 'human',
              engagedAt: now,
              resolvedAt: now,
              updatedAt: now,
              resolution: {
                settledBy: 'human',
                outcome: 'failed',
                status: 'denied',
                ...(reason ? { note: reason } : { note: 'Secret request declined.' }),
                resolvedAt: now,
              },
            },
            latest.id
          ) ?? latest
        );
      }
    );
    await this.wakeSessionForCard(
      saved,
      [
        `[Secret denied: ${parsedRef.variable} (card: ${saved.id})]`,
        ...(reason ? [`reason: ${reason}`] : []),
      ],
      `botInboxSecretDeny:${saved.id}`
    ).catch((error) => {
      this.deps.logger.debug(`[bot-inbox] secret deny wake skipped: ${formatErrorMessage(error)}`);
    });
    return response(sessionId, { ok: true, cardId: saved.id, card: saved });
  }

  private async maybeSettleAutoMergeFence(card: BotInboxCardDoc, approved: boolean): Promise<void> {
    const fenceId = parseAutoMergeFenceSubjectRef(card.subjectRef);
    if (!fenceId) return;
    const now = this.now();
    const updated = await upsertBotAutoMergeFenceInRepo(
      this.deps.manager.repo,
      this.deps.workspaceId,
      card.botId as BotId,
      fenceId,
      (existing) => {
        if (!existing) return null;
        return {
          ...existing,
          status: approved ? 'approved' : 'revoked',
          updatedAt: now,
          ...(approved ? { approvedAt: now } : { revokedAt: now }),
        };
      }
    ).catch(() => null);
    if (!updated) return;
    await this.wakeSessionForCard(
      card,
      [
        `[Auto-merge fence ${approved ? 'approved' : 'declined'}: ${updated.repoFullName} -> ${updated.baseBranch} (${updated.mergeMethod}, fenceId: ${updated.id})]`,
      ],
      `botInboxFence:${updated.id}:${approved ? 'approved' : 'declined'}`
    ).catch((error) => {
      this.deps.logger.debug(`[bot-inbox] fence wake skipped: ${formatErrorMessage(error)}`);
    });
  }

  private async maybeSettleMetricProposal(
    card: BotInboxCardDoc,
    answer: 'track' | 'dismiss'
  ): Promise<void> {
    const metricId = parseMetricProposalSubjectRef(card.subjectRef);
    if (!metricId) return;
    const now = this.now();
    const nextStatus = answer === 'track' ? 'tracking' : 'dismissed';
    const updated = await upsertBotMetricInRepo(
      this.deps.manager.repo,
      this.deps.workspaceId,
      card.botId as BotId,
      metricId,
      (existing) => {
        if (!existing) return null;
        return {
          ...existing,
          status: nextStatus,
          updatedAt: now,
        };
      }
    ).catch(() => null);
    if (!updated) return;
    await this.wakeSessionForCard(
      card,
      [
        `[Outcome metric proposal ${answer === 'track' ? 'approved for tracking' : 'dismissed'}: ${updated.name} (metricId: ${updated.id}, target: ${updated.target}${updated.unit ? ` ${updated.unit}` : ''})]`,
      ],
      `botInboxMetric:${updated.id}:${answer}`
    ).catch((error) => {
      this.deps.logger.debug(`[bot-inbox] metric wake skipped: ${formatErrorMessage(error)}`);
    });
  }

  private async maybeSettleMetricBudget(
    card: BotInboxCardDoc,
    approved: boolean,
    note?: string
  ): Promise<void> {
    const budgetId = parseMetricBudgetSubjectRef(card.subjectRef);
    if (!budgetId) return;
    const now = this.now();

    let overrideUsd: number | undefined;
    let overrideTokens: number | undefined;
    if (approved && note) {
      try {
        const parsed = JSON.parse(note) as Record<string, unknown>;
        if (
          typeof parsed.budgetUsd === 'number' &&
          Number.isFinite(parsed.budgetUsd) &&
          parsed.budgetUsd > 0
        ) {
          overrideUsd = parsed.budgetUsd;
        }
        if (
          typeof parsed.budgetTokens === 'number' &&
          Number.isFinite(parsed.budgetTokens) &&
          parsed.budgetTokens > 0
        ) {
          overrideTokens = Math.floor(parsed.budgetTokens);
        }
      } catch {
        // Freeform note; keep proposed amounts as-is.
      }
    }

    const updated = await mutateBotBudgetsInRepo(
      this.deps.manager.repo,
      this.deps.workspaceId,
      card.botId as BotId,
      (existing, write) => {
        const target = existing[budgetId];
        if (!target || target.status !== 'pending') return null;
        if (approved) {
          for (const doc of Object.values(existing)) {
            if (doc.id !== budgetId && doc.status === 'approved') {
              write({ ...doc, status: 'superseded', updatedAt: now });
            }
          }
          const next = {
            ...target,
            ...(overrideUsd !== undefined ? { budgetUsd: overrideUsd } : {}),
            ...(overrideTokens !== undefined ? { budgetTokens: overrideTokens } : {}),
            status: 'approved' as const,
            cycleStartedAt: now,
            approvedAt: now,
            spentUsd: 0,
            spentTokens: 0,
            updatedAt: now,
          };
          write(next);
          return next;
        }
        const declined = {
          ...target,
          status: 'declined' as const,
          updatedAt: now,
        };
        write(declined);
        return declined;
      }
    ).catch(() => null);
    if (!updated) return;

    const caps: string[] = [];
    if (updated.budgetUsd !== undefined) caps.push(`$${updated.budgetUsd}`);
    if (updated.budgetTokens !== undefined) {
      caps.push(`${updated.budgetTokens.toLocaleString()} tokens`);
    }
    await this.wakeSessionForCard(
      card,
      [
        `[Bot budget proposal ${approved ? 'approved' : 'declined'}: ${caps.join(' / ')} (${updated.cycle}, budgetId: ${updated.id})]`,
      ],
      `botInboxBudget:${updated.id}:${approved ? 'approved' : 'declined'}`
    ).catch((error) => {
      this.deps.logger.debug(`[bot-inbox] budget wake skipped: ${formatErrorMessage(error)}`);
    });
  }

  async handleAction(
    sessionId: SessionId,
    action: BotInboxHumanActionRequest
  ): Promise<SessionBotInboxResponse> {
    const meta = await this.readSessionMeta(sessionId);
    const sessionBotId = meta ? (readSessionBotId(meta) ?? meta.openedByBotId?.trim()) : undefined;
    if (!meta || !sessionBotId) {
      return response(sessionId, { ok: false, error: 'Bot inbox access denied' });
    }
    const owner = meta.userId?.trim();
    if (!owner || owner !== this.deps.userId) {
      return response(sessionId, { ok: false, error: 'Bot inbox access denied' });
    }
    const existing = await this.readCard(action.cardId);
    if (!existing) {
      return response(sessionId, { ok: false, error: 'Inbox card not found' });
    }
    if (existing.forUserId !== this.deps.userId) {
      return response(sessionId, { ok: false, error: 'Inbox card access denied' });
    }
    const allowed =
      isGenericInboxSettleAllowed(existing) ||
      isPrGateHumanActionAllowed(existing, action.kind) ||
      isSecretHumanActionAllowed(existing, action.kind);
    if (!allowed) {
      return response(sessionId, {
        ok: false,
        error: 'Domain inbox cards require their own settlement path',
      });
    }
    if (existing.botId !== sessionBotId) {
      return response(sessionId, { ok: false, error: 'Inbox card belongs to another Bot' });
    }
    if (action.kind === 'submit_secret' || action.kind === 'decline_secret') {
      if (existing.kind !== 'secret') {
        return response(sessionId, {
          ok: false,
          error: `${action.kind} is only valid for secret request cards`,
        });
      }
      return await this.handleSecretAction(sessionId, existing, action);
    }
    if (action.kind === 'approve_merge') {
      if (existing.kind !== 'pr_gate' && existing.subject?.kind !== 'pr') {
        return response(sessionId, {
          ok: false,
          error: 'approve_merge is only valid for PR merge gate cards',
        });
      }
      return await this.handlePrMergeApproval(sessionId, existing, action.mergeMethod);
    }

    if (existing.status === 'resolved' || existing.status === 'closed') {
      if (existing.status === 'resolved' && action.kind === 'resolve') {
        const sameOption =
          (existing.resolution?.optionId ?? undefined) === (action.optionId ?? undefined);
        const sameNote = normalizeNote(existing.resolution?.note) === normalizeNote(action.note);
        const sameOutcome =
          (existing.resolution?.outcome ?? undefined) === (action.outcome ?? undefined);
        if (!sameOption || !sameNote || !sameOutcome) {
          return response(sessionId, { ok: false, error: 'Inbox card is already settled' });
        }
        if (action.notifyAgent !== false && existing.resolution?.notifyAgent !== false) {
          try {
            await this.maybeWakeForResolution(existing);
          } catch (error) {
            this.deps.logger.debug(`[bot-inbox] wake retry failed: ${formatErrorMessage(error)}`);
            return response(sessionId, {
              ok: false,
              error: formatErrorMessage(error),
              cardId: existing.id,
              card: existing,
            });
          }
        }
        return response(sessionId, { ok: true, cardId: existing.id, card: existing });
      }
      if (existing.status === 'closed' && action.kind === 'dismiss') {
        return response(sessionId, { ok: true, cardId: existing.id, card: existing });
      }
      return response(sessionId, { ok: false, error: 'Inbox card is already settled' });
    }
    if (
      action.kind === 'snooze' &&
      existing.status === 'snoozed' &&
      existing.snoozeUntil === action.until
    ) {
      return response(sessionId, { ok: true, cardId: existing.id, card: existing });
    }

    const now = this.now();
    let saved: BotInboxCardDoc;
    try {
      saved = await upsertBotInboxCardInRepo(
        this.deps.manager.repo,
        this.deps.workspaceId,
        this.deps.userId,
        action.cardId,
        (latest) => {
          if (!latest) throw new Error('Inbox card not found');
          if (latest.forUserId !== this.deps.userId) throw new Error('Inbox card access denied');
          if (
            !isGenericInboxSettleAllowed(latest) &&
            !isPrGateHumanActionAllowed(latest, action.kind) &&
            !isSecretHumanActionAllowed(latest, action.kind)
          ) {
            throw new Error('Domain inbox cards require their own settlement path');
          }
          if (sessionBotId && latest.botId !== sessionBotId) {
            throw new Error('Inbox card belongs to another Bot');
          }
          if (latest.status === 'resolved' || latest.status === 'closed') {
            if (latest.status === 'resolved' && action.kind === 'resolve') {
              const sameOption =
                (latest.resolution?.optionId ?? undefined) === (action.optionId ?? undefined);
              const sameNote =
                normalizeNote(latest.resolution?.note) === normalizeNote(action.note);
              const sameOutcome =
                (latest.resolution?.outcome ?? undefined) === (action.outcome ?? undefined);
              if (sameOption && sameNote && sameOutcome) return latest;
            }
            if (latest.status === 'closed' && action.kind === 'dismiss') return latest;
            throw new Error('Inbox card is already settled');
          }
          if (
            action.kind === 'snooze' &&
            latest.status === 'snoozed' &&
            latest.snoozeUntil === action.until
          ) {
            return latest;
          }
          return applyHumanInboxAction(latest, toHumanAction(action), now);
        }
      );
    } catch (error) {
      this.deps.logger.debug(`[bot-inbox] persist failed: ${formatErrorMessage(error)}`);
      return response(sessionId, { ok: false, error: formatErrorMessage(error) });
    }
    if (action.kind === 'resolve' && parseAutoMergeFenceSubjectRef(saved.subjectRef)) {
      await this.maybeSettleAutoMergeFence(saved, true);
    } else if (action.kind === 'dismiss' && parseAutoMergeFenceSubjectRef(saved.subjectRef)) {
      await this.maybeSettleAutoMergeFence(saved, false);
    }
    if (parseMetricProposalSubjectRef(saved.subjectRef)) {
      if (action.kind === 'resolve') {
        const answer = saved.resolution?.optionId === 'dismiss' ? 'dismiss' : 'track';
        await this.maybeSettleMetricProposal(saved, answer);
      } else if (action.kind === 'dismiss') {
        await this.maybeSettleMetricProposal(saved, 'dismiss');
      }
    }
    if (parseMetricBudgetSubjectRef(saved.subjectRef)) {
      if (action.kind === 'resolve') {
        const approved = saved.resolution?.optionId !== 'decline';
        await this.maybeSettleMetricBudget(saved, approved, saved.resolution?.note);
      } else if (action.kind === 'dismiss') {
        await this.maybeSettleMetricBudget(saved, false);
      }
    }
    if (action.kind === 'resolve' && action.notifyAgent !== false) {
      try {
        await this.maybeWakeForResolution(saved);
      } catch (error) {
        this.deps.logger.debug(`[bot-inbox] wake failed: ${formatErrorMessage(error)}`);
        return response(sessionId, {
          ok: false,
          error: formatErrorMessage(error),
          cardId: saved.id,
          card: saved,
        });
      }
    }
    if (action.kind === 'dismiss' && saved.kind === 'pr_gate' && action.notifyAgent !== false) {
      const note = normalizeNote(action.reason);
      await this.wakeSessionForCard(
        saved,
        [
          `[Merge proposal dismissed by owner: ${saved.title} (card: ${saved.id})]`,
          ...(note ? [`reason: ${note}`] : []),
        ],
        `botInboxPrDismiss:${saved.id}`
      ).catch((error) => {
        this.deps.logger.debug(
          `[bot-inbox] pr_gate dismiss wake skipped: ${formatErrorMessage(error)}`
        );
      });
    }
    return response(sessionId, { ok: true, cardId: saved.id, card: saved });
  }
}
