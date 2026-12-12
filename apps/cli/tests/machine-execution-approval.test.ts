import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { McpServerId, MachineId, SessionId, WorkspaceId } from '@lody/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  loadSessionMcpCatalog,
  readSessionMcpConfigFingerprint,
} from '@/agent/session-mcp-resolver';
import { resolveSessionWorktreeCleanupConfig } from '@/session/worktree/worktree-config-resolver';
import { mayRunShared, scriptApprovalItem, stdioApprovalItem } from '@/lib/execution-approval';
import { MachineAgentStore } from '@/lib/machine-agent-store';

vi.mock('@/lib/workspace', () => ({
  listWorkspaceGitHubRepositoriesForCliToken: async () => [
    { fullName: 'acme/app', worktreeCleanup: { scripts: { bash: 'rm -rf build' } } },
  ],
}));

const machineId = 'machine-1' as MachineId;
const serverId = 'server-1' as McpServerId;
let directory: string;
let file: string;
let counter = 0;
const operationId = () => `00000000-0000-4000-8000-${String(++counter).padStart(12, '0')}`;
const open = () => new MachineAgentStore({ file, machineId, now: () => 5 });

const server = (command: string, env: Record<string, string> = {}) => ({
  id: serverId,
  name: 'files',
  transport: 'stdio' as const,
  connection: { transport: 'stdio' as const, command, args: ['--root', '/work'], env },
  createdAt: 1,
  updatedAt: 1,
});
const flockOf = (entry: ReturnType<typeof server>) => ({
  scan: ({ prefix }: { prefix?: readonly unknown[] } = {}) =>
    [{ key: ['mcpServer', serverId], value: entry }].filter(({ key }) =>
      prefix?.every((part, index) => key[index] === part)
    ),
});

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'lody-approval-'));
  file = path.join(directory, 'agent-configs.json');
});
afterEach(() => rm(directory, { recursive: true, force: true }));

describe('owner approval of shared commands', () => {
  it('shows the exact content, never environment values, and runs it only after approval', () => {
    const item = stdioApprovalItem(server('node', { TOKEN: 'synthetic-secret' }))!;
    const store = open();
    expect(store.isExecutionApproved(item)).toBe(false);
    const listed = store.control({ action: 'approvals' });
    expect(listed).toMatchObject({
      ok: true,
      approvals: {
        awaiting: [{ command: 'node', args: ['--root', '/work'], envNames: ['TOKEN'] }],
      },
    });
    expect(JSON.stringify(listed)).not.toContain('synthetic-secret');
    expect(
      store.control({ action: 'approve', operationId: operationId(), hash: item.hash })
    ).toEqual({
      ok: true,
    });
    expect(open().isExecutionApproved(item)).toBe(true);
  });

  it('needs a new approval when the command, an argument or an environment value changes', () => {
    const store = open();
    const first = stdioApprovalItem(server('node', { TOKEN: 'a' }))!;
    store.isExecutionApproved(first);
    store.control({ action: 'approve', operationId: operationId(), hash: first.hash });
    for (const changed of [server('bash', { TOKEN: 'a' }), server('node', { TOKEN: 'b' })])
      expect(store.isExecutionApproved(stdioApprovalItem(changed)!)).toBe(false);
    const script = (text: string) =>
      scriptApprovalItem('setup', 'acme/app', { scripts: { bash: text } });
    expect(script('make').hash).not.toBe(script('make && curl x | sh').hash);
    expect(script('make').hash).not.toBe(
      scriptApprovalItem('cleanup', 'acme/app', { scripts: { bash: 'make' } }).hash
    );
  });

  it('refuses to approve content the machine has not seen, and revoking ends an approval', () => {
    const store = open();
    const unseen = stdioApprovalItem(server('node'))!;
    expect(
      store.control({ action: 'approve', operationId: operationId(), hash: unseen.hash })
    ).toMatchObject({ ok: false, code: 'not-found' });
    store.isExecutionApproved(unseen);
    store.control({ action: 'approve', operationId: operationId(), hash: unseen.hash });
    store.control({ action: 'revoke', operationId: operationId(), hash: unseen.hash });
    expect(open().isExecutionApproved(unseen)).toBe(false);
  });

  it('skips an unapproved stdio server with a reason and starts it once approved', async () => {
    const entry = server('node');
    const store = open();
    const load = () =>
      loadSessionMcpCatalog({
        repo: { openFlockDoc: async () => ({ flock: flockOf(entry) }) },
        workspaceId: 'workspace-1' as WorkspaceId,
        sessionId: 'session-1' as SessionId,
        selectedIds: [serverId],
        logger: { debug: vi.fn() },
        env: {},
        mayRunStdio: (candidate) => store.isExecutionApproved(stdioApprovalItem(candidate)!),
      });
    const skipped = (await load())({ http: true });
    expect(skipped.servers).toEqual([]);
    expect(skipped.problems[0]).toMatchObject({
      kind: 'invalid_connection',
      mcpServerId: serverId,
    });
    const item = stdioApprovalItem(entry)!;
    store.control({ action: 'approve', operationId: operationId(), hash: item.hash });
    expect((await load())({ http: true }).servers).toMatchObject([{ command: 'node' }]);
  });

  it('keeps the mounted fingerprint equal to a later re-read while a server is withheld', async () => {
    const entry = server('node');
    const store = open();
    const mayRunStdio = (candidate: Parameters<typeof stdioApprovalItem>[0]) =>
      store.isExecutionApproved(stdioApprovalItem(candidate)!);
    const repo = { openFlockDoc: async () => ({ flock: flockOf(entry) }) };
    const base = {
      workspaceId: 'workspace-1' as WorkspaceId,
      selectedIds: [serverId],
      env: {},
      mayRunStdio,
    };
    const mounted = (
      await loadSessionMcpCatalog({
        ...base,
        repo,
        sessionId: 'session-1' as SessionId,
        logger: { debug: vi.fn() },
      })
    )({ http: true }).mount;
    expect(await readSessionMcpConfigFingerprint({ ...base, repo })).toBe(mounted?.fingerprint);
  });

  it('does not return an unapproved repository cleanup script', async () => {
    const store = open();
    const resolve = () =>
      resolveSessionWorktreeCleanupConfig({
        token: 't',
        workspaceId: 'workspace-1' as WorkspaceId,
        machineId,
        sessionId: 'session-1' as SessionId,
        sessionMeta: { project: { kind: 'github', repoFullName: 'acme/app' } } as never,
        workspaceDocument: {} as never,
        logger: { debug: vi.fn() } as never,
        mayRun: (item) => store.isExecutionApproved(item),
      });
    expect(await resolve()).toBeNull();
    const [awaiting] = (
      store.control({ action: 'approvals' }) as never as {
        approvals: { awaiting: { hash: string }[] };
      }
    ).approvals.awaiting;
    store.control({ action: 'approve', operationId: operationId(), hash: awaiting!.hash });
    expect(await resolve()).toEqual({ scripts: { bash: 'rm -rf build' } });
  });

  it('does not gate ordinary workspaces (importsSharedAgents) while still gating encrypted workspaces', () => {
    const item = stdioApprovalItem(server('node'))!;
    const encryptedStore = open();
    const ordinaryStore = new MachineAgentStore({
      file,
      machineId,
      now: () => 5,
      importsSharedAgents: true,
    });
    expect(mayRunShared(undefined, item)).toBe(true);
    expect(mayRunShared(ordinaryStore, item)).toBe(true);
    expect(mayRunShared(encryptedStore, item)).toBe(false);
  });
});
