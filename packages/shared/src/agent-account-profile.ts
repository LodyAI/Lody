import { z } from 'zod';
import type { BuiltinRuntimeOverrides } from './ai';
import {
  assertManagedCodexProfileConfig,
  encodeCodexProfileConfig,
  type CodexAuthProfile,
} from './codex-auth-profile';

export const MANAGED_ACCOUNT_PROFILE_AGENT_TYPES = [
  'claude',
  'grok',
  'minimax',
] as const;

export type ManagedAccountProfileAgentType =
  (typeof MANAGED_ACCOUNT_PROFILE_AGENT_TYPES)[number];

export function isManagedAccountProfileAgentType(
  agentType: string
): agentType is ManagedAccountProfileAgentType {
  return (MANAGED_ACCOUNT_PROFILE_AGENT_TYPES as readonly string[]).includes(agentType);
}

export const MULTI_ACCOUNT_RESTRICTED_AGENT_TYPES = [
  'antigravity',
  'kimi',
] as const;

export type MultiAccountRestrictedAgentType =
  (typeof MULTI_ACCOUNT_RESTRICTED_AGENT_TYPES)[number];

export function isMultiAccountRestrictedAgentType(
  agentType: string
): agentType is MultiAccountRestrictedAgentType {
  return (MULTI_ACCOUNT_RESTRICTED_AGENT_TYPES as readonly string[]).includes(agentType);
}

/** Public profile references contain no credential or filesystem location. */
export const AgentAccountProfileSchema = z
  .object({
    mode: z.literal('oauth'),
    profileId: z.uuid(),
  })
  .strict();

export type AgentAccountProfile = z.infer<typeof AgentAccountProfileSchema>;

// NUL is never a valid executable path on supported hosts. Older daemons retain
// this override and fail before native login or model startup can fall back to global auth.
export const AGENT_ACCOUNT_PROFILE_LEGACY_LAUNCH_GUARD = '\0lody-account-profile-v1';

export const AGENT_ACCOUNT_PROFILE_GUARD_OVERRIDE_KEY: Partial<
  Record<ManagedAccountProfileAgentType, keyof BuiltinRuntimeOverrides>
> = {
  claude: 'claudeCodeExecutable',
  grok: 'grokPath',
};

export const AGENT_ACCOUNT_PROFILE_GUARD_ENV_KEY: Partial<
  Record<ManagedAccountProfileAgentType, string>
> = {
  minimax: 'MINIMAX_CODE_PATH',
};

export function hasManagedAccountProfile(config: {
  codexAuth?: CodexAuthProfile;
  accountProfile?: AgentAccountProfile;
}): boolean {
  return Boolean(config.codexAuth || config.accountProfile);
}

export function encodeAgentAccountProfileConfig<
  T extends {
    agentType?: string;
    codexAuth?: CodexAuthProfile;
    accountProfile?: AgentAccountProfile;
    runtimeOverrides?: BuiltinRuntimeOverrides;
    env?: Record<string, string>;
  },
>(config: T): T {
  if (config.codexAuth) {
    return encodeCodexProfileConfig(config);
  }
  if (!config.accountProfile || !config.agentType || !isManagedAccountProfileAgentType(config.agentType)) {
    return config;
  }
  const guardKey = AGENT_ACCOUNT_PROFILE_GUARD_OVERRIDE_KEY[config.agentType];
  if (guardKey) {
    return {
      ...config,
      runtimeOverrides: {
        ...config.runtimeOverrides,
        [guardKey]: AGENT_ACCOUNT_PROFILE_LEGACY_LAUNCH_GUARD,
      },
    };
  }
  const guardEnvKey = AGENT_ACCOUNT_PROFILE_GUARD_ENV_KEY[config.agentType];
  if (guardEnvKey) {
    return {
      ...config,
      env: {
        ...config.env,
        [guardEnvKey]: AGENT_ACCOUNT_PROFILE_LEGACY_LAUNCH_GUARD,
      },
    };
  }
  return config;
}

export function stripAgentAccountProfileLegacyGuard(
  agentType: string,
  runtimeOverrides?: BuiltinRuntimeOverrides
): BuiltinRuntimeOverrides | undefined {
  if (!runtimeOverrides) return undefined;
  if (!isManagedAccountProfileAgentType(agentType)) return runtimeOverrides;
  const guardKey = AGENT_ACCOUNT_PROFILE_GUARD_OVERRIDE_KEY[agentType];
  if (!guardKey || runtimeOverrides[guardKey] !== AGENT_ACCOUNT_PROFILE_LEGACY_LAUNCH_GUARD) {
    return runtimeOverrides;
  }
  const next: BuiltinRuntimeOverrides = { ...runtimeOverrides };
  delete next[guardKey];
  return Object.keys(next).length > 0 ? next : undefined;
}

export function stripAgentAccountProfileLegacyEnvGuard(
  agentType: string,
  env: Record<string, string>
): Record<string, string> {
  if (!isManagedAccountProfileAgentType(agentType)) return env;
  const guardEnvKey = AGENT_ACCOUNT_PROFILE_GUARD_ENV_KEY[agentType];
  if (!guardEnvKey || env[guardEnvKey] !== AGENT_ACCOUNT_PROFILE_LEGACY_LAUNCH_GUARD) {
    return env;
  }
  const next = { ...env };
  delete next[guardEnvKey];
  return next;
}

const COMMON_PROTECTED_ENV = new Set([
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'DBUS_SESSION_BUS_ADDRESS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'NODE_OPTIONS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
]);

function isProtectedEnvForAgent(
  agentType: ManagedAccountProfileAgentType,
  key: string
): boolean {
  const upper = key.toUpperCase();
  if (COMMON_PROTECTED_ENV.has(upper) || /^DYLD_/i.test(key)) return true;
  switch (agentType) {
    case 'claude':
      return (
        /^(CLAUDE_|ANTHROPIC_)/i.test(key) ||
        upper === 'AWS_BEARER_TOKEN_BEDROCK' ||
        upper === 'CLOUD_ML_REGION'
      );
    case 'grok':
      return /^(GROK_|XAI_)/i.test(key);
    case 'minimax':
      return /^(MINIMAX_|MCODE_)/i.test(key);
  }
}

function hasDisallowedRuntimeOverride(
  runtimeOverrides: BuiltinRuntimeOverrides | undefined
): boolean {
  if (!runtimeOverrides) return false;
  return Object.values(runtimeOverrides).some((value) => value !== undefined);
}

export function assertManagedAgentAccountProfileConfig(config: {
  cliType: string;
  agentType: string;
  codexAuth?: CodexAuthProfile;
  accountProfile?: AgentAccountProfile;
  profileSharedAssets?: boolean;
  customAcp?: unknown;
  magpieGatewayUrl?: string;
  brandId?: string;
  runtimeOverrides?: BuiltinRuntimeOverrides;
  env?: Record<string, string | undefined>;
}): void {
  if (
    config.profileSharedAssets !== undefined &&
    typeof config.profileSharedAssets !== 'boolean'
  ) {
    throw new Error('Shared host assets flag must be a boolean');
  }
  if (config.codexAuth) {
    if (config.accountProfile) {
      throw new Error('An agent configuration cannot carry both Codex and generic account profiles');
    }
    assertManagedCodexProfileConfig(config);
    return;
  }
  if (!config.accountProfile) {
    if (config.profileSharedAssets) {
      throw new Error('Shared host assets require an isolated account profile');
    }
    return;
  }
  AgentAccountProfileSchema.parse(config.accountProfile);
  if (
    config.cliType !== 'builtin' ||
    !isManagedAccountProfileAgentType(config.agentType) ||
    config.customAcp ||
    config.magpieGatewayUrl ||
    config.brandId ||
    hasDisallowedRuntimeOverride(config.runtimeOverrides)
  ) {
    throw new Error('Managed account profiles require the managed agent runtime');
  }
  const agentType = config.agentType;
  if (Object.keys(config.env ?? {}).some((key) => isProtectedEnvForAgent(agentType, key))) {
    throw new Error('Additional environment variables cannot override a managed account connection');
  }
}
