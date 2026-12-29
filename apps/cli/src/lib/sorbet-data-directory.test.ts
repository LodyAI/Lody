import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getSorbetDataDirectory } from './sorbet-data-directory';
import { migrateLegacySorbetDataDirectory } from './sorbet-legacy-migration';

describe('Sorbet data directory', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(os.tmpdir(), 'lody-sorbet-dir-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  it("resolves Sorbet's declared environment override or ~/.sorbet, never the Lody data directory", () => {
    vi.stubEnv('LODY_DATA_DIR', join(root, 'lody'));
    vi.stubEnv('SORBET_DATA_DIR', join(root, 'custom-sorbet'));
    expect(getSorbetDataDirectory()).toBe(join(root, 'custom-sorbet'));

    vi.stubEnv('SORBET_DATA_DIR', undefined);
    vi.spyOn(os, 'homedir').mockReturnValue(join(root, 'home'));
    expect(getSorbetDataDirectory()).toBe(join(root, 'home', '.sorbet'));
  });

  it("moves an existing legacy Lody store into Sorbet's directory as one tree", async () => {
    const lody = join(root, 'lody');
    const target = join(root, 'home', '.sorbet');
    vi.stubEnv('LODY_DATA_DIR', lody);
    vi.stubEnv('SORBET_DATA_DIR', target);
    await mkdir(join(lody, 'sorbet', 'units'), { recursive: true });
    await writeFile(join(lody, 'sorbet', 'providers.json'), '{"providers":[]}');
    await writeFile(join(lody, 'sorbet', 'units', 'session'), 'unit-data');

    await expect(migrateLegacySorbetDataDirectory()).resolves.toBe(true);

    await expect(stat(join(lody, 'sorbet'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(join(target, 'providers.json'), 'utf8')).resolves.toBe(
      '{"providers":[]}'
    );
    await expect(readFile(join(target, 'units', 'session'), 'utf8')).resolves.toBe('unit-data');
  });

  it('migrates into ~/.sorbet when SORBET_DATA_DIR is unset', async () => {
    const lody = join(root, 'lody');
    const home = join(root, 'home');
    vi.stubEnv('LODY_DATA_DIR', lody);
    vi.stubEnv('SORBET_DATA_DIR', undefined);
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    await mkdir(join(lody, 'sorbet'), { recursive: true });
    await writeFile(join(lody, 'sorbet', 'credentials.json'), '{"v":1}');

    await expect(migrateLegacySorbetDataDirectory()).resolves.toBe(true);

    await expect(readFile(join(home, '.sorbet', 'credentials.json'), 'utf8')).resolves.toBe(
      '{"v":1}'
    );
  });

  it('never replaces a user-level Sorbet store that already has content', async () => {
    const lody = join(root, 'lody');
    const target = join(root, 'sorbet');
    vi.stubEnv('LODY_DATA_DIR', lody);
    vi.stubEnv('SORBET_DATA_DIR', target);
    await mkdir(join(lody, 'sorbet'), { recursive: true });
    await writeFile(join(lody, 'sorbet', 'providers.json'), 'legacy');
    await mkdir(target, { recursive: true });
    await writeFile(join(target, 'providers.json'), 'user');

    await expect(migrateLegacySorbetDataDirectory()).resolves.toBe(false);

    await expect(readFile(join(lody, 'sorbet', 'providers.json'), 'utf8')).resolves.toBe('legacy');
    await expect(readFile(join(target, 'providers.json'), 'utf8')).resolves.toBe('user');
  });

  it('replaces an empty Sorbet directory and does nothing without a legacy store', async () => {
    const lody = join(root, 'lody');
    const target = join(root, 'sorbet');
    vi.stubEnv('LODY_DATA_DIR', lody);
    vi.stubEnv('SORBET_DATA_DIR', target);
    await mkdir(target, { recursive: true });
    await expect(migrateLegacySorbetDataDirectory()).resolves.toBe(false);
    expect((await stat(target)).isDirectory()).toBe(true);

    await mkdir(join(lody, 'sorbet'), { recursive: true });
    await writeFile(join(lody, 'sorbet', 'credentials.json'), 'legacy');
    await expect(migrateLegacySorbetDataDirectory()).resolves.toBe(true);
    await expect(readFile(join(target, 'credentials.json'), 'utf8')).resolves.toBe('legacy');
  });
});
