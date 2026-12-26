import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { markWorktreeArtifactsCleaned } from '../src/session/worktree/worktree-artifact-cleaner';
import {
  heldFilesDir,
  needsSetupRerun,
  rerunWorktreeSetup,
} from '../src/session/worktree/worktree-local-files';

describe('rerunWorktreeSetup', () => {
  let testDir: string;
  let root: string;
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
  const file = (relative: string) => path.join(root, relative);
  const read = (relative: string) => fs.readFileSync(file(relative), 'utf8');
  const copiesTemplate = async () => fs.writeFileSync(file('.env'), 'example');
  /** Versions of a path that lost, oldest first. */
  const setAside = (relative: string) =>
    fs
      .readdirSync(path.dirname(heldFilesDir(root)))
      .filter((name) => name.includes('.replaced-'))
      .sort()
      .map((name) => path.join(path.dirname(heldFilesDir(root)), name, relative))
      .filter((candidate) => fs.existsSync(candidate))
      .map((candidate) => fs.readFileSync(candidate, 'utf8'));

  beforeEach(async () => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-local-files-'));
    root = path.join(testDir, 'worktrees', 'session');
    fs.mkdirSync(root, { recursive: true });
    git('init', '-q');
    fs.writeFileSync(file('.git/info/exclude'), '.env\n.data/\nnode_modules/\n');
    fs.writeFileSync(file('.env'), 'mine');
    fs.mkdirSync(file('.data'));
    fs.writeFileSync(file('.data/dev.db'), 'mine');
    await markWorktreeArtifactsCleaned(root);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('keeps local files over a failing script and runs again once for every caller', async () => {
    const failing = rerunWorktreeSetup(root, async () => {
      await copiesTemplate();
      throw new Error('install failed');
    });
    await expect(failing).rejects.toThrow('install failed');
    expect(read('.env')).toBe('mine');
    expect(needsSetupRerun(root)).toBe(true);

    let runs = 0;
    const run = async () => {
      runs += 1;
      await copiesTemplate();
    };
    await Promise.all([rerunWorktreeSetup(root, run), rerunWorktreeSetup(root, run)]);
    expect(runs).toBe(1);
    expect(read('.env')).toBe('mine');
    expect(needsSetupRerun(root)).toBe(false);
    expect(fs.existsSync(heldFilesDir(root))).toBe(false);
  });

  it('handles a repository whose file list exceeds the default command output limit', async () => {
    const blob = execFileSync('git', ['-C', root, 'hash-object', '-w', '--stdin'], { input: '' });
    const entries = Array.from(
      { length: 8_000 },
      (_, index) => `100644 ${String(blob).trim()}\t${'nested/'.repeat(12)}file-${index}\n`
    ).join('');
    expect(entries.length).toBeGreaterThan(1024 * 1024);
    execFileSync('git', ['-C', root, 'update-index', '--index-info'], { input: entries });

    await rerunWorktreeSetup(root, copiesTemplate);
    expect(read('.env')).toBe('mine');
  });

  it('resumes a run a restart cut short, keeping what was written since', async () => {
    fs.mkdirSync(heldFilesDir(root), { recursive: true });
    fs.renameSync(file('.env'), path.join(heldFilesDir(root), '.env'));
    fs.writeFileSync(file('.env'), 'corrected');

    expect(await rerunWorktreeSetup(root, copiesTemplate)).toEqual(['.env', '.env']);
    expect(read('.env')).toBe('mine');
    expect(setAside('.env')).toEqual(['corrected', 'example']);
  });

  it('keeps a file first written after a restart cut setup short', async () => {
    fs.rmSync(file('.env'));
    fs.mkdirSync(heldFilesDir(root), { recursive: true });
    fs.writeFileSync(file('.env'), 'filled in');

    await rerunWorktreeSetup(root, copiesTemplate);
    expect(read('.env')).toBe('filled in');
  });

  it('never lets setup write through a link out of the worktree', async () => {
    const shared = path.join(testDir, 'shared.env');
    fs.writeFileSync(shared, 'shared');
    fs.rmSync(file('.env'));
    fs.symlinkSync(shared, file('.env'));

    await rerunWorktreeSetup(root, copiesTemplate);
    expect(fs.readFileSync(shared, 'utf8')).toBe('shared');
    expect(fs.readlinkSync(file('.env'))).toBe(shared);
  });

  it('leaves tracked files and databases in use alone', async () => {
    await rerunWorktreeSetup(root, async () => {
      git('add', '-f', '.env');
      fs.writeFileSync(file('.env'), 'tracked');
      fs.writeFileSync(file('.data/dev.db'), 'migrated');
      fs.writeFileSync(file('.data/dev.db-wal'), 'open');
    });
    expect([read('.env'), read('.data/dev.db')]).toEqual(['tracked', 'migrated']);
    expect([...setAside('.env'), ...setAside('.data/dev.db')]).toEqual(['mine', 'mine']);
  });

  it('retries files that could not be put back, without leaving partial ones', async () => {
    const cp = fs.promises.cp.bind(fs.promises);
    const failing = vi
      .spyOn(fs.promises, 'cp')
      .mockImplementation(async (source, target, options) => {
        if (!String(source).startsWith(heldFilesDir(root)))
          return await cp(source, target, options);
        fs.writeFileSync(target, 'mi');
        throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
      });
    const removesEnv = async () => fs.rmSync(file('.env'));
    await expect(rerunWorktreeSetup(root, removesEnv)).rejects.toThrow('no space left');
    expect(fs.existsSync(file('.env'))).toBe(false);
    failing.mockRestore();

    await rerunWorktreeSetup(root, async () => {});
    expect(read('.env')).toBe('mine');
  });
});
