import { z } from 'zod';
import { AgentAccountProfileSchema } from './agent-account-profile';
import { AGENT_BRAND_IDS, resolveAgentBrandId } from './agent-brand';
import type { AcpCapabilityCacheEntry } from './ai';
import { CodexAuthProfileSchema } from './codex-auth-profile';
import type { AgentConfigId } from './ids';
import {
  machineFlockKeys,
  parseMachineFlockRow,
  type MachineFlockRow,
  type MachineFlockRowFamily,
  type ProviderSetupTask,
} from './machine-flock';
import {
  AcpConfigOptionValueSchema,
  BuiltinRuntimeOverridesSchema,
  CustomAcpLaunchSpecSchema,
} from './message-schemas';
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
  env: z.record(z.string(), z.object({ set: z.literal(true), value: z.string().optional() })),
});
/** What the owner's device may see: every field except environment values. */
export type OwnerAgentConfigView = z.infer<typeof OwnerAgentConfigViewSchema>;

/** A save with the same `operationId` returns its first outcome and changes nothing again. */
const mutation = { operationId: z.uuid() };
export const AgentConfigControlOperationSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }).strict(),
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

/** Base URLs only, and only when they cannot carry a credential. */
const readableEnvValue = (name: string, value: string): string | undefined => {
  if (!/_BASE_URL$/i.test(name)) return undefined;
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
      ? value
      : undefined;
  } catch {
    return undefined;
  }
};

export function toOwnerAgentConfigView(
  config: AgentConfigMeta,
  revision: number
): OwnerAgentConfigView {
  const { env, ...fields } = config;
  return {
    ...fields,
    revision,
    env: Object.fromEntries(
      Object.entries(env).map(([name, stored]) => {
        const value = readableEnvValue(name, stored);
        return [name, { set: true as const, ...(value === undefined ? {} : { value }) }];
      })
    ),
  };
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

const publishedConfig = (config: AgentConfigMeta): AgentConfigMeta => {
  const brandId = resolveAgentBrandId(config);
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
  };
};

/** A source version may embed a command line or an override path; neither is display data. */
const publishedSourceVersion = (sourceVersion: string): string =>
  sourceVersion.startsWith('custom:') ? 'custom:' : sourceVersion.replace(/\+override:.*$/s, '');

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
