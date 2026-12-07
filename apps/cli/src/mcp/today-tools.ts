import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { collectWorkspaceMembersFromManager } from '@/commands/workspace';
import { syncWorkspaceMetaForRead } from '@/lib/command-runtime';
import {
  addToTodayPage,
  editTodayNode,
  listTodayPages,
  moveTodayNodes,
  readTodayPage,
  removeTodayNodes,
  searchTodayPages,
  updateTodayTodos,
  type TodayServiceContext,
} from '@/lib/today/today-service';
import { formatErrorMessage } from '@/utils/format-error';
import { defineToolAction, type LodyToolAction } from './tool-help';

export type RunTodayMcpContext = <T>(fn: (ctx: TodayServiceContext) => Promise<T>) => Promise<T>;

const MAX_NODE_TEXT_CHARS = 64_000;
const MAX_BATCH_REFS = 100;
const MAX_READ_LIMIT = 500;
const MAX_SEARCH_LIMIT = 100;

function jsonOk(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify({ ok: true, ...(value as object) }) }] };
}

function jsonError(error: unknown): CallToolResult {
  return {
    isError: true,
    content: [
      { type: 'text', text: JSON.stringify({ ok: false, error: formatErrorMessage(error) }) },
    ],
  };
}

async function runAction<T>(fn: () => Promise<T>): Promise<CallToolResult> {
  try {
    return jsonOk(await fn());
  } catch (error) {
    return jsonError(error);
  }
}

export function createTodayMembersCatalogAction(run: RunTodayMcpContext): LodyToolAction {
  return defineToolAction({
    summary: 'List known workspace members (derived from workspace metadata and current login).',
    description:
      'Returns known workspace member userIds with Today page counts and latest dates. Read-only.',
    inputSchema: z.object({}).strict(),
    run: () =>
      runAction(() =>
        run(async (ctx) => {
          if (ctx.offline !== true) {
            await syncWorkspaceMetaForRead(ctx.manager, `mcp.catalog.members:${ctx.workspace.id}`);
          }
          const members = await collectWorkspaceMembersFromManager({
            manager: ctx.manager,
            currentUserId: ctx.requesterUserId,
          });
          return { workspaceId: ctx.workspace.id, members };
        })
      ),
  });
}

export function createTodayReadActions(run: RunTodayMcpContext) {
  return {
    read: defineToolAction({
      summary: 'Read a Today outline page (bounded by depth and limit; traverses folded subtrees).',
      description:
        'Read one member page for a date (defaults to the active user and today). Each node includes its canonical lody://today/...&focus=<treeId> link and resolved visible session mentions.',
      inputSchema: z
        .object({
          date: z
            .string()
            .trim()
            .min(1)
            .max(32)
            .optional()
            .describe('YYYY-MM-DD, today, yesterday, or tomorrow.'),
          member: z
            .string()
            .trim()
            .min(1)
            .max(256)
            .optional()
            .describe('Member userId; defaults to active Turn user.'),
          under: z
            .string()
            .trim()
            .min(1)
            .max(512)
            .optional()
            .describe('TreeID or full lody://today/...&focus=... link.'),
          depth: z
            .number()
            .int()
            .min(1)
            .max(32)
            .optional()
            .describe('Maximum outline depth (default 3).'),
          limit: z
            .number()
            .int()
            .min(1)
            .max(MAX_READ_LIMIT)
            .optional()
            .describe('Maximum nodes to return (default 200).'),
          timeZone: z
            .string()
            .trim()
            .min(1)
            .max(128)
            .optional()
            .describe('IANA time zone for relative dates.'),
        })
        .strict(),
      run: (args) => runAction(() => run((ctx) => readTodayPage(ctx, args))),
    }),
    list: defineToolAction({
      summary: 'List registered Today pages by date range and member.',
      description:
        'Scans workspace metadata for registered Today pages without loading document bodies unless nonEmpty is true.',
      inputSchema: z
        .object({
          member: z.string().trim().min(1).max(256).optional(),
          allMembers: z.boolean().optional(),
          last: z
            .string()
            .trim()
            .min(1)
            .max(16)
            .optional()
            .describe('Relative window, e.g. 7d or 30d.'),
          from: z.string().trim().min(1).max(32).optional(),
          to: z.string().trim().min(1).max(32).optional(),
          nonEmpty: z.boolean().optional(),
          timeZone: z.string().trim().min(1).max(128).optional(),
        })
        .strict(),
      run: (args) => runAction(() => run((ctx) => listTodayPages(ctx, args))),
    }),
    search: defineToolAction({
      summary: 'Search Today notes by optional query and/or todo status (open | done).',
      description:
        'Searches full trees (including folded subtrees) across one date or a date window (defaults to last 30d). Returns matching nodes with ancestor breadcrumbs and canonical links.',
      inputSchema: z
        .object({
          query: z.string().max(512).optional(),
          todo: z.enum(['open', 'done']).optional(),
          date: z.string().trim().min(1).max(32).optional(),
          last: z.string().trim().min(1).max(16).optional(),
          from: z.string().trim().min(1).max(32).optional(),
          to: z.string().trim().min(1).max(32).optional(),
          member: z.string().trim().min(1).max(256).optional(),
          allMembers: z.boolean().optional(),
          limit: z.number().int().min(1).max(MAX_SEARCH_LIMIT).optional(),
          timeZone: z.string().trim().min(1).max(128).optional(),
        })
        .strict(),
      run: (args) => runAction(() => run((ctx) => searchTodayPages(ctx, args))),
    }),
  };
}

export function createTodayEditActions(run: RunTodayMcpContext) {
  return {
    add: defineToolAction({
      summary: 'Add one node (preserving newlines) or an indented Markdown outline subtree.',
      description:
        'Hydrates lody://session/<id> and lody://member/<id> mentions outside fenced code blocks. Returns created node IDs and canonical links.',
      inputSchema: z
        .object({
          text: z.string().min(1).max(MAX_NODE_TEXT_CHARS),
          date: z.string().trim().min(1).max(32).optional(),
          member: z.string().trim().min(1).max(256).optional(),
          under: z.string().trim().min(1).max(512).optional(),
          top: z.boolean().optional(),
          before: z.string().trim().min(1).max(512).optional(),
          after: z.string().trim().min(1).max(512).optional(),
          todo: z.boolean().optional(),
          outline: z
            .boolean()
            .optional()
            .describe('When true, parses indented Markdown bullets into a subtree.'),
          timeZone: z.string().trim().min(1).max(128).optional(),
        })
        .strict(),
      run: (args) => runAction(() => run((ctx) => addToTodayPage(ctx, args))),
    }),
    edit: defineToolAction({
      summary: 'Replace one node text (preserves newlines, children, todo and protects mentions).',
      description:
        'Fails if an existing mention would be dropped unless allowDropMentions is true. Pass expectText to guard against concurrent edits.',
      inputSchema: z
        .object({
          ref: z
            .string()
            .trim()
            .min(1)
            .max(512)
            .describe('TreeID or full lody://today/...&focus=... link.'),
          text: z.string().max(MAX_NODE_TEXT_CHARS),
          date: z.string().trim().min(1).max(32).optional(),
          member: z.string().trim().min(1).max(256).optional(),
          expectText: z.string().max(MAX_NODE_TEXT_CHARS).optional(),
          allowDropMentions: z.boolean().optional(),
          timeZone: z.string().trim().min(1).max(128).optional(),
        })
        .strict(),
      run: (args) => runAction(() => run((ctx) => editTodayNode(ctx, args))),
    }),
    todo: defineToolAction({
      summary: 'Toggle or set todo state (open | done | clear) for one or more nodes.',
      description:
        'Accepts bare TreeIDs (for date/member) or full lody://today/...&focus=... links across days.',
      inputSchema: z
        .object({
          refs: z.array(z.string().trim().min(1).max(512)).min(1).max(MAX_BATCH_REFS),
          mode: z.enum(['toggle', 'open', 'done', 'clear']).default('toggle'),
          date: z.string().trim().min(1).max(32).optional(),
          member: z.string().trim().min(1).max(256).optional(),
          timeZone: z.string().trim().min(1).max(128).optional(),
        })
        .strict(),
      run: (args) => runAction(() => run((ctx) => updateTodayTodos(ctx, args))),
    }),
    move: defineToolAction({
      summary: 'Move one or more nodes within the same Today page (preserves TreeIDs).',
      description:
        'Same-page move only in v1; deduplicates descendants already covered by a selected ancestor.',
      inputSchema: z
        .object({
          refs: z.array(z.string().trim().min(1).max(512)).min(1).max(MAX_BATCH_REFS),
          under: z.string().trim().min(1).max(512).optional().describe('Parent ref or "root".'),
          before: z.string().trim().min(1).max(512).optional(),
          after: z.string().trim().min(1).max(512).optional(),
          date: z.string().trim().min(1).max(32).optional(),
          member: z.string().trim().min(1).max(256).optional(),
          timeZone: z.string().trim().min(1).max(128).optional(),
        })
        .strict(),
      run: (args) => runAction(() => run((ctx) => moveTodayNodes(ctx, args))),
    }),
    rm: defineToolAction({
      summary: 'Delete one or more nodes (requires recursive: true when a node has children).',
      description: 'Checks the full tree including folded subtrees before deleting.',
      inputSchema: z
        .object({
          refs: z.array(z.string().trim().min(1).max(512)).min(1).max(MAX_BATCH_REFS),
          recursive: z.boolean().optional(),
          date: z.string().trim().min(1).max(32).optional(),
          member: z.string().trim().min(1).max(256).optional(),
          timeZone: z.string().trim().min(1).max(128).optional(),
        })
        .strict(),
      run: (args) => runAction(() => run((ctx) => removeTodayNodes(ctx, args))),
    }),
  };
}
