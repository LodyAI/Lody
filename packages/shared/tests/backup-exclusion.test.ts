import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BACKUP_EXCLUDE_VALUE_HEX,
  createSystemBackupExcluder,
  readBackupExclusionAttribute,
} from '../src/node/backup-exclusion';
import { runCommandTextLegacy } from '../src/node/process';

const tmutil = (args: string[]) =>
  runCommandTextLegacy({ command: '/usr/bin/tmutil', args, timeout: '120 seconds', check: 'exit-0' });

describe('system backup exclusion', () => {
  it.runIf(process.platform === 'darwin')(
    'writes the exact attribute tmutil writes, and Time Machine excludes files created later',
    async () => {
      const ours = await mkdtemp(join(tmpdir(), 'lody-backup-exclusion-'));
      const theirs = await mkdtemp(join(tmpdir(), 'lody-backup-exclusion-tmutil-'));
      try {
        expect(await createSystemBackupExcluder().exclude(ours)).toBe('excluded');
        expect(await readBackupExclusionAttribute(ours)).toBe(BACKUP_EXCLUDE_VALUE_HEX);
        await tmutil(['addexclusion', theirs]);
        expect(await readBackupExclusionAttribute(theirs)).toBe(BACKUP_EXCLUDE_VALUE_HEX);
        await writeFile(join(ours, 'repo.sqlite3-wal'), 'later');
        for (const path of [ours, join(ours, 'repo.sqlite3-wal')])
          expect((await tmutil(['isexcluded', path])).stdout).toContain('[Excluded]');
      } finally {
        await rm(ours, { recursive: true, force: true });
        await rm(theirs, { recursive: true, force: true });
      }
    },
    300_000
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
