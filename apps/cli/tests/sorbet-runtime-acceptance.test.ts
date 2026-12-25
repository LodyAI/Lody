import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { openSorbetControl } from '@sorbetai/control';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { retireSorbetAcpService } from '@/lib/sorbet-service-retire';

function resolveBundledSorbetStdioEntry(): string {
  return fileURLToPath(new URL('./stdio-cli.js', import.meta.resolve('@sorbetai/acp')));
}

type JsonRpcMessage = {
  jsonrpc?: string;
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
};

class RealSorbetAcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private buffer = '';
  private stderr = '';
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: JsonRpcMessage) => void; reject: (error: Error) => void }
  >();
  readonly notifications: JsonRpcMessage[] = [];
  private readonly exited: Promise<number | null>;

  constructor(entry: string, cwd: string, env: Record<string, string | undefined>) {
    this.child = spawn(process.execPath, [entry], {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stdout.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8');
      let newlineIndex = this.buffer.indexOf('\n');
      while (newlineIndex !== -1) {
        const line = this.buffer.slice(0, newlineIndex).trim();
        this.buffer = this.buffer.slice(newlineIndex + 1);
        if (line) {
          const msg = JSON.parse(line) as JsonRpcMessage;
          if (typeof msg.id === 'number' && !msg.method) {
            const waiter = this.pending.get(msg.id);
            if (waiter) {
              this.pending.delete(msg.id);
              waiter.resolve(msg);
            }
          } else {
            this.notifications.push(msg);
          }
        }
        newlineIndex = this.buffer.indexOf('\n');
      }
    });
    this.child.stderr.on('data', (chunk: Buffer) => {
      this.stderr += chunk.toString('utf8');
    });
    this.exited = new Promise((resolve) => {
      this.child.once('close', (code) => {
        for (const waiter of this.pending.values()) {
          waiter.reject(new Error(`Sorbet ACP exited (${String(code)}): ${this.stderr}`));
        }
        this.pending.clear();
        resolve(code);
      });
    });
  }

  request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 25_000
  ): Promise<JsonRpcMessage> {
    const id = this.nextId++;
    return new Promise<JsonRpcMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for ${method} (#${id}): ${this.stderr}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async close(): Promise<number | null> {
    this.child.stdin.end();
    return await this.exited;
  }
}

async function startFixtureOpenAiServer(): Promise<{
  server: Server;
  baseUrl: string;
  requests: Array<Record<string, unknown>>;
}> {
  const requests: Array<Record<string, unknown>> = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const url = req.url ?? '';
      if (url.endsWith('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            object: 'list',
            data: [{ id: 'fixture-model', object: 'model' }],
          })
        );
        return;
      }
      if (url.endsWith('/chat/completions')) {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        requests.push(body);
        const rawText = JSON.stringify(body);
        const replyText = rawText.includes('What was the secret word?')
          ? 'Fixture turn two remembers turn one.'
          : 'Fixture turn one complete.';
        const turnNumber = requests.length;
        if (body.stream === true) {
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
          });
          const chunk1 = {
            id: `chatcmpl-${turnNumber}`,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: 'fixture-model',
            choices: [
              {
                index: 0,
                delta: { role: 'assistant', content: replyText },
                finish_reason: null,
              },
            ],
          };
          const chunk2 = {
            id: `chatcmpl-${turnNumber}`,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: 'fixture-model',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
          };
          res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
          res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
        } else {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              id: `chatcmpl-${turnNumber}`,
              object: 'chat.completion',
              created: Math.floor(Date.now() / 1000),
              model: 'fixture-model',
              choices: [
                {
                  index: 0,
                  message: { role: 'assistant', content: replyText },
                  finish_reason: 'stop',
                },
              ],
              usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
            })
          );
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return { server, baseUrl: `http://127.0.0.1:${port}/v1`, requests };
}

describe('Lody Agent real bundled Sorbet acceptance', () => {
  let root: string;
  let dataDir: string;
  let workDir: string;
  let fixtureServer: Server | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'lody-sorbet-acceptance-'));
    dataDir = join(root, 'sorbet');
    workDir = join(root, 'workspace');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
  });

  afterEach(async () => {
    await retireSorbetAcpService({ dataDirectory: dataDir, budgetMs: 1_500 }).catch(() => false);
    const regPath = join(dataDir, 'acp-service.json');
    if (existsSync(regPath)) {
      try {
        const reg = JSON.parse(readFileSync(regPath, 'utf8')) as { pid?: number };
        if (typeof reg.pid === 'number') process.kill(reg.pid, 'SIGTERM');
      } catch {
        // Already exited after graceful retire.
      }
    }
    if (fixtureServer) {
      await new Promise<void>((resolve) => fixtureServer!.close(() => resolve()));
      fixtureServer = undefined;
    }
    rmSync(root, { recursive: true, force: true });
  });

  it('runs an offline shared-service fixture turn, reloads the session on reconnect, and retires cleanly via retireSorbetAcpService', async () => {
    const fixture = await startFixtureOpenAiServer();
    fixtureServer = fixture.server;

    const control = await openSorbetControl({ dataDirectory: dataDir });
    let providerId: string;
    try {
      const createdProvider = await control.providers.createCustom({
        name: 'Fixture Gateway',
        protocol: 'openai-completions',
        baseUrl: fixture.baseUrl,
        models: [{ id: 'fixture-model', name: 'Fixture Model' }],
      });
      providerId = createdProvider.id;
      await control.authentication.login({
        providerId,
        type: 'api_key',
        interaction: {
          prompt: async () => 'sk-fixture-offline-key',
        },
      });
    } finally {
      await control.close();
    }

    const entry = resolveBundledSorbetStdioEntry();
    expect(existsSync(entry)).toBe(true);

    const env: Record<string, string | undefined> = {
      PATH: process.env.PATH,
      HOME: root,
      SORBET_DATA_DIR: dataDir,
      SORBET_OBSERVABILITY_RECORDING: 'false',
      SORBET_OBSERVABILITY_CONFIG: '',
      npm_config_offline: 'true',
      NODE_PATH: '',
      // Block external network while allowing local loopback fixture server.
      HTTP_PROXY: 'http://127.0.0.1:1',
      HTTPS_PROXY: 'http://127.0.0.1:1',
      NO_PROXY: '127.0.0.1,localhost',
    };

    const client1 = new RealSorbetAcpClient(entry, workDir, env);
    const init1 = await client1.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
    });
    expect(init1.error).toBeUndefined();
    const agentInfo = init1.result?.agentInfo as { name?: string; version?: string } | undefined;
    expect(agentInfo?.name).toBe('sorbet-acp');
    expect(agentInfo?.version).toMatch(/^0\.1\.0/);

    const created = await client1.request('session/new', {
      cwd: workDir,
      mcpServers: [],
    });
    expect(created.error).toBeUndefined();
    const sessionId = created.result?.sessionId as string;
    expect(sessionId).toBeTruthy();

    const setModel = await client1.request('session/set_config_option', {
      sessionId,
      configId: 'model',
      value: `${providerId}/fixture-model`,
    });
    expect(setModel.error).toBeUndefined();

    const turn1 = await client1.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'Remember secret word: mango' }],
    });
    expect(turn1.error).toBeUndefined();
    expect(turn1.result?.stopReason).toBe('end_turn');
    expect(
      fixture.requests.some((req) => JSON.stringify(req).includes('Remember secret word: mango'))
    ).toBe(true);
    expect(JSON.stringify(client1.notifications)).toContain('Fixture turn one complete.');

    // Disconnect the first connector; the shared service stays registered.
    expect(await client1.close()).toBe(0);
    expect(existsSync(join(dataDir, 'acp-service.json'))).toBe(true);

    // Reconnect a second connector against the same shared service and continue the session.
    const client2 = new RealSorbetAcpClient(entry, workDir, env);
    const init2 = await client2.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
    });
    expect(init2.error).toBeUndefined();

    const loaded = await client2.request('session/load', {
      sessionId,
      cwd: workDir,
      mcpServers: [],
    });
    expect(loaded.error).toBeUndefined();

    const turn2 = await client2.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'What was the secret word?' }],
    });
    expect(turn2.error).toBeUndefined();
    expect(turn2.result?.stopReason).toBe('end_turn');
    const turn2Request = fixture.requests.find((req) =>
      JSON.stringify(req).includes('What was the secret word?')
    );
    expect(turn2Request).toBeDefined();
    expect(JSON.stringify(turn2Request)).toContain('mango');
    expect(JSON.stringify(client2.notifications)).toContain('Fixture turn two remembers turn one.');
    expect(await client2.close()).toBe(0);

    // Verify Lody's retire protocol cleanly retires the real shared Sorbet ACP service.
    const retired = await retireSorbetAcpService({ dataDirectory: dataDir, budgetMs: 3_000 });
    expect(retired).toBe(true);
  }, 60_000);

  it('scans a Pi extension with degraded TUI surface through real @sorbetai/control and preserves degraded compatibility', async () => {
    const piExtDir = join(root, '.pi', 'agent', 'extensions', 'demo-tui');
    mkdirSync(piExtDir, { recursive: true });
    writeFileSync(
      join(piExtDir, 'package.json'),
      JSON.stringify({ name: 'demo-tui', version: '1.0.0', main: 'index.js' }),
      'utf8'
    );
    writeFileSync(
      join(piExtDir, 'index.js'),
      `export default function activate(pi) {
  pi.on('session_start', (_event, ctx) => {
    ctx.ui.setWidget('demo', ['hello']);
  });
}
`,
      'utf8'
    );

    const control = await openSorbetControl({ dataDirectory: dataDir });
    try {
      const scan = await control.plugins.scan({ homeDirectory: root });
      const entry = scan.entries.find((item) => item.name === 'demo-tui');
      expect(entry).toBeDefined();
      expect(entry?.ecosystem).toBe('pi');
      expect(entry?.status).toBe('degraded');
      expect(entry?.compatibility?.source).toBe('static');
      expect(entry?.compatibility?.degradedSurfaces.some((s) => s.member === 'setWidget')).toBe(
        true
      );
    } finally {
      await control.close();
    }
  });
});
