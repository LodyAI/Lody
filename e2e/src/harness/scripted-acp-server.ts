import { EventEmitter } from 'node:events';
import { writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { quoteCommandArgument } from '../support/fixtures/command-line.js';

const UNIFIED_ACP_SCRIPT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../fixtures/unified-acp.mjs'
);

export type AcpPermissionModeOption = {
  id: string;
  name: string;
  description?: string;
};

export type AcpConfigOptionEntry = {
  id: string;
  name: string;
  type: 'select';
  category?: string;
  currentValue: string;
  options: Array<{ value: string; name: string; description?: string }>;
};

export type AcpCapabilitiesOption = {
  fork?: boolean;
  goal?: boolean;
  connectMcp?: boolean;
  httpMcp?: boolean;
  systemPrompt?: boolean;
  permissionModes?: AcpPermissionModeOption[];
  defaultModeId?: string;
  configOptions?: AcpConfigOptionEntry[];
};

export type AcpMcpServerEntry = {
  type?: string;
  name: string;
  command?: string;
  args?: string[];
  env?: Array<{ name: string; value: string }>;
  url?: string;
  headers?: Array<{ name: string; value: string }>;
};

export type AcpMcpCall = {
  server?: string;
  name: string;
  arguments?: Record<string, unknown>;
};

export type GoalSnapshot = {
  objective: string;
  status: 'active' | 'paused';
  tokenBudget: number;
  tokensUsed: number;
  timeUsedSeconds: number;
  createdAtEpochSeconds: number;
  updatedAtEpochSeconds: number;
};

export type AcpPromptContext = {
  pid: number;
  variant: string;
  sessionId: string;
  cwd: string;
  promptText: string;
  currentRequest: string;
  goalControl?: { version: number; action: string };
  mcpServers: AcpMcpServerEntry[];
};

export type AcpPromptAction =
  | { type: 'reply'; text: string; mode?: string; turnId?: string }
  | {
      type: 'stream-and-hold';
      prefix: string;
      holdKey?: string;
      afterReleaseText?: string;
      stopReasonOnRelease?: 'end_turn' | 'cancelled';
      mode?: string;
    }
  | {
      type: 'permission';
      title?: string;
      kind?: string;
      options?: Array<{ optionId: string; name: string; kind: string }>;
      outcomeReplyPrefix?: string;
      mode?: string;
    }
  | { type: 'crash'; prefix?: string; exitCode?: number; mode?: string }
  | { type: 'write-diff'; fileName?: string; lines?: number; reply?: string; mode?: string }
  | {
      type: 'goal';
      goal: GoalSnapshot | null;
      text?: string;
      holdKey?: string;
      mode?: string;
    }
  | { type: 'load'; sizeBytes: number; mode?: string }
  | {
      type: 'call-mcp';
      calls: AcpMcpCall[];
      thought?: string;
      emitToolCall?: boolean;
      text?: string;
      mode?: string;
    };

export type AcpGoalControlContext = {
  pid: number;
  variant: string;
  sessionId: string;
  action: 'pause' | 'clear';
  currentGoal: GoalSnapshot | null;
};

export type AcpGoalControlResult = {
  goal: GoalSnapshot | null;
  releaseHold?: boolean;
};

export type AcpEvent = {
  at: string;
  pid: number;
  variant: string;
  event: string;
  purpose?: 'turn' | 'title' | 'probe';
  sessionId?: string;
  mode?: string;
  marker?: string;
  promptText?: string;
  currentRequest?: string;
  stopReason?: string;
  outcome?: string;
  turnId?: string;
  sourceSessionId?: string;
  sourceTurnId?: string;
  cwd?: string;
  action?: string;
  goalStatus?: string | null;
  objective?: string | null;
  tokenBudget?: number | null;
  tokensUsed?: number | null;
  timeUsedSeconds?: number | null;
  goalControl?: { version: number; action: string };
  systemPrompt?: unknown;
  mcpServers?: AcpMcpServerEntry[];
  mcpTools?: Record<string, string[]>;
  server?: string;
  name?: string;
  arguments?: Record<string, unknown>;
  result?: unknown;
  [key: string]: unknown;
};

export type AcpTurnStepHistoryEntry =
  | { op: 'thought'; text: string }
  | { op: 'text'; text: string }
  | {
      op: 'tool_call';
      server: string;
      name: string;
      arguments: Record<string, unknown>;
      isError: boolean;
      text: string;
      parsedJson: unknown;
      result: unknown;
    }
  | { op: 'permission'; title: string; outcome: string; allowed: boolean }
  | { op: 'write_file'; relativePath: string; ok: boolean }
  | { op: 'hold'; reason: string };

export type AcpTurnStepContext = {
  pid: number;
  variant: string;
  sessionId: string;
  cwd: string;
  turnIndex: number;
  stepIndex: number;
  promptText: string;
  currentRequest: string;
  systemPrompt?: unknown;
  currentModeId: string | null;
  configOptionValues: Record<string, string>;
  mcpServers: AcpMcpServerEntry[];
  mcpTools: Record<string, string[]>;
  history: AcpTurnStepHistoryEntry[];
};

export type AcpTurnStep =
  | { op: 'thought'; text: string }
  | { op: 'text'; text?: string; chunks?: string[]; turnId?: string }
  | {
      op: 'tool_call';
      server?: string;
      name: string;
      arguments?: Record<string, unknown>;
      emitToolCall?: boolean;
    }
  | {
      op: 'permission';
      title?: string;
      kind?: string;
      options?: Array<{ optionId: string; name: string; kind: string }>;
    }
  | { op: 'write_file'; relativePath: string; content: string }
  | { op: 'hold'; holdKey?: string; finishOnCancel?: boolean }
  | { op: 'crash'; prefix?: string; exitCode?: number }
  | { op: 'finish'; stopReason?: 'end_turn' | 'cancelled' | 'refusal' };

export type ScriptedAcpServerOptions = {
  capabilities?: AcpCapabilitiesOption;
  agentName?: string;
  onPrompt?: (ctx: AcpPromptContext) => AcpPromptAction | Promise<AcpPromptAction>;
  onTurnStep?: (ctx: AcpTurnStepContext) => AcpTurnStep | Promise<AcpTurnStep>;
  onGoalControl?: (
    ctx: AcpGoalControlContext
  ) => AcpGoalControlResult | Promise<AcpGoalControlResult>;
};

type HoldGate = {
  released: boolean;
  reason: string;
  waiters: Array<(reason: string) => void>;
};

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const encoded = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(encoded),
  });
  res.end(encoded);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export class ScriptedAcpServer {
  private readonly server: Server;
  private readonly emitter = new EventEmitter();
  private readonly holds = new Map<string, HoldGate>();
  private readonly _events: AcpEvent[] = [];
  private readonly observedPids = new Set<number>();
  private readonly options: ScriptedAcpServerOptions;
  readonly url: string;

  private constructor(server: Server, url: string, options: ScriptedAcpServerOptions) {
    this.server = server;
    this.url = url;
    this.options = options;
    this.emitter.setMaxListeners(100);
  }

  static async start(options: ScriptedAcpServerOptions = {}): Promise<ScriptedAcpServer> {
    let instance!: ScriptedAcpServer;
    const server = createServer((req, res) => {
      void instance.handleRequest(req, res).catch((error) => {
        if (!res.headersSent) {
          sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
        }
      });
    });

    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(0, '127.0.0.1', () => resolveListen());
    });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Failed to bind ScriptedAcpServer on 127.0.0.1');
    }
    const url = `http://127.0.0.1:${address.port}`;
    instance = new ScriptedAcpServer(server, url, options);
    return instance;
  }

  commandSpec(variant = 'default'): {
    command: string;
    args: string[];
    commandLine: string;
  } {
    const command = process.execPath;
    const args = [UNIFIED_ACP_SCRIPT, this.url, variant];
    const commandLine = [command, ...args].map(quoteCommandArgument).join(' ');
    return { command, args, commandLine };
  }

  get events(): ReadonlyArray<AcpEvent> {
    return this._events;
  }

  turnEvents(): AcpEvent[] {
    return this._events.filter((e) => e.purpose !== 'title' && e.purpose !== 'probe');
  }

  clearEvents(): void {
    this._events.length = 0;
  }

  activePids(): number[] {
    return [...this.observedPids].filter(isPidAlive);
  }

  allPids(): number[] {
    return [...this.observedPids];
  }

  releaseHold(holdKey = 'default', reason = 'released'): void {
    const gate = this.getOrCreateHold(holdKey);
    gate.released = true;
    gate.reason = reason;
    for (const waiter of gate.waiters.splice(0)) {
      waiter(reason);
    }
  }

  resetHold(holdKey = 'default'): void {
    this.holds.delete(holdKey);
  }

  waitForEvent(
    predicate: (event: AcpEvent, all: ReadonlyArray<AcpEvent>) => boolean,
    timeoutMs = 30_000,
    description = 'matching ACP event'
  ): Promise<AcpEvent> {
    const existing = this._events.find((event) => predicate(event, this._events));
    if (existing) return Promise.resolve(existing);

    return new Promise<AcpEvent>((resolveEvent, rejectEvent) => {
      const onEvent = (event: AcpEvent) => {
        if (predicate(event, this._events)) {
          cleanup();
          resolveEvent(event);
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        const recent = this._events
          .slice(-8)
          .map((e) => `${e.event}(${e.mode ?? e.purpose ?? ''},pid=${e.pid})`)
          .join(', ');
        rejectEvent(
          new Error(
            `Timed out after ${timeoutMs}ms waiting for ${description}. Recent ACP events: [${recent}]`
          )
        );
      }, timeoutMs);
      timer.unref();

      const onClose = () => {
        cleanup();
        rejectEvent(new Error(`ScriptedAcpServer closed while waiting for ${description}`));
      };
      const cleanup = () => {
        clearTimeout(timer);
        this.emitter.off('event', onEvent);
        this.emitter.off('close', onClose);
      };
      this.emitter.on('event', onEvent);
      this.emitter.once('close', onClose);
    });
  }

  async waitForTurnEnd(count = 1, timeoutMs = 30_000): Promise<AcpEvent[]> {
    await this.waitForEvent(
      (_event, all) =>
        all.filter((e) => e.event === 'prompt-end' && e.purpose === 'turn').length >= count,
      timeoutMs,
      `${count} completed turn prompt(s)`
    );
    return this._events.filter((e) => e.event === 'prompt-end' && e.purpose === 'turn');
  }

  async waitForProcessesExited(pids: number[] = this.allPids(), timeoutMs = 15_000): Promise<void> {
    const unique = [...new Set(pids)];
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (unique.every((pid) => !isPidAlive(pid))) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    const stillAlive = unique.filter(isPidAlive);
    throw new Error(`ACP process(es) did not exit within ${timeoutMs}ms: ${stillAlive.join(', ')}`);
  }

  writeEventLog(filePath: string): void {
    writeFileSync(filePath, `${this._events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  }

  async close(): Promise<void> {
    this.emitter.emit('close');
    for (const key of [...this.holds.keys()]) {
      this.releaseHold(key, 'cancelled');
    }
    await new Promise<void>((resolveClose) => {
      this.server.close(() => resolveClose());
      this.server.closeAllConnections?.();
    });
  }

  private getOrCreateHold(key: string): HoldGate {
    let gate = this.holds.get(key);
    if (!gate) {
      gate = { released: false, reason: 'released', waiters: [] };
      this.holds.set(key, gate);
    }
    return gate;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const parsed = new URL(req.url ?? '/', this.url);

    if (req.method === 'GET' && parsed.pathname === '/config') {
      const variant = parsed.searchParams.get('variant') ?? 'default';
      sendJson(res, 200, {
        capabilities: this.options.capabilities ?? {},
        interactiveTurns: Boolean(this.options.onTurnStep),
        agentInfo: {
          name: this.options.agentName ?? `Lody Unified E2E Agent (${variant})`,
          version: '1',
        },
      });
      return;
    }

    if (req.method === 'POST' && parsed.pathname === '/event') {
      const event = (await readJsonBody(req)) as AcpEvent;
      if (typeof event.pid === 'number') this.observedPids.add(event.pid);
      this._events.push(event);
      this.emitter.emit('event', event);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'POST' && parsed.pathname === '/prompt') {
      const ctx = (await readJsonBody(req)) as unknown as AcpPromptContext;
      if (typeof ctx.pid === 'number') this.observedPids.add(ctx.pid);
      const action: AcpPromptAction = this.options.onPrompt
        ? await this.options.onPrompt(ctx)
        : { type: 'reply', text: 'Synthetic response complete.' };
      if (action.type === 'stream-and-hold' || (action.type === 'goal' && action.holdKey)) {
        const holdKey = action.holdKey ?? 'default';
        this.getOrCreateHold(holdKey);
        sendJson(res, 200, { ...action, holdToken: holdKey });
      } else {
        sendJson(res, 200, action);
      }
      return;
    }

    if (req.method === 'POST' && parsed.pathname === '/turn-step') {
      const ctx = (await readJsonBody(req)) as unknown as AcpTurnStepContext;
      if (typeof ctx.pid === 'number') this.observedPids.add(ctx.pid);
      if (!this.options.onTurnStep) {
        sendJson(res, 200, { op: 'finish', stopReason: 'end_turn' });
        return;
      }
      const step = await this.options.onTurnStep(ctx);
      if (step.op === 'hold') {
        const holdKey = step.holdKey ?? 'default';
        this.getOrCreateHold(holdKey);
        sendJson(res, 200, { ...step, holdToken: holdKey });
      } else {
        sendJson(res, 200, step);
      }
      return;
    }

    if (req.method === 'POST' && parsed.pathname === '/goal-control') {
      const ctx = (await readJsonBody(req)) as unknown as AcpGoalControlContext;
      const result: AcpGoalControlResult = this.options.onGoalControl
        ? await this.options.onGoalControl(ctx)
        : ctx.action === 'pause'
          ? {
              goal: ctx.currentGoal ? { ...ctx.currentGoal, status: 'paused' } : null,
              releaseHold: true,
            }
          : { goal: null };
      sendJson(res, 200, result);
      return;
    }

    if (req.method === 'GET' && parsed.pathname.startsWith('/hold/')) {
      const holdKey = decodeURIComponent(parsed.pathname.slice('/hold/'.length));
      const gate = this.getOrCreateHold(holdKey);
      if (gate.released) {
        sendJson(res, 200, { reason: gate.reason });
        return;
      }
      let closed = false;
      const reason = await new Promise<string>((resolveWait) => {
        const onClose = () => {
          closed = true;
          const idx = gate.waiters.indexOf(onRelease);
          if (idx >= 0) gate.waiters.splice(idx, 1);
          resolveWait('cancelled');
        };
        const onRelease = (r: string) => {
          res.off('close', onClose);
          resolveWait(r);
        };
        gate.waiters.push(onRelease);
        res.once('close', onClose);
      });
      if (!closed && !res.writableEnded && !res.destroyed) {
        sendJson(res, 200, { reason });
      }
      return;
    }

    sendJson(res, 404, { error: 'not found' });
  }
}
