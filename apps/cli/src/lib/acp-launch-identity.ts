import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  serializeCustomAcpLaunchSpec,
  type AgentConfigCliType,
  type AgentConfigId,
  type AgentConfigMeta,
  type BuiltinRuntimeOverrides,
  type CustomAcpLaunchSpec,
} from '@lody/shared';
import type { SessionConfig, SessionProviderLaunchConfig } from '@/session/types';

/** Fields that define the private Provider launch used by capability probes and config edits. */
export const ACP_LAUNCH_IDENTITY_FIELDS = [
  'cliType',
  'agentType',
  'customAcp',
  'runtimeOverrides',
  'magpieGatewayUrl',
  'env',
  'codexAuth',
  'accountProfile',
  'profileSharedAssets',
  'sessionDefaults',
] as const;

type AcpLaunchIdentityField = (typeof ACP_LAUNCH_IDENTITY_FIELDS)[number];
type AcpLaunchIdentity = Pick<AgentConfigMeta, AcpLaunchIdentityField>;

/** Fields a frozen session launch can verify; sessionDefaults are applied per turn, not launch. */
const SESSION_LAUNCH_IDENTITY_FIELDS = [
  'cliType',
  'agentType',
  'customAcp',
  'runtimeOverrides',
  'magpieGatewayUrl',
  'env',
  'codexAuth',
  'accountProfile',
  'profileSharedAssets',
] as const satisfies readonly (keyof AcpLaunchIdentity)[];

type AcpLaunchFingerprintInput = {
  configId: AgentConfigId;
  cliType: AgentConfigCliType;
  agentType: string;
  env?: Record<string, string>;
  customAcp?: CustomAcpLaunchSpec;
  runtimeOverrides?: BuiltinRuntimeOverrides;
  magpieGatewayUrl?: string;
  codexAuth?: AgentConfigMeta['codexAuth'];
  accountProfile?: AgentConfigMeta['accountProfile'];
  profileSharedAssets?: AgentConfigMeta['profileSharedAssets'];
  sessionDefaults?: AgentConfigMeta['sessionDefaults'];
};

export const acpLaunchIdentity = (
  config: AgentConfigMeta | undefined
): AcpLaunchIdentity | null => {
  if (!config) return null;
  return Object.fromEntries(
    ACP_LAUNCH_IDENTITY_FIELDS.map((field) => [field, config[field]])
  ) as AcpLaunchIdentity;
};

export const acpLaunchIdentityChanged = (
  previous: AgentConfigMeta | undefined,
  next: AgentConfigMeta | undefined
): boolean => !isDeepStrictEqual(acpLaunchIdentity(previous), acpLaunchIdentity(next));

/** Deep copy of the Provider launch fields, before Git credentials enter session env. */
export const snapshotSessionProviderLaunchConfig = (
  config: SessionConfig
): SessionProviderLaunchConfig => ({
  agentConfigId: config.agentConfigId,
  agentCliType: config.agentCliType,
  agentType: config.agentType,
  env: config.env ? { ...config.env } : undefined,
  customAcp: config.customAcp
    ? {
        ...config.customAcp,
        ...(config.customAcp.args ? { args: [...config.customAcp.args] } : {}),
      }
    : undefined,
  runtimeOverrides: config.runtimeOverrides ? structuredClone(config.runtimeOverrides) : undefined,
  magpieGatewayUrl: config.magpieGatewayUrl,
  codexAuth: config.codexAuth ? structuredClone(config.codexAuth) : undefined,
  accountProfile: config.accountProfile ? structuredClone(config.accountProfile) : undefined,
  profileSharedAssets: config.profileSharedAssets,
});

const sessionLaunchIdentity = (config: SessionProviderLaunchConfig) => ({
  cliType: config.agentCliType,
  agentType: config.agentType,
  env: config.env ?? {},
  customAcp: config.customAcp,
  runtimeOverrides: config.runtimeOverrides,
  magpieGatewayUrl: config.magpieGatewayUrl,
  codexAuth: config.codexAuth,
  accountProfile: config.accountProfile,
  profileSharedAssets: config.profileSharedAssets,
});

const providerSessionLaunchIdentity = (config: AcpLaunchIdentity) =>
  Object.fromEntries(SESSION_LAUNCH_IDENTITY_FIELDS.map((field) => [field, config[field]])) as Pick<
    AcpLaunchIdentity,
    (typeof SESSION_LAUNCH_IDENTITY_FIELDS)[number]
  >;

/** Whether a frozen session launch still matches the currently stored Provider launch. */
export const sessionProviderLaunchMatchesConfig = (
  sessionConfig: SessionProviderLaunchConfig,
  providerConfig: AgentConfigMeta | undefined
): boolean => {
  const identity = acpLaunchIdentity(providerConfig);
  return (
    identity !== null &&
    isDeepStrictEqual(sessionLaunchIdentity(sessionConfig), providerSessionLaunchIdentity(identity))
  );
};

// NUL separates field segments and \x01 separates env pairs so equivalent
// env maps produce identical keys and ambiguous separators in values can't
// collide. Env vars on POSIX cannot contain either control character.
export const fingerprintAcpLaunchInputs = (inputs: AcpLaunchFingerprintInput): string => {
  const sortedKeys = inputs.env ? Object.keys(inputs.env).sort() : [];
  const envSerialized = sortedKeys.map((key) => `${key}=${inputs.env![key]}`).join('\x01');
  const customSerialized = inputs.customAcp ? serializeCustomAcpLaunchSpec(inputs.customAcp) : '';
  const runtimeOverrideSerialized = inputs.runtimeOverrides
    ? Object.entries(inputs.runtimeOverrides)
        .filter(([, value]) =>
          Array.isArray(value)
            ? value.length > 0
            : typeof value === 'string' && value.trim().length > 0
        )
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => `${key}=${Array.isArray(value) ? JSON.stringify(value) : value}`)
        .join('\x01')
    : '';
  const dedupeKey = `${inputs.configId}\x00${inputs.cliType}\x00${inputs.agentType}\x00${envSerialized}\x00${customSerialized}\x00${runtimeOverrideSerialized}\x00${inputs.magpieGatewayUrl ?? ''}`;
  return (
    createHash('sha256')
      .update(dedupeKey)
      // The probe applies these, so a cached probe taken under other defaults/profile settings is stale.
      .update(
        `\x00${JSON.stringify({
          sessionDefaults: inputs.sessionDefaults ?? null,
          codexAuth: inputs.codexAuth ?? null,
          accountProfile: inputs.accountProfile ?? null,
          profileSharedAssets: inputs.profileSharedAssets === true,
        })}`
      )
      .digest('hex')
  );
};

/**
 * In-memory identity of everything a capability probe is launched with. Hashed
 * only so the long-lived map does not retain another plaintext copy of the env;
 * it is never persisted, synced, or logged.
 */
export const fingerprintSessionProviderLaunch = (
  configId: AgentConfigId,
  config: SessionProviderLaunchConfig
): string =>
  fingerprintAcpLaunchInputs({
    configId,
    cliType: config.agentCliType,
    agentType: config.agentType,
    env: config.env,
    customAcp: config.customAcp,
    runtimeOverrides: config.runtimeOverrides,
    magpieGatewayUrl: config.magpieGatewayUrl,
    codexAuth: config.codexAuth,
    accountProfile: config.accountProfile,
    profileSharedAssets: config.profileSharedAssets,
  });

export const fingerprintAgentConfigLaunch = (
  configId: AgentConfigId,
  config: AgentConfigMeta,
  options: { includeSessionDefaults?: boolean } = {}
): string =>
  fingerprintAcpLaunchInputs({
    configId,
    cliType: config.cliType,
    agentType: config.agentType,
    env: config.env,
    customAcp: config.customAcp,
    runtimeOverrides: config.runtimeOverrides,
    magpieGatewayUrl: config.magpieGatewayUrl,
    codexAuth: config.codexAuth,
    accountProfile: config.accountProfile,
    profileSharedAssets: config.profileSharedAssets,
    ...(options.includeSessionDefaults ? { sessionDefaults: config.sessionDefaults } : {}),
  });
