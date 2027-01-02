import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { demoAgentOptions } from './agent-options.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');

async function loadAcpSdk() {
  const candidates = [
    join(repoRoot, 'apps/cli/node_modules/@agentclientprotocol/sdk/dist/v1/unstable/acp.js'),
    join(repoRoot, 'e2e/node_modules/@agentclientprotocol/sdk/dist/v1/unstable/acp.js'),
    join(repoRoot, 'node_modules/@agentclientprotocol/sdk/dist/v1/unstable/acp.js'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return await import(pathToFileURL(candidate).href);
    }
  }
  return await import('@agentclientprotocol/sdk/unstable');
}

function parseAgentId(argv) {
  const idx = argv.indexOf('--agent');
  if (idx >= 0 && argv[idx + 1]) return argv[idx + 1];
  return argv[2] || 'demo-agent';
}

function resolveControlUrl() {
  const fromEnv = process.env.LODY_DEMO_ACP_URL?.trim();
  if (fromEnv && fromEnv.startsWith('http://')) return fromEnv;
  const dataDir = process.env.LODY_DATA_DIR?.trim();
  if (dataDir) {
    const urlFile = join(dataDir, 'demo-acp-url.txt');
    if (existsSync(urlFile)) {
      const url = readFileSync(urlFile, 'utf8').trim();
      if (url.startsWith('http://')) return url;
    }
  }
  throw new Error(
    'mock-acp-agent.mjs: missing LODY_DEMO_ACP_URL env var and <LODY_DATA_DIR>/demo-acp-url.txt'
  );
}

const agentId = parseAgentId(process.argv);
const options = demoAgentOptions(agentId);
const acp = await loadAcpSdk();
const sessions = new Map();

async function postJson(pathname, body) {
  const controlUrl = resolveControlUrl();
  const response = await fetch(`${controlUrl}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`Demo ACP control server ${pathname} failed with ${response.status}`);
  }
  const text = await response.text();
  return text ? JSON.parse(text) : {};
}

async function getConfig() {
  const controlUrl = resolveControlUrl();
  const response = await fetch(`${controlUrl}/config?agentId=${encodeURIComponent(agentId)}`);
  if (!response.ok) {
    throw new Error(`Demo ACP control server /config failed with ${response.status}`);
  }
  return await response.json();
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

function sleep(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolveSleep) => {
    if (signal?.aborted) {
      resolveSleep();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolveSleep();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolveSleep();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function emitTextStream(client, sessionId, text, options = {}) {
  const delayMs = options.streamDelayMs ?? 0;
  const chunkSize = Math.max(1, options.chunkSize ?? 18);
  const signal = options.signal;

  if (!delayMs || delayMs <= 0 || text.length <= chunkSize) {
    await client.notify(acp.methods.client.session.update, {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
      },
    });
    return;
  }

  for (let offset = 0; offset < text.length; offset += chunkSize) {
    if (signal?.aborted) return;
    const chunk = text.slice(offset, offset + chunkSize);
    await client.notify(acp.methods.client.session.update, {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: chunk },
      },
    });
    if (offset + chunkSize < text.length) {
      await sleep(delayMs, signal);
    }
  }
}

function isWithinRoot(rootPath, candidatePath) {
  const rel = relative(rootPath, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function resolveAllowedRoots() {
  const rawRoots = [];
  const fromEnv = process.env.LODY_DEMO_ALLOWED_ROOTS?.trim();
  if (fromEnv) {
    for (const entry of fromEnv.split(delimiter)) {
      const trimmed = entry.trim();
      if (trimmed) rawRoots.push(trimmed);
    }
  }
  const dataDir = process.env.LODY_DATA_DIR?.trim();
  if (rawRoots.length === 0 && dataDir) {
    const rootsFile = join(dataDir, 'demo-allowed-roots.txt');
    if (existsSync(rootsFile)) {
      for (const line of readFileSync(rootsFile, 'utf8').split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) rawRoots.push(trimmed);
      }
    } else {
      rawRoots.push(dataDir);
    }
  }

  const resolved = [];
  for (const root of rawRoots) {
    const abs = resolve(root);
    if (!existsSync(abs)) continue;
    try {
      resolved.push(realpathSync(abs));
    } catch {
      // Ignore unreadable roots
    }
  }
  return resolved;
}

function lstatIfPresent(targetPath) {
  try {
    return lstatSync(targetPath);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

function resolveTargetRealPath(targetPath) {
  const absTarget = resolve(targetPath);
  const targetStat = lstatIfPresent(absTarget);
  if (targetStat) {
    // Rejects dangling symlinks automatically because realpathSync throws ENOENT.
    return realpathSync(absTarget);
  }
  const missingSegments = [];
  let cursor = absTarget;
  while (lstatIfPresent(cursor) === null) {
    const parent = dirname(cursor);
    if (parent === cursor) {
      throw new Error(`No existing ancestor for target path: ${targetPath}`);
    }
    missingSegments.unshift(relative(parent, cursor));
    cursor = parent;
  }
  // Rejects dangling symlink ancestors automatically because realpathSync throws ENOENT.
  return resolve(realpathSync(cursor), ...missingSegments);
}

function applyFiles(cwd, files) {
  if (!files?.length || !cwd) return { applied: 0, skipped: 0 };
  const allowedRoots = resolveAllowedRoots();
  if (allowedRoots.length === 0 || !existsSync(cwd)) {
    return { applied: 0, skipped: files.length };
  }

  let realCwd;
  try {
    realCwd = realpathSync(resolve(cwd));
  } catch {
    return { applied: 0, skipped: files.length };
  }

  if (!allowedRoots.some((root) => isWithinRoot(root, realCwd))) {
    return { applied: 0, skipped: files.length };
  }

  let applied = 0;
  let skipped = 0;
  for (const file of files) {
    if (!file?.path || isAbsolute(file.path)) {
      skipped += 1;
      continue;
    }
    const candidatePath = resolve(realCwd, file.path);
    if (!isWithinRoot(realCwd, candidatePath)) {
      skipped += 1;
      continue;
    }
    let resolvedTarget;
    try {
      resolvedTarget = resolveTargetRealPath(candidatePath);
    } catch {
      skipped += 1;
      continue;
    }
    if (
      !isWithinRoot(realCwd, resolvedTarget) ||
      !allowedRoots.some((root) => isWithinRoot(root, resolvedTarget))
    ) {
      skipped += 1;
      continue;
    }
    mkdirSync(dirname(resolvedTarget), { recursive: true });
    writeFileSync(resolvedTarget, file.content, 'utf8');
    applied += 1;
  }
  return { applied, skipped };
}

function startSession(params, fork = false) {
  const sessionId = `${agentId}-${fork ? 'fork-' : ''}${randomUUID()}`;
  const parent = fork ? sessions.get(params.sessionId)?.configOptions : undefined;
  const configOptions = options?.create(params.configOptions, parent);
  sessions.set(sessionId, { cwd: params.cwd, turnCount: 0, configOptions });
  return { sessionId, ...options?.describe(configOptions, { session: true }) };
}

function sessionFor(sessionId) {
  const session = sessions.get(sessionId);
  if (!session) throw acp.RequestError.sessionNotFound(sessionId);
  return session;
}

async function changeOption(client, params) {
  const { sessionId, configId, value } = params;
  const session = sessionFor(sessionId);
  const configOptions = options?.set(session.configOptions, params);
  if (!configOptions)
    throw acp.RequestError.invalidParams(undefined, `Invalid demo option: ${configId}`);
  session.configOptions = configOptions;
  if (configId === 'mode') {
    await client.notify(acp.methods.client.session.update, {
      sessionId,
      update: { sessionUpdate: 'current_mode_update', currentModeId: value },
    });
  }
  return { configOptions };
}

// Sample counters travel through the same ACP notifications as the desktop
// client receives during a turn. Never query real account balances in a demo.
async function reportUsage(client, sessionId) {
  if (!options?.usage) return;
  const { used, size, weekly } = options.usage;
  await client.notify(acp.methods.client.session.update, {
    sessionId,
    update: { sessionUpdate: 'usage_update', used, size },
  });
  if (weekly === undefined) return;
  await client.notify('_lody/rate_limits/update', {
    rateLimits: [
      {
        limitId: 'codex',
        scope: { providerId: 'codex' },
        windows: [
          { usedPercent: weekly, windowDurationSeconds: 7 * 86400, resetsAtEpochSeconds: null },
        ],
      },
    ],
    fetchedAtEpochSeconds: Math.floor(Date.now() / 1000),
  });
}

const agent = acp
  .agent({ name: `lody-demo-agent-${agentId}` })
  .onRequest(acp.methods.agent.initialize, async () => {
    const config = await getConfig();
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {
        sessionCapabilities: {
          fork: {},
          close: {},
          systemPrompt: {},
          ...(options?.supportsOptions && { options: {} }),
        },
        ...(options?.usage?.weekly !== undefined && {
          _meta: { lody: { rateLimits: { version: 1 } } },
        }),
      },
      agentInfo: {
        name: config.name ?? `Demo Agent (${agentId})`,
        version: '1.0.0',
      },
    };
  })
  .onRequest(acp.methods.agent.session.options, async ({ params }) => {
    const fields = params.sessionId
      ? sessionFor(params.sessionId).configOptions
      : options?.create();
    return options?.describe(fields) ?? {};
  })
  .onRequest(acp.methods.agent.session.new, async ({ params }) => startSession(params))
  .onRequest(acp.methods.agent.session.setConfigOption, ({ params, client }) =>
    changeOption(client, params)
  )
  .onRequest(acp.methods.agent.session.setMode, async ({ params, client }) => {
    const { sessionId, modeId } = params;
    const { configOptions } = await changeOption(client, {
      sessionId,
      configId: 'mode',
      value: modeId,
    });
    await client.notify(acp.methods.client.session.update, {
      sessionId,
      update: { sessionUpdate: 'config_option_update', configOptions },
    });
    return {};
  })
  .onRequest(acp.methods.agent.session.prompt, async ({ params, client, signal }) => {
    const session = sessionFor(params.sessionId);
    const { sessionId } = params;
    const promptText = extractPromptText(params.prompt);
    const currentRequest = extractCurrentRequest(promptText);
    const isTitle =
      process.env.LODY_TITLE_AGENT === '1' ||
      currentRequest.includes('You generate titles for coding sessions.');

    if (isTitle) {
      const titleRes = await postJson('/title', { agentId, sessionId, promptText, currentRequest });
      await emitTextStream(client, sessionId, titleRes.title ?? 'Demo Session');
      return { stopReason: 'end_turn' };
    }

    session.turnCount += 1;
    await reportUsage(client, sessionId);
    const action = await postJson('/prompt', {
      agentId,
      sessionId,
      cwd: session.cwd,
      turnIndex: session.turnCount,
      promptText,
      currentRequest,
    });

    if (action.type === 'write-diff') {
      applyFiles(session.cwd, action.files);
      await emitTextStream(client, sessionId, action.reply ?? 'Updated files.', {
        streamDelayMs: action.streamDelayMs,
        chunkSize: action.chunkSize,
        signal,
      });
      return { stopReason: signal?.aborted ? 'cancelled' : 'end_turn' };
    }

    if (action.type === 'permission') {
      const toolCallId = `tool-${randomUUID()}`;
      const toolCall = {
        toolCallId,
        title: action.title ?? 'Run workspace action',
        kind: action.kind ?? 'execute',
        status: 'pending',
      };
      await client.notify(acp.methods.client.session.update, {
        sessionId,
        update: { sessionUpdate: 'tool_call', ...toolCall },
      });
      const options = action.options ?? [
        { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
      ];
      const response = await client.request(acp.methods.client.session.requestPermission, {
        sessionId,
        toolCall,
        options,
      });
      const outcome =
        response.outcome.outcome === 'selected' ? response.outcome.optionId : 'cancelled';
      const selected = options.find((opt) => opt.optionId === outcome);
      const allowed =
        selected?.kind === 'allow_once' ||
        selected?.kind === 'allow_always' ||
        outcome.startsWith('allow');

      if (allowed && action.writeFilesOnAllow?.length) {
        applyFiles(session.cwd, action.writeFilesOnAllow);
      }

      await client.notify(acp.methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: allowed ? 'completed' : 'failed',
        },
      });

      const replyText = allowed
        ? action.onAllowReply
        : (action.onRejectReply ??
          'Action was declined — let me know how you would like to proceed.');
      await emitTextStream(client, sessionId, replyText, {
        streamDelayMs: action.streamDelayMs,
        chunkSize: action.chunkSize,
        signal,
      });
      return { stopReason: signal?.aborted ? 'cancelled' : 'end_turn' };
    }

    await emitTextStream(client, sessionId, action.text ?? 'Done.', {
      streamDelayMs: action.streamDelayMs,
      chunkSize: action.chunkSize,
      signal,
    });
    return { stopReason: signal?.aborted ? 'cancelled' : 'end_turn' };
  })
  .onRequest(acp.methods.agent.session.fork, async ({ params }) => startSession(params, true))
  .onNotification(acp.methods.agent.session.cancel, async () => {})
  .onRequest(acp.methods.agent.session.close, async ({ params }) => {
    sessions.delete(params.sessionId);
    return {};
  });

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));

agent.connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
