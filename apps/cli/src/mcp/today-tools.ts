import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { syncWorkspaceMetaForRead } from '@/lib/command-runtime';
import {
  addToTodayPage,
  collectWorkspaceMembersFromManager,
  editTodayNode,
  getTodayImage,
  listTodayPages,
  moveTodayNodes,
  readTodayPage,
  removeTodayImage,
  editTodayImage,
  removeTodayNodes,
  searchTodayPages,
  setTodayTableNodeCell,
  uploadTodayImage,
  updateTodayTodos,
  type TodayServiceContext,
} from '@/lib/today/today-service';
import { isTodayImageInlineable } from '@/lib/today/today-assets';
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
const REF_DESCRIPTION =
  'TreeID, lody://today/...&focus=<treeId> link, or https Today URL (lody.ai or the configured app origin) with &focus=. A node moved to another day is followed: a single-node reply (and read with under) adds moved: true and the current link; a reply for several refs adds movedRefs: [{ref, link}] for the refs that moved.';
const refField = () => z.string().trim().min(1).max(2048).describe(REF_DESCRIPTION);
const kindField = () =>
  z
    .enum(['text', 'code'])
    .optional()
    .describe('Node form: text (default) or code (text is the code verbatim).');
const langField = () =>
  z.string().trim().max(32).optional().describe('Code language (fence info word); kind code only.');
const markdownField = () =>
  z
    .boolean()
    .optional()
    .describe(
      'Parse text as Markdown: headings nest by level, lists by indentation, fenced code becomes code nodes, a GFM table becomes a table node.'
    );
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
        'Read one member page for a date (defaults to the active user and today). Each node has kind (text | code | table), lang for code, table {header, align, rows} for tables, image metadata when it carries one, its lody://today/...&focus=<treeId> link, webUrl (https; omitted for local-only workspaces) and resolved visible session mentions. markdown renders code as fences, tables as GFM and images as ![alt](url).',
      inputSchema: z
        .object({
          date: dateField().describe('YYYY-MM-DD, today, yesterday, or tomorrow.'),
          member: memberField().describe('Member userId; defaults to active Turn user.'),
          under: refField().optional().describe(REF_DESCRIPTION),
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
    getImage: defineToolAction({
      summary: "Download a node's original image to a file and return it.",
      description:
        'Writes the original image to out (relative to the session working directory) or a cache file and returns its path. An original of at most 1 MB with a long side of at most 1568 px is also returned as an image content block.',
      inputSchema: z
        .object({
          target: refField().describe(REF_DESCRIPTION),
          out: z.string().trim().min(1).max(4096).optional().describe('Destination file path.'),
          date: dateField(),
          member: memberField(),
          timeZone: timeZoneField(),
        })
        .strict(),
      run: async ({ target, ...args }) => {
        try {
          const result = await run((ctx) => getTodayImage(ctx, { ref: target, ...args }));
          const { data, ...summary } = result;
          return {
            content: [
              { type: 'text', text: JSON.stringify({ ok: true, ...summary }) },
              ...(isTodayImageInlineable(result.image, data.byteLength)
                ? [
                    {
                      type: 'image' as const,
                      data: Buffer.from(data).toString('base64'),
                      mimeType: result.image.mime,
                    },
                  ]
                : []),
            ],
          };
        } catch (error) {
          return errorResult(error);
        }
      },
    }),
  };
}

export function createTodayEditActions(run: RunTodayMcpContext, errorResult: TodayMcpErrorResult) {
  return {
    add: defineToolAction({
      summary: 'Add one node (preserving newlines), a code node, or a Markdown/outline subtree.',
      description:
        'Hydrates lody://session/<id> and lody://member/<id> mentions in text nodes outside fenced code. Returns created node IDs and canonical links.',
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
          markdown: markdownField(),
          kind: kindField(),
          lang: langField(),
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
          if ([val.outline, val.markdown, val.kind === 'code'].filter(Boolean).length > 1) {
            ctx.addIssue({
              code: 'custom',
              message: 'Specify at most one of outline, markdown, or kind code.',
            });
          }
        }),
      run: (args) => runAction(() => run((ctx) => addToTodayPage(ctx, args)), errorResult),
    }),
    edit: defineToolAction({
      summary: 'Replace one node text or form (preserves children, todo and protects mentions).',
      description:
        'Fails if an existing mention would be dropped unless allowDropMentions is true. Pass expectText to guard against concurrent edits.',
      inputSchema: z
        .object({
          ref: refField().describe(REF_DESCRIPTION),
          text: z.string().max(MAX_NODE_TEXT_CHARS),
          date: dateField(),
          member: memberField(),
          expectText: z.string().max(MAX_NODE_TEXT_CHARS).optional(),
          allowDropMentions: z.boolean().optional(),
          markdown: markdownField().describe(
            'Parse text as Markdown describing this one node; a fenced block makes it a code node.'
          ),
          kind: kindField().describe(
            'Change the node to text or code; omitted keeps its current form. For a table node, text is the whole table as GFM and replaces it.'
          ),
          lang: langField(),
          timeZone: timeZoneField(),
        })
        .strict()
        .superRefine((val, ctx) => {
          if (val.markdown && val.kind !== undefined) {
            ctx.addIssue({ code: 'custom', message: 'Specify either markdown or kind, not both.' });
          }
        }),
      run: (args) => runAction(() => run((ctx) => editTodayNode(ctx, args)), errorResult),
    }),
    todo: defineToolAction({
      summary: 'Toggle or set todo state (open | done | clear) for one or more nodes.',
      description:
        'Accepts bare TreeIDs (for date/member), lody://today/...&focus=... links or https Today URLs across days.',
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
    uploadImage: defineToolAction({
      summary: 'Upload an image file or URL and attach it below a node.',
      description:
        'Reads a local PNG, JPEG, WebP or GIF (path relative to the session working directory) or downloads an http(s) URL, uploads it (or stores it on this machine for local-only workspaces) and sets it as the node image, replacing any previous one. Images are limited to 10 MB; still images that would need compression (above 5 MB, above 4096 px on a side, or above the pixel limit) are refused: this Node implementation has no image encoder, while the Rust daemon compresses them. URL fetches accept http(s) to public addresses only, follow at most 3 redirects, time out after 20 s and stop past 50 MB.',
      inputSchema: z
        .object({
          target: refField().describe(REF_DESCRIPTION),
          path: z.string().trim().min(1).max(4096).optional(),
          url: z.string().trim().min(1).max(8192).optional(),
          alt: z.string().trim().max(512).optional().describe('Defaults to the file name.'),
          displayWidth: z
            .number()
            .positive()
            .max(10_000)
            .optional()
            .describe('Display width in CSS px; omitted renders at intrinsic width.'),
          date: dateField(),
          member: memberField(),
          timeZone: timeZoneField(),
        })
        .strict()
        .superRefine((val, ctx) => {
          if (Boolean(val.path) === Boolean(val.url)) {
            ctx.addIssue({ code: 'custom', message: 'Specify exactly one of path or url.' });
          }
        }),
      run: ({ target, ...args }) =>
        runAction(() => run((ctx) => uploadTodayImage(ctx, { ref: target, ...args })), errorResult),
    }),
    cell: defineToolAction({
      summary: 'Rewrite one table cell (row 0 is the header).',
      description:
        'Edits one cell of a table node; concurrent edits to other cells merge. Change the table shape with edit and the whole table as GFM.',
      inputSchema: z
        .object({
          target: refField().describe(REF_DESCRIPTION),
          row: z.number().int().min(0).max(10_000),
          col: z.number().int().min(0).max(1_000),
          text: z.string().max(MAX_NODE_TEXT_CHARS),
          date: dateField(),
          member: memberField(),
          timeZone: timeZoneField(),
        })
        .strict(),
      run: ({ target, ...args }) =>
        runAction(
          () => run((ctx) => setTodayTableNodeCell(ctx, { ref: target, ...args })),
          errorResult
        ),
    }),
    editImage: defineToolAction({
      summary: "Change a node image's alt text and/or display width.",
      description:
        'Edits the image in place (same stored file). An empty alt removes it; displayWidth null goes back to the natural width.',
      inputSchema: z
        .object({
          target: refField().describe(REF_DESCRIPTION),
          alt: z.string().trim().max(512).optional(),
          displayWidth: z
            .number()
            .positive()
            .max(10_000)
            .nullable()
            .optional()
            .describe('Display width in CSS px; null renders at intrinsic width.'),
          date: dateField(),
          member: memberField(),
          timeZone: timeZoneField(),
        })
        .strict()
        .refine((val) => val.alt !== undefined || val.displayWidth !== undefined, {
          message: 'Specify alt and/or displayWidth.',
        }),
      run: ({ target, ...args }) =>
        runAction(() => run((ctx) => editTodayImage(ctx, { ref: target, ...args })), errorResult),
    }),
    removeImage: defineToolAction({
      summary: "Remove a node's image (the stored file is kept).",
      description: 'Deletes the image from the node; its text and children are unchanged.',
      inputSchema: z
        .object({
          target: refField().describe(REF_DESCRIPTION),
          date: dateField(),
          member: memberField(),
          timeZone: timeZoneField(),
        })
        .strict(),
      run: ({ target, ...args }) =>
        runAction(() => run((ctx) => removeTodayImage(ctx, { ref: target, ...args })), errorResult),
    }),
  };
}
