// Synthetic ACP agent: answers from one fixture file. Used by the TypeScript test that
// records the expected results and by the Rust tests that must reproduce them.
import fs from 'node:fs';
import readline from 'node:readline';

const fixture = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const replay = () => {
  for (const params of fixture.updates) send({ method: 'session/update', params });
};

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  switch (method) {
    case 'initialize':
      if (params.protocolVersion !== fixture.protocol) {
        send({ id, error: { code: -32602, message: 'Unsupported protocol version' } });
        return;
      }
      send({ id, result: fixture.initialize });
      return;
    case 'session/list': {
      const page = fixture.list[params.cursor ?? 'first'];
      send(page ? { id, result: page } : { id, error: { code: -32602, message: 'Bad cursor' } });
      return;
    }
    case 'session/resume':
    case 'session/load':
    case '_lody/session/history/read':
      replay();
      send({ id, result: fixture.readResult ?? {} });
      return;
    case 'session/close':
      send({ id, result: {} });
      return;
    default:
      send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
});
