import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { pipeline } from 'node:stream/promises';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import { fileLocksLegacy } from '@/utils/file-lock';
import { getCliHttpFetch, type CliFetch } from '@/utils/http-transport';

export type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
};

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}

export async function sha256File(path: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, signal ? { signal } : undefined))
    hash.update(chunk);
  return hash.digest('hex');
}

export async function ensureManagedRuntime(o: {
  name: string;
  version: string;
  installDir: string;
  binaryName: string;
  urlPath: string;
  runtimeBaseUrl: string;
  size: number;
  sha256: string;
  noticesText: string;
  timeoutMs: number;
  lockTimeoutMs: number;
  signal: AbortSignal;
  rootDir?: string;
  lockKey?: string;
  fetch?: CliFetch;
  strictNotices?: boolean;
  verifyInstalled: (binaryPath: string, installDir: string) => Promise<void>;
  install: (scratchDir: string, downloadedFile: string, signal: AbortSignal) => Promise<string>;
}): Promise<string> {
  const baseRoot = o.rootDir ?? join(getLodyDataDir(), 'runtimes', o.name);
  const root = join(baseRoot, o.version);
  return fileLocksLegacy.withLock(
    o.lockKey ?? `${o.name}-${o.version}`,
    async () => {
      o.signal.throwIfAborted();
      const installed = join(root, o.installDir);
      const binary = join(installed, o.binaryName);
      const noticePath = join(installed, 'THIRD_PARTY_NOTICES.txt');
      try {
        await o.verifyInstalled(binary, installed);
        const cur = await readFile(noticePath, 'utf8').catch((e: unknown) =>
          e instanceof Error && 'code' in e && e.code === 'ENOENT' ? null : Promise.reject(e)
        );
        if (cur !== o.noticesText) {
          if (o.strictNotices)
            throw new Error(
              `Cached ${o.name} notices do not match the bundled release; remove its versioned cache and retry`
            );
          await writeFile(noticePath, o.noticesText, { mode: 0o600 });
        }
        return binary;
      } catch (e) {
        if (!(e instanceof Error && 'code' in e && e.code === 'ENOENT')) throw e;
      }
      await mkdir(root, { recursive: true });
      const scratch = await mkdtemp(join(root, 'download-'));
      try {
        const url = new URL(o.urlPath, o.runtimeBaseUrl);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
          throw new Error('Invalid runtime artifact channel.');
        const dlSignal = AbortSignal.any([o.signal, AbortSignal.timeout(o.timeoutMs)]);
        const res = await (o.fetch ?? getCliHttpFetch())(url, { signal: dlSignal });
        if (!res.ok || !res.body)
          throw new Error(`${o.name} download failed (HTTP ${res.status}).`);
        let bytes = 0;
        const hash = createHash('sha256');
        const file = join(scratch, 'download.bin');
        await pipeline(
          Readable.fromWeb(res.body as NodeReadableStream<Uint8Array>),
          new Transform({
            transform(chunk: Buffer, _enc, done) {
              if ((bytes += chunk.length) > o.size)
                return done(new Error(`${o.name} download exceeds pinned size.`));
              hash.update(chunk);
              done(null, chunk);
            },
          }),
          createWriteStream(file, { flags: 'wx', mode: 0o600 }),
          { signal: dlSignal }
        );
        if (bytes !== o.size || hash.digest('hex') !== o.sha256)
          throw new Error(`${o.name} integrity check failed.`);
        dlSignal.throwIfAborted();
        const staged = await o.install(scratch, file, dlSignal);
        await writeFile(join(staged, 'THIRD_PARTY_NOTICES.txt'), o.noticesText, { mode: 0o600 });
        await rename(staged, installed);
        return binary;
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    },
    { locksDir: join(baseRoot, 'locks'), timeout: o.lockTimeoutMs, signal: o.signal }
  );
}
