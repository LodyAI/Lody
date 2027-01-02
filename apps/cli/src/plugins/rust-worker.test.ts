import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createRustPluginWorker } from './rust-worker';

function startWorker(opts: {
  dataDir: string;
  approve?: (request: object) => Promise<boolean>;
  onHostRpc?: (method: string, params: Record<string, unknown>) => Promise<unknown>;
}) {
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
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (parsed.type === 'host-rpc' && typeof parsed.id === 'string') {
          const reqId = parsed.id;
          const method = String(parsed.method ?? '');
          const params = (parsed.params ?? {}) as Record<string, unknown>;
          void Promise.resolve()
            .then(async () => {
              if (!opts.onHostRpc) throw new Error(`Unhandled host-rpc: ${method}`);
              return await opts.onHostRpc(method, params);
            })
            .then(
              (result) => {
                input.write(
                  JSON.stringify({ type: 'host-rpc-response', id: reqId, result }) + '\n'
                );
              },
              (err) => {
                input.write(
                  JSON.stringify({
                    type: 'host-rpc-response',
                    id: reqId,
                    error: err instanceof Error ? err.message : String(err),
                  }) + '\n'
                );
              }
            );
        } else {
          lines.push(parsed);
          while (waiters.length) waiters.shift()?.();
        }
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

      // `plugin/session-create` reaches Registry.machineRpc and rejects disabled plugins.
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
      expect(createRes.error).toBe('Plugin disabled');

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

      // Positive containment & symlink checks before runtime creation or rm -rf erasure.
      const outsideDir = mkdtempSync(join(tmpdir(), 'lody-plugin-worker-outside-'));
      try {
        const outsideMarker = join(outsideDir, 'keep.txt');
        writeFileSync(outsideMarker, 'keep');
        const outsidePlugins = join(outsideDir, 'plugins');
        mkdirSync(outsidePlugins, { recursive: true });
        writeFileSync(join(outsidePlugins, 'keep.txt'), 'keep');

        const plaintextKeep = join(dataDir, 'plugins', 'keep.txt');
        mkdirSync(join(dataDir, 'plugins'), { recursive: true });
        writeFileSync(plaintextKeep, 'keep');

        const symlinkParent = join(dataDir, 'e2ee', 'symlink-identity');
        mkdirSync(join(dataDir, 'e2ee'), { recursive: true });
        symlinkSync(outsideDir, symlinkParent, 'dir');

        const realIdentity = join(dataDir, 'e2ee', 'real-identity');
        mkdirSync(realIdentity, { recursive: true });
        const symlinkLeaf = join(realIdentity, 'plugins');
        symlinkSync(join(dataDir, 'plugins'), symlinkLeaf, 'dir');

        const rejectedRoots = [
          dataDir,
          outsideDir,
          outsidePlugins,
          join(dataDir, 'e2ee'),
          join(dataDir, 'e2ee', 'plugins'),
          `${join(dataDir, 'e2ee', 'id-a')}${sep}..${sep}id-b${sep}plugins`,
          `${join(dataDir, 'e2ee', 'id-a', 'plugins')}${sep}..${sep}..${sep}..${sep}plugins`,
          join(symlinkParent, 'plugins'),
          symlinkLeaf,
        ];

        let reqId = 10;
        for (const badCandidate of rejectedRoots) {
          const rpcAttempt = await w.call({
            id: reqId++,
            kind: 'machine-rpc',
            workspaceId: 'ws-enc',
            machineId: 'm-1',
            userId: 'u-1',
            machineOwner: true,
            encrypted: true,
            encryptedRoot: badCandidate,
            request: {
              method: 'plugin/catalog',
              workspaceId: 'ws-enc',
              machineId: 'm-1',
              params: {},
            },
          });
          expect(rpcAttempt.ok).toBe(false);
          expect(rpcAttempt.code).toBe('forbidden');

          const eraseAttempt = await w.call({
            id: reqId++,
            kind: 'erase-identity-plugins',
            workspaceId: 'ws-enc',
            root: badCandidate,
          });
          expect(eraseAttempt.ok).toBe(false);
          expect(eraseAttempt.code).toBe('forbidden');
        }

        expect(existsSync(outsideMarker)).toBe(true);
        expect(existsSync(join(outsidePlugins, 'keep.txt'))).toBe(true);
        expect(existsSync(plaintextKeep)).toBe(true);
      } finally {
        rmSync(outsideDir, { recursive: true, force: true });
      }

      const stopRes = await w.call({ id: 99, kind: 'shutdown' });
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
      const servers = (
        bound.result as {
          servers: Array<{
            name: string;
            url?: string;
            headers?: Array<{ name: string; value: string }>;
          }>;
        }
      ).servers;
      expect(servers).toHaveLength(1);
      expect(servers[0]?.name).toBe('lody-plugin-tools');

      const invokeOversizedEcho = async (server: (typeof servers)[number]) => {
        const authHeader = server.headers?.find((h) => h.name === 'Authorization')?.value ?? '';
        const res = await fetch(server.url!, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            Authorization: authHeader,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'plugin__mcp-tool-test__echo',
              arguments: { text: 'x'.repeat(20_000) },
            },
          }),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          result?: { content?: Array<{ type: string; text: string }> };
        };
        const parsed = JSON.parse(body.result?.content?.[0]?.text ?? '{}') as {
          type?: string;
          bytes?: number;
        };
        expect(parsed.type).toBe('plugin-tool-artifact');
        expect(parsed.bytes).toBeGreaterThan(16_384);
      };

      const { DatabaseSync } = await import('node:sqlite');
      const countRows = (sessionId: string) => {
        const sqlitePath = join(pluginDir, 'plugin-turn-results.sqlite');
        expect(existsSync(sqlitePath)).toBe(true);
        const db = new DatabaseSync(sqlitePath);
        try {
          const row = db
            .prepare('SELECT COUNT(*) AS count FROM results WHERE session = ?')
            .get(sessionId) as { count: number };
          return Number(row.count);
        } finally {
          db.close();
        }
      };

      await invokeOversizedEcho(servers[0]!);
      expect(countRows('sess-1')).toBe(1);

      const rel = await w.call({
        id: 2,
        kind: 'release-session-mcp',
        workspaceId: 'ws-mcp',
        machineId: 'm-1',
        sessionId: 'sess-1',
        turnOnly: true,
      });
      expect(rel.ok).toBe(true);
      expect(countRows('sess-1')).toBe(0);

      // Full session release and workspace stop also purge spilled tool results.
      const bound2 = await w.call({
        id: 3,
        kind: 'bind-session-mcp',
        workspaceId: 'ws-mcp',
        machineId: 'm-1',
        sessionId: 'sess-1',
        userId: 'u-1',
        machineOwner: true,
        requesterUserId: 'u-1',
        mcpServerIds: [],
        turn: { turnId: 'asst-2', sourceTurnId: 'turn-2', userId: 'u-1' },
      });
      expect(bound2.ok).toBe(true);
      const servers2 = (bound2.result as { servers: typeof servers }).servers;
      await invokeOversizedEcho(servers2[0]!);
      expect(countRows('sess-1')).toBe(1);

      const fullRel = await w.call({
        id: 4,
        kind: 'release-session-mcp',
        workspaceId: 'ws-mcp',
        machineId: 'm-1',
        sessionId: 'sess-1',
      });
      expect(fullRel.ok).toBe(true);
      expect(countRows('sess-1')).toBe(0);

      const bound3 = await w.call({
        id: 5,
        kind: 'bind-session-mcp',
        workspaceId: 'ws-mcp',
        machineId: 'm-1',
        sessionId: 'sess-2',
        userId: 'u-1',
        machineOwner: true,
        requesterUserId: 'u-1',
        mcpServerIds: [],
        turn: { turnId: 'asst-3', sourceTurnId: 'turn-3', userId: 'u-1' },
      });
      expect(bound3.ok).toBe(true);
      const servers3 = (bound3.result as { servers: typeof servers }).servers;
      await invokeOversizedEcho(servers3[0]!);
      expect(countRows('sess-2')).toBe(1);

      const stopWs = await w.call({
        id: 6,
        kind: 'stop-workspace',
        workspaceId: 'ws-mcp',
      });
      expect(stopWs.ok).toBe(true);
      expect(countRows('sess-2')).toBe(0);

      const stopRes = await w.call({ id: 7, kind: 'shutdown' });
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

  it('refuses mismatched role/project/device grants, enforces withdrawal on reuse, and retries after failed start', async () => {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const { Effect, Layer, ManagedRuntime } = await import('effect');
    const { Registry } = await import('./workflow/plugin-registry');
    const { SessionCreateReceipts } = await import('./session-create-receipts');
    const { authorizeWorkflowChild } = await import('./rust-worker-workflow-auth');
    const { createSessionMcpManager } = await import('./rust-worker-mcp');

    const root = mkdtempSync(join(tmpdir(), 'lody-wf-auth-test-'));
    try {
      const receiptsPath = join(root, 'receipts.sqlite');
      const receipts = new SessionCreateReceipts(receiptsPath);
      const pluginId = 'demo';
      const installationId = 'inst-1';
      const callerUserId = `plugin-workflow:${pluginId}:${installationId}`;
      const roleId = 'plugin:demo:reviewer';
      const mcpId = 'plugin:demo:mcp';
      const projectId = 'proj-1';
      const machineId = 'm-1';
      const workspaceId = 'ws-enc';
      const sessionId = receipts.reserve(
        {
          workspaceId,
          callerUserId,
          canonicalTargetKey: JSON.stringify([machineId, projectId]),
          pluginId,
        },
        'req-1',
        null,
        {},
        {
          snapshot: {
            id: roleId,
            name: 'Reviewer',
            revision: 1,
            emoji: '🤖',
            mcpServers: [mcpId],
          },
        }
      );
      receipts.close();

      let leaseCurrent = true;
      let grantApproved = true;
      const allowedGrant = {
        roleId,
        projectId,
        device: 'dev-expected',
      };
      let startAttempts = 0;
      const fakeMcpScript = join(root, 'fake-mcp.mjs');
      writeFileSync(fakeMcpScript, 'setInterval(() => {}, 1000);\n');

      const registryService = {
        workflowLease: (id: string) =>
          id === pluginId
            ? {
                signature: 'ab'.repeat(32),
                installationId,
                machineDigest: 'cd'.repeat(32),
                isCurrent: () => leaseCurrent,
              }
            : undefined,
        sessionTools: () => [],
        workflow: {
          catalog: () => [
            {
              pluginId,
              roles: new Map([
                [roleId, { mcpServers: [mcpId], defaultProvider: 'plugin:demo:claude' }],
              ]),
              mcpServers: new Map([[mcpId, { id: mcpId }]]),
              acpProviders: new Map([['plugin:demo:claude', { managedAgent: 'claude' }]]),
            },
          ],
          start: (_id: string, admit?: () => void) =>
            Effect.tryPromise({
              try: async () => {
                admit?.();
                startAttempts += 1;
                if (startAttempts === 1) {
                  throw new Error('transient spawn failure');
                }
                const { spawn } = await import('node:child_process');
                const child = spawn(process.execPath, [fakeMcpScript], {
                  stdio: ['pipe', 'pipe', 'pipe'],
                });
                return {
                  processHandle: { child },
                  socketPath: undefined,
                };
              },
              catch: (e) => (e instanceof Error ? e : new Error(String(e))),
            }),
        },
      };
      const runtime = ManagedRuntime.make(
        Layer.succeed(Registry, registryService as unknown as typeof Registry.Service)
      );

      let activeDevice = 'dev-expected';
      const callHost = async (method: string, params: Record<string, unknown>) => {
        if (method !== 'verify-workflow-grant') throw new Error('unexpected host-rpc');
        if (
          !grantApproved ||
          params.roleId !== allowedGrant.roleId ||
          params.projectId !== allowedGrant.projectId ||
          activeDevice !== allowedGrant.device
        ) {
          return { approved: false };
        }
        return { approved: true };
      };

      const baseFrame = {
        id: 1,
        kind: 'bind-session-mcp' as const,
        workspaceId,
        machineId,
        sessionId,
        userId: 'owner-1',
        machineOwner: false,
        requesterUserId: callerUserId,
        projectId,
        agentRoleId: roleId,
        mcpServerIds: [mcpId],
        encrypted: true,
      };

      // 1. Grant for another role, project, or device is refused.
      await expect(
        authorizeWorkflowChild(
          runtime as unknown as import('./plugin-runtime').PluginRuntime,
          callHost,
          { ...baseFrame, agentRoleId: 'plugin:demo:other-role' },
          root,
          'mcpServers',
          mcpId
        )
      ).rejects.toThrow();
      await expect(
        authorizeWorkflowChild(
          runtime as unknown as import('./plugin-runtime').PluginRuntime,
          callHost,
          { ...baseFrame, projectId: 'proj-other' },
          root,
          'mcpServers',
          mcpId
        )
      ).rejects.toThrow();
      activeDevice = 'dev-other';
      await expect(
        authorizeWorkflowChild(
          runtime as unknown as import('./plugin-runtime').PluginRuntime,
          callHost,
          baseFrame,
          root,
          'mcpServers',
          mcpId
        )
      ).rejects.toThrow(/Workflow approval mismatch/);
      activeDevice = 'dev-expected';

      // 2. First start fails -> second attempt retries and succeeds (failure not cached).
      const manager = createSessionMcpManager(callHost);
      await expect(
        manager.bindSessionMcp(
          runtime as unknown as import('./plugin-runtime').PluginRuntime,
          root,
          baseFrame,
          () => false
        )
      ).rejects.toThrow(/transient spawn failure/);
      expect(startAttempts).toBe(1);

      const bound = await manager.bindSessionMcp(
        runtime as unknown as import('./plugin-runtime').PluginRuntime,
        root,
        baseFrame,
        () => false
      );
      expect(startAttempts).toBe(2);
      expect(bound).toHaveLength(1);
      expect(bound[0]?.name).toBe(mcpId);

      // 3. Withdrawn grant stops the next use even though binding was already cached.
      leaseCurrent = false;
      grantApproved = false;
      await expect(
        manager.bindSessionMcp(
          runtime as unknown as import('./plugin-runtime').PluginRuntime,
          root,
          baseFrame,
          () => false
        )
      ).rejects.toThrow(/Workflow approval withdrawn/);

      await manager.releaseAllMcp();
      await runtime.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('requires encrypted owner targetDevice and declaredGrantSignature for manage-workflow-grant', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'lody-plugin-worker-grant-'));
    try {
      const w = startWorker({ dataDir });
      const targetDevice = '43'.repeat(32);
      const grant = {
        action: 'grant' as const,
        grant_id: '11111111-1111-4111-8111-111111111111',
        workspace_id: 'ws-enc',
        machine_id: 'm-1',
        plugin_id: 'instabox',
        issued_by_user_id: 'u-owner',
        issued_at_ms: 1700000000000,
        machineDigest: 'aa'.repeat(32),
        targetDevice,
        allowed_ops: ['sessions.create' as const],
        allowed_project_ids: '*' as const,
        allowed_role_ids: '*' as const,
      };
      const req = {
        method: 'plugin/control',
        workspaceId: 'ws-enc',
        machineId: 'm-1',
        params: { action: 'manage-workflow-grant', grant },
      };

      // Plaintext must refuse even for machineOwner.
      const plain = await w.call({
        id: 1,
        kind: 'machine-rpc',
        workspaceId: 'ws-enc',
        machineId: 'm-1',
        userId: 'u-owner',
        machineOwner: true,
        request: req,
      });
      expect(plain.ok).toBe(false);
      expect(plain.code).toBe('forbidden');
      expect(plain.error).toBe('Signed owner grant required');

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

      // Encrypted without declaredGrantSignature must refuse.
      const unsigned = await w.call({
        id: 2,
        kind: 'machine-rpc',
        workspaceId: 'ws-enc',
        machineId: 'm-1',
        userId: 'u-owner',
        machineOwner: true,
        encrypted: true,
        encryptedRoot: encRoot,
        targetDevice,
        request: req,
      });
      expect(unsigned.ok).toBe(false);
      expect(unsigned.code).toBe('forbidden');
      expect(unsigned.error).toBe('Signed owner grant required');

      // Encrypted non-owner must refuse even with signature.
      const nonOwner = await w.call({
        id: 3,
        kind: 'machine-rpc',
        workspaceId: 'ws-enc',
        machineId: 'm-1',
        userId: 'u-member',
        machineOwner: false,
        encrypted: true,
        encryptedRoot: encRoot,
        targetDevice,
        declaredGrantSignature: 'aa'.repeat(80),
        request: req,
      });
      expect(nonOwner.ok).toBe(false);
      expect(nonOwner.code).toBe('forbidden');
      expect(nonOwner.error).toBe('Signed owner grant required');

      // Encrypted owner catalog includes workflowInstallation when targetDevice is supplied.
      const cat = await w.call({
        id: 4,
        kind: 'machine-rpc',
        workspaceId: 'ws-enc',
        machineId: 'm-1',
        userId: 'u-owner',
        machineOwner: true,
        encrypted: true,
        encryptedRoot: encRoot,
        targetDevice,
        request: {
          method: 'plugin/catalog',
          workspaceId: 'ws-enc',
          machineId: 'm-1',
          params: {},
        },
      });
      expect(cat.ok).toBe(true);

      await w.call({ id: 5, kind: 'shutdown' });
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('reserves a session for feedback-triage, deduplicates retries by idempotencyKey, and rejects unauthorized scopes', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'lody-plugin-worker-session-create-'));
    try {
      const hostCreateCalls: Record<string, unknown>[] = [];
      const archivedSessions = new Set<string>();
      const createdSessions = new Set<string>();
      const w = startWorker({
        dataDir,
        approve: async () => true,
        onHostRpc: async (method, params) => {
          if (method === 'plugin-session-status') {
            const sid = String(params.sessionId ?? '');
            return {
              exists: createdSessions.has(sid),
              archived: archivedSessions.has(sid),
            };
          }
          if (method === 'plugin-session-create') {
            hostCreateCalls.push(params);
            const sid = String(params.sessionId ?? '');
            createdSessions.add(sid);
            return {
              sessionId: sid,
              userId: params.userId,
              createdAt: '2027-01-02T00:00:00.000Z',
              cliType: 'builtin',
              agentType: 'claude',
              archived: archivedSessions.has(sid),
            };
          }
          throw new Error(`Unexpected host-rpc method: ${method}`);
        },
      });

      // Enable instabox (lacks `sessions.write`) and feedback-triage (declares `sessions.write`).
      const setInstaboxSecret = await w.call({
        id: 1,
        kind: 'machine-rpc',
        workspaceId: 'ws-triage',
        machineId: 'm-1',
        userId: 'u-1',
        machineOwner: true,
        request: {
          method: 'plugin/control',
          workspaceId: 'ws-triage',
          machineId: 'm-1',
          params: {
            action: 'set-secret',
            pluginId: 'instabox',
            fieldKey: 'apiKey',
            value: 'ibk_test_secret',
          },
        },
      });
      expect(setInstaboxSecret.ok).toBe(true);

      const enableInstabox = await w.call({
        id: 2,
        kind: 'machine-rpc',
        workspaceId: 'ws-triage',
        machineId: 'm-1',
        userId: 'u-1',
        machineOwner: true,
        request: {
          method: 'plugin/control',
          workspaceId: 'ws-triage',
          machineId: 'm-1',
          params: { action: 'enable', pluginId: 'instabox' },
        },
      });
      expect(enableInstabox.ok).toBe(true);

      // Plugin lacking `sessions.write` is rejected by Registry.machineRpc without calling host.
      const forbiddenPlugin = await w.call({
        id: 3,
        kind: 'machine-rpc',
        workspaceId: 'ws-triage',
        machineId: 'm-1',
        userId: 'u-1',
        machineOwner: true,
        request: {
          method: 'plugin/session-create',
          workspaceId: 'ws-triage',
          machineId: 'm-1',
          params: {
            pluginId: 'instabox',
            scope: 'machine',
            target: { workspaceId: 'ws-triage', machineId: 'm-1' },
            input: { requestId: 'req-instabox', prompt: 'hi' },
          },
        },
      });
      expect(forbiddenPlugin.ok).toBe(false);
      expect(forbiddenPlugin.code).toBe('forbidden');
      expect(forbiddenPlugin.error).toBe('Plugin create forbidden');
      expect(hostCreateCalls).toHaveLength(0);

      const enableTriage = await w.call({
        id: 4,
        kind: 'machine-rpc',
        workspaceId: 'ws-triage',
        machineId: 'm-1',
        userId: 'u-1',
        machineOwner: true,
        request: {
          method: 'plugin/control',
          workspaceId: 'ws-triage',
          machineId: 'm-1',
          params: { action: 'enable', pluginId: 'feedback-triage' },
        },
      });
      expect(enableTriage.ok).toBe(true);

      // Unauthorized project scope (missing or mismatched scopeGrant.projectId) and non-owner machine scope are rejected.
      const missingProjectGrant = await w.call({
        id: 5,
        kind: 'machine-rpc',
        workspaceId: 'ws-triage',
        machineId: 'm-1',
        userId: 'u-member',
        machineOwner: false,
        scopeGrant: { projectId: 'proj-other' },
        request: {
          method: 'plugin/session-create',
          workspaceId: 'ws-triage',
          machineId: 'm-1',
          params: {
            pluginId: 'feedback-triage',
            scope: 'project',
            target: { workspaceId: 'ws-triage', machineId: 'm-1', projectId: 'proj-1' },
            input: { requestId: 'req-bad-scope', prompt: 'triage card' },
          },
        },
      });
      expect(missingProjectGrant.ok).toBe(false);
      expect(missingProjectGrant.code).toBe('forbidden');
      expect(missingProjectGrant.error).toBe('Plugin create forbidden');
      expect(hostCreateCalls).toHaveLength(0);

      // Passing non-undefined clientDigest on bundled internal extension is rejected.
      const unexpectedDigest = await w.call({
        id: 6,
        kind: 'machine-rpc',
        workspaceId: 'ws-triage',
        machineId: 'm-1',
        userId: 'u-1',
        machineOwner: true,
        request: {
          method: 'plugin/session-create',
          workspaceId: 'ws-triage',
          machineId: 'm-1',
          params: {
            pluginId: 'feedback-triage',
            clientDigest: 'a'.repeat(64),
            scope: 'machine',
            target: { workspaceId: 'ws-triage', machineId: 'm-1' },
            input: { requestId: 'req-bad-digest', prompt: 'triage card' },
          },
        },
      });
      expect(unexpectedDigest.ok).toBe(false);
      expect(unexpectedDigest.code).toBe('forbidden');
      expect(unexpectedDigest.error).toBe('Plugin create forbidden');
      expect(hostCreateCalls).toHaveLength(0);

      // 1. Successful session reservation + bundled skill markdown resolution + shared receipts.sqlite path.
      const createPayload = {
        pluginId: 'feedback-triage',
        scope: 'machine',
        target: { workspaceId: 'ws-triage', machineId: 'm-1' },
        input: {
          requestId: 'req-card-1',
          businessKey: 'github:issue:LodyAI/lody#42',
          prompt: 'Investigate and fix issue #42',
          skillIds: ['plugin:feedback-triage:feedback-triage'],
          pullRequestUrl: 'https://github.com/LodyAI/lody/pull/42',
        },
      };
      const firstCreate = await w.call({
        id: 7,
        kind: 'machine-rpc',
        workspaceId: 'ws-triage',
        machineId: 'm-1',
        userId: 'u-1',
        machineOwner: true,
        request: {
          method: 'plugin/session-create',
          workspaceId: 'ws-triage',
          machineId: 'm-1',
          params: createPayload,
        },
      });
      expect(firstCreate.ok).toBe(true);
      expect(hostCreateCalls).toHaveLength(1);
      const firstReceipt = firstCreate.result as {
        type: string;
        sessionId: string;
        userId: string;
        cliType: string;
        agentType: string;
        archived: boolean;
        skillPrompt?: string;
      };
      expect(firstReceipt.type).toBe('plugin/session-create');
      expect(firstReceipt.userId).toBe('u-1');
      expect(firstReceipt.cliType).toBe('builtin');
      expect(firstReceipt.agentType).toBe('claude');
      expect(firstReceipt.archived).toBe(false);
      expect(firstReceipt.skillPrompt).toContain('plugin__feedback-triage__list_cards');
      expect(existsSync(join(dataDir, 'plugins', 'ws-triage', 'receipts.sqlite'))).toBe(true);

      // 2. Idempotent replay with same requestId returns identical sessionId without calling callHost('plugin-session-create') twice.
      const replayCreate = await w.call({
        id: 8,
        kind: 'machine-rpc',
        workspaceId: 'ws-triage',
        machineId: 'm-1',
        userId: 'u-1',
        machineOwner: true,
        request: {
          method: 'plugin/session-create',
          workspaceId: 'ws-triage',
          machineId: 'm-1',
          params: createPayload,
        },
      });
      expect(replayCreate.ok).toBe(true);
      expect((replayCreate.result as { sessionId: string }).sessionId).toBe(firstReceipt.sessionId);
      expect(hostCreateCalls).toHaveLength(1);

      // Conflicting payload with same requestId fails with idempotency_conflict.
      const mismatchReplay = await w.call({
        id: 9,
        kind: 'machine-rpc',
        workspaceId: 'ws-triage',
        machineId: 'm-1',
        userId: 'u-1',
        machineOwner: true,
        request: {
          method: 'plugin/session-create',
          workspaceId: 'ws-triage',
          machineId: 'm-1',
          params: {
            ...createPayload,
            input: { ...createPayload.input, prompt: 'Different prompt' },
          },
        },
      });
      expect(mismatchReplay.ok).toBe(false);
      expect(mismatchReplay.error).toBe('idempotency_conflict');
      expect(hostCreateCalls).toHaveLength(1);

      // 3. Active businessKey conflict rejects while firstReceipt.sessionId is active.
      const activeConflict = await w.call({
        id: 10,
        kind: 'machine-rpc',
        workspaceId: 'ws-triage',
        machineId: 'm-1',
        userId: 'u-1',
        machineOwner: true,
        request: {
          method: 'plugin/session-create',
          workspaceId: 'ws-triage',
          machineId: 'm-1',
          params: {
            ...createPayload,
            input: { ...createPayload.input, requestId: 'req-card-2' },
          },
        },
      });
      expect(activeConflict.ok).toBe(false);
      expect(activeConflict.error).toBe('business_key_conflict');
      expect(hostCreateCalls).toHaveLength(1);

      // 4. After archiving firstReceipt.sessionId, businessKey is released and re-reserved cleanly.
      archivedSessions.add(firstReceipt.sessionId);
      const afterArchive = await w.call({
        id: 11,
        kind: 'machine-rpc',
        workspaceId: 'ws-triage',
        machineId: 'm-1',
        userId: 'u-1',
        machineOwner: true,
        request: {
          method: 'plugin/session-create',
          workspaceId: 'ws-triage',
          machineId: 'm-1',
          params: {
            ...createPayload,
            input: { ...createPayload.input, requestId: 'req-card-2' },
          },
        },
      });
      expect(afterArchive.ok).toBe(true);
      expect(hostCreateCalls).toHaveLength(2);
      const secondSessionId = (afterArchive.result as { sessionId: string }).sessionId;
      expect(secondSessionId).not.toBe(firstReceipt.sessionId);

      // 5. Authorized project-scoped reservation succeeds when scopeGrant.projectId matches.
      const projectScoped = await w.call({
        id: 12,
        kind: 'machine-rpc',
        workspaceId: 'ws-triage',
        machineId: 'm-1',
        userId: 'u-member',
        machineOwner: false,
        scopeGrant: { projectId: 'proj-1' },
        request: {
          method: 'plugin/session-create',
          workspaceId: 'ws-triage',
          machineId: 'm-1',
          params: {
            pluginId: 'feedback-triage',
            scope: 'project',
            target: { workspaceId: 'ws-triage', machineId: 'm-1', projectId: 'proj-1' },
            input: { requestId: 'req-proj-1', prompt: 'Project triage session' },
          },
        },
      });
      expect(projectScoped.ok).toBe(true);
      expect(hostCreateCalls).toHaveLength(3);

      await w.call({ id: 13, kind: 'shutdown' });
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
