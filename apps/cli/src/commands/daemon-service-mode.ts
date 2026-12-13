import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import { remoteActivationPendingReferences } from '@/lib/e2ee/retained-binding';

/**
 * The mode this profile's daemon service runs in when nobody names one: a
 * service manager launches `daemon-runner` without arguments at login/boot, and
 * `lody daemon start` may be run without flags. Only encrypted machine pairing
 * records a mode, as a list of `account/workspace` references; its absence means
 * the ordinary account daemon. References are routing data, never credentials;
 * each device credential stays in its workspace custody. The list leaves room
 * for one daemon serving several paired workspaces; this version runs exactly
 * one and refuses a longer list rather than dropping entries.
 */
const PAIRED_WORKSPACE_REFERENCE = /^[^/\s\p{Cc}]{1,256}\/[^/\s\p{Cc}]{1,256}$/u;

const DaemonServiceModeSchema = z
  .object({
    version: z.literal(1),
    pairedWorkspaces: z
      .array(z.string().regex(PAIRED_WORKSPACE_REFERENCE))
      .min(1)
      .max(64)
      .refine((references) => new Set(references).size === references.length),
  })
  .strict();

export type DaemonServiceMode = z.infer<typeof DaemonServiceModeSchema>;

export function daemonServiceModePath(): string {
  return path.join(getLodyDataDir(), 'daemon-service.json');
}

/** Null when no mode was recorded; an unreadable record throws instead of guessing a mode. */
export function readDaemonServiceMode(
  filePath: string = daemonServiceModePath()
): DaemonServiceMode | null {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw new Error(`Could not read the daemon service mode (${filePath}): ${String(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  const result = DaemonServiceModeSchema.safeParse(parsed);
  if (!result.success)
    throw new Error(
      `The daemon service mode record is invalid: ${filePath}. Pair this machine again, or delete the file to run the account daemon.`
    );
  if (result.data.pairedWorkspaces.length > 1)
    throw new Error(
      `The daemon service mode record lists ${result.data.pairedWorkspaces.length} encrypted workspaces, but this version of Lody runs one at a time: ${filePath}. Upgrade Lody.`
    );
  return result.data;
}

/**
 * Atomically records that the service runs this encrypted workspace. This
 * version runs one paired workspace, so the new reference replaces the list.
 */
/** Recorded paired workspaces that were approved but have not installed their key.
 * Status display only: an unreadable mode record shows nothing here. */
export function pairedWorkspacesWaitingForKey(
  filePath: string = daemonServiceModePath()
): string[] {
  let mode: DaemonServiceMode | null;
  try {
    mode = readDaemonServiceMode(filePath);
  } catch {
    return [];
  }
  return mode ? remoteActivationPendingReferences(mode.pairedWorkspaces) : [];
}

export function recordPairedWorkspaceService(
  pairedWorkspace: string,
  filePath: string = daemonServiceModePath()
): void {
  const record = DaemonServiceModeSchema.parse({
    version: 1,
    pairedWorkspaces: [pairedWorkspace],
  });
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(record)}\n`, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(temporary, filePath);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

/** Returns the service to the ordinary account daemon (explicit `--auth`). */
export function clearDaemonServiceMode(filePath: string = daemonServiceModePath()): void {
  fs.rmSync(filePath, { force: true });
}

const namesPairedWorkspace = (arg: string) =>
  arg === '--paired-workspace' || arg.startsWith('--paired-workspace=');

/**
 * Adds the recorded encrypted workspace to start arguments that name no mode.
 * Arguments that already name `--paired-workspace` are returned unchanged.
 */
export function applyDaemonServiceMode(
  startArgs: readonly string[],
  mode: DaemonServiceMode | null
): string[] {
  if (!mode || startArgs.some(namesPairedWorkspace)) return [...startArgs];
  return [
    ...startArgs,
    ...mode.pairedWorkspaces.flatMap((reference) => ['--paired-workspace', reference]),
  ];
}

/**
 * Restart reuses a previous run's arguments, which are not an explicit choice:
 * a recorded mode replaces the workspace they named.
 */
export function applyDaemonServiceModeToPreviousArgs(
  previousArgs: readonly string[],
  mode: DaemonServiceMode | null
): string[] {
  if (!mode) return [...previousArgs];
  return applyDaemonServiceMode(withoutPairedWorkspace(previousArgs), mode);
}

/** Drops a previous run's encrypted workspace, e.g. when `--auth` selects the account daemon. */
export function withoutPairedWorkspace(args: readonly string[]): string[] {
  const kept: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (arg === '--paired-workspace') index += 1;
    else if (!namesPairedWorkspace(arg)) kept.push(arg);
  }
  return kept;
}
