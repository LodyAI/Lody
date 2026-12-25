import { z } from 'zod';
import { AgentAccountProfileSchema, resolveAgentAccountKind } from './agent-account-profile';
import { AGENT_BRAND_IDS, resolveAgentBrandId } from './agent-brand';
import {
  computePiExtensionsOverrideDigest,
  extractSourceVersionPiExtensionsDigest,
  getManagedBuiltinRuntimeByAgentType,
  type AcpCapabilityCacheEntry,
} from './ai';
import { CodexAuthProfileSchema } from './codex-auth-profile';
import type { AgentConfigId } from './ids';
import {
  machineFlockKeys,
  parseMachineFlockRow,
  PROVIDER_SETUP_STATUSES,
  type MachineFlockRow,
  type MachineFlockRowFamily,
  type ProviderSetupTask,
} from './machine-flock';
import {
  AcpConfigOptionValueSchema,
  BuiltinRuntimeOverridesSchema,
  CustomAcpLaunchSpecSchema,
} from './message-schemas';
import { RpcSecretEnvelopeV2Schema, RpcSecretPublicKeyV2Schema } from './rpc-secret';
import type { AgentConfigMeta } from './schema';

/**
 * Agent configuration owned by its machine. The machine keeps every row below in a private
 * store and publishes only {@link projectMachineAgentRow} to the shared Machine Flock.
 * Contract: `specs/machine-owned-agent-config.md`.
 */
export const MACHINE_AGENT_ROW_FAMILIES = [
  'agentConfig',
  'providerSetup',
  'providerSetupCancellation',
  'builtinAgentOptOut',
  'acpCapability',
  'acpModelCapability',
  'acpModelConfigOptions',
  'acpModelConfigOptionsShape',
] as const satisfies readonly MachineFlockRowFamily[];

const IdSchema = z.string().trim().min(1).max(256);
const EnvNameSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^=\0]+$/);
const OptionValuesSchema = z.record(z.string(), AcpConfigOptionValueSchema);

const AgentConfigFieldsSchema = z
  .object({
    id: IdSchema,
    machineId: IdSchema,
    name: z.string().trim().min(1).max(512),
    description: z.string().max(8192).optional(),
    cliType: z.enum(['builtin', 'registry', 'custom']),
    agentType: IdSchema,
    customAcp: CustomAcpLaunchSpecSchema.optional(),
    runtimeOverrides: BuiltinRuntimeOverridesSchema.optional(),
    magpieGatewayUrl: z.string().max(2048).optional(),
    prompt: z.string().max(65_536).optional(),
    titleGeneration: z.object({ configOptionValues: OptionValuesSchema.optional() }).optional(),
    sessionDefaults: z
      .object({
        modelId: z.string().optional(),
        modeId: z.string().optional(),
        configOptionValues: OptionValuesSchema,
        modelConfigOptionValues: z.record(z.string(), OptionValuesSchema).optional(),
      })
      .optional(),
    brandId: z.enum(AGENT_BRAND_IDS).optional(),
    codexAuth: CodexAuthProfileSchema.optional(),
    accountProfile: AgentAccountProfileSchema.optional(),
    profileSharedAssets: z.boolean().optional(),
  })
  .strict();

/** `null` keeps the stored value; a name left out is removed. Values are never read back. */
export const AgentConfigDraftSchema = AgentConfigFieldsSchema.extend({
  env: z.record(EnvNameSchema, z.string().max(65_536).nullable()),
})
  .strict()
  .refine((draft) => (draft.cliType === 'custom') === (draft.customAcp !== undefined), {
    message: 'Only a custom Agent has a launch command, and it needs one',
  });
export type AgentConfigDraft = z.infer<typeof AgentConfigDraftSchema>;

const RevisionSchema = z.number().int().positive();
const OwnerAgentConfigViewSchema = AgentConfigFieldsSchema.extend({
  revision: RevisionSchema,
  env: z.record(z.string(), z.object({ set: z.literal(true) })),
});
/** What the owner's device may see: every field except environment values. */
export type OwnerAgentConfigView = z.infer<typeof OwnerAgentConfigViewSchema>;

export const EXECUTION_APPROVAL_KINDS = [
  'mcp-stdio',
  'worktree-setup',
  'worktree-cleanup',
] as const;
const ExecutionApprovalHashSchema = z.string().regex(/^[0-9a-f]{64}$/);
/** Exactly what a machine would run, shown to its owner. Environment values are never included. */
export const ExecutionApprovalItemSchema = z
  .object({
    hash: ExecutionApprovalHashSchema,
    kind: z.enum(EXECUTION_APPROVAL_KINDS),
    id: z.string().max(512),
    command: z.string().max(65_536).optional(),
    args: z.array(z.string().max(65_536)).max(256).optional(),
    envNames: z.array(z.string().max(256)).max(256).optional(),
    scripts: z.record(z.string(), z.string().max(262_144)).optional(),
    timeoutMs: z.number().optional(),
  })
  .strict();
export type ExecutionApprovalItem = z.infer<typeof ExecutionApprovalItemSchema>;
const ExecutionApprovalsSchema = z
  .object({
    awaiting: z.array(ExecutionApprovalItemSchema),
    approved: z.array(
      z
        .object({
          hash: ExecutionApprovalHashSchema,
          kind: z.enum(EXECUTION_APPROVAL_KINDS),
          id: z.string(),
          approvedAt: z.number(),
        })
        .strict()
    ),
  })
  .strict();
export type ExecutionApprovals = z.infer<typeof ExecutionApprovalsSchema>;

/** A save with the same `operationId` returns its first outcome and changes nothing again. */
const mutation = { operationId: z.uuid() };
export const AgentConfigControlOperationSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }).strict(),
  z.object({ action: z.literal('approvals') }).strict(),
  z
    .object({ action: z.literal('approve'), ...mutation, hash: ExecutionApprovalHashSchema })
    .strict(),
  z
    .object({ action: z.literal('revoke'), ...mutation, hash: ExecutionApprovalHashSchema })
    .strict(),
  z
    .object({
      action: z.literal('save'),
      ...mutation,
      /** The revision this edit started from; `null` creates. */
      expectedRevision: RevisionSchema.nullable(),
      config: AgentConfigDraftSchema,
      /** Prepare and verify the runtime before the new Agent becomes selectable. */
      setup: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('delete'),
      ...mutation,
      id: IdSchema,
      expectedRevision: RevisionSchema,
    })
    .strict(),
  z.object({ action: z.literal('setup-retry'), ...mutation, id: IdSchema }).strict(),
  z.object({ action: z.literal('setup-cancel'), ...mutation, id: IdSchema }).strict(),
  z
    .object({
      action: z.literal('review'),
      ...mutation,
      id: IdSchema,
      expectedRevision: RevisionSchema,
      decision: z.enum(['keep', 'remove']),
    })
    .strict(),
]);
export type AgentConfigControlOperation = z.infer<typeof AgentConfigControlOperationSchema>;

export const AgentConfigControlResultSchema = z.discriminatedUnion('ok', [
  z
    .object({
      ok: z.literal(true),
      configs: z.array(OwnerAgentConfigViewSchema).optional(),
      /** Found in the shared document before this machine owned its Agents; cannot run. */
      pendingReview: z.array(OwnerAgentConfigViewSchema).optional(),
      /** New Agents whose runtime is still being prepared, or whose preparation failed. */
      preparing: z
        .array(
          z
            .object({
              status: z.enum(PROVIDER_SETUP_STATUSES),
              config: OwnerAgentConfigViewSchema,
            })
            .strict()
        )
        .optional(),
      approvals: ExecutionApprovalsSchema.optional(),
      id: z.string().optional(),
      revision: RevisionSchema.optional(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      code: z.enum(['conflict', 'not-found', 'invalid', 'unavailable']),
      error: z.string(),
    })
    .strict(),
]);
export type AgentConfigControlResult = z.infer<typeof AgentConfigControlResultSchema>;

/** Half of the channel's result limit: a list must not fail because old Agents had long prompts. */
export const AgentConfigSecretEnvelopeSchema = RpcSecretEnvelopeV2Schema.extend({
  sealed: z
    .string()
    .min(1579)
    .max(8 * 1024 * 1024)
    .regex(/^[A-Za-z0-9_-]+$/),
});

const exchange = { exchangeId: z.uuid() };
/**
 * The encrypted channel protects a request with the workspace key, which every member holds.
 * An operation therefore travels sealed to a one-time key of the machine, and its outcome
 * sealed to a one-time key of the requesting device.
 */
export const AgentConfigExchangeParamsSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('prepare'), ...exchange }).strict(),
  z
    .object({
      action: z.literal('execute'),
      ...exchange,
      operationEnvelope: AgentConfigSecretEnvelopeSchema,
      responseKey: RpcSecretPublicKeyV2Schema,
    })
    .strict(),
]);
export type AgentConfigExchangeParams = z.infer<typeof AgentConfigExchangeParamsSchema>;

/** Plain operations are for same-computer IPC only; the encrypted channel refuses them. */
export const AgentConfigRpcParamsSchema = z.union([
  AgentConfigExchangeParamsSchema,
  AgentConfigControlOperationSchema,
]);

const rpcResult = { type: z.literal('machine/agent-config') };
export const AgentConfigRpcResultSchema = z.discriminatedUnion('action', [
  z
    .object({
      ...rpcResult,
      action: z.literal('operation'),
      outcome: AgentConfigControlResultSchema,
    })
    .strict(),
  z
    .object({
      ...rpcResult,
      action: z.literal('prepare'),
      ...exchange,
      operationKey: RpcSecretPublicKeyV2Schema,
    })
    .strict(),
  z
    .object({
      ...rpcResult,
      action: z.literal('execute'),
      ...exchange,
      outcomeEnvelope: AgentConfigSecretEnvelopeSchema,
    })
    .strict(),
]);
export type AgentConfigRpcResult = z.infer<typeof AgentConfigRpcResultSchema>;

/** Associated data of both envelopes: they open only for this device, machine and exchange. */
export const agentConfigExchangeContext = (
  direction: 'operation' | 'outcome',
  input: { workspaceId: string; machineId: string; requesterDevice: string; exchangeId: string }
): string =>
  JSON.stringify([
    `lody-e2ee-agent-config-${direction}-v1`,
    input.workspaceId,
    input.machineId,
    input.requesterDevice,
    input.exchangeId,
  ]);

export function toOwnerAgentConfigView(
  config: AgentConfigMeta,
  revision: number
): OwnerAgentConfigView {
  const { env, ...fields } = config;
  return {
    ...fields,
    revision,
    env: Object.fromEntries(Object.keys(env).map((name) => [name, { set: true as const }])),
  };
}

/** An edit that starts from `view` and keeps every stored environment value. */
export function toAgentConfigDraft(view: OwnerAgentConfigView): AgentConfigDraft {
  const { revision: _revision, env, ...fields } = view;
  return { ...fields, env: Object.fromEntries(Object.keys(env).map((name) => [name, null])) };
}

/** Undefined when the draft is not a valid configuration or keeps a value that is not set. */
export function applyAgentConfigDraft(
  draft: AgentConfigDraft,
  current: AgentConfigMeta | undefined
): AgentConfigMeta | undefined {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(draft.env)) {
    const next =
      value ?? (current && Object.hasOwn(current.env, name) ? current.env[name] : undefined);
    if (next === undefined) return undefined;
    env[name] = next;
  }
  const row = parseMachineFlockRow(machineFlockKeys.agentConfig(draft.id as AgentConfigId), {
    ...draft,
    env,
  });
  return row?.key[0] === 'agentConfig' ? (row.value as AgentConfigMeta) : undefined;
}

/**
 * A configuration read from the shared document, reduced to what the owner's device accepts.
 * Optional fields that do not fit are dropped; undefined when a required one does not.
 */
export function acceptSharedAgentConfig(config: AgentConfigMeta): AgentConfigMeta | undefined {
  const {
    needsReview: _needsReview,
    accountKind: _accountKind,
    usesManagedRuntime: _usesManagedRuntime,
    runtimeOverridesDigest: _runtimeOverridesDigest,
    ...rest
  } = config;
  const candidate: Record<string, unknown> = { ...rest, env: { ...config.env } };
  if (rest.runtimeOverrides) {
    const { overrideDigest: _overrideDigest, ...cleanOverrides } = rest.runtimeOverrides;
    if (Object.keys(cleanOverrides).length > 0) {
      candidate.runtimeOverrides = cleanOverrides;
    } else {
      delete candidate.runtimeOverrides;
    }
  }
  if (config.cliType !== 'custom') delete candidate.customAcp;
  for (;;) {
    const parsed = AgentConfigDraftSchema.safeParse(candidate);
    if (parsed.success) return applyAgentConfigDraft(parsed.data, undefined);
    let dropped = false;
    for (const { path } of parsed.error.issues) {
      const [field, name] = path;
      const owner = field === 'env' ? (candidate.env as Record<string, unknown>) : candidate;
      const key = String(field === 'env' ? name : field);
      dropped = (Object.hasOwn(owner, key) && delete owner[key]) || dropped;
    }
    if (!dropped) return undefined;
  }
}

const publishedConfig = (config: AgentConfigMeta): AgentConfigMeta => {
  const brandId = resolveAgentBrandId(config);
  const accountKind = resolveAgentAccountKind(config);
  const runtime =
    config.cliType === 'builtin' && getManagedBuiltinRuntimeByAgentType(config.agentType);
  const piOverrideDigest =
    config.cliType === 'builtin' && config.agentType === 'pi'
      ? (config.runtimeOverrides?.overrideDigest ??
        config.runtimeOverridesDigest ??
        computePiExtensionsOverrideDigest(config.runtimeOverrides?.piExtensions))
      : undefined;
  return {
    id: config.id,
    machineId: config.machineId,
    name: config.name,
    description: config.description,
    cliType: config.cliType,
    agentType: config.agentType,
    env: {},
    ...(config.prompt === undefined ? {} : { prompt: config.prompt }),
    ...(config.sessionDefaults ? { sessionDefaults: config.sessionDefaults } : {}),
    ...(brandId ? { brandId } : {}),
    ...(accountKind ? { accountKind } : {}),
    ...(piOverrideDigest
      ? {
          runtimeOverrides: { overrideDigest: piOverrideDigest },
          runtimeOverridesDigest: piOverrideDigest,
        }
      : {}),
    ...(runtime && !config.runtimeOverrides?.[runtime.pathKey]?.trim()
      ? { usesManagedRuntime: true }
      : {}),
  };
};

/** A source version may embed a command line or an override path; neither is display data. */
const publishedSourceVersion = (sourceVersion: string): string => {
  if (sourceVersion.startsWith('custom:')) return 'custom:';
  const piOverrideDigest = extractSourceVersionPiExtensionsDigest(sourceVersion);
  const baseVersion = sourceVersion.replace(/\+override:.*$/s, '');
  return piOverrideDigest
    ? `${baseVersion}+override:${JSON.stringify({ overrideDigest: piOverrideDigest })}`
    : baseVersion;
};

/** The row other members may see, or undefined when the family is not published at all. */
export function projectMachineAgentRow(row: MachineFlockRow): MachineFlockRow | undefined {
  const value: unknown = (() => {
    switch (row.key[0]) {
      case 'agentConfig':
        return publishedConfig(row.value as AgentConfigMeta);
      case 'providerSetup': {
        const setup = row.value as ProviderSetupTask;
        return { ...setup, config: publishedConfig(setup.config) };
      }
      case 'acpCapability': {
        const { sourceVersion, authMethods, ...entry } = row.value as AcpCapabilityCacheEntry;
        return {
          ...entry,
          ...(sourceVersion === undefined
            ? {}
            : { sourceVersion: publishedSourceVersion(sourceVersion) }),
          ...(authMethods
            ? { authMethods: authMethods.map(({ args: _args, ...method }) => method) }
            : {}),
        };
      }
      case 'acpModelCapability':
      case 'acpModelConfigOptions': {
        const entry = row.value as { sourceVersion: string };
        return { ...entry, sourceVersion: publishedSourceVersion(entry.sourceVersion) };
      }
      case 'acpModelConfigOptionsShape':
        return row.value;
      default:
        return undefined;
    }
  })();
  return value === undefined ? undefined : parseMachineFlockRow(row.key, value);
}
