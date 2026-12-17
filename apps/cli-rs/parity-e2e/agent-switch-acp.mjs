import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [agent, trace] = process.argv.slice(2);
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
let turn = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const { method, params, id } = JSON.parse(line);
  if (id === undefined) continue;
  const reply = (result) => send({ id, result });
  if (method === 'initialize') {
    reply({
      protocolVersion: 2,
      info: { name: agent, version: '1.0.0' },
      capabilities: { session: { prompt: {}, resume: {} } },
    });
  } else if (method === 'session/new') {
    reply({ sessionId: crypto.randomUUID() });
  } else if (method === 'session/resume') {
    reply({ sessionId: params.sessionId });
  } else if (method === 'session/prompt') {
    const { sessionId, prompt } = params;
    const text = prompt
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    appendFileSync(trace, JSON.stringify({ agent, sessionId, text }) + '\n');
    const update = (update) => send({ method: 'session/update', params: { sessionId, update } });
    const messageId = agent + '-' + ++turn;
    update({ sessionUpdate: 'state_update', state: 'running' });
    update({ sessionUpdate: 'user_message_chunk', messageId, content: { type: 'text', text } });
    reply({ messageId });
    update({
      sessionUpdate: 'agent_message_chunk',
      messageId: 'reply-' + messageId,
      content: { type: 'text', text: 'reply-' + messageId },
    });
    update({ sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' });
  } else {
    reply({});
  }
}
