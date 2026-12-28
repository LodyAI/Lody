import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { MemoryStorageErrorCode } from '@lody/cloud-api';
import {
  isLodyMemoryBinding,
  MEMORY_MAX_PATH_LENGTH,
  MemoryRepoWriteModeSchema,
  type SessionId,
} from '@lody/shared';
import {
  MEMORY_DELETE_TOOL_NAME,
  MEMORY_LIST_TOOL_NAME,
  MEMORY_MOVE_TOOL_NAME,
  MEMORY_READ_TOOL_NAME,
  MEMORY_SEARCH_TOOL_NAME,
  MEMORY_WRITE_TOOL_NAME,
} from '@/bot/bot-tools-policy';
import { getDaemonWorkspace } from '@/lib/session-command-environment';
import { MemoryRepoError, type MemoryRepoService } from '@/memory';
import type { McpSessionContext } from './lody-mcp-server';
import type { createSessionToolRegistrar } from './session-tool-router';

const MemoryListInputSchema = z
  .object({
    prefix: z
      .string()
      .max(MEMORY_MAX_PATH_LENGTH)
      .optional()
      .describe('Optional relative directory prefix.'),
  })
  .strict();

const MemoryReadInputSchema = z
  .object({
    path: z
      .string()
      .min(1)
      .max(MEMORY_MAX_PATH_LENGTH)
      .describe('Relative file path within the bound memory repository.'),
  })
  .strict();

const MemorySearchInputSchema = z
  .object({
    query: z.string().min(1).max(500).describe('Search query text.'),
    prefix: z
      .string()
      .max(MEMORY_MAX_PATH_LENGTH)
      .optional()
      .describe('Optional relative directory prefix.'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe('Maximum number of matching hits (1 to 100).'),
  })
  .strict();

const MemoryWriteInputSchema = z
  .object({
    path: z
      .string()
      .min(1)
      .max(MEMORY_MAX_PATH_LENGTH)
      .describe('Relative file path within the bound memory repository.'),
    content: z.string().describe('UTF-8 file content to write.'),
    mode: MemoryRepoWriteModeSchema.optional().describe('Write mode: replace, create, or append.'),
    expectedRevision: z
      .number()
      .int()
      .min(-1)
      .optional()
      .describe(
        'Expected file revision (-1 or omitted for unconditional, 0 for creation only, positive integer for compare-and-swap).'
      ),
    tags: z
      .array(z.string().min(1).max(64))
      .max(32)
      .optional()
      .describe('Optional metadata tags (up to 32 strings of at most 64 characters).'),
    description: z
      .string()
      .max(280)
      .optional()
      .describe('Optional short file description (up to 280 characters).'),
  })
  .strict();

const MemoryMoveInputSchema = z
  .object({
    fromPath: z
      .string()
      .min(1)
      .max(MEMORY_MAX_PATH_LENGTH)
      .describe('Current relative file path within the bound memory repository.'),
    toPath: z
      .string()
      .min(1)
      .max(MEMORY_MAX_PATH_LENGTH)
      .describe('Destination relative file path within the bound memory repository.'),
    overwrite: z
      .boolean()
      .optional()
      .describe('Whether to overwrite an existing destination file.'),
    expectedRevision: z
      .number()
      .int()
      .min(-1)
      .optional()
      .describe('Expected source file revision for compare-and-swap.'),
  })
  .strict();

const MemoryDeleteInputSchema = z
  .object({
    path: z
      .string()
      .min(1)
      .max(MEMORY_MAX_PATH_LENGTH)
      .describe('Relative file path within the bound memory repository.'),
    expectedRevision: z
      .number()
      .int()
      .min(-1)
      .optional()
      .describe('Expected file revision for compare-and-swap.'),
  })
  .strict();

export interface MemoryToolsDeps {
  registerSessionTool: ReturnType<typeof createSessionToolRegistrar>;
  enabled: boolean;
  getSessionContext: () => McpSessionContext;
  jsonTextResult: (value: unknown, isError?: boolean) => CallToolResult;
  mcpErrorResult: (error: unknown) => CallToolResult;
}

type ResolvedMemoryExecution = {
  readonly memoryRepos: MemoryRepoService;
  readonly memoryId: string;
  readonly requesterUserId: string;
};

/** Registers built-in `lody_memory_*` MCP tools scoped to the session's bound repository. */
export function registerMemoryTools(deps: MemoryToolsDeps): void {
  if (!deps.enabled) return;

  const { registerSessionTool, getSessionContext, jsonTextResult, mcpErrorResult } = deps;

  const memoryErrorResult = (
    code: MemoryStorageErrorCode,
    message: string,
    currentRevision?: number
  ): CallToolResult =>
    jsonTextResult(
      {
        ok: false,
        error: {
          code,
          message:
            currentRevision !== undefined
              ? `${message} (currentRevision: ${currentRevision})`
              : message,
          retryable: code === 'unavailable',
          ...(currentRevision !== undefined ? { currentRevision } : {}),
        },
      },
      true
    );

  const resolveMemoryExecution = (
    toolName: string
  ):
    | { readonly ok: true; readonly target: ResolvedMemoryExecution }
    | { readonly ok: false; readonly result: CallToolResult } => {
    const ctx = getSessionContext();
    const daemon = getDaemonWorkspace();
    if (!daemon || ctx.workspaceId !== daemon.workspaceId || ctx.machineId !== daemon.machineId) {
      return {
        ok: false,
        result: memoryErrorResult('unavailable', `${toolName} requires an active daemon session`),
      };
    }
    const requesterUserId = ctx.frozenInvocation?.requesterUserId?.trim();
    if (!requesterUserId) {
      return {
        ok: false,
        result: memoryErrorResult(
          'access_denied',
          `${toolName} requires an authenticated Turn user`
        ),
      };
    }
    const memoryRepos = daemon.memoryRepos;
    if (!memoryRepos) {
      return {
        ok: false,
        result: memoryErrorResult('unavailable', 'Memory repository service is unavailable'),
      };
    }
    const binding =
      daemon.readSessionMemoryBinding?.(ctx.sessionId as SessionId) ??
      ctx.frozenInvocation?.botMemory;
    if (!isLodyMemoryBinding(binding)) {
      return {
        ok: false,
        result: memoryErrorResult(
          'not_found',
          'No Lody Memory repository is bound to this session'
        ),
      };
    }
    return {
      ok: true,
      target: {
        memoryRepos,
        memoryId: binding.memoryId,
        requesterUserId,
      },
    };
  };

  const runMemoryTool = async (
    toolName: string,
    fn: (target: ResolvedMemoryExecution) => Promise<unknown>
  ): Promise<CallToolResult> => {
    const resolved = resolveMemoryExecution(toolName);
    if (!resolved.ok) return resolved.result;
    try {
      return jsonTextResult(await fn(resolved.target));
    } catch (error) {
      if (error instanceof MemoryRepoError) {
        return memoryErrorResult(error.code, error.message, error.currentRevision);
      }
      return mcpErrorResult(error);
    }
  };

  registerSessionTool(
    MEMORY_LIST_TOOL_NAME,
    {
      summary: 'List entries in the bound Lody Memory repository.',
      title: 'List memory files',
      description:
        'List files and directories in the session-bound Lody Memory repository, optionally under a relative prefix.',
      inputSchema: MemoryListInputSchema,
      annotations: { readOnlyHint: true },
      exemptFromHelp: true,
    },
    (args, extra) =>
      runMemoryTool(MEMORY_LIST_TOOL_NAME, async ({ memoryRepos, memoryId, requesterUserId }) => {
        const entries = await memoryRepos.listFiles(
          memoryId,
          requesterUserId,
          args.prefix,
          extra?.mcpReq.signal
        );
        return { memoryId, entries };
      })
  );

  registerSessionTool(
    MEMORY_READ_TOOL_NAME,
    {
      summary: 'Read a file from the bound Lody Memory repository.',
      title: 'Read memory file',
      description:
        'Read a UTF-8 file and its metadata from the session-bound Lody Memory repository.',
      inputSchema: MemoryReadInputSchema,
      annotations: { readOnlyHint: true },
      exemptFromHelp: true,
    },
    (args, extra) =>
      runMemoryTool(MEMORY_READ_TOOL_NAME, async ({ memoryRepos, memoryId, requesterUserId }) => {
        const file = await memoryRepos.readFile(
          memoryId,
          requesterUserId,
          args.path,
          extra?.mcpReq.signal
        );
        return { memoryId, file };
      })
  );

  registerSessionTool(
    MEMORY_SEARCH_TOOL_NAME,
    {
      summary: 'Search files in the bound Lody Memory repository.',
      title: 'Search memory files',
      description:
        'Search text across files in the session-bound Lody Memory repository, optionally filtered by relative prefix and result limit.',
      inputSchema: MemorySearchInputSchema,
      annotations: { readOnlyHint: true },
      exemptFromHelp: true,
    },
    (args, extra) =>
      runMemoryTool(MEMORY_SEARCH_TOOL_NAME, async ({ memoryRepos, memoryId, requesterUserId }) => {
        const hits = await memoryRepos.search(
          memoryId,
          requesterUserId,
          {
            query: args.query,
            ...(args.prefix === undefined ? {} : { prefix: args.prefix }),
            ...(args.limit === undefined ? {} : { limit: args.limit }),
          },
          extra?.mcpReq.signal
        );
        return { memoryId, hits };
      })
  );

  registerSessionTool(
    MEMORY_WRITE_TOOL_NAME,
    {
      summary: 'Write a file in the bound Lody Memory repository.',
      title: 'Write memory file',
      description:
        'Create, replace, or append a UTF-8 file in the session-bound Lody Memory repository.',
      inputSchema: MemoryWriteInputSchema,
      exemptFromHelp: true,
    },
    (args, extra) =>
      runMemoryTool(MEMORY_WRITE_TOOL_NAME, async ({ memoryRepos, memoryId, requesterUserId }) => {
        const hasOptions =
          args.mode !== undefined ||
          args.expectedRevision !== undefined ||
          args.tags !== undefined ||
          args.description !== undefined;
        const result = await memoryRepos.writeFile(
          memoryId,
          requesterUserId,
          args.path,
          args.content,
          hasOptions
            ? {
                ...(args.mode === undefined ? {} : { mode: args.mode }),
                ...(args.expectedRevision === undefined
                  ? {}
                  : { expectedRevision: args.expectedRevision }),
                ...(args.tags === undefined ? {} : { tags: args.tags }),
                ...(args.description === undefined ? {} : { description: args.description }),
              }
            : undefined,
          extra?.mcpReq.signal
        );
        return { memoryId, result };
      })
  );

  registerSessionTool(
    MEMORY_MOVE_TOOL_NAME,
    {
      summary: 'Move or rename a file in the bound Lody Memory repository.',
      title: 'Move memory file',
      description: 'Move or rename a file within the session-bound Lody Memory repository.',
      inputSchema: MemoryMoveInputSchema,
      exemptFromHelp: true,
    },
    (args, extra) =>
      runMemoryTool(MEMORY_MOVE_TOOL_NAME, async ({ memoryRepos, memoryId, requesterUserId }) => {
        const hasOptions = args.overwrite !== undefined || args.expectedRevision !== undefined;
        const result = await memoryRepos.moveFile(
          memoryId,
          requesterUserId,
          args.fromPath,
          args.toPath,
          hasOptions
            ? {
                ...(args.overwrite === undefined ? {} : { overwrite: args.overwrite }),
                ...(args.expectedRevision === undefined
                  ? {}
                  : { expectedRevision: args.expectedRevision }),
              }
            : undefined,
          extra?.mcpReq.signal
        );
        return { memoryId, result };
      })
  );

  registerSessionTool(
    MEMORY_DELETE_TOOL_NAME,
    {
      summary: 'Delete a file from the bound Lody Memory repository.',
      title: 'Delete memory file',
      description: 'Delete a file from the session-bound Lody Memory repository.',
      inputSchema: MemoryDeleteInputSchema,
      exemptFromHelp: true,
    },
    (args, extra) =>
      runMemoryTool(MEMORY_DELETE_TOOL_NAME, async ({ memoryRepos, memoryId, requesterUserId }) => {
        const { deleted } = await memoryRepos.deleteFile(
          memoryId,
          requesterUserId,
          args.path,
          args.expectedRevision === undefined
            ? undefined
            : { expectedRevision: args.expectedRevision },
          extra?.mcpReq.signal
        );
        return { memoryId, deleted };
      })
  );
}
