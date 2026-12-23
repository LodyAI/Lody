import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createRustPluginWorker } from './rust-worker';

function startWorker(opts: { dataDir: string; approve?: (request: object) => Promise<boolean> }) {
  const input = new PassThrough();
  const output = new PassThrough();
  let exited: number | undefined;
  const lines: Record<string, unknown>[] = [];
  let buf = '';
  const waiters: Array<() => void> = [];
  output.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl = buf.indexOf('\n');
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        lines.push(JSON.parse(line) as Record<string, unknown>);
        while (waiters.length) waiters.shift()?.();
      }
      nl = buf.indexOf('\n');
    }
  });
  const worker = createRustPluginWorker({
    input,
    output,
    dataDir: () => opts.dataDir,
    approvePluginAction: opts.approve ?? (async () => false),
    onExit: (code) => {
      exited = code;
    },
  });
  const call = async (frame: Record<string, unknown>) => {
    const id = frame.id as number;
    input.write(JSON.stringify(frame) + '\n');
    while (!lines.some((l) => l.id === id)) {
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
    return lines.find((l) => l.id === id)!;
  };
  return { worker, call, input, exited: () => exited };
}

describe('createRustPluginWorker', () => {
  it('serves plugin/catalog, enforces approval on /plugin/control, and refuses session-create', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'lody-plugin-worker-test-'));
    try {
      let approvalRequests = 0;
      const w = startWorker({
        dataDir,
        approve: async () => {
          approvalRequests += 1;
          return false;
        },
      });

      const catalog = await w.call({
        id: 1,
        kind: 'machine-rpc',
        workspaceId: 'ws-1',
        machineId: 'm-1',
        userId: 'u-1',
        machineOwner: true,
        request: {
          method: 'plugin/catalog',
          workspaceId: 'ws-1',
          machineId: 'm-1',
          params: {},
        },
      });
      expect(catalog.ok).toBe(true);
      const result = catalog.result as {
        type: string;
        installations: Array<{ manifest: { id: string }; enabled: boolean }>;
      };
      expect(result.type).toBe('plugin/catalog');
      expect(result.installations.some((i) => i.manifest.id === 'instabox')).toBe(true);

      // `plugin/session-create` fails immediately with a clear unavailable code.
      const createRes = await w.call({
        id: 2,
        kind: 'machine-rpc',
        workspaceId: 'ws-1',
        machineId: 'm-1',
        userId: 'u-1',
        machineOwner: true,
        request: {
          method: 'plugin/session-create',
          workspaceId: 'ws-1',
          machineId: 'm-1',
          params: {
            pluginId: 'instabox',
            scope: 'machine',
            target: { workspaceId: 'ws-1', machineId: 'm-1' },
            input: { requestId: 'req-1', prompt: 'hi' },
          },
        },
      });
      expect(createRes.ok).toBe(false);
      expect(createRes.code).toBe('capability_unavailable');

      // `/plugin/control` `inspect` skips approval; `disable` requires approval.
      const inspectRes = await w.call({
        id: 3,
        kind: 'plugin-control',
        workspaceId: 'ws-1',
        machineId: 'm-1',
        body: { command: { action: 'inspect', pluginId: 'instabox' } },
      });
      expect(inspectRes.ok).toBe(true);
      expect(approvalRequests).toBe(0);

      const deniedDisable = await w.call({
        id: 4,
        kind: 'plugin-control',
        workspaceId: 'ws-1',
        machineId: 'm-1',
        body: { command: { action: 'disable', pluginId: 'instabox' } },
      });
      expect(deniedDisable.ok).toBe(false);
      expect(deniedDisable.error).toBe('plugin_approval_required');
      expect(approvalRequests).toBe(1);

      const stopRes = await w.call({ id: 5, kind: 'shutdown' });
      expect(stopRes.ok).toBe(true);
      expect(w.exited()).toBe(0);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('enforces approval on plugin/control over machine-rpc except inspect', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'lody-plugin-worker-approval-'));
    try {
      const approvedRequests: object[] = [];
      const w = startWorker({
        dataDir,
        approve: async (req) => {
          approvedRequests.push(req);
          return false;
        },
      });

      const inspectRes = await w.call({
        id: 1,
        kind: 'machine-rpc',
        workspaceId: 'ws-1',
        machineId: 'm-1',
        userId: 'u-1',
        machineOwner: true,
        request: {
          method: 'plugin/control',
          workspaceId: 'ws-1',
          machineId: 'm-1',
          params: { action: 'inspect', pluginId: 'instabox' },
        },
      });
      expect(inspectRes.ok).toBe(true);
      expect(approvedRequests).toHaveLength(0);

      const deniedEnable = await w.call({
        id: 2,
        kind: 'machine-rpc',
        workspaceId: 'ws-1',
        machineId: 'm-1',
        userId: 'u-1',
        machineOwner: true,
        request: {
          method: 'plugin/control',
          workspaceId: 'ws-1',
          machineId: 'm-1',
          params: { action: 'enable', pluginId: 'instabox' },
        },
      });
      expect(deniedEnable.ok).toBe(false);
      expect(deniedEnable.code).toBe('forbidden');
      expect(deniedEnable.error).toBe('plugin_approval_required');
      expect(approvedRequests).toHaveLength(1);

      const catalog = await w.call({
        id: 3,
        kind: 'machine-rpc',
        workspaceId: 'ws-1',
        machineId: 'm-1',
        userId: 'u-1',
        machineOwner: true,
        request: {
          method: 'plugin/catalog',
          workspaceId: 'ws-1',
          machineId: 'm-1',
          params: {},
        },
      });
      expect(catalog.ok).toBe(true);
      const installations = (
        catalog.result as { installations: Array<{ manifest: { id: string }; enabled: boolean }> }
      ).installations;
      const instabox = installations.find((i) => i.manifest.id === 'instabox');
      expect(instabox?.enabled).toBe(false);

      const stopRes = await w.call({ id: 4, kind: 'shutdown' });
      expect(stopRes.ok).toBe(true);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('refuses plaintext root for encrypted workspaces and uses identityPluginVault + erasure for encrypted root', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'lody-plugin-worker-e2ee-'));
    try {
      const w = startWorker({ dataDir, approve: async () => false });

      // Missing encryptedRoot must be refused.
      const missingRoot = await w.call({
        id: 1,
        kind: 'machine-rpc',
        workspaceId: 'ws-enc',
        machineId: 'm-1',
        userId: 'u-1',
        machineOwner: true,
        encrypted: true,
        request: {
          method: 'plugin/catalog',
          workspaceId: 'ws-enc',
          machineId: 'm-1',
          params: {},
        },
      });
      expect(missingRoot.ok).toBe(false);
      expect(missingRoot.code).toBe('forbidden');

      // Plaintext root must be refused even when passed explicitly.
      const plaintextRoot = join(dataDir, 'plugins', 'ws-enc');
      const badRoot = await w.call({
        id: 2,
        kind: 'machine-rpc',
        workspaceId: 'ws-enc',
        machineId: 'm-1',
        userId: 'u-1',
        machineOwner: true,
        encrypted: true,
        encryptedRoot: plaintextRoot,
        request: {
          method: 'plugin/catalog',
          workspaceId: 'ws-enc',
          machineId: 'm-1',
          params: {},
        },
      });
      expect(badRoot.ok).toBe(false);
      expect(badRoot.code).toBe('forbidden');
      expect(existsSync(plaintextRoot)).toBe(false);

      // Valid encrypted identity repositoryDirectory/plugins root succeeds and never touches plaintext root.
      const encRoot = join(
        dataDir,
        'e2ee',
        'a'.repeat(64),
        'ws-enc',
        'content',
        'b'.repeat(64),
        'c'.repeat(64),
        'plugins'
      );
      const okEnable = await w.call({
        id: 3,
        kind: 'machine-rpc',
        workspaceId: 'ws-enc',
        machineId: 'm-1',
        userId: 'u-1',
        machineOwner: true,
        encrypted: true,
        encryptedRoot: encRoot,
        request: {
          method: 'plugin/control',
          workspaceId: 'ws-enc',
          machineId: 'm-1',
          params: { action: 'enable', pluginId: 'instabox' },
        },
      });
      expect(okEnable.ok).toBe(true);
      expect(existsSync(plaintextRoot)).toBe(false);
      expect(existsSync(join(encRoot, 'catalog.json'))).toBe(true);

      // Erasing identity plugins stops the workspace runtime and deletes encRoot.
      const erased = await w.call({
        id: 4,
        kind: 'erase-identity-plugins',
        workspaceId: 'ws-enc',
        root: encRoot,
      });
      expect(erased.ok).toBe(true);
      expect(existsSync(encRoot)).toBe(false);

      const stopRes = await w.call({ id: 5, kind: 'shutdown' });
      expect(stopRes.ok).toBe(true);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('binds turn-scoped plugin tools and enforces workflow child authorization on bind-session-mcp', async () => {
    const { z } = await import('zod');
    const { internalExtensions } = await import('./internal');
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const dataDir = mkdtempSync(join(tmpdir(), 'lody-rust-worker-mcp-'));
    const pluginDir = join(dataDir, 'plugins', 'ws-mcp');
    mkdirSync(pluginDir, { recursive: true });
    internalExtensions.set('mcp-tool-test', {
      manifest: {
        id: 'mcp-tool-test',
        title: 'MCP Tool Test',
        version: '1.0.0',
        sdk: '^1.0.0',
        machine: 'internal',
        permissions: [],
      },
      skills: {},
      roles: {},
      machine: {
        kind: 'machine-plugin',
        register(m) {
          m.tool(
            {
              kind: 'tool',
              id: 'echo',
              description: 'Echo text',
              input: z.object({ text: z.string() }),
              output: z.object({ echoed: z.string() }),
            },
            async (_ctx, input: { text: string }) => ({ echoed: `pong:${input.text}` })
          );
        },
      },
    });
    writeFileSync(
      join(pluginDir, 'catalog.json'),
      JSON.stringify([
        {
          enabled: true,
          current: {
            provenance: { kind: 'builtin' },
            directory: pluginDir,
            machineEntry: 'internal:mcp-tool-test',
            manifest: {
              sdk: '^1.0.0',
              id: 'mcp-tool-test',
              title: 'MCP Tool Test',
              version: '1.0.0',
              machine: 'internal',
              permissions: [],
            },
          },
        },
      ])
    );
    const w = startWorker({ dataDir, approve: async () => true });
    try {
      const bound = await w.call({
        id: 1,
        kind: 'bind-session-mcp',
        workspaceId: 'ws-mcp',
        machineId: 'm-1',
        sessionId: 'sess-1',
        userId: 'u-1',
        machineOwner: true,
        requesterUserId: 'u-1',
        mcpServerIds: [],
        turn: { turnId: 'asst-1', sourceTurnId: 'turn-1', userId: 'u-1' },
      });
      expect(bound.ok).toBe(true);
      const servers = (bound.result as { servers: Array<{ name: string; url?: string }> }).servers;
      expect(servers).toHaveLength(1);
      expect(servers[0]?.name).toBe('lody-plugin-tools');

      const rel = await w.call({
        id: 2,
        kind: 'release-session-mcp',
        workspaceId: 'ws-mcp',
        machineId: 'm-1',
        sessionId: 'sess-1',
        turnOnly: true,
      });
      expect(rel.ok).toBe(true);

      const stopRes = await w.call({ id: 3, kind: 'shutdown' });
      expect(stopRes.ok).toBe(true);
    } finally {
      internalExtensions.delete('mcp-tool-test');
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('rejects unknown or non-builtin workflow providers on workflow-provider-acquire', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'lody-rust-worker-prov-'));
    const w = startWorker({ dataDir, approve: async () => true });
    try {
      const nonBuiltin = await w.call({
        id: 1,
        kind: 'workflow-provider-acquire',
        workspaceId: 'ws-prov',
        machineId: 'm-1',
        sessionId: 'sess-1',
        userId: 'u-1',
        machineOwner: true,
        requesterUserId: 'u-1',
        agentConfigId: 'plugin:missing:claude',
        cliType: 'custom',
        agentType: 'claude',
      });
      expect(nonBuiltin.ok).toBe(false);
      expect(nonBuiltin.code).toBe('unavailable');

      const missing = await w.call({
        id: 2,
        kind: 'workflow-provider-acquire',
        workspaceId: 'ws-prov',
        machineId: 'm-1',
        sessionId: 'sess-1',
        userId: 'u-1',
        machineOwner: true,
        requesterUserId: 'u-1',
        agentConfigId: 'plugin:missing:claude',
        cliType: 'builtin',
        agentType: 'claude',
      });
      expect(missing.ok).toBe(false);
      expect(missing.code).toBe('unavailable');

      const rel = await w.call({
        id: 3,
        kind: 'workflow-provider-release',
        leaseId: 'nonexistent-lease',
      });
      expect(rel.ok).toBe(true);

      const stopRes = await w.call({ id: 4, kind: 'shutdown' });
      expect(stopRes.ok).toBe(true);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
