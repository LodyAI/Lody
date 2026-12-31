import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { cacheFilePath, loadCache, saveCache, statWithWal } from './cache';
import { parseOptions } from './options';
import { scanYear } from './scan';

const settled = new Date(Date.now() - 10_000);

function writeClaudeSession(
  homeDir: string,
  project: string,
  name: string,
  prompts: string[],
  mtime = settled
): string {
  const dir = join(homeDir, '.claude', 'projects', project);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${name}.jsonl`);
  const lines = prompts.map((text, index) =>
    JSON.stringify({
      uuid: `${project}-${name}-${index}`,
      sessionId: name,
      type: 'user',
      timestamp: `2026-06-0${Math.min(9, index + 1)}T10:00:00.000Z`,
      message: { role: 'user', content: text },
    })
  );
  writeFileSync(file, `${lines.join('\n')}\n`);
  utimesSync(file, mtime, mtime);
  return file;
}

function withTempDirs(fn: (homeDir: string, cacheDir: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'suiyin-cache-'));
  const homeDir = join(root, 'home');
  const cacheDir = join(root, 'cache');
  mkdirSync(homeDir, { recursive: true });
  return fn(homeDir, cacheDir).finally(() => rmSync(root, { recursive: true, force: true }));
}

test('incremental cache reuses unchanged folders, updates modified ones, and prunes deleted ones', async () => {
  await withTempDirs(async (homeDir, cacheDir) => {
    const fileA = writeClaudeSession(homeDir, 'proj-a', 's1', ['继续', '修一下']);
    writeClaudeSession(homeDir, 'proj-b', 's1', ['看看日志']);
    const cacheFile = cacheFilePath(cacheDir, 2026, 'UTC');

    // Cold scan populates both folders.
    const first = await scanYear({
      year: 2026,
      timeZone: 'UTC',
      providers: ['claude'],
      homeDir,
      cacheDir,
    });
    assert.equal(first.tally.prompts, 3);
    const cached1 = loadCache(cacheFile, 2026, 'UTC');
    assert.equal(cached1.size, 2);

    // Inject a recognizable marker in proj-b's cached tally to prove warm hit actually reads cache instead of rescanning.
    const keyB = [...cached1.keys()].find((key) => key.includes('proj-b'))!;
    const keyA = [...cached1.keys()].find((key) => key.includes('proj-a'))!;
    const entryB = cached1.get(keyB)!;
    entryB.tally.typedChars += 12345;
    saveCache(cacheFile, 2026, 'UTC', cached1);

    // Warm scan hits both entries (proj-b returns cached marker).
    const warm = await scanYear({
      year: 2026,
      timeZone: 'UTC',
      providers: ['claude'],
      homeDir,
      cacheDir,
    });
    assert.equal(warm.tally.prompts, 3);
    assert.equal(warm.tally.typedChars, first.tally.typedChars + 12345);

    // Modify only proj-a: proj-a re-reads, proj-b stays on cache hit.
    writeClaudeSession(
      homeDir,
      'proj-a',
      's1',
      ['继续', '修一下', '再来一次'],
      new Date(Date.now() - 5_000)
    );
    const partial = await scanYear({
      year: 2026,
      timeZone: 'UTC',
      providers: ['claude'],
      homeDir,
      cacheDir,
    });
    assert.equal(partial.tally.prompts, 4);
    assert.equal(partial.tally.typedChars, first.tally.typedChars + '再来一次'.length + 12345);
    assert.ok(loadCache(cacheFile, 2026, 'UTC').has(keyA));

    // Delete proj-a: pruned from both result and cache.
    rmSync(fileA);
    const pruned = await scanYear({
      year: 2026,
      timeZone: 'UTC',
      providers: ['claude'],
      homeDir,
      cacheDir,
    });
    assert.equal(pruned.tally.prompts, 1);
    const afterPrune = loadCache(cacheFile, 2026, 'UTC');
    assert.equal(afterPrune.has(keyA), false);
    assert.equal(afterPrune.has(keyB), true);
  });
});

test('cache preserves other providers when scoped, handles corruption, skips unsettled files, and honors cache: false', async () => {
  await withTempDirs(async (homeDir, cacheDir) => {
    const cacheFile = cacheFilePath(cacheDir, 2026, 'UTC');
    writeClaudeSession(homeDir, 'proj-a', 's1', ['你好']);

    // Corrupt cache falls back cleanly and rewrites valid entries.
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(cacheFile, '{broken json');
    const recovered = await scanYear({
      year: 2026,
      timeZone: 'UTC',
      providers: ['claude'],
      homeDir,
      cacheDir,
    });
    assert.equal(recovered.tally.prompts, 1);
    assert.equal(loadCache(cacheFile, 2026, 'UTC').size, 1);

    // Seed another provider's entry and confirm a claude-only scan does not prune it.
    const seeded = loadCache(cacheFile, 2026, 'UTC');
    seeded.set('codex:/fake/session.jsonl', {
      fingerprint: 'keep',
      tally: structuredClone(recovered.tally),
    });
    saveCache(cacheFile, 2026, 'UTC', seeded);
    await scanYear({ year: 2026, timeZone: 'UTC', providers: ['claude'], homeDir, cacheDir });
    assert.equal(loadCache(cacheFile, 2026, 'UTC').has('codex:/fake/session.jsonl'), true);

    // A just-modified file (mtime = now) is counted but not cached.
    writeClaudeSession(homeDir, 'proj-live', 's1', ['刚发的'], new Date());
    const live = await scanYear({
      year: 2026,
      timeZone: 'UTC',
      providers: ['claude'],
      homeDir,
      cacheDir,
    });
    assert.equal(live.tally.prompts, 2);
    assert.equal(
      [...loadCache(cacheFile, 2026, 'UTC').keys()].some((key) => key.includes('proj-live')),
      false
    );

    // cache: false bypasses cache read/write completely.
    const beforeRaw = readFileSync(cacheFile, 'utf8');
    const noCacheDir = join(cacheDir, 'unused');
    const uncached = await scanYear({
      year: 2026,
      timeZone: 'UTC',
      providers: ['claude'],
      homeDir,
      cache: false,
      cacheDir: noCacheDir,
    });
    assert.equal(uncached.tally.prompts, 2);
    assert.equal(loadCache(cacheFilePath(noCacheDir, 2026, 'UTC'), 2026, 'UTC').size, 0);
    assert.equal(readFileSync(cacheFile, 'utf8'), beforeRaw);
  });
});

test('statWithWal tracks SQLite -wal changes and parseOptions handles --no-cache', () => {
  const dir = mkdtempSync(join(tmpdir(), 'suiyin-wal-'));
  try {
    const db = join(dir, 'sessions.sqlite');
    writeFileSync(db, 'db');
    const before = statWithWal(db, true)!;
    assert.equal(before.wal, '');
    writeFileSync(`${db}-wal`, 'wal-content');
    const after = statWithWal(db, true)!;
    assert.match(after.wal, /^\|wal:11:/);
    assert.equal(statWithWal(join(dir, 'missing.sqlite'), true), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(parseOptions([]).cache, true);
  assert.equal(parseOptions(['--no-cache']).cache, false);
});
