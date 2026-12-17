import { AsyncLocalStorage } from 'node:async_hooks';
import { version } from '@/pkg';
import { type StreamsHost, type StreamsSource } from '@lody/shared/streams-attribution';

const calls = new AsyncLocalStorage<{ active: boolean; source: StreamsSource }>();

function sessionAction(name: string): StreamsSource['action'] {
  switch (name) {
    case 'history':
      return 'session_history';
    case 'status':
    case 'status_many':
      return 'session_status';
    case 'list':
      return 'session_list';
    case 'chat':
      return 'session_chat';
    case 'create':
      return 'session_create';
    default:
      return 'unknown';
  }
}

export async function withMcpStreamsSource<T>(tool: string, run: () => Promise<T>): Promise<T> {
  const source: StreamsSource = {
    entry: 'mcp',
    action: tool.startsWith('lody_session_')
      ? sessionAction(tool.slice('lody_session_'.length))
      : 'unknown',
  };
  const call = { active: true, source };
  try {
    return await calls.run(call, run);
  } finally {
    // A live read can outlive the tool. Its inherited async context must expire.
    call.active = false;
  }
}

// Only inspect command positions, never interpolate arguments into a header.
const [command, subcommand] = process.argv.slice(process.argv[2] === '--safe-mode' ? 3 : 2);
export function cliStreamsRuntime() {
  const first = process.argv[2];
  return first === 'start' ||
    (first === '--safe-mode' && (!process.argv[3] || process.argv[3] === 'start'))
    ? 'daemon'
    : 'oneshot';
}
const runtime = cliStreamsRuntime();
export const cliStreamsHost: StreamsHost = {
  runtime,
  platform:
    process.platform === 'darwin'
      ? 'macos'
      : process.platform === 'win32'
        ? 'windows'
        : process.platform === 'linux'
          ? 'linux'
          : 'unknown',
  version,
  source() {
    const call = calls.getStore();
    if (call?.active) return call.source;
    if (runtime === 'daemon' || call) return { entry: 'background', action: 'sync' };
    return {
      entry: 'cli',
      action:
        command === 'session'
          ? sessionAction(subcommand ?? '')
          : command === 'export'
            ? 'export'
            : 'sync',
    };
  },
};
