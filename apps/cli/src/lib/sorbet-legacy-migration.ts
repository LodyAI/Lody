/*
 * MIGRATION: remove this file and its call in LodyFleet.start in the next release.
 *
 * Earlier Lody builds kept Sorbet state in `<LodyDataDir>/sorbet`. Sorbet now owns
 * the location (`SORBET_DATA_DIR` or `~/.sorbet`), so move an existing legacy store
 * into Sorbet's directory once. Never overwrite a user-level store that already has
 * content; Sorbet owns the files, so Lody only moves the directory as a whole.
 */
import { cp, lstat, mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import { getSorbetDataDirectory } from './sorbet-data-directory';
import { retireSorbetAcpService } from './sorbet-service-retire';

async function targetState(target: string): Promise<'missing' | 'empty' | 'occupied'> {
  try {
    const info = await stat(target);
    if (!info.isDirectory()) return 'occupied';
    return (await readdir(target)).length === 0 ? 'empty' : 'occupied';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
}

/** Returns true only when this call moved the legacy store into Sorbet's directory. */
export async function migrateLegacySorbetDataDirectory(): Promise<boolean> {
  const legacy = resolve(join(getLodyDataDir(), 'sorbet'));
  const target = getSorbetDataDirectory();
  if (legacy === target) return false;
  try {
    if (!(await lstat(legacy)).isDirectory()) return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  if ((await targetState(target)) === 'occupied') return false;

  // The old shared service may still hold the moved store's files; retire it
  // first within the same bounded best-effort path as daemon shutdown.
  await retireSorbetAcpService({ dataDirectory: legacy }).catch(() => false);

  await mkdir(dirname(target), { recursive: true });
  await rm(target, { recursive: true, force: true });
  try {
    await rename(legacy, target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
  }

  // Cross-device move: copy beside the target, publish it atomically, then
  // remove the legacy store only after the copy is complete.
  const staging = `${target}.migrating-${process.pid}`;
  await rm(staging, { recursive: true, force: true });
  try {
    await cp(legacy, staging, { recursive: true, preserveTimestamps: true });
    await rename(staging, target);
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  await rm(legacy, { recursive: true, force: true });
  return true;
}
