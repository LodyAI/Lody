import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { SessionId } from '@lody/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  archiveLocalSessionViaRustIpc,
  assertSupportedLocalIpcOptions,
  cancelLocalSessionViaRustIpc,
  chatLocalSessionViaRustIpc,
  createLocalSessionViaRustIpc,
  historyLocalSessionViaRustIpc,
  listLocalSessionsViaRustIpc,
  resolveRustLocalControlTarget,
  statusLocalSessionViaRustIpc,
} from './rust-local-session-ipc';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-rust-local-ipc-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function sessionControlServer(
  reply: (request: Record<string, unknown>) => Record<string, unknown>
) {
  return http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, responses: [reply(request)] }));
  });
}

describe('rust-local-session-ipc', () => {
  it('routes local workspace session list/create/chat/status/history/cancel/archive over /session-control', async () => {
    const dir = makeTempDir();
    const runDir = path.join(dir, 'run');
    fs.mkdirSync(runDir, { recursive: true });
    const ctrlSock = path.join(runDir, 'c.sock');
    const probeSock = path.join(runDir, 'p.sock');

    const workspaceId = 'lw_example';
    const ctrlServer = sessionControlServer(
      ({ type, sessionId, userTurnId, workspaceId: requested }) => {
        if (type === 'session/list') {
          return {
            workspaceId: 'local',
            result: { items: [{ id: 'sess-1', title: 'Rust session', machineId: 'mach-1' }] },
          };
        }
        if (type === 'session/create') return { success: true, sessionId, userTurnId };
        if (type === 'session/status') {
          return {
            workspaceId,
            sessionId,
            value: {
              summary: {
                id: sessionId,
                machineId: 'mach-1',
                executionState: 'busy',
                live: { status: 'running' },
              },
              execution: { activeAssistantTurnId: 'turn-active' },
            },
          };
        }
        // The alias can locate a session, but it is never its mutation target.
        if (requested !== workspaceId) return { success: false, error: 'Wrong workspace' };
        switch (type) {
          case 'session/cli-history':
            return {
              workspaceId,
              result: {
                total: 2,
                hasMore: false,
                items: [
                  { id: 'u1', role: 'user', text: 'hi' },
                  { id: 'a1', role: 'assistant', text: 'hello' },
                ],
              },
            };
          case 'session/chat':
            return { type: 'session/chat_ack', workspaceId, sessionId, userTurnId };
          case 'session/cancel':
          case 'session/archive':
            return { sessionId, success: true, applied: true };
          default:
            return { success: false, error: 'Unexpected request' };
        }
      }
    );
    const probeServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, machineId: 'mach-1' }));
    });
    await new Promise<void>((resolve) => ctrlServer.listen(ctrlSock, resolve));
    await new Promise<void>((resolve) => probeServer.listen(probeSock, resolve));

    fs.writeFileSync(
      path.join(runDir, 'daemon.json'),
      JSON.stringify({
        pid: process.pid,
        controlSocketPath: ctrlSock,
        socketPath: probeSock,
        token: 'tok-local',
      })
    );

    try {
      const cloudTarget = await resolveRustLocalControlTarget('ws-cloud-1', { dataDir: dir });
      expect(cloudTarget).toBeNull();

      const target = await resolveRustLocalControlTarget('local', { dataDir: dir });
      expect(target).not.toBeNull();
      if (!target) return;
      expect(target.machineId).toBe('mach-1');

      const listed = await listLocalSessionsViaRustIpc(target, {});
      expect(listed.workspaceId).toBe('local');
      expect(listed.sessions).toHaveLength(1);
      expect(listed.sessions[0]?.id).toBe('sess-1');

      const created = await createLocalSessionViaRustIpc(target, 'hello', { title: 'Demo' });
      expect(created.ok).toBe(true);
      expect(created.workspaceId).toBe('local');

      const chatted = await chatLocalSessionViaRustIpc(
        target,
        'sess-1' as SessionId,
        'follow-up',
        {}
      );
      expect(chatted).toMatchObject({ ok: true, workspaceId, delivery: 'queued' });

      const status = await statusLocalSessionViaRustIpc(target, 'sess-1' as SessionId);
      expect(status.liveStatus.state).toBe('running');
      expect(status.activeTurn?.assistantTurnId).toBe('turn-active');

      const history = await historyLocalSessionViaRustIpc(target, 'sess-1' as SessionId, {
        all: true,
        reverse: true,
      });
      expect(history.entries.map((e) => e.id)).toEqual(['a1', 'u1']);

      const cancelled = await cancelLocalSessionViaRustIpc(target, 'sess-1' as SessionId, {});
      expect(cancelled.ok).toBe(true);
      expect(cancelled.response).toBeDefined();

      const archived = await archiveLocalSessionViaRustIpc(target, 'sess-1' as SessionId);
      expect(archived).toEqual({ ok: true, sessionId: 'sess-1', archivedChildSessionIds: [] });
    } finally {
      await new Promise<void>((resolve) => ctrlServer.close(() => resolve()));
      await new Promise<void>((resolve) => probeServer.close(() => resolve()));
    }
  });

  it('keeps raw positions, counts and backward cursors when the daemon owns the transcript', async () => {
    const controlSocketPath = path.join(makeTempDir(), 'history.sock');
    const target = { controlSocketPath, workspaceId: 'lw_history' };
    const rows = Array.from({ length: 52 }, (_, i) => ({
      index: i + 3,
      id: `row-${i}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      text: `line ${i}`,
    }));
    const receivedBodies: Array<Record<string, unknown>> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
        receivedBodies.push(body);
        if (body.sessionId === 'old-truncated') {
          const result = { items: [{ ...rows[0], truncated: true }] };
          res.end(
            JSON.stringify({ ok: true, responses: [{ workspaceId: target.workspaceId, result }] })
          );
          return;
        }
        if (body.sessionId === 'old-omitted') {
          const result = { items: [{ ...rows[0], omittedBytes: 64 }] };
          res.end(
            JSON.stringify({ ok: true, responses: [{ workspaceId: target.workspaceId, result }] })
          );
          return;
        }
        if (body.sessionId === 'old-total-only') {
          const result = { total: rows.length, items: rows.slice(-10) };
          res.end(
            JSON.stringify({ ok: true, responses: [{ workspaceId: target.workspaceId, result }] })
          );
          return;
        }
        const legacy = body.sessionId === 'old';
        const end = !legacy && body.cursor === 'before-2' ? 2 : rows.length;
        const limit = !legacy && body.all ? rows.length : Number(body.limit ?? 10);
        const start = Math.max(0, end - limit);
        const result = {
          items: rows.slice(start, end),
          ...(!legacy ? { total: rows.length, hasMore: start > 0 } : {}),
          ...(start > 0 ? { nextCursor: `before-${start}` } : {}),
        };
        res.end(
          JSON.stringify({ ok: true, responses: [{ workspaceId: target.workspaceId, result }] })
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(controlSocketPath, resolve));
    try {
      const id = 'new' as SessionId;
      await expect(
        historyLocalSessionViaRustIpc(target, id, { all: true, limit: 1 })
      ).rejects.toThrow('--all cannot be combined');
      await expect(
        historyLocalSessionViaRustIpc(target, id, { all: true, cursor: 'before-2' })
      ).rejects.toThrow('--all cannot be combined');
      for (const badLimit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        await expect(
          historyLocalSessionViaRustIpc(target, id, { limit: badLimit })
        ).rejects.toThrow('positive integer');
      }
      for (const badCursor of ['', '   ']) {
        await expect(
          historyLocalSessionViaRustIpc(target, id, { cursor: badCursor })
        ).rejects.toThrow('Empty history cursor');
      }
      expect(receivedBodies).toHaveLength(0);

      const tail = await historyLocalSessionViaRustIpc(target, id, {});
      expect(receivedBodies[0]).toMatchObject({ limit: 50 });
      expect(receivedBodies[0]).not.toHaveProperty('cursor');
      expect(tail.entries).toHaveLength(50);
      expect(tail).toMatchObject({ total: 52, hasMore: true, nextCursor: 'before-2' });
      const first = await historyLocalSessionViaRustIpc(target, id, {
        limit: 2,
        cursor: tail.nextCursor,
      });
      expect(receivedBodies[1]?.cursor).toBe('before-2');
      expect(first).toMatchObject({ total: 52, hasMore: false });
      expect([...first.entries, ...tail.entries].map((row) => row.index)).toEqual(
        rows.map((row) => row.index)
      );
      const all = await historyLocalSessionViaRustIpc(target, id, { all: true, reverse: true });
      expect(all).toMatchObject({ total: 52, hasMore: false });
      expect(all.entries.map((row) => row.id)).toEqual(rows.map((row) => row.id).reverse());

      const old = 'old' as SessionId;
      const one = await historyLocalSessionViaRustIpc(target, old, { limit: 1 });
      expect(one.hasMore).toBe(true);
      expect(one.total).toBeUndefined();
      expect(one.entries).toMatchObject([{ id: 'row-51', index: 54 }]);
      await expect(historyLocalSessionViaRustIpc(target, old, { all: true })).rejects.toThrow(
        'partial transcript'
      );
      await expect(
        historyLocalSessionViaRustIpc(target, 'old-truncated' as SessionId, { all: true })
      ).rejects.toThrow('partial transcript');
      await expect(
        historyLocalSessionViaRustIpc(target, 'old-omitted' as SessionId, { all: true })
      ).rejects.toThrow('partial transcript');
      await expect(
        historyLocalSessionViaRustIpc(target, 'old-total-only' as SessionId, { all: true })
      ).rejects.toThrow('partial transcript');
      expect(
        (await historyLocalSessionViaRustIpc(target, 'old-total-only' as SessionId, { limit: 10 }))
          .hasMore
      ).toBe(true);
      await expect(
        historyLocalSessionViaRustIpc(target, old, { cursor: 'before-2' })
      ).rejects.toThrow('continue a transcript');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('refuses withWorkspaceManager on local workspace when a live Rust daemon owns the data dir', async () => {
    const dir = makeTempDir();
    const runDir = path.join(dir, 'run');
    fs.mkdirSync(runDir, { recursive: true });
    const ctrlSock = path.join(runDir, 'c.sock');
    const server = http.createServer((_req, res) => res.end());
    await new Promise<void>((resolve) => server.listen(ctrlSock, resolve));
    fs.writeFileSync(
      path.join(runDir, 'daemon.json'),
      JSON.stringify({ pid: process.pid, controlSocketPath: ctrlSock, socketPath: ctrlSock })
    );
    const prevDataDir = process.env.LODY_DATA_DIR;
    process.env.LODY_DATA_DIR = dir;
    try {
      const { withWorkspaceManager } = await import('./command-runtime');
      await expect(
        withWorkspaceManager(
          {
            token: 't',
            userId: 'u',
            userName: 'User',
            userEmail: 'u@example.com',
            machineId: 'm' as never,
            machineName: 'm',
          },
          { id: 'local', name: 'Local', slug: 'local' } as never,
          'test',
          async () => 'should-not-run'
        )
      ).rejects.toThrow(/Rust `lody` binary/i);
    } finally {
      if (prevDataDir === undefined) delete process.env.LODY_DATA_DIR;
      else process.env.LODY_DATA_DIR = prevDataDir;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('leaves the no-Rust-daemon path unchanged when run/daemon.json is absent or stale', async () => {
    const dir = makeTempDir();
    expect(await resolveRustLocalControlTarget('local', { dataDir: dir })).toBeNull();

    const runDir = path.join(dir, 'run');
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(
      path.join(runDir, 'daemon.json'),
      JSON.stringify({
        pid: 999999,
        controlSocketPath: path.join(runDir, 'stale-c.sock'),
        socketPath: path.join(runDir, 'stale-p.sock'),
      })
    );
    expect(await resolveRustLocalControlTarget('local', { dataDir: dir })).toBeNull();
  });

  it('honours LODY_WORKSPACE_ID and never treats missing credentials.json as local in cloud mode', async () => {
    const dir = makeTempDir();
    const runDir = path.join(dir, 'run');
    fs.mkdirSync(runDir, { recursive: true });
    const ctrlSock = path.join(runDir, 'c.sock');
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => server.listen(ctrlSock, resolve));
    fs.writeFileSync(
      path.join(runDir, 'daemon.json'),
      JSON.stringify({ pid: process.pid, controlSocketPath: ctrlSock, socketPath: ctrlSock })
    );

    const prevWsId = process.env.LODY_WORKSPACE_ID;
    const prevPlatform = process.env.LODY_PLATFORM;
    try {
      // Cloud LODY_WORKSPACE_ID with no credentials.json must NOT route to local.
      process.env.LODY_PLATFORM = 'cloud';
      process.env.LODY_WORKSPACE_ID = 'ws-cloud-1';
      expect(await resolveRustLocalControlTarget(undefined, { dataDir: dir })).toBeNull();

      // Cloud platform with no workspace selector and no credentials.json must NOT route to local.
      delete process.env.LODY_WORKSPACE_ID;
      expect(await resolveRustLocalControlTarget(undefined, { dataDir: dir })).toBeNull();

      // Explicit LODY_WORKSPACE_ID=local routes to local even when platform is cloud.
      process.env.LODY_WORKSPACE_ID = 'local';
      const localTarget = await resolveRustLocalControlTarget(undefined, { dataDir: dir });
      expect(localTarget?.workspaceId).toBe('local');
    } finally {
      if (prevWsId === undefined) delete process.env.LODY_WORKSPACE_ID;
      else process.env.LODY_WORKSPACE_ID = prevWsId;
      if (prevPlatform === undefined) delete process.env.LODY_PLATFORM;
      else process.env.LODY_PLATFORM = prevPlatform;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('interrupt reads activeTurnId before chat, skips cancel when idle, cancels prior turnId when busy, and rejects steer', async () => {
    const dir = makeTempDir();
    const ctrlSock = path.join(dir, 'c.sock');
    let activeTurnId: string | undefined;
    let cancelled: Record<string, unknown> | undefined;
    const server = sessionControlServer((request) => {
      const { type, sessionId, userTurnId } = request;
      if (type === 'session/status') {
        return { workspaceId: 'local', sessionId, value: { execution: { activeTurnId } } };
      }
      if (type === 'session/chat') {
        activeTurnId = 'successor';
        return { sessionId, userTurnId };
      }
      if (type === 'session/cancel') {
        cancelled = request;
        return { sessionId, success: true, applied: true };
      }
      return { success: false, error: 'Unexpected request' };
    });
    await new Promise<void>((resolve) => server.listen(ctrlSock, resolve));

    try {
      const target = { controlSocketPath: ctrlSock, workspaceId: 'local', machineId: 'mach-1' };

      const idleRes = await chatLocalSessionViaRustIpc(target, 'sess-1' as SessionId, 'hi', {
        deliveryMode: 'interrupt',
      });
      expect(idleRes.delivery).toBe('dispatched');
      expect(cancelled).toBeUndefined();

      activeTurnId = 'turn-prior-99';
      const busyRes = await chatLocalSessionViaRustIpc(target, 'sess-1' as SessionId, 'urgent', {
        deliveryMode: 'interrupt',
      });
      expect(busyRes.delivery).toBe('interrupt_requested');
      expect(cancelled).toMatchObject({ turnId: 'turn-prior-99', pauseInbox: false });

      await expect(
        chatLocalSessionViaRustIpc(target, 'sess-1' as SessionId, 'steer me', {
          deliveryMode: 'steer',
        })
      ).rejects.toThrow(/steer/i);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('rejects unsupported options naming the option and resolves --local-project by name', async () => {
    expect(() =>
      assertSupportedLocalIpcOptions('session create', [
        ['--attach', true],
        ['--config-option', true],
        ['--repo', false],
      ])
    ).toThrow(/--attach, --config-option/);

    const dir = makeTempDir();
    const ctrlSock = path.join(dir, 'c.sock');
    let createReq: Record<string, unknown> | undefined;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        res.writeHead(200, { 'content-type': 'application/json' });
        if (req.url === '/project-control') {
          res.end(
            JSON.stringify({
              ok: true,
              type: 'local-project/list',
              result: {
                workspaces: [
                  {
                    workspaceId: 'local',
                    workspaceName: 'Local Workspace',
                    projects: [
                      {
                        localProjectId: 'proj-resolved-id',
                        name: 'my-app',
                        rootPath: '/tmp/my-app',
                      },
                    ],
                  },
                ],
              },
            })
          );
          return;
        }
        createReq = body;
        res.end(
          JSON.stringify({
            ok: true,
            responses: [{ type: 'session/create_ack', sessionId: body.sessionId }],
          })
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(ctrlSock, resolve));
    try {
      const target = { controlSocketPath: ctrlSock, workspaceId: 'local', machineId: 'mach-1' };
      await createLocalSessionViaRustIpc(target, 'hello', {
        localProject: 'my-app',
        worktree: true,
        branch: 'main',
        newBranch: 'feat/ipc-new',
      });
      expect(createReq?.project).toEqual({
        localProjectId: 'proj-resolved-id',
        branch: 'main',
        newBranch: 'feat/ipc-new',
        useWorktree: true,
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
