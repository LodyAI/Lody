import { toShared } from '@/platform/process-options';
import { isPidAliveSyncLegacy } from '@lody/shared/node/process';
import { randomUUID } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { pathExists } from './profile-storage';

const UsageRecordSchema = z.object({ version: z.literal(1), token: z.uuid() }).strict();
const NativeProofSchema = z
  .object({ nativePid: z.number().int().positive().optional(), nativeExited: z.boolean() })
  .strict();

export type ProfileProcessUsage = (() => Promise<void>) & {
  token: string;
  recordNativePid(pid: number | undefined): void;
  abandonBeforeSpawn(): Promise<void>;
};

const USAGE_FILE_PATTERN = /^[0-9a-f-]{36}\.json$/;

/** A pid owned by another user (EPERM) still counts as running. */
function nativeProcessIsGone(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  return !isPidAliveSyncLegacy(pid, toShared());
}

async function readProof(file: string): Promise<z.infer<typeof NativeProofSchema> | undefined> {
  try {
    return NativeProofSchema.parse(JSON.parse(await readFile(file, 'utf8')));
  } catch {
    return undefined;
  }
}

/** Unknown processes delay deletion only; they never restrict another session's start. */
export async function reconcileProfileProcesses(profileDir: string): Promise<boolean> {
  const directory = path.join(profileDir, 'processes');
  const entries = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  let idle = true;
  for (const entry of entries) {
    if (!USAGE_FILE_PATTERN.test(entry)) continue;
    const recordFile = path.join(directory, entry);
    const proofFile = path.join(directory, entry.replace(/\.json$/, '.native.json'));
    const proof = await readProof(proofFile);
    if (proof?.nativeExited || nativeProcessIsGone(proof?.nativePid)) {
      await rm(recordFile, { force: true });
      await rm(proofFile, { force: true });
    } else {
      idle = false;
    }
  }
  return idle;
}

/**
 * Registers a two-file process lease (`<token>.json` + `<token>.native.json`) before
 * spawning so profile deletion reconciles live PIDs rather than relying on caller cleanup.
 */
export async function registerProfileProcess(
  profileDir: string,
  options: { directNative?: boolean; cleanup?: boolean; errorSubject?: string } = {}
): Promise<ProfileProcessUsage> {
  const subject = options.errorSubject ?? 'account';
  const directory = path.join(profileDir, 'processes');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if ((await lstat(directory)).isSymbolicLink()) {
    throw new Error(`Invalid ${subject} process storage`);
  }
  const token = randomUUID();
  const recordFile = path.join(directory, `${token}.json`);
  const proofFile = path.join(directory, `${token}.native.json`);
  await writeFile(recordFile, JSON.stringify(UsageRecordSchema.parse({ version: 1, token })), {
    flag: 'wx',
    mode: 0o600,
  });

  try {
    if (!options.cleanup && (await pathExists(path.join(profileDir, 'removing.json')))) {
      throw new Error(`This ${subject} was removed; add a new provider`);
    }
    const record = z
      .object({ state: z.enum(['pending', 'ready', 'removed']) })
      .parse(JSON.parse(await readFile(path.join(profileDir, 'profile.json'), 'utf8')));
    if (record.state === 'removed' && !options.cleanup) {
      throw new Error(`This ${subject} was removed; add a new provider`);
    }
    if (record.state !== 'ready' && !options.directNative) {
      throw new Error(`Authenticate this ${subject} before starting a session`);
    }
  } catch (error) {
    await rm(recordFile, { force: true });
    throw error;
  }

  let nativePid: number | undefined;
  const removeOwn = async () => {
    await rm(recordFile, { force: true });
    await rm(proofFile, { force: true });
  };
  const release = async () => {
    const proof = await readProof(proofFile);
    if (
      (options.directNative && nativePid === undefined) ||
      proof?.nativeExited ||
      nativeProcessIsGone(nativePid ?? proof?.nativePid)
    ) {
      await removeOwn();
    }
  };
  release.token = token;
  release.recordNativePid = (pid: number | undefined) => {
    nativePid = pid;
    if (pid === undefined) return;
    const tempProof = `${proofFile}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tempProof, JSON.stringify({ nativePid: pid, nativeExited: false }), {
        flag: 'wx',
        mode: 0o600,
      });
      renameSync(tempProof, proofFile);
    } catch {
      /* Keep the use record when native process ownership cannot be persisted. */
      try {
        rmSync(tempProof, { force: true });
      } catch {
        // Ignore temp cleanup failure.
      }
    }
  };
  release.abandonBeforeSpawn = removeOwn;
  return release;
}
