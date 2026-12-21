import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startCloudflaredProcess, type CloudflaredProcess } from './cloudflared-process';

type NativeInfo = {
  pid: number;
  ownerPid: number;
  config: string;
  secret?: string;
  electron?: string;
};
const banner = {
  js: "import { createRequire as __r } from 'node:module'; const require = __r(import.meta.url);",
};

describe.skipIf(process.platform === 'win32')('cloudflared lifecycle IPC', () => {
  let root: string;
  let binary: string;
  let workerPath: string;
  let parentPath: string;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'lody-cloudflared-process-test-'));
    binary = join(root, 'native-fixture');
    workerPath = join(root, 'cloudflared-worker.mjs');
    parentPath = join(root, 'parent.mjs');
    const opts = {
      bundle: true,
      platform: 'node' as const,
      format: 'esm' as const,
      target: 'node22',
      banner,
    };
    await build({
      entryPoints: [fileURLToPath(new URL('./cloudflared-worker.ts', import.meta.url))],
      outfile: workerPath,
      ...opts,
    });
    await build({
      stdin: {
        contents: `import { startCloudflaredProcess } from './cloudflared-process';
          const [binary, workerPath, proxyOrigin] = process.argv.slice(2);
          const child = await startCloudflaredProcess({ binary, workerPath, proxyOrigin, signal: new AbortController().signal });
          process.send({ type: 'ready', origin: child.origin });
          process.on('message', async () => { await child.stop(); process.disconnect(); });`,
        resolveDir: fileURLToPath(new URL('.', import.meta.url)),
        loader: 'ts',
      },
      outfile: parentPath,
      ...opts,
    });
    await writeFile(
      binary,
      `#!${process.execPath}
      const net = require('node:net');
      const args = process.argv.slice(2);
      const proxy = new URL(args[args.indexOf('--url') + 1]);
      const sock = net.connect(Number(proxy.port), proxy.hostname);
      sock.on('connect', () => sock.write(JSON.stringify({
        pid: process.pid, ownerPid: process.ppid, config: args[args.indexOf('--config') + 1],
        secret: process.env.LODY_AUTH_TOKEN, electron: process.env.ELECTRON_RUN_AS_NODE,
      }) + '\\n'));
      sock.setEncoding('utf8').on('data', (cmd) => {
        if (cmd.trim() === 'origin') {
          console.error(JSON.stringify({ level: 'error', message: 'edge https://secret.test/?token=secret unavailable' }));
          console.error(JSON.stringify({ message: '| https://fixture-quick.trycloudflare.com |' }));
        }
        if (cmd.trim() === 'register') console.error(JSON.stringify({ message: 'Registered tunnel connection' }));
        if (cmd.trim() === 'crash') process.exit(7);
      });
      process.on('SIGTERM', () => process.exit(0));`,
      { mode: 0o700 }
    );
  });

  afterAll(async () => rm(root, { recursive: true }));

  async function fixture() {
    const server = createServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    let socket: Socket | undefined;
    const connected = once(server, 'connection').then(async ([conn]: [Socket]) => {
      socket = conn;
      let buf = '';
      for await (const c of conn.iterator({ destroyOnReturn: false })) {
        if ((buf += String(c)).includes('\n')) break;
      }
      conn.resume();
      return { socket: conn, info: JSON.parse(buf) as NativeInfo };
    });
    return {
      proxyOrigin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      connected,
      close: async () => {
        socket?.destroy();
        await new Promise<void>((r, j) => server.close((e) => (e ? j(e) : r())));
      },
    };
  }

  async function withWorker(
    fn: (ctx: {
      ac: AbortController;
      pending: Promise<CloudflaredProcess>;
      connected: Promise<{ socket: Socket; info: NativeInfo }>;
    }) => Promise<void>,
    env?: NodeJS.ProcessEnv
  ) {
    const local = await fixture();
    const ac = new AbortController();
    const pending = startCloudflaredProcess({
      binary,
      workerPath,
      proxyOrigin: local.proxyOrigin,
      signal: ac.signal,
      env,
    });
    try {
      await fn({ ac, pending, connected: local.connected });
    } finally {
      ac.abort();
      await Promise.allSettled([pending.then((c) => c.stop())]);
      await local.close();
    }
  }

  const exists = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      if (err instanceof Error && 'code' in err && err.code === 'ESRCH') return false;
      throw err;
    }
  };

  it('stops through IPC, waits for native exit, strips child env, and removes config', async () => {
    await withWorker(
      async ({ pending, connected }) => {
        const { socket, info } = await connected;
        expect(info.secret).toBeUndefined();
        expect(info.electron).toBeUndefined();
        expect(await readFile(info.config, 'utf8')).toBe('{}\n');
        socket.write('origin\n');
        const child = await pending;
        expect(child.origin).toBe('https://fixture-quick.trycloudflare.com');
        socket.write('register\n');
        await expect(child.registered).resolves.toBeUndefined();
        await child.stop();
        await child.stop();
        expect(await child.closed).toBeNull();
        expect(exists(info.pid)).toBe(false);
        expect(exists(info.ownerPid)).toBe(false);
        await expect(access(info.config)).rejects.toThrow();
      },
      { LODY_AUTH_TOKEN: 'do-not-inherit', ELECTRON_RUN_AS_NODE: '1' }
    );
  });

  it.each(['creating', 'active'] as const)(
    'reaps native child after SIGKILL (%s)',
    async (phase) => {
      const local = await fixture();
      let parent: ChildProcess | undefined;
      let info: NativeInfo | undefined;
      try {
        parent = spawn(process.execPath, [parentPath, binary, workerPath, local.proxyOrigin], {
          stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        });
        const exited = once(parent, 'exit');
        const ready = once(parent, 'message');
        const conn = await local.connected;
        info = conn.info;
        const nativeClosed = once(conn.socket, 'close');
        if (phase === 'active') {
          conn.socket.write('origin\n');
          expect((await ready)[0]).toEqual({
            type: 'ready',
            origin: 'https://fixture-quick.trycloudflare.com',
          });
        }
        parent.kill('SIGKILL');
        await Promise.all([exited, nativeClosed]);
        await expect.poll(() => exists(info!.ownerPid)).toBe(false);
        expect(exists(info.pid)).toBe(false);
        await expect(access(info.config)).rejects.toThrow();
        const probe = createConnection(Number(new URL(local.proxyOrigin).port), '127.0.0.1');
        await once(probe, 'connect');
        probe.destroy();
      } finally {
        if (parent && parent.exitCode === null && parent.signalCode === null) {
          const exited = once(parent, 'exit');
          parent.kill('SIGKILL');
          await exited;
        }
        if (info && exists(info.pid)) process.kill(info.pid, 'SIGKILL');
        if (info && exists(info.ownerPid)) process.kill(info.ownerPid, 'SIGTERM');
        await local.close();
      }
    }
  );

  it('surfaces native crash with redacted error, pending cancel, and config cleanup failure', async () => {
    await withWorker(async ({ pending, connected }) => {
      const { socket, info } = await connected;
      socket.write('origin\n');
      const child = await pending;
      const regErr = child.registered.catch((e: unknown) => e);
      socket.write('crash\n');
      const closed = await child.closed;
      expect(closed?.message).toContain('cloudflared exited (7): edge [url] unavailable');
      expect(closed?.message).not.toContain('secret');
      expect(((await regErr) as Error).message).toContain('cloudflared exited (7)');
      expect(exists(info.ownerPid)).toBe(false);
      await expect(access(info.config)).rejects.toThrow();
    });
    await withWorker(async ({ ac, pending, connected }) => {
      const rejected = expect(pending).rejects.toThrow('cancelled allocation');
      const { info } = await connected;
      ac.abort(new Error('cancelled allocation'));
      await rejected;
      expect(exists(info.pid)).toBe(false);
      expect(exists(info.ownerPid)).toBe(false);
      await expect(access(info.config)).rejects.toThrow();
    });
    await withWorker(async ({ pending, connected }) => {
      const { socket, info } = await connected;
      socket.write('origin\n');
      const child = await pending;
      await rm(dirname(info.config), { recursive: true });
      await expect(child.stop()).rejects.toThrow('ENOENT');
      expect((await child.closed)?.stage).toBe('stop');
      expect(exists(info.pid)).toBe(false);
    });
  });

  it('keeps ELECTRON_RUN_AS_NODE in worker without secrets/NODE_OPTIONS and fails absent binary/worker', async () => {
    const entry = join(root, 'env-worker.mjs');
    const envFile = join(root, 'worker-env.json');
    await writeFile(
      entry,
      `import { writeFileSync } from 'node:fs';
       writeFileSync(${JSON.stringify(envFile)}, JSON.stringify({ electron: process.env.ELECTRON_RUN_AS_NODE, auth: process.env.LODY_AUTH_TOKEN, supervisor: process.env.LODY_SUPERVISOR_TOKEN, nodeOptions: process.env.NODE_OPTIONS }));
       process.send({ type: 'origin', origin: 'https://fixture-quick.trycloudflare.com' });
       process.on('message', () => process.disconnect());`
    );
    const child = await startCloudflaredProcess({
      binary,
      workerPath: entry,
      proxyOrigin: 'http://127.0.0.1:5173',
      signal: new AbortController().signal,
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        LODY_AUTH_TOKEN: 'priv',
        LODY_SUPERVISOR_TOKEN: 'priv',
        NODE_OPTIONS: '--require=/bad',
      },
    });
    try {
      expect(JSON.parse(await readFile(envFile, 'utf8'))).toEqual({ electron: '1' });
    } finally {
      await child.stop();
    }
    const signal = new AbortController().signal;
    const base = { proxyOrigin: 'http://127.0.0.1:5173', signal };
    await expect(
      startCloudflaredProcess({ ...base, binary: join(root, 'absent'), workerPath })
    ).rejects.toThrow('cloudflared could not be started');
    await expect(
      startCloudflaredProcess({ ...base, binary, workerPath: join(root, 'absent.mjs') })
    ).rejects.toThrow('cloudflared lifecycle worker exited (1)');
  });
});
