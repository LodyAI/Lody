import { randomUUID } from 'node:crypto';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  BOT_PROMISE_MAX_RESCHEDULES,
  buildWatchedPrKey,
  closeBotPromise,
  createBotChildWatchDoc,
  createBotPromiseDoc,
  createDefaultBoardStatuses,
  findUnresolvedTicketBlockers,
  getServerNow,
  getSessionRoomId,
  groupWatchedPrStacks,
  normalizeBotBoardEntityId,
  normalizeBotPromiseId,
  parseGitHubPrCoordinate,
  readSessionBotId,
  rescheduleBotPromise,
  wouldCreateTicketDependencyCycle,
  type BotBoardDoc,
  type BotBoardStatusCategory,
  type BotId,
  type BotTicketDoc,
  type BotWatchedPrDoc,
  type SessionId,
  type SessionMeta,
  type VerifiedWorkspaceBot,
  type WorkspaceId,
} from '@lody/shared';
import { resolveSessionLinkId } from '@lody/shared/session-link';
import {
  deleteBotBoardInRepo,
  deleteBotChildWatchInRepo,
  deleteBotTicketInRepo,
  deleteBotWatchedPrInRepo,
  readBotBoardsFromRepo,
  readBotChildWatchesFromRepo,
  readBotPromisesFromRepo,
  readBotTicketsFromRepo,
  readBotWatchedPrsFromRepo,
  upsertBotBoardInRepo,
  upsertBotChildWatchInRepo,
  upsertBotPromiseInRepo,
  upsertBotTicketInRepo,
  upsertBotWatchedPrInRepo,
} from '@/bot/bot-catalog';
import {
  botAddPrLabels,
  botCommentOnPr,
  botFetchPrDetails,
  botListRepoPrs,
  botRemovePrLabel,
  botRequestPrReviewers,
  botSetPrDraft,
  botSetPrState,
  botUpdatePr,
  deriveWatchedPrStatus,
  resolveBotGitHubToken,
} from '@/bot/bot-pr-actions';
import {
  BOT_BOARD_TOOL_NAME,
  BOT_PR_TOOL_NAME,
  BOT_PROMISE_TOOL_NAME,
  BOT_TICKET_TOOL_NAME,
  BOT_WATCH_CHILD_TOOL_NAME,
} from '@/bot/bot-tools-policy';
import { getAliveDocMeta } from '@/lib/loro/repo-existence';
import type { DaemonWorkspace } from '@/lib/session-command-environment';
import type { createSessionToolRegistrar } from './session-tool-router';

interface ResolvedBotContext {
  readonly daemon: DaemonWorkspace;
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
  readonly meta: SessionMeta;
  readonly callerUserId: string | undefined;
  readonly callerBot: VerifiedWorkspaceBot | null;
}

export interface RegisterBotWorkflowToolsDeps {
  readonly registerSessionTool: ReturnType<typeof createSessionToolRegistrar>;
  readonly isToolAllowed: (toolName: string) => boolean;
  readonly resolveBotToolContext: (options: {
    toolName?: string;
    requireBotSession?: boolean;
    resolveCallerBot?: boolean;
  }) => Promise<ResolvedBotContext>;
  readonly jsonTextResult: (payload: unknown) => CallToolResult;
  readonly mcpErrorResult: (error: unknown) => CallToolResult;
}

const WatchChildInputSchema = z
  .object({
    action: z
      .enum(['watch', 'cancel', 'list'])
      .describe('"watch" arms a durable one-shot wake; "cancel" disarms; "list" shows watches.'),
    childSessionId: z
      .string()
      .trim()
      .min(1)
      .max(240)
      .optional()
      .describe('Target child sessionId or lody://session/<id> URI.'),
    notifyOnResponse: z
      .boolean()
      .optional()
      .describe(
        'When true (default), wake this Bot once when the child completes, fails, or blocks.'
      ),
    note: z
      .string()
      .trim()
      .max(500)
      .optional()
      .describe('Optional note included in the wake prompt.'),
  })
  .strict();

const PromiseInputSchema = z
  .object({
    action: z
      .enum(['list', 'create', 'reschedule', 'fulfill', 'cancel'])
      .describe(
        'Manage due-time conversational commitments (max 3 reschedules; auto-unconfirmed after 7d overdue).'
      ),
    promiseId: z.string().trim().min(1).max(128).optional(),
    status: z.enum(['pending', 'delivered', 'withdrawn', 'unconfirmed', 'all']).optional(),
    outcome: z.string().trim().min(1).max(500).optional(),
    replyTo: z.string().trim().max(200).optional(),
    dueAt: z
      .union([z.string(), z.number()])
      .optional()
      .describe('Future ISO-8601 timestamp or epoch ms.'),
    note: z.string().trim().max(1000).optional(),
  })
  .strict();

const BoardInputSchema = z
  .object({
    action: z.enum([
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
    ]),
    boardId: z.string().trim().min(1).max(128).optional(),
    name: z.string().trim().min(1).max(120).optional(),
    statusId: z.string().trim().min(1).max(128).optional(),
    moveTicketsToStatus: z.string().trim().min(1).max(128).optional(),
    folderId: z.string().trim().min(1).max(128).optional(),
    label: z.string().trim().min(1).max(80).optional(),
    category: z.enum(['unstarted', 'started', 'completed']).optional(),
    icon: z.string().trim().max(32).optional(),
    clearIcon: z.boolean().optional(),
    order: z.array(z.string().trim().min(1).max(128)).max(64).optional(),
  })
  .strict();

const TicketInputSchema = z
  .object({
    action: z.enum([
      'list',
      'get',
      'create',
      'update',
      'delete',
      'claim',
      'dispatch',
      'add_dependency',
      'remove_dependency',
    ]),
    boardId: z.string().trim().min(1).max(128),
    ticketId: z.string().trim().min(1).max(128).optional(),
    prerequisiteId: z.string().trim().min(1).max(128).optional(),
    title: z.string().trim().min(1).max(160).optional(),
    description: z.string().max(8000).optional(),
    statusUpdate: z.string().trim().max(1000).optional(),
    statusId: z.string().trim().min(1).max(128).optional(),
    folderId: z.string().trim().min(1).max(128).optional(),
    clearFolder: z.boolean().optional(),
    assignee: z.enum(['human', 'bot']).optional(),
    sessionId: z.string().trim().min(1).max(240).optional(),
  })
  .strict();

const PrToolInputSchema = z
  .object({
    action: z.enum([
      'take_over',
      'stop_watching',
      'list_watched',
      'stack',
      'view',
      'list',
      'update',
      'comment',
      'add_labels',
      'remove_labels',
      'request_reviewers',
      'set_draft',
      'close',
      'reopen',
    ]),
    prUrl: z.string().trim().min(1).max(500).optional(),
    repo: z.string().trim().min(1).max(200).optional(),
    prNumber: z.number().int().positive().optional(),
    stackId: z.string().trim().min(1).max(128).optional(),
    state: z.enum(['open', 'closed', 'all']).optional(),
    title: z.string().trim().min(1).max(200).optional(),
    body: z.string().max(16000).optional(),
    base: z.string().trim().min(1).max(200).optional(),
    labels: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
    reviewers: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
    draft: z.boolean().optional(),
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
    jsonTextResult,
    mcpErrorResult,
  } = deps;

  if (isToolAllowed(BOT_WATCH_CHILD_TOOL_NAME)) {
    registerSessionTool(
      BOT_WATCH_CHILD_TOOL_NAME,
      {
        summary: 'Subscribe to a one-shot wake when a child conversation settles or blocks',
        title: 'Watch child session',
        description:
          'Arm a durable one-shot wake (`notifyOnResponse`) for a child session so this Bot wakes once when the child completes, fails, or blocks awaiting the user (even if sleeping). Actions: watch, cancel, list.',
        inputSchema: WatchChildInputSchema,
        exemptFromHelp: true,
      },
      async (args) => {
        try {
          const context = await resolveBotToolContext({
            toolName: BOT_WATCH_CHILD_TOOL_NAME,
            requireBotSession: true,
            resolveCallerBot: true,
          });
          const { botId, ownerUserId } = requireOwnerBot(context, BOT_WATCH_CHILD_TOOL_NAME);
          if (args.action === 'list') {
            const watches = await readBotChildWatchesFromRepo(
              context.daemon.manager.repo,
              context.workspaceId,
              botId
            );
            return jsonTextResult({ ok: true, watches: Object.values(watches) });
          }
          if (!args.childSessionId) throw new Error('childSessionId is required');
          const childSessionId = resolveSessionLinkId(
            args.childSessionId,
            context.workspaceId
          ) as SessionId;
          if (args.action === 'cancel') {
            const removed = await deleteBotChildWatchInRepo(
              context.daemon.manager.repo,
              context.workspaceId,
              botId,
              childSessionId
            );
            return jsonTextResult({ ok: true, childSessionId, cancelled: removed });
          }
          const childMeta = await getAliveDocMeta<SessionMeta>(
            context.daemon.manager,
            getSessionRoomId(childSessionId)
          ).catch(() => undefined);
          if (!childMeta) throw new Error(`Child session not found: ${childSessionId}`);
          const alreadySettled =
            childMeta.status?.type === 'idle' &&
            Boolean(childMeta.lastHandledUserMsgId) &&
            childMeta.lastHandledUserMsgId === childMeta.latestUserMsgId;
          const watch = await upsertBotChildWatchInRepo(
            context.daemon.manager.repo,
            context.workspaceId,
            botId,
            childSessionId,
            () =>
              createBotChildWatchDoc({
                childSessionId,
                parentSessionId: context.sessionId,
                botId,
                ownerUserId,
                notifyOnResponse: args.notifyOnResponse,
                note: args.note,
                now: getServerNow(),
              })
          );
          return jsonTextResult({
            ok: true,
            watch,
            alreadySettled,
          });
        } catch (error) {
          return mcpErrorResult(error);
        }
      }
    );
  }

  if (isToolAllowed(BOT_PROMISE_TOOL_NAME)) {
    registerSessionTool(
      BOT_PROMISE_TOOL_NAME,
      {
        summary: 'Track due-time commitments with overdue reminders and 7-day auto-expiry',
        title: 'Manage Bot promises',
        description: `Create, list, reschedule (max ${BOT_PROMISE_MAX_RESCHEDULES}), fulfill, or cancel conversational promises. Wakes the Bot at dueAt, reminds daily while overdue, and auto-closes as unconfirmed after 7 days overdue.`,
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
              () =>
                createBotPromiseDoc({
                  id: promiseId,
                  botId,
                  ownerUserId,
                  sourceSessionId: context.sessionId,
                  outcome: args.outcome!,
                  replyTo: args.replyTo,
                  dueAt,
                  note: args.note,
                  now,
                })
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
                return rescheduleBotPromise(existing, dueAt, now, args.note);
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
            const board: BotBoardDoc = await upsertBotBoardInRepo(
              context.daemon.manager.repo,
              context.workspaceId,
              botId,
              boardId,
              () => ({
                v: 1,
                id: boardId,
                botId,
                name: args.name!.trim(),
                statuses: createDefaultBoardStatuses(),
                folders: [],
                createdAt: now,
                updatedAt: now,
              })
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
          if (args.action === 'delete') {
            const tickets = await readBotTicketsFromRepo(
              context.daemon.manager.repo,
              context.workspaceId,
              botId
            );
            for (const t of Object.values(tickets)) {
              if (t.boardId === boardId) {
                await deleteBotTicketInRepo(
                  context.daemon.manager.repo,
                  context.workspaceId,
                  botId,
                  t.id
                );
              }
            }
            const deleted = await deleteBotBoardInRepo(
              context.daemon.manager.repo,
              context.workspaceId,
              botId,
              boardId
            );
            return jsonTextResult({ ok: true, boardId, deleted });
          }
          const board = await upsertBotBoardInRepo(
            context.daemon.manager.repo,
            context.workspaceId,
            botId,
            boardId,
            (existing) => {
              if (!existing) throw new Error(`Board not found: ${boardId}`);
              switch (args.action) {
                case 'update':
                  return {
                    ...existing,
                    name: args.name?.trim() || existing.name,
                    updatedAt: now,
                  };
                case 'add_status': {
                  if (!args.label?.trim()) throw new Error('label is required');
                  const id =
                    normalizeBotBoardEntityId(args.statusId) ?? `st_${randomUUID().slice(0, 8)}`;
                  const category: BotBoardStatusCategory = args.category ?? 'unstarted';
                  return {
                    ...existing,
                    statuses: [...existing.statuses, { id, label: args.label.trim(), category }],
                    updatedAt: now,
                  };
                }
                case 'update_status': {
                  if (!args.statusId) throw new Error('statusId is required');
                  return {
                    ...existing,
                    statuses: existing.statuses.map((s) =>
                      s.id === args.statusId
                        ? {
                            ...s,
                            label: args.label?.trim() || s.label,
                            category: args.category ?? s.category,
                          }
                        : s
                    ),
                    updatedAt: now,
                  };
                }
                case 'delete_status': {
                  if (!args.statusId) throw new Error('statusId is required');
                  const nextStatuses = existing.statuses.filter((s) => s.id !== args.statusId);
                  if (nextStatuses.length === 0) throw new Error('Cannot delete the last status');
                  return { ...existing, statuses: nextStatuses, updatedAt: now };
                }
                case 'reorder_statuses': {
                  if (!args.order?.length) throw new Error('order is required');
                  const byId = new Map(existing.statuses.map((s) => [s.id, s]));
                  if (args.order.length !== existing.statuses.length) {
                    throw new Error('order must contain every status id');
                  }
                  return {
                    ...existing,
                    statuses: args.order.map((id) => {
                      const found = byId.get(id);
                      if (!found) throw new Error(`Unknown status id: ${id}`);
                      return found;
                    }),
                    updatedAt: now,
                  };
                }
                case 'add_folder': {
                  if (!args.label?.trim()) throw new Error('label is required');
                  const id =
                    normalizeBotBoardEntityId(args.folderId) ?? `fld_${randomUUID().slice(0, 8)}`;
                  return {
                    ...existing,
                    folders: [
                      ...existing.folders,
                      { id, label: args.label.trim(), ...(args.icon ? { icon: args.icon } : {}) },
                    ],
                    updatedAt: now,
                  };
                }
                case 'update_folder': {
                  if (!args.folderId) throw new Error('folderId is required');
                  return {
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
                }
                case 'delete_folder': {
                  if (!args.folderId) throw new Error('folderId is required');
                  return {
                    ...existing,
                    folders: existing.folders.filter((f) => f.id !== args.folderId),
                    updatedAt: now,
                  };
                }
                case 'reorder_folders': {
                  if (!args.order?.length) throw new Error('order is required');
                  const byId = new Map(existing.folders.map((f) => [f.id, f]));
                  if (args.order.length !== existing.folders.length) {
                    throw new Error('order must contain every folder id');
                  }
                  return {
                    ...existing,
                    folders: args.order.map((id) => {
                      const found = byId.get(id);
                      if (!found) throw new Error(`Unknown folder id: ${id}`);
                      return found;
                    }),
                    updatedAt: now,
                  };
                }
                default:
                  throw new Error(`Unsupported board action: ${String(args.action)}`);
              }
            }
          );
          if (args.action === 'delete_status' && args.statusId && args.moveTicketsToStatus) {
            const tickets = await readBotTicketsFromRepo(
              context.daemon.manager.repo,
              context.workspaceId,
              botId
            );
            for (const ticket of Object.values(tickets)) {
              if (ticket.boardId === boardId && ticket.statusId === args.statusId) {
                await upsertBotTicketInRepo(
                  context.daemon.manager.repo,
                  context.workspaceId,
                  botId,
                  ticket.id,
                  (latest) => ({
                    ...(latest ?? ticket),
                    statusId: args.moveTicketsToStatus!,
                    updatedAt: now,
                  })
                );
              }
            }
          }
          return jsonTextResult({ ok: true, board });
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
          'Create, update, list, claim, dispatch, or manage prerequisite dependencies on tickets within a Bot task board. Claim and dispatch refuse tickets with unresolved prerequisite blockers.',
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
          const boards = await readBotBoardsFromRepo(
            context.daemon.manager.repo,
            context.workspaceId,
            botId
          );
          const board = boards[args.boardId];
          if (!board) throw new Error(`Board not found: ${args.boardId}`);
          const allTickets = await readBotTicketsFromRepo(
            context.daemon.manager.repo,
            context.workspaceId,
            botId
          );

          if (args.action === 'list') {
            return jsonTextResult({
              ok: true,
              tickets: Object.values(allTickets).filter((t) => t.boardId === board.id),
            });
          }
          if (args.action === 'create') {
            if (!args.title?.trim()) throw new Error('title is required for create');
            const defaultStatus =
              board.statuses.find((s) => s.category === 'unstarted') ?? board.statuses[0]!;
            const statusId = args.statusId ?? defaultStatus.id;
            if (!board.statuses.some((s) => s.id === statusId)) {
              throw new Error(`Unknown statusId: ${statusId}`);
            }
            const ticketId =
              normalizeBotBoardEntityId(args.ticketId) ?? `tkt_${randomUUID().slice(0, 12)}`;
            const ticket: BotTicketDoc = await upsertBotTicketInRepo(
              context.daemon.manager.repo,
              context.workspaceId,
              botId,
              ticketId,
              () => ({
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
              })
            );
            return jsonTextResult({ ok: true, ticket });
          }
          const ticketId = normalizeBotBoardEntityId(args.ticketId);
          if (!ticketId) throw new Error('ticketId is required');
          const current = allTickets[ticketId];
          if (!current || current.boardId !== board.id) {
            throw new Error(`Ticket not found: ${ticketId}`);
          }
          if (args.action === 'get') {
            const blockedBy = findUnresolvedTicketBlockers(board, current, allTickets);
            return jsonTextResult({ ok: true, ticket: current, blockedBy });
          }
          if (args.action === 'delete') {
            const deleted = await deleteBotTicketInRepo(
              context.daemon.manager.repo,
              context.workspaceId,
              botId,
              ticketId
            );
            return jsonTextResult({ ok: true, ticketId, deleted });
          }
          if (args.action === 'claim' || args.action === 'dispatch') {
            const blockedBy = findUnresolvedTicketBlockers(board, current, allTickets);
            if (blockedBy.length > 0) {
              return jsonTextResult({
                ok: false,
                error: `Ticket is blocked by unresolved prerequisites: ${blockedBy.join(', ')}`,
                blockedBy,
                ticket: current,
              });
            }
            const resolvedSessionId =
              args.action === 'claim'
                ? ((args.sessionId
                    ? resolveSessionLinkId(args.sessionId, context.workspaceId)
                    : context.sessionId) as SessionId)
                : undefined;
            const startedStatus = board.statuses.find((s) => s.category === 'started');
            const ticket = await upsertBotTicketInRepo(
              context.daemon.manager.repo,
              context.workspaceId,
              botId,
              ticketId,
              (latest) => {
                const base = latest ?? current;
                return {
                  ...base,
                  ...(args.statusId
                    ? { statusId: args.statusId }
                    : startedStatus
                      ? { statusId: startedStatus.id }
                      : {}),
                  ...(args.clearFolder
                    ? { folderId: undefined }
                    : args.folderId
                      ? { folderId: args.folderId }
                      : {}),
                  ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
                  dispatchState: args.action === 'dispatch' ? 'pending_child' : 'claimed',
                  assignee: 'bot',
                  updatedAt: now,
                };
              }
            );
            return jsonTextResult({
              ok: true,
              ticket,
              ...(args.action === 'dispatch'
                ? {
                    nextStep: `Call lody_session_create with title "${ticket.title}" and pass the created sessionId to lody_bot_ticket(action="claim").`,
                  }
                : {}),
            });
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
            const ticket = await upsertBotTicketInRepo(
              context.daemon.manager.repo,
              context.workspaceId,
              botId,
              ticketId,
              (latest) => {
                const base = latest ?? current;
                return {
                  ...base,
                  prerequisiteIds: [...new Set([...base.prerequisiteIds, prerequisiteId])],
                  updatedAt: now,
                };
              }
            );
            return jsonTextResult({ ok: true, ticket });
          }
          if (args.action === 'remove_dependency') {
            const prerequisiteId = normalizeBotBoardEntityId(args.prerequisiteId);
            if (!prerequisiteId) throw new Error('prerequisiteId is required');
            const ticket = await upsertBotTicketInRepo(
              context.daemon.manager.repo,
              context.workspaceId,
              botId,
              ticketId,
              (latest) => {
                const base = latest ?? current;
                return {
                  ...base,
                  prerequisiteIds: base.prerequisiteIds.filter((id) => id !== prerequisiteId),
                  updatedAt: now,
                };
              }
            );
            return jsonTextResult({ ok: true, ticket });
          }
          const ticket = await upsertBotTicketInRepo(
            context.daemon.manager.repo,
            context.workspaceId,
            botId,
            ticketId,
            (latest) => {
              const base = latest ?? current;
              const nextUpdates = args.statusUpdate
                ? [args.statusUpdate, ...base.statusUpdates].slice(0, 20)
                : base.statusUpdates;
              const nextFolderId = args.clearFolder ? undefined : (args.folderId ?? base.folderId);
              return {
                ...base,
                ...(args.title?.trim() ? { title: args.title.trim() } : {}),
                ...(args.description !== undefined ? { description: args.description.trim() } : {}),
                ...(args.statusId ? { statusId: args.statusId } : {}),
                ...(nextFolderId ? { folderId: nextFolderId } : { folderId: undefined }),
                ...(args.assignee ? { assignee: args.assignee } : {}),
                statusUpdates: nextUpdates,
                updatedAt: now,
              };
            }
          );
          return jsonTextResult({ ok: true, ticket });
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
        summary: 'Take over, watch, group stacks, and maintain GitHub pull requests',
        title: 'Manage GitHub PRs',
        description:
          'Take over or stop watching external GitHub PRs (with stack grouping by stackId or base->head chain), view/list PRs, update title/body/base, comment, add/remove labels, request reviewers, toggle draft, or close/reopen.',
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

          const resolveWorkspaceCredential = context.daemon.botTriggers
            ? (repoFullName: string) =>
                context.daemon.botTriggers!.resolveCredential('github', repoFullName)
            : undefined;

          if (args.action === 'list') {
            if (!args.repo) throw new Error('repo (owner/repo) is required for list');
            const cleanRepo = args.repo
              .trim()
              .replace(/^https?:\/\/github\.com\//i, '')
              .replace(/^github\.com\//i, '')
              .replace(/\.git$/i, '');
            const token = await resolveBotGitHubToken({
              repoFullName: cleanRepo,
              resolveWorkspaceCredential,
            });
            const prs = await botListRepoPrs(token, cleanRepo, args.state ?? 'open');
            return jsonTextResult({ ok: true, prs });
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
              (existing) => ({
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
                watchedAt: existing?.watchedAt ?? now,
                updatedAt: now,
              })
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
            return jsonTextResult({ ok: true, draft: args.draft });
          }
          const state = args.action === 'close' ? 'closed' : 'open';
          const result = await botSetPrState(token, coord.repoFullName, coord.prNumber, state);
          return jsonTextResult({ ok: true, result });
        } catch (error) {
          return mcpErrorResult(error);
        }
      }
    );
  }
}
