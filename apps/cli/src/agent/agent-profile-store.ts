import { toShared } from '@/platform/process-options';
import { getLogger } from '@/utils/logger';
import { rm } from 'node:fs/promises';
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

import { scrubInheritedClaudeAuthEnv } from './claude-env-conflict';
import {
  reconcileProfileProcesses,
  registerProfileProcess,
  type ProfileProcessUsage,
} from './profile-process-usage';
import {
  KeyedOperationLock,
  claimOrVerifyBinding,
  ensurePrivateChildDir,
  ensurePrivateHome,
  ensurePrivateRoot,
  hasBindingMarker,
  ownerIdentity,
  pathExists,
  profileHomePath,
  readJsonRecord,
  scanUuidDirectories,
  writeJsonAtomic,
  type CanonicalProfileHome,
  type ProfileOwner,
} from './profile-storage';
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

const BindingSchema = z
  .object({
    agentType: AgentTypeSchema,
    profileId: z.uuid(),
  })
  .strict();

type ProfileRecord = z.infer<typeof ProfileRecordSchema>;
export type AgentProfileOwner = ProfileOwner;

export type ResolvedAgentProfile = AgentProfileOwner & {
  agentType: ManagedAccountProfileAgentType;
  profile: AgentAccountProfile;
  profileDir: string;
  home: CanonicalProfileHome;
  shareHostAssets: boolean;
  credentialsRemoved?: boolean;
};

export class AgentProfileStore {
  private readonly lock = new KeyedOperationLock();
  private readonly warnedProfiles = new Set<string>();

  constructor(
    private readonly root = path.join(getLodyDataDir(), 'agent-profiles'),
    private readonly logoutClaude: (
      profile: ResolvedAgentProfile,
      lease: ProfileProcessUsage
    ) => Promise<void> = logoutClaudeProfile
  ) {}

  private async ensureRoot(): Promise<string> {
    return await ensurePrivateRoot(this.root, 'Agent profile storage cannot be a symbolic link');
  }

  private async directory(
    agentType: ManagedAccountProfileAgentType,
    profileId: string
  ): Promise<string> {
    z.uuid().parse(profileId);
    const root = await this.ensureRoot();
    const agentRoot = await ensurePrivateChildDir(
      root,
      agentType,
      'Agent profile storage is not a private directory'
    );
    return await ensurePrivateChildDir(
      agentRoot,
      profileId,
      'Agent profile directory is not a private directory'
    );
  }

  private read(directory: string): Promise<ProfileRecord | undefined> {
    return readJsonRecord(
      path.join(directory, 'profile.json'),
      ProfileRecordSchema,
      'Agent profile metadata could not be read'
    );
  }

  private write(directory: string, record: ProfileRecord): Promise<void> {
    return writeJsonAtomic(directory, 'profile.json', record);
  }

  private async writeRemovingTombstone(directory: string): Promise<void> {
    const tombstone = path.join(directory, 'removing.json');
    if (await pathExists(tombstone)) return;
    await writeJsonAtomic(directory, 'removing.json', { version: 1, removing: true });
  }

  private assertBinding(
    record: ProfileRecord,
    owner: AgentProfileOwner,
    agentType: ManagedAccountProfileAgentType,
    profile: AgentAccountProfile
  ): void {
    if (
      ownerIdentity(record) !== ownerIdentity(owner) ||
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
    await claimOrVerifyBinding({
      rootDir: root,
      owner,
      expected: { agentType, profileId: profile.profileId },
      schema: BindingSchema,
      matches: (stored, expected) =>
        stored.agentType === expected.agentType && stored.profileId === expected.profileId,
      invalidMessage: 'Invalid agent provider binding',
      mismatchMessage: 'This provider is bound to another account; add a new provider',
    });
    return await this.lock.exclusive(`${agentType}:${profile.profileId}`, async () => {
      if (await pathExists(path.join(directory, 'removing.json'))) {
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
      const home = await ensurePrivateHome(directory, 'Invalid agent account home');
      return {
        ...owner,
        agentType,
        profile,
        profileDir: directory,
        home,
        shareHostAssets: config.profileSharedAssets === true,
      };
    });
  }

  async isReady(resolved: ResolvedAgentProfile): Promise<boolean> {
    const directory = await this.directory(resolved.agentType, resolved.profile.profileId);
    if (await pathExists(path.join(directory, 'removing.json'))) return false;
    const record = await this.read(directory);
    if (!record) return false;
    this.assertBinding(record, resolved, resolved.agentType, resolved.profile);
    return record.state === 'ready';
  }

  async markReady(resolved: ResolvedAgentProfile): Promise<void> {
    await this.lock.exclusive(`${resolved.agentType}:${resolved.profile.profileId}`, async () => {
      const directory = await this.directory(resolved.agentType, resolved.profile.profileId);
      if (await pathExists(path.join(directory, 'removing.json'))) {
        throw new Error('This agent account was removed; add a new provider');
      }
      const record = await this.read(directory);
      if (!record) throw new Error('Agent account is unavailable');
      this.assertBinding(record, resolved, resolved.agentType, resolved.profile);
      await this.write(directory, { ...record, state: 'ready' });
    });
  }

  async remove(resolved: ResolvedAgentProfile): Promise<boolean> {
    return await this.lock.exclusive(
      `${resolved.agentType}:${resolved.profile.profileId}`,
      async () => {
        const directory = await this.directory(resolved.agentType, resolved.profile.profileId);
        const record = await this.read(directory);
        if (!record) return true;
        if (ownerIdentity(record) !== ownerIdentity(resolved)) {
          throw new Error('Agent account owner mismatch');
        }
        if (record.credentialsRemoved) return true;

        await this.writeRemovingTombstone(directory);
        await this.write(directory, { ...record, state: 'removed' });

        if (!(await reconcileProfileProcesses(directory))) {
          return false;
        }

        const cleanupProfile: ResolvedAgentProfile = {
          ...resolved,
          profileDir: directory,
          home: profileHomePath(directory),
        };

        if (record.agentType === 'claude') {
          const lease = await registerProfileProcess(directory, {
            directNative: true,
            cleanup: true,
            errorSubject: 'agent account',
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
      }
    );
  }

  isAccountBound(owner: AgentProfileOwner): Promise<boolean> {
    return hasBindingMarker(this.root, owner);
  }

  async list(workspaceId: string): Promise<ResolvedAgentProfile[]> {
    const profiles: ResolvedAgentProfile[] = [];
    for (const agentType of MANAGED_ACCOUNT_PROFILE_AGENT_TYPES) {
      const profileIds = await scanUuidDirectories(path.join(this.root, agentType));
      for (const profileId of profileIds) {
        try {
          const directory = await this.directory(agentType, profileId);
          const record = await this.read(directory);
          if (record?.workspaceId === workspaceId) {
            profiles.push({
              workspaceId: record.workspaceId,
              machineId: record.machineId,
              configId: record.configId,
              agentType: record.agentType,
              profile: record.profile,
              profileDir: directory,
              home: profileHomePath(directory),
              shareHostAssets: false,
              credentialsRemoved: record.credentialsRemoved,
            });
          }
        } catch {
          const key = `${agentType}/${profileId}`;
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
  lease: ProfileProcessUsage
): Promise<void> {
  // Fail closed when the runtime is unavailable so home/credentials stay intact for retry.
  const launch = await resolveBuiltinAuthenticationProcessLaunch({
    cliType: 'builtin',
    agentType: 'claude',
    action: 'status',
  });
  if (!launch) {
    throw new Error('Claude account logout is unavailable');
  }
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
