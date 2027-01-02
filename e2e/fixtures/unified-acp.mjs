import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve as resolvePath } from 'node:path';
import { Readable, Writable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk/unstable';
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const controlUrl = process.argv[2];
const variant = process.argv[3] ?? 'default';

if (!controlUrl || !controlUrl.startsWith('http://')) {
  throw new Error('unified-acp.mjs requires an http:// control URL as argv[2]');
}

const sessions = new Map();
const pendingHolds = new Map();
const mcpClientsBySession = new Map();
let cachedConfig = null;

async function postJson(pathname, body) {
  const response = await fetch(`${controlUrl}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`Control server ${pathname} failed with ${response.status}`);
  }
  const text = await response.text();
  return text ? JSON.parse(text) : {};
}

async function getConfig() {
  if (cachedConfig) return cachedConfig;
  const response = await fetch(`${controlUrl}/config?variant=${encodeURIComponent(variant)}`);
  if (!response.ok) {
    throw new Error(`Control server /config failed with ${response.status}`);
  }
  cachedConfig = await response.json();
  return cachedConfig;
}

function record(event, details = {}) {
  const payload = {
    at: new Date().toISOString(),
    pid: process.pid,
    variant,
    event,
    ...details,
  };
  return postJson('/event', payload).catch(() => undefined);
}

function extractPromptText(prompt) {
  return (prompt ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
}

function extractCurrentRequest(fullText) {
  const marker = '=== Current Request ===\n';
  const index = fullText.lastIndexOf(marker);
  return index < 0 ? fullText : fullText.slice(index + marker.length);
}

async function emitText(client, sessionId, text, meta) {
  const update = {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text },
    ...(meta ? { _meta: meta } : {}),
  };
  await client.notify(acp.methods.client.session.update, { sessionId, update });
}

async function publishGoal(client, sessionId, goal) {
  await record('goal-snapshot', {
    sessionId,
    goalStatus: goal?.status ?? null,
    objective: goal?.objective ?? null,
    tokenBudget: goal?.tokenBudget ?? null,
    tokensUsed: goal?.tokensUsed ?? null,
    timeUsedSeconds: goal?.timeUsedSeconds ?? null,
  });
  await client.notify(acp.methods.client.session.update, {
    sessionId,
    update: {
      sessionUpdate: 'session_info_update',
      _meta: { lody: { goal } },
    },
  });
}

function flushStdout() {
  return new Promise((resolve) => process.stdout.write('', () => resolve()));
}

function buildLoadBody(sizeBytes, sequence) {
  const marker = `LOAD_BODY_${sizeBytes}_${sequence}`;
  const line = `Synthetic heavy-load content ${sequence}: ${marker}. `;
  let body = `${marker}\n`;
  while (Buffer.byteLength(body, 'utf8') < sizeBytes) body += line;
  return `${body.slice(0, sizeBytes)}\n${marker}`;
}

function finishPendingHold(sessionId, reason) {
  const pending = pendingHolds.get(sessionId);
  if (!pending) return;
  pendingHolds.delete(sessionId);
  pending.resolve(reason);
}

function startHoldOrCancel(sessionId, holdToken, signal) {
  if (signal?.aborted) {
    return Promise.resolve({ reason: 'cancelled' });
  }
  const controller = new AbortController();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      pendingHolds.delete(sessionId);
      signal?.removeEventListener('abort', onAbort);
      controller.abort();
      resolve(outcome);
    };
    const onAbort = () => finish({ reason: 'cancelled' });
    pendingHolds.set(sessionId, { resolve: (reason) => finish({ reason }) });
    signal?.addEventListener('abort', onAbort, { once: true });

    if (holdToken) {
      fetch(`${controlUrl}/hold/${encodeURIComponent(holdToken)}`, {
        signal: controller.signal,
      })
        .then((res) => (res.ok ? res.json() : { reason: 'released' }))
        .then((data) => finish({ reason: data.reason ?? 'released', data }))
        .catch(() => finish({ reason: 'cancelled' }));
    }
  });
}

function parseGoalControlParams(params) {
  if (
    typeof params !== 'object' ||
    params === null ||
    typeof params.sessionId !== 'string' ||
    params.sessionId.length === 0 ||
    (params.action !== 'pause' && params.action !== 'clear')
  ) {
    throw new Error('Invalid synthetic goal control request');
  }
  return { sessionId: params.sessionId, action: params.action };
}

function extractToolResultText(result) {
  if (typeof result === 'string') return result;
  if (Array.isArray(result)) return result.map(extractToolResultText).join('\n');
  if (result && typeof result === 'object') {
    if (typeof result.text === 'string') return result.text;
    if ('content' in result) return extractToolResultText(result.content);
    return JSON.stringify(result);
  }
  return '';
}

function tryParseJson(text) {
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function resolveContainedPath(cwd, relativePath) {
  if (typeof relativePath !== 'string' || relativePath.trim().length === 0) {
    throw new Error('write_file requires a non-empty relativePath');
  }
  const base = resolvePath(cwd);
  const target = resolvePath(base, relativePath);
  const rel = relative(base, target);
  if (rel.startsWith('..') || rel === '' || resolvePath(base, rel) !== target) {
    throw new Error(`write_file path escapes session cwd: ${relativePath}`);
  }
  return target;
}

const MAX_INTERACTIVE_STEPS = 32;

const agent = acp
  .agent({ name: 'lody-unified-e2e-agent' })
  .onRequest(acp.methods.agent.initialize, async () => {
    const config = await getConfig();
    const agentCapabilities = {};
    if (config.capabilities?.fork) {
      agentCapabilities.sessionCapabilities = {
        ...(agentCapabilities.sessionCapabilities ?? {}),
        fork: {},
      };
      agentCapabilities._meta = {
        ...(agentCapabilities._meta ?? {}),
        lody: { ...(agentCapabilities._meta?.lody ?? {}), forkAtTurn: { version: 1 } },
      };
    }
    if (config.capabilities?.systemPrompt) {
      agentCapabilities.sessionCapabilities = {
        ...(agentCapabilities.sessionCapabilities ?? {}),
        systemPrompt: {},
      };
    }
    if (config.capabilities?.httpMcp) {
      agentCapabilities.mcpCapabilities = {
        ...(agentCapabilities.mcpCapabilities ?? {}),
        http: true,
      };
    }
    if (config.capabilities?.goal) {
      const goalCapability = {
        version: 1,
        actions: ['set', 'pause', 'resume', 'clear'],
        controlActions: ['pause', 'clear'],
        promptActions: ['set', 'pause', 'resume', 'clear'],
      };
      agentCapabilities._meta = {
        ...(agentCapabilities._meta ?? {}),
        lody: { ...(agentCapabilities._meta?.lody ?? {}), goal: goalCapability },
      };
    }
    await record('initialize', {
      capabilities: config.capabilities ?? {},
      ...(config.capabilities?.goal ? { goalCapability: agentCapabilities._meta.lody.goal } : {}),
    });
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities,
      agentInfo: {
        name: config.agentInfo?.name ?? `Lody Unified E2E Agent (${variant})`,
        version: config.agentInfo?.version ?? '1',
      },
    };
  })
  .onRequest(acp.methods.agent.session.new, async ({ params }) => {
    const config = await getConfig();
    const sessionId = `${variant}-${randomUUID()}`;
    const purpose = process.env.LODY_TITLE_AGENT === '1' ? 'title' : 'turn';
    const availableModes = Array.isArray(config.capabilities?.permissionModes)
      ? config.capabilities.permissionModes
      : [];
    const defaultModeId =
      typeof config.capabilities?.defaultModeId === 'string'
        ? config.capabilities.defaultModeId
        : (availableModes[0]?.id ?? null);
    const configOptions = Array.isArray(config.capabilities?.configOptions)
      ? config.capabilities.configOptions
      : [];
    const configOptionValues = Object.fromEntries(
      configOptions
        .filter((opt) => typeof opt?.id === 'string' && typeof opt?.currentValue === 'string')
        .map((opt) => [opt.id, opt.currentValue])
    );
    sessions.set(sessionId, {
      cwd: params.cwd,
      mcpServers: params.mcpServers ?? [],
      systemPrompt: params.systemPrompt,
      revision: 0,
      sequence: 0,
      turnIndex: 0,
      goal: null,
      availableModes,
      currentModeId: defaultModeId,
      configOptions,
      configOptionValues,
    });
    await record('session-new', {
      sessionId,
      cwd: params.cwd,
      mcpServers: params.mcpServers ?? [],
      purpose,
      ...(defaultModeId ? { currentModeId: defaultModeId } : {}),
      ...(params.systemPrompt !== undefined ? { systemPrompt: params.systemPrompt } : {}),
    });
    if (config.capabilities?.connectMcp) {
      const clients = [];
      try {
        for (const server of params.mcpServers ?? []) {
          let transport;
          if (server.type === 'http' && server.url) {
            const headers = Object.fromEntries(
              (server.headers ?? []).map(({ name, value }) => [name, value])
            );
            transport = new StreamableHTTPClientTransport(new URL(server.url), {
              requestInit: { headers },
            });
          } else if (server.command) {
            const env = Object.fromEntries(
              (server.env ?? []).map(({ name, value }) => [name, value])
            );
            transport = new StdioClientTransport({
              command: server.command,
              args: server.args ?? [],
              env: { ...process.env, ...env },
            });
          } else {
            continue;
          }
          const client = new McpClient({ name: 'lody-unified-e2e-mcp-client', version: '1' });
          await client.connect(transport);
          const listed = await client.listTools();
          clients.push({
            name: server.name,
            client,
            tools: (listed.tools ?? []).map((tool) => tool.name),
          });
        }
      } catch (error) {
        await Promise.allSettled(clients.map((entry) => entry.client.close()));
        throw error;
      }
      mcpClientsBySession.set(sessionId, clients);
      await record('mcp-connected', {
        sessionId,
        mcpTools: Object.fromEntries(clients.map((entry) => [entry.name, entry.tools])),
      });
    }
    const response = { sessionId };
    if (availableModes.length > 0 && defaultModeId) {
      response.modes = {
        availableModes,
        currentModeId: defaultModeId,
      };
    }
    if (configOptions.length > 0) {
      response.configOptions = configOptions;
    }
    return response;
  })
  .onRequest(acp.methods.agent.session.setMode, async ({ params, client }) => {
    const session = sessions.get(params.sessionId);
    if (!session) throw new Error(`Unknown scripted session: ${params.sessionId}`);
    session.currentModeId = params.modeId;
    await record('session-set-mode', {
      sessionId: params.sessionId,
      modeId: params.modeId,
    });
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: 'current_mode_update',
        currentModeId: params.modeId,
      },
    });
    return {};
  })
  .onRequest(acp.methods.agent.session.setConfigOption, async ({ params }) => {
    const session = sessions.get(params.sessionId);
    if (!session) throw new Error(`Unknown scripted session: ${params.sessionId}`);
    session.configOptionValues[params.configId] = params.value;
    session.configOptions = session.configOptions.map((opt) =>
      opt.id === params.configId ? { ...opt, currentValue: params.value } : opt
    );
    await record('session-set-config-option', {
      sessionId: params.sessionId,
      configId: params.configId,
      value: params.value,
    });
    return { configOptions: session.configOptions };
  })
  .onRequest(acp.methods.agent.session.prompt, async ({ params, client, signal }) => {
    const session = sessions.get(params.sessionId);
    if (!session) throw new Error(`Unknown scripted session: ${params.sessionId}`);
    const { sessionId } = params;
    const promptText = extractPromptText(params.prompt);
    const currentRequest = extractCurrentRequest(promptText);
    const goalControl = params._meta?.lody?.goalControl;
    const isTitle =
      process.env.LODY_TITLE_AGENT === '1' ||
      currentRequest.includes('You generate titles for coding sessions.');
    const purpose = isTitle ? 'title' : 'turn';

    if (isTitle) {
      await record('prompt-start', { sessionId, purpose, mode: 'title', promptText });
      await emitText(client, sessionId, 'Synthetic session title');
      await record('prompt-end', { sessionId, purpose, mode: 'title', stopReason: 'end_turn' });
      return { stopReason: 'end_turn' };
    }

    const config = await getConfig();
    if (config.interactiveTurns) {
      session.turnIndex += 1;
      const mode = 'interactive';
      session.activeMode = mode;
      const marker = /\[MARK:([\w-]+)\]/u.exec(currentRequest)?.[1];
      await record('prompt-start', {
        sessionId,
        purpose,
        mode,
        promptText,
        currentRequest,
        currentModeId: session.currentModeId,
        ...(marker ? { marker } : {}),
        ...(goalControl ? { goalControl } : {}),
      });

      const entries = mcpClientsBySession.get(sessionId) ?? [];
      const mcpTools = Object.fromEntries(entries.map((entry) => [entry.name, entry.tools]));
      const history = [];
      let stopReason = 'end_turn';

      for (let stepIndex = 0; stepIndex < MAX_INTERACTIVE_STEPS; stepIndex += 1) {
        if (signal?.aborted) {
          stopReason = 'cancelled';
          break;
        }
        const step = await postJson('/turn-step', {
          pid: process.pid,
          variant,
          sessionId,
          cwd: session.cwd,
          turnIndex: session.turnIndex,
          stepIndex,
          promptText,
          currentRequest,
          systemPrompt: session.systemPrompt,
          currentModeId: session.currentModeId,
          configOptionValues: session.configOptionValues,
          mcpServers: session.mcpServers,
          mcpTools,
          history,
        });

        if (step.op === 'finish') {
          stopReason = step.stopReason ?? 'end_turn';
          break;
        }

        if (step.op === 'thought') {
          await client.notify(acp.methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'agent_thought_chunk',
              content: { type: 'text', text: step.text ?? '' },
            },
          });
          history.push({ op: 'thought', text: step.text ?? '' });
          continue;
        }

        if (step.op === 'text') {
          const chunks = Array.isArray(step.chunks) ? step.chunks : [step.text ?? ''];
          const meta = step.turnId ? { lody: { turnId: step.turnId } } : undefined;
          for (const chunk of chunks) {
            if (signal?.aborted) break;
            await emitText(client, sessionId, chunk, meta);
          }
          history.push({ op: 'text', text: chunks.join('') });
          continue;
        }

        if (step.op === 'tool_call') {
          const entry = step.server
            ? entries.find((candidate) => candidate.name === step.server)
            : entries.find((candidate) => candidate.tools.includes(step.name));
          const args = step.arguments ?? {};
          if (!entry) {
            const available = entries.map((candidate) => candidate.name).join(', ') || 'none';
            const errorText = `No connected MCP client matched ${step.server ? `server "${step.server}"` : `tool "${step.name}"`} (connected: ${available})`;
            const errorResult = { isError: true, content: [{ type: 'text', text: errorText }] };
            await record('mcp-call', {
              sessionId,
              server: step.server ?? 'unknown',
              name: step.name,
              arguments: args,
              isError: true,
              result: errorResult,
            });
            history.push({
              op: 'tool_call',
              server: step.server ?? 'unknown',
              name: step.name,
              arguments: args,
              isError: true,
              text: errorText,
              parsedJson: null,
              result: errorResult,
            });
            continue;
          }
          const toolCallId = step.emitToolCall === false ? null : `mcp-call-${randomUUID()}`;
          if (toolCallId) {
            await client.notify(acp.methods.client.session.update, {
              sessionId,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId,
                title: step.name,
                kind: 'other',
                status: 'pending',
                rawInput: args,
              },
            });
          }
          let result;
          let isError = false;
          try {
            result = await entry.client.callTool({ name: step.name, arguments: args });
            isError = Boolean(result?.isError);
          } catch (error) {
            isError = true;
            const message = error instanceof Error ? error.message : String(error);
            result = { isError: true, content: [{ type: 'text', text: message }] };
          }
          if (toolCallId) {
            await client.notify(acp.methods.client.session.update, {
              sessionId,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId,
                status: isError ? 'failed' : 'completed',
              },
            });
          }
          const text = extractToolResultText(result);
          const parsedJson = tryParseJson(text);
          await record('mcp-call', {
            sessionId,
            server: entry.name,
            name: step.name,
            arguments: args,
            isError,
            result,
          });
          history.push({
            op: 'tool_call',
            server: entry.name,
            name: step.name,
            arguments: args,
            isError,
            text,
            parsedJson,
            result,
          });
          continue;
        }

        if (step.op === 'permission') {
          const toolCallId = `tool-${randomUUID()}`;
          const toolCall = {
            toolCallId,
            title: step.title ?? 'Edit workspace file',
            kind: step.kind ?? 'edit',
            status: 'pending',
          };
          await client.notify(acp.methods.client.session.update, {
            sessionId,
            update: { sessionUpdate: 'tool_call', ...toolCall },
          });
          const permissionOptions = step.options ?? [
            { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'allow-always', name: 'Allow always', kind: 'allow_always' },
            { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
          ];
          const response = await client.request(acp.methods.client.session.requestPermission, {
            sessionId,
            toolCall,
            options: permissionOptions,
          });
          const outcome =
            response.outcome.outcome === 'selected' ? response.outcome.optionId : 'cancelled';
          const selectedOption = permissionOptions.find((item) => item.optionId === outcome);
          const allowed =
            selectedOption?.kind === 'allow_once' ||
            selectedOption?.kind === 'allow_always' ||
            outcome.startsWith('allow');
          await record('permission-outcome', {
            sessionId,
            outcome,
            allowed,
            title: toolCall.title,
          });
          await client.notify(acp.methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId,
              status: allowed ? 'completed' : 'failed',
            },
          });
          history.push({ op: 'permission', title: toolCall.title, outcome, allowed });
          continue;
        }

        if (step.op === 'write_file') {
          const fullPath = resolveContainedPath(session.cwd, step.relativePath);
          mkdirSync(dirname(fullPath), { recursive: true });
          writeFileSync(fullPath, String(step.content ?? ''), 'utf8');
          await record('write-file', { sessionId, relativePath: step.relativePath });
          history.push({ op: 'write_file', relativePath: step.relativePath, ok: true });
          continue;
        }

        if (step.op === 'hold') {
          const holdPromise = startHoldOrCancel(sessionId, step.holdToken, signal);
          await record('hold-started', { sessionId, mode, holdKey: step.holdToken });
          const holdResult = await holdPromise;
          history.push({ op: 'hold', reason: holdResult.reason });
          if (holdResult.reason === 'cancelled' && step.finishOnCancel !== false) {
            stopReason = 'cancelled';
            break;
          }
          continue;
        }

        if (step.op === 'crash') {
          if (step.prefix) await emitText(client, sessionId, step.prefix);
          await record('crash', { sessionId, mode, exitCode: step.exitCode ?? 17 });
          await flushStdout();
          process.exit(step.exitCode ?? 17);
        }

        throw new Error(`Unsupported interactive turn step op: ${String(step.op)}`);
      }

      await record('prompt-end', {
        sessionId,
        purpose,
        mode,
        stopReason,
        ...(marker ? { marker } : {}),
      });
      return { stopReason };
    }

    const action = await postJson('/prompt', {
      pid: process.pid,
      variant,
      sessionId,
      cwd: session.cwd,
      promptText,
      currentRequest,
      goalControl,
      mcpServers: session.mcpServers,
    });

    const mode = action.mode ?? action.type ?? 'reply';
    session.activeMode = mode;
    const marker = /\[MARK:([\w-]+)\]/u.exec(currentRequest)?.[1];
    await record('prompt-start', {
      sessionId,
      purpose,
      mode,
      promptText,
      currentRequest,
      ...(marker ? { marker } : {}),
      ...(goalControl ? { goalControl } : {}),
    });

    if (action.type === 'crash') {
      if (action.prefix) await emitText(client, sessionId, action.prefix);
      await record('crash', { sessionId, mode, exitCode: action.exitCode ?? 17 });
      await flushStdout();
      process.exit(action.exitCode ?? 17);
    }

    if (action.type === 'write-diff') {
      session.revision += 1;
      const lines = Array.from(
        { length: action.lines ?? 1_500 },
        (_, index) => `export const syntheticLine${index + 1} = ${index + session.revision};`
      );
      writeFileSync(
        join(session.cwd, action.fileName ?? 'synthetic-large-diff.ts'),
        `${lines.join('\n')}\n`,
        'utf8'
      );
      await emitText(
        client,
        sessionId,
        action.reply ?? `Synthetic diff revision ${session.revision} ready.`
      );
      await record('prompt-end', { sessionId, purpose, mode, stopReason: 'end_turn' });
      return { stopReason: 'end_turn' };
    }

    if (action.type === 'permission') {
      const toolCallId = `tool-${randomUUID()}`;
      const toolCall = {
        toolCallId,
        title: action.title ?? 'Edit synthetic-turn.txt',
        kind: action.kind ?? 'edit',
        status: 'pending',
      };
      await client.notify(acp.methods.client.session.update, {
        sessionId,
        update: { sessionUpdate: 'tool_call', ...toolCall },
      });
      const permissionOptions = action.options ?? [
        { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
      ];
      const response = await client.request(acp.methods.client.session.requestPermission, {
        sessionId,
        toolCall,
        options: permissionOptions,
      });
      const outcome =
        response.outcome.outcome === 'selected' ? response.outcome.optionId : 'cancelled';
      const selectedOption = permissionOptions.find((item) => item.optionId === outcome);
      const allowed =
        selectedOption?.kind === 'allow_once' ||
        selectedOption?.kind === 'allow_always' ||
        outcome.startsWith('allow');
      await record('permission-outcome', { sessionId, outcome });
      await client.notify(acp.methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: allowed ? 'completed' : 'failed',
        },
      });
      await emitText(
        client,
        sessionId,
        `${action.outcomeReplyPrefix ?? 'Synthetic permission outcome: '}${outcome}.`
      );
      await record('prompt-end', { sessionId, purpose, mode, stopReason: 'end_turn' });
      return { stopReason: 'end_turn' };
    }

    if (action.type === 'goal') {
      session.goal = action.goal;
      await publishGoal(client, sessionId, session.goal);
      if (action.text) await emitText(client, sessionId, action.text);
      if (action.holdToken) {
        const holdPromise = startHoldOrCancel(sessionId, action.holdToken, signal);
        await record('hold-started', { sessionId, mode });
        const result = await holdPromise;
        const stopReason = result.reason === 'cancelled' ? 'cancelled' : 'end_turn';
        await record('prompt-end', { sessionId, purpose, mode, stopReason });
        return { stopReason };
      }
      await record('prompt-end', { sessionId, purpose, mode, stopReason: 'end_turn' });
      return { stopReason: 'end_turn' };
    }

    if (action.type === 'stream-and-hold') {
      if (action.prefix) await emitText(client, sessionId, action.prefix);
      const holdPromise = startHoldOrCancel(sessionId, action.holdToken, signal);
      await record('hold-started', { sessionId, mode });
      const result = await holdPromise;
      if (result.reason !== 'cancelled' && action.afterReleaseText) {
        await emitText(client, sessionId, action.afterReleaseText);
      }
      const stopReason =
        result.reason === 'cancelled' ? 'cancelled' : (action.stopReasonOnRelease ?? 'end_turn');
      await record('prompt-end', {
        sessionId,
        purpose,
        mode,
        stopReason,
        ...(marker ? { marker } : {}),
      });
      return { stopReason };
    }

    if (action.type === 'load') {
      session.sequence += 1;
      const sizeBytes = action.sizeBytes ?? 1024;
      const loadMarker = `LOAD_BODY_${sizeBytes}_${session.sequence}`;
      await emitText(client, sessionId, 'Synthetic response started.');
      await emitText(client, sessionId, `\n${buildLoadBody(sizeBytes, session.sequence)}\n`);
      await emitText(client, sessionId, 'Synthetic response complete.');
      await record('prompt-end', {
        sessionId,
        purpose,
        mode: 'load',
        size: sizeBytes,
        marker: loadMarker,
        stopReason: 'end_turn',
      });
      return { stopReason: 'end_turn' };
    }

    if (action.type === 'call-mcp') {
      if (action.thought) {
        await client.notify(acp.methods.client.session.update, {
          sessionId,
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: action.thought },
          },
        });
      }
      const entries = mcpClientsBySession.get(sessionId) ?? [];
      for (const call of action.calls ?? []) {
        const entry = call.server
          ? entries.find((candidate) => candidate.name === call.server)
          : entries.find((candidate) => candidate.tools.includes(call.name));
        if (!entry) {
          const available = entries.map((candidate) => candidate.name).join(', ') || 'none';
          throw new Error(
            `No connected MCP client matched ${call.server ? `server "${call.server}"` : `tool "${call.name}"`} (connected: ${available})`
          );
        }
        const args = call.arguments ?? {};
        const toolCallId = action.emitToolCall ? `mcp-call-${randomUUID()}` : null;
        if (toolCallId) {
          await client.notify(acp.methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId,
              title: call.name,
              kind: 'other',
              status: 'pending',
              rawInput: args,
            },
          });
        }
        const result = await entry.client.callTool({ name: call.name, arguments: args });
        if (toolCallId) {
          await client.notify(acp.methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId,
              status: result?.isError ? 'failed' : 'completed',
            },
          });
        }
        await record('mcp-call', {
          sessionId,
          server: entry.name,
          name: call.name,
          arguments: args,
          result,
        });
      }
      if (action.text) await emitText(client, sessionId, action.text);
      await record('prompt-end', {
        sessionId,
        purpose,
        mode,
        stopReason: 'end_turn',
        ...(marker ? { marker } : {}),
      });
      return { stopReason: 'end_turn' };
    }

    const turnId =
      action.turnId ?? (config.capabilities?.fork ? `fork-turn-${randomUUID()}` : undefined);
    await emitText(
      client,
      sessionId,
      action.text ?? 'Synthetic response complete.',
      turnId ? { lody: { turnId } } : undefined
    );
    await record('prompt-end', {
      sessionId,
      purpose,
      mode,
      stopReason: 'end_turn',
      ...(turnId ? { turnId } : {}),
      ...(marker ? { marker } : {}),
    });
    return { stopReason: 'end_turn' };
  })
  .onRequest(acp.methods.agent.session.fork, async ({ params }) => {
    const sessionId = `${variant}-fork-${randomUUID()}`;
    sessions.set(sessionId, {
      cwd: params.cwd,
      mcpServers: [],
      revision: 0,
      sequence: 0,
      goal: null,
    });
    const sourceTurnId = params._meta?.lody?.forkAtTurn?.turnId;
    await record('session-fork', {
      sourceSessionId: params.sessionId,
      sourceTurnId,
      sessionId,
      cwd: params.cwd,
    });
    const response = { sessionId };
    if (availableModes.length > 0 && defaultModeId) {
      response.modes = {
        availableModes,
        currentModeId: defaultModeId,
      };
    }
    if (configOptions.length > 0) {
      response.configOptions = configOptions;
    }
    return response;
  })
  .onRequest(acp.methods.agent.session.setMode, async ({ params, client }) => {
    const session = sessions.get(params.sessionId);
    if (!session) throw new Error(`Unknown scripted session: ${params.sessionId}`);
    session.currentModeId = params.modeId;
    await record('session-set-mode', {
      sessionId: params.sessionId,
      modeId: params.modeId,
    });
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: 'current_mode_update',
        currentModeId: params.modeId,
      },
    });
    return {};
  })
  .onRequest(acp.methods.agent.session.setConfigOption, async ({ params }) => {
    const session = sessions.get(params.sessionId);
    if (!session) throw new Error(`Unknown scripted session: ${params.sessionId}`);
    session.configOptionValues[params.configId] = params.value;
    session.configOptions = session.configOptions.map((opt) =>
      opt.id === params.configId ? { ...opt, currentValue: params.value } : opt
    );
    await record('session-set-config-option', {
      sessionId: params.sessionId,
      configId: params.configId,
      value: params.value,
    });
    return { configOptions: session.configOptions };
  })
  .onRequest('_lody/session/goal', parseGoalControlParams, async ({ params, client }) => {
    const session = sessions.get(params.sessionId);
    if (!session) throw new Error(`Unknown goal session: ${params.sessionId}`);
    await record('goal-control', { sessionId: params.sessionId, action: params.action });
    const result = await postJson('/goal-control', {
      pid: process.pid,
      variant,
      sessionId: params.sessionId,
      action: params.action,
      currentGoal: session.goal,
    });
    session.goal = result.goal ?? null;
    await publishGoal(client, params.sessionId, session.goal);
    if (result.releaseHold) {
      finishPendingHold(params.sessionId, 'end_turn');
    }
    return { goal: session.goal };
  })
  .onNotification(acp.methods.agent.session.cancel, async ({ params }) => {
    const session = sessions.get(params.sessionId);
    await record('session-cancel', {
      sessionId: params.sessionId,
      ...(session?.activeMode ? { mode: session.activeMode } : {}),
    });
    finishPendingHold(params.sessionId, 'cancelled');
  })
  .onRequest(acp.methods.agent.session.close, async ({ params }) => {
    finishPendingHold(params.sessionId, 'cancelled');
    await Promise.all(
      (mcpClientsBySession.get(params.sessionId) ?? []).map((entry) => entry.client.close())
    );
    mcpClientsBySession.delete(params.sessionId);
    sessions.delete(params.sessionId);
    await record('session-close', { sessionId: params.sessionId });
    return {};
  });

async function shutdown(signalName) {
  await record(signalName);
  await Promise.all(
    [...mcpClientsBySession.values()].flatMap((entries) =>
      entries.map((entry) => entry.client.close())
    )
  ).catch(() => undefined);
  process.exit(0);
}

process.on('SIGTERM', () => {
  void shutdown('sigterm');
});
process.on('SIGINT', () => {
  void shutdown('sigint');
});

void record('process-start');
agent.connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
