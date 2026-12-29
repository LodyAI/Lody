/**
 * Run with node --test apps/cli-rs/parity-e2e/mcp-contract-parity.test.mts
 * after CLI dependency and ACP adapter preparation. Review --print-bundle against
 * mcp_skills.rs and --print-tools against mcp_http.rs.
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
process.env.LODY_PLATFORM = 'local';
const manifest = 'apps/cli-rs/Cargo.toml';
const cargoEnv = { ...process.env, CARGO_INCREMENTAL: '0' };

const KNOWN_TOOL_GAPS: string[] = [];
const KNOWN_PARAM_GAPS = { schema: {}, unsupported: {}, legacyTimeoutIgnored: [] };
const KNOWN_PROTOCOL_GAPS: string[] = [];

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

/** For integers only, > 0 and >= 1 accept precisely the same values. Some
 * existing Rust MCP clients read minimum directly for transcript budgets. */
function integerBound(shape: Obj): Obj {
  if (shape.type !== 'integer' || shape.exclusiveMinimum !== 0 || 'minimum' in shape) return shape;
  const { exclusiveMinimum, ...rest } = shape;
  return { ...rest, minimum: exclusiveMinimum + 1 };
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
        fields[key] =
          name === 'lody_session_history' && ['maxChars', 'maxTokens'].includes(key)
            ? integerBound(shape)
            : shape;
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
    if (executing.timeoutSeconds && !properties.timeoutSeconds) {
      const bad = await call({ timeoutSeconds: 'invalid' });
      if (isDeepStrictEqual(bad, control)) legacyTimeoutIgnored.push(name);
      else {
        assert.equal(bad.code, 'INVALID_INPUT');
        assert.match(bad.message, /timeoutSeconds/);
      }
      assert.deepEqual(await call({ timeoutSeconds: 60 }), control);
    }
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
      const protocolCases = cases.slice();
      const share = {
        name: 'lody_session_manage',
        arguments: { action: 'share', arguments: { requestId: 'local-probe', purpose: 'Test' } },
      };
      const unavailable = await ask('tools/call', share, true);
      return {
        tools,
        schemas: registeredCommandSchemas(server),
        cases: protocolCases,
        share,
        unavailable,
      };
    } finally {
      await Promise.all([handler.close(), server.close()]);
    }
  } finally {
    await vite.close();
  }
}

async function protocolGaps(d: DaemonHandle, cases: Case[]) {
  const gaps = new Set<string>();
  for (const { request, expected } of cases) {
    const actual = await rustRpc(d, request);
    if (request.method === 'initialize') {
      for (const field of ['instructions', 'capabilities']) {
        if (!isDeepStrictEqual(actual.result[field], expected.result[field]))
          gaps.add('initialize.' + field);
      }
      continue;
    }
    if (request.method === 'tools/call' && !actual.result.isError)
      actual.result.content[0].text = JSON.parse(actual.result.content[0].text);
    assert.deepEqual(actual, expected, JSON.stringify(request));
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

if (process.argv.includes('--print-tools')) {
  const separate = new Set([
    'lody_today',
    'lody_today_edit',
    'lody_feedback',
    'lody_upload',
    'lody_simulator_preview',
  ]);
  for (const tool of (await readOracle()).tools) {
    if (separate.has(tool.name)) continue;
    const { properties, ...schema } = tool.inputSchema;
    const { inputSchema: _, ...metadata } = tool;
    if (tool.name === 'lody_session_history') {
      for (const field of ['maxChars', 'maxTokens'])
        properties[field] = integerBound(properties[field]);
    }
    if (
      ['lody_session_list', 'lody_session_history', 'lody_session_status_many'].includes(tool.name)
    )
      Object.assign(metadata, { annotations: { readOnlyHint: true } });
    const lines = (obj: Obj, indent: number) =>
      Object.entries(obj)
        .map(
          ([k, v]) =>
            ' '.repeat(indent) +
            JSON.stringify(k) +
            ': ' +
            JSON.stringify(v).replaceAll('9007199254740991', '9007199254740991_i64')
        )
        .join(',\n');
    console.log(
      '        {\n' +
        lines(metadata, 12) +
        ',\n            "inputSchema": {\n' +
        lines(schema, 16) +
        ',\n                "properties": {\n' +
        lines(properties, 20) +
        '\n                }\n            }\n        },'
    );
  }
} else if (process.argv.includes('--print-bundle')) await readOracle();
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
      await t.test('local share fails closed like TS', async () => {
        const actual = await rustRpc(daemon, rpc('tools/call', oracle.share));
        assert.equal(actual.result.isError, true);
        assert.deepEqual(
          JSON.parse(actual.result.content[0].text),
          JSON.parse(oracle.unavailable.content[0].text)
        );
      });
      await t.test('daemon protocol and help', async () => {
        assert.deepEqual(await protocolGaps(daemon, oracle.cases), KNOWN_PROTOCOL_GAPS);
      });
    } finally {
      await daemon.stop();
    }
  });
