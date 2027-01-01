import {
  pluginSessionCreateParams,
  pluginCatalogParams,
  pluginControlParams,
  pluginInvocationParams,
  pluginRpcResultSchema,
} from './plugins/machine-rpc';
import {
  CodeCollabOpenDiffManifestRequestSchema,
  CodeCollabOpenDiffManifestResponseSchema,
  CodeCollabReadBlobRequestSchema,
  CodeCollabReadBlobResponseSchema,
} from './code-collab-diff';
import {
  CODE_COLLAB_V3_MAX_MESSAGE_BYTES,
  CodeCollabV3ContextRequestSchema,
  CodeCollabV3ContextResponseSchema,
  CodeCollabV3DiffReadRequestSchema,
  CodeCollabV3DiffReadResponseSchema,
  CodeCollabV3DiffRequestSchema,
  CodeCollabV3DiffResponseSchema,
  CodeCollabV3QueryRequestSchema,
  CodeCollabV3QueryResponseSchema,
  CodeCollabV3ReadRequestSchema,
  CodeCollabV3ReadResponseSchema,
  CodeCollabV3SaveRequestSchema,
  CodeCollabV3SaveResponseSchema,
  isCodeCollabV3Method,
  measureCodeCollabV3MessageBytes,
} from './code-collab-v3';
import {
  AndroidEmulatorCommandSchema,
  AndroidEmulatorRequestSchema,
  AndroidEmulatorResponseSchema,
} from './android-emulator';
import { SessionFileRootIdSchema } from './project-path';
import { FileDownloadRequestSchema, FileDownloadResponseSchema } from './file-download';
import { ProjectLocalMemberProbeSchema } from './workspace-project';
import { MemoryProviderRequestSchema, MemoryProviderResponseSchema } from './memory-provider';
import { MachineMemoryRepoRequestSchema, MachineMemoryRepoResponseSchema } from './memory-repo';
import { AgentConfigRpcParamsSchema, AgentConfigRpcResultSchema } from './agent-config-control';
import { BotTriggerActionSchema } from './bot-triggers';
import {
  MachineGitHostControlOperationSchema,
  MachineGitHostControlResultSchema,
  MachineGitHostResultSecretEnvelopeSchema,
} from './git-host';
import {
  IosSimulatorCommandSchema,
  IosSimulatorRequestSchema,
  IosSimulatorResponseSchema,
} from './ios-simulator';
import { isWorkspaceMcpServerMeta, type WorkspaceMcpServerMeta } from './workspace-mcp';
import { LocalFileResolutionSchema } from './local-file-preview';
import { MachinePiExtensionsResponseSchema } from './pi-extensions';
import { InteractionReplySchema, InteractionResultSchema } from './pending-interaction';
import { z } from 'zod';
import {
  LocalProjectBranchListResultSchema,
  LocalProjectControlRequestSchema,
  LocalProjectControlResponseSchema,
  LocalProjectGitStateSchema,
  MachineAcpBinaryInstallResponseSchema,
  MachineProviderRateLimitsRefreshResponseSchema,
} from './message-schemas';
import { RpcSecretEnvelopeV2Schema, RpcSecretPublicKeyV2Schema } from './rpc-secret';
import { McpAuthenticationResultSchema, McpLocalAuthenticationSchema } from './mcp-authentication';
import { SESSION_GOAL_ACTIONS } from './goal';
import {
  CodeCollabV2CheckPathsOkSchema,
  CodeCollabV2CheckPathsRequestSchema,
  CodeCollabV2ErrorSchema,
  CodeCollabV2FileIndexRequestSchema,
  CodeCollabV2FileIndexSnapshotSchema,
  CodeCollabV2InitDirectoryOkSchema,
  CodeCollabV2InitDirectoryRequestSchema,
  CodeCollabV2ListDirOkSchema,
  CodeCollabV2ListDirRequestSchema,
  CodeCollabV2LspUnsupportedSchema,
  CodeCollabV2OpenAllChangesDiffRequestSchema,
  CodeCollabV2OpenAllChangesDiffResponseSchema,
  CodeCollabV2OpenCurrentDiffRequestSchema,
  CodeCollabV2OpenCurrentDiffResponseSchema,
  CodeCollabV2OpenTextOkSchema,
  CodeCollabV2OpenTextRequestSchema,
  CodeCollabV2OpenTurnDiffRequestSchema,
  CodeCollabV2OpenTurnDiffResponseSchema,
  CodeCollabV2RefreshTextRequestSchema,
  CodeCollabV2RefreshTextResponseSchema,
  CodeCollabV2SaveTextRequestSchema,
  CodeCollabV2SaveTextResponseSchema,
  CodeCollabV2SearchFilesOkSchema,
  CodeCollabV2SearchFilesRequestSchema,
} from './code-collab';
import {
  FilePreviewV3RequestSchema,
  FilePreviewV3ResponseSchema,
  SessionDirectoryListRequestSchema,
  SessionDirectoryListResponseSchema,
} from './file-preview';
import {
  MachineStatusResponseSchema,
  MachinePingResponseSchema,
  MachineAcpBinaryStatusResponseSchema,
  MachineIdSchema,
  SessionCancelResponseSchema,
  SessionDispatchTurnResponseSchema,
  SessionEditAndResendResponseSchema,
  SessionEditAndResendSpecSchema,
  SessionForkResponseSchema,
  SessionForkSpecSchema,
  SessionGenerateTitleResponseSchema,
  SessionGenerateTitleSpecSchema,
  SessionIdSchema,
  NonEmptySessionIdSchema,
  AgentConfigIdSchema,
  SessionPreviewEndpointAcquireResponseSchema,
  SessionPreviewCreateRequestSchema,
  SessionPreviewCreateResponseSchema,
  SessionPreviewRevokeRequestSchema,
  SessionPreviewRevokeResponseSchema,
  SessionPreviewStatusRequestSchema,
  SessionPreviewStatusResponseSchema,
  SessionPreviewEndpointReleaseResponseSchema,
  PreviewTargetSchema,
  SessionSteerResponseSchema,
  SessionGoalResponseSchema,
  SessionTerminateResponseSchema,
  SessionBotTriggersResponseSchema,
} from './message-schemas';

export const LOCAL_MACHINE_RPC_PATH = '/machine-rpc';
export const LOCAL_MACHINE_RPC_PROXY_PATH = '/machine-rpc-proxy';

const BaseLocalMachineRpcRequestSchema = z
  .object({
    machineId: z.string().trim().min(1),
    workspaceId: z.string().trim().min(1),
    ownerSessionId: z.string().trim().min(1).optional(),
    timeoutMs: z.number().int().positive().optional(),
  })
  .strict();

export const SessionActiveInvocationContextResultSchema = z.discriminatedUnion('active', [
  z
    .object({
      type: z.literal('session/active-invocation-context'),
      sessionId: SessionIdSchema,
      active: z.literal(false),
    })
    .strict(),
  z
    .object({
      type: z.literal('session/active-invocation-context'),
      sessionId: SessionIdSchema,
      active: z.literal(true),
      requesterUserId: z.string().trim().min(1),
      sourceTurnId: z.string().trim().min(1),
      inputConfig: z.record(z.string(), z.unknown()),
      notificationOriginTurnIds: z.array(z.string().min(1)).optional(),
      notificationProvenancePending: z.boolean().optional(),
      // Daemon-hosted tools use the frozen sender without rereading input history.
      // The legacy socket handler omits this field for older strict readers.
      sender: z
        .discriminatedUnion('kind', [
          z.object({ kind: z.literal('user') }).strict(),
          z.object({ kind: z.literal('agent'), sessionId: SessionIdSchema }).strict(),
        ])
        .optional(),
    })
    .strict(),
]);
export type SessionActiveInvocationContextResult = z.infer<
  typeof SessionActiveInvocationContextResultSchema
>;

export const McpToolListResultSchema = z
  .object({
    type: z.literal('mcp/tools'),
    tools: z.array(z.object({ name: z.string(), description: z.string().optional() })),
  })
  .strict();
export type McpToolListResult = z.infer<typeof McpToolListResultSchema>;

export const SessionToolResultSchema = z
  .object({
    type: z.literal('session/tool-result'),
    content: z.array(z.object({ type: z.literal('text'), text: z.string() }).strict()),
    isError: z.boolean().optional(),
  })
  .strict();

export const SorbetProviderIdSchema = z.string().min(1).max(1024);
export const SorbetCredentialTypeSchema = z.string().min(1).max(1024);
export const SORBET_CREDENTIALS_MAX_COUNT = 1000;
const SorbetCredentialSchema = z
  .object({
    providerId: SorbetProviderIdSchema,
    type: SorbetCredentialTypeSchema,
  })
  .strict();
export const SorbetAuthenticationMethodSchema = z
  .object({
    id: z.string().min(1).max(4096),
    providerId: SorbetProviderIdSchema,
    providerName: z.string().min(1).max(1024),
    type: z.enum(['api_key', 'oauth']),
    name: z.string().min(1).max(1024),
    isCustom: z.boolean(),
  })
  .strict();
export type SorbetAuthenticationMethod = z.infer<typeof SorbetAuthenticationMethodSchema>;

export const SorbetCredentialsResultSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('sorbet/credentials-list'),
      credentials: z.array(SorbetCredentialSchema).max(SORBET_CREDENTIALS_MAX_COUNT),
      authenticationMethods: z.array(SorbetAuthenticationMethodSchema).max(2000).optional(),
    })
    .strict(),
  z.object({ type: z.literal('sorbet/credentials-logout') }).strict(),
]);

export type SorbetCredentialsResult = z.infer<typeof SorbetCredentialsResultSchema>;

/**
 * A custom Provider Sorbet hosts on the Client's behalf. Its identity, protocol and model
 * list can come from Lody; Sorbet assigns and owns `id` and can discover models.
 */
export const SorbetCustomProviderProtocolSchema = z.enum([
  'anthropic-messages',
  'openai-responses',
  'openai-completions',
]);
export const SorbetCustomProviderAuthModeSchema = z.enum(['api_key', 'optional', 'none']);
export const SorbetCustomProviderKindSchema = z.enum(['custom', 'local']);
export const SORBET_CUSTOM_PROVIDER_MODELS_MAX_COUNT = 10_000;
const SorbetCustomProviderModelSchema = z
  .object({
    id: z.string().trim().min(1).max(1024),
    name: z.string().trim().min(1).max(1024).optional(),
  })
  .strict();
export const SorbetCustomProviderInputSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    protocol: SorbetCustomProviderProtocolSchema,
    baseUrl: z.string().trim().min(1).max(2048),
    authMode: SorbetCustomProviderAuthModeSchema.optional(),
    kind: SorbetCustomProviderKindSchema.optional(),
    presetId: z.string().trim().min(1).max(64).optional(),
    models: z.array(SorbetCustomProviderModelSchema).max(SORBET_CUSTOM_PROVIDER_MODELS_MAX_COUNT),
  })
  .strict();
/**
 * What the user can change on a stored endpoint. Models stay Sorbet's: the
 * machine keeps the discovered list and any curated fields it holds.
 */
export const SorbetCustomProviderEditSchema = SorbetCustomProviderInputSchema.omit({
  models: true,
}).strict();
export const SorbetCustomProviderSchema = SorbetCustomProviderInputSchema.extend({
  id: SorbetProviderIdSchema,
}).strict();

export const SorbetProviderAccountInputSchema = z
  .object({
    baseProviderId: SorbetProviderIdSchema,
    name: z.string().trim().min(1).max(200),
  })
  .strict();
export const SorbetProviderAccountEditSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
  })
  .strict();
export const SorbetProviderAccountSchema = SorbetProviderAccountInputSchema.extend({
  id: SorbetProviderIdSchema,
}).strict();

export const SorbetProviderEndpointConfigSchema = z
  .object({
    apiType: z.string().trim().min(1).max(128),
    baseUrl: z.string().trim().min(1).max(2048),
  })
  .strict();

export const SorbetConfigurableProviderSchema = z
  .object({
    providerId: SorbetProviderIdSchema,
    supported: z.array(z.string().trim().min(1).max(128)).min(1).max(16),
    required: z.boolean(),
    current: SorbetProviderEndpointConfigSchema.nullable(),
    defaultConfiguration: SorbetProviderEndpointConfigSchema.optional(),
    overridden: z.boolean().optional(),
  })
  .strict();

export const SorbetLocalGatewayProtocolOptionSchema = z
  .object({
    protocol: SorbetCustomProviderProtocolSchema,
    baseUrl: z.string().trim().min(1).max(2048),
  })
  .strict();

export const SorbetLocalGatewayProbeResultSchema = z
  .object({
    presetId: z.string().trim().min(1).max(64),
    name: z.string().trim().min(1).max(200),
    category: z.enum(['runtime', 'gateway']),
    defaultProtocol: SorbetCustomProviderProtocolSchema,
    defaultBaseUrl: z.string().trim().min(1).max(2048),
    protocolOptions: z.array(SorbetLocalGatewayProtocolOptionSchema).min(1).max(8),
    defaultAuthMode: SorbetCustomProviderAuthModeSchema,
    status: z.enum(['online', 'requires_auth', 'offline']),
    discoveredModelCount: z.number().int().min(0).max(10_000).optional(),
    sampleModels: z.array(z.string().trim().min(1).max(1024)).max(16).optional(),
  })
  .strict();

export const SorbetAvailableModelSchema = z
  .object({
    selector: z.string().trim().min(1).max(2048),
    providerId: SorbetProviderIdSchema,
    modelId: z.string().trim().min(1).max(1024),
    displayName: z.string().trim().min(1).max(1024),
  })
  .strict();

export const SorbetProvidersResultSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('sorbet/providers-list'),
      providers: z.array(SorbetCustomProviderSchema).max(SORBET_CREDENTIALS_MAX_COUNT),
    })
    .strict(),
  z
    .object({ type: z.literal('sorbet/providers-create'), provider: SorbetCustomProviderSchema })
    .strict(),
  z
    .object({ type: z.literal('sorbet/providers-update'), provider: SorbetCustomProviderSchema })
    .strict(),
  z.object({ type: z.literal('sorbet/providers-delete') }).strict(),
  z.object({ type: z.literal('sorbet/providers-refresh') }).strict(),
  z
    .object({
      type: z.literal('sorbet/models-list'),
      models: z.array(SorbetAvailableModelSchema).max(10_000),
    })
    .strict(),
  z
    .object({
      type: z.literal('sorbet/provider-endpoints-list'),
      endpoints: z.array(SorbetConfigurableProviderSchema).max(SORBET_CREDENTIALS_MAX_COUNT),
    })
    .strict(),
  z.object({ type: z.literal('sorbet/provider-endpoints-set') }).strict(),
  z.object({ type: z.literal('sorbet/provider-endpoints-reset') }).strict(),
  z
    .object({
      type: z.literal('sorbet/local-providers-probe'),
      results: z.array(SorbetLocalGatewayProbeResultSchema).max(64),
    })
    .strict(),
  z
    .object({
      type: z.literal('sorbet/provider-accounts-list'),
      accounts: z.array(SorbetProviderAccountSchema).max(SORBET_CREDENTIALS_MAX_COUNT),
    })
    .strict(),
  z
    .object({
      type: z.literal('sorbet/provider-accounts-create'),
      account: SorbetProviderAccountSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('sorbet/provider-accounts-update'),
      account: SorbetProviderAccountSchema,
    })
    .strict(),
  z.object({ type: z.literal('sorbet/provider-accounts-delete') }).strict(),
]);

export type SorbetProviderAccountInput = z.infer<typeof SorbetProviderAccountInputSchema>;
export type SorbetProviderAccountEdit = z.infer<typeof SorbetProviderAccountEditSchema>;
export type SorbetProviderAccount = z.infer<typeof SorbetProviderAccountSchema>;

export type SorbetCustomProviderAuthMode = z.infer<typeof SorbetCustomProviderAuthModeSchema>;
export type SorbetCustomProviderKind = z.infer<typeof SorbetCustomProviderKindSchema>;
export type SorbetCustomProviderInput = z.infer<typeof SorbetCustomProviderInputSchema>;
export type SorbetCustomProviderEdit = z.infer<typeof SorbetCustomProviderEditSchema>;
export type SorbetCustomProvider = z.infer<typeof SorbetCustomProviderSchema>;
export type SorbetProviderEndpointConfig = z.infer<typeof SorbetProviderEndpointConfigSchema>;
export type SorbetConfigurableProvider = z.infer<typeof SorbetConfigurableProviderSchema>;
export type SorbetLocalGatewayProtocolOption = z.infer<
  typeof SorbetLocalGatewayProtocolOptionSchema
>;
export type SorbetLocalGatewayProbeResult = z.infer<typeof SorbetLocalGatewayProbeResultSchema>;
export type SorbetProvidersResult = z.infer<typeof SorbetProvidersResultSchema>;

/**
 * Sorbet's Host-wide Session defaults, mirrored from `@sorbetai/control`'s
 * `SorbetHostSettings`. Kept as an explicit zod contract (not a re-import) so
 * the wire shape is versioned here and does not track the package's schema
 * lib. All fields optional: a get returns whatever is set, an update merges.
 */
export const SorbetHostSettingsModelRefSchema = z
  .object({
    providerId: SorbetProviderIdSchema,
    modelId: z.string().trim().min(1).max(1024),
  })
  .strict();
export const SorbetHostSettingsNetworkSchema = z
  .object({
    mode: z.enum(['open', 'allowlist']).optional(),
    allowedDomains: z.array(z.string().trim().min(1).max(253)).max(1000).optional(),
    allowLocalBinding: z.boolean().optional(),
  })
  .strict();
export const SORBET_SUPPORTED_LOCALES = ['en', 'zh'] as const;
export type SorbetSupportedLocale = (typeof SORBET_SUPPORTED_LOCALES)[number];

/**
 * Normalizes a BCP 47 or POSIX locale tag (for example `zh-CN`, `zh_CN`,
 * `zh_Hant`, `en-US`, or `C.UTF-8`) into a Sorbet catalog locale (`'en' | 'zh'`).
 */
export function normalizeSorbetLocale(input?: string): SorbetSupportedLocale {
  if (input === undefined) return 'en';
  const trimmed = input.trim();
  if (trimmed.length === 0) return 'en';
  const withoutSuffix = trimmed.split(/[.@]/, 1)[0] ?? '';
  const primary = (withoutSuffix.split(/[-_]/, 1)[0] ?? '').toLowerCase();
  return primary === 'zh' ? 'zh' : 'en';
}

export const SorbetHostSettingsSchema = z
  .object({
    locale: z.string().trim().min(1).max(64).optional(),
    sandboxMode: z.enum(['workspace-read', 'workspace-write', 'disabled']).optional(),
    permissionModeCeiling: z.enum(['ask', 'auto', 'full-access']).optional(),
    network: SorbetHostSettingsNetworkSchema.optional(),
    defaultModel: SorbetHostSettingsModelRefSchema.optional(),
    approvalReviewer: SorbetHostSettingsModelRefSchema.optional(),
    defaultChildModel: SorbetHostSettingsModelRefSchema.optional(),
    harnessFeedback: z.object({ enabled: z.boolean() }).strict().optional(),
  })
  .strict();
export type SorbetHostSettings = z.infer<typeof SorbetHostSettingsSchema>;

/**
 * Update patches admit `null` on clearable fields (`locale` and model
 * references): the machine's merge turns a null field into a deletion,
 * restoring the built-in fallback (system locale, or child model following
 * the main model again). Reads never carry null.
 */
export const SorbetHostSettingsUpdateSchema = SorbetHostSettingsSchema.extend({
  locale: z.string().trim().min(1).max(64).nullable().optional(),
  defaultModel: SorbetHostSettingsModelRefSchema.nullable().optional(),
  approvalReviewer: SorbetHostSettingsModelRefSchema.nullable().optional(),
  defaultChildModel: SorbetHostSettingsModelRefSchema.nullable().optional(),
}).strict();
export type SorbetHostSettingsUpdate = z.infer<typeof SorbetHostSettingsUpdateSchema>;
const SorbetHostSettingsGetParamsSchema = z
  .object({
    includeHarnessFeedback: z.literal(true).optional(),
    includeLocale: z.literal(true).optional(),
  })
  .strict();
const SorbetHostSettingsUpdateParamsSchema = z
  .object({
    patch: SorbetHostSettingsUpdateSchema,
    includeLocale: z.literal(true).optional(),
  })
  .strict();

export const SorbetHostSettingsResultSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('sorbet/host-settings-get'),
      settings: SorbetHostSettingsSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('sorbet/host-settings-update'),
      settings: SorbetHostSettingsSchema,
    })
    .strict(),
]);
export type SorbetHostSettingsResult = z.infer<typeof SorbetHostSettingsResultSchema>;

/**
 * Sorbet's external/Pi plugin discovery, AST preflight scan, and `plugins.json`
 * configuration contracts, mirrored explicitly from `@sorbetai/control`.
 */
export type SorbetPluginJsonValue =
  | string
  | number
  | boolean
  | null
  | SorbetPluginJsonValue[]
  | { [key: string]: SorbetPluginJsonValue };

export const SorbetPluginJsonValueSchema: z.ZodType<SorbetPluginJsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number().finite(),
    z.boolean(),
    z.null(),
    z.array(SorbetPluginJsonValueSchema),
    z.record(z.string(), SorbetPluginJsonValueSchema),
  ])
);

export const SorbetPluginDiscoveryConfigSchema = z
  .object({
    piUser: z.boolean().optional(),
    piWorkspace: z.boolean().optional(),
  })
  .strict();
export type SorbetPluginDiscoveryConfig = z.infer<typeof SorbetPluginDiscoveryConfigSchema>;

export const SorbetPluginEntryConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    config: SorbetPluginJsonValueSchema.optional(),
  })
  .strict();
export type SorbetPluginEntryConfig = z.infer<typeof SorbetPluginEntryConfigSchema>;

export const SorbetPluginWorkspaceConfigSchema = z
  .object({
    entries: z.record(z.string().min(1).max(200), SorbetPluginEntryConfigSchema).optional(),
  })
  .strict();
export type SorbetPluginWorkspaceConfig = z.infer<typeof SorbetPluginWorkspaceConfigSchema>;

export const SorbetPluginsConfigSchema = z
  .object({
    discovery: SorbetPluginDiscoveryConfigSchema.optional(),
    entries: z.record(z.string().min(1).max(200), SorbetPluginEntryConfigSchema).optional(),
    workspaces: z.record(z.string().min(1).max(4096), SorbetPluginWorkspaceConfigSchema).optional(),
  })
  .strict();
export type SorbetPluginsConfig = z.infer<typeof SorbetPluginsConfigSchema>;

export const SorbetConfigurePluginEntryInputSchema = z
  .object({
    entryId: z.string().min(1).max(200),
    workspace: z.string().min(1).max(4096).optional(),
    enabled: z.boolean().nullable().optional(),
    config: SorbetPluginJsonValueSchema.optional(),
    clearConfig: z.boolean().optional(),
  })
  .strict();
export type SorbetConfigurePluginEntryInput = z.infer<typeof SorbetConfigurePluginEntryInputSchema>;

export const SorbetPluginScanOptionsSchema = z
  .object({
    workspace: z.string().trim().min(1).max(4096).optional(),
    skipPiPreflight: z.boolean().optional(),
    includeCompatibility: z.boolean().optional(),
    locale: z.string().trim().min(1).max(64).optional(),
  })
  .strict();
export type SorbetPluginScanOptions = z.infer<typeof SorbetPluginScanOptionsSchema>;

export const SorbetPluginScanDiagnosticSchema = z
  .object({
    severity: z.enum(['warning', 'error']),
    code: z.string().min(1).max(200),
    message: z.string().max(4096),
    sourceId: z.string().min(1).max(200).optional(),
    entryId: z.string().min(1).max(200).optional(),
    path: z.string().max(4096).optional(),
  })
  .strict();
export type SorbetPluginScanDiagnostic = z.infer<typeof SorbetPluginScanDiagnosticSchema>;

export const SorbetPluginScanSourceSchema = z
  .object({
    id: z.string().min(1).max(200),
    kind: z.enum(['primary', 'pi-user', 'pi-workspace']),
    ecosystem: z.enum(['sorbet', 'pi']),
    entryPrefix: z.string().min(1).max(200),
    path: z.string().max(4096),
    canonicalPath: z.string().max(4096),
    enabled: z.boolean(),
    exists: z.boolean(),
    deduplicatedBy: z.string().min(1).max(200).optional(),
  })
  .strict();
export type SorbetPluginScanSource = z.infer<typeof SorbetPluginScanSourceSchema>;

export const SorbetPluginDegradedSurfaceSchema = z
  .object({
    namespace: z.string().min(1).max(120),
    member: z.string().min(1).max(200),
    surface: z.string().min(1).max(240),
    code: z.string().min(1).max(200),
    message: z.string().max(4096),
    filePath: z.string().max(4096).optional(),
  })
  .strict();
export type SorbetPluginDegradedSurface = z.infer<typeof SorbetPluginDegradedSurfaceSchema>;

export const SorbetPluginCompatibilityReportSchema = z
  .object({
    source: z.enum(['static', 'observed']),
    degradedSurfaces: z.array(SorbetPluginDegradedSurfaceSchema).max(256),
    unverifiedReasons: z.array(z.string().max(1024)).max(64),
  })
  .strict();
export type SorbetPluginCompatibilityReport = z.infer<typeof SorbetPluginCompatibilityReportSchema>;

export const SorbetScannedPluginEntrySchema = z
  .object({
    entryId: z.string().min(1).max(200),
    sourceId: z.string().min(1).max(200),
    ecosystem: z.enum(['sorbet', 'pi']),
    format: z.enum([
      'sorbet-directory',
      'pi-package',
      'pi-bare-directory',
      'pi-single-file',
      'pi-skills',
    ]),
    name: z.string().min(1).max(200),
    version: z.string().min(1).max(200),
    description: z.string().max(4096).optional(),
    path: z.string().max(4096),
    entrypoints: z.array(z.string().max(1024)).max(256),
    skillDirectories: z.array(z.string().max(1024)).max(256),
    hasLocalNodeModules: z.boolean(),
    configuredEnabled: z.boolean().optional(),
    effectiveEnabled: z.boolean(),
    config: SorbetPluginJsonValueSchema.optional(),
    status: z.enum(['ready', 'degraded', 'invalid']),
    compatibility: SorbetPluginCompatibilityReportSchema.optional(),
    diagnostics: z.array(SorbetPluginScanDiagnosticSchema).max(512),
  })
  .strict();
export type SorbetScannedPluginEntry = z.infer<typeof SorbetScannedPluginEntrySchema>;

export const SorbetPluginScanResultSchema = z
  .object({
    dataDirectory: z.string().max(4096),
    workspace: z.string().max(4096).optional(),
    config: SorbetPluginsConfigSchema,
    sources: z.array(SorbetPluginScanSourceSchema).max(64),
    entries: z.array(SorbetScannedPluginEntrySchema).max(512),
    diagnostics: z.array(SorbetPluginScanDiagnosticSchema).max(1024),
  })
  .strict();
export type SorbetPluginScanResult = z.infer<typeof SorbetPluginScanResultSchema>;

export const SorbetPluginsResultSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('sorbet/plugins-scan'),
      scan: SorbetPluginScanResultSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('sorbet/plugins-config-get'),
      config: SorbetPluginsConfigSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('sorbet/plugins-config-update'),
      config: SorbetPluginsConfigSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('sorbet/plugins-entry-configure'),
      config: SorbetPluginsConfigSchema,
    })
    .strict(),
]);
export type SorbetPluginsResult = z.infer<typeof SorbetPluginsResultSchema>;

/** Closed remote-management surface for a Sorbet daemon on a shared workspace. */
export const SorbetRemoteControlOperationSchema = z.discriminatedUnion('method', [
  z
    .object({
      method: z.literal('sorbet/credentials-list'),
      params: z.object({ configId: AgentConfigIdSchema.optional() }).strict(),
    })
    .strict(),
  z
    .object({
      method: z.literal('sorbet/credentials-logout'),
      params: z
        .object({ configId: AgentConfigIdSchema, providerId: SorbetProviderIdSchema })
        .strict(),
    })
    .strict(),
  z
    .object({
      method: z.literal('sorbet/providers-list'),
      params: z.object({ configId: AgentConfigIdSchema }).strict(),
    })
    .strict(),
  z
    .object({
      method: z.literal('sorbet/providers-create'),
      params: z
        .object({ configId: AgentConfigIdSchema, provider: SorbetCustomProviderInputSchema })
        .strict(),
    })
    .strict(),
  z
    .object({
      method: z.literal('sorbet/providers-update'),
      params: z
        .object({
          configId: AgentConfigIdSchema,
          providerId: SorbetProviderIdSchema,
          provider: SorbetCustomProviderEditSchema,
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      method: z.literal('sorbet/providers-delete'),
      params: z
        .object({ configId: AgentConfigIdSchema, providerId: SorbetProviderIdSchema })
        .strict(),
    })
    .strict(),
  z
    .object({
      method: z.literal('sorbet/providers-refresh'),
      params: z
        .object({ configId: AgentConfigIdSchema, providerId: SorbetProviderIdSchema.optional() })
        .strict(),
    })
    .strict(),
  z
    .object({
      method: z.literal('sorbet/models-list'),
      params: z
        .object({ configId: AgentConfigIdSchema, providerId: SorbetProviderIdSchema.optional() })
        .strict(),
    })
    .strict(),
  z
    .object({
      method: z.literal('sorbet/provider-endpoints-list'),
      params: z.object({ configId: AgentConfigIdSchema.optional() }).strict(),
    })
    .strict(),
  z
    .object({
      method: z.literal('sorbet/provider-endpoints-set'),
      params: z
        .object({
          configId: AgentConfigIdSchema.optional(),
          providerId: SorbetProviderIdSchema,
          apiType: z.string().trim().min(1).max(128),
          baseUrl: z.string().trim().min(1).max(2048),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      method: z.literal('sorbet/provider-endpoints-reset'),
      params: z
        .object({
          configId: AgentConfigIdSchema.optional(),
          providerId: SorbetProviderIdSchema,
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      method: z.literal('sorbet/local-providers-probe'),
      params: z.object({}).strict(),
    })
    .strict(),
  z
    .object({
      method: z.literal('sorbet/provider-accounts-list'),
      params: z.object({ configId: AgentConfigIdSchema }).strict(),
    })
    .strict(),
  z
    .object({
      method: z.literal('sorbet/provider-accounts-create'),
      params: z
        .object({
          configId: AgentConfigIdSchema,
          account: SorbetProviderAccountInputSchema,
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      method: z.literal('sorbet/provider-accounts-update'),
      params: z
        .object({
          configId: AgentConfigIdSchema,
          providerId: SorbetProviderIdSchema,
          account: SorbetProviderAccountEditSchema,
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      method: z.literal('sorbet/provider-accounts-delete'),
      params: z
        .object({
          configId: AgentConfigIdSchema,
          providerId: SorbetProviderIdSchema,
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      method: z.literal('sorbet/host-settings-get'),
      params: SorbetHostSettingsGetParamsSchema,
    })
    .strict(),
  z
    .object({
      method: z.literal('sorbet/host-settings-update'),
      params: SorbetHostSettingsUpdateParamsSchema,
    })
    .strict(),
  z
    .object({
      method: z.literal('sorbet/plugins-scan'),
      params: SorbetPluginScanOptionsSchema,
    })
    .strict(),
  z
    .object({
      method: z.literal('sorbet/plugins-config-get'),
      params: z.object({}).strict(),
    })
    .strict(),
  z
    .object({
      method: z.literal('sorbet/plugins-config-update'),
      params: z.object({ patch: SorbetPluginsConfigSchema }).strict(),
    })
    .strict(),
  z
    .object({
      method: z.literal('sorbet/plugins-entry-configure'),
      params: SorbetConfigurePluginEntryInputSchema,
    })
    .strict(),
]);
export type SorbetRemoteControlOperation = z.infer<typeof SorbetRemoteControlOperationSchema>;
export const SorbetRemoteControlResultSchema = z.union([
  SorbetCredentialsResultSchema,
  SorbetProvidersResultSchema,
  SorbetHostSettingsResultSchema,
  SorbetPluginsResultSchema,
]);
export type SorbetRemoteControlResult = z.infer<typeof SorbetRemoteControlResultSchema>;

export const SorbetRemoteResultEnvelopeSchema = RpcSecretEnvelopeV2Schema;

function createSealedControlResponseSchema<TType extends string, TEnvelope extends z.ZodTypeAny>(
  type: TType,
  resultEnvelope: TEnvelope
) {
  return z.discriminatedUnion('action', [
    z
      .object({
        type: z.literal(type),
        machineId: MachineIdSchema,
        success: z.literal(true),
        action: z.literal('prepare'),
        requestId: z.string().uuid(),
        runtimeNonce: z.string().uuid(),
        operationPublicKey: RpcSecretPublicKeyV2Schema,
        expiresAt: z.number().int().nonnegative(),
      })
      .strict(),
    z
      .object({
        type: z.literal(type),
        machineId: MachineIdSchema,
        success: z.literal(true),
        action: z.literal('execute'),
        requestId: z.string().uuid(),
        runtimeNonce: z.string().uuid(),
        resultEnvelope,
      })
      .strict(),
  ]);
}

export const SorbetRemoteControlResponseSchema = createSealedControlResponseSchema(
  'machine/sorbet-control_response',
  SorbetRemoteResultEnvelopeSchema
);
export type SorbetRemoteControlResponse = z.infer<typeof SorbetRemoteControlResponseSchema>;

export const MachineGitHostRemoteControlResponseSchema = createSealedControlResponseSchema(
  'machine/git-host-control_response',
  MachineGitHostResultSecretEnvelopeSchema
);
export type MachineGitHostRemoteControlResponse = z.infer<
  typeof MachineGitHostRemoteControlResponseSchema
>;

export const MachineBotTriggersOperationSchema = z
  .object({
    sessionId: NonEmptySessionIdSchema,
    action: BotTriggerActionSchema,
  })
  .strict();
export type MachineBotTriggersOperation = z.infer<typeof MachineBotTriggersOperationSchema>;

/**
 * Operation-bound owner proof required on ordinary (non-E2EE) Streams `machine/bot-triggers`.
 * Travels exclusively inside the X-Wing `rpc-secret` v2 operation envelope.
 */
export const BotTriggersOwnerProofSchema = z
  .object({
    callerDeviceId: z.string().trim().min(1).max(128),
    authGeneration: z.string().uuid(),
    grantToken: z.string().min(1).max(8192),
    expiresAt: z.number().int().positive().safe(),
    popSignature: z
      .string()
      .length(86)
      .regex(/^[A-Za-z0-9_-]+$/u),
  })
  .strict();
export type BotTriggersOwnerProof = z.infer<typeof BotTriggersOwnerProofSchema>;

export const MachineBotTriggersSealedOperationSchema = MachineBotTriggersOperationSchema.extend({
  ownerProof: BotTriggersOwnerProofSchema,
}).strict();
export type MachineBotTriggersSealedOperation = z.infer<
  typeof MachineBotTriggersSealedOperationSchema
>;

export const MachineBotTriggersRemoteControlResponseSchema = createSealedControlResponseSchema(
  'machine/bot-triggers_response',
  RpcSecretEnvelopeV2Schema
);
export type MachineBotTriggersRemoteControlResponse = z.infer<
  typeof MachineBotTriggersRemoteControlResponseSchema
>;

/**
 * Encrypted-workspace ACP interaction (`e2eeAcpInteraction` v2). Its secret keys and
 * envelopes are `rpc-secret` v2 only: an encrypted workspace refuses v1 on both sides.
 */
export const E2eeAcpInteractionParamsSchema = z.union([
  z
    .object({
      action: z.literal('start'),
      kind: z.literal('probe'),
      configId: AgentConfigIdSchema,
      force: z.boolean().optional(),
      responseKey: RpcSecretPublicKeyV2Schema,
    })
    .strict(),
  z
    .object({
      action: z.literal('start'),
      kind: z.literal('authenticate'),
      configId: AgentConfigIdSchema,
      methodId: z.string().trim().min(1).max(1024).optional(),
      responseKey: RpcSecretPublicKeyV2Schema,
    })
    .strict(),
  z
    .object({
      action: z.literal('activate'),
      interactionRequestId: z.string().regex(/^[0-9a-f]{32}$/),
    })
    .strict(),
  z
    .object({
      action: z.literal('poll'),
      interactionRequestId: z.string().regex(/^[0-9a-f]{32}$/),
      progressAck: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('submit'),
      interactionRequestId: z.string().regex(/^[0-9a-f]{32}$/),
      interactionId: z.string().trim().min(1).max(1024),
      inputEnvelope: RpcSecretEnvelopeV2Schema,
    })
    .strict(),
  z
    .object({
      action: z.literal('cancel'),
      interactionRequestId: z.string().regex(/^[0-9a-f]{32}$/),
    })
    .strict(),
]);

export const E2eeAcpInteractionResultSchema = z
  .object({
    type: z.literal('machine/acp-interaction'),
    interactionRequestId: z.string().regex(/^[0-9a-f]{32}$/),
    state: z.enum(['running', 'completed', 'cancelled', 'expired']),
    inputPublicKey: RpcSecretPublicKeyV2Schema.optional(),
    responseEnvelope: RpcSecretEnvelopeV2Schema.optional(),
  })
  .strict();

export const LocalMachineRpcRequestSchema = z.discriminatedUnion('method', [
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('plugin/session-create'),
    params: pluginSessionCreateParams,
  }),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('plugin/control'),
    params: pluginControlParams,
  }),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('plugin/catalog'),
    params: pluginCatalogParams,
  }),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('plugin/query'),
    params: pluginInvocationParams,
  }),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('plugin/mutate'),
    params: pluginInvocationParams,
  }),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('plugin/attachment-search'),
    params: pluginInvocationParams,
  }),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('plugin/attachment-resolve'),
    params: pluginInvocationParams,
  }),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('machine/acp-interaction'),
    params: E2eeAcpInteractionParamsSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('machine/agent-config'),
    params: AgentConfigRpcParamsSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('sorbet/credentials-list'),
    params: z.object({ configId: AgentConfigIdSchema.optional() }).strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('sorbet/credentials-logout'),
    params: z
      .object({ configId: AgentConfigIdSchema, providerId: SorbetProviderIdSchema })
      .strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('sorbet/providers-list'),
    params: z.object({ configId: AgentConfigIdSchema }).strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('sorbet/providers-create'),
    params: z
      .object({ configId: AgentConfigIdSchema, provider: SorbetCustomProviderInputSchema })
      .strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('sorbet/providers-update'),
    params: z
      .object({
        configId: AgentConfigIdSchema,
        providerId: SorbetProviderIdSchema,
        provider: SorbetCustomProviderEditSchema,
      })
      .strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('sorbet/providers-delete'),
    params: z
      .object({ configId: AgentConfigIdSchema, providerId: SorbetProviderIdSchema })
      .strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('sorbet/providers-refresh'),
    params: z
      .object({ configId: AgentConfigIdSchema, providerId: SorbetProviderIdSchema.optional() })
      .strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('sorbet/models-list'),
    params: z
      .object({ configId: AgentConfigIdSchema, providerId: SorbetProviderIdSchema.optional() })
      .strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('sorbet/provider-endpoints-list'),
    params: z.object({ configId: AgentConfigIdSchema.optional() }).strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('sorbet/provider-endpoints-set'),
    params: z
      .object({
        configId: AgentConfigIdSchema.optional(),
        providerId: SorbetProviderIdSchema,
        apiType: z.string().trim().min(1).max(128),
        baseUrl: z.string().trim().min(1).max(2048),
      })
      .strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('sorbet/provider-endpoints-reset'),
    params: z
      .object({
        configId: AgentConfigIdSchema.optional(),
        providerId: SorbetProviderIdSchema,
      })
      .strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('sorbet/local-providers-probe'),
    params: z.object({}).strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('sorbet/provider-accounts-list'),
    params: z.object({ configId: AgentConfigIdSchema }).strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('sorbet/provider-accounts-create'),
    params: z
      .object({
        configId: AgentConfigIdSchema,
        account: SorbetProviderAccountInputSchema,
      })
      .strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('sorbet/provider-accounts-update'),
    params: z
      .object({
        configId: AgentConfigIdSchema,
        providerId: SorbetProviderIdSchema,
        account: SorbetProviderAccountEditSchema,
      })
      .strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('sorbet/provider-accounts-delete'),
    params: z
      .object({
        configId: AgentConfigIdSchema,
        providerId: SorbetProviderIdSchema,
      })
      .strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('sorbet/host-settings-get'),
    params: SorbetHostSettingsGetParamsSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('sorbet/host-settings-update'),
    params: SorbetHostSettingsUpdateParamsSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('sorbet/plugins-scan'),
    params: SorbetPluginScanOptionsSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('sorbet/plugins-config-get'),
    params: z.object({}).strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('sorbet/plugins-config-update'),
    params: z.object({ patch: SorbetPluginsConfigSchema }).strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('sorbet/plugins-entry-configure'),
    params: SorbetConfigurePluginEntryInputSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('machine/status'),
    params: z
      .object({
        includeDisk: z.literal(true).optional(),
        includeDaemonUpdate: z.literal(true).optional(),
      })
      .strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('machine/ping'),
    params: z.object({ requestId: z.string().trim().min(1) }).strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('machine/resolve-fork-claim'),
    params: z
      .object({
        envelopeHex: z.string().regex(/^(?:[0-9a-f]{2})+$/),
      })
      .strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('machine/list-fork-conflicts'),
    params: z.object({}).strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('machine/acp-binary-status'),
    params: z
      .object({
        agentType: z.string().trim().min(1),
        includeRuntimeUpdate: z.literal(true).optional(),
      })
      .strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('session/list-interactions'),
    params: z.object({ sessionId: z.string().min(1) }).strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('session/respond-interaction'),
    params: z.object({ sessionId: z.string().min(1), reply: InteractionReplySchema }).strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('session/live-status'),
    params: z
      .object({
        sessionId: z.string().trim().min(1),
        includeActivity: z.literal(true).optional(),
      })
      .strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('file/download-chunk'),
    params: FileDownloadRequestSchema,
  }).strict(),

  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('project/probe-local-member'),
    params: z
      .object({
        localProjectId: z.string().trim().min(1),
        requestedByUserId: z.string().trim().min(1).optional(),
      })
      .strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('local-project/git-state'),
    params: z
      .object({
        localProjectId: z.string().trim().min(1),
        requestedByUserId: z.string().trim().min(1),
      })
      .strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('local-project/list-branches'),
    params: z
      .object({
        localProjectId: z.string().trim().min(1),
        requestedByUserId: z.string().trim().min(1),
        query: z.string().max(256).optional(),
        limit: z.number().int().min(1).max(200).optional(),
        cursor: z.string().trim().min(1).max(512).optional(),
      })
      .strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('ios-simulator/agent-control'),
    params: z.object({ sessionId: SessionIdSchema, command: IosSimulatorCommandSchema }).strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('ios-simulator/control'),
    params: IosSimulatorRequestSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('android-emulator/agent-control'),
    params: z
      .object({ sessionId: SessionIdSchema, command: AndroidEmulatorCommandSchema })
      .strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('android-emulator/control'),
    params: AndroidEmulatorRequestSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('mcp/list-tools'),
    params: z
      .object({
        server: z.custom<WorkspaceMcpServerMeta>(isWorkspaceMcpServerMeta),
        requesterUserId: z.string().min(1).optional(),
      })
      .strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('mcp/authentication'),
    params: z.union([
      z
        .object({
          server: z.custom<WorkspaceMcpServerMeta>(isWorkspaceMcpServerMeta),
          requesterUserId: z.string().min(1),
          action: z.enum(['status', 'configure', 'authorize', 'cancel', 'signout']),
          authentication: McpLocalAuthenticationSchema.optional(),
          attemptId: z.string().max(128).optional(),
        })
        .strict(),
      /** `mcpLocalAuthentication` v2: finish a waiting attempt from the browser's final address. */
      z
        .object({
          server: z.custom<WorkspaceMcpServerMeta>(isWorkspaceMcpServerMeta),
          requesterUserId: z.string().min(1),
          action: z.literal('complete'),
          attemptId: z.string().min(1).max(128),
          /** The browser's final redirect URL, or only its query string. */
          callbackUrl: z.string().min(1).max(16_384),
        })
        .strict(),
    ]),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('session/call-tool'),
    params: z
      .object({
        sessionId: SessionIdSchema,
        name: z.string().min(1).max(100),
        arguments: z
          .record(z.string(), z.json())
          .refine(
            (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 256 * 1024,
            'Session tool arguments exceed 256 KiB'
          ),
      })
      .strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('session/get-active-invocation-context'),
    params: z
      .object({
        sessionId: SessionIdSchema,
      })
      .strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('code-collab/get-file-index'),
    params: CodeCollabV2FileIndexRequestSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('code-collab/open-text'),
    params: CodeCollabV2OpenTextRequestSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('code-collab/refresh-text'),
    params: CodeCollabV2RefreshTextRequestSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('code-collab/save-text'),
    params: CodeCollabV2SaveTextRequestSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('code-collab/open-diff-manifest'),
    params: CodeCollabOpenDiffManifestRequestSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('code-collab/read-blob'),
    params: CodeCollabReadBlobRequestSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('code-collab/open-current-diff'),
    params: CodeCollabV2OpenCurrentDiffRequestSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('code-collab/open-all-changes-diff'),
    params: CodeCollabV2OpenAllChangesDiffRequestSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('code-collab/open-turn-diff'),
    params: CodeCollabV2OpenTurnDiffRequestSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('code-collab/init-directory'),
    params: CodeCollabV2InitDirectoryRequestSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('code-collab/search-files'),
    params: CodeCollabV2SearchFilesRequestSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('code-collab/list-dir'),
    params: CodeCollabV2ListDirRequestSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('code-collab/check-paths'),
    params: CodeCollabV2CheckPathsRequestSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('code-collab/v3-context'),
    params: CodeCollabV3ContextRequestSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('code-collab/v3-query'),
    params: CodeCollabV3QueryRequestSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('code-collab/v3-read'),
    params: CodeCollabV3ReadRequestSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('code-collab/v3-diff'),
    params: CodeCollabV3DiffRequestSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('code-collab/v3-diff-read'),
    params: CodeCollabV3DiffReadRequestSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('code-collab/v3-save'),
    params: CodeCollabV3SaveRequestSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('code-collab/lsp-definition'),
    params: z
      .object({
        rootId: SessionFileRootIdSchema.optional(),
        sessionId: z.string().trim().min(1),
        path: z.string().min(1),
        line: z.number().int().nonnegative().optional(),
        character: z.number().int().nonnegative().optional(),
      })
      .strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('code-collab/lsp-references'),
    params: z
      .object({
        rootId: SessionFileRootIdSchema.optional(),
        sessionId: z.string().trim().min(1),
        path: z.string().min(1),
        line: z.number().int().nonnegative().optional(),
        character: z.number().int().nonnegative().optional(),
      })
      .strict(),
  }).strict(),
  // File Preview v3 over the same-machine IPC path. Params travel in the clear
  // here because the socket never leaves the machine.
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('file/preview'),
    params: FilePreviewV3RequestSchema,
  }).strict(),
  // Electron's same-machine preview route. This method deliberately has no
  // Loro Streams counterpart: the desktop user may inspect any local file,
  // while remote requests retain File Preview v3's restricted-root policy.
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('file/resolve-local'),
    params: FilePreviewV3RequestSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('session/cancel'),
    params: z
      .object({
        sessionId: SessionIdSchema,
        turnId: z.string().trim().min(1),
        cancelId: z.string().uuid().optional(),
        pauseInbox: z.boolean().optional(),
        subagentTaskId: z.string().trim().min(1).optional(),
      })
      .strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('session/fork'),
    params: SessionForkSpecSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('session/generate-title'),
    params: SessionGenerateTitleSpecSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('session/edit-and-resend'),
    params: SessionEditAndResendSpecSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('session/dispatch-turn'),
    params: z
      .object({
        sessionId: SessionIdSchema,
        userTurnId: z.string().trim().min(1),
        userId: z.string().trim().min(1),
        timestamp: z.string().trim().min(1),
        inputOrigin: z.enum(['human', 'agent']).optional(),
        // Opaque at the transport layer; the CLI normalizes it with
        // `normalizeSessionTurnInputConfig` before offering the turn, the same
        // guard the Loro Streams Machine RPC server applies.
        inputConfig: z.record(z.string(), z.unknown()),
      })
      .strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('session/steer'),
    params: z
      .object({
        sessionId: z.string().trim().min(1),
        expectedTurnId: z.string().trim().min(1),
        userTurnId: z.string().trim().min(1),
        userId: z.string().trim().min(1),
        timestamp: z.string().trim().min(1),
        inputConfig: z.record(z.string(), z.unknown()),
      })
      .strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('session/goal'),
    params: z
      .object({
        sessionId: SessionIdSchema,
        action: z.enum(SESSION_GOAL_ACTIONS),
        objective: z.string().trim().min(1).optional(),
        userId: z.string().trim().min(1),
      })
      .strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('session/preview-create'),
    params: SessionPreviewCreateRequestSchema.omit({
      type: true,
      machineId: true,
      workspaceId: true,
    }),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('session/preview-revoke'),
    params: SessionPreviewRevokeRequestSchema.omit({
      type: true,
      machineId: true,
      workspaceId: true,
    }),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('session/preview-status'),
    params: SessionPreviewStatusRequestSchema.omit({
      type: true,
      machineId: true,
      workspaceId: true,
    }),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('session/preview-endpoint-acquire'),
    params: z
      .object({
        sessionId: z.string().trim().min(1),
        requestedByUserId: z.string().trim().min(1),
        target: PreviewTargetSchema,
      })
      .strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('session/preview-endpoint-release'),
    params: z
      .object({
        sessionId: z.string().trim().min(1),
        endpointId: z.string().trim().min(1),
      })
      .strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('session/terminate'),
    params: z
      .object({
        sessionId: z.string().trim().min(1),
      })
      .strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('machine/memory'),
    params: MemoryProviderRequestSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('machine/memory-repo'),
    params: MachineMemoryRepoRequestSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('machine/git-host-control'),
    params: MachineGitHostControlOperationSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('machine/bot-triggers'),
    params: MachineBotTriggersOperationSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('machine/pi-extensions'),
    params: z
      .object({
        configId: AgentConfigIdSchema.optional(),
      })
      .strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('session/withdraw-input'),
    params: z.union([
      z
        .object({
          sessionId: z.string().trim().min(1),
          userTurnId: z.string().trim().min(1),
          requesterSessionId: z.string().trim().min(1),
          userId: z.string().trim().min(1),
        })
        .strict(),
      // sessionInputWithdraw v2. The encrypted member selects their own
      // queue container, never another Session's Agent input.
      z
        .object({
          sessionId: z.string().trim().min(1),
          userTurnId: z.string().trim().min(1),
          queueItemId: z.string().trim().min(1),
          userId: z.string().trim().min(1),
          requesterSessionId: z.never().optional(),
        })
        .strict(),
    ]),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('file/list-dir'),
    params: SessionDirectoryListRequestSchema,
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('local-project/control'),
    params: z.object({ request: LocalProjectControlRequestSchema }).strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('machine/acp-binary-install'),
    params: z.object({ agentType: z.string().trim().min(1) }).strict(),
  }).strict(),
  BaseLocalMachineRpcRequestSchema.extend({
    method: z.literal('machine/provider-rate-limits-refresh'),
    params: z.object({ configId: AgentConfigIdSchema }).strict(),
  }).strict(),
]);

export type LocalMachineRpcRequest = z.infer<typeof LocalMachineRpcRequestSchema>;
export type LocalMachineRpcRequestValidated = LocalMachineRpcRequest;

export const ProjectProbeLocalMemberResultSchema = ProjectLocalMemberProbeSchema.extend({
  type: z.literal('project/probe-local-member'),
}).strict();

export type ProjectProbeLocalMemberResult = z.infer<typeof ProjectProbeLocalMemberResultSchema>;

export const LocalProjectListBranchesRpcResponseSchema = z.discriminatedUnion('success', [
  z
    .object({
      type: z.literal('local-project/list-branches_response'),
      machineId: z.string().trim().min(1),
      workspaceId: z.string().trim().min(1),
      localProjectId: z.string().trim().min(1),
      success: z.literal(true),
      result: LocalProjectBranchListResultSchema,
      observedAtMs: z.number().nonnegative(),
    })
    .strict(),
  z
    .object({
      type: z.literal('local-project/list-branches_response'),
      machineId: z.string().trim().min(1),
      workspaceId: z.string().trim().min(1),
      localProjectId: z.string().trim().min(1),
      success: z.literal(false),
      error: z.string().trim().min(1),
      message: z.string().trim().min(1).optional(),
    })
    .strict(),
]);

export type LocalProjectListBranchesRpcResponse = z.infer<
  typeof LocalProjectListBranchesRpcResponseSchema
>;

export const LocalProjectGitStateRpcResponseSchema = z.discriminatedUnion('success', [
  z
    .object({
      type: z.literal('local-project/git-state_response'),
      machineId: z.string().trim().min(1),
      workspaceId: z.string().trim().min(1),
      localProjectId: z.string().trim().min(1),
      success: z.literal(true),
      state: LocalProjectGitStateSchema,
      observedAtMs: z.number().nonnegative(),
    })
    .strict(),
  z
    .object({
      type: z.literal('local-project/git-state_response'),
      machineId: z.string().trim().min(1),
      workspaceId: z.string().trim().min(1),
      localProjectId: z.string().trim().min(1),
      success: z.literal(false),
      error: z.string().trim().min(1),
      message: z.string().trim().min(1).optional(),
    })
    .strict(),
]);

const SessionLiveStateSchema = z.enum(['idle', 'initializing', 'running', 'waiting', 'unknown']);

/**
 * What a busy Session is doing, read on demand by its owning daemon and never
 * published on presence. Sent only when the request asked with `includeActivity`.
 */
export const SessionLiveActivitySchema = z
  .object({
    turnStartedAt: z.number().finite().nonnegative().optional(),
    lastOutputAt: z.number().finite().nonnegative().optional(),
    currentAction: z.string().max(200).optional(),
    queuedInputs: z.number().int().nonnegative(),
  })
  .strict();
export type SessionLiveActivity = z.infer<typeof SessionLiveActivitySchema>;

/**
 * For a v2 queueItemId, only a deletion committed before promotion is withdrawn.
 * Agent withdrawal (requesterSessionId) remains best effort. `withdrawn`
 * means the input was still pending and is now canceled; a dispatch racing the
 * withdrawal may still run it, which callers observe in the target history.
 */
export const SessionWithdrawInputResponseSchema = z
  .object({
    type: z.literal('session/withdraw-input_response'),
    sessionId: z.string().trim().min(1),
    userTurnId: z.string().trim().min(1),
    outcome: z.enum([
      'withdrawn',
      'already_withdrawn',
      'already_started',
      'not_found',
      'not_owner',
      'error',
    ]),
    error: z.string().optional(),
  })
  .strict();
export type SessionWithdrawInputResponse = z.infer<typeof SessionWithdrawInputResponseSchema>;

export const SessionLiveStatusResponseSchema = z.discriminatedUnion('success', [
  z
    .object({
      type: z.literal('session/live-status_response'),
      machineId: z.string().trim().min(1),
      sessionId: z.string().trim().min(1),
      success: z.literal(true),
      state: SessionLiveStateSchema,
      observedAtMs: z.number().finite().nonnegative(),
      reason: z.string().trim().min(1).optional(),
      activity: SessionLiveActivitySchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('session/live-status_response'),
      machineId: z.string().trim().min(1),
      sessionId: z.string().trim().min(1),
      success: z.literal(false),
      state: z.literal('unknown'),
      error: z.string().trim().min(1),
    })
    .strict(),
]);
export type SessionLiveStatusResponse = z.infer<typeof SessionLiveStatusResponseSchema>;

export const LocalMachineRpcResultSchema = z.union([
  AgentConfigRpcResultSchema,
  pluginRpcResultSchema,
  E2eeAcpInteractionResultSchema,
  SorbetProvidersResultSchema,
  SorbetHostSettingsResultSchema,
  SorbetPluginsResultSchema,
  MachineStatusResponseSchema,
  MachinePingResponseSchema,
  MachineAcpBinaryStatusResponseSchema,
  SessionLiveStatusResponseSchema,
  InteractionResultSchema,
  FileDownloadResponseSchema,
  ProjectProbeLocalMemberResultSchema,
  LocalProjectListBranchesRpcResponseSchema,
  MemoryProviderResponseSchema,
  MachineMemoryRepoResponseSchema,
  MachineGitHostControlResultSchema,
  SessionBotTriggersResponseSchema,
  IosSimulatorResponseSchema,
  AndroidEmulatorResponseSchema,
  McpToolListResultSchema,
  McpAuthenticationResultSchema,
  SorbetCredentialsResultSchema,
  SessionToolResultSchema,
  SessionActiveInvocationContextResultSchema,
  CodeCollabV2FileIndexSnapshotSchema,
  CodeCollabV2OpenTextOkSchema,
  CodeCollabV2RefreshTextResponseSchema,
  CodeCollabV2SaveTextResponseSchema,
  CodeCollabOpenDiffManifestResponseSchema,
  CodeCollabReadBlobResponseSchema,
  CodeCollabV2OpenCurrentDiffResponseSchema,
  CodeCollabV2OpenAllChangesDiffResponseSchema,
  CodeCollabV2OpenTurnDiffResponseSchema,
  CodeCollabV2InitDirectoryOkSchema,
  CodeCollabV2SearchFilesOkSchema,
  CodeCollabV2ListDirOkSchema,
  CodeCollabV2CheckPathsOkSchema,
  CodeCollabV2LspUnsupportedSchema,
  CodeCollabV2ErrorSchema,
  CodeCollabV3ContextResponseSchema,
  CodeCollabV3QueryResponseSchema,
  CodeCollabV3ReadResponseSchema,
  CodeCollabV3DiffResponseSchema,
  CodeCollabV3DiffReadResponseSchema,
  CodeCollabV3SaveResponseSchema,
  FilePreviewV3ResponseSchema,
  LocalFileResolutionSchema,
  SessionCancelResponseSchema,
  SessionDispatchTurnResponseSchema,
  SessionEditAndResendResponseSchema,
  SessionForkResponseSchema,
  SessionGenerateTitleResponseSchema,
  SessionPreviewEndpointAcquireResponseSchema,
  SessionPreviewEndpointReleaseResponseSchema,
  SessionSteerResponseSchema,
  SessionPreviewCreateResponseSchema,
  SessionPreviewRevokeResponseSchema,
  SessionPreviewStatusResponseSchema,
  SessionGoalResponseSchema,
  SessionTerminateResponseSchema,
  MachinePiExtensionsResponseSchema,
  SessionDirectoryListResponseSchema,
  LocalProjectGitStateRpcResponseSchema,
  LocalProjectControlResponseSchema,
  MachineAcpBinaryInstallResponseSchema,
  MachineProviderRateLimitsRefreshResponseSchema,
  SessionWithdrawInputResponseSchema,
  z
    .object({
      type: z.literal('machine/resolve-fork-claim'),
      outcome: z.enum(['resolved', 'already-resolved', 'not-found']),
      pendingOwnerConflicts: z.number().int().nonnegative(),
      resumed: z.boolean(),
    })
    .strict(),
  z
    .object({
      type: z.literal('machine/list-fork-conflicts'),
      workspaceId: z.string().min(1),
      genesis: z.string().regex(/^[0-9a-f]{64}$/),
      targetMachineDeviceId: z.string().regex(/^[0-9a-f]{64}$|^$/),
      conflicts: z.array(
        z
          .object({
            conflictSignerDeviceId: z.string().regex(/^[0-9a-f]{64}$/),
            conflictPosition: z.number().int().nonnegative(),
            localHead: z.string().regex(/^[0-9a-f]{64}$/),
            claimedHead: z.string().regex(/^[0-9a-f]{64}$/),
            recordedAt: z.number().int().nonnegative(),
          })
          .strict()
      ),
    })
    .strict(),
]);
export type SorbetCredentialsListRequest = Extract<
  LocalMachineRpcRequest,
  { method: 'sorbet/credentials-list' }
>;
export type SorbetCredentialsLogoutRequest = Extract<
  LocalMachineRpcRequest,
  { method: 'sorbet/credentials-logout' }
>;
export type SorbetCredentialsListResult = Extract<
  SorbetCredentialsResult,
  { type: 'sorbet/credentials-list' }
>;
export type SorbetCredentialsLogoutResult = Extract<
  SorbetCredentialsResult,
  { type: 'sorbet/credentials-logout' }
>;

export type LocalMachineRpcResult = z.infer<typeof LocalMachineRpcResultSchema>;

export const LocalMachineRpcResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      result: LocalMachineRpcResultSchema,
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      error: z.string().trim().min(1),
      code: z
        .string()
        .regex(/^[A-Za-z0-9_-]{1,64}$/)
        .optional(),
      data: z.unknown().optional(),
    })
    .strict(),
]);
export type LocalMachineRpcResponse = z.infer<typeof LocalMachineRpcResponseSchema>;

export function safeParseLocalMachineRpcRequest(
  raw: string
):
  | { readonly success: true; readonly data: LocalMachineRpcRequestValidated }
  | { readonly success: false; readonly error: z.ZodError } {
  try {
    const parsed = JSON.parse(raw) as unknown;
    const result = LocalMachineRpcRequestSchema.safeParse(parsed);
    if (!result.success) {
      return { success: false, error: result.error };
    }
    return { success: true, data: result.data };
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof z.ZodError
          ? error
          : new z.ZodError([
              {
                code: z.ZodIssueCode.custom,
                path: [],
                message: 'Invalid JSON',
              },
            ]),
    };
  }
}

export const LocalMachineRpcProxyRequestSchema = z
  .object({
    requesterUserId: z.string().trim().min(1),
    requesterMachineId: z.string().trim().min(1),
    verifiedSessionControl: z.literal(true).optional(),
    deadlineAtMs: z.number().int().positive().optional(),
    request: LocalMachineRpcRequestSchema,
  })
  .strict();
export type LocalMachineRpcProxyRequest = z.input<typeof LocalMachineRpcProxyRequestSchema>;
export type LocalMachineRpcProxyRequestValidated = z.infer<
  typeof LocalMachineRpcProxyRequestSchema
>;

export function safeParseLocalMachineRpcProxyRequest(
  raw: string
):
  | { readonly success: true; readonly data: LocalMachineRpcProxyRequestValidated }
  | { readonly success: false; readonly error: z.ZodError } {
  try {
    const parsed = JSON.parse(raw) as unknown;
    const result = LocalMachineRpcProxyRequestSchema.safeParse(parsed);
    if (!result.success) {
      return { success: false, error: result.error };
    }
    return { success: true, data: result.data };
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof z.ZodError
          ? error
          : new z.ZodError([
              {
                code: z.ZodIssueCode.custom,
                path: [],
                message: 'Invalid JSON',
              },
            ]),
    };
  }
}

export { FilePreviewV3ErrorSchema } from './file-preview';
export { CODE_COLLAB_V3_MAX_MESSAGE_BYTES, isCodeCollabV3Method, measureCodeCollabV3MessageBytes };
