import { formatErrorMessage } from '@/utils/format-error';
import type { Logger } from '@/utils/logger';
import {
  AGENT_ACCOUNT_PROFILE_LEGACY_LAUNCH_GUARD,
  isManagedAccountProfileAgentType,
  type AgentAccountProfile,
  type AgentConfigId,
  type AgentConfigMeta,
  type BuiltinRuntimeOverrides,
  type CodexAuthProfile,
  type MachineId,
  type ProviderSetupTask,
} from '@lody/shared';
import {
  AgentProfileStore,
  getAgentProfileStore,
  type ResolvedAgentProfile,
} from './agent-profile-store';
import { syncAgentProfileSharedAssets } from './agent-profile-shared-assets';
import { scrubInheritedClaudeAuthEnv } from './claude-env-conflict';
import { startCodexCredentialBroker } from './codex-credential-broker';
import {
  CodexProfileStore,
  getCodexProfileStore,
  type ResolvedCodexProfile,
} from './codex-profile-store';
import { registerProfileProcess, type ProfileProcessUsage } from './profile-process-usage';
import type { CanonicalProfileHome } from './profile-storage';

export type ResolvedCodexChatgptProfile = Omit<ResolvedCodexProfile, 'profile'> & {
  profile: Extract<CodexAuthProfile, { mode: 'chatgpt' }>;
};

export type ResolvedCodexApiKeyProfile = Omit<ResolvedCodexProfile, 'profile'> & {
  profile: Extract<CodexAuthProfile, { mode: 'api-key' }>;
};

export type ResolvedManagedProfile =
  | { readonly kind: 'codex-chatgpt'; readonly profile: ResolvedCodexChatgptProfile }
  | { readonly kind: 'codex-api-key'; readonly profile: ResolvedCodexApiKeyProfile }
  | { readonly kind: 'agent-oauth'; readonly profile: ResolvedAgentProfile };

export type ManagedProfileExecution =
  | { readonly kind: 'codex-chatgpt'; readonly profile: ResolvedCodexChatgptProfile }
  | {
      readonly kind: 'codex-api-key';
      readonly profile: ResolvedCodexApiKeyProfile;
      readonly candidateKey?: string;
    }
  | { readonly kind: 'agent-oauth'; readonly profile: ResolvedAgentProfile };

export interface PreparedProfileLaunch {
  readonly env: NodeJS.ProcessEnv;
  readonly prependArgs: readonly string[];
  /** Records the spawned OS child PID (must be invoked before spawn exit listeners fire). */
  recordSpawnedPid(pid: number | undefined): void;
  /** Releases broker/lease resources once using liveness guards when a child was spawned. */
  release(): Promise<void>;
}

export class MissingBoundAccountProfileError extends Error {}

export function wrapCodexProfile(
  profile: ResolvedCodexProfile
): Extract<ResolvedManagedProfile, { kind: 'codex-chatgpt' | 'codex-api-key' }> {
  if (profile.profile.mode === 'chatgpt') {
    return { kind: 'codex-chatgpt', profile: profile as ResolvedCodexChatgptProfile };
  }
  return { kind: 'codex-api-key', profile: profile as ResolvedCodexApiKeyProfile };
}

export function wrapAgentProfile(
  profile: ResolvedAgentProfile
): Extract<ResolvedManagedProfile, { kind: 'agent-oauth' }> {
  return { kind: 'agent-oauth', profile };
}

export function toProfileExecution(
  resolved: ResolvedManagedProfile,
  candidateKey?: string
): ManagedProfileExecution {
  if (resolved.kind === 'codex-api-key') {
    return { kind: 'codex-api-key', profile: resolved.profile, candidateKey };
  }
  return resolved;
}

export function getManagedProfileHome(resolved: ResolvedManagedProfile): CanonicalProfileHome {
  return resolved.profile.home;
}

const COMMON_ISOLATION_STRIP_PATTERNS = [
  /^DYLD_/i,
  /^NODE_OPTIONS$/i,
  /^LD_PRELOAD$/i,
  /^LD_LIBRARY_PATH$/i,
];

function deleteMatchingKeys(env: NodeJS.ProcessEnv, patterns: readonly RegExp[]): void {
  for (const key of Object.keys(env)) {
    if (patterns.some((pattern) => pattern.test(key))) {
      delete env[key];
    }
  }
}

export function codexProfileConfig(
  profile: ResolvedCodexProfile,
  baseUrl?: string
): Record<string, unknown> {
  const base = {
    ...(profile.authStore === 'keyring' ? { cli_auth_credentials_store: 'keyring' } : {}),
    check_for_update_on_startup: false,
    shell_environment_policy: {
      inherit: 'all',
      exclude: ['LODY_CODEX_API_KEY'],
    },
  };
  if (profile.profile.mode === 'chatgpt') {
    return {
      ...base,
      forced_login_method: 'chatgpt',
      model_provider: 'openai',
      model_providers: {},
    };
  }
  return {
    ...base,
    model_provider: 'lody',
    model_providers: {
      lody: {
        name: 'Lody custom endpoint',
        base_url: baseUrl ?? 'http://127.0.0.1:1',
        env_key: 'LODY_CODEX_API_KEY',
        wire_api: 'responses',
        requires_openai_auth: false,
      },
    },
  };
}

/**
 * Produces the isolated process environment for a managed account profile.
 * Verified daemon runtime-locator variables (`CODEX_PATH`, `CLAUDE_CODE_EXECUTABLE`,
 * `GROK_PATH`, `GROK_DISABLE_AUTOUPDATER`, `MINIMAX_CODE_PATH`, `MCODE_PATH`,
 * `MINIMAX_CODE_NODE_PATH`, `MCODE_INSTALL_DIR`) are restored only in `prepareProfileSpawn`.
 */
export function buildProfileEnvironment(
  resolved: ResolvedManagedProfile,
  inherited: NodeJS.ProcessEnv
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...inherited };
  if (resolved.kind !== 'agent-oauth') {
    deleteMatchingKeys(env, [
      /^(CODEX_|OPENAI_|LODY_CODEX_|DYLD_|MODEL_PROVIDER$|DEFAULT_AUTH_REQUEST$|NODE_OPTIONS$|LD_PRELOAD$|LD_LIBRARY_PATH$)/i,
    ]);
    const config = JSON.stringify(codexProfileConfig(resolved.profile));
    return {
      ...env,
      CODEX_HOME: resolved.profile.home,
      CODEX_CONFIG: config,
      LODY_CODEX_PROFILE_CONFIG: config,
    };
  }

  deleteMatchingKeys(env, COMMON_ISOLATION_STRIP_PATTERNS);
  const { profile } = resolved;
  switch (profile.agentType) {
    case 'claude': {
      const scrubbed = scrubInheritedClaudeAuthEnv(
        { ...env, CLAUDE_CONFIG_DIR: profile.home },
        { CLAUDE_CONFIG_DIR: profile.home }
      );
      deleteMatchingKeys(scrubbed, [
        /^(CLAUDE_|ANTHROPIC_)/i,
        /^AWS_BEARER_TOKEN_BEDROCK$/i,
        /^CLOUD_ML_REGION$/i,
      ]);
      scrubbed.CLAUDE_CONFIG_DIR = profile.home;
      return scrubbed;
    }
    case 'grok': {
      deleteMatchingKeys(env, [/^(GROK_|XAI_)/i]);
      env.GROK_HOME = profile.home;
      return env;
    }
    case 'minimax': {
      deleteMatchingKeys(env, [/^(MINIMAX_|MCODE_)/i]);
      env.MINIMAX_DATA_DIR = profile.home;
      return env;
    }
  }
}

export async function isProfileReady(
  resolved: ResolvedManagedProfile,
  stores?: { codexStore?: CodexProfileStore; agentStore?: AgentProfileStore }
): Promise<boolean> {
  if (resolved.kind === 'agent-oauth') {
    return await (stores?.agentStore ?? getAgentProfileStore()).isReady(resolved.profile);
  }
  return await (stores?.codexStore ?? getCodexProfileStore()).isReady(resolved.profile);
}

export async function markProfileAuthenticated(
  resolved: ResolvedManagedProfile,
  stores?: { codexStore?: CodexProfileStore; agentStore?: AgentProfileStore }
): Promise<void> {
  if (resolved.kind === 'codex-chatgpt') {
    await (stores?.codexStore ?? getCodexProfileStore()).markChatgptReady(resolved.profile);
    return;
  }
  if (resolved.kind === 'agent-oauth') {
    await (stores?.agentStore ?? getAgentProfileStore()).markReady(resolved.profile);
  }
}

export async function resolveProfileForProvider(
  ctx: { workspaceId: string; machineId: string },
  config:
    | Pick<
        AgentConfigMeta,
        | 'id'
        | 'machineId'
        | 'cliType'
        | 'agentType'
        | 'codexAuth'
        | 'accountProfile'
        | 'profileSharedAssets'
        | 'customAcp'
        | 'magpieGatewayUrl'
        | 'brandId'
        | 'runtimeOverrides'
        | 'env'
      >
    | null
    | undefined,
  options?: { allowPending?: boolean; checkBoundWithoutProfile?: boolean }
): Promise<ResolvedManagedProfile | undefined> {
  if (!config) return undefined;
  const allowPending = options?.allowPending ?? false;
  const checkBound = options?.checkBoundWithoutProfile ?? true;

  if (config.codexAuth) {
    const profile = await getCodexProfileStore().resolve(
      ctx.workspaceId,
      config as AgentConfigMeta,
      allowPending
    );
    return profile ? wrapCodexProfile(profile) : undefined;
  }

  if (config.accountProfile) {
    const profile = await getAgentProfileStore().resolve(ctx.workspaceId, config, allowPending);
    return profile ? wrapAgentProfile(profile) : undefined;
  }

  if (!checkBound || !config.id || config.cliType !== 'builtin') {
    return undefined;
  }

  const owner = { workspaceId: ctx.workspaceId, machineId: ctx.machineId, configId: config.id };
  if (config.agentType === 'codex') {
    if (await getCodexProfileStore().isAccountBound(owner)) {
      throw new MissingBoundAccountProfileError(
        'This Codex provider account reference is missing; restore its configuration'
      );
    }
    return undefined;
  }
  if (isManagedAccountProfileAgentType(config.agentType)) {
    if (await getAgentProfileStore().isAccountBound(owner)) {
      throw new MissingBoundAccountProfileError(
        'This provider account reference is missing; restore its configuration'
      );
    }
  }
  return undefined;
}

export type SessionProfileFreezeConfig = {
  agentConfigId?: AgentConfigId;
  agentCliType: AgentConfigMeta['cliType'];
  agentType: AgentConfigMeta['agentType'];
  codexAuth?: CodexAuthProfile;
  accountProfile?: AgentAccountProfile;
  profileSharedAssets?: boolean;
  customAcp?: AgentConfigMeta['customAcp'];
  runtimeOverrides?: BuiltinRuntimeOverrides;
  magpieGatewayUrl?: string;
  env?: Record<string, string>;
  managedProfile?: ResolvedManagedProfile;
};

export async function freezeSessionProfile(
  ctx: { workspaceId: string; machineId: string },
  config: SessionProfileFreezeConfig,
  getProvider: (id: AgentConfigId) => Promise<AgentConfigMeta | null | undefined>
): Promise<void> {
  const isCodex = config.agentCliType === 'builtin' && config.agentType === 'codex';
  const isAgentProfileCandidate =
    config.agentCliType === 'builtin' && isManagedAccountProfileAgentType(config.agentType);
  if (!isCodex && !isAgentProfileCandidate) return;

  if (config.agentConfigId) {
    const provider = await getProvider(config.agentConfigId);
    if (isCodex) {
      if (config.codexAuth && !provider?.codexAuth) {
        throw new Error('This Codex provider account is no longer available');
      }
      if (provider?.codexAuth) {
        if (
          config.codexAuth &&
          JSON.stringify(config.codexAuth) !== JSON.stringify(provider.codexAuth)
        ) {
          throw new Error('Codex account changed before session launch');
        }
        config.codexAuth = provider.codexAuth;
        if (provider.profileSharedAssets !== undefined) {
          config.profileSharedAssets = provider.profileSharedAssets;
        }
      }
    } else {
      if (config.accountProfile && !provider?.accountProfile) {
        throw new Error('This provider account is no longer available');
      }
      if (provider?.accountProfile) {
        if (
          config.accountProfile &&
          JSON.stringify(config.accountProfile) !== JSON.stringify(provider.accountProfile)
        ) {
          throw new Error('Provider account changed before session launch');
        }
        config.accountProfile = provider.accountProfile;
        if (provider.profileSharedAssets !== undefined) {
          config.profileSharedAssets = provider.profileSharedAssets;
        }
      }
    }
  }

  if (!config.codexAuth && !config.accountProfile) {
    if (config.agentConfigId) {
      await resolveProfileForProvider(ctx, {
        id: config.agentConfigId,
        machineId: ctx.machineId as MachineId,
        cliType: config.agentCliType,
        agentType: config.agentType,
        env: {},
      });
    }
    return;
  }

  if (!config.agentConfigId) {
    throw new Error(
      isCodex
        ? 'A managed Codex account requires a provider'
        : 'A managed account requires a provider'
    );
  }

  config.managedProfile = await resolveProfileForProvider(ctx, {
    id: config.agentConfigId,
    machineId: ctx.machineId as MachineId,
    cliType: config.agentCliType,
    agentType: config.agentType,
    codexAuth: config.codexAuth,
    accountProfile: config.accountProfile,
    profileSharedAssets: config.profileSharedAssets,
    env: config.env ?? {},
    customAcp: config.customAcp,
    runtimeOverrides: config.runtimeOverrides,
    magpieGatewayUrl: config.magpieGatewayUrl,
  });
}

function restoreVerifiedRuntimeEnv(
  resolved: ResolvedManagedProfile,
  env: NodeJS.ProcessEnv,
  inherited: NodeJS.ProcessEnv
): void {
  if (resolved.kind !== 'agent-oauth') {
    if (inherited.CODEX_PATH) env.CODEX_PATH = inherited.CODEX_PATH;
    return;
  }
  switch (resolved.profile.agentType) {
    case 'claude':
      if (inherited.CLAUDE_CODE_EXECUTABLE) {
        env.CLAUDE_CODE_EXECUTABLE = inherited.CLAUDE_CODE_EXECUTABLE;
      }
      break;
    case 'grok':
      if (inherited.GROK_PATH) env.GROK_PATH = inherited.GROK_PATH;
      if (inherited.GROK_DISABLE_AUTOUPDATER) {
        env.GROK_DISABLE_AUTOUPDATER = inherited.GROK_DISABLE_AUTOUPDATER;
      }
      break;
    case 'minimax':
      for (const key of [
        'MINIMAX_CODE_PATH',
        'MCODE_PATH',
        'MINIMAX_CODE_NODE_PATH',
        'MCODE_INSTALL_DIR',
      ] as const) {
        const value = inherited[key];
        if (value && value !== AGENT_ACCOUNT_PROFILE_LEGACY_LAUNCH_GUARD) {
          env[key] = value;
        }
      }
      break;
  }
}

export async function prepareProfileSpawn(
  execution: ManagedProfileExecution,
  inheritedEnv: NodeJS.ProcessEnv,
  options: {
    mode: 'acp' | 'native-auth' | 'probe';
    allowPending?: boolean;
    hostHomeDir?: string;
    logger?: Logger;
    codexStore?: CodexProfileStore;
    agentStore?: AgentProfileStore;
  }
): Promise<PreparedProfileLaunch> {
  const codexStore = options.codexStore ?? getCodexProfileStore();
  const agentStore = options.agentStore ?? getAgentProfileStore();
  const usesLease = execution.kind === 'agent-oauth' || execution.kind === 'codex-chatgpt';
  // Codex ACP runs acp-extension-codex, which owns <token>.native.json via LODY_CODEX_PROCESS_TOKEN.
  const directNative = execution.kind === 'agent-oauth' || options.mode === 'native-auth';

  const lease: ProfileProcessUsage | undefined = usesLease
    ? await registerProfileProcess(execution.profile.profileDir, {
        directNative,
        errorSubject: execution.kind === 'agent-oauth' ? 'agent account' : 'Codex account',
      })
    : undefined;

  let brokerClose: (() => Promise<void>) | undefined;
  try {
    const candidateKey = execution.kind === 'codex-api-key' ? execution.candidateKey : undefined;
    if (!options.allowPending && !candidateKey) {
      const ready = await isProfileReady(execution, { codexStore, agentStore });
      if (!ready) {
        throw new Error(
          execution.kind === 'agent-oauth'
            ? 'This agent account is not ready; authenticate this provider again'
            : 'This Codex account is not ready; authenticate this provider again'
        );
      }
    }

    if (execution.kind === 'agent-oauth' || options.mode !== 'native-auth') {
      await syncAgentProfileSharedAssets({
        agentType: execution.kind === 'agent-oauth' ? execution.profile.agentType : 'codex',
        profileHome: execution.profile.home,
        profileDir: execution.profile.profileDir,
        enabled: execution.profile.shareHostAssets === true,
        ...(options.hostHomeDir ? { hostHomeDir: options.hostHomeDir } : {}),
      });
    }

    const env = buildProfileEnvironment(execution, inheritedEnv);
    restoreVerifiedRuntimeEnv(execution, env, inheritedEnv);

    if (lease && execution.kind === 'codex-chatgpt' && !directNative) {
      env.LODY_CODEX_PROCESS_TOKEN = lease.token;
    }

    const prependArgs: string[] = [];
    if (execution.kind === 'codex-chatgpt' && options.mode === 'native-auth') {
      prependArgs.push('-c', 'forced_login_method="chatgpt"');
    }

    if (execution.kind === 'codex-api-key') {
      const broker = await startCodexCredentialBroker({
        baseUrl: execution.profile.profile.baseUrl,
        apiKey: candidateKey ?? (await codexStore.apiKey(execution.profile)),
      });
      brokerClose = broker.close;
      const config = JSON.stringify(codexProfileConfig(execution.profile, broker.baseUrl));
      env.CODEX_CONFIG = config;
      env.LODY_CODEX_PROFILE_CONFIG = config;
      env.LODY_CODEX_API_KEY = broker.capability;
    }

    let spawnedChildStarted = false;
    let releasePromise: Promise<void> | undefined;

    return {
      env,
      prependArgs,
      recordSpawnedPid(pid) {
        if (pid === undefined) return;
        spawnedChildStarted = true;
        if (directNative) {
          lease?.recordNativePid(pid);
        }
      },
      release() {
        releasePromise ??= (async () => {
          const cleanups: Array<Promise<unknown>> = [];
          if (brokerClose) cleanups.push(brokerClose());
          if (lease) cleanups.push(spawnedChildStarted ? lease() : lease.abandonBeforeSpawn());
          if (!cleanups.length) return;
          const results = await Promise.allSettled(cleanups);
          for (const result of results) {
            if (result.status === 'rejected') {
              options.logger?.warn(
                `Profile spawn resource cleanup failed; retained for recovery (${formatErrorMessage(result.reason)})`
              );
            }
          }
        })();
        return releasePromise;
      },
    };
  } catch (error) {
    const cleanups: Array<Promise<unknown>> = [];
    if (brokerClose) cleanups.push(brokerClose());
    if (lease) cleanups.push(lease.abandonBeforeSpawn());
    await Promise.allSettled(cleanups);
    throw error;
  }
}

export async function reconcileWorkspaceProfiles(options: {
  workspaceId: string;
  machineId: string;
  loadFlockSnapshot: () => Promise<{
    configs: Record<string, AgentConfigMeta | undefined>;
    setups: Record<string, ProviderSetupTask | undefined>;
  }>;
  logger: Logger;
}): Promise<{ needsRetry: boolean }> {
  const codexStore = getCodexProfileStore();
  const agentStore = getAgentProfileStore();

  const [codexProfiles, agentProfiles] = await Promise.all([
    codexStore.list(options.workspaceId).catch(() => {
      options.logger.warn('[provider-setup] Codex profile scan failed; continuing setup queue');
      return null;
    }),
    agentStore.list(options.workspaceId).catch(() => {
      options.logger.warn('[provider-setup] Agent profile scan failed; continuing setup queue');
      return null;
    }),
  ]);

  const localCodex = (codexProfiles ?? []).filter((p) => p.machineId === options.machineId);
  const localAgent = (agentProfiles ?? []).filter((p) => p.machineId === options.machineId);
  if (!localCodex.length && !localAgent.length) {
    return { needsRetry: false };
  }

  const { configs, setups } = await options.loadFlockSnapshot();
  let needsRetry = false;

  for (const profile of localCodex) {
    const config = configs[profile.configId] ?? setups[profile.configId]?.config;
    try {
      if (config?.codexAuth?.profileId === profile.profile.profileId) {
        await codexStore.reconcileGenerations(profile);
      } else if (!(await codexStore.remove(profile))) {
        needsRetry = true;
      }
    } catch {
      needsRetry = true;
      options.logger.debug(
        '[provider-setup] Codex credential cleanup is pending; it will retry on the next scan'
      );
    }
  }

  for (const profile of localAgent) {
    const config = configs[profile.configId] ?? setups[profile.configId]?.config;
    try {
      if (config?.accountProfile?.profileId === profile.profile.profileId) continue;
      if (profile.credentialsRemoved) continue;
      if (!(await agentStore.remove(profile))) {
        needsRetry = true;
      }
    } catch {
      needsRetry = true;
      options.logger.debug(
        '[provider-setup] Agent credential cleanup is pending; it will retry on the next scan'
      );
    }
  }

  return { needsRetry };
}
