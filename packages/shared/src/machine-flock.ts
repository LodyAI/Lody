import { isSensitiveAcpConfigOptionId } from './acp-config-option-sensitivity';
import { readPluginAnnotations } from './plugins/annotations';
import { isMagpieGatewayUrl, normalizeMagpieGateway } from './magpie-import';
import { MemoryAssociationSchema, type MemoryAssociation } from './memory-provider';
import { normalizeRemoteRepoRef } from './git-host';
import type { RateLimit } from 'acp-extension-core';
import { CodexAuthProfileSchema } from './codex-auth-profile';
import {
  AgentAccountProfileSchema,
  assertManagedAgentAccountProfileConfig,
  encodeAgentAccountProfileConfig,
  hasManagedAccountProfile,
  stripManagedProfileLegacyGuards,
  isAgentAccountKind,
} from './agent-account-profile';
import {
  getAcpCapabilityCacheKey,
  hasBuiltinRuntimeOverrideValues,
  hasPersistedBuiltinRuntimeOverrides,
  isAutoRegisteredBuiltinAgentType,
  isBuiltinRuntimeOverrides,
  isBuiltinAgentType,
  isCustomAcpLaunchSpec,
  type AcpCapabilityCacheEntry,
  type AgentConfigCliType,
  type AgentType,
  type AutoRegisteredBuiltinAgentType,
  type CliType,
} from './ai';
import { isAcpModelCapabilities, type AcpModelCapabilities } from './acp-model-capabilities';
import {
  getAcpConfigOptionStructureKey,
  getAcpConfigOptionsShapeId,
  isAcpModelConfigOptions,
  isAcpModelConfigOptionsShape,
  toAcpModelConfigOptions,
  type AcpModelConfigOptions,
  type AcpModelConfigOptionsShape,
} from './acp-model-config-options';
import type { AcpConfigOptionSummary } from './ai';
import type { AgentConfigId, MachineId, McpServerId, SessionId, WorkspaceId } from './ids';
import type { LocalProjectWorktreeCleanupItem, LocalProjectWorktreeCleanupResult } from './message';
import type {
  LocalProjectId,
  LocalProjectMeta,
  WorktreeCleanupScriptConfig,
  WorktreeSetupScriptConfig,
} from './project';
import {
  getRateLimitEntryKey,
  type AgentConfigMeta,
  type SessionLaunchConfig,
  type SessionMeta,
} from './schema';
import {
  McpMachineReadinessSchema,
  mcpConnectionFingerprint,
  type McpMachineReadiness,
} from './mcp-readiness';
import {
  normalizeMcpDefaultSelection,
  type McpDefaultSelection,
  type WorkspaceMcpServerMeta,
} from './workspace-mcp';

export const MACHINE_FLOCK_DOC_STREAM_SEGMENT = 'mf';

export const getMachineFlockDocId = (workspaceId: WorkspaceId, machineId: MachineId): string =>
  `${workspaceId}:${MACHINE_FLOCK_DOC_STREAM_SEGMENT}:${machineId}`;

export const isMachineFlockDocId = (value: string): boolean => {
  const parts = value.split(':');
  return (
    parts.length === 3 &&
    parts[0] !== '' &&
    parts[1] === MACHINE_FLOCK_DOC_STREAM_SEGMENT &&
    parts[2] !== ''
  );
};

export const parseMachineFlockDocId = (
  value: string
): { workspaceId: WorkspaceId; machineId: MachineId } | undefined => {
  if (!isMachineFlockDocId(value)) {
    return undefined;
  }
  const [workspaceId, , machineId] = value.split(':');
  return {
    workspaceId: workspaceId as WorkspaceId,
    machineId: machineId as MachineId,
  };
};

export type MachineArchiveSessionCommand = {
  v: 1;
  requestedAt: number;
  requestedBy?: string;
};

export type MachineDeleteSessionCommand = {
  v: 1;
  requestedAt: number;
  repoFullName?: string;
  branchName?: string;
  baseBranchName?: string;
  localProjectId?: LocalProjectId;
  originalRootPath?: string;
  isWorktree?: true;
  keptWorktreePath?: string;
};

export type MachineDeleteLocalProjectCommand = {
  v: 1;
  requestedAt: number;
  requestedBy?: string;
  projectName?: string;
  originalRootPath?: string;
  cleanupWorktrees?: true;
  status?: 'completed';
  cleanupResult?: LocalProjectWorktreeCleanupResult;
};

export const buildMachineDeleteLocalProjectCommand = (options: {
  requestedAt: number;
  requestedBy?: string;
  projectName?: string;
  originalRootPath?: string;
  cleanupWorktrees?: boolean;
}): MachineDeleteLocalProjectCommand => ({
  v: 1,
  requestedAt: options.requestedAt,
  ...(options.requestedBy ? { requestedBy: options.requestedBy } : {}),
  ...(options.projectName ? { projectName: options.projectName } : {}),
  ...(options.originalRootPath ? { originalRootPath: options.originalRootPath } : {}),
  ...(options.cleanupWorktrees ? { cleanupWorktrees: true } : {}),
});

export type AgentConfigListSummary = Pick<
  AgentConfigMeta,
  'id' | 'machineId' | 'name' | 'description' | 'cliType' | 'agentType' | 'brandId'
>;

export const PROVIDER_SETUP_STATUSES = [
  'queued',
  'preparing-runtime',
  'verifying',
  'awaiting-auth',
  'failed',
] as const;
export type ProviderSetupStatus = (typeof PROVIDER_SETUP_STATUSES)[number];

export type ProviderSetupFailureCode =
  | 'runtime-unavailable'
  | 'runtime-install-failed'
  | 'verification-failed';

export const PROVIDER_SETUP_FAILURE_DETAIL_MAX_LENGTH = 240;

/**
 * Normalizes a machine-produced failure message before persisting it into a
 * synced ProviderSetupTask row. Strips control characters, redacts URLs and
 * credential-shaped values, and caps the length so transient auth material can
 * never leak into Flock state.
 */
export const sanitizeProviderSetupFailureDetail = (raw: string | undefined): string | undefined => {
  if (!raw) return undefined;
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f\s]+/g, ' ')
    .replace(/\b(?:https?|wss?):\/\/\S+/gi, '[redacted-url]')
    .replace(/\b(bearer|basic)\s+[^\s,;]+/gi, '$1 [redacted]')
    .replace(
      /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|token|secret|password|authorization|oauth[_-]?code)\s*([:=])\s*[^\s,;]+/gi,
      '$1$2[redacted]'
    )
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|xox[baprs]-[A-Za-z0-9-]{8,})\b/g,
      '[redacted]'
    )
    .trim();
  if (!cleaned) return undefined;
  if (cleaned.length <= PROVIDER_SETUP_FAILURE_DETAIL_MAX_LENGTH) return cleaned;
  return `${cleaned.slice(0, PROVIDER_SETUP_FAILURE_DETAIL_MAX_LENGTH - 1).trimEnd()}…`;
};

/**
 * Durable intent to create a managed builtin provider on one machine.
 *
 * The final AgentConfig stays nested here and is not discoverable by session
 * creation until the owning machine publishes it after a successful live
 * probe. Provider authorization URLs, codes, and tokens must never be added to
 * this row.
 */
export type ProviderSetupTask = {
  v: 1;
  id: AgentConfigId;
  machineId: MachineId;
  config: AgentConfigMeta;
  status: ProviderSetupStatus;
  attempt: number;
  createdAt: number;
  updatedAt: number;
  failureCode?: ProviderSetupFailureCode;
  failureDetail?: string;
};

/**
 * Convergent cancellation intent for a provider setup id.
 *
 * This marker remains after the setup row is removed so a target machine that
 * published the matching config concurrently can causally delete it after sync.
 */
export type ProviderSetupCancellation = {
  v: 1;
  id: AgentConfigId;
  machineId: MachineId;
  cancelledAt: number;
};

/**
 * Record that the user removed a managed builtin provider on this machine.
 *
 * Startup auto-registration of builtin providers only knows whether a config is
 * currently in the list; it cannot tell "never created" from "just removed by the
 * user". Without this record a removed Kimi/Grok/Claude/Codex comes back on the
 * next start. Re-adding a provider of the same type must clear the record --
 * adding it explicitly retracts the earlier removal.
 *
 * The provider type lives in the key and the machine is the flock doc itself, so
 * the value carries only the timestamp.
 */
export type BuiltinAgentOptOut = {
  v: 1;
  removedAt: number;
};

/**
 * Sorbet's machine-wide store, mirrored as descriptors so a client that cannot
 * ask the machine still draws its Providers, endpoints and model catalog.
 *
 * One machine's Sorbet store serves every config on it: the data directory is
 * machine-scoped and a config only authorizes a caller. The rows therefore carry
 * no config id — one store, one mirror — and the machine's own Flock doc supplies
 * the machine half of the key.
 *
 * A descriptor is never a secret: a credential is `{ providerId, type }`, the
 * same pair Machine RPC lists. Endpoint names, base URLs and model ids are
 * machine metadata a workspace member can already infer from a session, while
 * the key that authenticates them stays in Sorbet's store.
 */
export type SorbetMirrorCredential = { providerId: string; type: string };
export type SorbetMirrorProviderProtocol =
  | 'anthropic-messages'
  | 'openai-responses'
  | 'openai-completions';
export type SorbetMirrorProviderAuthMode = 'api_key' | 'optional' | 'none';
export type SorbetMirrorProviderKind = 'custom' | 'local';
/**
 * A custom Provider as the machine holds it. Each model keeps its id and name
 * only: curated fields (context window, reasoning, catalog refs) stay Sorbet's,
 * and a client that cannot write the store has nothing to do with them.
 */
export type SorbetMirrorProvider = {
  id: string;
  name: string;
  protocol: SorbetMirrorProviderProtocol;
  baseUrl: string;
  authMode?: SorbetMirrorProviderAuthMode;
  kind?: SorbetMirrorProviderKind;
  presetId?: string;
  models: Array<{ id: string; name?: string }>;
};
/** One selectable model, by the `providerId/modelId` selector a session uses. */
export type SorbetMirrorModel = {
  selector: string;
  providerId: string;
  modelId: string;
  displayName: string;
};
/**
 * When the machine last read this family out of its Sorbet store. A reader uses
 * it to say how old the mirror is instead of presenting it as a live answer;
 * the daemon renews it on a whole hour of unchanged content so an idle machine
 * still shows a bounded staleness rather than a write every probe.
 */
export type SorbetMirrorStamp = { v: 1; mirroredAt: number };

export type SorbetMirrorProviderAccount = {
  id: string;
  baseProviderId: string;
  name: string;
};

export type SorbetMirrorCredentials = SorbetMirrorStamp & {
  credentials: SorbetMirrorCredential[];
};
export type SorbetMirrorProviders = SorbetMirrorStamp & { providers: SorbetMirrorProvider[] };
export type SorbetMirrorAccounts = SorbetMirrorStamp & {
  accounts: SorbetMirrorProviderAccount[];
};
export type SorbetMirrorModels = SorbetMirrorStamp & { models: SorbetMirrorModel[] };

/** What one successful read of the machine's store puts in the Flock. */
export type SorbetStoreMirror = {
  credentials: readonly SorbetMirrorCredential[];
  providers: readonly SorbetMirrorProvider[];
  accounts?: readonly SorbetMirrorProviderAccount[];
  models: readonly SorbetMirrorModel[];
};

/** The mirror families a reader got, each stamped with its own read time. */
export type MachineFlockSorbetStore = {
  credentials?: SorbetMirrorCredentials;
  providers?: SorbetMirrorProviders;
  accounts?: SorbetMirrorAccounts;
  models?: SorbetMirrorModels;
};

export type MachineFlockDotlodyPathKey = ['dotlodyPath'];
export type MachineFlockArchiveSessionCommandKey = ['cmd', 'archiveSession', SessionId];
export type MachineFlockDeleteSessionCommandKey = ['cmd', 'deleteSession', SessionId];
export type MachineFlockDeleteLocalProjectCommandKey = [
  'cmd',
  'deleteLocalProject',
  LocalProjectId,
];
export type MachineFlockLocalProjectKey = ['localProject', LocalProjectId];
export type MachineFlockMemoryKey = ['memory', string, string];
export type MachineFlockAgentConfigKey = ['agentConfig', AgentConfigId];
export type MachineFlockProviderSetupKey = ['providerSetup', AgentConfigId];
export type MachineFlockProviderSetupCancellationKey = ['providerSetupCancellation', AgentConfigId];
export type MachineFlockAgentConfigIndexKey = ['agentConfigIndex', AgentConfigId];
export type MachineFlockAcpCapabilityKey = ['acpCapability', AgentConfigId];
export type MachineFlockSorbetCredentialsKey = ['sorbetStore', 'credentials'];
export type MachineFlockSorbetProvidersKey = ['sorbetStore', 'providers'];
export type MachineFlockSorbetAccountsKey = ['sorbetStore', 'accounts'];
export type MachineFlockSorbetModelsKey = ['sorbetStore', 'models'];
export type MachineFlockSorbetStoreKey =
  | MachineFlockSorbetCredentialsKey
  | MachineFlockSorbetProvidersKey
  | MachineFlockSorbetAccountsKey
  | MachineFlockSorbetModelsKey;
/** Per-model controls an agent config's adapter declared (`AcpModelCapabilities`). */
export type MachineFlockAcpModelCapabilityKey = ['acpModelCapability', AgentConfigId];
/** Which stored option list one model has (`AcpModelConfigOptions`). */
export type MachineFlockAcpModelConfigOptionsKey = ['acpModelConfigOptions', AgentConfigId, string];
/** One option list shared by every model of a config that reported it. */
export type MachineFlockAcpModelConfigOptionsShapeKey = [
  'acpModelConfigOptionsShape',
  AgentConfigId,
  string,
];
/** @deprecated Compatibility read for rate limits written before provider-scoped quotas. */
export type MachineFlockLegacyRateLimitKey = ['rateLimit', CliType, string];
export type MachineFlockProviderRateLimitKey = ['rateLimit', AgentConfigId, string, string];
export type MachineFlockRateLimitKey =
  | MachineFlockLegacyRateLimitKey
  | MachineFlockProviderRateLimitKey;
export type MachineFlockBuiltinAgentOptOutKey = [
  'builtinAgentOptOut',
  AutoRegisteredBuiltinAgentType,
];
/** Credential-free MCP observation by this machine's owner; see `mcp-readiness.ts`. */
export type MachineFlockMcpReadinessKey = ['mcpReadiness', McpServerId];
/** This machine's default MCP server selection; absent inherits workspace defaults. */
export type MachineFlockMcpDefaultKey = ['mcpDefault'];
/** @deprecated Compatibility read/cleanup only. New writers must not store launch config per session. */
export type MachineFlockSessionLaunchConfigKey = ['sessionLaunchConfig', SessionId];

export type MachineFlockKey =
  | MachineFlockMemoryKey
  | MachineFlockDotlodyPathKey
  | MachineFlockArchiveSessionCommandKey
  | MachineFlockDeleteSessionCommandKey
  | MachineFlockDeleteLocalProjectCommandKey
  | MachineFlockLocalProjectKey
  | MachineFlockAgentConfigKey
  | MachineFlockProviderSetupKey
  | MachineFlockProviderSetupCancellationKey
  | MachineFlockAgentConfigIndexKey
  | MachineFlockAcpCapabilityKey
  | MachineFlockSorbetStoreKey
  | MachineFlockAcpModelCapabilityKey
  | MachineFlockAcpModelConfigOptionsKey
  | MachineFlockAcpModelConfigOptionsShapeKey
  | MachineFlockRateLimitKey
  | MachineFlockBuiltinAgentOptOutKey
  | MachineFlockMcpReadinessKey
  | MachineFlockMcpDefaultKey
  | MachineFlockSessionLaunchConfigKey;

export type ParsedMachineFlockKey =
  | { kind: 'memory'; key: MachineFlockMemoryKey; providerId: string; memoryId: string }
  | { kind: 'dotlodyPath'; key: MachineFlockDotlodyPathKey }
  | {
      kind: 'archiveSessionCommand';
      key: MachineFlockArchiveSessionCommandKey;
      sessionId: SessionId;
    }
  | {
      kind: 'deleteSessionCommand';
      key: MachineFlockDeleteSessionCommandKey;
      sessionId: SessionId;
    }
  | {
      kind: 'deleteLocalProjectCommand';
      key: MachineFlockDeleteLocalProjectCommandKey;
      localProjectId: LocalProjectId;
    }
  | { kind: 'localProject'; key: MachineFlockLocalProjectKey; localProjectId: LocalProjectId }
  | { kind: 'agentConfig'; key: MachineFlockAgentConfigKey; agentConfigId: AgentConfigId }
  | {
      kind: 'providerSetup';
      key: MachineFlockProviderSetupKey;
      providerSetupId: AgentConfigId;
    }
  | {
      kind: 'providerSetupCancellation';
      key: MachineFlockProviderSetupCancellationKey;
      providerSetupId: AgentConfigId;
    }
  | {
      kind: 'agentConfigIndex';
      key: MachineFlockAgentConfigIndexKey;
      agentConfigId: AgentConfigId;
    }
  | {
      kind: 'acpCapability';
      key: MachineFlockAcpCapabilityKey;
      configId: AgentConfigId;
    }
  | { kind: 'sorbetStoreCredentials'; key: MachineFlockSorbetCredentialsKey }
  | { kind: 'sorbetStoreProviders'; key: MachineFlockSorbetProvidersKey }
  | { kind: 'sorbetStoreAccounts'; key: MachineFlockSorbetAccountsKey }
  | { kind: 'sorbetStoreModels'; key: MachineFlockSorbetModelsKey }
  | {
      kind: 'acpModelCapability';
      key: MachineFlockAcpModelCapabilityKey;
      configId: AgentConfigId;
    }
  | {
      kind: 'acpModelConfigOptions';
      key: MachineFlockAcpModelConfigOptionsKey;
      configId: AgentConfigId;
      modelId: string;
    }
  | {
      kind: 'acpModelConfigOptionsShape';
      key: MachineFlockAcpModelConfigOptionsShapeKey;
      configId: AgentConfigId;
      shapeId: string;
    }
  | {
      kind: 'rateLimit';
      key: MachineFlockRateLimitKey;
      agentConfigId: AgentConfigId | null;
      cliType: string;
      limitId: string;
    }
  | {
      kind: 'builtinAgentOptOut';
      key: MachineFlockBuiltinAgentOptOutKey;
      agentType: AutoRegisteredBuiltinAgentType;
    }
  | { kind: 'mcpReadiness'; key: MachineFlockMcpReadinessKey; mcpServerId: McpServerId }
  | { kind: 'mcpDefault'; key: MachineFlockMcpDefaultKey }
  | {
      kind: 'sessionLaunchConfig';
      key: MachineFlockSessionLaunchConfigKey;
      sessionId: SessionId;
    };

export const machineFlockKeys = {
  memory: (providerId: string, memoryId: string): MachineFlockMemoryKey => [
    'memory',
    providerId,
    memoryId,
  ],
  dotlodyPath: (): MachineFlockDotlodyPathKey => ['dotlodyPath'],
  archiveSessionCommand: (sessionId: SessionId): MachineFlockArchiveSessionCommandKey => [
    'cmd',
    'archiveSession',
    sessionId,
  ],
  deleteSessionCommand: (sessionId: SessionId): MachineFlockDeleteSessionCommandKey => [
    'cmd',
    'deleteSession',
    sessionId,
  ],
  deleteLocalProjectCommand: (
    localProjectId: LocalProjectId
  ): MachineFlockDeleteLocalProjectCommandKey => ['cmd', 'deleteLocalProject', localProjectId],
  localProject: (localProjectId: LocalProjectId): MachineFlockLocalProjectKey => [
    'localProject',
    localProjectId,
  ],
  agentConfig: (agentConfigId: AgentConfigId): MachineFlockAgentConfigKey => [
    'agentConfig',
    agentConfigId,
  ],
  providerSetup: (providerSetupId: AgentConfigId): MachineFlockProviderSetupKey => [
    'providerSetup',
    providerSetupId,
  ],
  providerSetupCancellation: (
    providerSetupId: AgentConfigId
  ): MachineFlockProviderSetupCancellationKey => ['providerSetupCancellation', providerSetupId],
  agentConfigIndex: (agentConfigId: AgentConfigId): MachineFlockAgentConfigIndexKey => [
    'agentConfigIndex',
    agentConfigId,
  ],
  acpCapability: (configId: AgentConfigId): MachineFlockAcpCapabilityKey => [
    'acpCapability',
    configId,
  ],
  sorbetStoreCredentials: (): MachineFlockSorbetCredentialsKey => ['sorbetStore', 'credentials'],
  sorbetStoreProviders: (): MachineFlockSorbetProvidersKey => ['sorbetStore', 'providers'],
  sorbetStoreAccounts: (): MachineFlockSorbetAccountsKey => ['sorbetStore', 'accounts'],
  sorbetStoreModels: (): MachineFlockSorbetModelsKey => ['sorbetStore', 'models'],
  acpModelCapability: (configId: AgentConfigId): MachineFlockAcpModelCapabilityKey => [
    'acpModelCapability',
    configId,
  ],
  acpModelConfigOptions: (
    configId: AgentConfigId,
    modelId: string
  ): MachineFlockAcpModelConfigOptionsKey => ['acpModelConfigOptions', configId, modelId],
  acpModelConfigOptionsShape: (
    configId: AgentConfigId,
    shapeId: string
  ): MachineFlockAcpModelConfigOptionsShapeKey => ['acpModelConfigOptionsShape', configId, shapeId],
  rateLimit: (
    agentConfigId: AgentConfigId,
    cliType: string,
    limitId: string
  ): MachineFlockProviderRateLimitKey => ['rateLimit', agentConfigId, cliType, limitId],
  /** @deprecated Compatibility helper for rows written before provider-scoped quotas. */
  legacyRateLimit: (cliType: CliType, limitId: string): MachineFlockLegacyRateLimitKey => [
    'rateLimit',
    cliType,
    limitId,
  ],
  builtinAgentOptOut: (
    agentType: AutoRegisteredBuiltinAgentType
  ): MachineFlockBuiltinAgentOptOutKey => ['builtinAgentOptOut', agentType],
  mcpReadiness: (mcpServerId: McpServerId): MachineFlockMcpReadinessKey => [
    'mcpReadiness',
    mcpServerId,
  ],
  mcpDefault: (): MachineFlockMcpDefaultKey => ['mcpDefault'],
  /** @deprecated Compatibility read/cleanup only. New writers must not store launch config per session. */
  sessionLaunchConfig: (sessionId: SessionId): MachineFlockSessionLaunchConfigKey => [
    'sessionLaunchConfig',
    sessionId,
  ],
} as const;

export const parseMachineFlockKey = (
  key: readonly unknown[]
): ParsedMachineFlockKey | undefined => {
  if (key.length === 1 && key[0] === 'dotlodyPath') {
    return { kind: 'dotlodyPath', key: machineFlockKeys.dotlodyPath() };
  }

  if (
    key.length === 3 &&
    key[0] === 'cmd' &&
    key[1] === 'archiveSession' &&
    isNonEmptyString(key[2])
  ) {
    const sessionId = key[2] as SessionId;
    return {
      kind: 'archiveSessionCommand',
      key: machineFlockKeys.archiveSessionCommand(sessionId),
      sessionId,
    };
  }

  if (
    key.length === 3 &&
    key[0] === 'cmd' &&
    key[1] === 'deleteSession' &&
    isNonEmptyString(key[2])
  ) {
    const sessionId = key[2] as SessionId;
    return {
      kind: 'deleteSessionCommand',
      key: machineFlockKeys.deleteSessionCommand(sessionId),
      sessionId,
    };
  }

  if (
    key.length === 3 &&
    key[0] === 'cmd' &&
    key[1] === 'deleteLocalProject' &&
    isNonEmptyString(key[2])
  ) {
    const localProjectId = key[2] as LocalProjectId;
    return {
      kind: 'deleteLocalProjectCommand',
      key: machineFlockKeys.deleteLocalProjectCommand(localProjectId),
      localProjectId,
    };
  }

  if (key.length === 2 && key[0] === 'localProject' && isNonEmptyString(key[1])) {
    const localProjectId = key[1] as LocalProjectId;
    return {
      kind: 'localProject',
      key: machineFlockKeys.localProject(localProjectId),
      localProjectId,
    };
  }

  if (
    key.length === 3 &&
    key[0] === 'memory' &&
    isNonEmptyString(key[1]) &&
    isNonEmptyString(key[2])
  ) {
    return {
      kind: 'memory',
      key: machineFlockKeys.memory(key[1], key[2]),
      providerId: key[1],
      memoryId: key[2],
    };
  }

  if (key.length === 2 && key[0] === 'agentConfig' && isNonEmptyString(key[1])) {
    const agentConfigId = key[1] as AgentConfigId;
    return {
      kind: 'agentConfig',
      key: machineFlockKeys.agentConfig(agentConfigId),
      agentConfigId,
    };
  }

  if (key.length === 2 && key[0] === 'providerSetup' && isNonEmptyString(key[1])) {
    const providerSetupId = key[1] as AgentConfigId;
    return {
      kind: 'providerSetup',
      key: machineFlockKeys.providerSetup(providerSetupId),
      providerSetupId,
    };
  }

  if (key.length === 2 && key[0] === 'providerSetupCancellation' && isNonEmptyString(key[1])) {
    const providerSetupId = key[1] as AgentConfigId;
    return {
      kind: 'providerSetupCancellation',
      key: machineFlockKeys.providerSetupCancellation(providerSetupId),
      providerSetupId,
    };
  }

  if (key.length === 2 && key[0] === 'agentConfigIndex' && isNonEmptyString(key[1])) {
    const agentConfigId = key[1] as AgentConfigId;
    return {
      kind: 'agentConfigIndex',
      key: machineFlockKeys.agentConfigIndex(agentConfigId),
      agentConfigId,
    };
  }

  if (key.length === 2 && key[0] === 'acpModelCapability' && isNonEmptyString(key[1])) {
    const configId = key[1] as AgentConfigId;
    return {
      kind: 'acpModelCapability',
      key: machineFlockKeys.acpModelCapability(configId),
      configId,
    };
  }

  if (
    key.length === 3 &&
    key[0] === 'acpModelConfigOptions' &&
    isNonEmptyString(key[1]) &&
    isNonEmptyString(key[2])
  ) {
    const configId = key[1] as AgentConfigId;
    return {
      kind: 'acpModelConfigOptions',
      key: machineFlockKeys.acpModelConfigOptions(configId, key[2]),
      configId,
      modelId: key[2],
    };
  }

  if (
    key.length === 3 &&
    key[0] === 'acpModelConfigOptionsShape' &&
    isNonEmptyString(key[1]) &&
    isNonEmptyString(key[2])
  ) {
    const configId = key[1] as AgentConfigId;
    return {
      kind: 'acpModelConfigOptionsShape',
      key: machineFlockKeys.acpModelConfigOptionsShape(configId, key[2]),
      configId,
      shapeId: key[2],
    };
  }

  if (key.length === 2 && key[0] === 'acpCapability' && isNonEmptyString(key[1])) {
    const configId = key[1] as AgentConfigId;
    return {
      kind: 'acpCapability',
      key: machineFlockKeys.acpCapability(configId),
      configId,
    };
  }

  if (key.length === 2 && key[0] === 'sorbetStore' && key[1] === 'credentials') {
    return { kind: 'sorbetStoreCredentials', key: machineFlockKeys.sorbetStoreCredentials() };
  }

  if (key.length === 2 && key[0] === 'sorbetStore' && key[1] === 'providers') {
    return { kind: 'sorbetStoreProviders', key: machineFlockKeys.sorbetStoreProviders() };
  }

  if (key.length === 2 && key[0] === 'sorbetStore' && key[1] === 'accounts') {
    return { kind: 'sorbetStoreAccounts', key: machineFlockKeys.sorbetStoreAccounts() };
  }

  if (key.length === 2 && key[0] === 'sorbetStore' && key[1] === 'models') {
    return { kind: 'sorbetStoreModels', key: machineFlockKeys.sorbetStoreModels() };
  }

  if (key.length === 3 && key[0] === 'rateLimit' && isCliType(key[1]) && isNonEmptyString(key[2])) {
    return {
      kind: 'rateLimit',
      key: machineFlockKeys.legacyRateLimit(key[1], key[2]),
      agentConfigId: null,
      cliType: key[1],
      limitId: key[2],
    };
  }

  if (
    key.length === 4 &&
    key[0] === 'rateLimit' &&
    isNonEmptyString(key[1]) &&
    isNonEmptyString(key[2]) &&
    isNonEmptyString(key[3])
  ) {
    const agentConfigId = key[1] as AgentConfigId;
    return {
      kind: 'rateLimit',
      key: machineFlockKeys.rateLimit(agentConfigId, key[2], key[3]),
      agentConfigId,
      cliType: key[2],
      limitId: key[3],
    };
  }

  if (
    key.length === 2 &&
    key[0] === 'builtinAgentOptOut' &&
    typeof key[1] === 'string' &&
    isAutoRegisteredBuiltinAgentType(key[1])
  ) {
    return {
      kind: 'builtinAgentOptOut',
      key: machineFlockKeys.builtinAgentOptOut(key[1]),
      agentType: key[1],
    };
  }

  if (key.length === 2 && key[0] === 'mcpReadiness' && isNonEmptyString(key[1])) {
    const mcpServerId = key[1] as McpServerId;
    return { kind: 'mcpReadiness', key: machineFlockKeys.mcpReadiness(mcpServerId), mcpServerId };
  }

  if (key.length === 1 && key[0] === 'mcpDefault') {
    return { kind: 'mcpDefault', key: machineFlockKeys.mcpDefault() };
  }

  if (key.length === 2 && key[0] === 'sessionLaunchConfig' && isNonEmptyString(key[1])) {
    const sessionId = key[1] as SessionId;
    return {
      kind: 'sessionLaunchConfig',
      key: machineFlockKeys.sessionLaunchConfig(sessionId),
      sessionId,
    };
  }

  return undefined;
};

export type MachineFlockRow =
  | { key: MachineFlockMemoryKey; value: MemoryAssociation }
  | { key: MachineFlockDotlodyPathKey; value: string }
  | { key: MachineFlockArchiveSessionCommandKey; value: MachineArchiveSessionCommand }
  | { key: MachineFlockDeleteSessionCommandKey; value: MachineDeleteSessionCommand }
  | {
      key: MachineFlockDeleteLocalProjectCommandKey;
      value: MachineDeleteLocalProjectCommand;
    }
  | { key: MachineFlockLocalProjectKey; value: LocalProjectMeta }
  | { key: MachineFlockAgentConfigKey; value: AgentConfigMeta }
  | { key: MachineFlockProviderSetupKey; value: ProviderSetupTask }
  | {
      key: MachineFlockProviderSetupCancellationKey;
      value: ProviderSetupCancellation;
    }
  | { key: MachineFlockAgentConfigIndexKey; value: AgentConfigListSummary }
  | { key: MachineFlockAcpCapabilityKey; value: AcpCapabilityCacheEntry }
  | { key: MachineFlockSorbetCredentialsKey; value: SorbetMirrorCredentials }
  | { key: MachineFlockSorbetProvidersKey; value: SorbetMirrorProviders }
  | { key: MachineFlockSorbetAccountsKey; value: SorbetMirrorAccounts }
  | { key: MachineFlockSorbetModelsKey; value: SorbetMirrorModels }
  | { key: MachineFlockAcpModelCapabilityKey; value: AcpModelCapabilities }
  | { key: MachineFlockAcpModelConfigOptionsKey; value: AcpModelConfigOptions }
  | { key: MachineFlockAcpModelConfigOptionsShapeKey; value: AcpModelConfigOptionsShape }
  | { key: MachineFlockRateLimitKey; value: RateLimit }
  | { key: MachineFlockBuiltinAgentOptOutKey; value: BuiltinAgentOptOut }
  | { key: MachineFlockMcpReadinessKey; value: McpMachineReadiness }
  | { key: MachineFlockMcpDefaultKey; value: McpDefaultSelection }
  | { key: MachineFlockSessionLaunchConfigKey; value: SessionLaunchConfig };

export type MachineFlockRowId = string & { __brand: 'MachineFlockRowId' };
export type MachineFlockRowMap = Record<MachineFlockRowId, MachineFlockRow>;

export type MachineFlockScanRow = {
  readonly key: readonly unknown[];
  readonly value?: unknown;
};

export type MachineFlockEvent = MachineFlockScanRow;

export type MachineFlockScanOptions = {
  readonly prefix?: readonly unknown[];
};

export type MachineFlockReadableFlock = {
  scan(options?: MachineFlockScanOptions): Iterable<MachineFlockScanRow>;
};

export type MachineFlockWritableFlock = MachineFlockReadableFlock & {
  set(key: MachineFlockKey, value: unknown, timestamp?: number): void;
  delete(key: MachineFlockKey, timestamp?: number): void;
  commit(): void;
};

export const serializeMachineFlockKey = (key: MachineFlockKey): MachineFlockRowId =>
  JSON.stringify(key) as MachineFlockRowId;

export type MachineFlockRowFamily =
  | 'memory'
  | 'dotlodyPath'
  | 'archiveSessionCommand'
  | 'deleteSessionCommand'
  | 'deleteLocalProjectCommand'
  | 'localProject'
  | 'agentConfig'
  | 'providerSetup'
  | 'providerSetupCancellation'
  | 'agentConfigIndex'
  | 'acpCapability'
  | 'sorbetStore'
  | 'acpModelCapability'
  | 'acpModelConfigOptions'
  | 'acpModelConfigOptionsShape'
  | 'rateLimit'
  | 'builtinAgentOptOut'
  | 'mcpReadiness'
  | 'mcpDefault'
  | 'sessionLaunchConfig';

const MACHINE_FLOCK_ROW_FAMILY_PREFIXES: Record<MachineFlockRowFamily, readonly unknown[]> = {
  memory: ['memory'],
  dotlodyPath: ['dotlodyPath'],
  archiveSessionCommand: ['cmd', 'archiveSession'],
  deleteSessionCommand: ['cmd', 'deleteSession'],
  deleteLocalProjectCommand: ['cmd', 'deleteLocalProject'],
  localProject: ['localProject'],
  agentConfig: ['agentConfig'],
  providerSetup: ['providerSetup'],
  providerSetupCancellation: ['providerSetupCancellation'],
  agentConfigIndex: ['agentConfigIndex'],
  acpCapability: ['acpCapability'],
  sorbetStore: ['sorbetStore'],
  acpModelCapability: ['acpModelCapability'],
  acpModelConfigOptions: ['acpModelConfigOptions'],
  acpModelConfigOptionsShape: ['acpModelConfigOptionsShape'],
  rateLimit: ['rateLimit'],
  builtinAgentOptOut: ['builtinAgentOptOut'],
  mcpReadiness: ['mcpReadiness'],
  mcpDefault: ['mcpDefault'],
  sessionLaunchConfig: ['sessionLaunchConfig'],
};

export type ReadMachineFlockRowsOptions = {
  readonly families?: readonly MachineFlockRowFamily[];
  readonly prefixes?: readonly (readonly unknown[])[];
};

function getMachineFlockScanPrefixes(
  options: ReadMachineFlockRowsOptions | undefined
): readonly (readonly unknown[])[] | null {
  const prefixes: readonly (readonly unknown[])[] = [
    ...(options?.prefixes ?? []),
    ...(options?.families?.map((family) => MACHINE_FLOCK_ROW_FAMILY_PREFIXES[family]) ?? []),
  ];
  if (prefixes.length === 0) return null;
  const seen = new Set<string>();
  return prefixes.filter((prefix) => {
    const serialized = JSON.stringify(prefix);
    if (seen.has(serialized)) return false;
    seen.add(serialized);
    return true;
  });
}

export function readMachineFlockRowsFromFlock(
  flock: MachineFlockReadableFlock,
  options?: ReadMachineFlockRowsOptions
): MachineFlockRowMap {
  const rows: MachineFlockRowMap = {};
  const prefixes = getMachineFlockScanPrefixes(options);
  const scans = prefixes?.map((prefix) => flock.scan({ prefix })) ?? [flock.scan()];
  for (const scan of scans) {
    for (const row of scan) {
      const parsed = parseMachineFlockRow(row.key, row.value);
      if (!parsed) {
        continue;
      }
      rows[serializeMachineFlockKey(parsed.key)] = parsed;
    }
  }
  return rows;
}

export function getMachineFlockDotlodyPath(rows: MachineFlockRowMap): string | undefined {
  const row = rows[serializeMachineFlockKey(machineFlockKeys.dotlodyPath())];
  if (!row || row.key[0] !== 'dotlodyPath' || typeof row.value !== 'string') {
    return undefined;
  }
  return row.value;
}

const isMachineFlockLocalProjectRow = (
  row: MachineFlockRow
): row is Extract<MachineFlockRow, { key: MachineFlockLocalProjectKey }> =>
  row.key[0] === 'localProject';

const isMachineFlockDeleteLocalProjectCommandRow = (
  row: MachineFlockRow
): row is Extract<MachineFlockRow, { key: MachineFlockDeleteLocalProjectCommandKey }> =>
  row.key[0] === 'cmd' && row.key[1] === 'deleteLocalProject';

const isMachineFlockAcpCapabilityRow = (
  row: MachineFlockRow
): row is Extract<MachineFlockRow, { key: MachineFlockAcpCapabilityKey }> =>
  row.key[0] === 'acpCapability';

const isMachineFlockAcpModelCapabilityRow = (
  row: MachineFlockRow
): row is Extract<MachineFlockRow, { key: MachineFlockAcpModelCapabilityKey }> =>
  row.key[0] === 'acpModelCapability';

const isMachineFlockAcpModelConfigOptionsRow = (
  row: MachineFlockRow
): row is Extract<MachineFlockRow, { key: MachineFlockAcpModelConfigOptionsKey }> =>
  row.key[0] === 'acpModelConfigOptions';

const isMachineFlockAcpModelConfigOptionsShapeRow = (
  row: MachineFlockRow
): row is Extract<MachineFlockRow, { key: MachineFlockAcpModelConfigOptionsShapeKey }> =>
  row.key[0] === 'acpModelConfigOptionsShape';

const isMachineFlockAgentConfigRow = (
  row: MachineFlockRow
): row is Extract<MachineFlockRow, { key: MachineFlockAgentConfigKey }> =>
  row.key[0] === 'agentConfig';

const isMachineFlockProviderSetupRow = (
  row: MachineFlockRow
): row is Extract<MachineFlockRow, { key: MachineFlockProviderSetupKey }> =>
  row.key[0] === 'providerSetup';

const isMachineFlockProviderSetupCancellationRow = (
  row: MachineFlockRow
): row is Extract<MachineFlockRow, { key: MachineFlockProviderSetupCancellationKey }> =>
  row.key[0] === 'providerSetupCancellation';

const isMachineFlockRateLimitRow = (
  row: MachineFlockRow
): row is Extract<MachineFlockRow, { key: MachineFlockRateLimitKey }> => row.key[0] === 'rateLimit';

function getProviderRateLimitKeys(
  rows: MachineFlockRowMap,
  agentConfigId: AgentConfigId
): MachineFlockProviderRateLimitKey[] {
  return Object.values(rows).flatMap((row) => {
    if (!isMachineFlockRateLimitRow(row)) return [];
    const parsed = parseMachineFlockKey(row.key);
    return parsed?.kind === 'rateLimit' && parsed.agentConfigId === agentConfigId
      ? [parsed.key as MachineFlockProviderRateLimitKey]
      : [];
  });
}

const isMachineFlockBuiltinAgentOptOutRow = (
  row: MachineFlockRow
): row is Extract<MachineFlockRow, { key: MachineFlockBuiltinAgentOptOutKey }> =>
  row.key[0] === 'builtinAgentOptOut';

export function getMachineFlockLocalProjects(
  rows: MachineFlockRowMap
): Record<LocalProjectId, LocalProjectMeta> {
  const localProjects: Record<LocalProjectId, LocalProjectMeta> = {};
  for (const row of Object.values(rows)) {
    if (!isMachineFlockLocalProjectRow(row)) {
      continue;
    }
    localProjects[row.key[1]] = row.value;
  }
  return localProjects;
}

export function getMachineFlockDeleteLocalProjectEntries(
  rows: MachineFlockRowMap
): Array<[LocalProjectId, MachineDeleteLocalProjectCommand]> {
  const entries: Array<[LocalProjectId, MachineDeleteLocalProjectCommand]> = [];
  for (const row of Object.values(rows)) {
    if (!isMachineFlockDeleteLocalProjectCommandRow(row)) {
      continue;
    }
    entries.push([row.key[2], row.value]);
  }
  return entries;
}

export function getMachineFlockDeleteLocalProjectIds(
  rows: MachineFlockRowMap
): Set<LocalProjectId> {
  return new Set(
    getMachineFlockDeleteLocalProjectEntries(rows).map(([localProjectId]) => localProjectId)
  );
}

/**
 * Row families a capability reader asks for, so per-model controls are never
 * dropped by a reader that forgot the second family.
 */
export const ACP_CAPABILITY_ROW_FAMILIES = [
  'acpCapability',
  'acpModelCapability',
  'acpModelConfigOptions',
  'acpModelConfigOptionsShape',
] as const;

/**
 * Merged entries keyed by the stored capability row and then by the stored
 * declaration, so an unchanged pair keeps one object identity across the
 * incremental row updates the renderer re-merges on.
 */
const mergedAcpCapabilityEntries = new WeakMap<
  AcpCapabilityCacheEntry,
  WeakMap<AcpModelCapabilities, AcpCapabilityCacheEntry>
>();

const withDeclaredModelControls = (
  entry: AcpCapabilityCacheEntry,
  declaration: AcpModelCapabilities
): AcpCapabilityCacheEntry => {
  let byDeclaration = mergedAcpCapabilityEntries.get(entry);
  if (!byDeclaration) {
    byDeclaration = new WeakMap();
    mergedAcpCapabilityEntries.set(entry, byDeclaration);
  }
  let merged = byDeclaration.get(declaration);
  if (!merged) {
    merged = { ...entry, declaredModelControls: declaration.models };
    byDeclaration.set(declaration, merged);
  }
  return merged;
};

// Readers rebuild the merged entry on every read; keep its identity while the
// observed lists are unchanged so React consumers do not re-render.
const observedAcpCapabilityEntries = new WeakMap<
  AcpCapabilityCacheEntry,
  { signature: string; merged: AcpCapabilityCacheEntry }
>();

const withObservedModelConfigOptions = (
  entry: AcpCapabilityCacheEntry,
  observed: Record<string, AcpConfigOptionSummary[]>,
  sourceVersions: Record<string, string>
): AcpCapabilityCacheEntry => {
  const signature = JSON.stringify(
    Object.keys(observed)
      .sort()
      .map((modelId) => [modelId, sourceVersions[modelId], observed[modelId]])
  );
  const cached = observedAcpCapabilityEntries.get(entry);
  if (cached?.signature === signature) return cached.merged;
  const merged = {
    ...entry,
    observedModelConfigOptions: observed,
    observedModelConfigOptionSourceVersions: sourceVersions,
  };
  observedAcpCapabilityEntries.set(entry, { signature, merged });
  return merged;
};

/**
 * Capability entries by cache key. When the rows include the config's
 * `acpModelCapability` row for the same source version, the entry carries its
 * per-model controls as `declaredModelControls`, so every reader resolves effort
 * and Fast for the selected model rather than the probed one. The config's
 * `acpModelConfigOptions` rows are attached as `observedModelConfigOptions`
 * whatever their source version: an older answer for a model is still closer
 * than another model's snapshot, and the next answer replaces it.
 */
export function getMachineFlockAcpCapabilities(
  rows: MachineFlockRowMap
): Record<string, AcpCapabilityCacheEntry> {
  const capabilities: Record<string, AcpCapabilityCacheEntry> = {};
  for (const row of Object.values(rows)) {
    if (isMachineFlockAcpCapabilityRow(row)) {
      capabilities[getAcpCapabilityCacheKey(row.key[1])] = row.value;
    }
  }
  for (const row of Object.values(rows)) {
    if (!isMachineFlockAcpModelCapabilityRow(row)) continue;
    const key = getAcpCapabilityCacheKey(row.key[1]);
    const entry = capabilities[key];
    if (entry && entry.sourceVersion === row.value.sourceVersion) {
      capabilities[key] = withDeclaredModelControls(entry, row.value);
    }
  }
  const shapes = new Map<string, AcpConfigOptionSummary[]>();
  for (const row of Object.values(rows)) {
    if (isMachineFlockAcpModelConfigOptionsShapeRow(row)) {
      shapes.set(JSON.stringify([row.key[1], row.key[2]]), row.value.configOptions);
    }
  }
  const observedByKey = new Map<
    string,
    { lists: Record<string, AcpConfigOptionSummary[]>; sourceVersions: Record<string, string> }
  >();
  for (const row of Object.values(rows)) {
    if (!isMachineFlockAcpModelConfigOptionsRow(row)) continue;
    const key = getAcpCapabilityCacheKey(row.key[1]);
    // A pointer whose shape has not synced yet is unknown, not an empty list.
    const configOptions = shapes.get(JSON.stringify([row.key[1], row.value.shape]));
    if (!capabilities[key] || !configOptions) continue;
    const observed = observedByKey.get(key) ?? { lists: {}, sourceVersions: {} };
    observed.lists[row.key[2]] = configOptions;
    observed.sourceVersions[row.key[2]] = row.value.sourceVersion;
    observedByKey.set(key, observed);
  }
  for (const [key, observed] of observedByKey) {
    const entry = capabilities[key];
    if (entry) {
      capabilities[key] = withObservedModelConfigOptions(
        entry,
        observed.lists,
        observed.sourceVersions
      );
    }
  }
  return capabilities;
}

export function getMachineFlockAgentConfigs(
  rows: MachineFlockRowMap
): Record<AgentConfigId, AgentConfigMeta> {
  const agentConfigs: Record<AgentConfigId, AgentConfigMeta> = {};
  for (const row of Object.values(rows)) {
    if (!isMachineFlockAgentConfigRow(row)) {
      continue;
    }
    agentConfigs[row.key[1]] = row.value;
  }
  return agentConfigs;
}

export function getMachineFlockProviderSetups(
  rows: MachineFlockRowMap
): Record<AgentConfigId, ProviderSetupTask> {
  const providerSetups: Record<AgentConfigId, ProviderSetupTask> = {};
  for (const row of Object.values(rows)) {
    if (!isMachineFlockProviderSetupRow(row)) {
      continue;
    }
    providerSetups[row.key[1]] = row.value;
  }
  return providerSetups;
}

export function getMachineFlockProviderSetupCancellations(
  rows: MachineFlockRowMap
): Record<AgentConfigId, ProviderSetupCancellation> {
  const cancellations: Record<AgentConfigId, ProviderSetupCancellation> = {};
  for (const row of Object.values(rows)) {
    if (!isMachineFlockProviderSetupCancellationRow(row)) {
      continue;
    }
    cancellations[row.key[1]] = row.value;
  }
  return cancellations;
}

export function applyProviderSetupCancellationToFlock(
  flock: MachineFlockWritableFlock,
  cancellation: ProviderSetupCancellation,
  nowMs: number = cancellation.cancelledAt
): boolean {
  const rows = readMachineFlockRowsFromFlock(flock, {
    prefixes: [
      machineFlockKeys.providerSetupCancellation(cancellation.id),
      machineFlockKeys.providerSetup(cancellation.id),
    ],
    families: ['agentConfig', 'builtinAgentOptOut', 'rateLimit'],
  });
  const existingCancellation = getMachineFlockProviderSetupCancellations(rows)[cancellation.id];
  const setup = getMachineFlockProviderSetups(rows)[cancellation.id];
  const config = getMachineFlockAgentConfigs(rows)[cancellation.id];
  const rateLimitKeys = getProviderRateLimitKeys(rows, cancellation.id);
  if (existingCancellation && !setup && !config && rateLimitKeys.length === 0) {
    return false;
  }
  if (!existingCancellation) {
    flock.set(machineFlockKeys.providerSetupCancellation(cancellation.id), cancellation, nowMs);
  }
  if (setup) {
    flock.delete(machineFlockKeys.providerSetup(cancellation.id), nowMs);
  }
  if (config) {
    // Cancelling a published setup is the user removing this provider, so it needs
    // the same removal record as deleting it from the list.
    const optOut = planBuiltinAgentOptOutForDeletedConfig(rows, config, nowMs);
    if (optOut) {
      flock.set(optOut.key, optOut.value, nowMs);
    }
    flock.delete(machineFlockKeys.agentConfig(cancellation.id), nowMs);
  }
  for (const rateLimitKey of rateLimitKeys) {
    flock.delete(rateLimitKey, nowMs);
  }
  flock.commit();
  return true;
}

export function getMachineFlockRateLimits(rows: MachineFlockRowMap): Record<string, RateLimit> {
  const rateLimits: Record<string, RateLimit> = {};
  for (const row of Object.values(rows)) {
    if (!isMachineFlockRateLimitRow(row)) {
      continue;
    }
    const parsed = parseMachineFlockKey(row.key);
    if (!parsed || parsed.kind !== 'rateLimit') continue;
    rateLimits[getRateLimitEntryKey(parsed.cliType, parsed.limitId, parsed.agentConfigId)] =
      row.value;
  }
  return rateLimits;
}

/** Auto-registered builtin provider types the user removed on this machine, so they must not be auto-registered again. */
export function getMachineFlockBuiltinAgentOptOuts(
  rows: MachineFlockRowMap
): Set<AutoRegisteredBuiltinAgentType> {
  const optedOut = new Set<AutoRegisteredBuiltinAgentType>();
  for (const row of Object.values(rows)) {
    if (!isMachineFlockBuiltinAgentOptOutRow(row)) {
      continue;
    }
    optedOut.add(row.key[1]);
  }
  return optedOut;
}

/** The auto-registered builtin provider type this config points at; returns null for custom, registry, and anything else outside startup auto-registration. */
export function getBuiltinAgentOptOutAgentType(
  config: AgentConfigMeta
): AutoRegisteredBuiltinAgentType | null {
  if (config.cliType !== 'builtin' || !isAutoRegisteredBuiltinAgentType(config.agentType)) {
    return null;
  }
  return config.agentType;
}

/**
 * Whether removing `config` should record a "user removed this provider type" opt-out.
 *
 * Only the last config of that type counts: while another config of the same type
 * remains, nothing was really removed and startup auto-registration will not add
 * anything back. An existing opt-out is never rewritten -- it carries a timestamp,
 * so every rewrite broadcasts a change to every peer. A missing row is still
 * recorded: the removal intent does not depend on the row being there.
 */
export function planBuiltinAgentOptOutForDeletedConfig(
  rows: MachineFlockRowMap,
  config: AgentConfigMeta,
  nowMs: number
): Extract<MachineFlockRow, { key: MachineFlockBuiltinAgentOptOutKey }> | null {
  const agentType = getBuiltinAgentOptOutAgentType(config);
  if (agentType === null) {
    return null;
  }
  const key = machineFlockKeys.builtinAgentOptOut(agentType);
  if (serializeMachineFlockKey(key) in rows) {
    return null;
  }
  const remaining = Object.values(getMachineFlockAgentConfigs(rows)).some(
    (other) => other.id !== config.id && getBuiltinAgentOptOutAgentType(other) === agentType
  );
  if (remaining) {
    return null;
  }
  return {
    key,
    value: { v: 1, removedAt: nowMs },
  };
}

/**
 * The opt-out key that writing `config` must retract. Adding a builtin provider
 * explicitly retracts the earlier removal; otherwise this machine keeps recording
 * "the user does not want this provider" while the list plainly holds one.
 * Returns null when there is no opt-out.
 */
export function findBuiltinAgentOptOutToRetract(
  rows: MachineFlockRowMap,
  config: AgentConfigMeta
): MachineFlockBuiltinAgentOptOutKey | null {
  const agentType = getBuiltinAgentOptOutAgentType(config);
  if (agentType === null) {
    return null;
  }
  const key = machineFlockKeys.builtinAgentOptOut(agentType);
  return serializeMachineFlockKey(key) in rows ? key : null;
}

/** Write the agentConfig row and retract the same-type opt-out in one commit. Returns whether anything changed. */
export function writeAgentConfigToFlock(
  flock: MachineFlockWritableFlock,
  config: AgentConfigMeta,
  nowMs?: number
): boolean {
  const rows = readMachineFlockRowsFromFlock(flock, {
    prefixes: [
      machineFlockKeys.agentConfig(config.id),
      ...(getBuiltinAgentOptOutAgentType(config) === null
        ? []
        : [MACHINE_FLOCK_ROW_FAMILY_PREFIXES.builtinAgentOptOut]),
    ],
  });
  const key = machineFlockKeys.agentConfig(config.id);
  const normalized = parseMachineFlockRow(key, config);
  if (!normalized) {
    return false;
  }
  const rowChanged = !machineFlockRowsEqual(rows[serializeMachineFlockKey(key)], normalized);
  const retractKey = findBuiltinAgentOptOutToRetract(rows, config);
  if (!rowChanged && !retractKey) {
    return false;
  }
  if (rowChanged) {
    flock.set(normalized.key, normalized.value, nowMs);
  }
  if (retractKey) {
    flock.delete(retractKey, nowMs);
  }
  flock.commit();
  return true;
}

/**
 * Delete the agentConfig row and record an opt-out when needed, in one commit.
 * The delete is a hard delete and leaves no trace of the row, so without a removal
 * record for a managed builtin provider the next startup auto-registration only
 * sees "not in the list", treats it as never created and adds it back.
 * Returns whether anything changed.
 */
export function deleteAgentConfigFromFlock(
  flock: MachineFlockWritableFlock,
  config: AgentConfigMeta,
  nowMs: number
): boolean {
  const rows = readMachineFlockRowsFromFlock(flock, {
    families: ['agentConfig', 'builtinAgentOptOut', 'rateLimit'],
  });
  const key = machineFlockKeys.agentConfig(config.id);
  const rowExists = serializeMachineFlockKey(key) in rows;
  const optOut = planBuiltinAgentOptOutForDeletedConfig(rows, config, nowMs);
  const rateLimitKeys = getProviderRateLimitKeys(rows, config.id);
  if (!rowExists && !optOut && rateLimitKeys.length === 0) {
    return false;
  }
  if (optOut) {
    flock.set(optOut.key, optOut.value, nowMs);
  }
  if (rowExists) {
    flock.delete(key, nowMs);
  }
  for (const rateLimitKey of rateLimitKeys) {
    flock.delete(rateLimitKey, nowMs);
  }
  flock.commit();
  return true;
}

export function clearProviderRateLimitsFromFlock(
  flock: MachineFlockWritableFlock,
  agentConfigId: AgentConfigId,
  nowMs: number
): boolean {
  const rows = readMachineFlockRowsFromFlock(flock, {
    families: ['rateLimit'],
  });
  const rateLimitKeys = getProviderRateLimitKeys(rows, agentConfigId);
  if (rateLimitKeys.length === 0) {
    return false;
  }
  for (const rateLimitKey of rateLimitKeys) {
    flock.delete(rateLimitKey, nowMs);
  }
  flock.commit();
  return true;
}

export function buildSessionLaunchConfig(
  input: Partial<SessionLaunchConfig> | null | undefined
): SessionLaunchConfig | undefined {
  if (!input) {
    return undefined;
  }
  const config: SessionLaunchConfig = {};
  if (input.magpieGatewayUrl !== undefined)
    config.magpieGatewayUrl = normalizeMagpieGateway(input.magpieGatewayUrl);
  if (input.codexAuth) config.codexAuth = CodexAuthProfileSchema.parse(input.codexAuth);
  if (input.accountProfile) {
    config.accountProfile = AgentAccountProfileSchema.parse(input.accountProfile);
  }
  if (input.profileSharedAssets === true && hasManagedAccountProfile(config)) {
    config.profileSharedAssets = true;
  }
  if (input.customAcp) {
    config.customAcp = input.customAcp;
  }
  if (hasPersistedBuiltinRuntimeOverrides(input.runtimeOverrides)) {
    config.runtimeOverrides = input.runtimeOverrides;
  }
  if (input.env && Object.keys(input.env).length > 0) {
    config.env = input.env;
  }
  if (input.worktreeSetup) {
    config.worktreeSetup = input.worktreeSetup;
  }
  if (input.worktreeCleanup) {
    config.worktreeCleanup = input.worktreeCleanup;
  }
  return Object.keys(config).length > 0 ? config : undefined;
}

export function getSessionLaunchConfigLegacyFields(
  session: SessionMeta | null | undefined
): SessionLaunchConfig | undefined {
  return normalizeSessionLaunchConfig(session);
}

/** Compare against the persisted reset, so repeated jitter cannot accumulate. */
function rateLimitsEqualWithinClockJitter(previous: RateLimit, next: RateLimit): boolean {
  if (
    !Array.isArray(previous.windows) ||
    !Array.isArray(next.windows) ||
    !previous.windows.every(isRecord) ||
    !next.windows.every(isRecord)
  )
    return false;
  const { windows: previousWindows, ...previousFields } = previous;
  const { windows: nextWindows, ...nextFields } = next;
  if (JSON.stringify(previousFields) !== JSON.stringify(nextFields)) return false;
  if (previousWindows.length !== nextWindows.length) return false;
  // Windows form a multiset: equal durations may belong to different labels.
  const sorted = (windows: RateLimit['windows']) =>
    windows
      .map(({ resetsAtEpochSeconds, ...fields }) => ({
        core: JSON.stringify(fields),
        reset: resetsAtEpochSeconds,
        duration: fields.windowDurationSeconds,
      }))
      .sort((a, b) => a.core.localeCompare(b.core) || (a.reset ?? 0) - (b.reset ?? 0));
  const oldWindows = sorted(previousWindows);
  return sorted(nextWindows).every((window, index) => {
    const old = oldWindows[index];
    if (!old || old.core !== window.core) return false;
    if (old.reset === window.reset) return true;
    if (old.reset === null || window.reset === null) return false;
    // Do not hide a complete rollover of a very short window.
    const tolerance = window.duration === null ? 2 : Math.min(2, window.duration / 4);
    return Math.abs(old.reset - window.reset) <= tolerance;
  });
}

export function writeMachineFlockRowToFlock(
  flock: MachineFlockWritableFlock,
  row: MachineFlockRow,
  nowMs?: number
): boolean {
  const normalized = parseMachineFlockRow(row.key, row.value);
  if (!normalized) {
    return false;
  }
  const previous = readMachineFlockRowsFromFlock(flock, {
    prefixes: [normalized.key],
  })[serializeMachineFlockKey(normalized.key)];
  if (
    machineFlockRowsEqual(previous, normalized) ||
    (previous &&
      isMachineFlockRateLimitRow(previous) &&
      isMachineFlockRateLimitRow(normalized) &&
      rateLimitsEqualWithinClockJitter(previous.value, normalized.value))
  ) {
    return false;
  }
  const persisted =
    normalized.key[0] === 'agentConfig'
      ? encodeAgentAccountProfileConfig(normalized.value as AgentConfigMeta)
      : normalized.key[0] === 'providerSetup'
        ? {
            ...(normalized.value as ProviderSetupTask),
            config: encodeAgentAccountProfileConfig((normalized.value as ProviderSetupTask).config),
          }
        : normalized.value;
  flock.set(normalized.key, persisted, nowMs);
  flock.commit();
  return true;
}

/**
 * Records each model's own option list for one config in a single commit.
 * Identical lists share one shape row; a model points at its shape. A model
 * whose stored list differs only in current values keeps its pointer, so a new
 * selection never costs a write, and a shape no model points at is removed.
 * Returns whether anything changed.
 */
export function writeAcpModelConfigOptionsToFlock(
  flock: MachineFlockWritableFlock,
  configId: AgentConfigId,
  sourceVersion: string,
  answers: Record<string, readonly AcpConfigOptionSummary[]>,
  nowMs?: number
): boolean {
  const rows = readMachineFlockRowsFromFlock(flock, {
    prefixes: [
      ['acpModelConfigOptions', configId],
      ['acpModelConfigOptionsShape', configId],
    ],
  });
  const shapes = new Map<string, AcpConfigOptionSummary[]>();
  const pointers = new Map<string, AcpModelConfigOptions>();
  for (const row of Object.values(rows)) {
    if (isMachineFlockAcpModelConfigOptionsShapeRow(row) && row.key[1] === configId) {
      shapes.set(row.key[2], row.value.configOptions);
    } else if (isMachineFlockAcpModelConfigOptionsRow(row) && row.key[1] === configId) {
      pointers.set(row.key[2], row.value);
    }
  }
  const shapeByStructure = new Map<string, string>();
  for (const pointer of pointers.values()) {
    const shape = shapes.get(pointer.shape);
    if (pointer.sourceVersion !== sourceVersion || !shape) continue;
    const structure = getAcpConfigOptionStructureKey(shape);
    if (!shapeByStructure.has(structure)) shapeByStructure.set(structure, pointer.shape);
  }
  let changed = false;
  for (const [modelId, answer] of Object.entries(answers)) {
    const stored = toAcpModelConfigOptions(answer);
    const structure = getAcpConfigOptionStructureKey(stored);
    const current = pointers.get(modelId);
    const currentShape = current ? shapes.get(current.shape) : undefined;
    const sharedShape = shapeByStructure.get(structure);
    if (
      current?.sourceVersion === sourceVersion &&
      currentShape &&
      current.shape === sharedShape &&
      getAcpConfigOptionStructureKey(currentShape) === structure
    ) {
      continue;
    }
    const content = JSON.stringify(stored);
    const baseId = sharedShape ?? getAcpConfigOptionsShapeId(stored);
    let shapeId = baseId;
    for (let suffix = 1; ; suffix += 1) {
      const existing = shapes.get(shapeId);
      if (!existing || shapeId === sharedShape || JSON.stringify(existing) === content) break;
      shapeId = `${baseId}-${suffix}`;
    }
    if (!shapes.has(shapeId)) {
      flock.set(
        machineFlockKeys.acpModelConfigOptionsShape(configId, shapeId),
        { version: 1, configOptions: stored },
        nowMs
      );
      shapes.set(shapeId, stored);
    }
    shapeByStructure.set(structure, shapeId);
    const pointer: AcpModelConfigOptions = { version: 1, sourceVersion, shape: shapeId };
    flock.set(machineFlockKeys.acpModelConfigOptions(configId, modelId), pointer, nowMs);
    pointers.set(modelId, pointer);
    changed = true;
  }
  const referenced = new Set([...pointers.values()].map((pointer) => pointer.shape));
  for (const shapeId of shapes.keys()) {
    if (referenced.has(shapeId)) continue;
    flock.delete(machineFlockKeys.acpModelConfigOptionsShape(configId, shapeId), nowMs);
    changed = true;
  }
  if (changed) flock.commit();
  return changed;
}

export function deleteMachineFlockRowFromFlock(
  flock: MachineFlockWritableFlock,
  key: MachineFlockKey,
  nowMs?: number
): boolean {
  const rowId = serializeMachineFlockKey(key);
  const previous = readMachineFlockRowsFromFlock(flock, { prefixes: [key] })[rowId];
  if (!previous) {
    return false;
  }
  flock.delete(key, nowMs);
  flock.commit();
  return true;
}

export function applyMachineFlockRowEvents(
  previous: MachineFlockRowMap,
  events: readonly MachineFlockEvent[]
): MachineFlockRowMap {
  let next: MachineFlockRowMap | null = null;
  const mutableNext = (): MachineFlockRowMap => {
    next ??= { ...previous };
    return next;
  };

  for (const event of events) {
    const parsedKey = parseMachineFlockKey(event.key);
    if (!parsedKey) {
      continue;
    }
    const rowId = serializeMachineFlockKey(parsedKey.key);
    const current = next ?? previous;

    if (event.value === undefined) {
      if (Object.prototype.hasOwnProperty.call(current, rowId)) {
        delete mutableNext()[rowId];
      }
      continue;
    }

    const parsed = parseMachineFlockRow(event.key, event.value);
    if (!parsed) {
      if (Object.prototype.hasOwnProperty.call(current, rowId)) {
        delete mutableNext()[rowId];
      }
      continue;
    }

    if (machineFlockRowsEqual(current[rowId], parsed)) {
      continue;
    }
    mutableNext()[rowId] = parsed;
  }

  return next ?? previous;
}

export function parseMachineFlockRow(
  key: readonly unknown[],
  value: unknown
): MachineFlockRow | undefined {
  const parsedKey = parseMachineFlockKey(key);
  if (!parsedKey || value === undefined) {
    return undefined;
  }

  switch (parsedKey.kind) {
    case 'memory': {
      const result = MemoryAssociationSchema.safeParse(value);
      return result.success &&
        result.data.providerId === parsedKey.providerId &&
        result.data.memoryId === parsedKey.memoryId
        ? { key: parsedKey.key, value: result.data }
        : undefined;
    }
    case 'dotlodyPath':
      return typeof value === 'string' && value.trim() ? { key: parsedKey.key, value } : undefined;
    case 'archiveSessionCommand': {
      const command = normalizeMachineArchiveSessionCommand(value);
      return command ? { key: parsedKey.key, value: command } : undefined;
    }
    case 'deleteSessionCommand': {
      const command = normalizeMachineDeleteSessionCommand(value);
      return command ? { key: parsedKey.key, value: command } : undefined;
    }
    case 'deleteLocalProjectCommand': {
      const command = normalizeMachineDeleteLocalProjectCommand(value);
      return command ? { key: parsedKey.key, value: command } : undefined;
    }
    case 'localProject': {
      const project = normalizeLocalProjectMeta(value);
      return project ? { key: parsedKey.key, value: project } : undefined;
    }
    case 'agentConfig': {
      const config = normalizeAgentConfigMeta(value);
      return config && config.id === parsedKey.agentConfigId
        ? { key: parsedKey.key, value: config }
        : undefined;
    }
    case 'providerSetup': {
      const setup = normalizeProviderSetupTask(value);
      return setup && setup.id === parsedKey.providerSetupId
        ? { key: parsedKey.key, value: setup }
        : undefined;
    }
    case 'providerSetupCancellation': {
      const cancellation = normalizeProviderSetupCancellation(value);
      return cancellation && cancellation.id === parsedKey.providerSetupId
        ? { key: parsedKey.key, value: cancellation }
        : undefined;
    }
    case 'agentConfigIndex': {
      const summary = normalizeAgentConfigListSummary(value);
      return summary ? { key: parsedKey.key, value: summary } : undefined;
    }
    case 'acpCapability':
      return isAcpCapabilityCacheEntry(value) ? { key: parsedKey.key, value } : undefined;
    case 'sorbetStoreCredentials': {
      const mirror = normalizeSorbetMirrorCredentials(value);
      return mirror ? { key: parsedKey.key, value: mirror } : undefined;
    }
    case 'sorbetStoreProviders': {
      const mirror = normalizeSorbetMirrorProviders(value);
      return mirror ? { key: parsedKey.key, value: mirror } : undefined;
    }
    case 'sorbetStoreAccounts': {
      const mirror = normalizeSorbetMirrorAccounts(value);
      return mirror ? { key: parsedKey.key, value: mirror } : undefined;
    }
    case 'sorbetStoreModels': {
      const mirror = normalizeSorbetMirrorModels(value);
      return mirror ? { key: parsedKey.key, value: mirror } : undefined;
    }
    case 'mcpReadiness': {
      const result = McpMachineReadinessSchema.safeParse(value);
      return result.success ? { key: parsedKey.key, value: result.data } : undefined;
    }
    case 'mcpDefault': {
      const preference = normalizeMcpDefaultSelection(value);
      return preference ? { key: parsedKey.key, value: preference } : undefined;
    }
    case 'acpModelCapability':
      return isAcpModelCapabilities(value) ? { key: parsedKey.key, value } : undefined;
    case 'acpModelConfigOptions':
      return isAcpModelConfigOptions(value) ? { key: parsedKey.key, value } : undefined;
    case 'acpModelConfigOptionsShape':
      return isAcpModelConfigOptionsShape(value) ? { key: parsedKey.key, value } : undefined;
    case 'rateLimit':
      return isRecord(value) ? { key: parsedKey.key, value: value as RateLimit } : undefined;
    case 'builtinAgentOptOut': {
      const optOut = normalizeBuiltinAgentOptOut(value);
      return optOut ? { key: parsedKey.key, value: optOut } : undefined;
    }
    case 'sessionLaunchConfig': {
      const config = normalizeSessionLaunchConfig(value);
      return config ? { key: parsedKey.key, value: config } : undefined;
    }
  }
  return undefined;
}

export function machineFlockRowsEqual(
  left: MachineFlockRow | undefined,
  right: MachineFlockRow | undefined
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    serializeMachineFlockKey(left.key) === serializeMachineFlockKey(right.key) &&
    JSON.stringify(left.value) === JSON.stringify(right.value)
  );
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

const isMissing = (value: unknown): value is null | undefined =>
  value === undefined || value === null;

const isStringRecord = (value: unknown): value is Record<string, string> =>
  isRecord(value) && Object.values(value).every((entry) => typeof entry === 'string');

const normalizeWorktreeScriptConfig = (
  value: unknown
): WorktreeSetupScriptConfig | WorktreeCleanupScriptConfig | undefined => {
  if (!isRecord(value) || !isRecord(value.scripts)) {
    return undefined;
  }
  for (const key of Object.keys(value.scripts)) {
    if (key !== 'bash' && key !== 'powershell') {
      return undefined;
    }
  }

  const scripts: WorktreeSetupScriptConfig['scripts'] = {};
  if (!isMissing(value.scripts.bash)) {
    if (typeof value.scripts.bash !== 'string') {
      return undefined;
    }
    scripts.bash = value.scripts.bash;
  }

  if (!isMissing(value.scripts.powershell)) {
    if (typeof value.scripts.powershell !== 'string') {
      return undefined;
    }
    scripts.powershell = value.scripts.powershell;
  }

  const config: WorktreeSetupScriptConfig = { scripts };
  if (!isMissing(value.timeoutMs)) {
    if (
      typeof value.timeoutMs !== 'number' ||
      !Number.isInteger(value.timeoutMs) ||
      value.timeoutMs <= 0
    ) {
      return undefined;
    }
    config.timeoutMs = value.timeoutMs;
  }

  return config;
};

const normalizeSessionLaunchConfig = (value: unknown): SessionLaunchConfig | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const config: SessionLaunchConfig = {};
  if (!isMissing(value.codexAuth)) {
    const profile = CodexAuthProfileSchema.safeParse(value.codexAuth);
    if (!profile.success) return undefined;
    config.codexAuth = profile.data;
  }
  if (!isMissing(value.accountProfile)) {
    if (config.codexAuth) return undefined;
    const profile = AgentAccountProfileSchema.safeParse(value.accountProfile);
    if (!profile.success) return undefined;
    config.accountProfile = profile.data;
  }
  if (!isMissing(value.profileSharedAssets)) {
    if (typeof value.profileSharedAssets !== 'boolean') return undefined;
    if (value.profileSharedAssets === true && hasManagedAccountProfile(config)) {
      config.profileSharedAssets = true;
    }
  }
  if (!isMissing(value.magpieGatewayUrl)) {
    if (!isMagpieGatewayUrl(value.magpieGatewayUrl)) return undefined;
    config.magpieGatewayUrl = value.magpieGatewayUrl;
  }
  if (!isMissing(value.customAcp)) {
    if (!isCustomAcpLaunchSpec(value.customAcp)) {
      return undefined;
    }
    config.customAcp = value.customAcp;
  }
  if (!isMissing(value.env)) {
    if (!isStringRecord(value.env)) {
      return undefined;
    }
    if (Object.keys(value.env).length > 0) {
      config.env = value.env;
    }
  }
  if (!isMissing(value.runtimeOverrides)) {
    if (!isBuiltinRuntimeOverrides(value.runtimeOverrides)) {
      return undefined;
    }
    if (hasPersistedBuiltinRuntimeOverrides(value.runtimeOverrides)) {
      config.runtimeOverrides = value.runtimeOverrides;
    }
  }
  if (!isMissing(value.worktreeSetup)) {
    const worktreeSetup = normalizeWorktreeScriptConfig(value.worktreeSetup);
    if (!worktreeSetup) {
      return undefined;
    }
    config.worktreeSetup = worktreeSetup;
  }
  if (!isMissing(value.worktreeCleanup)) {
    const worktreeCleanup = normalizeWorktreeScriptConfig(value.worktreeCleanup);
    if (!worktreeCleanup) {
      return undefined;
    }
    config.worktreeCleanup = worktreeCleanup;
  }
  return Object.keys(config).length > 0 ? config : undefined;
};

const isCliType = (value: unknown): value is CliType =>
  typeof value === 'string' && isBuiltinAgentType(value);

const isAgentConfigCliType = (value: unknown): value is AgentConfigCliType =>
  value === 'builtin' || value === 'registry' || value === 'custom';

const normalizeMachineArchiveSessionCommand = (
  value: unknown
): MachineArchiveSessionCommand | undefined => {
  if (!isRecord(value) || value.v !== 1 || typeof value.requestedAt !== 'number') {
    return undefined;
  }

  const command: MachineArchiveSessionCommand = {
    v: 1,
    requestedAt: value.requestedAt,
  };
  if (!isMissing(value.requestedBy)) {
    if (typeof value.requestedBy !== 'string') {
      return undefined;
    }
    command.requestedBy = value.requestedBy;
  }
  return command;
};

const normalizeMachineDeleteSessionCommand = (
  value: unknown
): MachineDeleteSessionCommand | undefined => {
  if (!isRecord(value) || value.v !== 1 || typeof value.requestedAt !== 'number') {
    return undefined;
  }

  const command: MachineDeleteSessionCommand = {
    v: 1,
    requestedAt: value.requestedAt,
  };
  if (!isMissing(value.repoFullName)) {
    if (typeof value.repoFullName !== 'string') return undefined;
    command.repoFullName = value.repoFullName;
  }
  if (!isMissing(value.branchName)) {
    if (typeof value.branchName !== 'string') return undefined;
    command.branchName = value.branchName;
  }
  if (!isMissing(value.baseBranchName)) {
    if (typeof value.baseBranchName !== 'string') return undefined;
    command.baseBranchName = value.baseBranchName;
  }
  if (!isMissing(value.localProjectId)) {
    if (typeof value.localProjectId !== 'string') return undefined;
    command.localProjectId = value.localProjectId as LocalProjectId;
  }
  if (!isMissing(value.originalRootPath)) {
    if (typeof value.originalRootPath !== 'string') return undefined;
    command.originalRootPath = value.originalRootPath;
  }
  if (!isMissing(value.isWorktree)) {
    if (value.isWorktree !== true) return undefined;
    command.isWorktree = true;
  }
  if (!isMissing(value.keptWorktreePath)) {
    if (typeof value.keptWorktreePath !== 'string') return undefined;
    command.keptWorktreePath = value.keptWorktreePath;
  }
  return command;
};

const normalizeMachineDeleteLocalProjectCommand = (
  value: unknown
): MachineDeleteLocalProjectCommand | undefined => {
  if (!isRecord(value) || value.v !== 1 || typeof value.requestedAt !== 'number') {
    return undefined;
  }

  const command: MachineDeleteLocalProjectCommand = {
    v: 1,
    requestedAt: value.requestedAt,
  };
  if (!isMissing(value.requestedBy)) {
    if (typeof value.requestedBy !== 'string') {
      return undefined;
    }
    command.requestedBy = value.requestedBy;
  }
  if (!isMissing(value.projectName)) {
    if (typeof value.projectName !== 'string') return undefined;
    command.projectName = value.projectName;
  }
  if (!isMissing(value.originalRootPath)) {
    if (typeof value.originalRootPath !== 'string') return undefined;
    command.originalRootPath = value.originalRootPath;
  }
  if (!isMissing(value.cleanupWorktrees)) {
    if (value.cleanupWorktrees !== true) return undefined;
    command.cleanupWorktrees = true;
  }
  if (!isMissing(value.status)) {
    if (value.status !== 'completed') return undefined;
    command.status = 'completed';
  }
  if (!isMissing(value.cleanupResult)) {
    const result = normalizeLocalProjectWorktreeCleanupResult(value.cleanupResult);
    if (!result) return undefined;
    command.cleanupResult = result;
  }
  return command;
};

const normalizeLocalProjectWorktreeCleanupItem = (
  value: unknown
): LocalProjectWorktreeCleanupItem | undefined => {
  if (!isRecord(value)) return undefined;
  if (typeof value.sessionId !== 'string') return undefined;
  if (typeof value.title !== 'string') return undefined;
  if (typeof value.path !== 'string') return undefined;
  return {
    sessionId: value.sessionId as SessionId,
    title: value.title,
    path: value.path,
  };
};

const normalizeLocalProjectWorktreeCleanupResult = (
  value: unknown
): LocalProjectWorktreeCleanupResult | undefined => {
  if (!isRecord(value) || typeof value.completedAt !== 'number') return undefined;
  if (!Array.isArray(value.deleted)) return undefined;
  if (!Array.isArray(value.skippedDirty)) return undefined;
  if (!Array.isArray(value.failed)) return undefined;

  const deleted = value.deleted.map(normalizeLocalProjectWorktreeCleanupItem);
  const skippedDirty = value.skippedDirty.map(normalizeLocalProjectWorktreeCleanupItem);
  const failed = value.failed.map((entry) => {
    const item = normalizeLocalProjectWorktreeCleanupItem(entry);
    if (!item || !isRecord(entry) || typeof entry.message !== 'string') return undefined;
    return { ...item, message: entry.message };
  });
  if (deleted.includes(undefined)) return undefined;
  if (skippedDirty.includes(undefined)) return undefined;
  if (failed.includes(undefined)) return undefined;

  return {
    completedAt: value.completedAt,
    deleted: deleted as LocalProjectWorktreeCleanupItem[],
    skippedDirty: skippedDirty as LocalProjectWorktreeCleanupItem[],
    failed: failed as Array<LocalProjectWorktreeCleanupItem & { message: string }>,
  };
};

const normalizeLocalProjectMeta = (value: unknown): LocalProjectMeta | undefined => {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value.id) ||
    !isNonEmptyString(value.name) ||
    !isNonEmptyString(value.rootPath) ||
    typeof value.createdAtMs !== 'number'
  ) {
    return undefined;
  }

  const project: LocalProjectMeta = {
    id: value.id as LocalProjectId,
    name: value.name,
    annotations: readPluginAnnotations(value.annotations),
    rootPath: value.rootPath,
    createdAtMs: value.createdAtMs,
  };
  if (!isMissing(value.lastOpenedAtMs)) {
    if (typeof value.lastOpenedAtMs !== 'number') {
      return undefined;
    }
    project.lastOpenedAtMs = value.lastOpenedAtMs;
  }
  if (!isMissing(value.history)) {
    project.history = value.history as LocalProjectMeta['history'];
  }
  if (typeof value.standaloneVisible === 'boolean') {
    project.standaloneVisible = value.standaloneVisible;
  }
  if (
    typeof value.githubRepoFullName === 'string' &&
    /^[\w.-]+\/[\w.-]+$/.test(value.githubRepoFullName)
  ) {
    project.githubRepoFullName = value.githubRepoFullName;
  }
  const normalizedRemoteRepo = normalizeRemoteRepoRef(value.remoteRepo);
  if (normalizedRemoteRepo) {
    project.remoteRepo = normalizedRemoteRepo;
  }
  if (typeof value.git === 'boolean') {
    project.git = value.git;
  }
  if (value.defaultBranch === null) {
    project.defaultBranch = null;
  } else if (
    typeof value.defaultBranch === 'string' &&
    value.defaultBranch.trim().length > 0 &&
    value.defaultBranch.length <= 1024
  ) {
    project.defaultBranch = value.defaultBranch.trim();
  }
  if (value.currentBranch === null) {
    project.currentBranch = null;
  } else if (
    typeof value.currentBranch === 'string' &&
    value.currentBranch.trim().length > 0 &&
    value.currentBranch.length <= 1024
  ) {
    project.currentBranch = value.currentBranch.trim();
  }
  return project;
};

const normalizeAgentSessionDefaults = (
  value: unknown
): AgentConfigMeta['sessionDefaults'] | undefined => {
  if (!isRecord(value)) return undefined;
  const configOptionValues: Record<string, string | boolean> = {};
  if (isRecord(value.configOptionValues)) {
    for (const [configId, optionValue] of Object.entries(value.configOptionValues)) {
      if (!configId || isSensitiveAcpConfigOptionId(configId)) continue;
      if (typeof optionValue === 'string' || typeof optionValue === 'boolean')
        configOptionValues[configId] = optionValue;
    }
  }
  const modelConfigOptionValues: Record<string, Record<string, string | boolean>> = {};
  if (isRecord(value.modelConfigOptionValues)) {
    for (const [entryModelId, modelRecord] of Object.entries(value.modelConfigOptionValues)) {
      if (!entryModelId || !isRecord(modelRecord)) continue;
      const normalizedModelValues: Record<string, string | boolean> = {};
      for (const [configId, optionValue] of Object.entries(modelRecord)) {
        if (!configId || isSensitiveAcpConfigOptionId(configId)) continue;
        if (typeof optionValue === 'string' || typeof optionValue === 'boolean') {
          normalizedModelValues[configId] = optionValue;
        }
      }
      if (Object.keys(normalizedModelValues).length > 0) {
        modelConfigOptionValues[entryModelId] = normalizedModelValues;
      }
    }
  }
  const hasModelValues = Object.keys(modelConfigOptionValues).length > 0;
  const modelId = isNonEmptyString(value.modelId) ? value.modelId : undefined;
  const modeId = isNonEmptyString(value.modeId) ? value.modeId : undefined;
  if (!modelId && !modeId && !Object.keys(configOptionValues).length && !hasModelValues) {
    return undefined;
  }
  return {
    ...(modelId ? { modelId } : {}),
    ...(modeId ? { modeId } : {}),
    configOptionValues,
    ...(hasModelValues ? { modelConfigOptionValues } : {}),
  };
};

const normalizeAgentConfigMeta = (value: unknown): AgentConfigMeta | undefined => {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value.id) ||
    !isNonEmptyString(value.machineId) ||
    !isNonEmptyString(value.name) ||
    (!isMissing(value.description) && typeof value.description !== 'string') ||
    !isAgentConfigCliType(value.cliType) ||
    !isNonEmptyString(value.agentType) ||
    !isStringRecord(value.env)
  ) {
    return undefined;
  }

  let config = {
    id: value.id as AgentConfigId,
    machineId: value.machineId as MachineId,
    name: value.name,
    cliType: value.cliType,
    agentType: value.agentType as AgentType,
    env: value.env,
  } as AgentConfigMeta;

  if (typeof value.description === 'string') {
    config.description = value.description;
  }
  if (!isMissing(value.magpieGatewayUrl)) {
    if (!isMagpieGatewayUrl(value.magpieGatewayUrl)) return undefined;
    config.magpieGatewayUrl = value.magpieGatewayUrl;
  }
  if (!isMissing(value.customAcp)) {
    if (!isCustomAcpLaunchSpec(value.customAcp)) return undefined;
    config.customAcp = value.customAcp;
  }
  if (!isMissing(value.runtimeOverrides)) {
    if (!isBuiltinRuntimeOverrides(value.runtimeOverrides)) return undefined;
    const runtimeOverrides = { ...value.runtimeOverrides };
    // piExtensions and piPath only apply to builtin Pi; a foreign key must not
    // count as an override for other agent types.
    if (config.agentType !== 'pi') {
      delete runtimeOverrides.piExtensions;
      delete runtimeOverrides.piPath;
      delete runtimeOverrides.overrideDigest;
    }
    if (config.agentType !== 'antigravity') {
      delete runtimeOverrides.antigravitySkipPermissions;
    }
    if (Object.keys(runtimeOverrides).length > 0) {
      config.runtimeOverrides = runtimeOverrides;
    }
  }
  if (
    config.agentType === 'pi' &&
    typeof value.runtimeOverridesDigest === 'string' &&
    /^[0-9a-f]{64}$/.test(value.runtimeOverridesDigest)
  ) {
    config.runtimeOverridesDigest = value.runtimeOverridesDigest;
  }
  if (!isMissing(value.prompt)) {
    if (typeof value.prompt !== 'string') return undefined;
    config.prompt = value.prompt;
  }
  if (!isMissing(value.titleGeneration)) {
    if (!isRecord(value.titleGeneration)) return undefined;
    config.titleGeneration = value.titleGeneration as AgentConfigMeta['titleGeneration'];
  }
  if (!isMissing(value.brandId)) {
    if (typeof value.brandId !== 'string') return undefined;
    config.brandId = value.brandId as AgentConfigMeta['brandId'];
  }
  if (value.needsReview === true) config.needsReview = true;
  if (value.usesManagedRuntime === true) config.usesManagedRuntime = true;
  if (isAgentAccountKind(value.accountKind)) config.accountKind = value.accountKind;
  if (!isMissing(value.sessionDefaults)) {
    const sessionDefaults = normalizeAgentSessionDefaults(value.sessionDefaults);
    if (sessionDefaults) config.sessionDefaults = sessionDefaults;
  }

  if (!isMissing(value.codexAuth)) {
    const profile = CodexAuthProfileSchema.safeParse(value.codexAuth);
    if (!profile.success) return undefined;
    config.codexAuth = profile.data;
  }

  if (!isMissing(value.accountProfile)) {
    if (config.codexAuth) return undefined;
    const profile = AgentAccountProfileSchema.safeParse(value.accountProfile);
    if (!profile.success) return undefined;
    config.accountProfile = profile.data;
  }

  if (!isMissing(value.profileSharedAssets)) {
    if (typeof value.profileSharedAssets !== 'boolean') return undefined;
    if (value.profileSharedAssets === true && hasManagedAccountProfile(config)) {
      config.profileSharedAssets = true;
    }
  }

  if (hasManagedAccountProfile(config)) {
    config = stripManagedProfileLegacyGuards(config);
    try {
      assertManagedAgentAccountProfileConfig(config);
    } catch {
      return undefined;
    }
  }

  return config;
};

const isProviderSetupStatus = (value: unknown): value is ProviderSetupStatus =>
  (PROVIDER_SETUP_STATUSES as readonly unknown[]).includes(value);

const isProviderSetupFailureCode = (value: unknown): value is ProviderSetupFailureCode =>
  value === 'runtime-unavailable' ||
  value === 'runtime-install-failed' ||
  value === 'verification-failed';

const normalizeProviderSetupTask = (value: unknown): ProviderSetupTask | undefined => {
  if (
    !isRecord(value) ||
    value.v !== 1 ||
    !isNonEmptyString(value.id) ||
    !isNonEmptyString(value.machineId) ||
    !isProviderSetupStatus(value.status) ||
    typeof value.attempt !== 'number' ||
    !Number.isInteger(value.attempt) ||
    value.attempt < 1 ||
    typeof value.createdAt !== 'number' ||
    !Number.isFinite(value.createdAt) ||
    typeof value.updatedAt !== 'number' ||
    !Number.isFinite(value.updatedAt)
  ) {
    return undefined;
  }
  const config = normalizeAgentConfigMeta(value.config);
  if (
    !config ||
    config.id !== value.id ||
    config.machineId !== value.machineId ||
    config.cliType !== 'builtin' ||
    !isBuiltinAgentType(config.agentType) ||
    hasBuiltinRuntimeOverrideValues(config.runtimeOverrides)
  ) {
    return undefined;
  }
  if (!isMissing(value.failureCode) && !isProviderSetupFailureCode(value.failureCode)) {
    return undefined;
  }
  if (!isMissing(value.failureDetail) && typeof value.failureDetail !== 'string') {
    return undefined;
  }
  const failureDetail =
    typeof value.failureDetail === 'string'
      ? sanitizeProviderSetupFailureDetail(value.failureDetail)
      : undefined;

  return {
    v: 1,
    id: value.id as AgentConfigId,
    machineId: value.machineId as MachineId,
    config,
    status: value.status,
    attempt: value.attempt,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    ...(value.failureCode ? { failureCode: value.failureCode } : {}),
    ...(failureDetail ? { failureDetail } : {}),
  };
};

const normalizeProviderSetupCancellation = (
  value: unknown
): ProviderSetupCancellation | undefined => {
  if (
    !isRecord(value) ||
    value.v !== 1 ||
    !isNonEmptyString(value.id) ||
    !isNonEmptyString(value.machineId) ||
    typeof value.cancelledAt !== 'number' ||
    !Number.isFinite(value.cancelledAt)
  ) {
    return undefined;
  }
  return {
    v: 1,
    id: value.id as AgentConfigId,
    machineId: value.machineId as MachineId,
    cancelledAt: value.cancelledAt,
  };
};

const normalizeBuiltinAgentOptOut = (value: unknown): BuiltinAgentOptOut | undefined => {
  if (
    !isRecord(value) ||
    value.v !== 1 ||
    typeof value.removedAt !== 'number' ||
    !Number.isFinite(value.removedAt)
  ) {
    return undefined;
  }
  return { v: 1, removedAt: value.removedAt };
};

const normalizeAgentConfigListSummary = (value: unknown): AgentConfigListSummary | undefined => {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value.id) ||
    !isNonEmptyString(value.machineId) ||
    !isNonEmptyString(value.name) ||
    (!isMissing(value.description) && typeof value.description !== 'string') ||
    !isAgentConfigCliType(value.cliType) ||
    !isNonEmptyString(value.agentType) ||
    (!isMissing(value.brandId) && typeof value.brandId !== 'string')
  ) {
    return undefined;
  }

  const summary = {
    id: value.id as AgentConfigId,
    machineId: value.machineId as MachineId,
    name: value.name,
    cliType: value.cliType,
    agentType: value.agentType as AgentType,
  } as AgentConfigListSummary;
  if (typeof value.description === 'string') {
    summary.description = value.description;
  }
  if (typeof value.brandId === 'string') {
    summary.brandId = value.brandId as AgentConfigMeta['brandId'];
  }
  return summary;
};

const isAcpCapabilityCacheEntry = (value: unknown): value is AcpCapabilityCacheEntry =>
  isRecord(value) &&
  isAgentConfigCliType(value.cliType) &&
  isNonEmptyString(value.agentType) &&
  Array.isArray(value.modes) &&
  Array.isArray(value.models) &&
  typeof value.fetchedAt === 'number';

const isSorbetMirrorProtocol = (value: unknown): value is SorbetMirrorProviderProtocol =>
  value === 'anthropic-messages' || value === 'openai-responses' || value === 'openai-completions';

const isSorbetMirrorAuthMode = (value: unknown): value is SorbetMirrorProviderAuthMode =>
  value === 'api_key' || value === 'optional' || value === 'none';

const isSorbetMirrorKind = (value: unknown): value is SorbetMirrorProviderKind =>
  value === 'custom' || value === 'local';

/** A mirror row's shared half; every family carries the read it came from. */
const isSorbetMirrorStamp = (value: Record<string, unknown>): boolean =>
  value.v === 1 && typeof value.mirroredAt === 'number' && Number.isFinite(value.mirroredAt);

const normalizeSorbetMirrorCredential = (value: unknown): SorbetMirrorCredential | undefined =>
  isRecord(value) && isNonEmptyString(value.providerId) && isNonEmptyString(value.type)
    ? { providerId: value.providerId, type: value.type }
    : undefined;

const normalizeSorbetMirrorProvider = (value: unknown): SorbetMirrorProvider | undefined => {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value.id) ||
    !isNonEmptyString(value.name) ||
    !isSorbetMirrorProtocol(value.protocol) ||
    !isNonEmptyString(value.baseUrl) ||
    !Array.isArray(value.models)
  ) {
    return undefined;
  }
  const models: SorbetMirrorProvider['models'] = [];
  for (const model of value.models) {
    if (!isRecord(model) || !isNonEmptyString(model.id)) return undefined;
    models.push({
      id: model.id,
      ...(isNonEmptyString(model.name) ? { name: model.name } : {}),
    });
  }
  return {
    id: value.id,
    name: value.name,
    protocol: value.protocol,
    baseUrl: value.baseUrl,
    ...(isSorbetMirrorAuthMode(value.authMode) ? { authMode: value.authMode } : {}),
    ...(isSorbetMirrorKind(value.kind) ? { kind: value.kind } : {}),
    ...(isNonEmptyString(value.presetId) ? { presetId: value.presetId } : {}),
    models,
  };
};

const normalizeSorbetMirrorCredentials = (value: unknown): SorbetMirrorCredentials | undefined => {
  if (!isRecord(value) || !isSorbetMirrorStamp(value) || !Array.isArray(value.credentials)) {
    return undefined;
  }
  const credentials = value.credentials.map(normalizeSorbetMirrorCredential);
  if (credentials.some((credential) => credential === undefined)) return undefined;
  return {
    v: 1,
    mirroredAt: value.mirroredAt as number,
    credentials: credentials as SorbetMirrorCredential[],
  };
};

const normalizeSorbetMirrorProviders = (value: unknown): SorbetMirrorProviders | undefined => {
  if (!isRecord(value) || !isSorbetMirrorStamp(value) || !Array.isArray(value.providers)) {
    return undefined;
  }
  const providers = value.providers.map(normalizeSorbetMirrorProvider);
  if (providers.some((provider) => provider === undefined)) return undefined;
  return {
    v: 1,
    mirroredAt: value.mirroredAt as number,
    providers: providers as SorbetMirrorProvider[],
  };
};

const normalizeSorbetMirrorAccounts = (value: unknown): SorbetMirrorAccounts | undefined => {
  if (!isRecord(value) || !isSorbetMirrorStamp(value) || !Array.isArray(value.accounts)) {
    return undefined;
  }
  const accounts: SorbetMirrorProviderAccount[] = [];
  for (const account of value.accounts) {
    if (
      !isRecord(account) ||
      !isNonEmptyString(account.id) ||
      !isNonEmptyString(account.baseProviderId) ||
      !isNonEmptyString(account.name)
    ) {
      return undefined;
    }
    accounts.push({
      id: account.id,
      baseProviderId: account.baseProviderId,
      name: account.name,
    });
  }
  return { v: 1, mirroredAt: value.mirroredAt as number, accounts };
};

const normalizeSorbetMirrorModels = (value: unknown): SorbetMirrorModels | undefined => {
  if (!isRecord(value) || !isSorbetMirrorStamp(value) || !Array.isArray(value.models)) {
    return undefined;
  }
  const models: SorbetMirrorModel[] = [];
  for (const model of value.models) {
    if (
      !isRecord(model) ||
      !isNonEmptyString(model.selector) ||
      !isNonEmptyString(model.providerId) ||
      !isNonEmptyString(model.modelId) ||
      !isNonEmptyString(model.displayName)
    ) {
      return undefined;
    }
    models.push({
      selector: model.selector,
      providerId: model.providerId,
      modelId: model.modelId,
      displayName: model.displayName,
    });
  }
  return { v: 1, mirroredAt: value.mirroredAt as number, models };
};

/**
 * The mirror families a machine published, by family. A missing family means the
 * daemon has not mirrored that part of its store yet — an older daemon mirrors
 * nothing — and is never read as "the machine has none".
 */
const isMachineFlockSorbetCredentialsRow = (
  row: MachineFlockRow
): row is Extract<MachineFlockRow, { key: MachineFlockSorbetCredentialsKey }> =>
  row.key[0] === 'sorbetStore' && row.key[1] === 'credentials';

const isMachineFlockSorbetProvidersRow = (
  row: MachineFlockRow
): row is Extract<MachineFlockRow, { key: MachineFlockSorbetProvidersKey }> =>
  row.key[0] === 'sorbetStore' && row.key[1] === 'providers';

const isMachineFlockSorbetModelsRow = (
  row: MachineFlockRow
): row is Extract<MachineFlockRow, { key: MachineFlockSorbetModelsKey }> =>
  row.key[0] === 'sorbetStore' && row.key[1] === 'models';

const isMachineFlockSorbetAccountsRow = (
  row: MachineFlockRow
): row is Extract<MachineFlockRow, { key: MachineFlockSorbetAccountsKey }> =>
  row.key[0] === 'sorbetStore' && row.key[1] === 'accounts';

export function getMachineFlockSorbetStore(rows: MachineFlockRowMap): MachineFlockSorbetStore {
  const store: MachineFlockSorbetStore = {};
  for (const row of Object.values(rows)) {
    if (isMachineFlockSorbetCredentialsRow(row)) store.credentials = row.value;
    else if (isMachineFlockSorbetProvidersRow(row)) store.providers = row.value;
    else if (isMachineFlockSorbetAccountsRow(row)) store.accounts = row.value;
    else if (isMachineFlockSorbetModelsRow(row)) store.models = row.value;
  }
  return store;
}

/**
 * An unchanged family keeps its row: the only thing a rewrite would add is a
 * newer `mirroredAt`, and that stamp is what a reader uses to age the view. It
 * is renewed once the stored read is an hour old, so an idle machine's mirror
 * stays within the staleness the page can state rather than drifting for days.
 */
export const SORBET_MIRROR_STAMP_RENEWAL_MS = 60 * 60_000;

const sorbetMirrorPayload = (row: { mirroredAt: number }): string => {
  const { mirroredAt: _stamp, ...payload } = row;
  return JSON.stringify(payload);
};

/**
 * Replaces every mirror family in one commit, so a reader never sees half a
 * read. Whole-family replacement is also how a deletion converges: a Provider
 * the machine dropped is absent from the next payload, so no row can survive it.
 * Returns whether anything was written.
 */
export function writeSorbetStoreMirrorToFlock(
  flock: MachineFlockWritableFlock,
  mirror: SorbetStoreMirror,
  nowMs: number
): boolean {
  const rows = readMachineFlockRowsFromFlock(flock, { families: ['sorbetStore'] });
  const stored = getMachineFlockSorbetStore(rows);
  let changed = false;
  const write = <T extends SorbetMirrorStamp>(
    key: MachineFlockSorbetStoreKey,
    value: T,
    previous: T | undefined
  ): void => {
    if (
      previous &&
      sorbetMirrorPayload(previous) === sorbetMirrorPayload(value) &&
      value.mirroredAt - previous.mirroredAt < SORBET_MIRROR_STAMP_RENEWAL_MS
    ) {
      return;
    }
    flock.set(key, value, nowMs);
    changed = true;
  };
  write(
    machineFlockKeys.sorbetStoreCredentials(),
    {
      v: 1,
      mirroredAt: nowMs,
      credentials: [...mirror.credentials],
    } satisfies SorbetMirrorCredentials,
    stored.credentials
  );
  write(
    machineFlockKeys.sorbetStoreProviders(),
    { v: 1, mirroredAt: nowMs, providers: [...mirror.providers] } satisfies SorbetMirrorProviders,
    stored.providers
  );
  if (mirror.accounts !== undefined) {
    write(
      machineFlockKeys.sorbetStoreAccounts(),
      { v: 1, mirroredAt: nowMs, accounts: [...mirror.accounts] } satisfies SorbetMirrorAccounts,
      stored.accounts
    );
  }
  write(
    machineFlockKeys.sorbetStoreModels(),
    { v: 1, mirroredAt: nowMs, models: [...mirror.models] } satisfies SorbetMirrorModels,
    stored.models
  );
  if (changed) flock.commit();
  return changed;
}

export function getMachineFlockMemories(
  rows: MachineFlockRowMap,
  machineId: MachineId
): MemoryAssociation[] {
  return Object.values(rows).flatMap((row) => {
    if (row.key[0] !== 'memory') return [];
    const parsed = MemoryAssociationSchema.safeParse(row.value);
    return parsed.success && parsed.data.machineId === machineId ? [parsed.data] : [];
  });
}

const readMcpReadinessRow = (
  rows: MachineFlockRowMap,
  mcpServerId: McpServerId
): McpMachineReadiness | undefined => {
  const row = rows[serializeMachineFlockKey(machineFlockKeys.mcpReadiness(mcpServerId))];
  return row?.key[0] === 'mcpReadiness' ? (row.value as McpMachineReadiness) : undefined;
};

/**
 * This machine's latest observation of `server`, or undefined when there is none
 * or it was made for an earlier connection: an observation never outlives an edit.
 */
export function getMachineFlockMcpReadiness(
  rows: MachineFlockRowMap,
  server: Pick<WorkspaceMcpServerMeta, 'id' | 'connection'>
): McpMachineReadiness | undefined {
  const observed = readMcpReadinessRow(rows, server.id);
  return observed?.fingerprint === mcpConnectionFingerprint(server.connection)
    ? observed
    : undefined;
}

/**
 * Records one observation. An unchanged state, tool count and fingerprint keeps
 * the stored row, so repeated checks do not grow the document; the stamp is
 * renewed hourly like the Sorbet mirror. A "ready" row is never replaced by
 * "authorized" for the same connection: a sign-in says less than a tool listing.
 * Returns whether anything was written.
 */
export function writeMcpReadinessToFlock(
  flock: MachineFlockWritableFlock,
  mcpServerId: McpServerId,
  readiness: McpMachineReadiness,
  nowMs: number
): boolean {
  const value = McpMachineReadinessSchema.parse(readiness);
  const previous = readMcpReadinessRow(
    readMachineFlockRowsFromFlock(flock, {
      prefixes: [machineFlockKeys.mcpReadiness(mcpServerId)],
    }),
    mcpServerId
  );
  const sameConnection = previous?.fingerprint === value.fingerprint;
  if (
    sameConnection &&
    ((previous.state === value.state &&
      previous.toolCount === value.toolCount &&
      value.observedAt - previous.observedAt < SORBET_MIRROR_STAMP_RENEWAL_MS) ||
      (previous.state === 'ready' && value.state === 'authorized'))
  )
    return false;
  flock.set(machineFlockKeys.mcpReadiness(mcpServerId), value, nowMs);
  flock.commit();
  return true;
}

const isMcpDefaultRow = (
  row: MachineFlockRow | undefined
): row is { key: MachineFlockMcpDefaultKey; value: McpDefaultSelection } =>
  row?.key[0] === 'mcpDefault';

/** This machine's own default MCP selection, or undefined when inheriting workspace defaults. */
export function getMachineFlockMcpDefault(
  rows: MachineFlockRowMap
): McpDefaultSelection | undefined {
  const row = rows[serializeMachineFlockKey(machineFlockKeys.mcpDefault())];
  return isMcpDefaultRow(row) ? row.value : undefined;
}
