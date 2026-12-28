import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { useTestDataDirectory } from '../../tests/temporary-installation';
import { writeUsageSharing, syncAccountUsageSharing } from '@lody/shared/node/usage-sharing';
import { cliStreamsHost, withMcpStreamsSource } from '@/utils/streams-attribution';
import { createStreamsAttribution } from '@lody/shared/streams-attribution';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  actionToolInputSchema,
  createToolHelpServer,
  defineToolAction,
  runToolAction,
} from './tool-help';
import { createSessionToolRegistrar, type SessionToolHandlers } from './session-tool-router';
import { CATALOG_COLLAPSE_KEY, HELP_SECTION_KEY } from './tool-signature';

const legacy = { [HELP_SECTION_KEY]: 'legacy' } as const;
const batch = { [HELP_SECTION_KEY]: 'batch' } as const;

describe('Lody command help over MCP', () => {
  it('loads full command documentation on demand without running the command or changing validation', async () => {
    const server = new McpServer({ name: 'lody-help-test', version: '1' });
    const tools = createToolHelpServer(server);
    const handlers: SessionToolHandlers = new Map();
    const register = createSessionToolRegistrar(
      tools,
      async (_name, _args, execute) => execute(),
      handlers
    );
    const workspaces: string[] = [];
    const description =
      'Create a Lody session. A local independent session uses the original project directory; a Tab shares the current worktree.';
    const summary = 'Delegate work to a new conversation with shared or isolated code.';
    register(
      'lody_session_create',
      {
        summary,
        title: 'Create a Lody session',
        description,
        inputSchema: z
          .object({
            projectId: z.string().trim().min(1).describe('Registered project id.'),
            workContext: z
              .object({
                kind: z.enum(['chat', 'local']).describe('Directory choice; rules in help.'),
                description: z.string().max(80).optional().describe('A field named description.'),
                at: z.string().datetime().optional(),
              })
              .strict()
              .optional()
              .describe('Independent directory.'),
          })
          .strict(),
      },
      async ({ projectId }) => {
        if (projectId === 'unavailable') {
          return {
            isError: true,
            structuredContent: { error: { code: 'PROJECT_NOT_FOUND', retryable: false } },
            content: [{ type: 'text', text: 'Project not found.' }],
          };
        }
        workspaces.push(projectId);
        return { content: [{ type: 'text', text: JSON.stringify({ projectId }) }] };
      }
    );
    const client = new Client({ name: 'help-test', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const { tools: catalog } = await client.listTools();
      const create = catalog.find(({ name }) => name === 'lody_session_create');
      // The help-first rule is stated once in server instructions, not per tool.
      expect(create?.description).toBe(summary);
      expect(create?.description).not.toContain('original project directory');
      // Eager schema: structure, bounds and top-level phrases only; nested prose is help-only.
      expect(create?.inputSchema).toEqual({
        type: 'object',
        properties: {
          projectId: { description: 'Registered project id.', type: 'string', minLength: 1 },
          workContext: {
            description: 'Independent directory.',
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['chat', 'local'] },
              description: { type: 'string', maxLength: 80 },
              at: { type: 'string', format: 'date-time' },
            },
            required: ['kind'],
            additionalProperties: false,
          },
        },
        required: ['projectId'],
        additionalProperties: false,
      });
      const help = CallToolResultSchema.parse(
        await client.callTool({
          name: 'lody_help',
          arguments: { command: 'lody_session_create' },
        })
      );
      const text = help.content.find((block) => block.type === 'text');
      if (!text || text.type !== 'text') throw new Error('Missing command help');
      expect(JSON.parse(text.text)).toEqual({
        command: 'lody_session_create',
        summary,
        description,
        fields: {
          'workContext.kind': 'Directory choice; rules in help.',
          'workContext.description': 'A field named description.',
        },
      });
      const full = CallToolResultSchema.parse(
        await client.callTool({
          name: 'lody_help',
          arguments: { command: 'lody_session_create', detail: 'full' },
        })
      );
      const fullText = full.content.find((block) => block.type === 'text');
      if (!fullText || fullText.type !== 'text') throw new Error('Missing full help');
      expect(JSON.parse(fullText.text)).toMatchObject({
        title: 'Create a Lody session',
        description,
        signature: [
          '{',
          '  projectId: string; // Registered project id.',
          '  workContext?: { // Independent directory.',
          '    kind: "chat" | "local"; // Directory choice; rules in help.',
          '    description?: string; // <=80 chars. A field named description.',
          '    at?: string; // date-time',
          '  };',
          '}',
        ].join('\n'),
      });
      const index = CallToolResultSchema.parse(
        await client.callTool({ name: 'lody_help', arguments: {} })
      );
      const indexText = index.content.find((block) => block.type === 'text');
      if (!indexText || indexText.type !== 'text') throw new Error('Missing help index');
      expect(JSON.parse(indexText.text)).toEqual({
        commands: [{ name: 'lody_session_create', summary }],
      });
      expect(
        await client.callTool({ name: 'lody_help', arguments: { command: '../private-file' } })
      ).toMatchObject({ isError: true });
      expect(workspaces).toEqual([]);

      const invalid = CallToolResultSchema.parse(
        await client.callTool({ name: 'lody_session_create', arguments: {} })
      );
      expect(invalid).toMatchObject({
        isError: true,
        content: expect.arrayContaining([
          expect.objectContaining({ type: 'text', text: expect.stringContaining('projectId') }),
          expect.objectContaining({
            type: 'text',
            text: expect.stringContaining('lody_help({command:"lody_session_create"})'),
          }),
        ]),
      });
      const daemonHandler = handlers.get('lody_session_create');
      if (!daemonHandler) throw new Error('Missing daemon command');
      await expect(daemonHandler({})).rejects.toMatchObject({
        issues: expect.arrayContaining([
          expect.objectContaining({ code: 'invalid_type', path: ['projectId'] }),
          expect.objectContaining({
            code: 'custom',
            message: expect.stringContaining('lody_help({command:"lody_session_create"})'),
          }),
        ]),
      });
      expect(workspaces).toEqual([]);
      const rejected = CallToolResultSchema.parse(
        await client.callTool({
          name: 'lody_session_create',
          arguments: { projectId: 'unavailable' },
        })
      );
      expect(rejected).toMatchObject({
        isError: true,
        structuredContent: { error: { code: 'PROJECT_NOT_FOUND', retryable: false } },
        content: expect.arrayContaining([
          { type: 'text', text: 'Project not found.' },
          expect.objectContaining({
            type: 'text',
            text: expect.stringContaining('lody_help({command:"lody_session_create"})'),
          }),
        ]),
      });
      expect(workspaces).toEqual([]);
      expect(
        await client.callTool({
          name: 'lody_session_create',
          arguments: { projectId: ' synthetic-project ' },
        })
      ).not.toMatchObject({ isError: true });
      expect(workspaces).toEqual(['synthetic-project']);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it('publishes an action tool thinly, serves each action from help and validates its real schema', async () => {
    const server = new McpServer({ name: 'lody-action-help-test', version: '1' });
    const renamed: string[] = [];
    const actions = {
      rename: defineToolAction({
        summary: 'Rename one Session.',
        description: 'Set a user-directed title.',
        inputSchema: z.object({ title: z.string().trim().min(1).max(200) }).strict(),
        run: async ({ title }) => {
          renamed.push(title);
          return { content: [{ type: 'text', text: 'renamed' }] };
        },
      }),
      pr_list: defineToolAction({
        summary: 'List pull requests of this Session.',
        description: 'Primary first.',
        inputSchema: z.object({}).strict(),
        run: async () => ({ content: [{ type: 'text', text: '[]' }] }),
      }),
    };
    createToolHelpServer(server).registerTool(
      'lody_session_manage',
      {
        summary: 'Manage Sessions.',
        description: 'Actions: rename and pr_list.',
        inputSchema: actionToolInputSchema(actions, ['rename']),
        actions,
      },
      (input) => runToolAction(actions, input)
    );
    const client = new Client({ name: 'action-help-test', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const help = async (args: Record<string, unknown>) => {
      const result = CallToolResultSchema.parse(
        await client.callTool({ name: 'lody_help', arguments: args })
      );
      const block = result.content.find((item) => item.type === 'text');
      if (!block || block.type !== 'text') throw new Error('Missing help');
      return { isError: result.isError === true, text: block.text };
    };
    try {
      const tool = (await client.listTools()).tools.find(
        ({ name }) => name === 'lody_session_manage'
      );
      expect(tool?.inputSchema).toEqual({
        type: 'object',
        properties: {
          action: {
            description: 'rename{title} | pr_list',
            type: 'string',
            enum: ['rename', 'pr_list'],
          },
          arguments: {
            description: 'Fields of the chosen action; lody_help({command, action}) lists them.',
            type: 'object',
            propertyNames: { type: 'string' },
            additionalProperties: {},
          },
        },
        required: ['action'],
        additionalProperties: false,
      });
      expect(JSON.stringify(tool)).not.toContain('200');

      const all = JSON.parse((await help({ command: 'lody_session_manage' })).text);
      expect(all.actions).toEqual([
        {
          action: 'rename',
          summary: 'Rename one Session.',
          description: 'Set a user-directed title.',
          arguments: 'title: string (1-200 chars)',
        },
        {
          action: 'pr_list',
          summary: 'List pull requests of this Session.',
          description: 'Primary first.',
          arguments: 'no fields',
        },
      ]);
      expect(
        JSON.parse(
          (await help({ command: 'lody_session_manage', action: 'rename', detail: 'full' })).text
        )
      ).toEqual({
        command: 'lody_session_manage',
        action: 'rename',
        summary: 'Rename one Session.',
        description: 'Set a user-directed title.',
        signature: '{\n  title: string; // 1-200 chars\n}',
      });
      expect(await help({ command: 'lody_session_manage', action: 'delete' })).toEqual({
        isError: true,
        text: 'Unknown action. lody_session_manage actions: rename, pr_list.',
      });
      expect((await help({ action: 'rename' })).isError).toBe(true);

      for (const args of [
        { action: 'rename' },
        { action: 'rename', arguments: { title: '  ' } },
        { action: 'rename', arguments: { title: 'x', sessionId: 'other' } },
      ]) {
        const invalid = CallToolResultSchema.parse(
          await client.callTool({ name: 'lody_session_manage', arguments: args })
        );
        expect(invalid.isError).toBe(true);
        const text = JSON.stringify(invalid.content);
        expect(text).toContain('rename fields: title: string (1-200 chars)');
        expect(text).toContain(
          'lody_help({command:\\"lody_session_manage\\",action:\\"rename\\"})'
        );
      }
      const unknown = CallToolResultSchema.parse(
        await client.callTool({
          name: 'lody_session_manage',
          arguments: { action: 'delete', arguments: {} },
        })
      );
      expect(JSON.stringify(unknown.content)).toContain(
        'lody_help({command:\\"lody_session_manage\\"})'
      );
      expect(renamed).toEqual([]);
      await client.callTool({
        name: 'lody_session_manage',
        arguments: { action: 'rename', arguments: { title: ' Review ' } },
      });
      expect(renamed).toEqual(['Review']);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it('serves batch and legacy fields only through their help sections, without relaxing validation', async () => {
    const server = new McpServer({ name: 'lody-help-sections-test', version: '1' });
    const received: unknown[] = [];
    const item = z
      .object({ prompt: z.string().min(1).describe('Item prompt.') })
      .strict()
      .meta({ title: 'Item' });
    createToolHelpServer(server).registerTool(
      'lody_session_create',
      {
        summary: 'Create.',
        description: 'Single-mode rules.',
        sections: { batch: 'Batch rules.', legacy: 'wait is legacy-only.' },
        inputSchema: z
          .object({
            prompt: z.string().optional().describe('Task.'),
            wait: z.boolean().optional().describe('Legacy wait.').meta(legacy),
            items: z
              .array(item)
              .max(20)
              .optional()
              .describe('Batch items.')
              .meta({ ...batch, [CATALOG_COLLAPSE_KEY]: 'Item fields: as single mode.' }),
          })
          .strict(),
      },
      async (args) => {
        received.push(args);
        return { content: [{ type: 'text', text: 'ok' }] };
      }
    );
    const client = new Client({ name: 'sections-test', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const help = async (args: Record<string, unknown>) => {
      const result = CallToolResultSchema.parse(
        await client.callTool({ name: 'lody_help', arguments: args })
      );
      const block = result.content.find((entry) => entry.type === 'text');
      if (!block || block.type !== 'text') throw new Error('Missing help');
      return result.isError === true ? { error: block.text } : JSON.parse(block.text);
    };
    try {
      const tool = (await client.listTools()).tools.find(
        ({ name }) => name === 'lody_session_create'
      );
      expect(tool?.inputSchema).toEqual({
        type: 'object',
        properties: {
          prompt: { description: 'Task.', type: 'string' },
          items: {
            description: 'Batch items. Item fields: as single mode.',
            type: 'array',
            maxItems: 20,
            items: { type: 'object' },
          },
        },
        required: [],
        additionalProperties: false,
      });
      expect(await help({ command: 'lody_session_create' })).toEqual({
        command: 'lody_session_create',
        summary: 'Create.',
        description: 'Single-mode rules.',
        sections: ['batch', 'legacy'],
      });
      expect((await help({ command: 'lody_session_create', detail: 'full' })).signature).toBe(
        [
          '{',
          '  prompt?: string; // Task.',
          '  items?: Item[]; // <=20 items. Batch items.',
          '}',
          'type Item = {',
          '  prompt: string; // Item prompt.',
          '};',
        ].join('\n')
      );
      expect(await help({ command: 'lody_session_create', section: 'legacy' })).toEqual({
        command: 'lody_session_create',
        section: 'legacy',
        description: 'wait is legacy-only.',
        signature: '{\n  wait?: boolean; // Legacy wait.\n}',
      });
      expect((await help({ command: 'lody_session_create', section: 'batch' })).description).toBe(
        'Batch rules.'
      );
      expect(
        await help({ command: 'lody_session_create', section: 'batch', detail: 'full' })
      ).toEqual({ error: 'Pass detail or section, not both.' });

      for (const args of [
        { wait: 'yes' },
        { items: [{}] },
        { items: Array(21).fill({ prompt: 'p' }) },
      ])
        expect(
          CallToolResultSchema.parse(
            await client.callTool({ name: 'lody_session_create', arguments: args })
          ).isError
        ).toBe(true);
      await client.callTool({
        name: 'lody_session_create',
        arguments: { wait: true, items: [{ prompt: 'p' }] },
      });
      expect(received).toEqual([{ wait: true, items: [{ prompt: 'p' }] }]);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it('includes command help in modern HTTP validation errors without executing work', async () => {
    const workspaces: string[] = [];
    const handler = createMcpHandler(() => {
      const server = new McpServer({ name: 'lody-help-http', version: '1' });
      createToolHelpServer(server).registerTool(
        'lody_session_create',
        {
          summary: 'Delegate work to a new conversation.',
          inputSchema: z.object({ projectId: z.string().min(1) }).strict(),
        },
        async ({ projectId }) => {
          workspaces.push(projectId);
          return { content: [{ type: 'text', text: 'Created' }] };
        }
      );
      return server;
    });
    try {
      const response = await handler.fetch(
        new Request('http://localhost/mcp', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'mcp-method': 'tools/call',
            'mcp-name': 'lody_session_create',
            'mcp-protocol-version': '2026-07-28',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'lody_session_create',
              arguments: {},
              _meta: {
                'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                'io.modelcontextprotocol/clientInfo': { name: 'help-test', version: '1' },
                'io.modelcontextprotocol/clientCapabilities': {},
              },
            },
          }),
        })
      );
      const result: unknown = await response.json();
      expect(JSON.stringify(result)).toContain('projectId');
      expect(JSON.stringify(result)).toContain('lody_help');
      expect(workspaces).toEqual([]);
    } finally {
      await handler.close();
    }
  });

  it('normalizes multi-type arrays and boolean consts in eager schemas without relaxing validation', async () => {
    const server = new McpServer({ name: 'lody-help-compat-test', version: '1' });
    const received: unknown[] = [];
    createToolHelpServer(server).registerTool(
      'lody_compat_probe',
      {
        summary: 'Probe eager schema normalization.',
        inputSchema: z
          .object({
            options: z
              .record(z.string().min(1), z.union([z.string(), z.boolean()]))
              .optional()
              .describe('String or boolean values.'),
            cursor: z.string().nullable().optional().describe('Nullable cursor.'),
            wait: z.literal(true).optional().describe('Legacy wait flag.'),
            kind: z.literal('chat').describe('Discriminator.'),
          })
          .strict(),
      },
      async (args) => {
        received.push(args);
        return { content: [{ type: 'text', text: 'ok' }] };
      }
    );
    const client = new Client({ name: 'compat-test-client', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const { tools } = await client.listTools();
      const probe = tools.find(({ name }) => name === 'lody_compat_probe');
      expect(probe?.inputSchema).toEqual({
        type: 'object',
        properties: {
          options: {
            description: 'String or boolean values.',
            type: 'object',
            propertyNames: { type: 'string', minLength: 1 },
            additionalProperties: { anyOf: [{ type: 'string' }, { type: 'boolean' }] },
          },
          cursor: {
            description: 'Nullable cursor.',
            type: ['string', 'null'],
          },
          wait: {
            description: 'Legacy wait flag.',
            type: 'boolean',
          },
          kind: {
            description: 'Discriminator.',
            type: 'string',
            const: 'chat',
          },
        },
        required: ['kind'],
        additionalProperties: false,
      });

      const badOption = CallToolResultSchema.parse(
        await client.callTool({
          name: 'lody_compat_probe',
          arguments: { kind: 'chat', options: { bad: 123 } },
        })
      );
      expect(badOption.isError).toBe(true);

      const badWait = CallToolResultSchema.parse(
        await client.callTool({
          name: 'lody_compat_probe',
          arguments: { kind: 'chat', wait: false },
        })
      );
      expect(badWait.isError).toBe(true);
      expect(received).toEqual([]);

      const ok = CallToolResultSchema.parse(
        await client.callTool({
          name: 'lody_compat_probe',
          arguments: { kind: 'chat', wait: true, options: { mode: 'fast', enabled: true } },
        })
      );
      expect(ok.isError).not.toBe(true);
      expect(received).toEqual([
        { kind: 'chat', wait: true, options: { mode: 'fast', enabled: true } },
      ]);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it('publishes explicit required: [] without $schema on lody_help and ignores null optional fields without dropping nullable values or strict checks', async () => {
    const server = new McpServer({ name: 'lody-null-optional-test', version: '1' });
    const tools = createToolHelpServer(server);
    const handlers: SessionToolHandlers = new Map();
    const register = createSessionToolRegistrar(
      tools,
      async (_name, _args, execute) => execute(),
      handlers
    );
    const calls: unknown[] = [];
    const manageCalls: unknown[] = [];
    register(
      'lody_mode_probe',
      {
        summary: 'Probe optional null compatibility.',
        sections: { batch: 'Batch rules.' },
        inputSchema: z
          .object({
            sessionId: z.string().min(1).optional(),
            cursor: z.string().nullable().optional(),
            workContext: z
              .discriminatedUnion('kind', [
                z.object({ kind: z.literal('chat') }).strict(),
                z
                  .object({
                    kind: z.literal('github'),
                    repo: z.string().min(1),
                    branch: z.string().min(1).optional(),
                  })
                  .strict(),
              ])
              .optional(),
            items: z
              .array(
                z.object({ sessionId: z.string().min(1), label: z.string().optional() }).strict()
              )
              .optional()
              .meta(batch),
          })
          .strict()
          .superRefine((value, ctx) => {
            if (value.sessionId !== undefined && value.items !== undefined) {
              ctx.addIssue({ code: 'custom', message: 'sessionId conflicts with items' });
            }
          }),
      },
      async (args) => {
        calls.push(args);
        return { content: [{ type: 'text', text: JSON.stringify(args) }] };
      }
    );
    const actions = {
      set_parent: defineToolAction({
        summary: 'Set parent.',
        description: 'Attach or detach.',
        inputSchema: z
          .object({
            sessionId: z.string().min(1).optional(),
            parentConversationId: z.string().min(1).nullable(),
          })
          .strict(),
        run: async (args) => {
          manageCalls.push(args);
          return { content: [{ type: 'text', text: JSON.stringify(args) }] };
        },
      }),
    };
    register(
      'lody_action_probe',
      {
        summary: 'Probe action nullable compatibility.',
        inputSchema: actionToolInputSchema(actions),
        actions,
      },
      (input) => runToolAction(actions, input)
    );

    const client = new Client({ name: 'null-optional-client', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const help = async (args: Record<string, unknown>) => {
      const result = CallToolResultSchema.parse(
        await client.callTool({ name: 'lody_help', arguments: args })
      );
      const block = result.content.find((entry) => entry.type === 'text');
      if (!block || block.type !== 'text') throw new Error('Missing help');
      return { isError: result.isError === true, text: block.text };
    };
    try {
      const catalog = (await client.listTools()).tools;
      const helpTool = catalog.find(({ name }) => name === 'lody_help');
      expect(helpTool?.inputSchema).toMatchObject({ type: 'object', required: [] });
      expect(helpTool?.inputSchema).not.toHaveProperty('$schema');

      const probeTool = catalog.find(({ name }) => name === 'lody_mode_probe');
      expect(probeTool?.inputSchema).toMatchObject({ type: 'object', required: [] });

      // Clients filling every schema field with null still resolve index, detail, and section cleanly.
      const index = await help({ command: null, action: null, detail: null, section: null });
      expect(index.isError).toBe(false);
      expect(JSON.parse(index.text).commands.map((c: { name: string }) => c.name)).toContain(
        'lody_mode_probe'
      );
      expect(
        (await help({ command: 'lody_mode_probe', action: null, detail: 'full', section: null }))
          .isError
      ).toBe(false);
      expect(
        (await help({ command: 'lody_mode_probe', action: null, detail: null, section: 'batch' }))
          .isError
      ).toBe(false);
      // Real mutual exclusion and unknown keys (even null) still fail closed.
      expect(await help({ command: 'lody_mode_probe', detail: 'full', section: 'batch' })).toEqual({
        isError: true,
        text: 'Pass detail or section, not both.',
      });
      expect((await help({ command: 'lody_mode_probe', extra: null })).isError).toBe(true);

      // Single mode with explicit nulls on optional fields and nested union optionals succeeds,
      // while preserving explicitly nullable `cursor: null`.
      const single = CallToolResultSchema.parse(
        await client.callTool({
          name: 'lody_mode_probe',
          arguments: {
            sessionId: 'sess-1',
            cursor: null,
            workContext: { kind: 'github', repo: 'owner/repo', branch: null },
            items: null,
          },
        })
      );
      expect(single.isError).not.toBe(true);
      expect(calls[0]).toEqual({
        sessionId: 'sess-1',
        cursor: null,
        workContext: { kind: 'github', repo: 'owner/repo' },
      });

      // Batch mode with null single-mode field and null item optional field succeeds via daemon IPC too.
      const daemonHandler = handlers.get('lody_mode_probe');
      if (!daemonHandler) throw new Error('Missing daemon handler');
      await daemonHandler({
        sessionId: null,
        items: [{ sessionId: 'sess-2', label: null }],
      });
      expect(calls[1]).toEqual({ items: [{ sessionId: 'sess-2' }] });

      // Real conflict and unknown null key remain rejected.
      expect(
        CallToolResultSchema.parse(
          await client.callTool({
            name: 'lody_mode_probe',
            arguments: { sessionId: 'sess-1', items: [{ sessionId: 'sess-2' }] },
          })
        ).isError
      ).toBe(true);
      expect(
        CallToolResultSchema.parse(
          await client.callTool({
            name: 'lody_mode_probe',
            arguments: { sessionId: 'sess-1', unknownKey: null },
          })
        ).isError
      ).toBe(true);

      // Action tool strips optional null (`sessionId: null`) while preserving nullable `parentConversationId: null`.
      const detached = CallToolResultSchema.parse(
        await client.callTool({
          name: 'lody_action_probe',
          arguments: {
            action: 'set_parent',
            arguments: { sessionId: null, parentConversationId: null },
          },
        })
      );
      expect(detached.isError).not.toBe(true);
      expect(manageCalls).toEqual([{ parentConversationId: null }]);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});

async function cloudInstallation() {
  const root = await mkdtemp(join(tmpdir(), 'streams-consent-'));
  useTestDataDirectory(root);
  vi.stubEnv('LODY_PLATFORM', 'cloud');
  vi.stubEnv('DO_NOT_TRACK', '0');
  vi.stubEnv('LODY_DISABLE_USAGE_SHARING', 'false');
  writeUsageSharing(true);
  return async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  };
}

it('gates existing CLI and MCP transports across preference and environment changes', async () => {
  const cleanup = await cloudInstallation();
  const target = 'https://gateway.example.test/ds/lody/synthetic';
  const tags: Array<string | null> = [];
  const { fetch: send } = createStreamsAttribution(cliStreamsHost, {
    target,
    fetch: async (_, init) => {
      const headers = new Headers(init?.headers);
      expect(headers.get('X-Loro-Client')).toContain('sdk=js');
      tags.push(headers.get('X-Loro-Context'));
      return new Response(null);
    },
  });
  const chat = () => withMcpStreamsSource('lody_session_chat', () => send(target));
  try {
    await chat();
    syncAccountUsageSharing(false);
    await chat();
    await send(target);
    await withMcpStreamsSource('lody_session_history', async () => {
      writeUsageSharing(true);
      await send(target);
    });
    await chat();
    expect(tags[0]).toContain('entry=mcp;action=session_chat');
    expect(tags.slice(1, 3)).toEqual([null, null]);
    expect(tags[3]).not.toContain('session_history');
    expect(tags[4]).toContain('entry=mcp;action=session_chat');
    expect(tags[4]).not.toContain(tags[0]!.match(/instance=[a-f0-9]+/u)![0]);
    // Explicit values also work in shared Vitest workers where a previous
    // suite replaced process.env and stubEnv(undefined) deletes from the old object.
    for (const [key, disabled, enabled] of [
      ['DO_NOT_TRACK', '1', '0'],
      ['LODY_DISABLE_USAGE_SHARING', 'true', 'false'],
      ['LODY_PLATFORM', 'local', 'cloud'],
    ] as const) {
      vi.stubEnv(key, disabled);
      await chat();
      expect(tags.at(-1)).toBeNull();
      await send(target);
      expect(tags.at(-1)).toBeNull();
      vi.stubEnv(key, enabled);
      await chat();
      expect(tags.at(-1)).toContain('entry=mcp;action=session_chat');
    }

    tags.length = 0;
    await withMcpStreamsSource('lody_session_history', async () => {
      await send(target);
      writeUsageSharing(false);
      await send(target);
      writeUsageSharing(true);
      await send(target);
    });
    expect(tags[0]).toContain('entry=mcp;action=session_history');
    expect(tags[1]).toBeNull();
    expect(tags[2]).toContain('entry=background;action=sync');
    expect(tags[2]).not.toContain(tags[0]!.match(/sync=[a-f0-9]+/u)![0]);
  } finally {
    await cleanup();
  }
});

it('attributes concurrent daemon Session tool reads and retires their source on return', async () => {
  const cleanup = await cloudInstallation();
  const server = new McpServer({ name: 'synthetic', version: '1' });
  const handlers: SessionToolHandlers = new Map();
  const register = createSessionToolRegistrar(
    createToolHelpServer(server),
    async (_name, _args, execute) => execute(),
    handlers
  );
  const tags: string[] = [];
  const target = 'https://gateway.example.test/ds/lody/synthetic';
  const { fetch: send } = createStreamsAttribution(
    { ...cliStreamsHost, runtime: 'daemon' },
    {
      target,
      fetch: async (_, init) => {
        tags.push(new Headers(init?.headers).get('X-Loro-Context')!);
        return new Response(null);
      },
    }
  );
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const later = Promise.withResolvers<void>();
  let background: Promise<Response> | undefined;
  for (const name of ['lody_session_history', 'lody_session_status_many']) {
    register(
      name,
      { title: 'Read', summary: 'Read', description: 'Read', inputSchema: z.object({}) },
      async () => {
        if (name === 'lody_session_history') {
          entered.resolve();
          await release.promise;
          background = later.promise.then(() => send(target));
        }
        await send(target);
        return { content: [] };
      }
    );
  }
  try {
    const read = handlers.get('lody_session_history')!({});
    await entered.promise;
    await handlers.get('lody_session_status_many')!({});
    release.resolve();
    await read;
    later.resolve();
    await background;
    await send(target);
    expect(tags.map((tag) => tag.split(';phase')[0])).toEqual([
      'entry=mcp;action=session_status',
      'entry=mcp;action=session_history',
      'entry=background;action=sync',
      'entry=cli;action=sync',
    ]);
  } finally {
    await cleanup();
    await server.close();
  }
});
