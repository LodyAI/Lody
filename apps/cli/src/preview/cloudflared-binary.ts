import { createReadStream } from 'node:fs';
import { chmod, lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import * as tar from 'tar';
import type { CliFetch } from '@/utils/http-transport';
import { ensureManagedRuntime, sha256File } from '@/utils/managed-runtime';
import manifest from './cloudflared-manifest.json';
import notices from './cloudflared-notices.generated.json';

type Art = { fileName: string; sha256: string; size: number; archive: boolean };
export const CLOUDFLARED_MANIFEST: {
  version: string;
  source: string;
  artifacts: Record<string, Art>;
} = manifest;

/** Uses the public runtime channel, HTTP proxy configuration, profile root and file lock. */
export async function ensureCloudflaredBinary(o: {
  runtimeBaseUrl: string;
  signal: AbortSignal;
  platform?: string;
  rootDir?: string;
  fetch?: CliFetch;
}): Promise<string> {
  const plat = o.platform ?? `${process.platform}-${process.arch}`;
  const art = CLOUDFLARED_MANIFEST.artifacts[plat];
  if (!art) throw new Error(`Quick Tunnel is not supported on ${plat}`);
  const { version, source } = CLOUDFLARED_MANIFEST;
  if (notices.version !== version || notices.source !== source)
    throw new Error('Bundled cloudflared notices do not match the pinned release');
  const ch = new URL(o.runtimeBaseUrl);
  if (!['https:', 'http:'].includes(ch.protocol) || ch.username || ch.password)
    throw new Error('Invalid runtime artifact channel');
  const binaryName = plat.startsWith('win32-') ? 'cloudflared.exe' : 'cloudflared';
  const hdr = `cloudflared ${version}\nSource: ${notices.source}\nRelease toolchains: ${notices.goVersions.join(', ')}\n`;
  const parts = notices.files.map((f) => `===== ${f.name} =====\n${f.content}`);
  const noticesText = [hdr, ...parts].join('\n');
  const filter = (n: string, e: { type?: string; size?: number }) =>
    n === 'cloudflared' && e.type === 'File' && (e.size ?? Infinity) <= 128 * 1024 * 1024;
  return ensureManagedRuntime({
    ...o,
    name: 'cloudflared',
    version,
    installDir: plat,
    binaryName,
    urlPath: `/api/runtimes/cloudflared/${version}/${plat}/${art.fileName}`,
    size: art.size,
    sha256: art.sha256,
    noticesText,
    timeoutMs: 300_000,
    lockTimeoutMs: 300_000,
    lockKey: `cloudflared-${version}-${plat}`,
    strictNotices: true,
    verifyInstalled: async (bin, dir) => {
      await lstat(dir);
      try {
        const r = JSON.parse(await readFile(join(dir, 'complete.json'), 'utf8'));
        const ok = r?.version === version && r?.archiveSha256 === art.sha256;
        if (
          ok &&
          typeof r?.executableSha256 === 'string' &&
          (await sha256File(bin, o.signal)) === r.executableSha256
        )
          return;
      } catch {}
      throw new Error(
        'Cached cloudflared integrity check failed; remove its versioned cache and retry'
      );
    },
    install: async (scratch, file, signal) => {
      const staged = join(scratch, 'unpacked');
      const bin = join(staged, binaryName);
      await mkdir(staged);
      if (art.archive) {
        const x = tar.x({ cwd: staged, strict: true, filter });
        await pipeline(createReadStream(file), x, { signal });
      } else await rename(file, bin);
      if (!(await lstat(bin)).isFile()) throw new Error('cloudflared artifact missing executable');
      await chmod(bin, 0o700);
      const executableSha256 = await sha256File(bin, signal);
      const meta = JSON.stringify({ version, archiveSha256: art.sha256, executableSha256 });
      await writeFile(join(staged, 'complete.json'), meta, { mode: 0o600 });
      return staged;
    },
  });
}
