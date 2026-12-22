import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { DemoAcpAction, DemoAgentSpec, DemoScenario } from './schema.ts';

type PromptPayload = {
  agentId: string;
  sessionId: string;
  cwd: string;
  turnIndex: number;
  promptText: string;
  currentRequest: string;
};

type TitlePayload = {
  agentId: string;
  sessionId: string;
  promptText: string;
  currentRequest: string;
};

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return (text ? JSON.parse(text) : {}) as T;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const encoded = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(encoded),
  });
  res.end(encoded);
}

function matchesPattern(text: string, pattern: string): boolean {
  const trimmed = pattern.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('/') && trimmed.lastIndexOf('/') > 0) {
    const lastSlash = trimmed.lastIndexOf('/');
    const source = trimmed.slice(1, lastSlash);
    const flags = trimmed.slice(lastSlash + 1) || 'i';
    try {
      return new RegExp(source, flags).test(text);
    } catch {
      return text.toLowerCase().includes(trimmed.toLowerCase());
    }
  }
  return text.toLowerCase().includes(trimmed.toLowerCase());
}

function generateRealisticTitle(payload: TitlePayload, fallbackTitle: string): string {
  const source = `${payload.currentRequest}\n${payload.promptText}`;
  // Lody's title prompt typically quotes or embeds the user's first message after a header/colon.
  const quotedMatch =
    /(?:User message|First message|Request|Prompt)\s*:\s*([^\n]{8,160})/iu.exec(source) ??
    /"([^"\n]{10,140})"/u.exec(payload.currentRequest);
  const candidate = quotedMatch?.[1]?.replace(/\s+/gu, ' ').trim();
  if (candidate && candidate.length >= 24) {
    const cleaned = candidate.replace(/[.。!！?？]+$/u, '');
    return cleaned.length > 88 ? `${cleaned.slice(0, 85).trimEnd()}...` : cleaned;
  }
  return fallbackTitle;
}

export class DemoAcpControlServer {
  private readonly server: Server;
  private readonly agentsById: Map<string, DemoAgentSpec>;
  private readonly defaultStreamDelayMs: number;
  private seedQueue: DemoAcpAction[] = [];
  private seedingMode = false;
  readonly url: string;

  private constructor(
    server: Server,
    url: string,
    scenario: DemoScenario,
    options: { seedingMode?: boolean }
  ) {
    this.server = server;
    this.url = url;
    this.agentsById = new Map(scenario.agents.map((agent) => [agent.id, agent]));
    this.defaultStreamDelayMs = scenario.defaultStreamDelayMs ?? 18;
    this.seedingMode = options.seedingMode ?? false;
  }

  static async start(
    scenario: DemoScenario,
    options: { seedingMode?: boolean } = {}
  ): Promise<DemoAcpControlServer> {
    let instance!: DemoAcpControlServer;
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
      throw new Error('Failed to bind DemoAcpControlServer on 127.0.0.1');
    }

    const url = `http://127.0.0.1:${address.port}`;
    instance = new DemoAcpControlServer(server, url, scenario, options);
    return instance;
  }

  setSeedingMode(enabled: boolean): void {
    this.seedingMode = enabled;
    if (!enabled) {
      this.seedQueue = [];
    }
  }

  enqueueSeedAction(action: DemoAcpAction): void {
    this.seedQueue.push(action);
  }

  async close(): Promise<void> {
    await new Promise<void>((resolveClose) => {
      this.server.close(() => resolveClose());
    });
  }

  private resolveAction(payload: PromptPayload): DemoAcpAction {
    if (this.seedingMode && this.seedQueue.length > 0) {
      const next = this.seedQueue.shift()!;
      return { ...next, streamDelayMs: 0 };
    }

    const agent = this.agentsById.get(payload.agentId);
    if (!agent) {
      return {
        type: 'reply',
        text: `[Demo] Received: ${payload.currentRequest.trim()}`,
        streamDelayMs: this.seedingMode ? 0 : this.defaultStreamDelayMs,
      };
    }

    const requestText = payload.currentRequest.trim();
    for (const rule of agent.rules) {
      if (rule.turn !== undefined && rule.turn !== payload.turnIndex) {
        continue;
      }
      if (rule.match !== undefined && !matchesPattern(requestText, rule.match)) {
        continue;
      }
      return this.applyStreamDefaults(rule.action);
    }

    return this.applyStreamDefaults(agent.fallback);
  }

  private applyStreamDefaults(action: DemoAcpAction): DemoAcpAction {
    if (this.seedingMode) {
      return { ...action, streamDelayMs: 0 };
    }
    return {
      ...action,
      streamDelayMs: action.streamDelayMs ?? this.defaultStreamDelayMs,
    };
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const parsedUrl = new URL(req.url ?? '/', this.url);

    if (req.method === 'GET' && parsedUrl.pathname === '/config') {
      const agentId = parsedUrl.searchParams.get('agentId') ?? '';
      const agent = this.agentsById.get(agentId);
      sendJson(res, 200, {
        id: agent?.id ?? agentId,
        name: agent?.name ?? `Demo Agent (${agentId})`,
        description: agent?.description ?? 'Deterministic Demo ACP Agent',
      });
      return;
    }

    if (req.method === 'POST' && parsedUrl.pathname === '/title') {
      const payload = await readJsonBody<TitlePayload>(req);
      const agent = this.agentsById.get(payload.agentId);
      const fallback =
        agent?.defaultGeneratedTitle ??
        'Investigate workspace implementation details and verify end-to-end changes across affected modules';
      sendJson(res, 200, {
        title: generateRealisticTitle(payload, fallback),
      });
      return;
    }

    if (req.method === 'POST' && parsedUrl.pathname === '/prompt') {
      const payload = await readJsonBody<PromptPayload>(req);
      const action = this.resolveAction(payload);
      if (!this.seedingMode) {
        const preview = payload.currentRequest.replace(/\s+/gu, ' ').trim().slice(0, 72);
        console.log(
          `[demo:acp] agent=${payload.agentId} turn=${payload.turnIndex} action=${action.type} prompt="${preview}"`
        );
      }
      sendJson(res, 200, action);
      return;
    }

    sendJson(res, 404, { error: 'not_found' });
  }
}
