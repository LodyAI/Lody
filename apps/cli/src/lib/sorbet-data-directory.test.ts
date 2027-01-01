import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getSorbetDataDirectory } from './sorbet-data-directory';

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
});
