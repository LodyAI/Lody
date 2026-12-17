import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { AutostartRemoval } from '@/commands/daemon-autostart';
import type { CommandShimRemoval } from './command-shim';
import { readCredentialsFile } from './credentials-file';
import { DEFAULT_RUNTIME_ARTIFACTS_BASE_URL } from '@lody/platform';

export type UninstallOptions = {
  purge?: boolean;
  yes?: boolean;
  removeFromAccount?: boolean;
  keepAccount?: boolean;
};

export type UninstallHost = { pid: number; mode: string; instanceId: string };

export type DeregistrationResult =
  | { status: 'removed'; detail: string }
  | { status: 'failed'; message: string };

const REMOVE_IN_APP =
  'Remove it in the Lody app: Settings → Machines → select this machine → Delete, and revoke its credentials there.';

/**
 * The backend accepts only the machine's own sign-in key. A manually created key
 * (`lody_token_`), a workspace service key (`lody_svc_`) or a Cloud Machine sign-in is
 * always refused, so uninstall does not offer account removal for them.
 */
function keyThatCannotRemoveItself(token: string, userId: string): string | null {
  if (token.startsWith('lody_token_')) return 'a manually created API key';
  if (token.startsWith('lody_svc_')) return 'a workspace service key';
  if (userId.startsWith('svc_ws_')) return 'a Cloud Machine key';
  return null;
}

/**
 * Production Convex hides a thrown `Unauthorized` as "Server Error"; a refused key is the
 * expected reason there. Rate limits arrive as structured `ConvexError` data.
 */
export function describeDeregistrationFailure(error: unknown): string {
  const data: unknown =
    typeof error === 'object' && error !== null && 'data' in error ? error.data : undefined;
  if (typeof data === 'object' && data !== null && 'code' in data && data.code === 'rate_limited') {
    const seconds =
      'retryAfterSeconds' in data && typeof data.retryAfterSeconds === 'number'
        ? Math.max(1, Math.ceil(data.retryAfterSeconds))
        : null;
    return `Lody is limiting machine removals right now${seconds === null ? '' : `; try again in ${seconds} s`}. This machine's sign-in was still removed locally, so finish in the app. ${REMOVE_IN_APP}`;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/\bUnauthorized\b|\bServer Error\b/.test(message))
    return "Lody no longer accepts this machine's credentials (already revoked in the app?). Remove it in Settings → Machines if it is still listed.";
  return `Could not reach Lody (${message}); this machine is still listed in your Lody account. ${REMOVE_IN_APP}`;
}

export type WorktreeState = { dirty: boolean | null; unpushedCommits: number | null };

export type UninstallPorts = {
  platform: NodeJS.Platform;
  home: string;
  dataDir: string;
  product: 'cloud' | 'local';
  /** Both stdin and stdout are terminals; otherwise nothing is asked. */
  interactive: boolean;
  print: (text: string) => void;
  /** Yes/no question whose default (empty answer) is No. */
  confirm: (question: string) => Promise<boolean>;
  ask: (question: string) => Promise<string>;
  inspectHost: () => Promise<UninstallHost | null>;
  /** This profile's daemon PID record identifies the Host, so its control channel can stop it. */
  ownsDaemon: (host: UninstallHost) => boolean;
  stopDaemon: () => Promise<void>;
  describeAutostart: () => string;
  removeAutostart: () => Promise<AutostartRemoval>;
  removeShim: (windowsPathAdded: boolean) => Promise<CommandShimRemoval>;
  persistMachineId: (machineId: string) => void;
  deregister: (credential: { token: string; machineId: string }) => Promise<DeregistrationResult>;
  inspectWorktree: (directory: string) => Promise<WorktreeState>;
  /**
   * Remove the managed program directory. Windows cannot delete the executable this command
   * runs from, so its adapter hands the directory to a process that waits for this one to exit.
   */
  removeProgram: (directory: string) => Promise<'removed' | 'after-exit'>;
};

export class UninstallStoppedError extends Error {
  override name = 'UninstallStoppedError';
}

const ShimReceiptSchema = z.object({ format: z.literal(1), pathModified: z.boolean() });

/** Recorded by the installer so uninstall knows whether it added the Windows PATH entry. */
export const COMMAND_SHIM_RECEIPT = 'command-shim.json';

const isInside = (parent: string, child: string): boolean => {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
};

/** Every path this module deletes must sit strictly inside the data directory. */
function assertDataPath(dataDir: string, target: string): void {
  if (!isInside(dataDir, target))
    throw new Error(`Refusing to delete ${target}: it is outside ${dataDir}`);
}

function assertPurgeableDataDir(dataDir: string, home: string): void {
  const resolved = path.resolve(dataDir);
  if (
    resolved === path.parse(resolved).root ||
    resolved === path.resolve(home) ||
    isInside(resolved, home)
  )
    throw new UninstallStoppedError(
      `Refusing to purge ${resolved}: it is, or contains, your home directory.`
    );
}

const exists = async (target: string): Promise<boolean> =>
  fs.lstat(target).then(
    () => true,
    () => false
  );

const listDirectories = async (directory: string): Promise<string[]> =>
  (await fs.readdir(directory, { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(directory, entry.name));

/** Session worktrees live at `repos/<repo>/worktrees/<name>`, or one level deeper for groups. */
async function findLodyWorktrees(dataDir: string): Promise<string[]> {
  const found: string[] = [];
  const visit = async (directory: string, depth: number) => {
    for (const child of await listDirectories(directory)) {
      if (path.basename(child) === 'worktrees') {
        for (const worktree of await listDirectories(child))
          if (await exists(path.join(worktree, '.git'))) found.push(worktree);
      } else if (depth < 3) await visit(child, depth + 1);
    }
  };
  await visit(path.join(dataDir, 'repos'), 0);
  return found.sort();
}

/** Encrypted workspace device material lives at `e2ee/<account hash>/<workspace id>`. */
async function findEncryptedWorkspaces(dataDir: string): Promise<string[]> {
  const workspaces = new Set<string>();
  for (const account of await listDirectories(path.join(dataDir, 'e2ee')))
    for (const workspace of await listDirectories(account))
      workspaces.add(path.basename(workspace));
  return [...workspaces].sort();
}

const CREDENTIAL_FILE = /^(credentials\.json|broker(-[^/\\]+)?\.json(\.contexts)?)$/;

/** Account token plus the local git-credential broker tokens derived from it. */
async function findCredentialFiles(dataDir: string): Promise<string[]> {
  return (await fs.readdir(dataDir).catch(() => []))
    .filter((name) => CREDENTIAL_FILE.test(name))
    .map((name) => path.join(dataDir, name))
    .sort();
}

const KEPT_DESCRIPTIONS: Array<[string, string]> = [
  ['repos', 'Git repositories and Lody worktrees'],
  ['loro-repo', 'local sync stores for your workspaces'],
  ['chats', 'local conversation data'],
  ['e2ee', 'end-to-end-encrypted workspace device keys'],
  [
    'daemon-service.json',
    'the paired encrypted workspace a reinstall resumes serving (delete it to run the account daemon instead)',
  ],
  ['logs', 'logs'],
  ['machine-id', 'this machine’s identity, so a reinstall reconnects as the same machine'],
];

type Plan = {
  host: UninstallHost | null;
  program: string | null;
  autostart: string;
  credentials: string[];
  machineName: string | null;
  credential: { token: string; machineId: string } | null;
  /** Set when the sign-in key can never remove this machine from the account. */
  unremovableKey: string | null;
  windowsPathAdded: boolean;
};

async function buildPlan(ports: UninstallPorts): Promise<Plan> {
  const program = path.join(ports.dataDir, 'daemon-managed');
  const credentials = readCredentialsFile(ports.dataDir);
  const windowsPathAdded = await fs
    .readFile(path.join(program, COMMAND_SHIM_RECEIPT), 'utf8')
    .then((text) => ShimReceiptSchema.parse(JSON.parse(text)).pathModified)
    .catch(() => false);
  return {
    host: await ports.inspectHost(),
    program: (await exists(program)) ? program : null,
    autostart: ports.describeAutostart(),
    credentials: await findCredentialFiles(ports.dataDir),
    machineName: credentials?.machine.machineName ?? null,
    credential: credentials
      ? { token: credentials.token, machineId: String(credentials.machine.machineId) }
      : null,
    unremovableKey: credentials
      ? keyThatCannotRemoveItself(credentials.token, credentials.user.id)
      : null,
    windowsPathAdded,
  };
}

async function describePurgeLoss(ports: UninstallPorts): Promise<{ risky: string[] }> {
  const { print, dataDir } = ports;
  const risky: string[] = [];
  print(`\n--purge will also permanently delete everything in ${dataDir}, including:`);
  const worktrees = await findLodyWorktrees(dataDir);
  for (const worktree of worktrees) {
    const state = await ports.inspectWorktree(worktree);
    const problems = [
      state.dirty === true ? 'uncommitted changes' : null,
      state.unpushedCommits !== null && state.unpushedCommits > 0
        ? `${state.unpushedCommits} unpushed commit${state.unpushedCommits === 1 ? '' : 's'}`
        : null,
      state.dirty === null || state.unpushedCommits === null ? 'could not be checked' : null,
    ].filter((value) => value !== null);
    if (problems.length > 0) risky.push(`${worktree} (${problems.join(', ')})`);
  }
  if (risky.length > 0) {
    print(`  • Worktrees with work that exists only on this machine:`);
    for (const line of risky) print(`      ${line}`);
  } else if (worktrees.length > 0)
    print(`  • ${worktrees.length} Lody worktree(s); none has uncommitted or unpushed changes.`);
  print(
    ports.product === 'local'
      ? '  • All local workspaces, conversations and settings. They exist only on this machine.'
      : '  • Local conversations and sync data. Anything not yet synced to Lody is lost, and this command cannot confirm that everything has synced. If unsure, cancel, let Lody run online for a while, then purge.'
  );
  const encrypted = await findEncryptedWorkspaces(dataDir);
  if (encrypted.length > 0)
    print(
      `  • This machine’s end-to-end-encryption keys for ${encrypted.length} encrypted workspace(s) (${encrypted.join(', ')}). It will no longer be able to decrypt them and must be paired again.`
    );
  print('  • Logs and all other Lody state on this machine.');
  return { risky };
}

async function confirmPurge(ports: UninstallPorts, risky: string[]): Promise<boolean> {
  if (!(await ports.confirm(`Permanently delete ${ports.dataDir}? This cannot be undone.`)))
    return false;
  if (
    risky.length > 0 &&
    !(await ports.confirm(
      `${risky.length} worktree(s) listed above contain work that is not saved anywhere else. Delete them anyway?`
    ))
  )
    return false;
  const typed = await ports.ask(
    'Type "delete" to permanently delete all Lody data on this machine: '
  );
  return typed.trim() === 'delete';
}

/** After uninstall the `lody` command is gone, so point at the installer's entry. */
function purgeHint(ports: UninstallPorts): string {
  if (ports.product === 'local')
    return `To delete the kept data too, check its worktrees and then delete ${ports.dataDir}.`;
  const shell = new URL('/install.sh', DEFAULT_RUNTIME_ARTIFACTS_BASE_URL).href;
  const powershell = new URL('/install.ps1', DEFAULT_RUNTIME_ARTIFACTS_BASE_URL).href;
  return ports.platform === 'win32'
    ? `To delete the kept data too, run in PowerShell:\n  & ([scriptblock]::Create((irm '${powershell}'))) -Uninstall -Purge`
    : `To delete the kept data too, run:\n  curl -fsSL '${shell}' | sh -s -- --uninstall --purge`;
}

export type UninstallReport = {
  removed: string[];
  kept: string[];
  account: 'removed' | 'failed' | 'unsupported' | 'not-requested' | 'not-applicable';
  purged: boolean;
};

/**
 * Contract: specs/daemon-upgrade-installation.md#uninstallation. Without a receipt the
 * Windows PATH is never guessed. Broker session contexts (`broker-*.json.contexts`) are
 * directories of per-session files. The `lody` command is removed last, so a failure
 * part-way leaves `lody uninstall` available to retry.
 */
export async function uninstallLody(
  options: UninstallOptions,
  ports: UninstallPorts
): Promise<UninstallReport> {
  const { print, dataDir, interactive } = ports;
  if (options.removeFromAccount && options.keepAccount)
    throw new UninstallStoppedError('Choose either --remove-from-account or --keep-account.');
  if (options.purge && !interactive)
    throw new UninstallStoppedError(
      '--purge deletes data and needs confirmation in an interactive terminal. Nothing was changed.'
    );
  if (options.purge) assertPurgeableDataDir(dataDir, ports.home);

  const plan = await buildPlan(ports);
  if (plan.host && !ports.ownsDaemon(plan.host)) {
    const name =
      plan.host.mode === 'electron'
        ? 'The Lody desktop app'
        : plan.host.mode === 'foreground'
          ? 'Lody (`lody start`)'
          : 'Another Lody daemon';
    throw new UninstallStoppedError(
      `${name} is running (PID ${plan.host.pid}) and uses this machine’s credentials. Quit it, then rerun uninstall. Nothing was changed.`
    );
  }

  print('Lody uninstall will:');
  if (plan.host) print(`  • stop the running Lody daemon (PID ${plan.host.pid})`);
  print(`  • remove the autostart service: ${plan.autostart}`);
  if (plan.program) print(`  • remove the Lody program and bundled Node.js: ${plan.program}`);
  print('  • remove the `lody` command and the PATH lines the installer added');
  if (plan.credentials.length > 0)
    print(
      `  • sign this machine out (remove ${plan.credentials.map((file) => path.basename(file)).join(', ')})`
    );
  if (!options.purge) print(`It keeps your data in ${dataDir} unless you use --purge.`);

  let risky: string[] = [];
  if (options.purge) risky = (await describePurgeLoss(ports)).risky;

  if (interactive && !options.yes && !options.purge) {
    if (!(await ports.confirm('Uninstall Lody from this machine?')))
      throw new UninstallStoppedError('Cancelled. Nothing was changed.');
  } else if (!interactive && !options.yes)
    throw new UninstallStoppedError(
      'Rerun with --yes to uninstall without a terminal. Nothing was changed.'
    );
  if (options.purge && !(await confirmPurge(ports, risky)))
    throw new UninstallStoppedError('Cancelled. Nothing was changed.');

  const accountRelevant = ports.product === 'cloud' && plan.credential !== null;
  let deregister = false;
  if (accountRelevant && !options.keepAccount && !plan.unremovableKey) {
    deregister =
      options.removeFromAccount === true ||
      (interactive &&
        (await ports.confirm(
          `Also remove ${plan.machineName ? `“${plan.machineName}”` : 'this machine'} from your Lody account (revoke its credentials and remove it from the machine list)? This contacts Lody.`
        )));
  }

  const removed: string[] = [];
  const kept: string[] = [];

  if (plan.host) {
    print('Stopping the Lody daemon...');
    await ports.stopDaemon();
  }
  const autostart = await ports.removeAutostart();
  if (autostart.status === 'removed') {
    removed.push(`Autostart: ${autostart.description}`);
    for (const warning of autostart.warnings) print(`Warning: ${warning}`);
  } else if (autostart.status === 'preserved')
    kept.push(`Autostart: ${autostart.description} (left in place: ${autostart.reason})`);
  const restarted = await ports.inspectHost();
  if (restarted)
    throw new UninstallStoppedError(
      `Lody is still running (PID ${restarted.pid}), probably from another service. Stop it and rerun uninstall. Credentials and program files were not removed.`
    );

  let account: UninstallReport['account'] = accountRelevant ? 'not-requested' : 'not-applicable';
  if (accountRelevant && !options.keepAccount && plan.unremovableKey) {
    account = 'unsupported';
    kept.push(
      `Account: this machine signs in with ${plan.unremovableKey}, which cannot remove the machine from your account. ${REMOVE_IN_APP}`
    );
  }
  if (deregister && plan.credential) {
    print('Removing this machine from your Lody account...');
    const result = await ports
      .deregister(plan.credential)
      .catch((error: unknown): DeregistrationResult => ({
        status: 'failed',
        message: describeDeregistrationFailure(error),
      }));
    account = result.status;
    if (result.status === 'removed') removed.push(`Account: ${result.detail}`);
    else kept.push(`Account: ${result.message}`);
  }

  if (plan.credential) ports.persistMachineId(plan.credential.machineId);
  for (const file of plan.credentials) {
    assertDataPath(dataDir, file);
    const stat = await fs.lstat(file).catch(() => null);
    if (!stat) continue;
    const contexts = stat.isDirectory() && file.endsWith('.contexts');
    if (stat.isSymbolicLink() || (stat.isDirectory() && !contexts)) {
      kept.push(`Credentials: ${file} (not a regular file; left in place)`);
      continue;
    }
    await fs.rm(file, { recursive: contexts, force: true });
    removed.push(`Credentials: ${file}`);
  }

  if (plan.program) {
    assertDataPath(dataDir, plan.program);
    const outcome = await ports.removeProgram(plan.program);
    removed.push(
      outcome === 'removed'
        ? `Program: ${plan.program}`
        : `Program: ${plan.program} (deleted when this command exits)`
    );
  }

  const shim = await ports.removeShim(plan.windowsPathAdded);
  if (shim.shim.status === 'removed') removed.push(`Command: ${shim.shim.path}`);
  else if (shim.shim.status === 'preserved')
    kept.push(`Command: ${shim.shim.path} (not installed by Lody’s installer; left in place)`);
  else if (shim.shim.status === 'other-install')
    kept.push(`Command: ${shim.shim.path} (belongs to another Lody installation; left in place)`);
  for (const file of shim.pathRemoved) removed.push(`PATH lines added by the installer: ${file}`);
  if (shim.pathKept)
    kept.push(
      `PATH lines for ${shim.pathKept.binDir} in ${shim.pathKept.files.join(', ')} (other commands still live there)`
    );

  let purged = false;
  if (options.purge) {
    for (const entry of await fs.readdir(dataDir).catch(() => [])) {
      const target = path.join(dataDir, entry);
      if (plan.program && target === plan.program) continue;
      assertDataPath(dataDir, target);
      await fs.rm(target, { recursive: true, force: true });
    }
    if (!plan.program || ports.platform !== 'win32') await fs.rmdir(dataDir).catch(() => {});
    removed.push(`All Lody data: ${dataDir}`);
    purged = true;
  } else {
    for (const [name, description] of KEPT_DESCRIPTIONS) {
      const target = path.join(dataDir, name);
      if (await exists(target)) kept.push(`${description}: ${target}`);
    }
    kept.push(`Everything else in ${dataDir}`);
  }

  print('\nRemoved:');
  for (const line of removed) print(`  ✓ ${line}`);
  if (kept.length > 0) {
    print('Kept:');
    for (const line of kept) print(`  • ${line}`);
  }
  if (!purged) print(`\n${purgeHint(ports)}`);
  return { removed, kept, account, purged };
}
