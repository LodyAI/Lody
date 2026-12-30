import { createHistoryWriter } from '@lody/shared/history-writer';
import { LoroRepo } from 'loro-repo';
import {
  runWithSessionCommandEnvironment,
  type SessionCommandEnvironment,
} from '@/lib/session-command-environment';
import { LoroDoc, LoroMap } from 'loro-crdt';
import { createLoroSessionData } from '@lody/shared/session-data';
import path from 'path';
import os from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  AGENT_ROLE_VERSION,
  SESSION_FILE_MAX_COUNT,
  SESSION_IMAGE_MAX_COUNT,
  getStaticBuiltinAcpCapabilities,
  getSessionRoomId,
  workspaceFlockKeys,
  type AgentConfigId,
  type AgentConfigMeta,
  type AcpCapabilityCacheEntry,
  type AgentRole,
  type AgentRoleId,
  type MachineId,
  type SessionId,
  type SessionTurnInputConfig,
  type WorkspaceId,
} from '@lody/shared';
import {
  LocalDaemonAvailabilityError,
  WORKSPACE_SYNC_UNAVAILABLE_MESSAGE,
  WorkspaceSyncUnavailableError,
} from '@/lib/command-runtime';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import {
  getLodyOperationStorePath,
  LodyOperationStore,
  LodyOperationStoreError,
} from '@/orchestration/operation-store';
import {
  AgentConfigAmbiguousError,
  applyAgentRunConfigSelection,
  rankAgentConfigCandidates,
  resolveEffectiveSessionCreateDispatchConfig,
  validateTurnConfigOptionValues,
  validateTurnModeAndModel,
} from '@/commands/session';

import {
  LODY_HELP_FIRST_COMMANDS,
  normalizeToolInput,
  registeredCommandSchemas,
} from './tool-help';
import { allDescriptions } from './tool-signature';
import {
  __lodyMcpServerInternals,
  buildLodyMcpServer,
  buildSessionToolServer,
  runWithMcpSessionContext,
} from './lody-mcp-server';

const {
  FeedbackToolInputSchema,
  FileUploadToolInputSchema,
  SessionCreateOptionsToolInputSchema,
  SessionCreateToolInputSchema,
  SessionCreateManyToolInputSchema,
  SessionCreateCombinedToolInputSchema,
  SessionChatToolInputSchema,
  SessionChatManyToolInputSchema,
  SessionChatCombinedToolInputSchema,
  SessionCancelToolInputSchema,
  SessionHistoryToolInputSchema,
  SessionListToolInputSchema,
  SessionRenameToolInputSchema,
  SessionRenameManyToolInputSchema,
  SessionStatusManyToolInputSchema,
  mcpErrorResult,
  assertDifferentMcpSession,
  assertBatchSize,
  resolveSessionRenameItems,
  applySessionRenameItems,
  persistSessionRenameItems: persistWithAdmission,
  buildWaitErrorResponse,
  buildMcpCreateOptions,
  bindMcpCreateContext,
  buildMcpTurnDispatchConfig,
  composeAgentRolePrompt,
  loadWorkspaceAgentRoleCatalog,
  resolveMcpSessionCreate,
  buildResolvedMcpCreateCanonicalCommand,
  summarizeAgentConfig,
  getSessionContext,
  resolveOperationStorePathForContext,
  resolveUploadPath,
  buildInvocationIdentity,
  summarizeProjectRefForMcp,
  resolveSessionExecutionSnapshot,
  makeMachineLivenessLookupForMcp,
  truncateUtf8HeadTail,
} = __lodyMcpServerInternals;
const persistSessionRenameItems = (
  manager: LoroDocumentManager,
  items: Parameters<typeof persistWithAdmission>[1],
  reason: string
) =>
  persistWithAdmission(
    manager,
    items,
    reason,
    async (id) =>
      ({ ...(await manager.repo.getDocMeta(getSessionRoomId(id)))!.meta, id }) as SessionMeta
  );

const createMcpContext = (): ReturnType<typeof getSessionContext> => ({
  machineId: 'machine-id',
  workspaceId: 'workspace-id',
  sessionId: 'current-session-id',
  localControlSocketPath: '/tmp/lody-control.sock',
  workdir: '/tmp/workspace',
});

const agentRole = (overrides: Partial<AgentRole> = {}): AgentRole => ({
  v: AGENT_ROLE_VERSION,
  id: 'reviewer' as AgentRoleId,
  ownerUserId: 'user-1',
  visibility: 'private',
  name: 'Reviewer',
  machineId: 'remote-machine' as MachineId,
  agentConfigId: 'claude-opus' as AgentConfigId,
  runConfig: {},
  revision: 7,
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
});

const createCapability = (agentType: 'codex' | 'grok' | 'claude'): AcpCapabilityCacheEntry => {
  const capability = getStaticBuiltinAcpCapabilities('builtin', agentType);
  if (!capability) throw new Error('Missing synthetic capability fixture');
  return { ...capability, cliType: 'builtin', agentType, fetchedAt: 1 };
};

const resolveCreateConfig = (
  input: Parameters<typeof buildMcpTurnDispatchConfig>[0],
  capability: AcpCapabilityCacheEntry
) => {
  const requested = applyAgentRunConfigSelection(buildMcpTurnDispatchConfig(input), capability);
  validateTurnModeAndModel(requested.config, capability);
  validateTurnConfigOptionValues(
    requested.config.configOptionValues,
    capability,
    requested.validatedConfigIds
  );
  return requested.config;
};

describe('shared Operation store path', () => {
  // Regression: the daemon-hosted HTTP MCP transport carries its session
  // context in AsyncLocalStorage and its process has no LODY_MCP_MACHINE_ID,
  // so an env-derived store path silently falls back to the 'local' store that
  // no daemon coordinator reconciles — accepted Operations never finish and
  // the requester Session never receives its completion turn.
  it('resolves the coordinator-visible store from the context machineId without env', () => {
    const savedEnv = {
      LODY_MCP_MACHINE_ID: process.env.LODY_MCP_MACHINE_ID,
      LODY_PREVIEW_MCP_MACHINE_ID: process.env.LODY_PREVIEW_MCP_MACHINE_ID,
    };
    delete process.env.LODY_MCP_MACHINE_ID;
    delete process.env.LODY_PREVIEW_MCP_MACHINE_ID;
    try {
      const context = { ...createMcpContext(), machineId: 'http-host-machine-id' };
      const storePath = runWithMcpSessionContext(context, () =>
        resolveOperationStorePathForContext()
      );
      // Same path the daemon coordinator opens for this machine id...
      expect(storePath).toBe(getLodyOperationStorePath(context.machineId));
      // ...and NOT the legacy 'local'-keyed store nobody reconciles.
      expect(storePath).not.toBe(getLodyOperationStorePath('local'));
    } finally {
      for (const [name, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

const listPublishedToolNames = async (): Promise<string[]> => {
  const server = buildLodyMcpServer();
  const client = new Client({ name: 'mcp-catalog-test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    return (await client.listTools()).tools.map((tool) => tool.name);
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
};

describe('Lody MCP tool catalog', () => {
  it('serves Skills discovery and on-demand content through the App modern HTTP handler', async () => {
    const handler = createMcpHandler(buildLodyMcpServer);
    const request = async (method: string, params: Record<string, unknown> = {}) => {
      const response = await handler.fetch(
        new Request('http://localhost/mcp', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'mcp-method': method,
            'mcp-protocol-version': '2026-07-28',
            ...(typeof params.name === 'string' ? { 'mcp-name': params.name } : {}),
            ...(method === 'resources/read' && typeof params.uri === 'string'
              ? { 'mcp-name': params.uri }
              : {}),
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method,
            params: {
              ...params,
              _meta: {
                'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                'io.modelcontextprotocol/clientInfo': { name: 'lody-test', version: '1' },
                'io.modelcontextprotocol/clientCapabilities': {},
              },
            },
          }),
        })
      );
      const body: unknown = await response.json();
      expect(response.status, JSON.stringify(body)).toBe(200);
      return body;
    };
    try {
      expect(await request('server/discover')).toMatchObject({
        result: {
          capabilities: { resources: {}, extensions: { 'io.modelcontextprotocol/skills': {} } },
        },
      });
      expect(await request('skills/list')).toMatchObject({
        result: {
          resultType: 'complete',
          cacheScope: 'public',
          ttlMs: 300_000,
          skills: [
            {
              uri: 'skill://lody-automations/SKILL.md',
              frontmatter: { name: 'lody-automations' },
              resources: expect.any(Array),
            },
            {
              uri: 'skill://lody-connectors/SKILL.md',
              frontmatter: { name: 'lody-connectors' },
              resources: expect.any(Array),
            },
            {
              uri: 'skill://genui/SKILL.md',
              frontmatter: { name: 'genui' },
              resources: expect.any(Array),
            },
            {
              uri: 'skill://lody/SKILL.md',
              frontmatter: { name: 'lody' },
              resources: expect.any(Array),
            },
          ],
        },
      });
      expect(
        await request('skills/get', { uri: 'skill://lody-automations/SKILL.md' })
      ).toMatchObject({
        result: {
          resultType: 'complete',
          skill: { uri: 'skill://lody-automations/SKILL.md' },
        },
      });
      expect(await request('skills/get', { uri: 'skill://lody/SKILL.md' })).toMatchObject({
        result: {
          resultType: 'complete',
          skill: { uri: 'skill://lody/SKILL.md', frontmatter: { name: 'lody' } },
        },
      });
      expect(
        await request('resources/read', {
          uri: 'skill://lody-automations/references/commands.schema.json',
        })
      ).toMatchObject({
        result: {
          contents: [{ mimeType: 'application/json', text: expect.any(String) }],
        },
      });
      expect(
        await request('resources/read', {
          uri: 'skill://lody-automations/SKILL.md',
        })
      ).toMatchObject({
        result: {
          contents: [{ mimeType: 'text/markdown', text: expect.any(String) }],
        },
      });
      expect(
        await request('resources/read', {
          uri: 'skill://lody/SKILL.md',
        })
      ).toMatchObject({
        result: {
          contents: [{ mimeType: 'text/markdown', text: expect.any(String) }],
        },
      });
      expect(
        await request('resources/read', {
          uri: 'skill://lody/references/source-and-troubleshooting.md',
        })
      ).toMatchObject({
        result: {
          contents: [{ mimeType: 'text/markdown', text: expect.any(String) }],
        },
      });
    } finally {
      await handler.close();
    }
  });

  // Guards the published names: every name costs eager context in each Lody-started Agent,
  // and paired single/batch or get/list tools are merged into one tool per job.
  it('publishes exactly the merged Lody tool catalog, with no Task family', async () => {
    const names = await listPublishedToolNames();
    expect([...names].sort()).toEqual([
      'lody_agent_role',
      'lody_automation',
      'lody_catalog',
      'lody_feedback',
      'lody_help',
      'lody_mcp_configure',
      'lody_operation',
      'lody_operation_cancel',
      'lody_report_preview_candidate',
      'lody_schedule',
      'lody_session_cancel',
      'lody_session_chat',
      'lody_session_create',
      'lody_session_create_options',
      'lody_session_history',
      'lody_session_list',
      'lody_session_manage',
      'lody_session_queue',
      'lody_session_status_many',
      'lody_simulator_preview',
      'lody_today',
      'lody_today_edit',
      'lody_upload',
    ]);
    expect(names.filter((name) => name.startsWith('lody_task_'))).toEqual([]);
    expect(names).toEqual(expect.arrayContaining([...LODY_HELP_FIRST_COMMANDS]));
  });

  it('serves every field description from the catalog, default help or a help section', async () => {
    const server = buildLodyMcpServer();
    const client = new Client({ name: 'help-coverage-test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const read = async (args: Record<string, unknown>) => {
      const result = CallToolResultSchema.parse(
        await client.callTool({ name: 'lody_help', arguments: args })
      );
      const block = result.content.find((item) => item.type === 'text');
      if (!block || block.type !== 'text' || result.isError) throw new Error('Missing help');
      return JSON.parse(block.text) as { sections?: string[]; actions?: unknown[] };
    };
    try {
      const { tools } = await client.listTools();
      const missing: string[] = [];
      for (const { command, schema, actions } of registeredCommandSchemas(server)) {
        const tool = tools.find(({ name }) => name === command);
        const help = await read({ command });
        const sections = await Promise.all(
          (help.sections ?? []).map((section) => read({ command, section }))
        );
        const reachable = JSON.stringify([tool, help, sections]);
        const texts = [schema, ...Object.values(actions)].flatMap(allDescriptions);
        for (const text of new Set(texts))
          if (!reachable.includes(JSON.stringify(text).slice(1, -1)))
            missing.push(`${command}: ${text}`);
      }
      expect(missing).toEqual([]);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it('restricts settle to explicit user requests in instructions, tool discovery, and help', async () => {
    const server = buildLodyMcpServer();
    const client = new Client({ name: 'settle-guidance-test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const readHelp = async (args: Record<string, unknown>) => {
      const result = CallToolResultSchema.parse(
        await client.callTool({ name: 'lody_help', arguments: args })
      );
      const block = result.content.find((item) => item.type === 'text');
      if (!block || block.type !== 'text' || result.isError) throw new Error('Missing help');
      return JSON.parse(block.text) as { summary?: string; description?: string };
    };
    try {
      const settleGuidance =
        'Do not automatically settle completed sub-conversations; call lody_session_manage(action="settle") only when the user explicitly asks.';
      expect(client.getInstructions()).toContain(settleGuidance);
      const { tools } = await client.listTools();
      const manageTool = tools.find((tool) => tool.name === 'lody_session_manage');
      expect(manageTool?.description).toContain('only on explicit user request');
      const manageHelp = await readHelp({ command: 'lody_session_manage' });
      expect(manageHelp.summary).toContain('only on explicit user request');
      expect(manageHelp.description).toContain(
        'only when the user explicitly asks, never automatically after sub-conversations finish'
      );
      const settleHelp = await readHelp({ command: 'lody_session_manage', action: 'settle' });
      expect(settleHelp.summary).toContain('only when the user explicitly asks');
      expect(settleHelp.description).toContain(
        'Use only when the user explicitly asks to settle conversations; do not automatically settle completed sub-conversations on your own.'
      );
      for (const command of ['lody_session_create', 'lody_session_chat']) {
        const help = await readHelp({ command });
        expect(help.description).toContain(settleGuidance);
      }
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  // Clients may auto-approve read-only tools, so reads never share a tool with writes.
  it('keeps every read-only family in a read-only tool', async () => {
    const server = buildLodyMcpServer();
    const client = new Client({ name: 'read-only-test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const { tools } = await client.listTools();
      expect(
        tools
          .filter((tool) => tool.annotations?.readOnlyHint === true)
          .map((tool) => tool.name)
          .sort()
      ).toEqual(['lody_catalog', 'lody_help', 'lody_operation', 'lody_today']);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it('publishes cross-client compatible JSON Schemas across the entire Lody MCP catalog', async () => {
    const server = buildLodyMcpServer();
    const client = new Client({ name: 'schema-compat-test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const { tools } = await client.listTools();
      const violations: string[] = [];
      const inspect = (node: unknown, path: string, inSchemaMap = false) => {
        if (Array.isArray(node)) {
          node.forEach((item, index) => inspect(item, `${path}[${index}]`, false));
          return;
        }
        if (!node || typeof node !== 'object') return;
        const record = node as Record<string, unknown>;
        if (!inSchemaMap) {
          if (
            Array.isArray(record.type) &&
            record.type.filter((entry) => entry !== 'null').length > 1
          ) {
            violations.push(`${path}.type=${JSON.stringify(record.type)}`);
          }
          if (typeof record.const === 'boolean') {
            violations.push(`${path}.const=${JSON.stringify(record.const)}`);
          }
        }
        for (const [key, value] of Object.entries(record)) {
          if (key === 'const' || key === 'default' || key === 'enum' || key === 'examples') {
            continue;
          }
          const nextIsMap =
            !inSchemaMap &&
            (key === 'properties' ||
              key === 'patternProperties' ||
              key === 'dependentSchemas' ||
              key === '$defs' ||
              key === 'definitions');
          inspect(value, `${path}.${key}`, nextIsMap);
        }
      };

      for (const tool of tools) {
        inspect(tool.inputSchema, tool.name);
        expect(Array.isArray(tool.inputSchema.required), `${tool.name}.required`).toBe(true);
        expect(tool.inputSchema, `${tool.name}.$schema`).not.toHaveProperty('$schema');
      }
      expect(violations).toEqual([]);

      for (const allOptionalName of [
        'lody_help',
        'lody_session_chat',
        'lody_session_create',
        'lody_session_create_options',
        'lody_session_history',
        'lody_session_list',
      ]) {
        const entry = tools.find((tool) => tool.name === allOptionalName);
        expect(entry?.inputSchema.required, `${allOptionalName}.required`).toEqual([]);
      }

      const createTool = tools.find((tool) => tool.name === 'lody_session_create');
      const createProperties = (
        createTool?.inputSchema as { properties?: Record<string, Record<string, unknown>> }
      )?.properties;
      expect(createProperties).not.toHaveProperty('wait');
      expect(createProperties).not.toHaveProperty('timeoutSeconds');
      expect(createProperties).toMatchObject({
        configOptionValues: { type: 'object', additionalProperties: {} },
        defaults: { type: 'object' },
        items: { type: 'array', maxItems: 20, items: { type: 'object' } },
      });
      expect(createProperties?.defaults).not.toHaveProperty('properties');
      const chatTool = tools.find((tool) => tool.name === 'lody_session_chat');
      expect(chatTool?.inputSchema).toMatchObject({
        properties: { items: { maxItems: 20, items: { properties: { sessionId: {} } } } },
      });
      expect(chatTool?.inputSchema).not.toHaveProperty('properties.wait');

      expect(
        SessionCreateCombinedToolInputSchema.safeParse({
          operationId: 'op-bad-config-value',
          prompt: 'run',
          configOptionValues: { fast: 123 },
        }).success
      ).toBe(false);
      expect(
        SessionCreateCombinedToolInputSchema.safeParse({
          operationId: 'op-bad-batch-config-value',
          items: [{ prompt: 'run', configOptionValues: { nested: { a: 1 } } }],
        }).success
      ).toBe(false);
      expect(
        SessionCreateCombinedToolInputSchema.safeParse({
          prompt: 'run',
          wait: false,
        }).success
      ).toBe(false);

      // Single/batch chat calls from clients emitting explicit nulls for optional fields must not trip mode switches.
      const singleChatNormalized = normalizeToolInput(SessionChatCombinedToolInputSchema, {
        operationId: 'op-chat-nulls',
        sessionId: 'sess-1',
        prompt: 'hello',
        deliveryMode: null,
        mcpServerIds: null,
        deadlineSeconds: null,
        quotes: null,
        attachments: null,
        defaults: null,
        items: null,
      });
      expect(SessionChatCombinedToolInputSchema.safeParse(singleChatNormalized).success).toBe(true);

      const batchChatNormalized = normalizeToolInput(SessionChatCombinedToolInputSchema, {
        operationId: 'op-chat-batch-nulls',
        sessionId: null,
        prompt: null,
        deliveryMode: null,
        mcpServerIds: null,
        deadlineSeconds: null,
        quotes: null,
        attachments: null,
        defaults: null,
        items: [{ sessionId: 'sess-1', prompt: 'hello', label: null, deliveryMode: null }],
      });
      expect(SessionChatCombinedToolInputSchema.safeParse(batchChatNormalized).success).toBe(true);

      const conflictingChatNormalized = normalizeToolInput(SessionChatCombinedToolInputSchema, {
        operationId: 'op-chat-conflict',
        sessionId: 'sess-1',
        prompt: 'hello',
        items: [{ sessionId: 'sess-2', prompt: 'world' }],
      });
      expect(SessionChatCombinedToolInputSchema.safeParse(conflictingChatNormalized).success).toBe(
        false
      );
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});

describe('merged single/batch and get/list tool modes', () => {
  const {
    SessionCreateCombinedToolInputSchema: create,
    SessionChatCombinedToolInputSchema: chat,
    SessionRenameCombinedToolInputSchema: rename,
    OperationToolInputSchema: operation,
    UploadToolInputSchema: upload,
  } = __lodyMcpServerInternals;
  const ok = (schema: z.ZodType, value: unknown) => schema.safeParse(value).success;

  it('keeps single-create-only fields out of batch mode and batch fields out of single mode', () => {
    const items = [{ prompt: 'review', useCurrentSessionAsParent: false }];
    expect(ok(create, { operationId: 'batch-1', items })).toBe(true);
    expect(ok(create, { operationId: 'batch-1', defaults: { prompt: 'x' }, items: [{}] })).toBe(
      true
    );
    expect(ok(create, { items })).toBe(false);
    for (const extra of [
      { attachments: ['a.png'] },
      { resume: true },
      { wait: true },
      { prompt: 'top-level prompt' },
      { machineId: 'machine-1' },
    ])
      expect(ok(create, { operationId: 'batch-1', items, ...extra })).toBe(false);
    expect(ok(create, { operationId: 'single-1', prompt: 'review' })).toBe(true);
    expect(ok(create, { operationId: 'single-1', resume: true })).toBe(true);
    expect(ok(create, { operationId: 'single-1', attachments: ['a.png'] })).toBe(true);
  });

  it('keeps quotes, attachments and sessionId out of batch chat', () => {
    const items = [{ sessionId: 's-1', prompt: 'continue' }];
    expect(ok(chat, { operationId: 'chat-1', items })).toBe(true);
    for (const extra of [
      { sessionId: 's-1' },
      { quotes: [{ messageId: 'm-1' }] },
      { attachments: ['a.log'] },
      { wait: true },
    ])
      expect(ok(chat, { operationId: 'chat-1', items, ...extra })).toBe(false);
    expect(ok(chat, { operationId: 'chat-1', sessionId: 's-1', prompt: 'continue' })).toBe(true);
    expect(ok(chat, { operationId: 'chat-1', prompt: 'continue' })).toBe(false);
  });

  it('renames one Session or a unique batch, never both', () => {
    expect(ok(rename, { title: 'New' })).toBe(true);
    expect(ok(rename, { items: [{ sessionId: 'a', title: 'A' }] })).toBe(true);
    expect(ok(rename, { title: 'New', items: [{ sessionId: 'a', title: 'A' }] })).toBe(false);
    expect(
      ok(rename, {
        items: [
          { sessionId: 'a', title: 'A' },
          { sessionId: 'a', title: 'B' },
        ],
      })
    ).toBe(false);
  });

  it('reads one Operation, one batch page or a list, each with its own bounds', () => {
    const batchId = '00000000-0000-4000-8000-000000000001';
    expect(ok(operation, { operationId: 'op-1' })).toBe(true);
    expect(ok(operation, { batchId, limit: 50 })).toBe(true);
    expect(ok(operation, { batchId, limit: 51 })).toBe(false);
    expect(ok(operation, { state: 'active', limit: 100 })).toBe(true);
    expect(ok(operation, { operationId: 'op-1', batchId })).toBe(false);
    expect(ok(operation, { operationId: 'op-1', limit: 5 })).toBe(false);
    expect(ok(operation, { batchId, state: 'active' })).toBe(false);
  });

  it('applies the image or file path bound of the selected upload kind', () => {
    const paths = (count: number) => Array.from({ length: count }, (_, index) => `f${index}`);
    expect(ok(upload, { kind: 'files', paths: paths(SESSION_FILE_MAX_COUNT) })).toBe(true);
    expect(ok(upload, { kind: 'images', paths: paths(SESSION_IMAGE_MAX_COUNT) })).toBe(true);
    expect(ok(upload, { kind: 'images', paths: paths(SESSION_IMAGE_MAX_COUNT + 1) })).toBe(false);
    expect(ok(upload, { kind: 'files', paths: paths(SESSION_FILE_MAX_COUNT + 1) })).toBe(false);
    expect(ok(upload, { paths: ['a.png'] })).toBe(false);
  });
});

describe('lody_feedback input schema', () => {
  it('accepts only concise feedback text', () => {
    expect(
      FeedbackToolInputSchema.safeParse({ feedback: 'Status errors need more context.' }).success
    ).toBe(true);
    expect(FeedbackToolInputSchema.safeParse({ feedback: '   ' }).success).toBe(false);
    expect(FeedbackToolInputSchema.safeParse({ feedback: 'x'.repeat(4_001) }).success).toBe(false);
    expect(
      FeedbackToolInputSchema.safeParse({ feedback: 'valid', systemInfo: { cwd: '/private' } })
        .success
    ).toBe(false);
  });
});

describe('lody_upload files input schema', () => {
  it('accepts 1..N file paths', () => {
    expect(FileUploadToolInputSchema.safeParse({ paths: ['a.log'] }).success).toBe(true);
    const max = Array.from({ length: SESSION_FILE_MAX_COUNT }, (_, index) => `f${index}.bin`);
    expect(FileUploadToolInputSchema.safeParse({ paths: max }).success).toBe(true);
  });

  it('rejects empty, oversized, blank, and unknown inputs', () => {
    expect(FileUploadToolInputSchema.safeParse({ paths: [] }).success).toBe(false);
    const tooMany = Array.from(
      { length: SESSION_FILE_MAX_COUNT + 1 },
      (_, index) => `f${index}.bin`
    );
    expect(FileUploadToolInputSchema.safeParse({ paths: tooMany }).success).toBe(false);
    expect(FileUploadToolInputSchema.safeParse({ paths: ['  '] }).success).toBe(false);
    expect(FileUploadToolInputSchema.safeParse({ paths: ['a'], extra: 1 }).success).toBe(false);
  });
});

describe('resolveUploadPath', () => {
  it('keeps absolute paths and resolves relative ones against the workdir', () => {
    const workdir = '/tmp/workspace';
    expect(resolveUploadPath('/abs/x.txt', workdir)).toBe('/abs/x.txt');
    expect(resolveUploadPath('sub/x.txt', workdir)).toBe(path.join(workdir, 'sub/x.txt'));
  });
});

describe('session MCP input schemas', () => {
  it('names ambiguous agent configs by the MCP field, most recently run first', () => {
    const config = (id: string, extra: Partial<AgentConfigMeta> = {}) =>
      ({ id, machineId: 'machine-1', name: 'Claude Code', ...extra }) as AgentConfigMeta;
    const configs = [
      config('config-a', { description: 'Personal account' }),
      config('config-b', { brandId: 'deepseek' as never }),
      ...['c', 'd', 'e', 'f'].map((id) => config(`config-${id}`)),
    ];
    const session = (agentConfigId: string, lastMessageAt: number, replied = true) =>
      ({
        machineId: 'machine-1',
        agentConfigId,
        lastMessageAt,
        lastModel: replied ? { name: 'Synthetic Model' } : null,
      }) as SessionMeta;
    const candidates = rankAgentConfigCandidates(configs, 'machine-1' as MachineId, [
      session('config-b', 2_000),
      session('config-a', 1_000),
      session('config-f', 3_000, false),
      { ...session('config-c', 9_000), machineId: 'other-machine' } as SessionMeta,
    ]);
    expect(candidates.map(({ id }) => id)).toEqual([
      'config-b',
      'config-a',
      'config-c',
      'config-d',
      'config-e',
      'config-f',
    ]);
    const error = new AgentConfigAmbiguousError('machine-1' as MachineId, configs, candidates);
    expect(error.message).toContain('pass --agent-config');
    const result = mcpErrorResult(error);
    const content = result.content[0];
    if (!content || content.type !== 'text') throw new Error('expected text result');
    const { error: reply } = JSON.parse(content.text);
    expect(reply).toMatchObject({ code: 'AGENT_CONFIG_AMBIGUOUS', retryable: false });
    expect(reply.message).toContain('pass agentConfigId');
    expect(reply.message).not.toContain('--agent-config');
    expect(reply.message).toContain(
      'config-b "Claude Code" (brand deepseek; model Synthetic Model; last ran here 1970-01-01T00:00:02.000Z)'
    );
    expect(reply.message).toContain('config-a "Claude Code" (Personal account;');
    expect(reply.message).not.toContain('config-f');
    expect(reply.message).toContain(
      '1 more: lody_catalog({action:"agent_configs", arguments:{machineId:"machine-1"}})'
    );
  });

  it('names a created Session with title and points a single-mode label to it', () => {
    const create = SessionCreateCombinedToolInputSchema;
    expect(
      create.safeParse({ operationId: 'single-1', prompt: 'review', title: 'Review PR 590' })
        .success
    ).toBe(true);
    expect(
      create.safeParse({
        operationId: 'batch-1',
        items: [{ prompt: 'review', title: 'Review PR 590', label: 'pr-590' }],
      }).success
    ).toBe(true);
    expect(
      create.safeParse({ operationId: 'single-1', prompt: 'review', title: 'x'.repeat(201) })
        .success
    ).toBe(false);
    const labelled = create.safeParse({ operationId: 'single-1', prompt: 'review', label: 'x' });
    expect(labelled.success).toBe(false);
    expect(labelled.error?.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: 'label is a batch-mode result label; name a single Session with title.',
        }),
      ])
    );
    expect(
      buildResolvedMcpCreateCanonicalCommand({
        prompt: 'review',
        input: { prompt: 'review', title: 'Review PR 590' },
      } as never)
    ).toMatchObject({ prompt: 'review', title: 'Review PR 590' });
    expect(
      buildResolvedMcpCreateCanonicalCommand({
        prompt: 'review',
        input: { prompt: 'review' },
      } as never)
    ).not.toHaveProperty('title');
    expect(
      buildMcpCreateOptions({ prompt: 'review', title: 'Review PR 590' }, createMcpContext())
    ).toMatchObject({ title: 'Review PR 590' });
  });

  it('preserves retryable daemon overload errors at the MCP boundary', () => {
    const result = mcpErrorResult(
      new LocalDaemonAvailabilityError({
        code: 'DAEMON_BUSY',
        message: 'daemon busy',
        retryable: true,
      })
    );
    const content = result.content[0];
    if (!content || content.type !== 'text') throw new Error('expected text result');
    expect(JSON.parse(content.text)).toEqual({
      ok: false,
      error: { code: 'DAEMON_BUSY', message: 'daemon busy', retryable: true },
    });
    expect(result.isError).toBe(true);
  });

  it('reports workspace sync failures as retryable at the MCP boundary', () => {
    const result = mcpErrorResult(
      new WorkspaceSyncUnavailableError({
        message: 'sync failed; use --offline',
        cause: new Error('transport unavailable'),
      })
    );
    const content = result.content[0];
    if (!content || content.type !== 'text') throw new Error('expected text result');
    expect(JSON.parse(content.text)).toEqual({
      ok: false,
      error: {
        code: 'SYNC_UNAVAILABLE',
        message: WORKSPACE_SYNC_UNAVAILABLE_MESSAGE,
        retryable: true,
      },
    });
    expect(result.isError).toBe(true);
  });

  it('keeps unknown MCP failures nonretryable', () => {
    const result = mcpErrorResult(new Error('unexpected failure'));
    const content = result.content[0];
    if (!content || content.type !== 'text') throw new Error('expected text result');
    expect(JSON.parse(content.text)).toEqual({
      ok: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: 'unexpected failure',
        retryable: false,
      },
    });
    expect(result.isError).toBe(true);
  });

  it('derives delegated identity from the exact driving Turn', () => {
    expect(
      buildInvocationIdentity({ id: 'source-turn', userId: 'collaborator-b', inputConfig: {} })
    ).toEqual({ userId: 'collaborator-b', sourceTurnId: 'source-turn' });
    expect(() =>
      buildInvocationIdentity({ id: 'legacy-turn', userId: ' ', inputConfig: {} })
    ).toThrow('has no authenticated human identity');
  });

  it('uses stable ids and rejects legacy selector names', () => {
    expect(SessionCreateOptionsToolInputSchema.safeParse({ machineId: 'machine-id' }).success).toBe(
      true
    );
    expect(
      SessionCreateOptionsToolInputSchema.safeParse({
        agentConfigQuery: 'codex',
        localProjectQuery: 'lody',
        repoQuery: 'loro-dev',
      }).success
    ).toBe(true);
    expect(SessionCreateOptionsToolInputSchema.safeParse({ machine: 'local' }).success).toBe(false);
    expect(
      SessionCreateToolInputSchema.safeParse({
        operationId: 'review-1',
        prompt: 'review this',
        machineId: 'machine-id',
        agentConfigId: 'agent-config-id',
        workContext: {
          kind: 'local',
          projectId: 'project-id',
          branch: 'feature/session-orchestration',
          worktree: true,
        },
      }).success
    ).toBe(true);
    expect(
      SessionCreateToolInputSchema.safeParse({
        prompt: 'review this',
        requestId: 'request-1',
      }).success
    ).toBe(false);
    expect(
      SessionCreateToolInputSchema.safeParse({
        prompt: 'review this',
        workContext: { kind: 'local', project: 'project-id' },
      }).success
    ).toBe(false);
    expect(
      SessionCreateToolInputSchema.safeParse({
        prompt: 'review this',
        workContext: { repo: 'loro-dev/lody' },
      }).success
    ).toBe(false);
    expect(
      SessionCreateToolInputSchema.safeParse({
        prompt: 'review this',
        workContext: { kind: 'github', repo: 'loro-dev/lody', worktree: true },
      }).success
    ).toBe(false);
    expect(
      SessionCreateToolInputSchema.safeParse({
        prompt: 'review this',
        parentSessionId: 'other-session',
      }).success
    ).toBe(false);
    expect(
      SessionCreateToolInputSchema.safeParse({
        operationId: 'review-1',
        prompt: 'review this',
        useCurrentSessionAsParent: true,
        workContext: { kind: 'chat' },
      }).success
    ).toBe(false);
    expect(
      SessionCreateToolInputSchema.safeParse({
        operationId: 'review-1',
        resume: true,
      }).success
    ).toBe(true);
    expect(
      SessionCreateToolInputSchema.safeParse({
        operationId: 'review-1',
        resume: true,
        prompt: 'must not be resent',
      }).success
    ).toBe(false);
  });

  it('publishes session create work contexts and child workspace sharing over MCP', async () => {
    const server = new McpServer({ name: 'schema-test-server', version: '1.0.0' });
    server.registerTool(
      'lody_session_create',
      { inputSchema: SessionCreateCombinedToolInputSchema },
      async () => ({ content: [] })
    );
    const client = new Client({ name: 'schema-test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const result = await client.listTools();
      // Single and batch modes share one tool; batch fields publish beside the single ones.
      const createTool = result.tools.find((tool) => tool.name === 'lody_session_create');
      const createManyTool = createTool;

      const workContextSchema = {
        oneOf: expect.arrayContaining([
          expect.objectContaining({
            type: 'object',
            properties: expect.objectContaining({
              kind: expect.objectContaining({ const: 'chat', type: 'string' }),
            }),
          }),
          expect.objectContaining({
            type: 'object',
            properties: expect.objectContaining({
              kind: expect.objectContaining({ const: 'github', type: 'string' }),
              repo: expect.objectContaining({ type: 'string' }),
            }),
          }),
          expect.objectContaining({
            type: 'object',
            properties: expect.objectContaining({
              kind: expect.objectContaining({ const: 'gitlab', type: 'string' }),
              repo: expect.objectContaining({ type: 'string' }),
            }),
          }),
          expect.objectContaining({
            type: 'object',
            properties: expect.objectContaining({
              kind: expect.objectContaining({ const: 'local', type: 'string' }),
              projectId: expect.objectContaining({ type: 'string' }),
            }),
          }),
        ]),
      };

      expect(createTool?.inputSchema).toMatchObject({
        type: 'object',
        properties: {
          useCurrentSessionAsParent: {
            type: 'boolean',
          },
          workContext: workContextSchema,
        },
      });
      expect(createManyTool?.inputSchema).toMatchObject({
        type: 'object',
        properties: {
          defaults: {
            type: 'object',
            properties: {
              useCurrentSessionAsParent: {
                type: 'boolean',
              },
              workContext: workContextSchema,
            },
          },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                useCurrentSessionAsParent: {
                  type: 'boolean',
                },
                workContext: workContextSchema,
              },
            },
          },
        },
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('maps stable ids and current-parent semantics into the shared CLI core', () => {
    const options = buildMcpCreateOptions(
      {
        operationId: 'review-1',
        prompt: 'review this',
        machineId: 'machine-id',
        agentConfigId: 'agent-config-id',
        useCurrentSessionAsParent: true,
      },
      createMcpContext()
    );
    bindMcpCreateContext(
      options,
      {
        userId: 'collaborator-b',
        sourceTurnId: 'source-turn',
      },
      { machineId: 'machine-id' }
    );

    expect(options).toMatchObject({
      workspace: 'workspace-id',
      currentSessionId: 'current-session-id',
      machine: 'machine-id',
      agentConfig: 'agent-config-id',
      useCurrentSessionAsParent: true,
      delegatedRequester: { userId: 'collaborator-b' },
      defaultMachineId: 'machine-id',
    });
  });

  it('accepts semantic controls and explicit ACP selectors on single and batch creates', () => {
    expect(
      SessionCreateToolInputSchema.safeParse({
        operationId: 'review-1',
        prompt: 'review this',
        modelId: 'gpt-5.6-sol',
        reasoningEffort: 'high',
        fastMode: true,
        planMode: false,
        modeId: 'read-only',
        configOptionValues: { permission_mode: 'ask' },
      }).success
    ).toBe(true);
    expect(
      SessionCreateToolInputSchema.safeParse({
        operationId: 'review-1',
        prompt: 'review this',
        configOptionValues: { reasoning_effort: 'high' },
      }).success
    ).toBe(true);
    expect(
      SessionCreateToolInputSchema.safeParse({
        operationId: 'review-1',
        prompt: 'review this',
        fastMode: 'on',
      }).success
    ).toBe(false);
    expect(
      SessionCreateManyToolInputSchema.safeParse({
        operationId: 'review-batch-1',
        defaults: {
          reasoningEffort: 'high',
          modeId: 'default',
          configOptionValues: { permission_mode: 'ask' },
        },
        items: [
          {
            prompt: 'review this',
            planMode: true,
            modeId: 'plan',
            configOptionValues: { permission_mode: 'always-approve' },
          },
        ],
      }).success
    ).toBe(true);
    expect(
      SessionCreateManyToolInputSchema.safeParse({
        operationId: 'review-batch-2',
        items: [
          {
            prompt: 'review this',
            useCurrentSessionAsParent: true,
            workContext: { kind: 'chat' },
          },
        ],
      }).success
    ).toBe(false);
    expect(
      SessionCreateManyToolInputSchema.safeParse({
        operationId: 'review-batch-default-parent',
        defaults: { useCurrentSessionAsParent: true },
        items: [{ prompt: 'review this', workContext: { kind: 'chat' } }],
      }).success
    ).toBe(false);
    expect(
      SessionCreateManyToolInputSchema.safeParse({
        operationId: 'review-batch-override-parent',
        defaults: { useCurrentSessionAsParent: true },
        items: [
          {
            prompt: 'review this',
            useCurrentSessionAsParent: false,
            workContext: { kind: 'chat' },
          },
        ],
      }).success
    ).toBe(true);
    expect(
      SessionCreateManyToolInputSchema.safeParse({
        operationId: 'review-batch-default-context',
        defaults: { workContext: { kind: 'chat' } },
        items: [{ prompt: 'review this', useCurrentSessionAsParent: true }],
      }).success
    ).toBe(false);
  });

  it('accepts Agent Role creates even when callers include Role-owned overrides', () => {
    expect(
      SessionCreateToolInputSchema.safeParse({
        operationId: 'role-review-1',
        prompt: 'review this',
        agentRoleId: 'reviewer',
      }).success
    ).toBe(true);
    expect(
      SessionCreateToolInputSchema.safeParse({
        operationId: 'role-review-1',
        prompt: 'review this',
        agentRoleId: 'reviewer',
        modelId: 'opus',
      }).success
    ).toBe(true);
    expect(
      SessionCreateManyToolInputSchema.safeParse({
        operationId: 'role-review-many-1',
        defaults: { agentRoleId: 'reviewer' },
        items: [{ prompt: 'one' }, { prompt: 'two', reasoningEffort: 'high' }],
      }).success
    ).toBe(true);
  });

  it('resolves an Agent Role directly from the workspace catalog', () => {
    const role = agentRole({
      runConfig: {
        modeId: 'default',
        modelId: 'opus',
        configOptionValues: { reasoning_effort: 'medium' },
      },
      promptPrefix: 'Act as a careful reviewer.',
    });
    const frozenInputConfig = {} as SessionTurnInputConfig;
    const resolved = resolveMcpSessionCreate(
      {
        operationId: 'role-review-1',
        prompt: 'Review the current diff.',
        agentRoleId: 'reviewer',
        machineId: 'manual-machine',
        agentConfigId: 'manual-agent',
        modelId: 'manual-model',
        reasoningEffort: 'high',
        modeId: 'unadvertised-manual-mode',
        configOptionValues: { unknown: 'unadvertised' },
        useCurrentSessionAsParent: false,
      },
      { chainDepth: 0, frozenInputConfig },
      {
        machineId: 'current-machine',
        project: { kind: 'github', repoFullName: 'loro-dev/lody-oss', branch: 'feature/roles' },
      },
      role
    );

    expect(role.revision).toBe(7);
    expect(resolved.prompt).toBe('Review the current diff.');
    expect(resolved.input).toMatchObject({
      machineId: 'remote-machine',
      agentConfigId: 'claude-opus',
      useCurrentSessionAsParent: false,
      workContext: {
        kind: 'github',
        repo: 'loro-dev/lody-oss',
        branch: 'feature/roles',
      },
    });
    expect(resolved.input).not.toHaveProperty('modelId');
    expect(resolved.input).not.toHaveProperty('reasoningEffort');
    expect(resolved.input).not.toHaveProperty('modeId');
    expect(resolved.input).not.toHaveProperty('configOptionValues');
    expect(resolved.dispatchConfig).toEqual({
      modeId: 'default',
      modelId: 'opus',
      configOptionValues: { reasoning_effort: 'medium' },
      inheritSessionDefaults: false,
    });
    expect(buildResolvedMcpCreateCanonicalCommand(resolved)).toMatchObject({
      // Recovery replays the canonical command, so the frozen prefix travels
      // beside the authored prompt instead of inside it.
      prompt: 'Review the current diff.',
      agentRolePromptPrefix: 'Act as a careful reviewer.',
      agentRoleId: 'reviewer',
      agentRoleRevision: 7,
      machineId: 'remote-machine',
      agentConfigId: 'claude-opus',
    });
    const withoutOverrides = resolveMcpSessionCreate(
      {
        operationId: 'role-review-1',
        prompt: 'Review the current diff.',
        agentRoleId: 'reviewer',
        useCurrentSessionAsParent: false,
      },
      { chainDepth: 0, frozenInputConfig },
      {
        machineId: 'current-machine',
        project: { kind: 'github', repoFullName: 'loro-dev/lody-oss', branch: 'feature/roles' },
      },
      role
    );
    expect(buildResolvedMcpCreateCanonicalCommand(resolved)).toEqual(
      buildResolvedMcpCreateCanonicalCommand(withoutOverrides)
    );
  });

  it('loads Role rows from the workspace catalog without a Turn authorization record', async () => {
    const role = agentRole();
    const syncFlockDocOrThrow = vi.fn(async () => undefined);
    const openFlockDoc = vi.fn(async () => ({
      flock: {
        scan: ({ prefix }: { prefix?: readonly unknown[] } = {}) =>
          prefix?.[0] === 'agentRole'
            ? [{ key: workspaceFlockKeys.agentRole(role.id), value: role }]
            : [],
      },
    }));
    const manager = {
      syncFlockDocOrThrow,
      repo: { openFlockDoc },
    } as unknown as LoroDocumentManager;

    const catalog = await loadWorkspaceAgentRoleCatalog(manager, 'workspace-id' as WorkspaceId);

    expect(catalog.get(role.id)).toEqual(role);
    expect(syncFlockDocOrThrow).toHaveBeenCalledWith('workspace-id:wf:workspace', {
      timeoutMs: 10_000,
      reason: 'agent-role-catalog-read',
    });
  });

  it('runs a Role on its own Machine from a chat Session on another Machine', () => {
    const resolved = resolveMcpSessionCreate(
      { operationId: 'role-remote-1', prompt: 'Pair on this.', agentRoleId: 'reviewer' },
      { chainDepth: 0, frozenInputConfig: {} as SessionTurnInputConfig },
      { machineId: 'current-machine', project: undefined },
      agentRole()
    );

    expect(resolved.input).toMatchObject({
      machineId: 'remote-machine',
      agentConfigId: 'claude-opus',
    });
    expect(resolved.input).not.toHaveProperty('useCurrentSessionAsParent');
    expect(resolved.input).not.toHaveProperty('workContext');
    expect(resolved.role?.id).toBe('reviewer');
  });

  it('defaults a same-Machine Local Project Role to a child Session and a remote one to its own Machine', () => {
    const frozenInputConfig = {} as SessionTurnInputConfig;
    const role = agentRole({
      id: 'implementer' as AgentRoleId,
      name: 'Implementer',
      machineId: 'local-machine' as MachineId,
      agentConfigId: 'codex' as AgentConfigId,
      revision: 1,
    });
    const input = {
      operationId: 'role-implement-1',
      prompt: 'Implement this.',
      agentRoleId: 'implementer',
    } as const;
    expect(
      resolveMcpSessionCreate(
        input,
        { chainDepth: 0, frozenInputConfig },
        {
          machineId: 'local-machine',
          project: { kind: 'local', localProjectId: 'project-id', useWorktree: true },
        },
        role
      ).input.useCurrentSessionAsParent
    ).toBe(true);
    // The Local Project's filesystem is not on the Role's Machine, so the
    // Role cannot be its child; it starts independently where it is bound.
    const remote = resolveMcpSessionCreate(
      input,
      { chainDepth: 0, frozenInputConfig },
      {
        machineId: 'different-machine',
        project: { kind: 'local', localProjectId: 'project-id', useWorktree: true },
      },
      role
    ).input;
    expect(remote).toMatchObject({ machineId: 'local-machine', agentConfigId: 'codex' });
    expect(remote).not.toHaveProperty('useCurrentSessionAsParent');
    expect(remote).not.toHaveProperty('workContext');
    expect(composeAgentRolePrompt('  ', 'Implement this.')).toBe('Implement this.');
  });

  it('runs a remote Role in the Local Project linked GitHub repository only when the workspace enables it', () => {
    const frozenInputConfig = {} as SessionTurnInputConfig;
    const input = {
      operationId: 'role-review-linked-1',
      prompt: 'Review this.',
      agentRoleId: 'reviewer',
    } as const;
    const requester = {
      machineId: 'current-machine',
      project: {
        kind: 'local',
        localProjectId: 'project-id',
        branch: 'feature/unpushed',
        githubRepoFullName: 'loro-dev/lody-oss',
        useWorktree: true,
      },
    } as const;

    const linked = resolveMcpSessionCreate(
      input,
      { chainDepth: 0, frozenInputConfig },
      requester,
      agentRole(),
      'loro-dev/lody-oss'
    ).input;
    // The local branch may exist only on the requester's Machine, so the
    // clone starts from the repository's default branch.
    expect(linked).toMatchObject({
      machineId: 'remote-machine',
      workContext: { kind: 'github', repo: 'loro-dev/lody-oss' },
    });
    expect(linked.workContext).not.toHaveProperty('branch');
    expect(linked).not.toHaveProperty('useCurrentSessionAsParent');
    expect(
      buildMcpCreateOptions(linked, {
        sessionId: 'current-session',
        machineId: 'current-machine',
      })
    ).toMatchObject({ repo: 'loro-dev/lody-oss', machine: 'remote-machine' });

    // An unlisted repository keeps the plain-chat placement.
    const unlisted = resolveMcpSessionCreate(
      input,
      { chainDepth: 0, frozenInputConfig },
      requester,
      agentRole()
    ).input;
    expect(unlisted).not.toHaveProperty('workContext');

    // An explicit work context or a same-Machine Role is unaffected.
    const explicit = resolveMcpSessionCreate(
      { ...input, workContext: { kind: 'chat' } },
      { chainDepth: 0, frozenInputConfig },
      requester,
      agentRole(),
      'loro-dev/lody-oss'
    ).input;
    expect(explicit.workContext).toEqual({ kind: 'chat' });
    const sameMachine = resolveMcpSessionCreate(
      input,
      { chainDepth: 0, frozenInputConfig },
      { ...requester, machineId: 'remote-machine' },
      agentRole(),
      'loro-dev/lody-oss'
    ).input;
    expect(sameMachine.useCurrentSessionAsParent).toBe(true);
    expect(sameMachine).not.toHaveProperty('workContext');

    const botSameMachine = resolveMcpSessionCreate(
      input,
      { chainDepth: 0, frozenInputConfig },
      { ...requester, machineId: 'remote-machine', bot: { version: 1 } },
      agentRole(),
      'loro-dev/lody-oss'
    ).input;
    expect(botSameMachine.useCurrentSessionAsParent).toBe(false);

    const botPlainDispatch = resolveMcpSessionCreate(
      { operationId: 'bot-plain', prompt: 'Inspect repo.' },
      { chainDepth: 0, frozenInputConfig },
      { machineId: 'remote-machine', project: undefined, bot: { version: 1 } },
      undefined
    ).input;
    expect(botPlainDispatch.useCurrentSessionAsParent).toBe(false);
  });

  it('inherits GitLab workContext for Role creates and maps explicit GitLab workContext into CLI options', () => {
    const frozenInputConfig = {} as SessionTurnInputConfig;
    const input = {
      operationId: 'role-review-gitlab-1',
      prompt: 'Review this MR.',
      agentRoleId: 'reviewer',
    } as const;
    const requester = {
      machineId: 'current-machine',
      project: {
        kind: 'gitlab' as const,
        remoteRepo: {
          provider: 'gitlab' as const,
          baseUrl: 'https://git.corp.internal/gitlab',
          repoPath: 'platform/sub/api',
        },
        branch: 'release/1.2',
      },
    };

    const inherited = resolveMcpSessionCreate(
      input,
      { chainDepth: 0, frozenInputConfig },
      requester,
      agentRole()
    ).input;
    expect(inherited.workContext).toEqual({
      kind: 'gitlab',
      repo: 'platform/sub/api',
      baseUrl: 'https://git.corp.internal/gitlab',
      branch: 'release/1.2',
    });
    expect(inherited).not.toHaveProperty('useCurrentSessionAsParent');
    expect(
      SessionCreateToolInputSchema.safeParse({
        operationId: 'gitlab-roundtrip',
        prompt: 'Review this MR.',
        workContext: inherited.workContext,
      }).success
    ).toBe(true);
    expect(
      buildMcpCreateOptions(inherited, {
        sessionId: 'current-session',
        machineId: 'current-machine',
      })
    ).toMatchObject({
      gitlabRepo: 'platform/sub/api',
      gitlabBaseUrl: 'https://git.corp.internal/gitlab',
      branch: 'release/1.2',
      machine: 'remote-machine',
    });

    const withoutBaseUrl = buildMcpCreateOptions(
      {
        operationId: 'gitlab-default-host',
        prompt: 'Inspect repo',
        workContext: { kind: 'gitlab', repo: 'group/repo' },
      },
      { sessionId: 'current-session', machineId: 'current-machine' }
    );
    expect(withoutBaseUrl.gitlabRepo).toBe('group/repo');
    expect(withoutBaseUrl).not.toHaveProperty('gitlabBaseUrl');
  });

  it('requires only that the Role id exists in the workspace catalog', () => {
    expect(() =>
      resolveMcpSessionCreate(
        {
          operationId: 'missing-role',
          prompt: 'Review this.',
          agentRoleId: 'reviewer',
        },
        { chainDepth: 0, frozenInputConfig: {} },
        { machineId: 'current-machine', project: undefined },
        undefined
      )
    ).toThrow(/does not exist in the workspace catalog/);
  });

  it('keeps explicit permission options alongside semantic model, reasoning, Fast and independent Plan', () => {
    const config = resolveCreateConfig(
      {
        modeId: 'default',
        modelId: 'grok-4.6',
        reasoningEffort: 'high',
        planMode: true,
        configOptionValues: { permission_mode: 'ask' },
      },
      createCapability('grok')
    );
    expect(config).toEqual({
      modeId: 'default',
      modelId: 'grok-4.6',
      configOptionValues: { permission_mode: 'ask', reasoning_effort: 'high', plan_mode: true },
    });
    expect(
      resolveCreateConfig(
        { modeId: 'read-only', reasoningEffort: 'high', fastMode: false, planMode: true },
        createCapability('codex')
      )
    ).toMatchObject({
      modeId: 'read-only',
      configOptionValues: { reasoning_effort: 'high', 'fast-mode': false, plan_mode: true },
    });
  });

  it('retains semantic precedence over raw controls and accepts uncategorized permission options', () => {
    const capability = createCapability('grok');
    capability.configOptions = capability.configOptions?.map((option) => {
      if (option.id !== 'permission_mode') return option;
      const { category: _category, ...uncategorized } = option;
      return uncategorized;
    });
    expect(
      resolveCreateConfig(
        {
          modelId: 'grok-4.6',
          reasoningEffort: 'high',
          planMode: true,
          configOptionValues: {
            permission_mode: 'always-approve',
            reasoning_effort: 'low',
            plan_mode: false,
          },
        },
        capability
      )
    ).toEqual({
      modelId: 'grok-4.6',
      configOptionValues: {
        permission_mode: 'always-approve',
        reasoning_effort: 'high',
        plan_mode: true,
      },
    });
  });

  it('preserves omitted create defaults but lets raw selectors replace inherited scalar selectors', async () => {
    const capability = createCapability('codex');
    const manager = {
      repo: {
        openFlockDoc: async () => ({
          flock: { scan: () => [{ key: ['acpCapability', 'agent-1'], value: capability }] },
        }),
      },
    } as unknown as LoroDocumentManager;
    const inherited = {
      cliType: 'builtin' as const,
      agentType: 'codex',
      modeId: 'agent',
      modelId: 'gpt-5.6-sol',
      configOptionValues: { 'fast-mode': true },
    };
    const resolve = (input: Parameters<typeof buildMcpTurnDispatchConfig>[0]) =>
      resolveEffectiveSessionCreateDispatchConfig({
        manager,
        workspaceId: 'workspace-1' as WorkspaceId,
        agentConfig: {
          id: 'agent-1' as AgentConfigId,
          machineId: 'machine-1' as MachineId,
          name: 'Synthetic Codex',
          cliType: 'builtin',
          agentType: 'codex',
          createdAt: '2026-10-02T00:00:00Z',
        },
        localOnly: true,
        dispatchConfig: {
          ...buildMcpTurnDispatchConfig(input),
          frozenInheritedInputConfig: inherited,
        },
      });
    await expect(resolve({})).resolves.toEqual({
      modeId: 'agent',
      modelId: 'gpt-5.6-sol',
      configOptionValues: { 'fast-mode': true },
      mcpServerIds: [],
      inheritedDispatchConfig: {
        modeId: 'agent',
        modelId: 'gpt-5.6-sol',
        configOptionValues: { 'fast-mode': true },
      },
      inheritSessionDefaults: false,
    });
    await expect(
      resolve({ configOptionValues: { mode: 'read-only', model: 'gpt-5.5' } })
    ).resolves.toEqual({
      modeId: undefined,
      modelId: undefined,
      configOptionValues: { mode: 'read-only', model: 'gpt-5.5' },
      mcpServerIds: [],
      inheritSessionDefaults: false,
    });
    await expect(
      resolve({
        modeId: 'read-only',
        modelId: 'gpt-5.5',
        reasoningEffort: 'high',
        planMode: true,
        configOptionValues: { 'fast-mode': false },
      })
    ).resolves.toEqual({
      modeId: 'read-only',
      modelId: 'gpt-5.5',
      configOptionValues: { 'fast-mode': false, reasoning_effort: 'high', plan_mode: true },
      mcpServerIds: [],
      inheritSessionDefaults: false,
    });

    const multiSpeedCapability = createCapability('codex');
    multiSpeedCapability.configOptions = multiSpeedCapability.configOptions?.map((option) =>
      option.id === 'fast-mode'
        ? {
            id: 'fast-mode',
            name: 'Speed',
            type: 'select' as const,
            currentValue: 'off',
            options: [
              { value: 'off', name: 'Standard' },
              { value: 'fast', name: 'Fast' },
              { value: 'ultrafast', name: 'Ultrafast' },
            ],
          }
        : option
    );
    multiSpeedCapability.declaredModelControls = {
      'gpt-5.5': {
        effortValues: ['low', 'medium', 'high'],
        fastMode: true,
        speedTiers: ['fast', 'ultrafast'],
      },
    };
    expect(
      resolveCreateConfig({ modelId: 'gpt-5.5', speedTier: 'ultrafast' }, multiSpeedCapability)
    ).toMatchObject({
      modelId: 'gpt-5.5',
      configOptionValues: { 'fast-mode': 'ultrafast' },
    });
    expect(
      resolveCreateConfig({ modelId: 'gpt-5.5', speedTier: 'normal' }, multiSpeedCapability)
    ).toMatchObject({
      modelId: 'gpt-5.5',
      configOptionValues: { 'fast-mode': 'off' },
    });
  });

  it('validates semantic reasoning against a model selected by a raw option', () => {
    const capability = createCapability('grok');
    capability.modelReasoningEfforts = { 'grok-4.6': ['high'], 'grok-4.5': ['low'] };
    expect(() =>
      resolveCreateConfig(
        { configOptionValues: { model: 'grok-4.5' }, reasoningEffort: 'high' },
        capability
      )
    ).toThrow(/Invalid reasoning effort for model grok-4.5/);
    expect(
      resolveCreateConfig(
        {
          configOptionValues: { model: 'grok-4.5', permission_mode: 'ask' },
          reasoningEffort: 'low',
        },
        capability
      )
    ).toMatchObject({
      modelId: 'grok-4.5',
      configOptionValues: { model: 'grok-4.5', permission_mode: 'ask', reasoning_effort: 'low' },
    });
    expect(
      resolveCreateConfig(
        { modelId: 'grok-4.6', configOptionValues: { model: 'grok-4.5' }, reasoningEffort: 'high' },
        capability
      ).modelId
    ).toBe('grok-4.6');
  });

  it.each([
    { modeId: 'unsupported' },
    { configOptionValues: { unknown: true } },
    { configOptionValues: { permission_mode: 'unsupported' } },
    { configOptionValues: { permission_mode: false } },
    { configOptionValues: { plan_mode: 'true' } },
  ])('rejects unadvertised or mistyped selectors before dispatch: %j', (input) => {
    expect(() => resolveCreateConfig(input, createCapability('grok'))).toThrow();
  });

  it('rejects only legacy Plan selectors that cannot coexist with the explicit mode', () => {
    const capability = createCapability('claude');
    expect(() => resolveCreateConfig({ modeId: 'auto', planMode: true }, capability)).toThrow(
      /conflicts with explicit mode auto/
    );
    expect(() =>
      resolveCreateConfig({ configOptionValues: { mode: 'auto' }, planMode: true }, capability)
    ).toThrow(/conflicts with explicit mode auto/);
    expect(resolveCreateConfig({ modeId: 'plan', planMode: true }, capability)).toEqual({
      modeId: 'plan',
    });
    expect(resolveCreateConfig({ modeId: 'auto', planMode: false }, capability)).toEqual({
      modeId: 'auto',
    });
  });

  it.each(['session_create', 'session_create_many'] as const)(
    'freezes explicit create permissions across a store reopen and binds retries to the selections (%s)',
    async (kind) => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'lody-mcp-create-config-'));
      const storePath = path.join(root, 'operations.sqlite3');
      let store = new LodyOperationStore(storePath, () => 1000);
      const input = SessionCreateToolInputSchema.parse({
        operationId: 'explicit-config',
        prompt: 'Review synthetic code.',
        modeId: 'default',
        configOptionValues: { permission_mode: 'ask', plan_mode: true },
      });
      if (!('prompt' in input) || !input.operationId)
        throw new Error('Expected an asynchronous create');
      const resolved = resolveMcpSessionCreate(
        input,
        undefined,
        { machineId: 'machine-1' },
        undefined
      );
      const dispatchConfig = {
        ...resolveCreateConfig(input, createCapability('grok')),
        inheritSessionDefaults: false as const,
      };
      const command = buildResolvedMcpCreateCanonicalCommand(resolved);
      const acceptance = {
        workspaceId: 'workspace-1' as WorkspaceId,
        ownerMachineId: 'machine-1' as MachineId,
        requesterSessionId: 'requester-1' as SessionId,
        requesterUserId: 'user-1',
        operationId: input.operationId,
        kind,
        canonicalCommand: kind === 'session_create' ? command : { items: [command] },
        frozenContinuationConfig: {
          inputConfig: {},
          sourceTurnId: 'source-1',
          targetDispatchConfigs: [dispatchConfig],
        },
        initiatorChainDepth: 0,
        createdAt: '2026-10-02T00:00:00Z',
        deadlineAt: '2026-10-02T01:00:00Z',
        items: [
          {
            status: 'active' as const,
            target: { sessionId: 'target-1' as SessionId, userTurnId: 'turn-1' },
            inputDurable: false,
          },
        ],
      };
      try {
        store.accept(acceptance);
        store.close();
        store = new LodyOperationStore(storePath, () => 2000);
        const retryCommand = buildResolvedMcpCreateCanonicalCommand(
          resolveMcpSessionCreate(
            { ...input, configOptionValues: { plan_mode: true, permission_mode: 'ask' } },
            undefined,
            { machineId: 'machine-1' },
            undefined
          )
        );
        const retry = store.findMatchingRetry(
          acceptance.requesterSessionId,
          input.operationId,
          kind,
          kind === 'session_create' ? retryCommand : { items: [retryCommand] },
          'user-1',
          'source-1'
        );
        expect(retry?.frozenContinuationConfig.targetDispatchConfigs).toEqual([dispatchConfig]);
        expect(retry?.items[0]).toMatchObject({
          target: { sessionId: 'target-1', userTurnId: 'turn-1' },
        });
        for (const changed of [
          { modeId: 'plan' },
          { configOptionValues: { permission_mode: 'always-approve', plan_mode: true } },
        ]) {
          const changedCommand = buildResolvedMcpCreateCanonicalCommand(
            resolveMcpSessionCreate(
              { ...input, ...changed },
              undefined,
              { machineId: 'machine-1' },
              undefined
            )
          );
          expect(() =>
            store.findMatchingRetry(
              acceptance.requesterSessionId,
              input.operationId,
              kind,
              kind === 'session_create' ? changedCommand : { items: [changedCommand] },
              'user-1',
              'source-1'
            )
          ).toThrowError(expect.objectContaining({ code: 'OPERATION_ID_REUSED' }));
        }
      } finally {
        store.close();
        await rm(root, { recursive: true, force: true });
      }
    }
  );

  it('defers run config to capability resolution instead of guessing ACP option ids', () => {
    expect(
      buildMcpTurnDispatchConfig({
        modelId: 'gpt-5.6-sol',
        reasoningEffort: 'high',
        planMode: true,
      })
    ).toEqual({
      modeId: undefined,
      modelId: undefined,
      configOptionValues: undefined,
      runConfig: { modelId: 'gpt-5.6-sol', reasoningEffort: 'high', planMode: true },
    });
    expect(buildMcpTurnDispatchConfig({})).toEqual({
      modeId: undefined,
      modelId: undefined,
      configOptionValues: undefined,
    });
  });

  it('reports the run config choices an agent supports next to its stable id', () => {
    expect(
      summarizeAgentConfig(
        {
          id: 'agent-config-id',
          machineId: 'machine-id',
          name: 'Codex',
          cliType: 'builtin',
          agentType: 'codex',
          createdAt: '2026-07-20T00:00:00.000Z',
        },
        {
          cliType: 'builtin',
          agentType: 'codex',
          modes: [],
          models: [],
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: 'gpt-5.6-sol',
              options: [{ value: 'gpt-5.6-sol', name: 'GPT-5.6-Sol' }],
            },
            {
              id: 'reasoning_effort',
              name: 'Reasoning effort',
              category: 'thought_level',
              type: 'select',
              currentValue: 'medium',
              options: [{ value: 'high', name: 'High' }],
            },
          ],
          fetchedAt: 1,
        }
      ).runConfig
    ).toEqual({
      modes: [],
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          options: [{ value: 'gpt-5.6-sol', name: 'GPT-5.6-Sol' }],
        },
        {
          id: 'reasoning_effort',
          name: 'Reasoning effort',
          category: 'thought_level',
          type: 'select',
          options: [{ value: 'high', name: 'High' }],
        },
      ],
      models: [{ id: 'gpt-5.6-sol', name: 'GPT-5.6-Sol' }],
      reasoningEffortValues: ['high'],
      measuredForModelId: 'gpt-5.6-sol',
      fastMode: false,
      planMode: false,
    });
  });

  it('returns local work contexts with the same projectId field accepted by create', () => {
    const workContext = summarizeProjectRefForMcp({
      kind: 'local',
      localProjectId: 'project-id',
      branch: 'feature/session-orchestration',
      useWorktree: true,
    });

    expect(workContext).toEqual({
      kind: 'local',
      projectId: 'project-id',
      branch: 'feature/session-orchestration',
      worktree: true,
    });
    expect(
      SessionCreateToolInputSchema.safeParse({
        operationId: 'continue-1',
        prompt: 'continue',
        workContext,
      }).success
    ).toBe(true);
  });

  it('requires explicit chat and cancel targets and bounds list/history output', () => {
    expect(SessionChatToolInputSchema.safeParse({ prompt: 'follow up' }).success).toBe(false);
    expect(
      SessionChatToolInputSchema.safeParse({ sessionId: 'target-session', prompt: 'follow up' })
        .success
    ).toBe(false);
    expect(
      SessionChatToolInputSchema.safeParse({
        operationId: 'follow-up-1',
        sessionId: 'target-session',
        prompt: 'follow up',
      }).success
    ).toBe(true);
    expect(SessionCancelToolInputSchema.safeParse({ sessionId: 'target-session' }).success).toBe(
      true
    );
    expect(SessionCancelToolInputSchema.safeParse({}).success).toBe(false);
    expect(SessionListToolInputSchema.safeParse({ limit: 100 }).success).toBe(true);
    expect(SessionListToolInputSchema.safeParse({ limit: 101 }).success).toBe(false);
    expect(SessionHistoryToolInputSchema.safeParse({ limit: 50 }).success).toBe(true);
    expect(SessionHistoryToolInputSchema.safeParse({ limit: 51 }).success).toBe(false);
    expect(SessionHistoryToolInputSchema.safeParse({ all: true }).success).toBe(false);
    expect(
      SessionHistoryToolInputSchema.safeParse({ turnId: 'assistant:t', offset: 8_000 }).success
    ).toBe(true);
    expect(SessionHistoryToolInputSchema.safeParse({ offset: 10 }).success).toBe(false);
    for (const extra of [{ cursor: 'c' }, { limit: 5 }, { direction: 'forward' }, { role: 'user' }])
      expect(
        SessionHistoryToolInputSchema.safeParse({ turnId: 'assistant:t', ...extra }).success
      ).toBe(false);
    expect(
      SessionChatToolInputSchema.safeParse({
        sessionId: 'target-session',
        prompt: 'follow up',
        wait: true,
        timeoutSeconds: 3_601,
      }).success
    ).toBe(false);
  });

  it('validates single and batch session renames', () => {
    expect(SessionRenameToolInputSchema.safeParse({ title: 'Current title' }).success).toBe(true);
    expect(
      SessionRenameToolInputSchema.safeParse({ sessionId: 'session-1', title: 'New title' }).success
    ).toBe(true);
    expect(SessionRenameToolInputSchema.safeParse({ title: '   ' }).success).toBe(false);
    expect(SessionRenameToolInputSchema.safeParse({ title: 'x'.repeat(201) }).success).toBe(false);

    expect(
      SessionRenameManyToolInputSchema.safeParse({
        items: [
          { sessionId: 'session-1', title: 'One' },
          { sessionId: 'session-2', title: 'Two' },
        ],
      }).success
    ).toBe(true);
    expect(SessionRenameManyToolInputSchema.safeParse({ items: [] }).success).toBe(false);
    expect(
      SessionRenameManyToolInputSchema.safeParse({
        items: [
          { sessionId: 'session-1', title: 'One' },
          { sessionId: 'session-1', title: 'Two' },
        ],
      }).success
    ).toBe(false);
    expect(
      SessionRenameManyToolInputSchema.safeParse({
        items: Array.from({ length: 21 }, (_, index) => ({
          sessionId: `session-${index}`,
          title: `Title ${index}`,
        })),
      }).success
    ).toBe(false);
  });

  it('resolves current session renames and preserves ordered independent results', async () => {
    expect(
      resolveSessionRenameItems(
        [{ sessionId: 'current', title: 'Current title' }],
        createMcpContext()
      )
    ).toEqual([{ sessionId: 'current-session-id', title: 'Current title' }]);
    expect(() =>
      resolveSessionRenameItems(
        [
          { sessionId: 'current', title: 'First' },
          { sessionId: 'current-session-id', title: 'Second' },
        ],
        createMcpContext()
      )
    ).toThrow(/appear only once/);

    const results = await applySessionRenameItems(
      [
        { sessionId: 'session-1' as SessionId, title: 'One' },
        { sessionId: 'missing' as SessionId, title: 'Missing' },
        { sessionId: 'session-3' as SessionId, title: 'Three' },
      ],
      async ({ sessionId }) => {
        if (sessionId === 'missing') {
          throw new LodyOperationStoreError(
            'SESSION_NOT_FOUND',
            'Session not found: missing',
            false
          );
        }
      }
    );

    expect(results).toEqual([
      { sessionId: 'session-1', ok: true, title: 'One' },
      {
        sessionId: 'missing',
        ok: false,
        error: {
          code: 'SESSION_NOT_FOUND',
          message: 'Session not found: missing',
          retryable: false,
        },
      },
      { sessionId: 'session-3', ok: true, title: 'Three' },
    ]);
  });

  it.each(
    ['reader', 'editor', 'host-owner'].flatMap((requester) =>
      ['rename', 'archive'].map((operation) => [requester, operation] as const)
    )
  )(
    'authorizes %s %s batches as the active Turn user, never the host owner',
    async (requesterUserId, operation) => {
      const repo = await LoroRepo.create({});
      const privateId = 'read-shared' as SessionId;
      const editableId = 'editable' as SessionId;
      for (const [id, machineId] of [
        [privateId, 'private-machine'],
        [editableId, 'shared-machine'],
      ])
        await repo.upsertDocMeta(getSessionRoomId(id as SessionId), {
          id,
          machineId,
          userId: 'reader',
          title: 'Original',
        });
      const manager = {
        repo,
        syncMetaOrThrow: async () => {},
        waitUntilMetaSynced: async () => true,
      } as unknown as LoroDocumentManager;
      const environment = {
        auth: { userId: 'host-owner', machineId: 'host-machine', token: 'synthetic-token' },
        workspace: { id: 'workspace-1', slug: 'synthetic' },
        manager,
        host: {
          readInvocation: () => ({
            active: true,
            requesterUserId,
            sourceTurnId: 'active-turn',
            inputConfig: {},
          }),
        },
        checkMachineAccess: async (target: { requesterUserId: string; machineId: string }) =>
          target.requesterUserId === 'host-owner' ||
          (target.requesterUserId === 'editor' && target.machineId === 'shared-machine')
            ? { allowed: true }
            : { allowed: false, reason: 'not_visible' },
      } as unknown as SessionCommandEnvironment;
      const handlers: NonNullable<Parameters<typeof buildSessionToolServer>[0]> = new Map();
      const server = buildSessionToolServer(handlers);
      try {
        const response = await runWithSessionCommandEnvironment(environment, () =>
          runWithMcpSessionContext(
            { sessionId: 'caller', workspaceId: 'workspace-1', machineId: 'host-machine' },
            () =>
              handlers.get('lody_session_manage')!({
                action: operation,
                arguments:
                  operation === 'rename'
                    ? {
                        items: [
                          { sessionId: privateId, title: 'Changed private' },
                          { sessionId: editableId, title: 'Changed shared' },
                        ],
                      }
                    : { sessionIds: [privateId, editableId] },
              })
          )
        );
        const results = JSON.parse((response.content![0] as { text: string }).text).items;
        for (const [index, id] of [privateId, editableId].entries()) {
          const allowed =
            requesterUserId === 'host-owner' || (requesterUserId === 'editor' && id === editableId);
          expect(results[index]).toMatchObject(
            allowed
              ? { ok: true }
              : { ok: false, error: { code: 'SESSION_MANAGEMENT_DENIED', retryable: false } }
          );
          const meta = (await repo.getDocMeta(getSessionRoomId(id)))?.meta;
          if (operation === 'rename')
            expect(meta?.title).toBe(
              allowed ? (index === 0 ? 'Changed private' : 'Changed shared') : 'Original'
            );
          else expect(meta?.isArchived === true).toBe(allowed);
        }
      } finally {
        await server.close();
        await repo.destroy();
      }
    }
  );

  it('persists only existing sessions as user titles and confirms successful writes', async () => {
    const upsertDocMeta = vi.fn(async () => undefined);
    const waitUntilMetaSynced = vi.fn(async () => true);
    const manager = {
      repo: {
        getDocMeta: vi.fn(async (roomId: string) =>
          roomId === getSessionRoomId('missing' as SessionId)
            ? undefined
            : { meta: { id: roomId }, exists: true }
        ),
        upsertDocMeta,
      },
      waitUntilMetaSynced,
    } as unknown as LoroDocumentManager;

    const results = await persistSessionRenameItems(
      manager,
      [
        { sessionId: 'session-1' as SessionId, title: 'One' },
        { sessionId: 'missing' as SessionId, title: 'Missing' },
        { sessionId: 'session-3' as SessionId, title: 'Three' },
      ],
      'mcp.session_rename_many:current-session-id'
    );

    expect(results).toEqual([
      { sessionId: 'session-1', ok: true, title: 'One' },
      {
        sessionId: 'missing',
        ok: false,
        error: {
          code: 'SESSION_NOT_FOUND',
          message: 'Session not found: missing',
          retryable: false,
        },
      },
      { sessionId: 'session-3', ok: true, title: 'Three' },
    ]);
    expect(upsertDocMeta.mock.calls).toEqual([
      [getSessionRoomId('session-1' as SessionId), { title: 'One', titleSource: 'user' }],
      [getSessionRoomId('session-3' as SessionId), { title: 'Three', titleSource: 'user' }],
    ]);
    expect(waitUntilMetaSynced).toHaveBeenCalledOnce();
    expect(waitUntilMetaSynced).toHaveBeenCalledWith({
      reason: 'mcp.session_rename_many:current-session-id',
      timeoutMs: 30_000,
    });
  });

  it('does not request write confirmation when every session is missing', async () => {
    const waitUntilMetaSynced = vi.fn(async () => true);
    const manager = {
      repo: {
        getDocMeta: vi.fn(async () => undefined),
        upsertDocMeta: vi.fn(async () => undefined),
      },
      waitUntilMetaSynced,
    } as unknown as LoroDocumentManager;

    await expect(
      persistSessionRenameItems(
        manager,
        [{ sessionId: 'missing' as SessionId, title: 'Missing' }],
        'mcp.session_rename_many:current-session-id'
      )
    ).resolves.toEqual([
      {
        sessionId: 'missing',
        ok: false,
        error: {
          code: 'SESSION_NOT_FOUND',
          message: 'Session not found: missing',
          retryable: false,
        },
      },
    ]);
    expect(manager.repo.upsertDocMeta).not.toHaveBeenCalled();
    expect(waitUntilMetaSynced).not.toHaveBeenCalled();
  });

  it('accepts only the finite list filters and bounded batch shapes', () => {
    expect(
      SessionListToolInputSchema.safeParse({
        archive: 'any',
        openedBy: 'current',
        executionContext: { kind: 'github', repo: 'loro-dev/lody' },
        pullRequest: { exists: true, state: 'open', draft: false },
      }).success
    ).toBe(true);
    expect(
      SessionListToolInputSchema.safeParse({ pullRequest: { exists: false, state: 'open' } })
        .success
    ).toBe(false);
    expect(
      SessionCreateManyToolInputSchema.safeParse({
        operationId: 'batch-create-1',
        defaults: { machineId: 'machine-id' },
        items: [{ prompt: 'one' }, { prompt: 'two' }],
      }).success
    ).toBe(true);
    expect(
      SessionChatManyToolInputSchema.safeParse({
        operationId: 'batch-chat-1',
        items: [{ sessionId: 's', prompt: 'p' }],
      }).success
    ).toBe(true);
    const items = Array.from({ length: 21 }, (_, index) => ({ prompt: `item ${index}` }));
    expect(
      SessionCreateManyToolInputSchema.safeParse({ operationId: 'batch-21', items }).success
    ).toBe(false);
    expect(
      SessionChatManyToolInputSchema.safeParse({
        operationId: 'batch-chat-21',
        items: items.map((item) => ({ ...item, sessionId: 's' })),
      }).success
    ).toBe(false);
    expect(() => assertBatchSize(21, 20)).toThrow(/BATCH_TOO_LARGE|between 1 and 20/);
    expect(() => assertBatchSize(0, 20)).toThrow(/BATCH_TOO_LARGE|between 1 and 20/);
    expect(SessionStatusManyToolInputSchema.safeParse({ sessionIds: ['a', 'b'] }).success).toBe(
      true
    );
    expect(SessionStatusManyToolInputSchema.safeParse({ sessionIds: ['a', 'a'] }).success).toBe(
      false
    );
    expect(() =>
      assertDifferentMcpSession({ id: 'parent' as SessionId }, { id: 'child' as SessionId })
    ).not.toThrow();
    expect(() =>
      assertDifferentMcpSession({ id: 'same' as SessionId }, { id: 'same' as SessionId })
    ).toThrow(/own active session/);
  });

  it('keeps session and turn ids when an optional wait times out', () => {
    const response = buildWaitErrorResponse(
      {
        ok: true,
        sessionId: 'session-id',
        workspaceId: 'workspace-id',
        machineId: 'machine-id',
        userTurnId: 'user-turn-id',
      },
      new Error('Timed out waiting for session turn completion after 1s.')
    );

    expect(response).toMatchObject({
      ok: false,
      sessionId: 'session-id',
      userTurnId: 'user-turn-id',
      error: 'Timed out waiting for session turn completion after 1s.',
    });
    expect(response).not.toHaveProperty('wait');
  });

  it('reads status from shallow history and queue without materializing bodies', async () => {
    const doc = new LoroDoc();
    const writer = createHistoryWriter(doc);
    for (let i = 0; i < 100; i++)
      writer.append({
        id: `a-${i}`,
        role: 'assistant',
        timestamp: '2026-01-01T00:00:00Z',
        items: [{ type: 'text', text: 'large body'.repeat(100) }],
        fileDiff: [],
        finished: i < 99,
      });
    const sessionId = 'status-session' as SessionId;
    const data = createLoroSessionData({ sessionId, doc, writer });
    const manager = {
      getOrCreateSessionDoc: async () => ({ sessionData: data, getMessageQueue: async () => [{}] }),
      openIdleSessionReader: async () => undefined,
    };
    const spy = vi.spyOn(LoroMap.prototype, 'toJSON').mockImplementation(() => {
      throw new Error('Status must not materialize a body');
    });
    try {
      const result = await __lodyMcpServerInternals.readSessionExecutionSnapshot(
        manager as never,
        { id: sessionId } as never,
        { working: false, source: 'none' }
      );
      expect(result).toMatchObject({ activeTurnId: 'a-99', queuedTurnCount: 1 });
    } finally {
      spy.mockRestore();
      data.dispose();
    }
  });

  it('derives one authoritative execution phase and state', () => {
    expect(
      resolveSessionExecutionSnapshot({
        live: { working: false, source: 'none' },
        queuedTurnCount: 1,
      })
    ).toEqual({
      executionState: 'busy',
      phase: 'queued',
      queuedTurnCount: 1,
    });
    expect(
      resolveSessionExecutionSnapshot({
        live: { working: true, status: 'requestPermission', source: 'rpc' },
        activeTurnId: 'assistant:turn-1',
        queuedTurnCount: 1,
      })
    ).toEqual({
      executionState: 'busy',
      phase: 'waiting',
      activeTurnId: 'assistant:turn-1',
      queuedTurnCount: 1,
    });
  });

  it('shares one remote Machine presence read across a batch', async () => {
    const getMachinePresenceView = vi.fn(async () => ({
      online: new Set(['remote-a', 'remote-b']),
      synced: true,
    }));
    const machineLiveness = makeMachineLivenessLookupForMcp(
      { getMachinePresenceView } as never,
      createMcpContext()
    );

    await expect(
      Promise.all([
        machineLiveness('machine-id'),
        machineLiveness('remote-a'),
        machineLiveness('remote-b'),
      ])
    ).resolves.toEqual(['online', 'online', 'online']);
    expect(getMachinePresenceView).toHaveBeenCalledTimes(1);
  });

  it('separates a Machine absent from a joined presence room from one it could not check', async () => {
    const joined = makeMachineLivenessLookupForMcp(
      {
        getMachinePresenceView: vi.fn(async () => ({
          online: new Set(['remote-a']),
          synced: true,
        })),
      } as never,
      createMcpContext()
    );
    // A joined room that simply lacks the entry is real evidence of an offline Machine.
    await expect(joined('remote-b')).resolves.toBe('offline');

    const unavailable = makeMachineLivenessLookupForMcp(
      {
        getMachinePresenceView: vi.fn(async () => ({
          online: new Set(['remote-a']),
          synced: false,
        })),
      } as never,
      createMcpContext()
    );
    // An unjoined room cannot prove absence and must never read as offline: every
    // dispatch guard blocks on 'offline' alone, so this is what kept a healthy remote
    // Machine usable while presence was still joining or recycling its live read.
    await expect(unavailable('remote-b')).resolves.toBe('unknown');
    // A heartbeat received before the room left 'joined' still proves liveness.
    await expect(unavailable('remote-a')).resolves.toBe('online');
    // The local Machine never depends on the presence room to prove its own liveness.
    await expect(unavailable('machine-id')).resolves.toBe('online');
  });

  it('truncates history text on Unicode boundaries with exact omitted bytes', () => {
    const original = '🚀审查'.repeat(100);
    const result = truncateUtf8HeadTail(original, 101);
    expect(Buffer.byteLength(result.text, 'utf8')).toBeLessThanOrEqual(101);
    expect(result.text).not.toContain('�');
    expect(result.omittedBytes).toBe(
      Buffer.byteLength(original, 'utf8') -
        Buffer.byteLength(result.text.replace('\n…\n', ''), 'utf8')
    );
  });
});
