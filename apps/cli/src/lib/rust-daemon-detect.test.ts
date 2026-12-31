import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { detectRunningRustDaemon, requestRustDaemonShutdown } from './rust-daemon-detect';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-rust-detect-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('detectRunningRustDaemon', () => {
  it('detects a live lody-app-server from run/app-server.json', async () => {
    const dir = makeTempDir();
    const runDir = path.join(dir, 'run');
    fs.mkdirSync(runDir, { recursive: true });
    const sockPath = path.join(runDir, 'app.sock');
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    try {
      fs.writeFileSync(
        path.join(runDir, 'app-server.json'),
        JSON.stringify({ pid: process.pid, endpoint: `unix://${sockPath}` })
      );
      const detected = await detectRunningRustDaemon({ dataDir: dir, skipTsHostCheck: true });
      expect(detected).toMatchObject({
        kind: 'app-server',
        pid: process.pid,
        ipcPath: sockPath,
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('recognises a Rust daemon that holds the Host lease, but not a TypeScript Host', async () => {
    const dir = makeTempDir();
    const runDir = path.join(dir, 'run');
    fs.mkdirSync(runDir, { recursive: true });
    const controlSocketPath = path.join(runDir, 'c.sock');
    const control = net.createServer((socket) => socket.end());
    await new Promise<void>((resolve) => control.listen(controlSocketPath, resolve));
    fs.writeFileSync(
      path.join(runDir, 'daemon.json'),
      JSON.stringify({ pid: process.pid, controlSocketPath })
    );
    let runtime: 'rust' | undefined = 'rust';
    const host = net.createServer((socket) =>
      socket.end(
        `${JSON.stringify({ version: 1, instanceId: 'host-1', pid: process.pid, mode: 'daemon', startedAtMs: 1, runtime })}\n`
      )
    );
    await new Promise<void>((resolve) => host.listen(0, '127.0.0.1', resolve));
    vi.stubEnv('LODY_E2E', '1');
    vi.stubEnv('LODY_E2E_LOCAL_CLI_HOST_PORT', String((host.address() as net.AddressInfo).port));
    try {
      expect(await detectRunningRustDaemon({ dataDir: dir })).toMatchObject({ kind: 'standalone' });
      runtime = undefined;
      expect(await detectRunningRustDaemon({ dataDir: dir })).toBeNull();
    } finally {
      vi.unstubAllEnvs();
      await new Promise<void>((resolve) => host.close(() => resolve()));
      await new Promise<void>((resolve) => control.close(() => resolve()));
    }
  });

  it('ignores stale app-server.json and daemon.json left behind after a crash', async () => {
    const dir = makeTempDir();
    const runDir = path.join(dir, 'run');
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(
      path.join(runDir, 'app-server.json'),
      JSON.stringify({ pid: 999999, endpoint: `unix://${path.join(runDir, 'dead-app.sock')}` })
    );
    fs.writeFileSync(
      path.join(runDir, 'daemon.json'),
      JSON.stringify({
        pid: 999998,
        controlSocketPath: path.join(runDir, 'dead-c.sock'),
        socketPath: path.join(runDir, 'dead-p.sock'),
        token: 'stale-tok',
      })
    );
    const detected = await detectRunningRustDaemon({ dataDir: dir, skipTsHostCheck: true });
    expect(detected).toBeNull();
  });

  it('detects a live standalone Rust daemon and stops it via /daemon-shutdown', async () => {
    const dir = makeTempDir();
    const runDir = path.join(dir, 'run');
    fs.mkdirSync(runDir, { recursive: true });
    const ctrlSock = path.join(runDir, 'c.sock');
    let receivedToken: string | undefined;
    let receivedPath: string | undefined;

    const server = http.createServer((req, res) => {
      receivedPath = req.url;
      receivedToken = req.headers['x-lody-local-token'] as string | undefined;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      // Simulate daemon exiting cleanly after accepting shutdown.
      setTimeout(() => {
        server.close();
      }, 20);
    });
    await new Promise<void>((resolve) => server.listen(ctrlSock, resolve));

    fs.writeFileSync(
      path.join(runDir, 'daemon.json'),
      JSON.stringify({
        pid: process.pid,
        controlSocketPath: ctrlSock,
        socketPath: path.join(runDir, 'p.sock'),
        token: 'secret-tok',
        version: '0.121.0',
      })
    );

    const detected = await detectRunningRustDaemon({ dataDir: dir, skipTsHostCheck: true });
    expect(detected?.kind).toBe('standalone');
    if (detected?.kind !== 'standalone') return;

    const stopResult = await requestRustDaemonShutdown(detected, {
      timeoutMs: 3000,
      pollIntervalMs: 25,
    });
    expect(stopResult).toEqual({ status: 'stopped' });
    expect(receivedPath).toBe('/daemon-shutdown');
    expect(receivedToken).toBe('secret-tok');
  });

  it('refuses machine restore-id while a live Rust app-server owns the data dir', async () => {
    const dir = makeTempDir();
    const runDir = path.join(dir, 'run');
    fs.mkdirSync(runDir, { recursive: true });
    const sockPath = path.join(runDir, 'app.sock');
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    const prevDataDir = process.env.LODY_DATA_DIR;
    process.env.LODY_DATA_DIR = dir;
    try {
      fs.writeFileSync(
        path.join(runDir, 'app-server.json'),
        JSON.stringify({ pid: process.pid, endpoint: `unix://${sockPath}` })
      );
      const { restoreLocalMachineId } = await import('./machine-identity-restore');
      await expect(restoreLocalMachineId('mach-new-id')).rejects.toThrow(
        /desktop app's Rust engine/i
      );
    } finally {
      if (prevDataDir === undefined) delete process.env.LODY_DATA_DIR;
      else process.env.LODY_DATA_DIR = prevDataDir;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('refuses daemon restart without sending /daemon-shutdown to a standalone Rust daemon', async () => {
    const dir = makeTempDir();
    const runDir = path.join(dir, 'run');
    fs.mkdirSync(runDir, { recursive: true });
    const ctrlSock = path.join(runDir, 'c.sock');

    let shutdownRequests = 0;
    const server = http.createServer((req, res) => {
      if (req.url === '/daemon-shutdown') shutdownRequests += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => server.listen(ctrlSock, resolve));

    fs.writeFileSync(
      path.join(runDir, 'daemon.json'),
      JSON.stringify({
        pid: process.pid,
        controlSocketPath: ctrlSock,
        socketPath: path.join(runDir, 'p.sock'),
        token: 'secret-tok',
        version: '0.121.0',
      })
    );

    const prevDataDir = process.env.LODY_DATA_DIR;
    process.env.LODY_DATA_DIR = dir;
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`EXIT:${code ?? 0}`);
    }) as never);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { daemonCommand } = await import('@/commands/daemon');
      await expect(daemonCommand.parseAsync(['restart'], { from: 'user' })).rejects.toThrow(
        'EXIT:1'
      );
      expect(shutdownRequests).toBe(0);
      expect(errSpy.mock.calls.flat().join(' ')).toMatch(/Rust `lody` binary/i);
    } finally {
      exitSpy.mockRestore();
      errSpy.mockRestore();
      logSpy.mockRestore();
      if (prevDataDir === undefined) delete process.env.LODY_DATA_DIR;
      else process.env.LODY_DATA_DIR = prevDataDir;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
