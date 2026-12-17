import { z } from 'zod';
import type { BuiltinRuntimeOverrides } from './ai';
import {
  COMMON_PROTECTED_ENV,
  CODEX_PROFILE_LEGACY_LAUNCH_GUARD,
  assertManagedCodexProfileConfig,
  hasDisallowedRuntimeOverride,
  isCodexProtectedEnv,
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

export const ISOLATED_PROFILE_AGENT_TYPES = [
  'codex',
  ...MANAGED_ACCOUNT_PROFILE_AGENT_TYPES,
] as const;

export type IsolatedProfileAgentType = (typeof ISOLATED_PROFILE_AGENT_TYPES)[number];

export function isIsolatedProfileAgentType(
  agentType: string
): agentType is IsolatedProfileAgentType {
  return (ISOLATED_PROFILE_AGENT_TYPES as readonly string[]).includes(agentType);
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

export const AGENT_ACCOUNT_PROFILE_LEGACY_LAUNCH_GUARD = '\0lody-account-profile-v1';

type LegacyLaunchGuard =
  | {
      readonly kind: 'runtimeOverride';
      readonly key: keyof BuiltinRuntimeOverrides;
      readonly sentinel: string;
    }
  | {
      readonly kind: 'env';
      readonly key: string;
      readonly sentinel: string;
    };

type IsolatedAgentPolicy = {
  readonly legacyGuard: LegacyLaunchGuard;
  readonly isProtectedEnv: (key: string, upper: string) => boolean;
};

const ISOLATED_AGENT_POLICIES: Record<IsolatedProfileAgentType, IsolatedAgentPolicy> = {
  codex: {
    legacyGuard: {
      kind: 'runtimeOverride',
      key: 'codexPath',
      sentinel: CODEX_PROFILE_LEGACY_LAUNCH_GUARD,
    },
    isProtectedEnv: (key) => isCodexProtectedEnv(key),
  },
  claude: {
    legacyGuard: {
      kind: 'runtimeOverride',
      key: 'claudeCodeExecutable',
      sentinel: AGENT_ACCOUNT_PROFILE_LEGACY_LAUNCH_GUARD,
    },
    isProtectedEnv: (key, upper) =>
      /^(CLAUDE_|ANTHROPIC_)/i.test(key) ||
      upper === 'AWS_BEARER_TOKEN_BEDROCK' ||
      upper === 'CLOUD_ML_REGION',
  },
  grok: {
    legacyGuard: {
      kind: 'runtimeOverride',
      key: 'grokPath',
      sentinel: AGENT_ACCOUNT_PROFILE_LEGACY_LAUNCH_GUARD,
    },
    isProtectedEnv: (key) => /^(GROK_|XAI_)/i.test(key),
  },
  minimax: {
    legacyGuard: {
      kind: 'env',
      key: 'MINIMAX_CODE_PATH',
      sentinel: AGENT_ACCOUNT_PROFILE_LEGACY_LAUNCH_GUARD,
    },
    isProtectedEnv: (key) => /^(MINIMAX_|MCODE_)/i.test(key),
  },
};

const AGENT_ACCOUNT_KINDS = ['custom-api', 'isolated', 'isolated-shared', 'gateway'] as const;
export type AgentAccountKind = (typeof AGENT_ACCOUNT_KINDS)[number];

export const isAgentAccountKind = (value: unknown): value is AgentAccountKind =>
  AGENT_ACCOUNT_KINDS.some((kind) => kind === value);

/** For display only. Undefined means the machine's own sign-in. */
export function resolveAgentAccountKind(config: {
  accountKind?: AgentAccountKind;
  magpieGatewayUrl?: string;
  codexAuth?: CodexAuthProfile;
  accountProfile?: AgentAccountProfile;
  profileSharedAssets?: boolean;
}): AgentAccountKind | undefined {
  if (config.magpieGatewayUrl) return 'gateway';
  if (config.codexAuth?.mode === 'api-key') return 'custom-api';
  if (hasManagedAccountProfile(config))
    return config.profileSharedAssets ? 'isolated-shared' : 'isolated';
  return config.accountKind;
}

export function hasManagedAccountProfile(config: {
  codexAuth?: CodexAuthProfile;
  accountProfile?: AgentAccountProfile;
}): boolean {
  return Boolean(config.codexAuth || config.accountProfile);
}

function resolvePolicyAgentType(config: {
  agentType?: string;
  codexAuth?: CodexAuthProfile;
  accountProfile?: AgentAccountProfile;
}): IsolatedProfileAgentType | undefined {
  if (config.codexAuth) return 'codex';
  if (config.accountProfile && config.agentType && isManagedAccountProfileAgentType(config.agentType)) {
    return config.agentType;
  }
  return undefined;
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
  const policyAgent = resolvePolicyAgentType(config);
  if (!policyAgent) return config;
  const guard = ISOLATED_AGENT_POLICIES[policyAgent].legacyGuard;
  if (guard.kind === 'runtimeOverride') {
    return {
      ...config,
      runtimeOverrides: {
        ...config.runtimeOverrides,
        [guard.key]: guard.sentinel,
      },
    };
  }
  return {
    ...config,
    env: {
      ...config.env,
      [guard.key]: guard.sentinel,
    },
  };
}

export function stripManagedProfileLegacyGuards<
  T extends {
    agentType: string;
    codexAuth?: CodexAuthProfile;
    accountProfile?: AgentAccountProfile;
    runtimeOverrides?: BuiltinRuntimeOverrides;
    env: Record<string, string>;
  },
>(config: T): T {
  const policyAgent = resolvePolicyAgentType(config);
  if (!policyAgent) return config;
  const guard = ISOLATED_AGENT_POLICIES[policyAgent].legacyGuard;
  if (guard.kind === 'runtimeOverride') {
    if (config.runtimeOverrides?.[guard.key] !== guard.sentinel) return config;
    const nextOverrides: BuiltinRuntimeOverrides = { ...config.runtimeOverrides };
    delete nextOverrides[guard.key];
    if (hasDisallowedRuntimeOverride(nextOverrides)) {
      return { ...config, runtimeOverrides: nextOverrides };
    }
    const nextConfig = { ...config };
    delete nextConfig.runtimeOverrides;
    return nextConfig;
  }
  if (config.env[guard.key] !== guard.sentinel) return config;
  const nextEnv = { ...config.env };
  delete nextEnv[guard.key];
  return { ...config, env: nextEnv };
}

function isProtectedEnvForAgent(
  agentType: ManagedAccountProfileAgentType,
  key: string
): boolean {
  const upper = key.toUpperCase();
  if (COMMON_PROTECTED_ENV.has(upper) || /^DYLD_/i.test(key)) return true;
  return ISOLATED_AGENT_POLICIES[agentType].isProtectedEnv(key, upper);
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
