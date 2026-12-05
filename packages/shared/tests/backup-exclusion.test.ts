import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createSystemBackupExcluder } from '../src/node/backup-exclusion';
import { runCommandTextLegacy } from '../src/node/process';

describe('system backup exclusion', () => {
  it.runIf(process.platform === 'darwin')(
    'excludes a directory from Time Machine without privileges, including files created in it later',
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'lody-backup-exclusion-'));
      try {
        expect(await createSystemBackupExcluder().exclude(directory)).toBe('excluded');
        await writeFile(join(directory, 'repo.sqlite3-wal'), 'later');
        for (const path of [directory, join(directory, 'repo.sqlite3-wal')]) {
          const { stdout } = await runCommandTextLegacy({
            command: '/usr/bin/tmutil',
            args: ['isexcluded', path],
            check: 'exit-0',
          });
          expect(stdout).toContain('[Excluded]');
        }
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  );

  it.runIf(process.platform !== 'darwin')(
    'reports that the platform has no system-wide backup exclusion',
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'lody-backup-exclusion-'));
      try {
        expect(await createSystemBackupExcluder().exclude(directory)).toBe('unsupported');
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  );
});
