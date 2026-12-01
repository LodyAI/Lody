import { Command } from 'commander';
import path from 'node:path';
import {
  DEFAULT_MEMBER_GIT_IDENTITY_PREFERENCE,
  getServerNow,
  MemberGitIdentityPreferenceInputSchema,
  type GitCommitIdentityMode,
  type GitIdentityAccountProfile,
  type MemberGitIdentityPreference,
  type WorkspaceId,
} from '@lody/shared';
import {
  getAuthContextOrThrow,
  normalizeCliValue,
  printJson,
  resolveWorkspaceOrThrow,
  runOneShotCommand,
  withWorkspaceManager,
  type AuthContext,
  type CommonCommandOptions,
} from '@/lib/command-runtime';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import { resolveWorkspaceUserProfileForCli } from '@/lib/cloud-cli-port';
import {
  deleteWorkspaceMemberGitIdentity,
  readWorkspaceMemberGitIdentity,
  syncWorkspaceGitIdentityCatalog,
  upsertWorkspaceMemberGitIdentity,
  type GitIdentityWriteResult,
} from '@/lib/workspace-git-identity-store';
import { resolveSessionGitIdentity, type SessionGitIdentity } from '@/session/git-identity';
import { GIT_IDENTITY_PROFILE_TIMEOUT_MS } from '@/session/git-identity-policy';
import { getCliPlatformKind } from '@/lib/cli-platform';
import { formatErrorMessage } from '@/utils/format-error';

type GitIdentityCommandOptions = CommonCommandOptions;

type GitIdentityShowOptions = GitIdentityCommandOptions & {
  cwd?: string;
};

type GitIdentitySetOptions = GitIdentityCommandOptions & {
  mode?: string;
  name?: string;
  email?: string;
  override?: boolean;
};

type GitIdentityContext = {
  repo: LoroDocumentManager['repo'];
  workspaceId: WorkspaceId;
  auth: AuthContext;
  current: MemberGitIdentityPreference | undefined;
  writeOptions: { sync: boolean };
};

const CLI_MODE_ALIASES: Record<string, GitCommitIdentityMode> = {
  auto: 'auto',
  default: 'auto',
  account: 'account',
  'github-noreply': 'github_noreply',
  github_noreply: 'github_noreply',
  custom: 'custom',
};

export function parseGitIdentityModeOption(raw: string): GitCommitIdentityMode {
  const normalized = raw.trim().toLowerCase();
  const mode = CLI_MODE_ALIASES[normalized];
  if (!mode) {
    throw new Error(
      `Invalid --mode value: ${raw}. Expected one of: auto, account, github-noreply, custom.`
    );
  }
  return mode;
}

export function buildNextGitIdentityPreference(
  existing: MemberGitIdentityPreference | undefined,
  options: Pick<GitIdentitySetOptions, 'mode' | 'name' | 'email' | 'override'>,
  now: number
): MemberGitIdentityPreference {
  const base = existing ?? DEFAULT_MEMBER_GIT_IDENTITY_PREFERENCE;
  const mode = options.mode !== undefined ? parseGitIdentityModeOption(options.mode) : base.mode;
  const overrideMyMachine =
    options.override !== undefined ? options.override : base.overrideMyMachine;
  const customName = options.name !== undefined ? normalizeCliValue(options.name) : base.customName;
  const customEmail =
    options.email !== undefined ? normalizeCliValue(options.email) : base.customEmail;

  const parsed = MemberGitIdentityPreferenceInputSchema.safeParse({
    mode,
    overrideMyMachine,
    ...(mode === 'custom' ? { customName, customEmail } : {}),
    updatedAt: now,
  });
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new Error(first?.message ?? 'Invalid Git commit identity configuration.');
  }

  return {
    mode: parsed.data.mode,
    overrideMyMachine: parsed.data.overrideMyMachine,
    ...(parsed.data.mode === 'custom'
      ? {
          customName: parsed.data.customName?.trim(),
          customEmail: parsed.data.customEmail?.trim(),
        }
      : {}),
    updatedAt: now,
  };
}

async function withGitIdentityWorkspace(
  options: GitIdentityCommandOptions,
  run: (context: GitIdentityContext) => Promise<void>
): Promise<void> {
  await runOneShotCommand('git-identity', options, async () => {
    const auth = getAuthContextOrThrow('git-identity');
    const workspace = await resolveWorkspaceOrThrow(auth, options.workspace, {
      offline: options.offline === true,
    });
    await withWorkspaceManager(auth, workspace, 'git-identity', async (manager) => {
      const workspaceId = workspace.id as WorkspaceId;
      if (!options.offline && getCliPlatformKind() === 'cloud') {
        try {
          await syncWorkspaceGitIdentityCatalog(manager, workspaceId);
        } catch (error) {
          throw new Error(
            `${formatErrorMessage(error)} Use --offline to use the local workspace cache without syncing.`,
            { cause: error }
          );
        }
      }
      const current = await readWorkspaceMemberGitIdentity(manager.repo, workspaceId, auth.userId);
      await run({
        repo: manager.repo,
        workspaceId,
        auth,
        current,
        writeOptions: { sync: !options.offline && getCliPlatformKind() === 'cloud' },
      });
    });
  });
}

export async function resolveCliAccountProfile(
  auth: Pick<AuthContext, 'token' | 'userId' | 'userName' | 'userEmail'>,
  workspaceId: WorkspaceId,
  offline: boolean,
  lookup: typeof resolveWorkspaceUserProfileForCli = resolveWorkspaceUserProfileForCli,
  platformKind: 'cloud' | 'local' = getCliPlatformKind()
): Promise<GitIdentityAccountProfile> {
  const fallback: GitIdentityAccountProfile = {
    name: auth.userName,
    email: auth.userEmail,
  };
  if (offline || platformKind !== 'cloud') {
    return fallback;
  }
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error('Git identity account lookup timed out')),
    GIT_IDENTITY_PROFILE_TIMEOUT_MS
  );
  try {
    const cloudProfile = await new Promise<Awaited<ReturnType<typeof lookup>>>(
      (resolve, reject) => {
        const onAbort = () => reject(controller.signal.reason);
        controller.signal.addEventListener('abort', onAbort, { once: true });
        void lookup({
          token: auth.token,
          workspaceId,
          userId: auth.userId,
          signal: controller.signal,
        }).then(
          (value) => {
            controller.signal.removeEventListener('abort', onAbort);
            resolve(value);
          },
          (error) => {
            controller.signal.removeEventListener('abort', onAbort);
            reject(error);
          }
        );
      }
    );
    if (!cloudProfile) return fallback;
    return {
      name: cloudProfile.name ?? auth.userName,
      email: cloudProfile.email ?? auth.userEmail,
      githubLogin: cloudProfile.githubLogin,
      githubAccountId: cloudProfile.githubAccountId,
    };
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

function formatModeForHuman(mode: GitCommitIdentityMode): string {
  switch (mode) {
    case 'auto':
      return 'auto (GitHub noreply, then Lody account)';
    case 'account':
      return 'account (Lody account)';
    case 'github_noreply':
      return 'github-noreply (GitHub anonymous)';
    case 'custom':
      return 'custom';
  }
}

function formatEffectiveLine(resolved: SessionGitIdentity): string {
  const delivery = resolved.inject ? 'exported via env' : 'native Git config';
  return `${resolved.name} <${resolved.email}> [source: ${resolved.source}, ${delivery}]`;
}

function reportWrite(
  options: GitIdentityCommandOptions,
  payload: Record<string, unknown>,
  message: string,
  result: GitIdentityWriteResult
): void {
  if (options.json) {
    printJson({ ok: true, ...payload, ...result });
    return;
  }
  console.log(message);
  if (result.changed && !result.synced) {
    console.warn(
      `Warning: saved locally but NOT synced to the workspace yet (${result.syncError ?? 'unknown error'}).\nOther machines will not see it until this machine syncs.`
    );
  }
}

function addCommonOptions(command: Command): Command {
  return command
    .option('--workspace <selector>', 'Target workspace id, slug, or name')
    .option('--json', 'Print JSON output')
    .option('--debug', 'Enable debug output')
    .option('--offline', 'Use the local workspace cache without syncing first');
}

const showCommand = addCommonOptions(
  new Command('show').description(
    'Show your Git commit identity preference for a workspace and the effective identity in a directory'
  )
)
  .option('--cwd <dir>', 'Directory to inspect for local/repository Git config (defaults to cwd)')
  .action(async (options: GitIdentityShowOptions) => {
    await withGitIdentityWorkspace(options, async ({ workspaceId, auth, current }) => {
      const preference = current ?? DEFAULT_MEMBER_GIT_IDENTITY_PREFERENCE;
      const workdir = path.resolve(options.cwd ?? process.cwd());
      const accountProfile = await resolveCliAccountProfile(
        auth,
        workspaceId,
        options.offline === true
      );
      const onMyMachine = resolveSessionGitIdentity(accountProfile, {
        preferMachineIdentity: true,
        preference,
        workdir,
      });
      const onSharedMachine = resolveSessionGitIdentity(accountProfile, {
        preferMachineIdentity: false,
        preference,
        workdir,
      });

      if (options.json) {
        printJson({
          ok: true,
          workspaceId,
          userId: auth.userId,
          configured: current !== undefined,
          preference,
          workdir,
          effective: {
            onMyMachine,
            onSharedMachine,
          },
        });
        return;
      }

      console.log(`Workspace: ${workspaceId}`);
      console.log(
        `Preference: ${formatModeForHuman(preference.mode)}${current === undefined ? ' (default)' : ''}`
      );
      if (preference.mode === 'custom') {
        console.log(`Custom identity: ${preference.customName} <${preference.customEmail}>`);
      }
      console.log(
        `On my machines: ${
          preference.overrideMyMachine
            ? 'always override with Lody identity'
            : 'prefer machine/repository Git config, fall back to Lody identity'
        }`
      );
      console.log(`Directory: ${workdir}`);
      console.log(`Effective (on my machine): ${formatEffectiveLine(onMyMachine)}`);
      console.log(`Effective (on shared/other machines): ${formatEffectiveLine(onSharedMachine)}`);
      console.log('Note: changes take effect for new sessions or restarted agents.');
    });
  });

const setCommand = addCommonOptions(
  new Command('set').description('Configure your Git commit identity preference for a workspace')
)
  .option('--mode <mode>', 'Identity mode: auto, account, github-noreply, or custom')
  .option('--name <name>', 'Custom Git author/committer name (used with --mode custom)')
  .option('--email <email>', 'Custom Git author/committer email (used with --mode custom)')
  .option('--override', 'Always override Git config on your own machines')
  .option(
    '--no-override',
    'Prefer Git config on your own machines and use Lody identity as fallback'
  )
  .action(async (options: GitIdentitySetOptions) => {
    if (
      options.mode === undefined &&
      options.name === undefined &&
      options.email === undefined &&
      options.override === undefined
    ) {
      throw new Error(
        'Nothing to update. Pass at least one of --mode, --name, --email, --override, or --no-override.'
      );
    }

    await withGitIdentityWorkspace(
      options,
      async ({ repo, workspaceId, auth, current, writeOptions }) => {
        const next = buildNextGitIdentityPreference(current, options, getServerNow());
        const result = await upsertWorkspaceMemberGitIdentity(
          repo,
          workspaceId,
          auth.userId,
          next,
          writeOptions
        );
        const summary =
          next.mode === 'custom'
            ? `Updated Git commit identity to custom (${next.customName} <${next.customEmail}>, overrideMyMachine=${next.overrideMyMachine}).`
            : `Updated Git commit identity to ${formatModeForHuman(next.mode)} (overrideMyMachine=${next.overrideMyMachine}).`;
        reportWrite(
          options,
          { workspaceId, userId: auth.userId, preference: next },
          `${summary} Changes take effect for new sessions.`,
          result
        );
      }
    );
  });

const resetCommand = addCommonOptions(
  new Command('reset').description(
    'Reset your Git commit identity preference for a workspace back to defaults'
  )
).action(async (options: GitIdentityCommandOptions) => {
  await withGitIdentityWorkspace(options, async ({ repo, workspaceId, auth, writeOptions }) => {
    const result = await deleteWorkspaceMemberGitIdentity(
      repo,
      workspaceId,
      auth.userId,
      writeOptions
    );
    reportWrite(
      options,
      { workspaceId, userId: auth.userId, preference: DEFAULT_MEMBER_GIT_IDENTITY_PREFERENCE },
      result.changed
        ? 'Reset Git commit identity preference to default (auto: machine config -> GitHub noreply -> Lody account).'
        : 'Git commit identity preference is already at default.',
      result
    );
  });
});

export const gitIdentityCommand = new Command('git-identity')
  .description('Configure your Git commit identity for sessions in a workspace')
  .addCommand(showCommand)
  .addCommand(setCommand)
  .addCommand(resetCommand);
