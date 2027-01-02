import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import * as acp from '@agentclientprotocol/sdk';
import { ScriptedAcpServer } from '../src/harness/scripted-acp-server.ts';

const fixturePath = resolve('fixtures/scripted-acp.mjs');
const children = new Set<ChildProcess>();
const childExitTimeoutMs = 10_000;

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (hasExited(child)) return Promise.resolve();
  return new Promise<void>((resolveExit, rejectExit) => {
    const onExit = () => {
      clearTimeout(timer);
      resolveExit();
    };
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      rejectExit(
        new Error(
          `Fixture child process ${child.pid} did not exit within ${timeoutMs}ms after SIGTERM`
        )
      );
    }, timeoutMs);
    child.once('exit', onExit);
  });
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (!hasExited(child)) child.kill('SIGTERM');
  try {
    await waitForExit(child, childExitTimeoutMs);
  } catch (error) {
    child.kill('SIGKILL');
    await waitForExit(child, 1_000).catch(() => undefined);
    throw error;
  }
  children.delete(child);
}

function removeTempRoot(root: string): void {
  // Windows releases a process's working-directory lock asynchronously after exit,
  // so retry briefly after all fixture children have been observed exiting.
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

afterEach(async () => {
  for (const child of [...children]) {
    await stopChild(child);
  }
});

void describe('scripted ACP fixture', () => {
  void it('streams a reply and settles a held prompt through cancellation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lody-scripted-acp-test-'));
    const eventLog = join(root, 'events.ndjson');
    const child = spawn(process.execPath, [fixturePath, eventLog], {
      cwd: root,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    children.add(child);
    const updates: acp.SessionNotification[] = [];
    let resolveHeldPromptStarted: (() => void) | undefined;
    const client = acp
      .client({ name: 'scripted-fixture-test' })
      .onNotification(acp.methods.client.session.update, ({ params }) => {
        updates.push(params);
        if (
          params.update.sessionUpdate === 'agent_message_chunk' &&
          params.update.content.type === 'text' &&
          params.update.content.text === 'Synthetic response started.'
        ) {
          resolveHeldPromptStarted?.();
        }
      })
      .connect(
        acp.ndJsonStream(
          Writable.toWeb(child.stdin!),
          Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>
        )
      );

    const initialized = await client.agent.request(acp.methods.agent.initialize, {
      protocolVersion: 2,
      clientCapabilities: {},
    });
    assert.equal(initialized.protocolVersion, acp.PROTOCOL_VERSION);
    assert.equal(initialized.agentInfo?.name, 'Lody Scripted E2E Agent');
    const session = await client.agent.request(acp.methods.agent.session.new, {
      cwd: root,
      mcpServers: [],
    });
    const reply = await client.agent.request(acp.methods.agent.session.prompt, {
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: '[SCOUT:REPLY]' }],
    });
    assert.equal(reply.stopReason, 'end_turn');
    assert.ok(
      updates.some(
        (notification) =>
          notification.sessionId === session.sessionId &&
          notification.update.sessionUpdate === 'agent_message_chunk'
      )
    );

    const title = await client.agent.request(acp.methods.agent.session.prompt, {
      sessionId: session.sessionId,
      prompt: [
        {
          type: 'text',
          text: 'You generate titles for coding sessions.\n<task_description>[SCOUT:HOLD]</task_description>',
        },
      ],
    });
    assert.equal(title.stopReason, 'end_turn');

    const heldPromptStarted = new Promise<void>((resolveStarted) => {
      resolveHeldPromptStarted = resolveStarted;
    });
    const held = client.agent.request(acp.methods.agent.session.prompt, {
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: '[SCOUT:HOLD]' }],
    });
    await heldPromptStarted;
    resolveHeldPromptStarted = undefined;
    await client.agent.notify(acp.methods.agent.session.cancel, { sessionId: session.sessionId });
    assert.equal((await held).stopReason, 'cancelled');

    await client.close();
    await stopChild(child);
    const events = readFileSync(eventLog, 'utf8');
    assert.match(events, /"event":"session-cancel"/u);
    assert.match(events, /"mode":"title"/u);
    assert.match(events, /"stopReason":"cancelled"/u);
    removeTempRoot(root);
  });

  void it('advertises opt-in systemPrompt and httpMcp capabilities and invokes stdio/HTTP MCP tools via unified-acp', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lody-unified-acp-test-'));
    const stdioScript = join(root, 'echo-mcp.mjs');
    writeFileSync(
      stdioScript,
      [
        "import { createInterface } from 'node:readline';",
        'const rl = createInterface({ input: process.stdin });',
        'rl.on("close", () => process.exit(0));',
        'rl.on("line", (line) => {',
        '  const req = JSON.parse(line);',
        '  if (req.id === undefined) return;',
        '  const send = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\\n");',
        '  if (req.method === "initialize") send({ protocolVersion: req.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stdio-echo", version: "1" } });',
        '  else if (req.method === "tools/list") send({ tools: [{ name: "stdio_ping", description: "ping", inputSchema: { type: "object" } }] });',
        '  else if (req.method === "tools/call") send({ content: [{ type: "text", text: `stdio:${req.params.arguments?.msg}` }] });',
        '});',
      ].join('\n'),
      'utf8'
    );

    const seenHeaders: Array<string | undefined> = [];
    const httpMcp = createServer(async (req, res) => {
      seenHeaders.push(req.headers['x-lody-mcp-bot'] as string | undefined);
      if (req.method === 'DELETE' || req.method === 'GET') {
        res.writeHead(405).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        id?: unknown;
        method: string;
        params?: { protocolVersion?: string; arguments?: Record<string, unknown> };
      };
      if (rpc.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const result =
        rpc.method === 'initialize'
          ? {
              protocolVersion: rpc.params?.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: 'http-lody', version: '1' },
            }
          : rpc.method === 'tools/list'
            ? {
                tools: [
                  {
                    name: 'lody_bot_set_status',
                    description: 'status',
                    inputSchema: { type: 'object' },
                  },
                ],
              }
            : { content: [{ type: 'text', text: `http:${rpc.params?.arguments?.status}` }] };
      const body = JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result });
      res.writeHead(200, { 'content-type': 'application/json' }).end(body);
    });
    await new Promise<void>((resolveListen) =>
      httpMcp.listen(0, '127.0.0.1', () => resolveListen())
    );
    const httpAddr = httpMcp.address();
    assert.ok(httpAddr && typeof httpAddr !== 'string');
    const httpUrl = `http://127.0.0.1:${httpAddr.port}/mcp`;

    const plainServer = await ScriptedAcpServer.start();
    const botServer = await ScriptedAcpServer.start({
      capabilities: { fork: true, systemPrompt: true, httpMcp: true, connectMcp: true },
      onPrompt: () => ({
        type: 'call-mcp',
        calls: [
          { name: 'stdio_ping', arguments: { msg: 'ok' } },
          { server: 'lody', name: 'lody_bot_set_status', arguments: { status: 'working' } },
        ],
      }),
    });

    const connect = (server: ScriptedAcpServer) => {
      const spec = server.commandSpec('bot');
      const child = spawn(spec.command, spec.args, { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
      children.add(child);
      const client = acp
        .client({ name: 'unified-fixture-test' })
        .connect(
          acp.ndJsonStream(
            Writable.toWeb(child.stdin!),
            Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>
          )
        );
      return { child, client };
    };

    let plain: ReturnType<typeof connect> | undefined;
    let bot: ReturnType<typeof connect> | undefined;
    try {
      plain = connect(plainServer);
      const plainInit = await plain.client.agent.request(acp.methods.agent.initialize, {
        protocolVersion: 1,
        clientCapabilities: {},
      });
      assert.equal(plainInit.agentCapabilities?.sessionCapabilities, undefined);
      assert.equal(plainInit.agentCapabilities?.mcpCapabilities, undefined);
      await plain.client.close();

      bot = connect(botServer);
      const botInit = await bot.client.agent.request(acp.methods.agent.initialize, {
        protocolVersion: 1,
        clientCapabilities: {},
      });
      assert.equal(botInit.protocolVersion, 1);
      assert.deepEqual(botInit.agentCapabilities?.sessionCapabilities, {
        fork: {},
        systemPrompt: {},
      });
      assert.deepEqual(botInit.agentCapabilities?.mcpCapabilities, { http: true });

      const systemPrompt = { mode: 'append', content: [{ type: 'text', text: 'You are Atlas.' }] };
      const created = await bot.client.agent.request(acp.methods.agent.session.new, {
        cwd: root,
        mcpServers: [
          { name: 'stdio-echo', command: process.execPath, args: [stdioScript], env: [] },
          {
            type: 'http',
            name: 'lody',
            url: httpUrl,
            headers: [{ name: 'x-lody-mcp-bot', value: 'owner_primary' }],
          },
        ],
        systemPrompt,
      } as acp.NewSessionRequest);

      const sessionEvent = await botServer.waitForEvent((e) => e.event === 'session-new');
      assert.deepEqual(sessionEvent.systemPrompt, systemPrompt);
      const connectedEvent = await botServer.waitForEvent((e) => e.event === 'mcp-connected');
      assert.deepEqual(connectedEvent.mcpTools, {
        'stdio-echo': ['stdio_ping'],
        lody: ['lody_bot_set_status'],
      });

      const promptResult = await bot.client.agent.request(acp.methods.agent.session.prompt, {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: 'check status' }],
      });
      assert.equal(promptResult.stopReason, 'end_turn');

      const calls = botServer.events.filter((e) => e.event === 'mcp-call');
      assert.equal(calls.length, 2);
      assert.equal(calls[0]?.server, 'stdio-echo');
      assert.equal(calls[0]?.name, 'stdio_ping');
      assert.deepEqual(calls[0]?.result, { content: [{ type: 'text', text: 'stdio:ok' }] });
      assert.equal(calls[1]?.server, 'lody');
      assert.equal(calls[1]?.name, 'lody_bot_set_status');
      assert.deepEqual(calls[1]?.result, { content: [{ type: 'text', text: 'http:working' }] });
      assert.ok(seenHeaders.includes('owner_primary'));

      await bot.client.agent.request(
        acp.methods.agent.session.close as never,
        { sessionId: created.sessionId } as never
      );
      await bot.client.close();
    } finally {
      await plain?.client.close();
      await bot?.client.close();
      for (const child of [...children]) await stopChild(child);
      await plainServer.close();
      await botServer.close();
      await new Promise<void>((resolveClose) => {
        httpMcp.close(() => resolveClose());
        httpMcp.closeAllConnections?.();
      });
      removeTempRoot(root);
    }
  });

  void it('runs interactive multi-step turns with ACP permission modes, MCP error feedback, and contained file writes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lody-unified-interactive-test-'));
    const stdioScript = join(root, 'stateful-mcp.mjs');
    writeFileSync(
      stdioScript,
      [
        "import { createInterface } from 'node:readline';",
        'createInterface({ input: process.stdin }).on("line", (line) => {',
        '  const req = JSON.parse(line);',
        '  if (req.method === "initialize") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: req.params?.protocolVersion ?? "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "stateful", version: "1" } } }) + "\\n");',
        '  } else if (req.method === "tools/list") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { tools: [{ name: "create_item", inputSchema: { type: "object" } }, { name: "mutate_locked", inputSchema: { type: "object" } }] } }) + "\\n");',
        '  } else if (req.method === "tools/call") {',
        '    if (req.params?.name === "create_item") {',
        '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { content: [{ type: "text", text: JSON.stringify({ ok: true, cardId: "card-900" }) }] } }) + "\\n");',
        '    } else {',
        '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { isError: true, content: [{ type: "text", text: "Card is human-snoozed" }] } }) + "\\n");',
        '    }',
        '  }',
        '});',
      ].join('\n'),
      'utf8'
    );

    const observedModes: Array<string | null> = [];
    const server = await ScriptedAcpServer.start({
      capabilities: {
        systemPrompt: true,
        connectMcp: true,
        permissionModes: [
          { id: 'ask', name: 'Ask' },
          { id: 'bypass-permissions', name: 'Bypass' },
        ],
        defaultModeId: 'ask',
      },
      onTurnStep: (ctx) => {
        observedModes.push(ctx.currentModeId);
        if (ctx.stepIndex === 0) {
          return { op: 'tool_call', name: 'create_item', arguments: {} };
        }
        if (ctx.stepIndex === 1) {
          const prev = ctx.history[0];
          const cardId =
            prev?.op === 'tool_call'
              ? (prev.parsedJson as { cardId?: string } | null)?.cardId
              : undefined;
          return { op: 'tool_call', name: 'mutate_locked', arguments: { cardId } };
        }
        if (ctx.stepIndex === 2) {
          const prev = ctx.history[1];
          const errText = prev?.op === 'tool_call' && prev.isError ? prev.text : 'unexpected';
          return {
            op: 'write_file',
            relativePath: 'out/result.txt',
            content: `mode=${ctx.currentModeId};error=${errText}\n`,
          };
        }
        if (ctx.stepIndex === 3) {
          return { op: 'text', chunks: ['Done ', 'safely.'] };
        }
        return { op: 'finish', stopReason: 'end_turn' };
      },
    });

    const spec = server.commandSpec('interactive');
    const child = spawn(spec.command, spec.args, { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
    children.add(child);
    const updates: acp.SessionNotification[] = [];
    const client = acp
      .client({ name: 'unified-interactive-test' })
      .onNotification(acp.methods.client.session.update, ({ params }) => {
        updates.push(params);
      })
      .connect(
        acp.ndJsonStream(
          Writable.toWeb(child.stdin!),
          Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>
        )
      );

    try {
      await client.agent.request(acp.methods.agent.initialize, {
        protocolVersion: 1,
        clientCapabilities: {},
      });
      const created = (await client.agent.request(acp.methods.agent.session.new, {
        cwd: root,
        mcpServers: [{ name: 'lody', command: process.execPath, args: [stdioScript], env: [] }],
      })) as acp.NewSessionResponse & {
        modes?: { currentModeId: string; availableModes: Array<{ id: string }> };
      };
      assert.equal(created.modes?.currentModeId, 'ask');
      assert.deepEqual(
        created.modes?.availableModes.map((m) => m.id),
        ['ask', 'bypass-permissions']
      );

      await client.agent.request(acp.methods.agent.session.setMode, {
        sessionId: created.sessionId,
        modeId: 'bypass-permissions',
      });

      const promptResult = await client.agent.request(acp.methods.agent.session.prompt, {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: 'Run multi-step check' }],
      });
      assert.equal(promptResult.stopReason, 'end_turn');
      assert.ok(observedModes.every((mode) => mode === 'bypass-permissions'));
      assert.equal(
        readFileSync(join(root, 'out', 'result.txt'), 'utf8'),
        'mode=bypass-permissions;error=Card is human-snoozed\n'
      );
      const calls = server.events.filter((e) => e.event === 'mcp-call');
      assert.equal(calls.length, 2);
      assert.deepEqual(calls[1]?.arguments, { cardId: 'card-900' });
      assert.equal(calls[1]?.isError, true);
      assert.ok(
        updates.some(
          (n) =>
            n.update.sessionUpdate === 'current_mode_update' &&
            n.update.currentModeId === 'bypass-permissions'
        )
      );
      await client.close();
    } finally {
      await server.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
