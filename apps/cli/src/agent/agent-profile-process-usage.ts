import { toShared } from '@/platform/process-options';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isPidAliveSyncLegacy } from '@lody/shared/node/process';

import type { ResolvedAgentProfile } from './agent-profile-store';

const ProcessRecordSchema = z
  .object({
    version: z.literal(1),
    token: z.uuid(),
    pid: z.number().int().positive().optional(),
  })
  .strict();

export type AgentProfileProcessUsage = (() => Promise<void>) & {
  token: string;
  recordNativePid(pid: number | undefined): void;
  abandonBeforeSpawn(): Promise<void>;
};

const PROCESS_RECORD_PATTERN = /^[0-9a-f-]{36}\.json$/;

async function readProcessRecord(
  file: string
): Promise<z.infer<typeof ProcessRecordSchema> | undefined> {
  try {
    return ProcessRecordSchema.parse(JSON.parse(await readFile(file, 'utf8')));
  } catch {
    return undefined;
  }
}

/** Unknown or unrecorded processes delay deletion only until confirmed exited. */
export async function reconcileAgentProfileProcesses(profileDir: string): Promise<boolean> {
  const directory = path.join(profileDir, 'processes');
  const entries = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  let idle = true;
  for (const entry of entries) {
    if (!PROCESS_RECORD_PATTERN.test(entry)) continue;
    const recordFile = path.join(directory, entry);
    const record = await readProcessRecord(recordFile);
    if (!record) {
      await rm(recordFile, { force: true });
      continue;
    }
    if (record.pid !== undefined && !isPidAliveSyncLegacy(record.pid, toShared())) {
      await rm(recordFile, { force: true });
    } else {
      idle = false;
    }
  }
  return idle;
}

export async function hasActiveAgentProfileProcesses(profileDir: string): Promise<boolean> {
  return !(await reconcileAgentProfileProcesses(profileDir));
}

export async function waitForAgentProfileProcesses(
  profileDir: string,
  timeoutMs = 0,
  pollIntervalMs = 50
): Promise<boolean> {
  if (await reconcileAgentProfileProcesses(profileDir)) return true;
  if (timeoutMs <= 0) return false;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollIntervalMs, remaining)));
    if (await reconcileAgentProfileProcesses(profileDir)) return true;
  }
  return await reconcileAgentProfileProcesses(profileDir);
}

/** Register before checking profile state/tombstone so deletion and spawn synchronize cleanly. */
export async function registerAgentProfileProcess(
  profile: ResolvedAgentProfile,
  options: { directNative?: boolean; cleanup?: boolean } = {}
): Promise<AgentProfileProcessUsage> {
  const directory = path.join(profile.profileDir, 'processes');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if ((await lstat(directory)).isSymbolicLink()) {
    throw new Error('Invalid agent profile process storage');
  }
  const token = randomUUID();
  const recordFile = path.join(directory, `${token}.json`);
  await writeFile(recordFile, JSON.stringify(ProcessRecordSchema.parse({ version: 1, token })), {
    flag: 'wx',
    mode: 0o600,
  });

  try {
    const removingExists = await lstat(path.join(profile.profileDir, 'removing.json')).then(
      () => true,
      () => false
    );
    if (removingExists && !options.cleanup) {
      throw new Error('This agent account was removed; add a new provider');
    }
    const record = z
      .object({ state: z.enum(['pending', 'ready', 'removed']) })
      .parse(JSON.parse(await readFile(path.join(profile.profileDir, 'profile.json'), 'utf8')));
    if (record.state === 'removed' && !options.cleanup) {
      throw new Error('This agent account was removed; add a new provider');
    }
    if (record.state !== 'ready' && !options.directNative) {
      throw new Error('Authenticate this agent account before starting a session');
    }
  } catch (error) {
    await rm(recordFile, { force: true });
    throw error;
  }

  let released = false;
  const removeOwn = async () => {
    if (released) return;
    released = true;
    await rm(recordFile, { force: true });
  };

  const release = async () => {
    await removeOwn();
  };
  release.token = token;
  release.recordNativePid = (pid: number | undefined) => {
    if (pid === undefined || released) return;
    try {
      writeFileSync(recordFile, JSON.stringify({ version: 1, token, pid }), {
        mode: 0o600,
      });
    } catch {
      /* Keep existing record when pid cannot be persisted. */
    }
  };
  release.abandonBeforeSpawn = removeOwn;
  return release;
}
