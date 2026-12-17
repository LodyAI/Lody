import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acquireLocalCliWorkerLease,
  isLocalCliWorkerAlive,
  type LocalCliWorkerEndpoint,
  type LocalCliWorkerLease,
} from '../src/node/local-cli-worker-lease';

const leases: LocalCliWorkerLease[] = [];
const tempDirs: string[] = [];
const require = createRequire(import.meta.url);

function createEndpoint(): LocalCliWorkerEndpoint {
  if (process.platform === 'win32') {
    return { kind: 'pipe', path: `\\\\.\\pipe\\lody-worker-test-${randomUUID()}` };
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-worker-lease-'));
  tempDirs.push(dir);
  return { kind: 'unix', path: path.join(dir, 'worker.sock') };
}

afterEach(async () => {
  for (const lease of leases.splice(0)) {
    await lease.close();
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('local CLI worker lease', () => {
  it('enforces single-worker OS exclusion and reports alive until closed', async () => {
    const endpoint = createEndpoint();
    expect(await isLocalCliWorkerAlive({ endpoint })).toBe(false);

    const contenders = await Promise.all([
      acquireLocalCliWorkerLease({ endpoint }),
      acquireLocalCliWorkerLease({ endpoint }),
    ]);
    const acquired = contenders.filter((result) => result.status === 'acquired');
    const occupied = contenders.filter((result) => result.status === 'occupied');

    expect(acquired).toHaveLength(1);
    expect(occupied).toHaveLength(1);
    expect(await isLocalCliWorkerAlive({ endpoint })).toBe(true);

    if (acquired[0]?.status !== 'acquired') return;
    await acquired[0].lease.close();
    expect(await isLocalCliWorkerAlive({ endpoint })).toBe(false);

    const next = await acquireLocalCliWorkerLease({ endpoint });
    expect(next.status).toBe('acquired');
    if (next.status === 'acquired') leases.push(next.lease);

    const commonJs = require('../src/node/local-cli-worker-lease.cjs') as Pick<
      typeof import('../src/node/local-cli-worker-lease'),
      'getLocalCliWorkerEndpoint' | 'isLocalCliWorkerAlive'
    >;
    expect(typeof commonJs.getLocalCliWorkerEndpoint).toBe('function');
    expect(await commonJs.isLocalCliWorkerAlive({ endpoint })).toBe(true);
    expect('acquireLocalCliWorkerLease' in commonJs).toBe(false);
  });

  it.runIf(process.platform !== 'win32')(
    'treats a leftover stale unix socket as gone and reclaims it',
    async () => {
      const endpoint = createEndpoint();
      const first = await acquireLocalCliWorkerLease({ endpoint });
      expect(first.status).toBe('acquired');
      if (first.status !== 'acquired') return;
      leases.push(first.lease);

      await first.lease.close();
      const net = await import('node:net');
      const rawServer = net.createServer();
      await new Promise<void>((resolve) => rawServer.listen(endpoint.path, resolve));
      await new Promise<void>((resolve) => rawServer.close(() => resolve()));
      expect(await isLocalCliWorkerAlive({ endpoint })).toBe(false);
    }
  );

  it.runIf(process.platform !== 'win32')(
    'keeps a successor socket bound during lease close alive',
    async () => {
      const net = await import('node:net');
      const endpoint = createEndpoint();
      const first = await acquireLocalCliWorkerLease({ endpoint });
      expect(first.status).toBe('acquired');
      if (first.status !== 'acquired') return;

      const closing = first.lease.close();
      const successor = net.createServer((socket) => socket.destroy());
      successor.listen(endpoint.path);
      await closing;

      expect(fs.existsSync(endpoint.path)).toBe(true);
      expect(await isLocalCliWorkerAlive({ endpoint })).toBe(true);
      await new Promise<void>((resolve) => successor.close(() => resolve()));
    }
  );

  it.runIf(process.platform !== 'win32')(
    'refuses a non-socket file planted at the worker socket path',
    async () => {
      const endpoint = createEndpoint();
      fs.writeFileSync(endpoint.path, 'not-a-socket', 'utf8');

      await expect(isLocalCliWorkerAlive({ endpoint })).rejects.toThrow(
        'local_ipc_socket_path_not_socket'
      );
      await expect(acquireLocalCliWorkerLease({ endpoint })).rejects.toThrow(
        'local_ipc_socket_path_not_socket'
      );
    }
  );

  const listDirEntries = (endpoint: LocalCliWorkerEndpoint) =>
    fs.readdirSync(path.dirname(endpoint.path)).sort();

  it.runIf(process.platform !== 'win32')(
    'returns occupied when the lock owner pid is alive with matching start identity',
    async () => {
      const endpoint = createEndpoint();
      const lockPath = `${endpoint.path}.lock`;
      const existingContent = `${JSON.stringify({ pid: 999_999, start: 'boot-1:100' })}\n`;
      fs.writeFileSync(lockPath, existingContent, { mode: 0o600 });

      const result = await acquireLocalCliWorkerLease(
        { endpoint },
        {
          isPidAlive: (pid) => pid === 999_999,
          readProcessStartIdentity: async (pid) => (pid === 999_999 ? 'boot-1:100' : 'self:1'),
        }
      );

      expect(result).toEqual({ status: 'occupied' });
      expect(fs.readFileSync(lockPath, 'utf8')).toBe(existingContent);
      expect(listDirEntries(endpoint)).toEqual(['worker.sock.lock']);
    }
  );

  it.runIf(process.platform !== 'win32')(
    'breaks the lock and acquires when the pid is alive but start identity changed (PID reuse)',
    async () => {
      const endpoint = createEndpoint();
      const lockPath = `${endpoint.path}.lock`;
      fs.writeFileSync(lockPath, `${JSON.stringify({ pid: 999_999, start: 'old-start' })}\n`, {
        mode: 0o600,
      });

      const result = await acquireLocalCliWorkerLease(
        { endpoint },
        {
          isPidAlive: (pid) => pid === 999_999,
          readProcessStartIdentity: async (pid) => (pid === 999_999 ? 'new-start' : 'self:1'),
        }
      );

      expect(result.status).toBe('acquired');
      if (result.status !== 'acquired') return;
      leases.push(result.lease);
      expect(fs.existsSync(lockPath)).toBe(false);
      expect(listDirEntries(endpoint)).toEqual(['worker.sock']);
      expect(await isLocalCliWorkerAlive({ endpoint })).toBe(true);
    }
  );

  it.runIf(process.platform !== 'win32')(
    'breaks the lock and acquires when the lock owner pid is dead',
    async () => {
      const endpoint = createEndpoint();
      const lockPath = `${endpoint.path}.lock`;
      fs.writeFileSync(lockPath, `${JSON.stringify({ pid: 999_999, start: 'old-start' })}\n`, {
        mode: 0o600,
      });

      const result = await acquireLocalCliWorkerLease(
        { endpoint },
        {
          isPidAlive: () => false,
          readProcessStartIdentity: async () => 'self:1',
        }
      );

      expect(result.status).toBe('acquired');
      if (result.status !== 'acquired') return;
      leases.push(result.lease);
      expect(fs.existsSync(lockPath)).toBe(false);
      expect(listDirEntries(endpoint)).toEqual(['worker.sock']);
    }
  );

  it.runIf(process.platform !== 'win32')(
    'treats empty or unparseable lock content as alive while fresh, and stale past 30s mtime',
    async () => {
      for (const rawContent of ['', '{not-json']) {
        const endpoint = createEndpoint();
        const lockPath = `${endpoint.path}.lock`;
        fs.writeFileSync(lockPath, rawContent, { mode: 0o600 });
        const mtimeMs = fs.statSync(lockPath).mtimeMs;

        const fresh = await acquireLocalCliWorkerLease(
          { endpoint },
          {
            isPidAlive: () => false,
            readProcessStartIdentity: async () => 'self:1',
            now: () => mtimeMs + 29_000,
          }
        );
        expect(fresh).toEqual({ status: 'occupied' });
        expect(fs.readFileSync(lockPath, 'utf8')).toBe(rawContent);
        expect(listDirEntries(endpoint)).toEqual(['worker.sock.lock']);

        const past = new Date(Date.now() - 31_000);
        fs.utimesSync(lockPath, past, past);
        const stale = await acquireLocalCliWorkerLease(
          { endpoint },
          {
            isPidAlive: () => false,
            readProcessStartIdentity: async () => 'self:1',
          }
        );
        expect(stale.status).toBe('acquired');
        if (stale.status !== 'acquired') return;
        leases.push(stale.lease);
        expect(fs.existsSync(lockPath)).toBe(false);
        expect(listDirEntries(endpoint)).toEqual(['worker.sock']);
      }
    }
  );

  it.runIf(process.platform !== 'win32')(
    'treats an alive pid without verifiable identity as alive while fresh, and stale past 30s mtime',
    async () => {
      const endpoint = createEndpoint();
      const lockPath = `${endpoint.path}.lock`;
      const content = `${JSON.stringify({ pid: 999_999, start: null })}\n`;
      fs.writeFileSync(lockPath, content, { mode: 0o600 });
      const mtimeMs = fs.statSync(lockPath).mtimeMs;

      const fresh = await acquireLocalCliWorkerLease(
        { endpoint },
        {
          isPidAlive: (pid) => pid === 999_999,
          readProcessStartIdentity: async () => null,
          now: () => mtimeMs + 5_000,
        }
      );
      expect(fresh).toEqual({ status: 'occupied' });
      expect(fs.readFileSync(lockPath, 'utf8')).toBe(content);

      const past = new Date(Date.now() - 31_000);
      fs.utimesSync(lockPath, past, past);
      const stale = await acquireLocalCliWorkerLease(
        { endpoint },
        {
          isPidAlive: (pid) => pid === 999_999,
          readProcessStartIdentity: async () => null,
        }
      );
      expect(stale.status).toBe('acquired');
      if (stale.status !== 'acquired') return;
      leases.push(stale.lease);
      expect(fs.existsSync(lockPath)).toBe(false);
      expect(listDirEntries(endpoint)).toEqual(['worker.sock']);
    }
  );

  it.runIf(process.platform !== 'win32')(
    'restores the replacement lock and returns occupied when grave content changed before rename',
    async () => {
      const endpoint = createEndpoint();
      const lockPath = `${endpoint.path}.lock`;
      const staleContent = `${JSON.stringify({ pid: 999_999, start: 'stale' })}\n`;
      const replacementContent = `${JSON.stringify({ pid: 888_888, start: 'contender' })}\n`;
      fs.writeFileSync(lockPath, staleContent, { mode: 0o600 });

      const result = await acquireLocalCliWorkerLease(
        { endpoint },
        {
          isPidAlive: (pid) => {
            if (pid === 999_999) {
              const tmp = `${lockPath}.contender.tmp`;
              fs.writeFileSync(tmp, replacementContent, { mode: 0o600 });
              fs.renameSync(tmp, lockPath);
            }
            return false;
          },
          readProcessStartIdentity: async () => 'self:1',
        }
      );

      expect(result).toEqual({ status: 'occupied' });
      expect(fs.readFileSync(lockPath, 'utf8')).toBe(replacementContent);
      expect(listDirEntries(endpoint)).toEqual(['worker.sock.lock']);
    }
  );
});
