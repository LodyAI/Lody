import { withMcpStreamsSource } from '@/utils/streams-attribution';
import type { CallToolResult } from '@modelcontextprotocol/server';
import {
  actionOfCall,
  commandHelpReminder,
  normalizeToolInput,
  type LodyToolConfig,
  type LodyToolExtra,
  type LodyToolServer,
} from './tool-help';
import { z } from 'zod';

export type SessionToolHandler = (args: unknown) => Promise<CallToolResult>;
export type SessionToolHandlers = Map<string, SessionToolHandler>;

/** Registration owns validation for both the MCP transport and daemon IPC. */
export function createSessionToolRegistrar(
  server: LodyToolServer,
  route: (
    name: string,
    args: unknown,
    execute: () => Promise<CallToolResult>
  ) => Promise<CallToolResult>,
  handlers?: SessionToolHandlers,
  afterExecute?: (name: string, result: CallToolResult) => Promise<CallToolResult>,
  isAllowed?: (name: string) => boolean
) {
  return <T extends z.ZodObject>(
    name: string,
    config: LodyToolConfig<T> & {
      /**
       * Calls that must run in the MCP process that received them (for example, one
       * that needs this request's abort signal or the CLI account). They never cross
       * daemon IPC, and a direct daemon call for them is rejected.
       */
      executeLocally?: (args: z.output<T>) => boolean;
    },
    callback: (args: z.output<T>, extra?: LodyToolExtra) => Promise<CallToolResult>
  ) => {
    if (isAllowed && !isAllowed(name)) {
      return undefined as never;
    }
    const { executeLocally, ...toolConfig } = config;
    const invoke = async (parsed: z.output<T>, extra?: LodyToolExtra): Promise<CallToolResult> => {
      const result = await withMcpStreamsSource(name, () => callback(parsed, extra));
      return afterExecute ? afterExecute(name, result) : result;
    };
    handlers?.set(name, async (args) => {
      const normalized = normalizeToolInput(config.inputSchema, args, config.actions);
      const parsed = await config.inputSchema.safeParseAsync(normalized);
      if (!parsed.success) {
        throw new z.ZodError(
          config.exemptFromHelp
            ? parsed.error.issues
            : [
                ...parsed.error.issues,
                {
                  code: 'custom',
                  path: [],
                  message: commandHelpReminder(name, actionOfCall(config.actions, normalized)),
                },
              ]
        );
      }
      if (executeLocally?.(parsed.data))
        throw new Error(`Unsupported daemon Session tool call: ${name}`);
      return invoke(parsed.data);
    });
    const inputSchema: z.ZodObject = config.inputSchema;
    return server.registerTool(name, { ...toolConfig, inputSchema }, async (args, extra) => {
      // The SDK has already parsed MCP input; only direct daemon calls need parsing here.
      const parsed = args as z.output<T>;
      if (executeLocally?.(parsed)) return invoke(parsed, extra);
      return route(name, args, () => invoke(parsed, extra));
    });
  };
}
