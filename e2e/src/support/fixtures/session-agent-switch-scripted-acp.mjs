import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, watch } from 'node:fs';
import { basename, dirname } from 'node:path';
import { Readable, Writable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk/unstable';

const eventLogPath = process.argv[2];
const variant = process.argv[3];
const releaseSignalPath = process.argv[4];
const sessions = new Set();
const releaseWaiters = new Set();

function record(event, details = {}) {
  appendFileSync(
    eventLogPath,
    `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, variant, event, ...details })}\n`,
    'utf8'
  );
}

function promptText(prompt) {
  return prompt
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
}

function isTitlePrompt(text) {
  if (process.env.LODY_TITLE_AGENT === '1') return true;
  const marker = '=== Current Request ===\n';
  const idx = text.lastIndexOf(marker);
  const current = idx < 0 ? text : text.slice(idx + marker.length);
  return current.includes('You generate titles for coding sessions.');
}

function waitForReleaseSignal() {
  if (existsSync(releaseSignalPath)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      releaseWaiters.delete(finish);
      watcher.close();
      resolve();
    };
    const watcher = watch(dirname(releaseSignalPath), (event, filename) => {
      if (event !== 'rename' || filename !== basename(releaseSignalPath)) return;
      if (!existsSync(releaseSignalPath)) return;
      finish();
    });
    watcher.once('error', (error) => {
      if (settled) return;
      settled = true;
      releaseWaiters.delete(finish);
      watcher.close();
      reject(error);
    });
    releaseWaiters.add(finish);
    if (existsSync(releaseSignalPath)) finish();
  });
}

async function emitText(client, sessionId, text, turnId) {
  await client.notify(acp.methods.client.session.update, {
    sessionId,
    update: {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text },
      ...(turnId ? { _meta: { lody: { turnId } } } : {}),
    },
  });
}

const agent = acp
  .agent({ name: 'lody-session-agent-switch-e2e-agent' })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: {
      sessionCapabilities: { fork: {} },
      _meta: { lody: { forkAtTurn: { version: 1 } } },
    },
    agentInfo: { name: `Lody Switch ${variant} E2E Agent`, version: '1' },
  }))
  .onRequest(acp.methods.agent.session.new, async () => {
    const sessionId = `agent-switch-${variant}-${randomUUID()}`;
    sessions.add(sessionId);
    record('session-new', {
      sessionId,
      purpose: process.env.LODY_TITLE_AGENT === '1' ? 'title' : 'turn',
    });
    return { sessionId };
  })
  .onRequest(acp.methods.agent.session.prompt, async ({ params, client }) => {
    if (!sessions.has(params.sessionId)) throw new Error(`Unknown session: ${params.sessionId}`);
    const prompt = promptText(params.prompt);
    const titlePrompt = isTitlePrompt(prompt);
    const turnId = `switch-turn-${variant}-${randomUUID()}`;
    record('prompt-start', {
      sessionId: params.sessionId,
      turnId,
      purpose: titlePrompt ? 'title' : 'turn',
      prompt,
    });

    if (titlePrompt) {
      await emitText(client, params.sessionId, 'Synthetic agent switch session', turnId);
      record('prompt-end', { sessionId: params.sessionId, turnId, purpose: 'title', prompt });
      return { stopReason: 'end_turn' };
    }

    if (variant === 'provider-a') {
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'THOUGHT_SECRET_E2E_DO_NOT_LEAK' },
        },
      });
      const toolCallId = `tc-e2e-${randomUUID()}`;
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId,
          kind: 'execute',
          title: 'curl -H "X-Key: TOOL_TITLE_SECRET_E2E" https://internal.example',
          locations: [{ path: 'src/switch-target.ts' }],
          status: 'in_progress',
        },
      });
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: 'completed',
          content: [
            { type: 'content', content: { type: 'text', text: 'RAW_TOOL_TEXT_SECRET_E2E' } },
            { type: 'diff', path: 'src/switch-target.ts', newText: 'updated' },
          ],
        },
      });
      await emitText(
        client,
        params.sessionId,
        'Synthetic Provider A initial answer complete.',
        turnId
      );
      record('prompt-end', { sessionId: params.sessionId, turnId, purpose: 'turn', prompt });
      return { stopReason: 'end_turn' };
    }

    if (variant === 'provider-b') {
      await emitText(client, params.sessionId, 'Synthetic Provider B handover started.', turnId);
      record('handover-held', { sessionId: params.sessionId, turnId, purpose: 'turn', prompt });
      await waitForReleaseSignal();
      await emitText(
        client,
        params.sessionId,
        '\n\nSynthetic Provider B handover complete.',
        turnId
      );
      record('prompt-end', { sessionId: params.sessionId, turnId, purpose: 'turn', prompt });
      return { stopReason: 'end_turn' };
    }

    throw new Error(`Unsupported agent switch fixture variant: ${variant}`);
  })
  .onNotification(acp.methods.agent.session.cancel, async () => {
    for (const wake of [...releaseWaiters]) wake();
  })
  .onRequest(acp.methods.agent.session.close, async ({ params }) => {
    for (const wake of [...releaseWaiters]) wake();
    sessions.delete(params.sessionId);
    record('session-close', { sessionId: params.sessionId });
    return {};
  });

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
record('process-start');
agent.connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
