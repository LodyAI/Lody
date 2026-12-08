import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { toShared } from '@/platform/process-options';
import {
  buildGitHubNoreplyEmail,
  DEFAULT_AI_GIT_AUTHOR_EMAIL,
  DEFAULT_AI_GIT_AUTHOR_NAME,
  DEFAULT_MEMBER_GIT_IDENTITY_PREFERENCE,
  isMissingEmail,
  isUsableCommitEmail,
  resolveConfiguredLodyGitIdentity,
  type GitIdentityAccountProfile,
  type MemberGitIdentityPreference,
  type ResolvedLodyGitIdentityKind,
} from '@lody/shared';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import { runCommandTextLegacy, runCommandTextSyncLegacy } from '@lody/shared/node/process';

export { buildGitHubNoreplyEmail, DEFAULT_AI_GIT_AUTHOR_EMAIL, DEFAULT_AI_GIT_AUTHOR_NAME };

export type GitIdentity = {
  name: string;
  email: string;
};

type PartialGitIdentity = {
  name?: string | null;
  email?: string | null;
};

/** Identity the machine owner's own Git setup provides for a session workdir. */
export type MachineGitIdentity = {
  /** What a plain `git commit` in the workdir would use: process env, then every config scope. */
  effective: PartialGitIdentity;
  /**
   * The effective name or email comes from repository/worktree config of a Lody-managed
   * shared clone. Agents can write that config, so it is not the owner's choice.
   */
  untrustedRepositoryIdentity: boolean;
  /**
   * The effective name or email comes from repository/worktree config the owner set (not a
   * Lody-managed shared clone).
   */
  repositoryIdentity: boolean;
  /** Process env and user-level config only, read lazily when the effective value is untrusted. */
  userLevel: () => PartialGitIdentity;
};

export type GitIdentityPreferenceInput = Pick<
  MemberGitIdentityPreference,
  'mode' | 'overrideMyMachine' | 'customName' | 'customEmail'
>;

export type GitIdentityResolutionOptions = {
  /** Only machine-owner turns may use the machine's Git identity. */
  preferMachineIdentity: boolean;
  /** Requester's workspace Git commit identity preference (defaults to auto, no override). */
  preference?: GitIdentityPreferenceInput;
  /** Session workdir whose effective Git configuration the owner keeps. */
  workdir?: string;
  /** Injected machine identity; the default probes Git in `workdir`. */
  machine?: MachineGitIdentity;
};

export type GitIdentityResolutionSource =
  | 'repository_config'
  | 'host_config'
  | 'lody_account'
  | 'github_noreply'
  | 'custom'
  | 'neutral_fallback';

/**
 * `inject: true` exports the identity as `GIT_AUTHOR_*`/`GIT_COMMITTER_*`, which beats
 * every Git config scope. `inject: false` leaves resolution to Git, so repository,
 * conditional and user-level config keep working; `name`/`email` are then informational.
 */
export type SessionGitIdentity = GitIdentity & {
  inject: boolean;
  source: GitIdentityResolutionSource;
};

const trimNonEmpty = (value?: string | null): string | undefined => {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
};

const normalizeName = (name: string | undefined, email: string): string => {
  if (name !== undefined && isUsableCommitEmail(email) && !isMissingEmail(name)) {
    return name;
  }
  return email;
};

/** `git config` blocks the caller's event loop, so a wedged git cannot stall it for long. */
const GIT_CONFIG_TIMEOUT_MS = 5_000;

// Git's config quoting differs from JSON (for example, it does not accept \r).
const quoteConfigPath = (value: string): string =>
  `"${value.replace(/[\\"\n\t\b]/g, (char) => {
    if (char === '\n') return '\\n';
    if (char === '\t') return '\\t';
    if (char === '\b') return '\\b';
    return `\\${char}`;
  })}"`;

// Only global identity is a host default; shared bare-repo config belongs to agents.
const readGitConfig = (key: 'user.name' | 'user.email', cwd?: string): string | undefined => {
  try {
    let configDir: string | undefined;
    try {
      let source = ['--global'];
      const home = process.env.HOME;
      if (process.env.GIT_CONFIG_GLOBAL === undefined && home) {
        // --global selects one file, but ordinary Git reads XDG before ~/.gitconfig.
        // Let Git resolve includes and precedence without querying repository config.
        // A real file, rather than stdin, lets hasconfig conditions rescan the input.
        const paths = [
          path.resolve(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'git/config'),
          path.resolve(home, '.gitconfig'),
        ];
        configDir = mkdtempSync(path.join(tmpdir(), 'lody-git-identity-'));
        const configFile = path.join(configDir, 'config');
        writeFileSync(
          configFile,
          paths.map((file) => `[include]\npath = ${quoteConfigPath(file)}\n`).join('')
        );
        source = ['--file', configFile];
      }
      const { stdout } = runCommandTextSyncLegacy(
        {
          command: 'git',
          args: ['config', ...source, '--includes', '--get', key],
          cwd,
          timeout: GIT_CONFIG_TIMEOUT_MS,
          check: 'exit-0',
        },
        toShared()
      );
      return trimNonEmpty(stdout);
    } finally {
      if (configDir) rmSync(configDir, { recursive: true, force: true });
    }
  } catch {
    return undefined;
  }
};

const envIdentity = (): PartialGitIdentity => ({
  name: trimNonEmpty(process.env.GIT_AUTHOR_NAME) ?? trimNonEmpty(process.env.GIT_COMMITTER_NAME),
  email:
    trimNonEmpty(process.env.GIT_AUTHOR_EMAIL) ?? trimNonEmpty(process.env.GIT_COMMITTER_EMAIL),
});

/** Process env and user-level (global/XDG) config, never repository config. */
export const readHostDefaultGitIdentity = (cwd?: string): PartialGitIdentity => {
  const env = envIdentity();
  return {
    name: env.name ?? readGitConfig('user.name', cwd),
    email: env.email ?? readGitConfig('user.email', cwd),
  };
};

const REPOSITORY_SCOPES = new Set(['local', 'worktree']);

type ScopedValue = { value: string; scope: string };

/** `git config --show-scope --get-regexp`: the last value of each key wins, as in Git. */
const readEffectiveGitConfigIdentity = (
  workdir: string
): { name?: ScopedValue; email?: ScopedValue } => {
  const result: { name?: ScopedValue; email?: ScopedValue } = {};
  let stdout: string;
  try {
    stdout = runCommandTextSyncLegacy(
      {
        command: 'git',
        args: ['config', '--includes', '--show-scope', '--get-regexp', '^user\\.(name|email)$'],
        cwd: workdir,
        timeout: GIT_CONFIG_TIMEOUT_MS,
        check: 'exit-0',
      },
      toShared()
    ).stdout;
  } catch {
    return result;
  }
  for (const line of stdout.split(/\r?\n/)) {
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const scope = line.slice(0, tab);
    const entry = line.slice(tab + 1);
    const space = entry.indexOf(' ');
    const key = (space < 0 ? entry : entry.slice(0, space)).toLowerCase();
    const value = trimNonEmpty(space < 0 ? '' : entry.slice(space + 1));
    const field = key === 'user.name' ? 'name' : key === 'user.email' ? 'email' : undefined;
    if (!field) continue;
    if (value === undefined) delete result[field];
    else result[field] = { value, scope };
  }
  return result;
};

const realpathOrResolve = (target: string): string => {
  try {
    return realpathSync(target);
  } catch {
    return path.resolve(target);
  }
};

/** GitHub projects share `<data dir>/repos/<repoId>/bare.git`, written by every agent on it. */
const isLodyManagedSharedClone = (workdir: string): boolean => {
  try {
    const { stdout } = runCommandTextSyncLegacy(
      {
        command: 'git',
        args: ['rev-parse', '--git-common-dir'],
        cwd: workdir,
        timeout: GIT_CONFIG_TIMEOUT_MS,
        check: 'exit-0',
      },
      toShared()
    );
    const commonDir = trimNonEmpty(stdout);
    if (!commonDir) return false;
    const resolved = realpathOrResolve(path.resolve(workdir, commonDir));
    return (
      path.basename(resolved) === 'bare.git' &&
      path.dirname(path.dirname(resolved)) ===
        realpathOrResolve(path.join(getLodyDataDir(), 'repos'))
    );
  } catch {
    return false;
  }
};

/**
 * Probe what Git would use in `workdir`. Repository config is the owner's choice for
 * local projects and their worktrees, but not for Lody's shared GitHub clones.
 */
export const probeMachineGitIdentity = (workdir: string): MachineGitIdentity => {
  const env = envIdentity();
  const configured = env.name && env.email ? undefined : readEffectiveGitConfigIdentity(workdir);
  const name = env.name ? undefined : configured?.name;
  const email = env.email ? undefined : configured?.email;
  const repositoryScoped =
    (name !== undefined && REPOSITORY_SCOPES.has(name.scope)) ||
    (email !== undefined && REPOSITORY_SCOPES.has(email.scope));
  const untrusted = repositoryScoped && isLodyManagedSharedClone(workdir);
  let cachedUserLevel: PartialGitIdentity | undefined;
  return {
    effective: { name: env.name ?? name?.value, email: env.email ?? email?.value },
    untrustedRepositoryIdentity: untrusted,
    repositoryIdentity: repositoryScoped && !untrusted,
    userLevel: () => {
      cachedUserLevel ??= readHostDefaultGitIdentity(workdir);
      return cachedUserLevel;
    },
  };
};

const NEUTRAL_IDENTITY: SessionGitIdentity = {
  name: DEFAULT_AI_GIT_AUTHOR_NAME,
  email: DEFAULT_AI_GIT_AUTHOR_EMAIL,
  inject: true,
  source: 'neutral_fallback',
};

const usableIdentity = (identity: PartialGitIdentity): GitIdentity | undefined => {
  const email = trimNonEmpty(identity.email);
  if (!isUsableCommitEmail(email)) return undefined;
  return { name: normalizeName(trimNonEmpty(identity.name), email), email };
};

const resolveMachineIdentity = (machine: MachineGitIdentity): SessionGitIdentity | undefined => {
  if (!machine.untrustedRepositoryIdentity) {
    const effective = usableIdentity(machine.effective);
    if (!effective) return undefined;
    // Without a configured name Git would guess one from the OS account; keep the
    // previous email-as-name rule instead, which needs the environment.
    const nameConfigured = trimNonEmpty(machine.effective.name) === effective.name;
    return {
      ...effective,
      inject: !nameConfigured,
      source: machine.repositoryIdentity ? 'repository_config' : 'host_config',
    };
  }
  const userLevel = usableIdentity(machine.userLevel());
  return userLevel ? { ...userLevel, inject: true, source: 'host_config' } : undefined;
};

const mapConfiguredSource = (kind: ResolvedLodyGitIdentityKind): GitIdentityResolutionSource =>
  kind === 'account' ? 'lody_account' : kind;

const probeMachineForWorkdir = (workdir?: string): MachineGitIdentity => {
  if (workdir !== undefined) {
    return probeMachineGitIdentity(workdir);
  }
  const hostDefault = readHostDefaultGitIdentity();
  return {
    effective: hostDefault,
    untrustedRepositoryIdentity: false,
    repositoryIdentity: false,
    userLevel: () => hostDefault,
  };
};

const parseScopedIdentityOutput = (stdout: string): { name?: ScopedValue; email?: ScopedValue } => {
  const result: { name?: ScopedValue; email?: ScopedValue } = {};
  for (const line of stdout.split(/\r?\n/)) {
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const scope = line.slice(0, tab);
    const entry = line.slice(tab + 1);
    const space = entry.indexOf(' ');
    const key = (space < 0 ? entry : entry.slice(0, space)).toLowerCase();
    const value = trimNonEmpty(space < 0 ? '' : entry.slice(space + 1));
    const field = key === 'user.name' ? 'name' : key === 'user.email' ? 'email' : undefined;
    if (!field) continue;
    if (value === undefined) delete result[field];
    else result[field] = { value, scope };
  }
  return result;
};

const parseRegexpIdentityOutput = (stdout: string): PartialGitIdentity => {
  const result: { name?: string; email?: string } = {};
  for (const line of stdout.split(/\r?\n/)) {
    const space = line.indexOf(' ');
    if (space < 0) continue;
    const key = line.slice(0, space).toLowerCase();
    const value = trimNonEmpty(line.slice(space + 1));
    if (key === 'user.name') {
      if (value === undefined) delete result.name;
      else result.name = value;
    } else if (key === 'user.email') {
      if (value === undefined) delete result.email;
      else result.email = value;
    }
  }
  return result;
};

const readHostDefaultGitConfigAsync = async (cwd?: string): Promise<PartialGitIdentity> => {
  let configDir: string | undefined;
  try {
    let source = ['--global'];
    const home = process.env.HOME;
    if (process.env.GIT_CONFIG_GLOBAL === undefined && home) {
      const paths = [
        path.resolve(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'git/config'),
        path.resolve(home, '.gitconfig'),
      ];
      configDir = await mkdtemp(path.join(tmpdir(), 'lody-git-identity-'));
      const configFile = path.join(configDir, 'config');
      await writeFile(
        configFile,
        paths.map((file) => `[include]\npath = ${quoteConfigPath(file)}\n`).join('')
      );
      source = ['--file', configFile];
    }
    const { stdout } = await runCommandTextLegacy(
      {
        command: 'git',
        args: ['config', ...source, '--includes', '--get-regexp', '^user\\.(name|email)$'],
        cwd,
        timeout: GIT_CONFIG_TIMEOUT_MS,
        check: 'exit-0',
      },
      toShared()
    );
    return parseRegexpIdentityOutput(stdout);
  } catch {
    return {};
  } finally {
    if (configDir) await rm(configDir, { recursive: true, force: true }).catch(() => {});
  }
};

const readHostDefaultGitIdentityAsync = async (cwd?: string): Promise<PartialGitIdentity> => {
  const env = envIdentity();
  if (env.name && env.email) return env;
  const configured = await readHostDefaultGitConfigAsync(cwd);
  return {
    name: env.name ?? configured.name,
    email: env.email ?? configured.email,
  };
};

const readEffectiveGitConfigIdentityAsync = async (
  workdir: string
): Promise<{ name?: ScopedValue; email?: ScopedValue }> => {
  try {
    const { stdout } = await runCommandTextLegacy(
      {
        command: 'git',
        args: ['config', '--includes', '--show-scope', '--get-regexp', '^user\\.(name|email)$'],
        cwd: workdir,
        timeout: GIT_CONFIG_TIMEOUT_MS,
        check: 'exit-0',
      },
      toShared()
    );
    return parseScopedIdentityOutput(stdout);
  } catch {
    return {};
  }
};

const realpathOrResolveAsync = async (target: string): Promise<string> => {
  try {
    return await realpath(target);
  } catch {
    return path.resolve(target);
  }
};

const isLodyManagedSharedCloneAsync = async (workdir: string): Promise<boolean> => {
  try {
    const { stdout } = await runCommandTextLegacy(
      {
        command: 'git',
        args: ['rev-parse', '--git-common-dir'],
        cwd: workdir,
        timeout: GIT_CONFIG_TIMEOUT_MS,
        check: 'exit-0',
      },
      toShared()
    );
    const commonDir = trimNonEmpty(stdout);
    if (!commonDir) return false;
    const [resolved, reposRoot] = await Promise.all([
      realpathOrResolveAsync(path.resolve(workdir, commonDir)),
      realpathOrResolveAsync(path.join(getLodyDataDir(), 'repos')),
    ]);
    return (
      path.basename(resolved) === 'bare.git' && path.dirname(path.dirname(resolved)) === reposRoot
    );
  } catch {
    return false;
  }
};

/**
 * Non-blocking equivalent of `inspectMachineGitIdentity` so session creation
 * does not freeze the CLI daemon event loop during `git config` / `rev-parse`.
 */
export const inspectMachineGitIdentityAsync = async (
  workdir?: string
): Promise<{ machine: MachineGitIdentity; usable: boolean }> => {
  let machine: MachineGitIdentity;
  if (workdir === undefined) {
    const hostDefault = await readHostDefaultGitIdentityAsync();
    machine = {
      effective: hostDefault,
      untrustedRepositoryIdentity: false,
      repositoryIdentity: false,
      userLevel: () => hostDefault,
    };
  } else {
    const env = envIdentity();
    const configured =
      env.name && env.email ? undefined : await readEffectiveGitConfigIdentityAsync(workdir);
    const name = env.name ? undefined : configured?.name;
    const email = env.email ? undefined : configured?.email;
    const repositoryScoped =
      (name !== undefined && REPOSITORY_SCOPES.has(name.scope)) ||
      (email !== undefined && REPOSITORY_SCOPES.has(email.scope));
    const untrusted = repositoryScoped && (await isLodyManagedSharedCloneAsync(workdir));
    const preloadedUserLevel = untrusted
      ? await readHostDefaultGitIdentityAsync(workdir)
      : undefined;
    let cachedUserLevel = preloadedUserLevel;
    machine = {
      effective: { name: env.name ?? name?.value, email: env.email ?? email?.value },
      untrustedRepositoryIdentity: untrusted,
      repositoryIdentity: repositoryScoped && !untrusted,
      userLevel: () => {
        cachedUserLevel ??= readHostDefaultGitIdentity(workdir);
        return cachedUserLevel;
      },
    };
  }
  return {
    machine,
    usable: resolveMachineIdentity(machine) !== undefined,
  };
};

export const inspectMachineGitIdentity = (
  workdir?: string
): { machine: MachineGitIdentity; usable: boolean } => {
  const machine = probeMachineForWorkdir(workdir);
  return {
    machine,
    usable: resolveMachineIdentity(machine) !== undefined,
  };
};

/**
 * Commit identity resolution:
 *
 * - On the requester's own machine (`preferMachineIdentity = true`):
 *   - `overrideMyMachine = true`: always export the configured Lody identity (beats both
 *     host and repository config); fall back to machine config -> LodyAI only if unavailable.
 *   - `overrideMyMachine = false` (default): prefer native machine/repository Git config
 *     (ignoring untrusted Lody shared-clone repo config); if unconfigured, fall back to
 *     the configured Lody identity -> LodyAI.
 * - On another member's or shared machine (`preferMachineIdentity = false`):
 *   - Never read or inherit machine Git config.
 *   - Always export the requester's configured Lody identity, or fall back to LodyAI.
 */
export const resolveSessionGitIdentity = (
  requested: GitIdentityAccountProfile,
  options: GitIdentityResolutionOptions
): SessionGitIdentity => {
  const preference = options.preference ?? DEFAULT_MEMBER_GIT_IDENTITY_PREFERENCE;
  const configured = resolveConfiguredLodyGitIdentity(preference, requested);

  if (!options.preferMachineIdentity) {
    if (configured) {
      return {
        name: configured.name,
        email: configured.email,
        inject: true,
        source: mapConfiguredSource(configured.kind),
      };
    }
    return NEUTRAL_IDENTITY;
  }

  if (preference.overrideMyMachine && configured) {
    return {
      name: configured.name,
      email: configured.email,
      inject: true,
      source: mapConfiguredSource(configured.kind),
    };
  }

  const machine = options.machine ?? probeMachineForWorkdir(options.workdir);
  const machineIdentity = resolveMachineIdentity(machine);
  if (machineIdentity) {
    return machineIdentity;
  }

  if (configured) {
    return {
      name: configured.name,
      email: configured.email,
      inject: true,
      source: mapConfiguredSource(configured.kind),
    };
  }

  return NEUTRAL_IDENTITY;
};
