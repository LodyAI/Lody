import { toShared } from '@/platform/process-options';
import { getLogger } from '@/utils/logger';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  CodexAuthProfileSchema,
  assertManagedCodexProfileConfig,
  type AgentConfigMeta,
  type CodexAuthProfile,
} from '@lody/shared';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import { runCommandTextLegacy } from '@lody/shared/node/process';

import { FileCodexCredentialVault, type CodexCredentialVault } from './codex-credential-vault';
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
  profileHomePath,
  readJsonRecord,
  scanUuidDirectories,
  writeJsonAtomic,
  type CanonicalProfileHome,
  type ProfileOwner,
} from './profile-storage';
import { resolveBuiltinAuthenticationProcessLaunch } from './setting';

const ProfileRecordSchema = z
  .object({
    version: z.literal(1),
    workspaceId: z.string().min(1),
    machineId: z.string().min(1),
    configId: z.string().min(1),
    profile: CodexAuthProfileSchema,
    state: z.enum(['pending', 'ready', 'removed']),
    authStore: z.enum(['codex-default', 'keyring']).optional(),
    activeGeneration: z.uuid().optional(),
    generations: z.array(z.uuid()),
    credentialsRemoved: z.boolean().optional(),
  })
  .strict();

const BindingSchema = z.object({ profileId: z.uuid() }).strict();

type ProfileRecord = z.infer<typeof ProfileRecordSchema>;
export type CodexProfileOwner = ProfileOwner;
export type ResolvedCodexProfile = CodexProfileOwner & {
  profile: CodexAuthProfile;
  profileDir: string;
  home: CanonicalProfileHome;
  authStore: 'codex-default' | 'keyring';
  shareHostAssets: boolean;
};

function resolveAuthStore(record: ProfileRecord): ResolvedCodexProfile['authStore'] {
  // Ready records written before file-backed login existed have native keyring credentials.
  if (record.authStore) return record.authStore;
  return record.profile.mode === 'chatgpt' && record.state !== 'pending'
    ? 'keyring'
    : 'codex-default';
}

export class CodexProfileStore {
  private readonly lock = new KeyedOperationLock();
  private readonly warnedProfiles = new Set<string>();

  constructor(
    private readonly root = path.join(getLodyDataDir(), 'codex-profiles'),
    private readonly vault: CodexCredentialVault = new FileCodexCredentialVault(
      path.join(root, 'credentials')
    ),
    private readonly logout: (
      profile: ResolvedCodexProfile,
      lease: ProfileProcessUsage
    ) => Promise<void> = logoutNativeProfile
  ) {}

  private async directory(profileId: string): Promise<string> {
    z.uuid().parse(profileId);
    const root = await ensurePrivateRoot(
      this.root,
      'Codex profile storage cannot be a symbolic link'
    );
    return await ensurePrivateChildDir(
      root,
      profileId,
      'Codex profile directory is not a private directory'
    );
  }

  private read(directory: string): Promise<ProfileRecord | undefined> {
    return readJsonRecord(
      path.join(directory, 'profile.json'),
      ProfileRecordSchema,
      'Codex profile metadata could not be read'
    );
  }

  private write(directory: string, record: ProfileRecord): Promise<void> {
    return writeJsonAtomic(directory, 'profile.json', record);
  }

  private assertBinding(
    record: ProfileRecord,
    owner: CodexProfileOwner,
    profile: CodexAuthProfile
  ): void {
    if (
      ownerIdentity(record) !== ownerIdentity(owner) ||
      JSON.stringify(record.profile) !== JSON.stringify(profile)
    ) {
      throw new Error(
        'This Codex account belongs to a different provider connection; add a new provider'
      );
    }
    if (record.state === 'removed') {
      throw new Error('This Codex account was removed; add a new provider');
    }
  }

  async resolve(
    workspaceId: string,
    config: AgentConfigMeta,
    allowPending = false
  ): Promise<ResolvedCodexProfile | undefined> {
    if (!config.codexAuth) return undefined;
    assertManagedCodexProfileConfig(config);
    const profile = CodexAuthProfileSchema.parse(config.codexAuth);
    const owner: CodexProfileOwner = {
      workspaceId,
      machineId: config.machineId,
      configId: config.id,
    };
    const directory = await this.directory(profile.profileId);
    await claimOrVerifyBinding({
      rootDir: path.dirname(directory),
      owner,
      expected: { profileId: profile.profileId },
      schema: BindingSchema,
      matches: (stored, expected) => stored.profileId === expected.profileId,
      invalidMessage: 'Invalid Codex provider binding',
      mismatchMessage: 'This provider is bound to another Codex account; add a new provider',
    });
    return await this.lock.exclusive(profile.profileId, async () => {
      let record = await this.read(directory);
      if (!record) {
        if (!allowPending) {
          throw new Error('This Codex account has not been authenticated on this machine');
        }
        record = {
          version: 1,
          ...owner,
          profile,
          state: 'pending',
          authStore: 'codex-default',
          generations: [],
        };
        await this.write(directory, record);
      }
      this.assertBinding(record, owner, profile);
      if (!allowPending && record.state !== 'ready') {
        throw new Error('Authenticate this Codex account before starting a session');
      }
      const home = await ensurePrivateHome(directory, 'Invalid Codex account home');
      return {
        ...owner,
        profile,
        profileDir: directory,
        home,
        authStore: resolveAuthStore(record),
        shareHostAssets: config.profileSharedAssets === true,
      };
    });
  }

  private credentialId(owner: CodexProfileOwner, profileId: string, generation: string): string {
    return `${ownerIdentity(owner)}:${profileId}:${generation}`;
  }

  async isReady(resolved: ResolvedCodexProfile): Promise<boolean> {
    const record = await this.read(await this.directory(resolved.profile.profileId));
    if (!record) return false;
    this.assertBinding(record, resolved, resolved.profile);
    return record.state === 'ready';
  }

  async withApiKeyCandidate<T>(
    resolved: ResolvedCodexProfile,
    key: string,
    probe: (key: string) => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    if (resolved.profile.mode !== 'api-key') {
      throw new Error('This profile does not use an API key');
    }
    if (!key.trim() || key.length > 8192 || /[\r\n]/.test(key) || key.includes('\0')) {
      throw new Error('Enter a valid API key');
    }
    return await this.lock.exclusive(resolved.profile.profileId, async () => {
      const directory = await this.directory(resolved.profile.profileId);
      const record = await this.read(directory);
      if (!record) throw new Error('Codex account is unavailable');
      this.assertBinding(record, resolved, resolved.profile);
      signal?.throwIfAborted();
      const generation = randomUUID();
      const credentialId = this.credentialId(resolved, resolved.profile.profileId, generation);
      const candidate = { ...record, generations: [...record.generations, generation] };
      // Persist the candidate name before the vault write, so restart cleanup can find it.
      await this.write(directory, candidate);
      try {
        await this.vault.set(credentialId, key.trim());
        signal?.throwIfAborted();
        const result = await probe(key.trim());
        signal?.throwIfAborted();
        await this.write(directory, { ...candidate, activeGeneration: generation, state: 'ready' });
        return result;
      } catch (error) {
        try {
          await this.vault.delete(credentialId);
        } catch {
          // The inactive generation remains durable cleanup work; preserve the authentication failure.
        }
        throw error;
      }
    });
  }

  async apiKey(resolved: ResolvedCodexProfile): Promise<string> {
    const directory = await this.directory(resolved.profile.profileId);
    const record = await this.read(directory);
    if (!record) throw new Error('Codex account is unavailable');
    this.assertBinding(record, resolved, resolved.profile);
    if (record.state !== 'ready' || !record.activeGeneration) {
      throw new Error('Authenticate this Codex account before starting a session');
    }
    const key = await this.vault.get(
      this.credentialId(resolved, resolved.profile.profileId, record.activeGeneration)
    );
    if (!key) throw new Error('The saved API key is unavailable; authenticate this provider again');
    return key;
  }

  async markChatgptReady(resolved: ResolvedCodexProfile): Promise<void> {
    if (resolved.profile.mode !== 'chatgpt') throw new Error('This profile does not use ChatGPT');
    await this.lock.exclusive(resolved.profile.profileId, async () => {
      const directory = await this.directory(resolved.profile.profileId);
      const record = await this.read(directory);
      if (!record) throw new Error('Codex account is unavailable');
      this.assertBinding(record, resolved, resolved.profile);
      await this.write(directory, { ...record, state: 'ready', authStore: resolved.authStore });
    });
  }

  async remove(resolved: ResolvedCodexProfile): Promise<boolean> {
    return this.lock.exclusive(resolved.profile.profileId, async () => {
      const directory = await this.directory(resolved.profile.profileId);
      const record = await this.read(directory);
      if (!record) return true;
      if (ownerIdentity(record) !== ownerIdentity(resolved)) {
        throw new Error('Codex account owner mismatch');
      }
      if (record.credentialsRemoved) return true;
      await this.write(directory, { ...record, state: 'removed', authStore: resolved.authStore });
      if (record.profile.mode === 'chatgpt') {
        if (!(await reconcileProfileProcesses(directory))) return false;
        const lease = await registerProfileProcess(directory, {
          directNative: true,
          cleanup: true,
          errorSubject: 'Codex account',
        });
        try {
          await this.logout(resolved, lease);
        } finally {
          await lease();
        }
      }
      for (const generation of record.generations) {
        await this.vault.delete(this.credentialId(record, record.profile.profileId, generation));
      }
      await rm(path.join(directory, 'shared-asset-markers'), { recursive: true, force: true });
      await this.write(directory, {
        ...record,
        state: 'removed',
        authStore: resolved.authStore,
        generations: [],
        activeGeneration: undefined,
        credentialsRemoved: true,
      });
      return true;
    });
  }

  async reconcileGenerations(resolved: ResolvedCodexProfile): Promise<void> {
    await this.lock.exclusive(resolved.profile.profileId, async () => {
      const directory = await this.directory(resolved.profile.profileId);
      const record = await this.read(directory);
      if (!record || record.profile.mode !== 'api-key') return;
      this.assertBinding(record, resolved, resolved.profile);
      const unused = record.generations.filter(
        (generation) => generation !== record.activeGeneration
      );
      for (const generation of unused) {
        await this.vault.delete(this.credentialId(record, record.profile.profileId, generation));
      }
      if (unused.length) {
        await this.write(directory, {
          ...record,
          generations: record.activeGeneration ? [record.activeGeneration] : [],
        });
      }
    });
  }

  /** Uses the durable binding marker first; scans profiles for legacy rows without one. */
  async isAccountBound(owner: CodexProfileOwner): Promise<boolean> {
    if (await hasBindingMarker(this.root, owner)) return true;
    return (await this.list(owner.workspaceId)).some(
      (profile) => profile.configId === owner.configId && profile.machineId === owner.machineId
    );
  }

  async list(workspaceId: string): Promise<ResolvedCodexProfile[]> {
    const profileIds = await scanUuidDirectories(this.root);
    const profiles: ResolvedCodexProfile[] = [];
    for (const profileId of profileIds) {
      try {
        const directory = await this.directory(profileId);
        const record = await this.read(directory);
        if (record?.workspaceId === workspaceId) {
          profiles.push({
            ...record,
            profileDir: directory,
            home: profileHomePath(directory),
            authStore: resolveAuthStore(record),
            shareHostAssets: false,
          });
        }
      } catch {
        if (!this.warnedProfiles.has(profileId)) {
          this.warnedProfiles.add(profileId);
          getLogger().warn(`Skipping unreadable Codex profile ${profileId}`);
        }
      }
    }
    return profiles;
  }
}

async function logoutNativeProfile(
  profile: ResolvedCodexProfile,
  lease: ProfileProcessUsage
): Promise<void> {
  const launch = await resolveBuiltinAuthenticationProcessLaunch({
    cliType: 'builtin',
    agentType: 'codex',
    action: 'status',
  });
  if (!launch) throw new Error('Codex account cleanup is unavailable');
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      /^(CODEX_|OPENAI_|LODY_CODEX_|DYLD_|NODE_OPTIONS$|LD_PRELOAD$|LD_LIBRARY_PATH$)/i.test(key)
    ) {
      delete env[key];
    }
  }
  env.CODEX_HOME = profile.home;
  try {
    await runCommandTextLegacy(
      {
        command: launch.command,
        args: [
          ...(profile.authStore === 'keyring'
            ? ['-c', 'cli_auth_credentials_store="keyring"']
            : []),
          'logout',
        ],
        env,
        timeout: 20_000,
        check: 'exit-0',
        onSpawned: (child) => lease.recordNativePid(child.pid),
      },
      toShared()
    );
  } catch {
    throw new Error('Codex account cleanup could not complete');
  }
}

let defaultStore: CodexProfileStore | undefined;
export const getCodexProfileStore = (): CodexProfileStore =>
  (defaultStore ??= new CodexProfileStore());
