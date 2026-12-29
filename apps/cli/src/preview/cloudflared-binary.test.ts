import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensureCloudflaredBinary } from './cloudflared-binary';
import notices from './cloudflared-notices.generated.json';

vi.mock('./cloudflared-manifest.json', async () => {
  const { createHash } = await import('node:crypto');
  const bytes = Buffer.from('synthetic cloudflared');
  return {
    default: {
      version: 'fixture',
      source: 'https://upstream.test',
      artifacts: {
        'linux-x64': {
          fileName: 'cloudflared-linux-amd64',
          size: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'),
          archive: false,
        },
      },
    },
  };
});

vi.mock('./cloudflared-notices.generated.json', () => ({
  default: {
    version: 'fixture',
    source: 'https://upstream.test',
    goVersions: ['go-fixture', 'go-fixture-next'],
    files: [
      { name: 'cloudflared/LICENSE', content: 'Synthetic upstream license\n' },
      { name: 'dependency/NOTICE', content: 'Synthetic dependency notice\n' },
    ],
  },
}));

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true });
});

async function opts() {
  const rootDir = await mkdtemp(join(tmpdir(), 'lody-cloudflared-test-'));
  dirs.push(rootDir);
  return {
    rootDir,
    platform: 'linux-x64',
    runtimeBaseUrl: 'https://artifacts.test',
    signal: new AbortController().signal,
  };
}
const noFetch = async () => {
  throw new Error('Must not download');
};

describe('managed cloudflared binary', () => {
  it.each(['version', 'source'] as const)('rejects bundled notice %s mismatch', async (field) => {
    const config = await opts();
    const orig = notices[field];
    try {
      notices[field] = 'another-release';
      await expect(ensureCloudflaredBinary(config)).rejects.toThrow(
        'Bundled cloudflared notices do not match'
      );
      expect(await readdir(config.rootDir)).toEqual([]);
    } finally {
      notices[field] = orig;
    }
  });

  it('installs verified bytes atomically, reuses cache, and rejects corrupt cache', async () => {
    const config = await opts();
    const cmd = await ensureCloudflaredBinary({
      ...config,
      fetch: async (url) => {
        expect(String(url)).toBe(
          'https://artifacts.test/api/runtimes/cloudflared/fixture/linux-x64/cloudflared-linux-amd64'
        );
        return new Response('synthetic cloudflared');
      },
    });
    expect(await readFile(cmd, 'utf8')).toBe('synthetic cloudflared');
    expect((await stat(cmd)).mode & 0o777).toBe(0o700);
    expect(await readFile(join(dirname(cmd), 'THIRD_PARTY_NOTICES.txt'), 'utf8')).toBe(
      'cloudflared fixture\nSource: https://upstream.test\nRelease toolchains: go-fixture, go-fixture-next\n\n' +
        '===== cloudflared/LICENSE =====\nSynthetic upstream license\n\n===== dependency/NOTICE =====\nSynthetic dependency notice\n'
    );
    expect(await ensureCloudflaredBinary({ ...config, fetch: noFetch })).toBe(cmd);
    await writeFile(cmd, 'corrupt cache');
    await expect(ensureCloudflaredBinary(config)).rejects.toThrow(
      'Cached cloudflared integrity check failed'
    );
  });

  it.each(['missing', 'modified'] as const)(
    'rejects installed runtime with %s notices without redownloading',
    async (state) => {
      const config = await opts();
      const cmd = await ensureCloudflaredBinary({
        ...config,
        fetch: async () => new Response('synthetic cloudflared'),
      });
      const file = join(dirname(cmd), 'THIRD_PARTY_NOTICES.txt');
      await (state === 'missing' ? rm(file) : writeFile(file, 'incomplete notices'));
      await expect(ensureCloudflaredBinary({ ...config, fetch: noFetch })).rejects.toThrow(
        'Cached cloudflared notices'
      );
      expect(await readFile(cmd, 'utf8')).toBe('synthetic cloudflared');
    }
  );

  it.each(['synthetic cloudflareX', 'too long to match the pinned artifact size'])(
    'rejects corrupt bytes and cleans scratch: %s',
    async (body) => {
      const config = await opts();
      await expect(
        ensureCloudflaredBinary({ ...config, fetch: async () => new Response(body) })
      ).rejects.toThrow(/cloudflared (download|integrity)/);
      expect(await readdir(join(config.rootDir, 'fixture'))).toEqual([]);
    }
  );

  it('aborts a stalled response, cancels stream, and cleans scratch', async () => {
    const config = await opts();
    const ac = new AbortController();
    const started = Promise.withResolvers<void>();
    let cancelled = false;
    const result = ensureCloudflaredBinary({
      ...config,
      signal: ac.signal,
      fetch: async () =>
        new Response(
          new ReadableStream({
            pull: () => started.resolve(),
            cancel: () => void (cancelled = true),
          })
        ),
    });
    const rejected = expect(result).rejects.toThrow();
    await started.promise;
    ac.abort(new Error('cancel download'));
    await rejected;
    expect(cancelled).toBe(true);
    expect(await readdir(join(config.rootDir, 'fixture'))).toEqual([]);
  });
});
