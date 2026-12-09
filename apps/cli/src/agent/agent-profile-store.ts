import { toShared } from '@/platform/process-options';
import { getLogger } from '@/utils/logger';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  AgentAccountProfileSchema,
  MANAGED_ACCOUNT_PROFILE_AGENT_TYPES,
  assertManagedAgentAccountProfileConfig,
  isManagedAccountProfileAgentType,
  type AgentAccountProfile,
  type AgentConfigMeta,
  type ManagedAccountProfileAgentType,
} from '@lody/shared';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import { runCommandTextLegacy } from '@lody/shared/node/process';

import {
  registerAgentProfileProcess,
  waitForAgentProfileProcesses,
  type AgentProfileProcessUsage,
} from './agent-profile-process-usage';
import { scrubInheritedClaudeAuthEnv } from './claude-env-conflict';
import { resolveBuiltinAuthenticationProcessLaunch } from './setting';

const AgentTypeSchema = z.enum(MANAGED_ACCOUNT_PROFILE_AGENT_TYPES);

const ProfileRecordSchema = z
  .object({
    version: z.literal(1),
    workspaceId: z.string().min(1),
    machineId: z.string().min(1),
    configId: z.string().min(1),
    agentType: AgentTypeSchema,
    profile: AgentAccountProfileSchema,
    state: z.enum(['pending', 'ready', 'removed']),
    credentialsRemoved: z.boolean().optional(),
  })
  .strict();

type ProfileRecord = z.infer<typeof ProfileRecordSchema>;

export type AgentProfileOwner = {
  workspaceId: string;
  machineId: string;
  configId: string;
};

export type ResolvedAgentProfile = AgentProfileOwner & {
  agentType: ManagedAccountProfileAgentType;
  profile: AgentAccountProfile;
  profileDir: string;
  /** Canonical absolute path to `profileDir/home` with no trailing separator. */
  home: string;
  shareHostAssets: boolean;
  credentialsRemoved?: boolean;
};

const BindingSchema = z
  .object({
    agentType: AgentTypeSchema,
    profileId: z.uuid(),
  })
  .strict();

const identity = (owner: AgentProfileOwner): string =>
  createHash('sha256')
    .update(JSON.stringify([owner.workspaceId, owner.machineId, owner.configId]))
    .digest('hex');

async function exists(targetPath: string): Promise<boolean> {
  return await lstat(targetPath).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  );
}

export class AgentProfileStore {
  private readonly operations = new Map<string, Promise<unknown>>();
  private readonly warnedProfiles = new Set<string>();

  constructor(
    private readonly root = path.join(getLodyDataDir(), 'agent-profiles'),
    private readonly logoutClaude: (
      profile: ResolvedAgentProfile,
      lease: AgentProfileProcessUsage
    ) => Promise<void> = logoutClaudeProfile
  ) {}

  private async ensureRoot(): Promise<string> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    if ((await lstat(this.root)).isSymbolicLink()) {
      throw new Error('Agent profile storage cannot be a symbolic link');
    }
    return await realpath(this.root);
  }

  private async directory(
    agentType: ManagedAccountProfileAgentType,
    profileId: string
  ): Promise<string> {
    z.uuid().parse(profileId);
    const root = await this.ensureRoot();
    const agentRoot = path.join(root, agentType);
    await mkdir(agentRoot, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    if ((await lstat(agentRoot)).isSymbolicLink() || (await realpath(agentRoot)) !== agentRoot) {
      throw new Error('Agent profile storage is not a private directory');
    }
    const directory = path.join(agentRoot, profileId);
    await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    if ((await lstat(directory)).isSymbolicLink() || (await realpath(directory)) !== directory) {
      throw new Error('Agent profile directory is not a private directory');
    }
    return directory;
  }

  private async read(directory: string): Promise<ProfileRecord | undefined> {
    const file = path.join(directory, 'profile.json');
    try {
      if ((await lstat(file)).isSymbolicLink()) throw new Error('Invalid agent profile metadata');
      return ProfileRecordSchema.parse(JSON.parse(await readFile(file, 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      // Raw JSON parser diagnostics may echo untrusted file contents.
      // eslint-disable-next-line preserve-caught-error
      throw new Error('Agent profile metadata could not be read');
    }
  }

  private async write(directory: string, record: ProfileRecord): Promise<void> {
    const temporary = path.join(directory, `profile-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
      await rename(temporary, path.join(directory, 'profile.json'));
    } finally {
      await rm(temporary, { force: true });
    }
  }

  private async writeRemovingTombstone(directory: string): Promise<void> {
    const tombstone = path.join(directory, 'removing.json');
    if (await exists(tombstone)) return;
    const temporary = path.join(directory, `removing-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify({ version: 1, removing: true }), {
        flag: 'wx',
        mode: 0o600,
      });
      await rename(temporary, tombstone);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  private exclusive<T>(id: string, task: () => Promise<T>): Promise<T> {
    const previous = this.operations.get(id) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(task);
    this.operations.set(id, current);
    void current
      .finally(() => {
        if (this.operations.get(id) === current) this.operations.delete(id);
      })
      .catch(() => {});
    return current;
  }

  private assertBinding(
    record: ProfileRecord,
    owner: AgentProfileOwner,
    agentType: ManagedAccountProfileAgentType,
    profile: AgentAccountProfile
  ): void {
    if (
      identity(record) !== identity(owner) ||
      record.agentType !== agentType ||
      JSON.stringify(record.profile) !== JSON.stringify(profile)
    ) {
      throw new Error(
        'This agent account belongs to a different provider connection; add a new provider'
      );
    }
    if (record.state === 'removed') {
      throw new Error('This agent account was removed; add a new provider');
    }
  }

  async resolve(
    workspaceId: string,
    config: Pick<
      AgentConfigMeta,
      | 'id'
      | 'machineId'
      | 'cliType'
      | 'agentType'
      | 'accountProfile'
      | 'profileSharedAssets'
      | 'codexAuth'
      | 'customAcp'
      | 'magpieGatewayUrl'
      | 'brandId'
      | 'runtimeOverrides'
      | 'env'
    >,
    allowPending = false
  ): Promise<ResolvedAgentProfile | undefined> {
    if (!config.accountProfile) return undefined;
    assertManagedAgentAccountProfileConfig(config);
    if (!isManagedAccountProfileAgentType(config.agentType)) {
      throw new Error(`Unsupported agent account profile type: ${config.agentType}`);
    }
    const agentType = config.agentType;
    const profile = AgentAccountProfileSchema.parse(config.accountProfile);
    const owner: AgentProfileOwner = {
      workspaceId,
      machineId: config.machineId,
      configId: config.id,
    };
    const root = await this.ensureRoot();
    const directory = await this.directory(agentType, profile.profileId);
    const bindingPath = path.join(root, `binding-${identity(owner)}.json`);
    try {
      await writeFile(bindingPath, JSON.stringify({ agentType, profileId: profile.profileId }), {
        flag: 'wx',
        mode: 0o600,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    if ((await lstat(bindingPath)).isSymbolicLink()) {
      throw new Error('Invalid agent provider binding');
    }
    const binding = BindingSchema.parse(JSON.parse(await readFile(bindingPath, 'utf8')));
    if (binding.agentType !== agentType || binding.profileId !== profile.profileId) {
      throw new Error('This provider is bound to another account; add a new provider');
    }
    return await this.exclusive(`${agentType}:${profile.profileId}`, async () => {
      if (await exists(path.join(directory, 'removing.json'))) {
        throw new Error('This agent account was removed; add a new provider');
      }
      let record = await this.read(directory);
      if (!record) {
        if (!allowPending) {
          throw new Error('This agent account has not been authenticated on this machine');
        }
        record = {
          version: 1,
          ...owner,
          agentType,
          profile,
          state: 'pending',
        };
        await this.write(directory, record);
      }
      this.assertBinding(record, owner, agentType, profile);
      if (!allowPending && record.state !== 'ready') {
        throw new Error('Authenticate this agent account before starting a session');
      }
      const home = path.join(directory, 'home');
      await mkdir(home, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      });
      if ((await lstat(home)).isSymbolicLink() || (await realpath(home)) !== home) {
        throw new Error('Invalid agent account home');
      }
      return {
        ...owner,
        agentType,
        profile,
        profileDir: directory,
        home: path.resolve(await realpath(home)),
        shareHostAssets: config.profileSharedAssets === true,
      };
    });
  }

  async isReady(resolved: ResolvedAgentProfile): Promise<boolean> {
    const directory = await this.directory(resolved.agentType, resolved.profile.profileId);
    if (await exists(path.join(directory, 'removing.json'))) return false;
    const record = await this.read(directory);
    if (!record) return false;
    this.assertBinding(record, resolved, resolved.agentType, resolved.profile);
    return record.state === 'ready';
  }

  async markReady(resolved: ResolvedAgentProfile): Promise<void> {
    await this.exclusive(`${resolved.agentType}:${resolved.profile.profileId}`, async () => {
      const directory = await this.directory(resolved.agentType, resolved.profile.profileId);
      if (await exists(path.join(directory, 'removing.json'))) {
        throw new Error('This agent account was removed; add a new provider');
      }
      const record = await this.read(directory);
      if (!record) throw new Error('Agent account is unavailable');
      this.assertBinding(record, resolved, resolved.agentType, resolved.profile);
      await this.write(directory, { ...record, state: 'ready' });
    });
  }

  async remove(resolved: ResolvedAgentProfile, options?: { timeoutMs?: number }): Promise<boolean> {
    return await this.exclusive(`${resolved.agentType}:${resolved.profile.profileId}`, async () => {
      const directory = await this.directory(resolved.agentType, resolved.profile.profileId);
      const record = await this.read(directory);
      if (!record) return true;
      if (identity(record) !== identity(resolved)) {
        throw new Error('Agent account owner mismatch');
      }
      if (record.credentialsRemoved) return true;

      await this.writeRemovingTombstone(directory);
      await this.write(directory, { ...record, state: 'removed' });

      if (!(await waitForAgentProfileProcesses(directory, options?.timeoutMs ?? 0))) {
        return false;
      }

      const cleanupProfile: ResolvedAgentProfile = {
        ...resolved,
        profileDir: directory,
        home: path.resolve(path.join(directory, 'home')),
      };

      if (record.agentType === 'claude') {
        const lease = await registerAgentProfileProcess(cleanupProfile, {
          directNative: true,
          cleanup: true,
        });
        try {
          await this.logoutClaude(cleanupProfile, lease);
        } finally {
          await lease();
        }
      }

      await rm(cleanupProfile.home, { recursive: true, force: true });
      await rm(path.join(directory, 'shared-asset-markers'), { recursive: true, force: true });
      await rm(path.join(directory, 'processes'), { recursive: true, force: true });
      await rm(path.join(directory, 'removing.json'), { force: true });
      await this.write(directory, {
        ...record,
        state: 'removed',
        credentialsRemoved: true,
      });
      return true;
    });
  }

  async isAccountBound(owner: AgentProfileOwner): Promise<boolean> {
    if (await this.hasBinding(owner)) return true;
    return (await this.list(owner.workspaceId)).some(
      (profile) => profile.configId === owner.configId && profile.machineId === owner.machineId
    );
  }

  private async hasBinding(owner: AgentProfileOwner): Promise<boolean> {
    try {
      await lstat(path.join(this.root, `binding-${identity(owner)}.json`));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  async list(workspaceId: string): Promise<ResolvedAgentProfile[]> {
    const profiles: ResolvedAgentProfile[] = [];
    for (const agentType of MANAGED_ACCOUNT_PROFILE_AGENT_TYPES) {
      const agentRoot = path.join(this.root, agentType);
      const entries = await readdir(agentRoot, { withFileTypes: true }).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return [];
          throw error;
        }
      );
      for (const entry of entries) {
        if (!entry.isDirectory() || !z.uuid().safeParse(entry.name).success) continue;
        try {
          const directory = await this.directory(agentType, entry.name);
          const record = await this.read(directory);
          if (record?.workspaceId === workspaceId) {
            profiles.push({
              workspaceId: record.workspaceId,
              machineId: record.machineId,
              configId: record.configId,
              agentType: record.agentType,
              profile: record.profile,
              profileDir: directory,
              home: path.resolve(path.join(directory, 'home')),
              shareHostAssets: false,
              credentialsRemoved: record.credentialsRemoved,
            });
          }
        } catch {
          const key = `${agentType}/${entry.name}`;
          if (!this.warnedProfiles.has(key)) {
            this.warnedProfiles.add(key);
            getLogger().warn(`Skipping unreadable agent profile ${key}`);
          }
        }
      }
    }
    return profiles;
  }
}

async function logoutClaudeProfile(
  profile: ResolvedAgentProfile,
  lease: AgentProfileProcessUsage
): Promise<void> {
  const launch = await resolveBuiltinAuthenticationProcessLaunch({
    cliType: 'builtin',
    agentType: 'claude',
    action: 'status',
  }).catch(() => null);
  if (!launch) return;
  const env = scrubInheritedClaudeAuthEnv(
    { ...process.env, CLAUDE_CONFIG_DIR: profile.home },
    { CLAUDE_CONFIG_DIR: profile.home }
  );
  for (const key of Object.keys(env)) {
    if (/^(DYLD_|NODE_OPTIONS$|LD_PRELOAD$|LD_LIBRARY_PATH$)/i.test(key)) {
      delete env[key];
    }
  }
  env.CLAUDE_CONFIG_DIR = profile.home;
  const result = await runCommandTextLegacy(
    {
      command: launch.command,
      args: ['auth', 'logout'],
      env,
      timeout: 20_000,
      check: 'none',
      onSpawned: (child) => lease.recordNativePid(child.pid),
    },
    toShared()
  );
  if (result.code === 0) return;
  const output = `${result.stdout}\n${result.stderr}`;
  if (/not logged in|no active|logged out|not authenticated|no credentials/i.test(output)) {
    return;
  }
  throw new Error('Claude account logout could not complete');
}

let defaultStore: AgentProfileStore | undefined;
export const getAgentProfileStore = (): AgentProfileStore =>
  (defaultStore ??= new AgentProfileStore());
