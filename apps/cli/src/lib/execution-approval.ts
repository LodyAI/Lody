import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import type {
  ExecutionApprovalItem,
  WorktreeSetupScriptConfig,
  WorkspaceMcpServerMeta,
} from '@lody/shared';
import type { MachineAgentStore } from './machine-agent-store';

const digest = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

const sortedEntries = (record: Readonly<Record<string, string>> | undefined) =>
  Object.entries(record ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

/** The hash covers environment values, so a changed secret needs a new approval; they are not shown. */
export function stdioApprovalItem(
  entry: Pick<WorkspaceMcpServerMeta, 'id' | 'connection'>
): ExecutionApprovalItem | undefined {
  const connection = entry.connection;
  if (connection?.transport !== 'stdio') return undefined;
  const env = sortedEntries(connection.env);
  const args = [...(connection.args ?? [])];
  const passthrough = [...(connection.envPassthrough ?? [])].sort();
  return {
    hash: digest(['mcp-stdio', entry.id, connection.command, args, env, passthrough]),
    kind: 'mcp-stdio',
    id: entry.id,
    command: connection.command,
    args,
    envNames: [...env.map(([name]) => name), ...passthrough],
  };
}

export function scriptApprovalItem(
  phase: 'setup' | 'cleanup',
  repoFullName: string,
  config: WorktreeSetupScriptConfig
): ExecutionApprovalItem {
  const scripts = Object.fromEntries(sortedEntries(config.scripts as Record<string, string>));
  return {
    hash: digest([`worktree-${phase}`, repoFullName, scripts, config.timeoutMs ?? null]),
    kind: `worktree-${phase}`,
    id: repoFullName,
    scripts,
    ...(config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs }),
  };
}

export const needsOwnerApproval = (item: ExecutionApprovalItem): string =>
  `${item.kind === 'mcp-stdio' ? `MCP server ${item.id}` : `The ${item.kind.slice(9)} script of ${item.id}`} was not run on ${hostname()}. Its owner approves the exact content in Settings > Machines.`;

/** True when the machine may run `item`. Ordinary workspaces (`importsSharedAgents`) are not gated. */
export const mayRunShared = (
  store: MachineAgentStore | undefined,
  item: ExecutionApprovalItem
): boolean => !store || store.importsSharedAgents || store.isExecutionApproved(item);
