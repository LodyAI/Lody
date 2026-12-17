import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { syncWorkspaceMetaForRead } from '@/lib/command-runtime';
import {
  addToTodayPage,
  collectWorkspaceMembersFromManager,
  editTodayNode,
  listTodayPages,
  moveTodayNodes,
  readTodayPage,
  removeTodayNodes,
  searchTodayPages,
  updateTodayTodos,
  type TodayServiceContext,
} from '@/lib/today/today-service';
import { defineToolAction, type LodyToolAction } from './tool-help';

export type RunTodayMcpContext = <T>(fn: (ctx: TodayServiceContext) => Promise<T>) => Promise<T>;
export type TodayMcpErrorResult = (error: unknown) => CallToolResult;

const MAX_NODE_TEXT_CHARS = 64_000;
const MAX_BATCH_REFS = 100;
const MAX_READ_LIMIT = 500;
const MAX_SEARCH_LIMIT = 100;

const dateField = () => z.string().trim().min(1).max(32).optional();
const memberField = () => z.string().trim().min(1).max(256).optional();
const timeZoneField = () => z.string().trim().min(1).max(128).optional();
const refField = () => z.string().trim().min(1).max(512);
const refsField = () => z.array(refField()).min(1).max(MAX_BATCH_REFS);

async function runAction<T>(
  fn: () => Promise<T>,
  errorResult: TodayMcpErrorResult
): Promise<CallToolResult> {
  try {
    const value = await fn();
    return {
      content: [{ type: 'text', text: JSON.stringify({ ok: true, ...(value as object) }) }],
    };
  } catch (error) {
    return errorResult(error);
  }
}

export function createTodayMembersCatalogAction(
  run: RunTodayMcpContext,
  errorResult: TodayMcpErrorResult
): LodyToolAction {
  return defineToolAction({
    summary: 'List known workspace members (derived from workspace metadata and current login).',
    description:
      'Returns known workspace member userIds with Today page counts and latest dates. Read-only.',
    inputSchema: z.object({}).strict(),
    run: () =>
      runAction(
        () =>
          run(async (ctx) => {
            if (ctx.offline !== true) {
              await syncWorkspaceMetaForRead(
                ctx.manager,
                `mcp.catalog.members:${ctx.workspace.id}`
              );
            }
            const members = await collectWorkspaceMembersFromManager({
              manager: ctx.manager,
              currentUserId: ctx.requesterUserId,
            });
            return { workspaceId: ctx.workspace.id, members };
          }),
        errorResult
      ),
  });
}

export function createTodayReadActions(run: RunTodayMcpContext, errorResult: TodayMcpErrorResult) {
  return {
    read: defineToolAction({
      summary: 'Read a Today outline page (bounded by depth and limit; traverses folded subtrees).',
      description:
        'Read one member page for a date (defaults to the active user and today). Each node includes its canonical lody://today/...&focus=<treeId> link and resolved visible session mentions.',
      inputSchema: z
        .object({
          date: dateField().describe('YYYY-MM-DD, today, yesterday, or tomorrow.'),
          member: memberField().describe('Member userId; defaults to active Turn user.'),
          under: refField().optional().describe('TreeID or full lody://today/...&focus=... link.'),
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
          timeZone: timeZoneField().describe('IANA time zone for relative dates.'),
        })
        .strict(),
      run: (args) => runAction(() => run((ctx) => readTodayPage(ctx, args)), errorResult),
    }),
    list: defineToolAction({
      summary: 'List registered Today pages by date range and member.',
      description:
        'Scans workspace metadata for registered Today pages without loading document bodies unless nonEmpty is true.',
      inputSchema: z
        .object({
          member: memberField(),
          allMembers: z.boolean().optional(),
          last: z
            .string()
            .trim()
            .min(1)
            .max(16)
            .optional()
            .describe('Relative window, e.g. 7d or 30d.'),
          from: dateField(),
          to: dateField(),
          nonEmpty: z.boolean().optional(),
          timeZone: timeZoneField(),
        })
        .strict()
        .superRefine((val, ctx) => {
          if (val.last && (val.from || val.to)) {
            ctx.addIssue({ code: 'custom', message: 'Pass either last or from/to, not both.' });
          }
        }),
      run: (args) => runAction(() => run((ctx) => listTodayPages(ctx, args)), errorResult),
    }),
    search: defineToolAction({
      summary: 'Search Today notes by optional query and/or todo status (open | done).',
      description:
        'Searches full trees (including folded subtrees) across one date or a date window (defaults to last 30d). Returns matching nodes with ancestor breadcrumbs and canonical links.',
      inputSchema: z
        .object({
          query: z.string().max(512).optional(),
          todo: z.enum(['open', 'done']).optional(),
          date: dateField(),
          last: z.string().trim().min(1).max(16).optional(),
          from: dateField(),
          to: dateField(),
          member: memberField(),
          allMembers: z.boolean().optional(),
          limit: z.number().int().min(1).max(MAX_SEARCH_LIMIT).optional(),
          timeZone: timeZoneField(),
        })
        .strict()
        .superRefine((val, ctx) => {
          if (val.date && (val.last || val.from || val.to)) {
            ctx.addIssue({
              code: 'custom',
              message: 'Pass either date or last/from/to, not both.',
            });
          }
          if (val.last && (val.from || val.to)) {
            ctx.addIssue({ code: 'custom', message: 'Pass either last or from/to, not both.' });
          }
        }),
      run: (args) => runAction(() => run((ctx) => searchTodayPages(ctx, args)), errorResult),
    }),
  };
}

export function createTodayEditActions(run: RunTodayMcpContext, errorResult: TodayMcpErrorResult) {
  return {
    add: defineToolAction({
      summary: 'Add one node (preserving newlines) or an indented Markdown outline subtree.',
      description:
        'Hydrates lody://session/<id> and lody://member/<id> mentions outside fenced code blocks. Returns created node IDs and canonical links.',
      inputSchema: z
        .object({
          text: z.string().min(1).max(MAX_NODE_TEXT_CHARS),
          date: dateField(),
          member: memberField(),
          under: refField().optional(),
          top: z.boolean().optional(),
          before: refField().optional(),
          after: refField().optional(),
          todo: z.boolean().optional(),
          outline: z
            .boolean()
            .optional()
            .describe('When true, parses indented Markdown bullets into a subtree.'),
          timeZone: timeZoneField(),
        })
        .strict()
        .superRefine((val, ctx) => {
          if ([val.top, val.before, val.after].filter(Boolean).length > 1) {
            ctx.addIssue({
              code: 'custom',
              message: 'Specify at most one of top, before, or after.',
            });
          }
        }),
      run: (args) => runAction(() => run((ctx) => addToTodayPage(ctx, args)), errorResult),
    }),
    edit: defineToolAction({
      summary: 'Replace one node text (preserves newlines, children, todo and protects mentions).',
      description:
        'Fails if an existing mention would be dropped unless allowDropMentions is true. Pass expectText to guard against concurrent edits.',
      inputSchema: z
        .object({
          ref: refField().describe('TreeID or full lody://today/...&focus=... link.'),
          text: z.string().max(MAX_NODE_TEXT_CHARS),
          date: dateField(),
          member: memberField(),
          expectText: z.string().max(MAX_NODE_TEXT_CHARS).optional(),
          allowDropMentions: z.boolean().optional(),
          timeZone: timeZoneField(),
        })
        .strict(),
      run: (args) => runAction(() => run((ctx) => editTodayNode(ctx, args)), errorResult),
    }),
    todo: defineToolAction({
      summary: 'Toggle or set todo state (open | done | clear) for one or more nodes.',
      description:
        'Accepts bare TreeIDs (for date/member) or full lody://today/...&focus=... links across days.',
      inputSchema: z
        .object({
          refs: refsField(),
          mode: z.enum(['toggle', 'open', 'done', 'clear']).default('toggle'),
          date: dateField(),
          member: memberField(),
          timeZone: timeZoneField(),
        })
        .strict(),
      run: (args) => runAction(() => run((ctx) => updateTodayTodos(ctx, args)), errorResult),
    }),
    move: defineToolAction({
      summary: 'Move one or more nodes within the same Today page (preserves TreeIDs).',
      description:
        'Same-page move only in v1; deduplicates descendants already covered by a selected ancestor.',
      inputSchema: z
        .object({
          refs: refsField(),
          under: refField().optional().describe('Parent ref or "root".'),
          before: refField().optional(),
          after: refField().optional(),
          date: dateField(),
          member: memberField(),
          timeZone: timeZoneField(),
        })
        .strict()
        .superRefine((val, ctx) => {
          if (!val.under && !val.before && !val.after) {
            ctx.addIssue({
              code: 'custom',
              message: 'Specify at least one of under, before, or after.',
            });
          }
          if (val.before && val.after) {
            ctx.addIssue({ code: 'custom', message: 'Specify at most one of before or after.' });
          }
        }),
      run: (args) => runAction(() => run((ctx) => moveTodayNodes(ctx, args)), errorResult),
    }),
    rm: defineToolAction({
      summary: 'Delete one or more nodes (requires recursive: true when a node has children).',
      description: 'Checks the full tree including folded subtrees before deleting.',
      inputSchema: z
        .object({
          refs: refsField(),
          recursive: z.boolean().optional(),
          date: dateField(),
          member: memberField(),
          timeZone: timeZoneField(),
        })
        .strict(),
      run: (args) => runAction(() => run((ctx) => removeTodayNodes(ctx, args)), errorResult),
    }),
  };
}
