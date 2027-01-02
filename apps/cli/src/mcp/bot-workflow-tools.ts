import { randomUUID } from 'node:crypto';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  BOT_PROMISE_MAX_RESCHEDULES,
  buildAutoMergeFenceSubjectRef,
  buildWatchedPrKey,
  closeBotPromise,
  createAgentInboxCardDoc,
  createBotPromiseDoc,
  createDefaultBoardStatuses,
  createDefaultBotPrWatchGuard,
  deleteBotBoardFromBotFlock,
  deleteBotTicketFromBotFlock,
  findUnresolvedTicketBlockers,
  getServerNow,
  getSessionRoomId,
  groupWatchedPrStacks,
  isReservedBotBoardFolderLabel,
  matchApprovedAutoMergeFence,
  normalizeBotAutoMergeFenceId,
  normalizeBotBoardEntityId,
  normalizeBotPromiseId,
  normalizeGitHubRepoFullName,
  parseGitHubPrCoordinate,
  readBotBoardsFromBotFlock,
  readBotTicketsFromBotFlock,
  readSessionBotContextKind,
  readSessionBotId,
  rescheduleBotPromise,
  wouldCreateTicketDependencyCycle,
  writeBotBoardToBotFlock,
  writeBotTicketToBotFlock,
  writeBotWorkItemToBotFlock,
  readBotWorkItemsFromBotFlock,
  type BotAutoMergeFenceDoc,
  type BotBoardDoc,
  type BotBoardStatusCategory,
  type BotId,
  type BotPrCommentPolicy,
  type BotTicketDoc,
  type BotWatchedPrDoc,
  type SessionId,
  type SessionMeta,
  type VerifiedWorkspaceBot,
  type WorkspaceId,
} from '@lody/shared';
import { resolveSessionLinkId } from '@lody/shared/session-link';
import {
  deleteBotWatchedPrInRepo,
  readBotAutoMergeFencesFromRepo,
  readBotBoardsFromRepo,
  readBotPromisesFromRepo,
  readBotTicketsFromRepo,
  readBotWatchedPrsFromRepo,
  upsertBotAutoMergeFenceInRepo,
  upsertBotInboxCardInRepo,
  upsertBotPromiseInRepo,
  upsertBotWatchedPrInRepo,
  withBotStateFlockWrite,
} from '@/bot/bot-catalog';
import { BotDomainCardService } from '@/bot/bot-domain-card-service';
import {
  botAddPrLabels,
  botCommentOnPr,
  botDeletePrComment,
  botFetchPrDetails,
  botListRepoPrs,
  botMergePr,
  botRemovePrLabel,
  botRequestPrReviewers,
  botRerunWorkflow,
  botSetPrDraft,
  botSetPrState,
  botSubmitPrReview,
  botUpdatePr,
  botUpdatePrComment,
  deriveWatchedPrStatus,
  resolveBotGitHubToken,
} from '@/bot/bot-pr-actions';
import {
  BOT_BOARD_TOOL_NAME,
  BOT_PR_TOOL_NAME,
  BOT_PROMISE_TOOL_NAME,
  BOT_TICKET_TOOL_NAME,
} from '@/bot/bot-tools-policy';
import { getAliveDocMeta } from '@/lib/loro/repo-existence';
import type { DaemonWorkspace } from '@/lib/session-command-environment';
import { getLogger } from '@/utils/logger';
import type { createSessionToolRegistrar } from './session-tool-router';

interface ResolvedBotContext {
  readonly daemon: DaemonWorkspace;
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
  readonly meta: SessionMeta;
  readonly callerUserId: string | undefined;
  readonly callerBot: VerifiedWorkspaceBot | null;
}

export interface TicketDispatchChildInput {
  readonly title: string;
  readonly prompt: string;
  readonly machineId?: string;
  readonly agentConfigId?: string;
  readonly agentRoleId?: string;
  readonly modeId?: string;
  readonly modelId?: string;
  readonly workContext?:
    | { readonly kind: 'chat' }
    | {
        readonly kind: 'github';
        readonly repo: string;
        readonly branch?: string;
        readonly newBranch?: string;
      }
    | {
        readonly kind: 'gitlab';
        readonly repo: string;
        readonly baseUrl?: string;
        readonly branch?: string;
        readonly newBranch?: string;
      }
    | {
        readonly kind: 'local';
        readonly projectId: string;
        readonly branch?: string;
        readonly newBranch?: string;
        readonly worktree?: boolean;
      };
}

export interface TicketDispatchChildResult {
  readonly sessionId: SessionId;
  readonly machineId: string;
  readonly userTurnId: string;
}

export interface RegisterBotWorkflowToolsDeps {
  readonly registerSessionTool: ReturnType<typeof createSessionToolRegistrar>;
  readonly isToolAllowed: (toolName: string) => boolean;
  readonly resolveBotToolContext: (options: {
    toolName?: string;
    requireBotSession?: boolean;
    resolveCallerBot?: boolean;
  }) => Promise<ResolvedBotContext>;
  readonly dispatchChildSession?: (
    input: TicketDispatchChildInput
  ) => Promise<TicketDispatchChildResult>;
  readonly jsonTextResult: (payload: unknown) => CallToolResult;
  readonly mcpErrorResult: (error: unknown) => CallToolResult;
}

const PromiseInputSchema = z
  .object({
    action: z
      .enum(['list', 'create', 'reschedule', 'fulfill', 'cancel'])
      .describe(
        'Manage due-time conversational commitments. "create" registers outcome + replyTo + dueAt in the same turn the promise is made; "fulfill" marks delivered ONLY after verified artifacts have been sent to replyTo (fulfill sends nothing itself); "reschedule" moves dueAt (max 3 times); "cancel" withdraws; "list" inspects promises. Overdue promises wake daily and auto-close as unconfirmed after 7 days.'
      ),
    promiseId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .optional()
      .describe('Promise ID required for reschedule, fulfill, or cancel.'),
    status: z
      .enum(['pending', 'delivered', 'withdrawn', 'unconfirmed', 'all'])
      .optional()
      .describe('Filter for list (default: pending).'),
    outcome: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .optional()
      .describe('Concrete deliverable promised to the user (required for create).'),
    replyTo: z
      .string()
      .trim()
      .max(200)
      .optional()
      .describe(
        'Destination chat/channel/thread where the deliverable must be sent so a later turn or conversation still delivers to the right place.'
      ),
    dueAt: z
      .union([z.string(), z.number()])
      .optional()
      .describe(
        'Future ISO-8601 timestamp or epoch ms (within 366 days). Required for create and reschedule.'
      ),
    note: z
      .string()
      .trim()
      .max(1000)
      .optional()
      .describe('Optional delivery evidence or withdrawal reason.'),
  })
  .strict();

const BoardInputSchema = z
  .object({
    action: z
      .enum([
        'list',
        'get',
        'create',
        'update',
        'delete',
        'add_status',
        'update_status',
        'delete_status',
        'reorder_statuses',
        'add_folder',
        'update_folder',
        'delete_folder',
        'reorder_folders',
      ])
      .describe(
        'Manage Bot task boards, ordered statuses (unstarted/started/completed), and folders.'
      ),
    boardId: z.string().trim().min(1).max(128).optional().describe('Target board ID.'),
    name: z.string().trim().min(1).max(120).optional().describe('Board name for create or update.'),
    statusId: z.string().trim().min(1).max(128).optional().describe('Target status ID.'),
    moveTicketsToStatus: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .optional()
      .describe('Replacement status ID when deleting a status that currently holds tickets.'),
    folderId: z.string().trim().min(1).max(128).optional().describe('Target folder ID.'),
    label: z.string().trim().min(1).max(80).optional().describe('Status or folder display label.'),
    category: z
      .enum(['unstarted', 'started', 'completed'])
      .optional()
      .describe('Immutable status category for add_status.'),
    icon: z.string().trim().max(32).optional().describe('Optional folder icon identifier.'),
    clearIcon: z.boolean().optional().describe('Pass true on update_folder to clear the icon.'),
    order: z
      .array(z.string().trim().min(1).max(128))
      .max(64)
      .optional()
      .describe('Complete ordered list of status or folder IDs for reorder_* actions.'),
  })
  .strict();

const TicketDispatchWorkContextSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('chat') }).strict(),
  z
    .object({
      kind: z.literal('github'),
      repo: z.string().trim().min(1),
      branch: z.string().trim().min(1).optional(),
      newBranch: z.string().trim().min(1).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('gitlab'),
      repo: z.string().trim().min(1),
      baseUrl: z.string().trim().min(1).optional(),
      branch: z.string().trim().min(1).optional(),
      newBranch: z.string().trim().min(1).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('local'),
      projectId: z.string().trim().min(1),
      branch: z.string().trim().min(1).optional(),
      newBranch: z.string().trim().min(1).optional(),
      worktree: z.boolean().optional(),
    })
    .strict(),
]);

const TicketInputSchema = z
  .object({
    action: z
      .enum([
        'list',
        'get',
        'create',
        'update',
        'delete',
        'claim',
        'release',
        'dispatch',
        'move',
        'add_dependency',
        'remove_dependency',
      ])
      .describe(
        '"dispatch" atomically spawns a child session and claims the ticket (refused if prerequisite blockers are open or already claimed); "claim" attaches an existing session; "release" detaches; "add_dependency"/"remove_dependency" manage same-board acyclic prerequisites; "move" transfers across boards/statuses.'
      ),
    boardId: z.string().trim().min(1).max(128).describe('Board ID owning the ticket.'),
    targetBoardId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .optional()
      .describe('Destination board ID for move.'),
    targetStatusId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .optional()
      .describe('Destination status ID for move.'),
    targetFolderId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .optional()
      .describe('Destination folder ID for move.'),
    ticketId: z.string().trim().min(1).max(128).optional().describe('Target ticket ID.'),
    prerequisiteId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .optional()
      .describe(
        'Same-board prerequisite ticket ID that must reach a completed status before claim/dispatch.'
      ),
    title: z
      .string()
      .trim()
      .min(1)
      .max(160)
      .optional()
      .describe('Ticket title (required for create).'),
    description: z.string().max(8000).optional().describe('Durable ticket specification.'),
    statusUpdate: z
      .string()
      .trim()
      .max(1000)
      .optional()
      .describe('Short progress note appended to ticket history; does NOT change statusId.'),
    statusId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .optional()
      .describe('Board status ID — update this whenever the ticket actually changes stage.'),
    folderId: z.string().trim().min(1).max(128).optional().describe('Optional folder ID.'),
    clearFolder: z
      .boolean()
      .optional()
      .describe('Pass true on update to remove folder assignment.'),
    assignee: z
      .enum(['human', 'bot'])
      .optional()
      .describe('Responsibility owner ("human" vs "bot"), independent of machine session claim.'),
    sessionId: z
      .string()
      .trim()
      .min(1)
      .max(240)
      .optional()
      .describe('Existing child sessionId for claim.'),
    machineId: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe('Target machineId for dispatch.'),
    agentConfigId: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe('Agent config ID for dispatch.'),
    agentRoleId: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe('Optional Role ID for dispatch.'),
    modeId: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .optional()
      .describe('Optional agent mode ID for dispatch.'),
    modelId: z
      .string()
      .trim()
      .min(1)
      .max(240)
      .optional()
      .describe('Optional model ID for dispatch.'),
    prompt: z
      .string()
      .max(16000)
      .optional()
      .describe('Self-contained task brief sent to the newly spawned child session on dispatch.'),
    workContext: TicketDispatchWorkContextSchema.optional().describe(
      'Workspace/repo context for the child session created by dispatch.'
    ),
  })
  .strict();

const PrToolInputSchema = z
  .object({
    action: z
      .enum([
        'take_over',
        'stop_watching',
        'pause_watch',
        'resume_watch',
        'list_watched',
        'stack',
        'view',
        'list',
        'update',
        'comment',
        'update_comment',
        'delete_comment',
        'review',
        'merge',
        'propose_merge',
        'list_fences',
        'propose_fence',
        'revoke_fence',
        'rerun_workflow',
        'add_labels',
        'remove_labels',
        'request_reviewers',
        'set_draft',
        'close',
        'reopen',
      ])
      .describe(
        'Manage GitHub PRs, auto-merge fences, and watched-PR babysitting. Use "list_fences" / "propose_fence" / "revoke_fence" to manage owner-approved per-repo auto-merge fences (proposals never merge before approval). Use "propose_merge" to open a head-pinned merge gate card when suggesting a merge; use "merge" when the owner explicitly asked or an approved fence covers the PR with passing CI (pass requireFence=true to auto-fallback to a Needs-you merge gate when no approved fence matches).'
      ),
    prUrl: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .optional()
      .describe('Full GitHub PR URL (preferred over repo + prNumber).'),
    repo: z.string().trim().min(1).max(200).optional().describe('GitHub repository "owner/repo".'),
    prNumber: z.number().int().positive().optional().describe('Pull request number.'),
    stackId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .optional()
      .describe('Optional stack group ID for take_over.'),
    state: z
      .enum(['open', 'closed', 'all'])
      .optional()
      .describe('Filter for list (default: open).'),
    title: z.string().trim().min(1).max(200).optional().describe('New PR title for update.'),
    body: z
      .string()
      .max(16000)
      .optional()
      .describe('PR description, comment text, or review body.'),
    base: z.string().trim().min(1).max(200).optional().describe('New base branch for update.'),
    labels: z
      .array(z.string().trim().min(1).max(100))
      .max(20)
      .optional()
      .describe('Labels to add or remove.'),
    reviewers: z
      .array(z.string().trim().min(1).max(100))
      .max(20)
      .optional()
      .describe('GitHub usernames to request as reviewers.'),
    draft: z.boolean().optional().describe('Target draft state for set_draft.'),
    commentId: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Comment ID for update_comment/delete_comment.'),
    reviewEvent: z
      .enum(['APPROVE', 'REQUEST_CHANGES', 'COMMENT'])
      .optional()
      .describe('GitHub review event for action="review".'),
    mergeMethod: z
      .enum(['merge', 'squash', 'rebase'])
      .optional()
      .describe('Merge strategy for merge or propose_merge (default: squash).'),
    expectedHeadSha: z
      .string()
      .trim()
      .min(7)
      .max(64)
      .optional()
      .describe('Optional head commit SHA guard for merge/propose_merge.'),
    commitTitle: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe('Optional merge commit title.'),
    commitMessage: z.string().max(16000).optional().describe('Optional merge commit message.'),
    runId: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('GitHub Actions workflow run ID for rerun_workflow.'),
    failedOnly: z
      .boolean()
      .optional()
      .describe('Re-run only failed jobs on rerun_workflow (default: true).'),
    botCommentPolicy: z
      .enum(['none', 'allowlist', 'all'])
      .optional()
      .describe(
        'Which third-party bot comments may wake babysitting (default: none to prevent review-bot loops).'
      ),
    botAllowlist: z
      .array(z.string().trim().min(1).max(100))
      .max(50)
      .optional()
      .describe('Allowed bot logins when botCommentPolicy="allowlist".'),
    fenceId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .optional()
      .describe('Auto-merge fence ID for action="revoke_fence".'),
    maxLineCount: z
      .number()
      .int()
      .positive()
      .max(100_000)
      .optional()
      .describe('Optional max added+deleted line count allowed by an auto-merge fence.'),
    reason: z
      .string()
      .trim()
      .max(400)
      .optional()
      .describe('Why this auto-merge fence is being proposed (shown to the owner in Needs you).'),
    requireFence: z
      .boolean()
      .optional()
      .describe(
        'When true on action="merge", merge only if an owner-approved auto-merge fence matches and CI passes; otherwise open a head-pinned Needs-you merge gate card.'
      ),
    maxCiConflictCycles: z
      .number()
      .int()
      .min(1)
      .max(20)
      .optional()
      .describe('Circuit-breaker cap on automated CI/conflict fix cycles (default: 3).'),
    maxCommentWakes: z
      .number()
      .int()
      .min(1)
      .max(50)
      .optional()
      .describe('Circuit-breaker cap on comment-triggered wakes without a new push (default: 10).'),
    awaitingPush: z
      .boolean()
      .optional()
      .describe('For pause_watch: mark whether watch is paused waiting for a human push.'),
  })
  .strict();

const parseDueAtMs = (raw: string | number | undefined): number | undefined => {
  if (raw === undefined) return undefined;
  const value = typeof raw === 'number' ? raw : Date.parse(raw);
  if (!Number.isFinite(value))
    throw new Error('dueAt must be a valid ISO-8601 timestamp or epoch ms');
  return value;
};

const requireOwnerBot = (
  context: ResolvedBotContext,
  toolName: string
): { botId: BotId; ownerUserId: string } => {
  if (context.callerUserId && context.callerUserId !== context.daemon.userId) {
    throw new Error(`${toolName} is only available on the Bot owner daemon`);
  }
  const botId = context.callerBot?.id ?? readSessionBotId(context.meta);
  if (!botId) throw new Error(`${toolName} requires a Bot session`);
  return { botId, ownerUserId: context.daemon.userId };
};

export function registerBotWorkflowTools(deps: RegisterBotWorkflowToolsDeps): void {
  const {
    registerSessionTool,
    isToolAllowed,
    resolveBotToolContext,
    dispatchChildSession,
    jsonTextResult,
    mcpErrorResult,
  } = deps;

  if (isToolAllowed(BOT_PROMISE_TOOL_NAME)) {
    registerSessionTool(
      BOT_PROMISE_TOOL_NAME,
      {
        summary: 'Track due-time commitments with overdue reminders and 7-day auto-expiry',
        title: 'Manage Bot promises',
        description: `Create, list, reschedule (max ${BOT_PROMISE_MAX_RESCHEDULES}), fulfill, or cancel conversational promises. Wakes the Bot at dueAt (<= 366d), reminds daily while overdue, and auto-closes as unconfirmed after 7 days overdue.`,
        inputSchema: PromiseInputSchema,
        exemptFromHelp: true,
      },
      async (args) => {
        try {
          const context = await resolveBotToolContext({
            toolName: BOT_PROMISE_TOOL_NAME,
            requireBotSession: true,
            resolveCallerBot: true,
          });
          const { botId, ownerUserId } = requireOwnerBot(context, BOT_PROMISE_TOOL_NAME);
          const now = getServerNow();
          if (args.action === 'list') {
            const all = Object.values(
              await readBotPromisesFromRepo(context.daemon.manager.repo, context.workspaceId, botId)
            );
            const filter = args.status ?? 'pending';
            const promises = filter === 'all' ? all : all.filter((p) => p.status === filter);
            return jsonTextResult({ ok: true, promises });
          }
          if (args.action === 'create') {
            if (!args.outcome?.trim()) throw new Error('outcome is required for create');
            const dueAt = parseDueAtMs(args.dueAt);
            if (dueAt === undefined) throw new Error('dueAt is required for create');
            const promiseId =
              normalizeBotPromiseId(args.promiseId) ?? `prm_${randomUUID().slice(0, 12)}`;
            const promise = await upsertBotPromiseInRepo(
              context.daemon.manager.repo,
              context.workspaceId,
              botId,
              promiseId,
              (existing) => {
                if (existing) {
                  throw new Error(`Promise already exists: ${promiseId}`);
                }
                return createBotPromiseDoc({
                  id: promiseId,
                  botId,
                  ownerUserId,
                  sourceSessionId: context.sessionId,
                  outcome: args.outcome!,
                  replyTo: args.replyTo,
                  dueAt,
                  note: args.note,
                  now,
                });
              }
            );
            return jsonTextResult({ ok: true, promise });
          }
          const promiseId = normalizeBotPromiseId(args.promiseId);
          if (!promiseId) throw new Error('promiseId is required');
          if (args.action === 'reschedule') {
            const dueAt = parseDueAtMs(args.dueAt);
            if (dueAt === undefined) throw new Error('dueAt is required for reschedule');
            const promise = await upsertBotPromiseInRepo(
              context.daemon.manager.repo,
              context.workspaceId,
              botId,
              promiseId,
              (existing) => {
                if (!existing) throw new Error(`Promise not found: ${promiseId}`);
                return rescheduleBotPromise(existing, dueAt, now, args.note, args.outcome);
              }
            );
            return jsonTextResult({ ok: true, promise });
          }
          const nextStatus = args.action === 'fulfill' ? 'delivered' : 'withdrawn';
          const promise = await upsertBotPromiseInRepo(
            context.daemon.manager.repo,
            context.workspaceId,
            botId,
            promiseId,
            (existing) => {
              if (!existing) throw new Error(`Promise not found: ${promiseId}`);
              return closeBotPromise(existing, nextStatus, now, args.note);
            }
          );
          return jsonTextResult({ ok: true, promise });
        } catch (error) {
          return mcpErrorResult(error);
        }
      }
    );
  }

  if (isToolAllowed(BOT_BOARD_TOOL_NAME)) {
    registerSessionTool(
      BOT_BOARD_TOOL_NAME,
      {
        summary: 'Manage Bot task boards, ordered status columns, and folders',
        title: 'Manage Bot task boards',
        description:
          'Create, list, get, rename, or delete Bot task boards, and manage ordered statuses (unstarted/started/completed) and folders with optional icons.',
        inputSchema: BoardInputSchema,
        exemptFromHelp: true,
      },
      async (args) => {
        try {
          const context = await resolveBotToolContext({
            toolName: BOT_BOARD_TOOL_NAME,
            requireBotSession: true,
            resolveCallerBot: true,
          });
          const { botId } = requireOwnerBot(context, BOT_BOARD_TOOL_NAME);
          const now = getServerNow();
          if (args.action === 'list') {
            const boards = Object.values(
              await readBotBoardsFromRepo(context.daemon.manager.repo, context.workspaceId, botId)
            );
            return jsonTextResult({ ok: true, boards });
          }
          if (args.action === 'create') {
            if (!args.name?.trim()) throw new Error('name is required for create');
            const boardId =
              normalizeBotBoardEntityId(args.boardId) ?? `brd_${randomUUID().slice(0, 12)}`;
            const board = await withBotStateFlockWrite(
              context.daemon.manager.repo,
              context.workspaceId,
              botId,
              (flock) => {
                if (readBotBoardsFromBotFlock(flock)[boardId]) {
                  throw new Error(`Board already exists: ${boardId}`);
                }
                const next: BotBoardDoc = {
                  v: 1,
                  id: boardId,
                  botId,
                  name: args.name!.trim(),
                  statuses: createDefaultBoardStatuses(),
                  folders: [],
                  createdAt: now,
                  updatedAt: now,
                };
                writeBotBoardToBotFlock(flock, next);
                return next;
              }
            );
            return jsonTextResult({ ok: true, board });
          }
          const boardId = normalizeBotBoardEntityId(args.boardId);
          if (!boardId) throw new Error('boardId is required');
          if (args.action === 'get') {
            const [boards, tickets] = await Promise.all([
              readBotBoardsFromRepo(context.daemon.manager.repo, context.workspaceId, botId),
              readBotTicketsFromRepo(context.daemon.manager.repo, context.workspaceId, botId),
            ]);
            const board = boards[boardId];
            if (!board) throw new Error(`Board not found: ${boardId}`);
            return jsonTextResult({
              ok: true,
              board: {
                ...board,
                tickets: Object.values(tickets).filter((t) => t.boardId === boardId),
              },
            });
          }

          // All board/ticket structural mutations execute atomically inside ONE
          // Flock write closure so no dangling status/folder/board references exist.
          const outcome = await withBotStateFlockWrite(
            context.daemon.manager.repo,
            context.workspaceId,
            botId,
            (flock) => {
              const boards = readBotBoardsFromBotFlock(flock);
              const existing = boards[boardId];
              const tickets = readBotTicketsFromBotFlock(flock);

              if (args.action === 'delete') {
                if (!existing) return { deleted: false as const };
                for (const t of Object.values(tickets)) {
                  if (t.boardId === boardId) deleteBotTicketFromBotFlock(flock, t.id);
                }
                const deleted = deleteBotBoardFromBotFlock(flock, boardId);
                return { deleted };
              }
              if (!existing) throw new Error(`Board not found: ${boardId}`);

              let next: BotBoardDoc;
              switch (args.action) {
                case 'update':
                  next = {
                    ...existing,
                    name: args.name?.trim() || existing.name,
                    updatedAt: now,
                  };
                  break;
                case 'add_status': {
                  if (!args.label?.trim()) throw new Error('label is required');
                  const id =
                    normalizeBotBoardEntityId(args.statusId) ?? `st_${randomUUID().slice(0, 8)}`;
                  if (existing.statuses.some((s) => s.id === id)) {
                    throw new Error(`Status already exists: ${id}`);
                  }
                  const category: BotBoardStatusCategory = args.category ?? 'unstarted';
                  next = {
                    ...existing,
                    statuses: [...existing.statuses, { id, label: args.label.trim(), category }],
                    updatedAt: now,
                  };
                  break;
                }
                case 'update_status': {
                  if (!args.statusId) throw new Error('statusId is required');
                  if (!existing.statuses.some((s) => s.id === args.statusId)) {
                    throw new Error(`Unknown statusId: ${args.statusId}`);
                  }
                  const nextStatuses = existing.statuses.map((s) =>
                    s.id === args.statusId
                      ? {
                          ...s,
                          label: args.label?.trim() || s.label,
                          category: args.category ?? s.category,
                        }
                      : s
                  );
                  if (!nextStatuses.some((s) => s.category === 'unstarted')) {
                    throw new Error('Board must keep at least one unstarted status');
                  }
                  next = { ...existing, statuses: nextStatuses, updatedAt: now };
                  break;
                }
                case 'delete_status': {
                  if (!args.statusId) throw new Error('statusId is required');
                  if (!existing.statuses.some((s) => s.id === args.statusId)) {
                    throw new Error(`Unknown statusId: ${args.statusId}`);
                  }
                  const nextStatuses = existing.statuses.filter((s) => s.id !== args.statusId);
                  if (nextStatuses.length === 0) throw new Error('Cannot delete the last status');
                  if (!nextStatuses.some((s) => s.category === 'unstarted')) {
                    throw new Error('Board must keep at least one unstarted status');
                  }
                  const affected = Object.values(tickets).filter(
                    (t) => t.boardId === boardId && t.statusId === args.statusId
                  );
                  if (affected.length > 0) {
                    const target = args.moveTicketsToStatus?.trim();
                    if (
                      !target ||
                      target === args.statusId ||
                      !nextStatuses.some((s) => s.id === target)
                    ) {
                      throw new Error(
                        'moveTicketsToStatus must identify a remaining status on this board'
                      );
                    }
                    for (const t of affected) {
                      writeBotTicketToBotFlock(flock, { ...t, statusId: target, updatedAt: now });
                    }
                  }
                  next = { ...existing, statuses: nextStatuses, updatedAt: now };
                  break;
                }
                case 'reorder_statuses': {
                  if (!args.order?.length) throw new Error('order is required');
                  if (
                    args.order.length !== existing.statuses.length ||
                    new Set(args.order).size !== existing.statuses.length
                  ) {
                    throw new Error('order must contain every status id exactly once');
                  }
                  const byId = new Map(existing.statuses.map((s) => [s.id, s]));
                  next = {
                    ...existing,
                    statuses: args.order.map((id) => {
                      const found = byId.get(id);
                      if (!found) throw new Error(`Unknown status id: ${id}`);
                      return found;
                    }),
                    updatedAt: now,
                  };
                  break;
                }
                case 'add_folder': {
                  if (!args.label?.trim()) throw new Error('label is required');
                  if (isReservedBotBoardFolderLabel(args.label)) {
                    throw new Error(
                      '"Done" is reserved for the automatic completed-sessions group; use a project folder name instead'
                    );
                  }
                  const id =
                    normalizeBotBoardEntityId(args.folderId) ?? `fld_${randomUUID().slice(0, 8)}`;
                  if (existing.folders.some((f) => f.id === id)) {
                    throw new Error(`Folder already exists: ${id}`);
                  }
                  next = {
                    ...existing,
                    folders: [
                      ...existing.folders,
                      { id, label: args.label.trim(), ...(args.icon ? { icon: args.icon } : {}) },
                    ],
                    updatedAt: now,
                  };
                  break;
                }
                case 'update_folder': {
                  if (!args.folderId) throw new Error('folderId is required');
                  if (args.label && isReservedBotBoardFolderLabel(args.label)) {
                    throw new Error(
                      '"Done" is reserved for the automatic completed-sessions group; use a project folder name instead'
                    );
                  }
                  if (!existing.folders.some((f) => f.id === args.folderId)) {
                    throw new Error(`Unknown folderId: ${args.folderId}`);
                  }
                  next = {
                    ...existing,
                    folders: existing.folders.map((f) => {
                      if (f.id !== args.folderId) return f;
                      const icon = args.clearIcon ? undefined : (args.icon ?? f.icon);
                      return {
                        id: f.id,
                        label: args.label?.trim() || f.label,
                        ...(icon ? { icon } : {}),
                      };
                    }),
                    updatedAt: now,
                  };
                  break;
                }
                case 'delete_folder': {
                  if (!args.folderId) throw new Error('folderId is required');
                  for (const t of Object.values(tickets)) {
                    if (t.boardId === boardId && t.folderId === args.folderId) {
                      const cleared = { ...t, updatedAt: now };
                      delete (cleared as { folderId?: string }).folderId;
                      writeBotTicketToBotFlock(flock, cleared);
                    }
                  }
                  next = {
                    ...existing,
                    folders: existing.folders.filter((f) => f.id !== args.folderId),
                    updatedAt: now,
                  };
                  break;
                }
                case 'reorder_folders': {
                  if (!args.order?.length) throw new Error('order is required');
                  if (
                    args.order.length !== existing.folders.length ||
                    new Set(args.order).size !== existing.folders.length
                  ) {
                    throw new Error('order must contain every folder id exactly once');
                  }
                  const byId = new Map(existing.folders.map((f) => [f.id, f]));
                  next = {
                    ...existing,
                    folders: args.order.map((id) => {
                      const found = byId.get(id);
                      if (!found) throw new Error(`Unknown folder id: ${id}`);
                      return found;
                    }),
                    updatedAt: now,
                  };
                  break;
                }
                default:
                  throw new Error(`Unsupported board action: ${String(args.action)}`);
              }
              writeBotBoardToBotFlock(flock, next);
              return { board: next };
            }
          );

          return jsonTextResult(
            'deleted' in outcome
              ? { ok: true, boardId, deleted: outcome.deleted }
              : { ok: true, board: outcome.board }
          );
        } catch (error) {
          return mcpErrorResult(error);
        }
      }
    );
  }

  if (isToolAllowed(BOT_TICKET_TOOL_NAME)) {
    registerSessionTool(
      BOT_TICKET_TOOL_NAME,
      {
        summary: 'Manage board tickets, prerequisite dependencies, claims, and child dispatch',
        title: 'Manage board tickets',
        description:
          'Create, update, list, claim, dispatch, or manage prerequisite dependencies on tickets within a Bot task board. Claim and dispatch refuse tickets with unresolved prerequisite blockers or active dispatch/claim state.',
        inputSchema: TicketInputSchema,
        exemptFromHelp: true,
      },
      async (args) => {
        try {
          const context = await resolveBotToolContext({
            toolName: BOT_TICKET_TOOL_NAME,
            requireBotSession: true,
            resolveCallerBot: true,
          });
          const { botId } = requireOwnerBot(context, BOT_TICKET_TOOL_NAME);
          const now = getServerNow();

          if (args.action === 'list') {
            const [boards, allTickets] = await Promise.all([
              readBotBoardsFromRepo(context.daemon.manager.repo, context.workspaceId, botId),
              readBotTicketsFromRepo(context.daemon.manager.repo, context.workspaceId, botId),
            ]);
            const board = boards[args.boardId];
            if (!board) throw new Error(`Board not found: ${args.boardId}`);
            return jsonTextResult({
              ok: true,
              tickets: Object.values(allTickets).filter((t) => t.boardId === board.id),
            });
          }

          if (args.action === 'get') {
            const [boards, allTickets] = await Promise.all([
              readBotBoardsFromRepo(context.daemon.manager.repo, context.workspaceId, botId),
              readBotTicketsFromRepo(context.daemon.manager.repo, context.workspaceId, botId),
            ]);
            const board = boards[args.boardId];
            if (!board) throw new Error(`Board not found: ${args.boardId}`);
            const ticketId = normalizeBotBoardEntityId(args.ticketId);
            if (!ticketId) throw new Error('ticketId is required');
            const current = allTickets[ticketId];
            if (!current || current.boardId !== board.id) {
              throw new Error(`Ticket not found: ${ticketId}`);
            }
            const blockedBy = findUnresolvedTicketBlockers(board, current, allTickets);
            return jsonTextResult({ ok: true, ticket: current, blockedBy });
          }

          if (args.clearFolder && args.folderId) {
            throw new Error('Cannot pass both clearFolder and folderId');
          }

          // Validate target session before entering synchronous Flock closure on claim.
          let validatedClaimSessionId: SessionId | undefined;
          if (args.action === 'claim') {
            validatedClaimSessionId = (
              args.sessionId
                ? resolveSessionLinkId(args.sessionId, context.workspaceId)
                : context.sessionId
            ) as SessionId;
            const targetMeta = await getAliveDocMeta<SessionMeta>(
              context.daemon.manager,
              getSessionRoomId(validatedClaimSessionId)
            ).catch(() => undefined);
            if (!targetMeta || targetMeta.isArchived) {
              throw new Error(
                `Target claim session unavailable or archived: ${validatedClaimSessionId}`
              );
            }
          }

          // ALL mutating ticket operations run atomically inside ONE Flock write
          // closure (cycle check, blocker check, idle check, prerequisite cleanup).
          const result = await withBotStateFlockWrite(
            context.daemon.manager.repo,
            context.workspaceId,
            botId,
            (flock) => {
              const board = readBotBoardsFromBotFlock(flock)[args.boardId];
              if (!board) throw new Error(`Board not found: ${args.boardId}`);
              const allTickets = readBotTicketsFromBotFlock(flock);

              if (args.action === 'create') {
                if (!args.title?.trim()) throw new Error('title is required for create');
                const defaultStatus =
                  board.statuses.find((s) => s.category === 'unstarted') ?? board.statuses[0]!;
                const statusId = args.statusId ?? defaultStatus.id;
                if (!board.statuses.some((s) => s.id === statusId)) {
                  throw new Error(`Unknown statusId: ${statusId}`);
                }
                if (args.folderId && !board.folders.some((f) => f.id === args.folderId)) {
                  throw new Error(`Unknown folderId: ${args.folderId}`);
                }
                const ticketId =
                  normalizeBotBoardEntityId(args.ticketId) ?? `tkt_${randomUUID().slice(0, 12)}`;
                if (allTickets[ticketId]) {
                  throw new Error(`Ticket already exists: ${ticketId}`);
                }
                const ticket: BotTicketDoc = {
                  v: 1,
                  id: ticketId,
                  boardId: board.id,
                  botId,
                  statusId,
                  ...(args.folderId ? { folderId: args.folderId } : {}),
                  title: args.title!.trim(),
                  description: args.description?.trim() ?? '',
                  statusUpdates: args.statusUpdate ? [args.statusUpdate] : [],
                  prerequisiteIds: [],
                  ...(args.assignee ? { assignee: args.assignee } : {}),
                  dispatchState: 'idle',
                  createdAt: now,
                  updatedAt: now,
                };
                writeBotTicketToBotFlock(flock, ticket);
                return { ok: true as const, ticket };
              }

              const ticketId = normalizeBotBoardEntityId(args.ticketId);
              if (!ticketId) throw new Error('ticketId is required');
              const current = allTickets[ticketId];
              if (!current || current.boardId !== board.id) {
                throw new Error(`Ticket not found: ${ticketId}`);
              }

              if (args.action === 'delete') {
                if (current.dispatchState === 'pending_child' && !current.sessionId) {
                  throw new Error('Cannot delete a ticket with a pending child dispatch');
                }
                // Strip deleted prerequisite from sibling tickets so none stay permanently blocked.
                for (const sibling of Object.values(allTickets)) {
                  if (sibling.id !== ticketId && sibling.prerequisiteIds.includes(ticketId)) {
                    writeBotTicketToBotFlock(flock, {
                      ...sibling,
                      prerequisiteIds: sibling.prerequisiteIds.filter((id) => id !== ticketId),
                      updatedAt: now,
                    });
                  }
                }
                const deleted = deleteBotTicketFromBotFlock(flock, ticketId);
                return { ok: true as const, ticketId, deleted };
              }

              if (args.action === 'release') {
                if (current.dispatchState === 'idle' && !current.sessionId) {
                  throw new Error(`Ticket ${ticketId} is not currently claimed or dispatched`);
                }
                const nextTicket: BotTicketDoc = {
                  ...current,
                  dispatchState: 'idle',
                  updatedAt: now,
                };
                delete (nextTicket as { sessionId?: SessionId }).sessionId;
                writeBotTicketToBotFlock(flock, nextTicket);
                return { ok: true as const, ticket: nextTicket };
              }

              if (args.action === 'move') {
                const targetBoardId = normalizeBotBoardEntityId(args.targetBoardId);
                if (!targetBoardId) throw new Error('targetBoardId is required for move');
                if (targetBoardId === board.id) {
                  throw new Error('targetBoardId must be different from boardId');
                }
                const targetBoard = readBotBoardsFromBotFlock(flock)[targetBoardId];
                if (!targetBoard) throw new Error(`Target board not found: ${targetBoardId}`);
                const defaultTargetStatus =
                  targetBoard.statuses.find((s) => s.category === 'unstarted') ??
                  targetBoard.statuses[0]!;
                const nextStatusId = args.targetStatusId ?? defaultTargetStatus.id;
                if (!targetBoard.statuses.some((s) => s.id === nextStatusId)) {
                  throw new Error(`Unknown targetStatusId: ${nextStatusId}`);
                }
                if (
                  args.targetFolderId &&
                  !targetBoard.folders.some((f) => f.id === args.targetFolderId)
                ) {
                  throw new Error(`Unknown targetFolderId: ${args.targetFolderId}`);
                }
                // Strip moved ticket from old board sibling prerequisites and keep only target-board prerequisites.
                const targetBoardTicketIds = new Set(
                  Object.values(allTickets)
                    .filter((t) => t.boardId === targetBoardId)
                    .map((t) => t.id)
                );
                for (const sibling of Object.values(allTickets)) {
                  if (
                    sibling.id !== ticketId &&
                    sibling.boardId === board.id &&
                    sibling.prerequisiteIds.includes(ticketId)
                  ) {
                    writeBotTicketToBotFlock(flock, {
                      ...sibling,
                      prerequisiteIds: sibling.prerequisiteIds.filter((id) => id !== ticketId),
                      updatedAt: now,
                    });
                  }
                }
                const nextTicket: BotTicketDoc = {
                  ...current,
                  boardId: targetBoardId,
                  statusId: nextStatusId,
                  prerequisiteIds: current.prerequisiteIds.filter((id) =>
                    targetBoardTicketIds.has(id)
                  ),
                  ...(args.targetFolderId ? { folderId: args.targetFolderId } : {}),
                  updatedAt: now,
                };
                if (!args.targetFolderId) {
                  delete (nextTicket as { folderId?: string }).folderId;
                }
                writeBotTicketToBotFlock(flock, nextTicket);
                return { ok: true as const, ticket: nextTicket };
              }

              if (args.action === 'claim' || args.action === 'dispatch') {
                const canClaimPendingDispatch =
                  args.action === 'claim' &&
                  current.dispatchState === 'pending_child' &&
                  !current.sessionId;
                if (
                  (!canClaimPendingDispatch && current.dispatchState !== 'idle') ||
                  current.sessionId
                ) {
                  throw new Error(
                    `Ticket ${ticketId} is already ${current.dispatchState}${current.sessionId ? ` (${current.sessionId})` : ''}`
                  );
                }
                const blockedBy = findUnresolvedTicketBlockers(board, current, allTickets);
                if (blockedBy.length > 0) {
                  return {
                    ok: false as const,
                    error: `Ticket is blocked by unresolved prerequisites: ${blockedBy.join(', ')}`,
                    blockedBy,
                    ticket: current,
                  };
                }
                if (args.statusId && !board.statuses.some((s) => s.id === args.statusId)) {
                  throw new Error(`Unknown statusId: ${args.statusId}`);
                }
                if (args.folderId && !board.folders.some((f) => f.id === args.folderId)) {
                  throw new Error(`Unknown folderId: ${args.folderId}`);
                }
                const startedStatus = board.statuses.find((s) => s.category === 'started');
                const nextTicket: BotTicketDoc = {
                  ...current,
                  ...(args.statusId
                    ? { statusId: args.statusId }
                    : startedStatus
                      ? { statusId: startedStatus.id }
                      : {}),
                  ...(args.folderId ? { folderId: args.folderId } : {}),
                  ...(validatedClaimSessionId ? { sessionId: validatedClaimSessionId } : {}),
                  dispatchState: args.action === 'dispatch' ? 'pending_child' : 'claimed',
                  assignee: 'bot',
                  updatedAt: now,
                };
                if (args.clearFolder) {
                  delete (nextTicket as { folderId?: string }).folderId;
                }
                writeBotTicketToBotFlock(flock, nextTicket);
                return {
                  ok: true as const,
                  ticket: nextTicket,
                  ...(args.action === 'dispatch'
                    ? {
                        previousSnapshot: {
                          statusId: current.statusId,
                          assignee: current.assignee,
                          folderId: current.folderId,
                        },
                        agentSpawn: {
                          title: nextTicket.title,
                          prompt: args.prompt?.trim() || nextTicket.description || nextTicket.title,
                        },
                        nextStep: `Call lody_session_create with title "${nextTicket.title}" and pass the created sessionId to lody_bot_ticket(action="claim").`,
                      }
                    : {}),
                };
              }

              if (args.action === 'add_dependency') {
                const prerequisiteId = normalizeBotBoardEntityId(args.prerequisiteId);
                if (!prerequisiteId) throw new Error('prerequisiteId is required');
                const prereq = allTickets[prerequisiteId];
                if (!prereq || prereq.boardId !== board.id) {
                  throw new Error(`Prerequisite ticket not found in board: ${prerequisiteId}`);
                }
                if (wouldCreateTicketDependencyCycle(ticketId, prerequisiteId, allTickets)) {
                  throw new Error('Adding this dependency would create a cycle');
                }
                const nextTicket: BotTicketDoc = {
                  ...current,
                  prerequisiteIds: [...new Set([...current.prerequisiteIds, prerequisiteId])],
                  updatedAt: now,
                };
                writeBotTicketToBotFlock(flock, nextTicket);
                return { ok: true as const, ticket: nextTicket };
              }

              if (args.action === 'remove_dependency') {
                const prerequisiteId = normalizeBotBoardEntityId(args.prerequisiteId);
                if (!prerequisiteId) throw new Error('prerequisiteId is required');
                const nextTicket: BotTicketDoc = {
                  ...current,
                  prerequisiteIds: current.prerequisiteIds.filter((id) => id !== prerequisiteId),
                  updatedAt: now,
                };
                writeBotTicketToBotFlock(flock, nextTicket);
                return { ok: true as const, ticket: nextTicket };
              }

              if (args.statusId && !board.statuses.some((s) => s.id === args.statusId)) {
                throw new Error(`Unknown statusId: ${args.statusId}`);
              }
              if (args.folderId && !board.folders.some((f) => f.id === args.folderId)) {
                throw new Error(`Unknown folderId: ${args.folderId}`);
              }
              const nextUpdates = args.statusUpdate
                ? [args.statusUpdate, ...current.statusUpdates].slice(0, 20)
                : current.statusUpdates;
              const nextTicket: BotTicketDoc = {
                ...current,
                ...(args.title?.trim() ? { title: args.title.trim() } : {}),
                ...(args.description !== undefined ? { description: args.description.trim() } : {}),
                ...(args.statusId ? { statusId: args.statusId } : {}),
                ...(args.folderId ? { folderId: args.folderId } : {}),
                ...(args.assignee ? { assignee: args.assignee } : {}),
                statusUpdates: nextUpdates,
                updatedAt: now,
              };
              if (args.clearFolder) {
                delete (nextTicket as { folderId?: string }).folderId;
              }
              writeBotTicketToBotFlock(flock, nextTicket);
              return { ok: true as const, ticket: nextTicket };
            }
          );

          const wantsAtomicSpawn =
            args.action === 'dispatch' &&
            Boolean(dispatchChildSession) &&
            Boolean(
              args.machineId ||
              args.workContext ||
              args.agentRoleId ||
              args.agentConfigId ||
              args.prompt?.trim()
            );

          if (
            wantsAtomicSpawn &&
            result.ok &&
            'ticket' in result &&
            'previousSnapshot' in result &&
            result.previousSnapshot &&
            dispatchChildSession
          ) {
            const reservedTicket = result.ticket;
            const prevSnapshot = result.previousSnapshot;
            let spawned: TicketDispatchChildResult;
            try {
              spawned = await dispatchChildSession({
                title: reservedTicket.title,
                prompt: args.prompt?.trim() || reservedTicket.description || reservedTicket.title,
                ...(args.machineId ? { machineId: args.machineId } : {}),
                ...(args.agentConfigId ? { agentConfigId: args.agentConfigId } : {}),
                ...(args.agentRoleId ? { agentRoleId: args.agentRoleId } : {}),
                ...(args.modeId ? { modeId: args.modeId } : {}),
                ...(args.modelId ? { modelId: args.modelId } : {}),
                ...(args.workContext ? { workContext: args.workContext } : {}),
              });
            } catch (spawnError) {
              // Roll back ticket reservation so failed spawns never wedge tickets in pending_child.
              await withBotStateFlockWrite(
                context.daemon.manager.repo,
                context.workspaceId,
                botId,
                (flock) => {
                  const latest = readBotTicketsFromBotFlock(flock)[reservedTicket.id];
                  if (!latest || latest.dispatchState !== 'pending_child' || latest.sessionId) {
                    return;
                  }
                  const rolledBack: BotTicketDoc = {
                    ...latest,
                    statusId: prevSnapshot.statusId,
                    dispatchState: 'idle',
                    updatedAt: getServerNow(),
                  };
                  if (prevSnapshot.assignee) {
                    (rolledBack as { assignee?: 'human' | 'bot' }).assignee = prevSnapshot.assignee;
                  } else {
                    delete (rolledBack as { assignee?: 'human' | 'bot' }).assignee;
                  }
                  if (prevSnapshot.folderId) {
                    (rolledBack as { folderId?: string }).folderId = prevSnapshot.folderId;
                  } else {
                    delete (rolledBack as { folderId?: string }).folderId;
                  }
                  writeBotTicketToBotFlock(flock, rolledBack);
                }
              ).catch(() => {});
              throw spawnError;
            }

            const claimNow = getServerNow();
            const claimedTicket = await withBotStateFlockWrite(
              context.daemon.manager.repo,
              context.workspaceId,
              botId,
              (flock) => {
                const latest =
                  readBotTicketsFromBotFlock(flock)[reservedTicket.id] ?? reservedTicket;
                const nextTicket: BotTicketDoc = {
                  ...latest,
                  sessionId: spawned.sessionId,
                  dispatchState: 'claimed',
                  assignee: 'bot',
                  updatedAt: claimNow,
                };
                writeBotTicketToBotFlock(flock, nextTicket);
                const existingWorkItem = readBotWorkItemsFromBotFlock(flock)[spawned.sessionId];
                writeBotWorkItemToBotFlock(flock, {
                  id: spawned.sessionId,
                  title: reservedTicket.title,
                  stage: 'working',
                  origin: existingWorkItem?.origin ?? 'chat',
                  mode: 'delegated',
                  ...(reservedTicket.description
                    ? { summary: reservedTicket.description.slice(0, 240) }
                    : {}),
                  createdAt: existingWorkItem?.createdAt ?? claimNow,
                  updatedAt: claimNow,
                });
                return nextTicket;
              }
            );
            return jsonTextResult({
              ok: true,
              dispatched: true,
              ticket: claimedTicket,
              sessionId: spawned.sessionId,
              userTurnId: spawned.userTurnId,
              machineId: spawned.machineId,
            });
          }

          if (result.ok && 'previousSnapshot' in result) {
            const { previousSnapshot: _ignored, ...cleanResult } = result;
            return jsonTextResult(cleanResult);
          }
          return jsonTextResult(result);
        } catch (error) {
          return mcpErrorResult(error);
        }
      }
    );
  }

  if (isToolAllowed(BOT_PR_TOOL_NAME)) {
    registerSessionTool(
      BOT_PR_TOOL_NAME,
      {
        summary: 'Take over, watch, group stacks, review, merge, and maintain GitHub pull requests',
        title: 'Manage GitHub PRs',
        description:
          'Take over or stop watching external GitHub PRs (with stack grouping by stackId or base->head chain), view/list PRs, update title/body/base, comment (create/update/delete), submit reviews/approvals, merge, rerun workflow runs, add/remove labels, request reviewers, toggle draft, or close/reopen.',
        inputSchema: PrToolInputSchema,
        exemptFromHelp: true,
      },
      async (args) => {
        try {
          const context = await resolveBotToolContext({
            toolName: BOT_PR_TOOL_NAME,
            requireBotSession: true,
            resolveCallerBot: true,
          });
          const { botId } = requireOwnerBot(context, BOT_PR_TOOL_NAME);
          const now = getServerNow();

          if (args.action === 'list_watched') {
            const watched = Object.values(
              await readBotWatchedPrsFromRepo(
                context.daemon.manager.repo,
                context.workspaceId,
                botId
              )
            );
            return jsonTextResult({ ok: true, prs: watched });
          }
          if (args.action === 'stack') {
            const watched = Object.values(
              await readBotWatchedPrsFromRepo(
                context.daemon.manager.repo,
                context.workspaceId,
                botId
              )
            );
            return jsonTextResult({ ok: true, stacks: groupWatchedPrStacks(watched) });
          }

          if (args.action === 'list_fences') {
            const filterRepo = args.repo ? normalizeGitHubRepoFullName(args.repo) : undefined;
            const allFences = Object.values(
              await readBotAutoMergeFencesFromRepo(
                context.daemon.manager.repo,
                context.workspaceId,
                botId
              )
            );
            const fences = filterRepo
              ? allFences.filter(
                  (fence) => fence.repoFullName.toLowerCase() === filterRepo.toLowerCase()
                )
              : allFences;
            return jsonTextResult({ ok: true, fences });
          }

          if (args.action === 'propose_fence') {
            if (!args.repo) throw new Error('repo (owner/repo) is required for propose_fence');
            const cleanRepo = normalizeGitHubRepoFullName(args.repo);
            if (!cleanRepo) throw new Error(`Invalid GitHub repository slug: ${args.repo}`);
            const baseBranch = args.base?.trim() || 'main';
            const mergeMethod = args.mergeMethod ?? 'squash';
            const fenceId = `amf_${randomUUID().slice(0, 12)}`;
            const fenceDoc: BotAutoMergeFenceDoc = {
              v: 1,
              id: fenceId,
              botId,
              sourceSessionId: context.sessionId,
              repoFullName: cleanRepo,
              baseBranch,
              mergeMethod,
              requireChecksPass: true,
              ...(args.maxLineCount !== undefined ? { maxLineCount: args.maxLineCount } : {}),
              ...(args.reason?.trim() ? { reason: args.reason.trim() } : {}),
              status: 'pending',
              createdAt: now,
              updatedAt: now,
            };
            await upsertBotAutoMergeFenceInRepo(
              context.daemon.manager.repo,
              context.workspaceId,
              botId,
              fenceId,
              () => fenceDoc
            );
            const cardId = `fence_${fenceId}`;
            const budgetNote =
              fenceDoc.maxLineCount !== undefined ? ` (<= ${fenceDoc.maxLineCount} lines)` : '';
            const card = createAgentInboxCardDoc({
              id: cardId,
              forUserId: context.daemon.userId,
              botId,
              sourceSessionId: context.sessionId,
              kind: 'approval',
              title: `Approve auto-merge: ${cleanRepo}`,
              summary: `Allow ${mergeMethod} auto-merge into ${baseBranch}${budgetNote} when CI passes and there are no conflicts.`,
              ...(fenceDoc.reason ? { details: fenceDoc.reason } : {}),
              subjectRef: buildAutoMergeFenceSubjectRef(fenceId),
              isBlocking: false,
              urgency: 'important',
              createdAt: now,
            });
            await upsertBotInboxCardInRepo(
              context.daemon.manager.repo,
              context.workspaceId,
              context.daemon.userId,
              cardId,
              () => card
            );
            return jsonTextResult({
              ok: true,
              status: 'awaiting_owner_approval',
              fence: fenceDoc,
              cardId,
            });
          }

          if (args.action === 'revoke_fence') {
            const fenceId = normalizeBotAutoMergeFenceId(args.fenceId);
            if (!fenceId) throw new Error('fenceId is required for revoke_fence');
            const updated = await upsertBotAutoMergeFenceInRepo(
              context.daemon.manager.repo,
              context.workspaceId,
              botId,
              fenceId,
              (existing) => {
                if (!existing) throw new Error(`Auto-merge fence not found: ${fenceId}`);
                return {
                  ...existing,
                  status: 'revoked',
                  updatedAt: now,
                  revokedAt: now,
                };
              }
            );
            return jsonTextResult({ ok: true, fence: updated });
          }

          const coord = args.prUrl
            ? parseGitHubPrCoordinate(args.prUrl)
            : args.repo && args.prNumber
              ? parseGitHubPrCoordinate({ repo: args.repo, prNumber: args.prNumber })
              : null;

          if (args.action === 'stop_watching') {
            if (!coord) throw new Error('prUrl or (repo + prNumber) is required');
            const key = buildWatchedPrKey(coord.repoFullName, coord.prNumber);
            const removed = await deleteBotWatchedPrInRepo(
              context.daemon.manager.repo,
              context.workspaceId,
              botId,
              key
            );
            return jsonTextResult({ ok: true, key, removed });
          }

          if (args.action === 'pause_watch' || args.action === 'resume_watch') {
            if (!coord) throw new Error('prUrl or (repo + prNumber) is required');
            const key = buildWatchedPrKey(coord.repoFullName, coord.prNumber);
            const updated = await upsertBotWatchedPrInRepo(
              context.daemon.manager.repo,
              context.workspaceId,
              botId,
              key,
              (existing) => {
                if (!existing) {
                  throw new Error(`Watched PR not found: ${key}`);
                }
                const baseGuard = existing.watchGuard ?? createDefaultBotPrWatchGuard();
                const isPause = args.action === 'pause_watch';
                const nextGuard = createDefaultBotPrWatchGuard({
                  ...baseGuard,
                  ...(args.botCommentPolicy
                    ? { botCommentPolicy: args.botCommentPolicy as BotPrCommentPolicy }
                    : {}),
                  ...(args.botAllowlist !== undefined ? { botAllowlist: args.botAllowlist } : {}),
                  ...(args.maxCiConflictCycles !== undefined
                    ? { maxCiConflictCycles: args.maxCiConflictCycles }
                    : {}),
                  ...(args.maxCommentWakes !== undefined
                    ? { maxCommentWakes: args.maxCommentWakes }
                    : {}),
                  ...(args.awaitingPush !== undefined ? { awaitingPush: args.awaitingPush } : {}),
                  enabled: !isPause,
                  ...(isPause
                    ? { pausedReason: 'manual' as const, pausedAt: now }
                    : {
                        ciConflictCyclesUsed: 0,
                        commentWakesUsed: 0,
                        pausedReason: undefined,
                        pausedAt: undefined,
                      }),
                });
                return {
                  ...existing,
                  watchGuard: nextGuard,
                  updatedAt: now,
                };
              }
            );
            return jsonTextResult({ ok: true, watchedPr: updated });
          }

          const resolveWorkspaceCredential = context.daemon.botTriggers
            ? (repoFullName: string) =>
                context.daemon.botTriggers!.resolveCredential('github', repoFullName)
            : undefined;

          if (args.action === 'list') {
            if (!args.repo) throw new Error('repo (owner/repo) is required for list');
            const cleanRepo = normalizeGitHubRepoFullName(args.repo);
            if (!cleanRepo) throw new Error(`Invalid GitHub repository slug: ${args.repo}`);
            const token = await resolveBotGitHubToken({
              repoFullName: cleanRepo,
              resolveWorkspaceCredential,
            });
            const prs = await botListRepoPrs(token, cleanRepo, args.state ?? 'open');
            return jsonTextResult({ ok: true, prs });
          }

          if (args.action === 'rerun_workflow') {
            const cleanRepo =
              coord?.repoFullName ?? (args.repo ? normalizeGitHubRepoFullName(args.repo) : null);
            if (!cleanRepo) {
              throw new Error('valid repo (owner/repo) or prUrl is required for rerun_workflow');
            }
            if (!args.runId) throw new Error('runId is required for rerun_workflow');
            const rerunToken = await resolveBotGitHubToken({
              repoFullName: cleanRepo,
              resolveWorkspaceCredential,
            });
            await botRerunWorkflow(rerunToken, cleanRepo, args.runId, Boolean(args.failedOnly));
            return jsonTextResult({
              ok: true,
              repo: cleanRepo,
              runId: args.runId,
              failedOnly: Boolean(args.failedOnly),
            });
          }

          if (args.action === 'update_comment' || args.action === 'delete_comment') {
            const cleanRepo =
              coord?.repoFullName ?? (args.repo ? normalizeGitHubRepoFullName(args.repo) : null);
            if (!cleanRepo) {
              throw new Error(`valid repo (owner/repo) or prUrl is required for ${args.action}`);
            }
            if (!args.commentId) throw new Error(`commentId is required for ${args.action}`);
            const commentToken = await resolveBotGitHubToken({
              repoFullName: cleanRepo,
              resolveWorkspaceCredential,
            });
            if (args.action === 'update_comment') {
              if (!args.body?.trim()) throw new Error('body is required for update_comment');
              const result = await botUpdatePrComment(
                commentToken,
                cleanRepo,
                args.commentId,
                args.body
              );
              return jsonTextResult({ ok: true, result });
            }
            await botDeletePrComment(commentToken, cleanRepo, args.commentId);
            return jsonTextResult({ ok: true, commentId: args.commentId, deleted: true });
          }

          if (!coord) throw new Error('prUrl or (repo + prNumber) is required');
          const token = await resolveBotGitHubToken({
            repoFullName: coord.repoFullName,
            resolveWorkspaceCredential,
          });
          const key = buildWatchedPrKey(coord.repoFullName, coord.prNumber);

          if (args.action === 'take_over') {
            const details = await botFetchPrDetails(token, coord.repoFullName, coord.prNumber);
            const doc: BotWatchedPrDoc = await upsertBotWatchedPrInRepo(
              context.daemon.manager.repo,
              context.workspaceId,
              botId,
              key,
              (existing) => {
                const baseGuard = existing?.watchGuard ?? createDefaultBotPrWatchGuard();
                const watchGuard = createDefaultBotPrWatchGuard({
                  ...baseGuard,
                  ...(args.botCommentPolicy
                    ? { botCommentPolicy: args.botCommentPolicy as BotPrCommentPolicy }
                    : {}),
                  ...(args.botAllowlist !== undefined ? { botAllowlist: args.botAllowlist } : {}),
                  ...(args.maxCiConflictCycles !== undefined
                    ? { maxCiConflictCycles: args.maxCiConflictCycles }
                    : {}),
                  ...(args.maxCommentWakes !== undefined
                    ? { maxCommentWakes: args.maxCommentWakes }
                    : {}),
                  ...(args.awaitingPush !== undefined ? { awaitingPush: args.awaitingPush } : {}),
                });
                return {
                  v: 1,
                  key,
                  botId,
                  sourceSessionId: context.sessionId,
                  repoFullName: coord.repoFullName,
                  prNumber: coord.prNumber,
                  url: details.htmlUrl || coord.url,
                  status: deriveWatchedPrStatus(details),
                  ...(details.title ? { title: details.title } : {}),
                  ...(details.headRef ? { headRef: details.headRef } : {}),
                  ...(details.baseRef ? { baseRef: details.baseRef } : {}),
                  ...(details.headSha ? { headSha: details.headSha } : {}),
                  ...((args.stackId ?? existing?.stackId)
                    ? { stackId: args.stackId ?? existing?.stackId }
                    : {}),
                  watchGuard,
                  watchedAt: existing?.watchedAt ?? now,
                  updatedAt: now,
                };
              }
            );
            return jsonTextResult({ ok: true, watchedPr: doc, details });
          }
          if (args.action === 'view') {
            const details = await botFetchPrDetails(token, coord.repoFullName, coord.prNumber);
            return jsonTextResult({ ok: true, details });
          }
          if (args.action === 'update') {
            const patch: { title?: string; body?: string; base?: string } = {};
            if (args.title !== undefined) patch.title = args.title;
            if (args.body !== undefined) patch.body = args.body;
            if (args.base !== undefined) patch.base = args.base;
            if (Object.keys(patch).length === 0) {
              throw new Error('Provide at least one of title, body, or base');
            }
            const result = await botUpdatePr(token, coord.repoFullName, coord.prNumber, patch);
            return jsonTextResult({ ok: true, result });
          }
          if (args.action === 'comment') {
            if (!args.body?.trim()) throw new Error('body is required for comment');
            const result = await botCommentOnPr(
              token,
              coord.repoFullName,
              coord.prNumber,
              args.body
            );
            return jsonTextResult({ ok: true, result });
          }
          if (args.action === 'review') {
            const event = args.reviewEvent ?? 'COMMENT';
            if ((event === 'REQUEST_CHANGES' || event === 'COMMENT') && !args.body?.trim()) {
              throw new Error(`body is required when reviewEvent is ${event}`);
            }
            const result = await botSubmitPrReview(token, coord.repoFullName, coord.prNumber, {
              event,
              ...(args.body !== undefined ? { body: args.body } : {}),
              ...(args.expectedHeadSha ? { commitId: args.expectedHeadSha } : {}),
            });
            return jsonTextResult({ ok: true, result });
          }
          if (args.action === 'merge' || args.action === 'propose_merge') {
            const details = await botFetchPrDetails(token, coord.repoFullName, coord.prNumber);
            if (details.merged) {
              return jsonTextResult({
                ok: true,
                status: 'already_merged',
                url: details.htmlUrl || coord.url,
              });
            }
            if (details.state !== 'open') {
              throw new Error(
                `Pull request #${coord.prNumber} is ${details.state} and cannot be merged`
              );
            }
            if (details.draft) {
              throw new Error(
                `Pull request #${coord.prNumber} is still a draft; mark it ready for review first`
              );
            }
            if (details.mergeable === false || details.mergeableState === 'dirty') {
              throw new Error(
                `Pull request #${coord.prNumber} has merge conflicts; resolve conflicts before merging`
              );
            }
            const headSha = details.headSha?.trim();
            const baseRef = details.baseRef?.trim();
            if (!headSha || !baseRef) {
              throw new Error(
                'Could not determine pull request head SHA or base branch from GitHub'
              );
            }
            if (args.expectedHeadSha && args.expectedHeadSha.trim() !== headSha) {
              throw new Error(
                `Pull request head changed (expected ${args.expectedHeadSha.trim().slice(0, 7)}, live ${headSha.slice(0, 7)})`
              );
            }
            const mergeMethod = args.mergeMethod ?? 'squash';
            const prUrl = details.htmlUrl || coord.url;
            const domainCards = new BotDomainCardService({
              workspaceId: context.workspaceId,
              machineId: context.daemon.machineId,
              userId: context.daemon.userId,
              manager: context.daemon.manager,
              logger: getLogger('bot-pr-merge-gate'),
            });
            const lineCount =
              typeof details.additions === 'number' && typeof details.deletions === 'number'
                ? details.additions + details.deletions
                : undefined;
            const checksPassed = details.mergeable === true && details.mergeableState === 'clean';
            const savedFences = Object.values(
              await readBotAutoMergeFencesFromRepo(
                context.daemon.manager.repo,
                context.workspaceId,
                botId
              )
            );
            const matchedFence = matchApprovedAutoMergeFence(savedFences, {
              repoFullName: coord.repoFullName,
              baseBranch: baseRef,
              mergeMethod,
              checksPassed,
              ...(lineCount !== undefined ? { lineCount } : {}),
            });
            const mustRequireFence =
              args.requireFence === true || readSessionBotContextKind(context.meta) !== 'chat';
            if (args.action === 'propose_merge' || (mustRequireFence && !matchedFence)) {
              const card = await domainCards.proposePrMergeCard({
                sessionId: context.sessionId,
                botId,
                prUrl,
                title: args.title?.trim() || `Merge ${coord.repoFullName} #${coord.prNumber}`,
                summary:
                  args.body?.trim() ||
                  (mustRequireFence && !checksPassed
                    ? `CI checks are not green yet; approve a ${mergeMethod} merge into ${baseRef} at ${headSha.slice(0, 7)} once ready.`
                    : `Approve a ${mergeMethod} merge into ${baseRef} at ${headSha.slice(0, 7)}.`),
                headSha,
                base: baseRef,
                mergeMethod,
                ...(lineCount !== undefined ? { lineCount } : {}),
              });
              return jsonTextResult({
                ok: true,
                status: 'awaiting_human_merge',
                ...(mustRequireFence ? { fenceRequired: true, checksPassed } : {}),
                cardId: card.id,
                headSha,
                base: baseRef,
                mergeMethod,
                prUrl,
              });
            }
            const merged = await botMergePr(token, coord.repoFullName, coord.prNumber, {
              method: mergeMethod,
              sha: headSha,
              ...(args.commitTitle ? { commitTitle: args.commitTitle } : {}),
              ...(args.commitMessage ? { commitMessage: args.commitMessage } : {}),
            });
            const mergedSha = merged.merged ? merged.sha || headSha : headSha;
            if (merged.merged) {
              await domainCards.syncPrObservations({
                sessionId: context.sessionId,
                botId,
                observations: [
                  {
                    url: prUrl,
                    status: 'merged',
                    headSha: mergedSha,
                    mergeState: null,
                  },
                ],
              });
            }
            return jsonTextResult({
              ok: true,
              status: merged.merged ? 'merged' : 'queued',
              ...(matchedFence ? { mergedByFence: matchedFence.id } : {}),
              sha: mergedSha,
              message: merged.message,
              base: baseRef,
              mergeMethod,
              prUrl,
            });
          }
          if (args.action === 'add_labels') {
            if (!args.labels?.length) throw new Error('labels is required');
            const result = await botAddPrLabels(
              token,
              coord.repoFullName,
              coord.prNumber,
              args.labels
            );
            return jsonTextResult({ ok: true, result });
          }
          if (args.action === 'remove_labels') {
            if (!args.labels?.length) throw new Error('labels is required');
            for (const label of args.labels) {
              await botRemovePrLabel(token, coord.repoFullName, coord.prNumber, label);
            }
            return jsonTextResult({ ok: true, removed: args.labels });
          }
          if (args.action === 'request_reviewers') {
            if (!args.reviewers?.length) throw new Error('reviewers is required');
            const result = await botRequestPrReviewers(
              token,
              coord.repoFullName,
              coord.prNumber,
              args.reviewers
            );
            return jsonTextResult({ ok: true, result });
          }
          if (args.action === 'set_draft') {
            if (args.draft === undefined) throw new Error('draft boolean is required');
            await botSetPrDraft(token, coord.repoFullName, coord.prNumber, args.draft);
            await upsertBotWatchedPrInRepo(
              context.daemon.manager.repo,
              context.workspaceId,
              botId,
              key,
              (latest) => {
                if (!latest) return null;
                return {
                  ...latest,
                  status: args.draft ? 'draft' : 'open',
                  updatedAt: now,
                };
              }
            );
            return jsonTextResult({ ok: true, draft: args.draft });
          }
          const state = args.action === 'close' ? 'closed' : 'open';
          const result = await botSetPrState(token, coord.repoFullName, coord.prNumber, state);
          await upsertBotWatchedPrInRepo(
            context.daemon.manager.repo,
            context.workspaceId,
            botId,
            key,
            (latest) => {
              if (!latest) return null;
              return {
                ...latest,
                status: deriveWatchedPrStatus(result),
                updatedAt: now,
              };
            }
          );
          return jsonTextResult({ ok: true, result });
        } catch (error) {
          return mcpErrorResult(error);
        }
      }
    );
  }
}
