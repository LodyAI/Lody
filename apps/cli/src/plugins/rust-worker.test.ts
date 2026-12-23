import { mkdtempSync, rmSync } from 'node:fs';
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
});
