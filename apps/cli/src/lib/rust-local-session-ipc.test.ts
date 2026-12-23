import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { SessionId } from '@lody/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  archiveLocalSessionViaRustIpc,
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

describe('rust-local-session-ipc', () => {
  it('routes local workspace session list/create/chat/status/history/cancel/archive over /session-control', async () => {
    const dir = makeTempDir();
    const runDir = path.join(dir, 'run');
    fs.mkdirSync(runDir, { recursive: true });
    const ctrlSock = path.join(runDir, 'c.sock');
    const probeSock = path.join(runDir, 'p.sock');

    const receivedTypes: string[] = [];
    const ctrlServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        const reqType = String(body.type ?? '');
        receivedTypes.push(reqType);
        res.writeHead(200, { 'content-type': 'application/json' });
        if (reqType === 'session/list') {
          res.end(
            JSON.stringify({
              ok: true,
              responses: [
                {
                  type: 'session/list_response',
                  workspaceId: 'local',
                  result: {
                    items: [
                      {
                        id: 'sess-1',
                        title: 'Rust session',
                        machineId: 'mach-1',
                        archived: false,
                        executionState: 'idle',
                        createdAt: '2026-12-23T00:00:00.000Z',
                      },
                    ],
                  },
                },
              ],
            })
          );
          return;
        }
        if (reqType === 'session/status') {
          res.end(
            JSON.stringify({
              ok: true,
              responses: [
                {
                  type: 'session/status_response',
                  workspaceId: 'local',
                  sessionId: body.sessionId,
                  value: {
                    summary: {
                      machineId: 'mach-1',
                      archived: false,
                      executionState: 'busy',
                      live: { status: 'running' },
                    },
                    execution: { activeAssistantTurnId: 'turn-active' },
                  },
                },
              ],
            })
          );
          return;
        }
        if (reqType === 'session/cli-history') {
          res.end(
            JSON.stringify({
              ok: true,
              responses: [
                {
                  type: 'session/cli-history_response',
                  workspaceId: 'local',
                  result: {
                    total: 2,
                    hasMore: false,
                    items: [
                      { id: 'u1', role: 'user', text: 'hi', timestamp: '2026-12-23T00:00:00Z' },
                      {
                        id: 'a1',
                        role: 'assistant',
                        text: 'hello',
                        timestamp: '2026-12-23T00:00:01Z',
                      },
                    ],
                  },
                },
              ],
            })
          );
          return;
        }
        if (reqType === 'session/cancel') {
          res.end(
            JSON.stringify({
              ok: true,
              responses: [
                { type: 'session/cancel_response', sessionId: body.sessionId, applied: true },
              ],
            })
          );
          return;
        }
        if (reqType === 'session/archive') {
          res.end(
            JSON.stringify({
              ok: true,
              responses: [
                { type: 'session/archive_response', sessionId: body.sessionId, success: true },
              ],
            })
          );
          return;
        }
        res.end(
          JSON.stringify({ ok: true, responses: [{ type: `${reqType}_ack`, success: true }] })
        );
      });
    });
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
      expect(chatted.ok).toBe(true);

      const status = await statusLocalSessionViaRustIpc(target, 'sess-1' as SessionId);
      expect(status.liveStatus.state).toBe('running');
      expect(status.activeTurn?.assistantTurnId).toBe('turn-active');

      const history = await historyLocalSessionViaRustIpc(target, 'sess-1' as SessionId, {
        reverse: true,
      });
      expect(history.entries.map((e) => e.id)).toEqual(['a1', 'u1']);

      const cancelled = await cancelLocalSessionViaRustIpc(target, 'sess-1' as SessionId, {});
      expect(cancelled.ok).toBe(true);
      expect(cancelled.response).toBeDefined();

      const archived = await archiveLocalSessionViaRustIpc(target, 'sess-1' as SessionId);
      expect(archived).toEqual({ ok: true, sessionId: 'sess-1', archivedChildSessionIds: [] });

      expect(receivedTypes).toEqual([
        'session/list',
        'session/create',
        'session/chat',
        'session/status',
        'session/cli-history',
        'session/cancel',
        'session/archive',
      ]);
    } finally {
      await new Promise<void>((resolve) => ctrlServer.close(() => resolve()));
      await new Promise<void>((resolve) => probeServer.close(() => resolve()));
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
});
