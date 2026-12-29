import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { retireSorbetAcpService } from './sorbet-service-retire';

function writeRegistration(dataDirectory: string, registration: unknown): void {
  writeFileSync(join(dataDirectory, 'acp-service.json'), JSON.stringify(registration), 'utf8');
}

function validRegistration(port: number): Record<string, unknown> {
  return {
    protocolVersion: 2,
    version: '1.0.0',
    host: '127.0.0.1',
    port,
    token: 'test-token-that-is-long-enough-32chars',
    pid: process.pid,
    configuration: {},
  };
}

describe('retireSorbetAcpService', () => {
  let dataDirectory: string;
  let server: Server | undefined;
  const sockets = new Set<Socket>();

  beforeEach(() => {
    dataDirectory = mkdtempSync(join(tmpdir(), 'lody-acp-retire-test-'));
  });

  afterEach(async () => {
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    await new Promise<void>((resolve) => {
      if (!server) {
        resolve();
        return;
      }
      server.close(() => resolve());
      server = undefined;
    });
    rmSync(dataDirectory, { recursive: true, force: true });
  });

  async function startFakeService(
    onControlLine: (line: string, socket: Socket) => void
  ): Promise<number> {
    server = createServer((socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.setEncoding('utf8');
      let buffer = '';
      socket.on('data', (chunk) => {
        buffer += chunk;
        const newline = buffer.indexOf('\n');
        if (newline === -1) return;
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        onControlLine(line, socket);
      });
    });
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(0, '127.0.0.1', () => resolve());
    });
    return (server.address() as AddressInfo).port;
  }

  it('sends the retire control line with the registration token and resolves on ok ack', async () => {
    const received: string[] = [];
    const port = await startFakeService((line, socket) => {
      received.push(line);
      socket.end('{"ok":true}\n');
    });
    writeRegistration(dataDirectory, validRegistration(port));

    const result = await retireSorbetAcpService({ dataDirectory });

    expect(result).toBe(true);
    expect(received).toHaveLength(1);
    const control = JSON.parse(received[0]!);
    expect(control).toEqual({
      token: 'test-token-that-is-long-enough-32chars',
      _daemonControl: 'retire',
    });
  });

  it('resolves false when the service never acknowledges within the budget', async () => {
    const port = await startFakeService(() => {
      // Silent service: accepts the control line but never replies.
    });
    writeRegistration(dataDirectory, validRegistration(port));

    const started = Date.now();
    const result = await retireSorbetAcpService({ dataDirectory, budgetMs: 200 });

    expect(result).toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('resolves false on a negative ack', async () => {
    const port = await startFakeService((_line, socket) => {
      socket.end('{"ok":false,"error":"nope"}\n');
    });
    writeRegistration(dataDirectory, validRegistration(port));

    expect(await retireSorbetAcpService({ dataDirectory })).toBe(false);
  });

  it('resolves false when no registration file exists', async () => {
    expect(await retireSorbetAcpService({ dataDirectory })).toBe(false);
  });

  it('resolves false for a malformed registration file', async () => {
    writeFileSync(join(dataDirectory, 'acp-service.json'), 'not json', 'utf8');
    expect(await retireSorbetAcpService({ dataDirectory })).toBe(false);
  });

  it('resolves false when the registered port refuses connections', async () => {
    const port = await startFakeService(() => {});
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
    writeRegistration(dataDirectory, validRegistration(port));

    expect(await retireSorbetAcpService({ dataDirectory })).toBe(false);
  });

  it('resolves false for a registration with a short token', async () => {
    const port = await startFakeService(() => {});
    writeRegistration(dataDirectory, { ...validRegistration(port), token: 'short' });

    expect(await retireSorbetAcpService({ dataDirectory })).toBe(false);
  });

  it('rejects registrations pointing at non-loopback hosts', async () => {
    const port = await startFakeService(() => {});
    writeRegistration(dataDirectory, { ...validRegistration(port), host: '192.0.2.10' });

    expect(await retireSorbetAcpService({ dataDirectory })).toBe(false);
  });
});
