/**
 * Run with node --test apps/cli-rs/parity-e2e/mcp-contract-parity.test.mts
 * after CLI dependency and ACP adapter preparation. To review a bundle refresh,
 * run the file directly with --print-bundle and diff stdout against mcp_skills.rs.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import '../../electron/scripts/node-test-ts-resolve.mjs';
import type { DaemonHandle } from './harness.mts';
const { cliReq, REPO_ROOT, startDaemon } = await import('./harness.mts');

type Obj = Record<string, any>;
type Tool = { name: string; inputSchema: Obj };
type Rpc = { jsonrpc: '2.0'; id: number; method: string; params: Obj };
type Case = { request: Rpc; expected: Obj };
const manifest = 'apps/cli-rs/Cargo.toml';
const cargoEnv = { ...process.env, CARGO_INCREMENTAL: '0' };

const KNOWN_TOOL_GAPS = [
  'lody_feedback',
  'lody_simulator_preview',
  'lody_today',
  'lody_today_edit',
  'lody_upload',
];

/** Each schema entry pins [TS, Rust], including the values of existing differences. */
const KNOWN_PARAM_GAPS = {
  schema: {
    lody_help: {
      $descriptions: [
        '{"action":"One action of an action tool.","command":"Command name; omit for the command index."}',
        '{}',
      ],
      action: ['{"maxLength":100,"minLength":1,"type":"string"}', 'absent'],
      command: ['{"maxLength":100,"minLength":1,"type":"string"}', '{"type":"string"}'],
      detail: ['{"enum":["full"],"type":"string"}', 'absent'],
      section: ['{"enum":["batch","legacy"],"type":"string"}', 'absent'],
    },
    lody_session_create: {
      $descriptions: ['sha256:ae68d1c4138e489157709583', '{}'],
      adapterId: ['absent', '{"type":"string"}'],
      agentConfigId: ['{"minLength":1,"type":"string"}', '{"type":"string"}'],
      agentRoleId: ['{"minLength":1,"type":"string"}', '{"type":"string"}'],
      agentRoleMachineId: ['{"minLength":1,"type":"string"}', '{"type":"string"}'],
      attachments: [
        '{"items":{"minLength":1,"type":"string"},"maxItems":8,"type":"array"}',
        '{"type":"array"}',
      ],
      configOptionValues: [
        '{"additionalProperties":{},"propertyNames":{"minLength":1,"type":"string"},"type":"object"}',
        '{"type":"object"}',
      ],
      deadlineSeconds: ['{"maximum":604800,"minimum":60,"type":"integer"}', '{"type":"number"}'],
      deliveryMode: ['absent', '{"type":"string"}'],
      fastMode: ['{"type":"boolean"}', 'absent'],
      items: ['{"items":{"type":"object"},"maxItems":20,"type":"array"}', '{"type":"array"}'],
      machineId: ['{"minLength":1,"type":"string"}', '{"type":"string"}'],
      mcpServerIds: [
        '{"items":{"maxLength":256,"minLength":1,"type":"string"},"maxItems":1000,"type":"array"}',
        '{"items":{"type":"string"},"type":"array"}',
      ],
      modeId: ['{"minLength":1,"type":"string"}', '{"type":"string"}'],
      modelId: ['{"minLength":1,"type":"string"}', '{"type":"string"}'],
      operationId: [
        '{"maxLength":64,"minLength":1,"pattern":"^[A-Za-z0-9._-]+$","type":"string"}',
        '{"minLength":1,"type":"string"}',
      ],
      parentConversationId: ['{"minLength":1,"type":"string"}', '{"type":["string","null"]}'],
      planMode: ['{"type":"boolean"}', 'absent'],
      prompt: ['{"type":"string"}', '{"minLength":1,"type":"string"}'],
      reasoningEffort: ['{"minLength":1,"type":"string"}', 'absent'],
      sessionId: ['absent', '{"type":"string"}'],
      speedTier: ['{"enum":["normal","fast","ultrafast"],"type":"string"}', 'absent'],
      title: ['{"maxLength":200,"minLength":1,"type":"string"}', '{"type":"string"}'],
      wait: ['absent', '{"type":"boolean"}'],
      workContext: ['sha256:f3bee2fbff37df33ac959ed7', '{"type":"object"}'],
    },
    lody_session_chat: {
      $descriptions: ['sha256:bb79f5fa23855091d2fc8d2e', '{}'],
      $root: [
        '{"additionalProperties":false,"type":"object"}',
        '{"additionalProperties":false,"required":["sessionId","prompt"],"type":"object"}',
      ],
      attachments: [
        '{"items":{"minLength":1,"type":"string"},"maxItems":8,"type":"array"}',
        '{"type":"array"}',
      ],
      configOptionValues: ['absent', '{"type":"object"}'],
      deadlineSeconds: ['{"maximum":604800,"minimum":60,"type":"integer"}', '{"type":"number"}'],
      defaults: ['sha256:ae446baa367959029e344899', '{"type":"object"}'],
      deliveryMode: [
        '{"enum":["queue","steer"],"type":"string"}',
        '{"enum":["queue","steer","interrupt"],"type":"string"}',
      ],
      items: ['sha256:344b5997f2e6b3b6523919e5', '{"type":"array"}'],
      mcpServerIds: [
        '{"items":{"maxLength":256,"minLength":1,"type":"string"},"maxItems":1000,"type":"array"}',
        '{"items":{"type":"string"},"type":"array"}',
      ],
      modeId: ['absent', '{"type":"string"}'],
      modelId: ['absent', '{"type":"string"}'],
      operationId: [
        '{"maxLength":64,"minLength":1,"pattern":"^[A-Za-z0-9._-]+$","type":"string"}',
        '{"minLength":1,"type":"string"}',
      ],
      prompt: ['{"type":"string"}', '{"minLength":1,"type":"string"}'],
      quotes: ['sha256:b0393df9a5ee1b6f98ebe960', '{"type":"array"}'],
      steerActiveTurn: ['absent', '{"type":"boolean"}'],
      wait: ['absent', '{"type":"boolean"}'],
    },
    lody_session_cancel: {
      $descriptions: ['{"sessionId":"Target session id."}', '{}'],
    },
    lody_session_list: {
      $descriptions: ['sha256:af40b82c6878aab93c8d4704', 'sha256:17832e66c4e4047ed891bcbb'],
      agentConfigId: ['{"minLength":1,"type":"string"}', '{"type":"string"}'],
      agentRoleId: ['{"minLength":1,"type":"string"}', '{"type":"string"}'],
      archive: [
        '{"default":"active","enum":["active","archived","any"],"type":"string"}',
        '{"enum":["active","archived","any"],"type":"string"}',
      ],
      createdBy: ['{"const":"me","type":"string"}', '{"type":"string"}'],
      cursor: ['{"type":["string","null"]}', '{"type":"string"}'],
      executionContext: ['sha256:eb8bb9936c4193f2cc5b5d75', 'sha256:ee62721a4c6cec56ad8c5af3'],
      executionState: [
        '{"enum":["idle","busy"],"type":"string"}',
        '{"enum":["busy","idle"],"type":"string"}',
      ],
      limit: [
        '{"exclusiveMinimum":0,"maximum":100,"type":"integer"}',
        '{"maximum":100,"minimum":1,"type":"integer"}',
      ],
      machineId: ['{"minLength":1,"type":"string"}', '{"type":"string"}'],
      openedBy: ['{"minLength":1,"type":"string"}', '{"type":"string"}'],
      parent: ['{"minLength":1,"type":"string"}', '{"type":"string"}'],
      parentConversation: ['{"minLength":1,"type":"string"}', '{"type":"string"}'],
      pullRequest: ['sha256:5dd43d61de88b717123e6d36', 'sha256:8fe355bdcefab177250d390d'],
      query: ['{"maxLength":200,"minLength":1,"type":"string"}', '{"type":"string"}'],
      updatedAfter: ['{"format":"date-time","type":"string"}', '{"type":"string"}'],
    },
    lody_session_history: {
      $descriptions: ['sha256:1198052ffbc5f7349c8e4075', 'sha256:8ecd9a1bc953073298236dc3'],
      cursor: ['{"type":["string","null"]}', '{"type":"string"}'],
      format: [
        '{"enum":["json","compact"],"type":"string"}',
        '{"enum":["compact","json"],"type":"string"}',
      ],
      limit: [
        '{"exclusiveMinimum":0,"maximum":50,"type":"integer"}',
        '{"maximum":50,"minimum":1,"type":"integer"}',
      ],
      maxChars: [
        '{"exclusiveMinimum":0,"maximum":100000,"type":"integer"}',
        '{"maximum":100000,"minimum":100,"type":"integer"}',
      ],
      maxTokens: [
        '{"exclusiveMinimum":0,"maximum":32000,"type":"integer"}',
        '{"maximum":32000,"minimum":500,"type":"integer"}',
      ],
      offset: [
        '{"maximum":9007199254740991,"minimum":0,"type":"integer"}',
        '{"minimum":0,"type":"integer"}',
      ],
      role: [
        '{"enum":["user","assistant"],"type":"string"}',
        '{"enum":["user","assistant","all"],"type":"string"}',
      ],
      sessionId: ['{"minLength":1,"type":"string"}', '{"type":"string"}'],
      since: ['{"format":"date-time","type":"string"}', '{"type":"string"}'],
      turnId: ['{"minLength":1,"type":"string"}', '{"type":"string"}'],
    },
    lody_session_status_many: {
      sessionIds: [
        '{"items":{"minLength":1,"type":"string"},"maxItems":1000,"type":"array"}',
        '{"items":{"minLength":1,"type":"string"},"maxItems":50,"minItems":1,"type":"array"}',
      ],
    },
    lody_catalog: {
      $descriptions: ['sha256:fbb81e565203b07d1be4ff54', 'sha256:7303e673f298f9c2470c4316'],
      arguments: [
        '{"additionalProperties":{},"propertyNames":{"type":"string"},"type":"object"}',
        '{"type":"object"}',
      ],
    },
    lody_schedule: {
      $descriptions: [
        '{"action":"propose | propose_edit | pause","arguments":"Fields of the chosen action; lody_help({command, action}) lists them."}',
        '{}',
      ],
      arguments: [
        '{"additionalProperties":{},"propertyNames":{"type":"string"},"type":"object"}',
        '{"type":"object"}',
      ],
    },
    lody_automation: {
      command: ['sha256:0c03385a8fa476f9b9694860', '{"type":"object"}'],
    },
    lody_operation: {
      $descriptions: [
        '{"action":"get{operationId} | batch | list","arguments":"Fields of the chosen action; lody_help({command, action}) lists them."}',
        '{}',
      ],
      $root: [
        '{"additionalProperties":false,"required":["action"],"type":"object"}',
        '{"additionalProperties":false,"type":"object"}',
      ],
      action: [
        '{"enum":["get","batch","list"],"type":"string"}',
        '{"enum":["get","list"],"type":"string"}',
      ],
      arguments: [
        '{"additionalProperties":{},"propertyNames":{"type":"string"},"type":"object"}',
        '{"type":"object"}',
      ],
      cursor: ['absent', '{"type":"string"}'],
      limit: ['absent', '{"maximum":100,"minimum":1,"type":"integer"}'],
      operationId: ['absent', '{"type":"string"}'],
      state: ['absent', '{"enum":["active","finished"],"type":"string"}'],
    },
    lody_operation_cancel: {
      operationId: [
        '{"maxLength":64,"minLength":1,"pattern":"^[A-Za-z0-9._-]+$","type":"string"}',
        '{"minLength":1,"type":"string"}',
      ],
    },
    lody_session_create_options: {
      $descriptions: ['sha256:2007299c6b6338695c6abd87', '{}'],
    },
    lody_session_manage: {
      $descriptions: ['sha256:39afcc257734987557453b3b', 'sha256:bc63089eb80f2d9d5768a3ee'],
      action: [
        '{"enum":["rename","archive","set_parent","settle","share","pr_link","pr_unlink","pr_list"],"type":"string"}',
        '{"enum":["rename","archive","set_parent","settle","pr_link","pr_unlink","pr_list"],"type":"string"}',
      ],
      arguments: [
        '{"additionalProperties":{},"propertyNames":{"type":"string"},"type":"object"}',
        '{"type":"object"}',
      ],
    },
    lody_agent_role: {
      $descriptions: [
        '{"action":"create | update","arguments":"Fields of the chosen action; lody_help({command, action}) lists them."}',
        '{}',
      ],
      arguments: [
        '{"additionalProperties":{},"propertyNames":{"type":"string"},"type":"object"}',
        '{"type":"object"}',
      ],
    },
    lody_mcp_configure: {
      $descriptions: [
        '{"description":"Optional human-readable purpose.","name":"Unique workspace display name. Existing names must be updated in trusted UI/CLI."}',
        '{}',
      ],
      connection: ['sha256:20e4aa90115b980820a4738c', '{"type":"object"}'],
    },
    lody_session_queue: {
      action: [
        '{"enum":["list","withdraw","replace"],"type":"string"}',
        '{"enum":["list","withdraw"],"type":"string"}',
      ],
      operationId: [
        '{"maxLength":64,"minLength":1,"pattern":"^[A-Za-z0-9._-]+$","type":"string"}',
        'absent',
      ],
      prompt: ['{"minLength":1,"type":"string"}', 'absent'],
      userTurnId: ['{"minLength":1,"type":"string"}', '{"type":"string"}'],
    },
    lody_report_preview_candidate: {
      $descriptions: ['sha256:0702b1d8dfd3f032debede15', '{}'],
      command: ['{"minLength":1,"type":"string"}', '{"type":"string"}'],
      cwd: ['{"minLength":1,"type":"string"}', '{"type":"string"}'],
      devServerType: ['{"minLength":1,"type":"string"}', '{"type":"string"}'],
      path: ['{"minLength":1,"type":"string"}', '{"type":"string"}'],
      pid: [
        '{"exclusiveMinimum":0,"maximum":9007199254740991,"type":"integer"}',
        '{"type":"integer"}',
      ],
      protocol: ['{"const":"http","default":"http","type":"string"}', '{"type":"string"}'],
    },
  },
  unsupported: {
    lody_session_create: ['attachments', 'defaults', 'items', 'sessionId', 'wait'],
    lody_session_chat: ['attachments', 'defaults', 'items', 'quotes', 'wait'],
  },
  legacyTimeoutIgnored: ['lody_session_chat', 'lody_session_create'],
};
const KNOWN_PROTOCOL_GAPS = [
  'initialize.capabilities',
  'initialize.instructions',
  'lody_help',
  'lody_help.action',
  'lody_help.action.full',
  'lody_help.errors',
  'lody_help.full',
  'lody_help.index',
  'lody_help.section.batch',
  'lody_help.section.legacy',
  'resources/list',
  'resources/read',
  'server/discover',
  'skills/get',
  'skills/list',
];

function catalog(tools: Tool[]) {
  const result = new Map(tools.map((tool) => [tool.name, tool.inputSchema]));
  assert.equal(result.size, tools.length, 'duplicate tool name');
  return result;
}

function canonical(value: any): any {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical(value[key])])
  );
}

/** Larger subtrees are fingerprinted in full to catch changes inside a known gap. */
function describe(value: any) {
  if (value === undefined) return 'absent';
  const text = JSON.stringify(canonical(value));
  return text.length < 150
    ? text
    : 'sha256:' + createHash('sha256').update(text).digest('hex').slice(0, 24);
}

function schemaGaps(ts: Map<string, Obj>, rust: Map<string, Obj>) {
  const gaps: Obj = {};
  for (const [name, schema] of rust) {
    const oracle = ts.get(name)!;
    const diff: Obj = {};
    const split = ({ properties, $schema, ...root }: Obj): Obj => {
      const fields: Obj = {};
      const notes: Obj = {};
      for (const [key, { description, ...shape }] of Object.entries<Obj>(properties)) {
        fields[key] = shape;
        if (description !== undefined) notes[key] = description;
      }
      return { ...fields, $root: root, $descriptions: notes };
    };
    const left = split(oracle),
      right = split(schema);
    for (const key of [...new Set([...Object.keys(left), ...Object.keys(right)])].sort()) {
      if (!isDeepStrictEqual(left[key], right[key]))
        diff[key] = [describe(left[key]), describe(right[key])];
    }
    if (Object.keys(diff).length) gaps[name] = diff;
  }
  return gaps;
}

async function rustRpc(d: DaemonHandle, request: Rpc) {
  const response = await d.requestUds(
    d.runInfo.controlSocketPath,
    'POST',
    '/mcp-control',
    request,
    {
      'x-lody-local-token': d.runInfo.token,
      'x-lody-local-control': '1',
      'x-lody-mcp-session-id': 'contract-test',
      'x-lody-mcp-workspace-id': d.workspaceId,
      'x-lody-mcp-machine-id': d.machineId,
      'x-lody-mcp-workdir-b64': Buffer.from(d.tmpRoot).toString('base64url'),
    },
    { timeoutMs: 10000 }
  );
  assert.equal(response.status, 200, request.method);
  assert.equal(response.json.id, request.id);
  assert.equal(response.json.jsonrpc, '2.0');
  return response.json;
}

function rpc(method: string, params: Obj = {}): Rpc {
  return { jsonrpc: '2.0', id: 1, method, params };
}

/**
 * Probe one field at a time before operation acceptance. A missing operationId
 * gives a stable control response for both valid and wrong-typed legacy timeouts.
 */
async function runtimeGaps(d: DaemonHandle, rust: Map<string, Obj>, schemas: Obj[]) {
  const unsupported: Record<string, string[]> = {};
  const legacyTimeoutIgnored: string[] = [];
  for (const name of ['lody_session_chat', 'lody_session_create']) {
    const properties = rust.get(name)!.properties;
    const executing = schemas.find((s) => s.command === name)!.schema.properties;
    const base =
      name === 'lody_session_chat' ? { sessionId: 'target', prompt: 'test' } : { prompt: 'test' };
    const call = async (extra: Obj) => {
      const res = await rustRpc(d, rpc('tools/call', { name, arguments: { ...base, ...extra } }));
      assert.equal(res.result?.isError, true, JSON.stringify(res));
      return JSON.parse(res.result.content[0].text).error;
    };
    const control = await call({});
    assert.equal(control.code, 'INVALID_INPUT');
    assert.match(control.message, /operationId/);
    const examples: Obj = {
      operationId: ' ',
      attachments: ['test.txt'],
      quotes: [{ messageId: 'test' }],
      items: [base],
      deadlineSeconds: 60,
      deliveryMode: 'queue',
      agentRoleMachineId: 'machine',
    };
    for (const [key, field] of Object.entries<Obj>(properties)) {
      const sample =
        examples[key] ??
        field.enum?.[0] ??
        ({ object: {}, array: ['test'], boolean: true, number: 1, integer: 1 } as Obj)[
          field.type
        ] ??
        'test';
      const error = await call({ [key]: sample });
      if (error.code === 'UNSUPPORTED') (unsupported[name] ??= []).push(key);
      else assert.equal(error.code, 'INVALID_INPUT', name + '.' + key);
    }
    unsupported[name]?.sort();
    if (
      executing.timeoutSeconds &&
      !properties.timeoutSeconds &&
      isDeepStrictEqual(await call({ timeoutSeconds: 'invalid' }), control) &&
      isDeepStrictEqual(await call({ timeoutSeconds: 60 }), control)
    )
      legacyTimeoutIgnored.push(name);
  }
  return { unsupported, legacyTimeoutIgnored };
}

/** Load the CLI and SDK in one ESM graph so the SDK recognizes McpServer instances. */
async function readOracle() {
  const root = path.join(REPO_ROOT, 'apps/cli');
  const { createServer } = await import(cliReq.resolve('vite'));
  const sdk = '@modelcontextprotocol/server';
  const { createMcpHandler, McpServer } = await import(
    cliReq.resolve(sdk).replace(/\.cjs$/, '.mjs')
  );
  const vite = await createServer({
    root,
    configFile: false,
    ssr: { external: [sdk] },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    resolve: { alias: { '@/pkg': root + '/package.json', '@': root + '/src', src: root + '/src' } },
  });
  try {
    const { buildLodyMcpServer } = await vite.ssrLoadModule('/src/mcp/lody-mcp-server.ts');
    const { registeredCommandSchemas, createToolHelpServer } =
      await vite.ssrLoadModule('/src/mcp/tool-help.ts');
    const server = buildLodyMcpServer();
    const handler = createMcpHandler(buildLodyMcpServer);
    try {
      const cases: Case[] = [];
      const ask = async (
        method: string,
        params: Obj = {},
        negative = false,
        transport = handler
      ) => {
        const version = '2026-07-28';
        const modern = method !== 'initialize';
        const request = rpc(
          method,
          modern
            ? {
                ...params,
                _meta: {
                  'io.modelcontextprotocol/protocolVersion': version,
                  'io.modelcontextprotocol/clientInfo': { name: 'parity', version: '1' },
                  'io.modelcontextprotocol/clientCapabilities': {},
                },
              }
            : params
        );
        const response = await transport.fetch(
          new Request('http://localhost/mcp', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              accept: 'application/json, text/event-stream',
              ...(modern ? { 'mcp-method': method, 'mcp-protocol-version': version } : {}),
              ...(params.name ? { 'mcp-name': params.name } : {}),
              ...(method === 'resources/read' ? { 'mcp-name': params.uri } : {}),
            },
            body: JSON.stringify(request),
          })
        );
        const text = await response.text();
        const expected = JSON.parse(text.startsWith('event:') ? text.split('data: ')[1] : text);
        assert.equal(
          Boolean(expected.error || expected.result?.isError),
          negative,
          method + ': ' + text.slice(0, 400)
        );
        if (method === 'tools/call' && !negative)
          expected.result.content[0].text = JSON.parse(expected.result.content[0].text);
        if (method !== 'tools/list' && transport === handler) cases.push({ request, expected });
        return expected.result;
      };
      const tools: Tool[] = (await ask('tools/list')).tools;
      await ask('initialize', {
        protocolVersion: '2025-03-26',
        clientInfo: { name: 'parity', version: '1' },
        capabilities: {},
      });
      await ask('server/discover');
      for (const { uri } of (await ask('skills/list')).skills) await ask('skills/get', { uri });
      for (const { uri } of (await ask('resources/list')).resources)
        await ask('resources/read', { uri });
      await ask('skills/list', { cursor: 'unknown' }, true);
      await ask('skills/list', { cursor: 1 }, true);
      await ask('skills/get', { uri: 'skill://genui/references/svg.md' }, true);
      await ask('skills/get', { uri: 'skill://missing/SKILL.md' }, true);
      await ask('skills/get', { name: 'lody' }, true);
      await ask('resources/read', { uri: 'skill://lody/../genui/SKILL.md' }, true);
      const help = async (args: Obj, negative = false) =>
        (await ask('tools/call', { name: 'lody_help', arguments: args }, negative)).content[0].text;
      const index = await help({});
      assert.deepEqual(
        index.commands.map((c: Obj) => c.name).sort(),
        tools
          .map((t) => t.name)
          .filter((n) => n !== 'lody_help')
          .sort()
      );
      for (const { name: command } of index.commands) {
        const summary = await help({ command });
        await help({ command, detail: 'full' });
        for (const { action } of summary.actions ?? []) {
          await help({ command, action });
          await help({ command, action, detail: 'full' });
        }
        for (const section of summary.sections ?? []) await help({ command, section });
      }
      for (const args of [
        { command: 'unknown' },
        { action: 'get' },
        { command: 'lody_session_chat', section: 'bad' },
        { command: 'lody_session_chat', extra: true },
        { command: 'lody_session_chat', action: 5 },
        { command: 'lody_session_manage', action: 'unknown' },
        { command: 'lody_session_chat', section: 'legacy', detail: 'full' },
        { command: 'lody_catalog', detail: 'summary' },
        { command: 'lody_session_history', action: 'get' },
        { command: 'lody_automation', section: 'batch' },
      ])
        await help(args, true);
      if (process.argv.includes('--print-bundle')) {
        const { registerSimulatorPreviewTool } = await vite.ssrLoadModule(
          '/src/mcp/simulator-preview-tool.ts'
        );
        const simulator = async (platforms: string[]) => {
          const standalone = createMcpHandler(() => {
            const host = new McpServer({ name: 'lody', version: '0.1.0' });
            registerSimulatorPreviewTool(createToolHelpServer(host), {}, platforms);
            return host;
          });
          try {
            const result = await ask(
              'tools/call',
              {
                name: 'lody_help',
                arguments: { command: 'lody_simulator_preview', detail: 'full' },
              },
              false,
              standalone
            );
            return result.content[0].text;
          } finally {
            await standalone.close();
          }
        };
        printBundle(cases, await simulator(['ios', 'android']), await simulator(['android']));
      }
      return { tools, schemas: registeredCommandSchemas(server), cases };
    } finally {
      await Promise.all([handler.close(), server.close()]);
    }
  } finally {
    await vite.close();
  }
}

/** Only allow the exact old responses until the daemon exposes the new handler. */
async function protocolGaps(d: DaemonHandle, tools: Tool[], cases: Case[]) {
  const gaps = new Set<string>();
  for (const { request, expected } of cases) {
    const { method, params } = request;
    const actual = await rustRpc(d, request);
    if (method === 'initialize') {
      for (const field of ['instructions', 'capabilities']) {
        if (!isDeepStrictEqual(actual.result[field], expected.result[field])) {
          assert.deepEqual(
            actual.result[field],
            field === 'instructions' ? undefined : { tools: { listChanged: false } }
          );
          gaps.add('initialize.' + field);
        }
      }
      continue;
    }
    if (method !== 'tools/call') {
      if (actual.error?.code === -32601) {
        assert.equal(actual.error.message, 'Method not found: ' + method);
        gaps.add(method);
      } else assert.deepEqual(actual, expected);
      continue;
    }
    const result = actual.result;
    if (!result.isError) result.content[0].text = JSON.parse(result.content[0].text);
    if (isDeepStrictEqual(actual, expected)) continue;
    const { command, action, detail, section } = params.arguments;
    const tool = tools.find((t) => t.name === command);
    const old =
      command === undefined
        ? { command: 'index', tools }
        : tool
          ? { command, tool }
          : { ok: false, code: 'NOT_FOUND', error: "unknown Lody MCP command '" + command + "'" };
    const error = command !== undefined && !tool;
    if (error) result.content[0].text = JSON.parse(result.content[0].text);
    assert.deepEqual(
      result,
      { content: [{ type: 'text', text: old }], isError: error },
      JSON.stringify(params.arguments)
    );
    if (expected.result.isError) {
      gaps.add('lody_help.errors');
      continue;
    }
    const key =
      'lody_help' +
      (!command ? '.index' : action ? '.action' : section ? '.section.' + section : '') +
      (detail ? '.full' : '');
    gaps.add(key);
  }
  return [...gaps].sort();
}

/** Rebuild only the content that cannot be embedded directly with include_str!. */
function printBundle(cases: Case[], mac: Obj, android: Obj) {
  const emit = (name: string, content: string) => {
    assert.ok(!content.includes('"###'));
    process.stdout.write('\nconst ' + name + ': &str = r###"' + content + '"###;\n');
  };
  const commands = new Map<string, Obj>();
  for (const { request, expected } of cases) {
    const result = expected.result;
    if (!result || result.isError) continue;
    if (request.method === 'initialize') emit('INSTRUCTIONS', result.instructions);
    if (request.method === 'resources/read') {
      const { uri, text } = result.contents[0];
      const match = uri.match(/\/(\w+)\.schema\.json$/);
      if (match) emit(match[1].toUpperCase() + '_SCHEMA', text);
    }
    if (request.method !== 'tools/call') continue;
    const reply = result.content[0].text;
    const { command, action, section } = reply;
    if (!command || action) continue;
    const entry = commands.get(command) ?? {};
    if (section) {
      (entry.sectionHelp ??= {})[section] = reply;
    } else {
      const merged = { ...entry, ...reply };
      if (entry.actions)
        merged.actions = entry.actions.map((item: Obj, i: number) => ({
          ...item,
          ...reply.actions[i],
        }));
      commands.set(command, merged);
    }
  }
  commands.set(mac.command, mac);
  emit('HELP', JSON.stringify([...commands.values()], null, 2));
  emit('ANDROID_HELP', JSON.stringify(android, null, 2));
}

if (process.argv.includes('--print-bundle')) await readOracle();
else
  test('MCP contracts follow the executing TS registrations', async (t) => {
    const oracle = await readOracle();
    const ts = catalog(oracle.tools);
    assert.equal(ts.size, 23);
    await t.test(
      'standalone Rust module matches all TS skill, resource, discovery and help replies',
      () => {
        const output = execFileSync(
          'cargo',
          [
            'test',
            '--locked',
            '--manifest-path',
            manifest,
            '-p',
            'lody-entry',
            '--test',
            'mcp_skills_unit',
            '--',
            '--ignored',
            '--exact',
            'compare_ts_responses',
          ],
          {
            cwd: REPO_ROOT,
            env: cargoEnv,
            input: JSON.stringify(oracle.cases),
            encoding: 'utf8',
            maxBuffer: 8 * 1024 * 1024,
          }
        );
        assert.match(output, /1 passed/);
        t.diagnostic(oracle.cases.length + ' TS responses compared');
      }
    );
    const build = execFileSync(
      'cargo',
      [
        'build',
        '--locked',
        '--manifest-path',
        manifest,
        '-p',
        'lody',
        '--bin',
        'lody',
        '--message-format=json',
      ],
      { cwd: REPO_ROOT, env: cargoEnv, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }
    );
    const binary = build
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .find((r) => r.target?.name === 'lody' && r.executable);
    assert.ok(binary?.executable);
    const daemon = await startDaemon({ target: 'rust', rustBin: binary.executable });
    try {
      const tools: Tool[] = (await rustRpc(daemon, rpc('tools/list'))).result.tools;
      const rust = catalog(tools);
      await t.test('registered tools and exact missing set', () => {
        assert.deepEqual(
          [...rust.keys()].filter((name) => !ts.has(name)),
          []
        );
        assert.deepEqual([...ts.keys()].filter((name) => !rust.has(name)).sort(), KNOWN_TOOL_GAPS);
      });
      await t.test('input schemas and runtime rejections', async () => {
        const runtime = await runtimeGaps(daemon, rust, oracle.schemas);
        assert.deepEqual({ ...runtime, schema: schemaGaps(ts, rust) }, KNOWN_PARAM_GAPS);
      });
      await t.test('daemon protocol and help', async () => {
        assert.deepEqual(await protocolGaps(daemon, tools, oracle.cases), KNOWN_PROTOCOL_GAPS);
      });
    } finally {
      await daemon.stop();
    }
  });
