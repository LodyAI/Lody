import { MemoryBindingSchema, type MemoryBinding } from './memory-provider';
import type { AgentConfigId, AgentRoleId, MachineId } from './ids';
import { isSensitiveAcpConfigOptionId } from './acp-config-option-sensitivity';
import { getBuiltinModelControlBinding, isBuiltinEffortConfigId } from './acp-model-capabilities';
import { resolveAcpConfigOptionsForModel } from './acp-model-config-options';
import {
  ACP_REASONING_EFFORT_CONFIG_ID,
  getAcpModelEffortChoices,
  getAcpModelSpeedTiers,
  isAcpFastModeConfigId,
  isAcpThoughtLevelConfigOption,
} from './acp-run-config';
import {
  getReadableAcpCapabilityCacheEntryForRuntimeOverrides,
  type AcpCapabilityCacheEntry,
} from './ai';
import type { AgentConfigMeta } from './schema';

/**
 * Agent Role — a named, mentionable preset for *creating* a Session.
 *
 * A Role says how to USE an Agent Config (model, reasoning, run options, prompt
 * prefix); it is never a provider and never a running agent. That boundary is
 * the reason for most of the rules below:
 *
 * - No secrets. A workspace Flock row is replicated to every member's client,
 *   so `private` limits trusted UI discovery and editing; it is not transport
 *   or storage confidentiality, and MCP creation may resolve an explicit id.
 *   V1 therefore refuses to persist anything secret-shaped in the first place
 *   (`isSensitiveAgentRoleConfigOptionKey`), rather than pretending a private
 *   row is a safe place to put one.
 * - No silent fallback. `machineId + agentConfigId` bind the execution site
 *   exactly; when either is gone the Role stays in Settings marked unavailable
 *   with the precise reason, and never becomes a submittable mention.
 * - `id` is the stable identity. The mention token is DERIVED from the name and
 *   changes when the name does, so a mention range carries the id.
 */

export const AGENT_ROLE_VERSION = 1;
/**
 * The stored shape of a Role with more than one machine target. Older clients
 * accept only `v: 1`, so they skip these rows instead of rewriting them without
 * the targets they cannot see. Single-target Roles keep the v1 shape.
 */
export const AGENT_ROLE_MULTI_TARGET_VERSION = 2;

export type AgentRoleVisibility = 'private' | 'workspace';

/**
 * The non-sensitive half of a Session config: what the agent capability itself
 * advertises. Deliberately not `AcpConfigOptionValue`-typed against the ACP
 * module — a Role stores only the primitive shapes an option selector produces.
 */
export type AgentRoleRunConfig = {
  memory?: MemoryBinding;
  modeId?: string;
  modelId?: string;
  configOptionValues?: Record<string, string | boolean>;
};

export type AgentRole = {
  v: typeof AGENT_ROLE_VERSION;
  id: AgentRoleId;
  ownerUserId: string;
  visibility: AgentRoleVisibility;

  name: string;
  /** Short guidance for other agents deciding when to invoke this Role. */
  description?: string;
  /** Optional single glyph shown before the name wherever the Role is listed. */
  emoji?: string;

  /**
   * The first machine target. With `additionalTargets` absent this is the whole
   * Role, exactly the v1 row. A Role resolved for one machine
   * (`bindAgentRoleTarget`) carries that machine here, so execution paths read
   * these three fields without knowing about targets.
   */
  machineId: MachineId;
  agentConfigId: AgentConfigId;
  runConfig: AgentRoleRunConfig;
  /** Label of the first target; only meaningful with more than one target. */
  alias?: string;
  /**
   * The Role's targets on other machines, one per machine. Order is authoring
   * order, not preference: nothing falls back from one target to another.
   */
  additionalTargets?: readonly AgentRoleTarget[];
  promptPrefix?: string;

  /** Bumped on every effective edit; frozen when a create Operation accepts this Role. */
  revision: number;
  createdAt: number;
  updatedAt: number;
};

/** How one machine runs a Role. Name, prompt and sharing stay on the Role. */
export type AgentRoleTarget = {
  machineId: MachineId;
  agentConfigId: AgentConfigId;
  runConfig: AgentRoleRunConfig;
  alias?: string;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

export const isAgentRoleVisibility = (value: unknown): value is AgentRoleVisibility =>
  value === 'private' || value === 'workspace';

/** Long enough to stay readable inline, short enough not to dominate a prompt. */
export const AGENT_ROLE_MENTION_SLUG_MAX_LENGTH = 40;
export const AGENT_ROLE_NAME_MAX_LENGTH = 60;
export const AGENT_ROLE_ALIAS_MAX_LENGTH = AGENT_ROLE_NAME_MAX_LENGTH;
export const AGENT_ROLE_DESCRIPTION_MAX_LENGTH = 140;

export const normalizeAgentRoleDescription = (value: string | undefined): string =>
  Array.from(value ?? '')
    .slice(0, AGENT_ROLE_DESCRIPTION_MAX_LENGTH)
    .join('');
/**
 * A few code points: one emoji, including a ZWJ sequence or a skin-tone
 * modifier, without becoming a second name field.
 */
export const AGENT_ROLE_EMOJI_MAX_LENGTH = 8;

/**
 * The mention token for a Role, derived from its name.
 *
 * A Role has ONE authored label. An `@` token ends at the next whitespace, so
 * the token cannot simply be the name — but a second authored field ("name" and
 * "mention name") is two things to keep in sync for one concept, and the id is
 * what the range actually carries. So the token is computed, and renaming a
 * Role renames its mention.
 */
export const getAgentRoleMentionSlug = (role: Pick<AgentRole, 'name'>): string =>
  normalizeAgentRoleMentionSlug(role.name);

/**
 * The `@` token for one target of a Role.
 *
 * A single-target Role is mentioned by its name. On several machines each
 * target is its own mention — the alias, or the name and machine — so the
 * token names where the work runs. Settings shows this exact token beside each
 * machine, and the composer completes it, so the two can never disagree.
 */
export const getAgentRoleTargetMentionSlug = (input: {
  roleName: string;
  alias?: string;
  machineName: string;
  multiTarget: boolean;
}): string =>
  input.multiTarget
    ? normalizeAgentRoleMentionSlug(input.alias || `${input.roleName} ${input.machineName}`) ||
      normalizeAgentRoleMentionSlug(input.roleName)
    : normalizeAgentRoleMentionSlug(input.roleName);

/**
 * Normalize a name into a token the composer can carry.
 *
 * Whitespace is the only thing that MUST go: an `@` token ends at the next
 * space, so a token containing one could never be recovered from a reloaded
 * draft. Everything else — including CJK — is kept so a Chinese Role name stays
 * readable. A leading `@` is dropped so pasting `@reviewer` works.
 */
export const normalizeAgentRoleMentionSlug = (value: string): string => {
  const collapsed = value
    .trim()
    .replace(/^@+/u, '')
    // Control characters would be invisible in the composer but still part of
    // the token, so a slug carrying one could never be typed back.
    .replace(/\p{Cc}/gu, '')
    .replace(/\s+/gu, '-')
    .replace(/-{2,}/gu, '-')
    .replace(/^-+|-+$/gu, '');
  return Array.from(collapsed).slice(0, AGENT_ROLE_MENTION_SLUG_MAX_LENGTH).join('');
};

/**
 * The glyph a Role shows when its owner has not picked one.
 *
 * A real default rather than a blank slot: every Role then reads the same way in
 * the list and the mention menu, and the picker is a change rather than a
 * decision the user has to make before the Role looks finished.
 */
export const DEFAULT_AGENT_ROLE_EMOJI = '🪼';

export const getAgentRoleEmoji = (role: Pick<AgentRole, 'emoji'>): string =>
  role.emoji || DEFAULT_AGENT_ROLE_EMOJI;

export const formatAgentRoleLabel = (role: Pick<AgentRole, 'emoji' | 'name'>): string =>
  `${getAgentRoleEmoji(role)} ${role.name}`.trim();

/**
 * Keep an emoji to one short, whitespace-free glyph.
 *
 * Capped and stripped rather than validated against an emoji table: the field
 * is decoration, so the only real requirements are that it cannot smuggle a
 * second line of text into a row and cannot carry invisible characters.
 */
export const normalizeAgentRoleEmoji = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const stripped = value.replace(/\p{Cc}/gu, '').replace(/\s+/gu, '');
  const capped = Array.from(stripped).slice(0, AGENT_ROLE_EMOJI_MAX_LENGTH).join('');
  return capped || undefined;
};

/**
 * Option keys a Role may never persist.
 *
 * The shared `isSensitiveAcpConfigOptionId` rule is the base so a Role refuses
 * exactly what other retained selections refuse to keep — one rule, not two
 * that drift. The extra names are Role-specific: a Role is a durable, possibly
 * workspace-shared row, so anything that looks like a stored identity belongs
 * in the Agent Config, not here.
 *
 * Applied on read as well as on write: an agent may publish a config option
 * with any id it likes, and a row written by an older client must not reach a
 * Session config just because it is already in the document.
 */
const EXTRA_SENSITIVE_ROLE_OPTION_KEY_PATTERN = /(?:\bkey\b|cookie|session[_-]?id|private)/i;

export const isSensitiveAgentRoleConfigOptionKey = (key: string): boolean =>
  isSensitiveAcpConfigOptionId(key) || EXTRA_SENSITIVE_ROLE_OPTION_KEY_PATTERN.test(key);

/**
 * Keep only the option values a Role is allowed to carry: primitive, non-empty
 * keys that are not secret-shaped. Returns `undefined` for an empty result so
 * callers can omit the field instead of persisting `{}`.
 */
export const normalizeAgentRoleConfigOptionValues = (
  value: unknown
): Record<string, string | boolean> | undefined => {
  if (!isRecord(value)) return undefined;
  const normalized: Record<string, string | boolean> = {};
  for (const [key, entry] of Object.entries(value)) {
    const trimmedKey = key.trim();
    if (!trimmedKey || isSensitiveAgentRoleConfigOptionKey(trimmedKey)) continue;
    if (typeof entry === 'boolean') {
      normalized[trimmedKey] = entry;
      continue;
    }
    if (typeof entry === 'string') {
      normalized[trimmedKey] = entry;
    }
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
};

export const normalizeAgentRoleRunConfig = (value: unknown): AgentRoleRunConfig => {
  if (!isRecord(value)) return {};
  const modeId = typeof value.modeId === 'string' ? value.modeId.trim() : '';
  const modelId = typeof value.modelId === 'string' ? value.modelId.trim() : '';
  const configOptionValues = normalizeAgentRoleConfigOptionValues(value.configOptionValues);
  return {
    ...(value.memory === undefined ? {} : { memory: MemoryBindingSchema.parse(value.memory) }),
    ...(modeId ? { modeId } : {}),
    ...(modelId ? { modelId } : {}),
    ...(configOptionValues ? { configOptionValues } : {}),
  };
};

/**
 * The per-model answers the probed runtime version gave. A list an older
 * runtime recorded describes what that runtime knew (a model it did not know
 * yet has no effort control), so it may inform the UI but never authorize
 * removing a saved choice.
 */
const withCurrentObservedModelConfigOptions = (
  capability: AcpCapabilityCacheEntry
): AcpCapabilityCacheEntry => {
  const observed = capability.observedModelConfigOptions;
  const versions = capability.observedModelConfigOptionSourceVersions;
  if (!observed || !versions) return capability;
  const current = Object.fromEntries(
    Object.entries(observed).filter(
      ([modelId]) =>
        capability.sourceVersion !== undefined && versions[modelId] === capability.sourceVersion
    )
  );
  return { ...capability, observedModelConfigOptions: current };
};

/**
 * Reconciles a Role's `runConfig` against a runtime capability schema.
 *
 * Only removes non-permission option keys that the target model's schema
 * provably does not offer. Effort and Fast follow the target model's own
 * support (its declaration first, then the legacy per-model map, then a list
 * the current runtime recorded), even when a recorded list omits the option;
 * other keys follow that model's option list. Values of advertised fields,
 * model pins, and permission/approval/sandbox pins remain untouched.
 */
export const reconcileAgentRoleRunConfig = (
  runConfig: AgentRoleRunConfig,
  probed: AcpCapabilityCacheEntry
): AgentRoleRunConfig => {
  if (probed.provenance !== 'runtime' || !probed.configOptions) return runConfig;
  const capability = withCurrentObservedModelConfigOptions(probed);
  const modelOptionId =
    capability.configOptions?.find((option) => option.category === 'model')?.id ?? 'model';
  const rawConfigModelValue =
    runConfig.configOptionValues?.[modelOptionId] ?? runConfig.configOptionValues?.model;
  const targetModelId =
    runConfig.modelId ??
    (typeof rawConfigModelValue === 'string' && rawConfigModelValue.length > 0
      ? rawConfigModelValue
      : undefined);
  const resolved = resolveAcpConfigOptionsForModel(
    capability.configOptions,
    capability.observedModelConfigOptions,
    targetModelId
  );
  const effectiveOptions = resolved.configOptions ?? probed.configOptions;
  const advertised = new Set(effectiveOptions.map((option) => option.id));
  const modelSchemaKnown = resolved.source !== 'borrowed';
  const targetEfforts = getAcpModelEffortChoices(capability, targetModelId);
  const targetSpeedTiers = getAcpModelSpeedTiers(capability, targetModelId);
  const snapshotOptionIds = new Set(capability.configOptions?.map((option) => option.id));
  const snapshotEffortOptionIds = new Set(
    capability.configOptions?.filter(isAcpThoughtLevelConfigOption).map((option) => option.id)
  );
  const binding = getBuiltinModelControlBinding(capability);
  const values = { ...runConfig.configOptionValues };
  let changed = false;
  const hasPlan = effectiveOptions.some(
    (option) => option.id === 'plan_mode' && option.type === 'boolean'
  );
  if (hasPlan && values.plan_mode === undefined) {
    const legacy = !advertised.has('collaboration_mode') ? values.collaboration_mode : undefined;
    if (legacy === 'plan' || legacy === 'default') values.plan_mode = legacy === 'plan';
    else if (!advertised.has('interaction_mode') && values.interaction_mode === 'plan') {
      values.plan_mode = true;
    }
  }
  for (const key of Object.keys(values)) {
    if (
      /(permission|approval|sandbox)/i.test(key) ||
      key === 'mode' ||
      key === modelOptionId ||
      key === 'model'
    ) {
      continue;
    }
    const isEffortKey =
      snapshotEffortOptionIds.has(key) ||
      key === ACP_REASONING_EFFORT_CONFIG_ID ||
      isBuiltinEffortConfigId(key);
    const modelControlSupport =
      isEffortKey && (snapshotEffortOptionIds.has(key) || key === binding?.effortConfigId)
        ? targetEfforts
        : isAcpFastModeConfigId(key) &&
            (snapshotOptionIds.has(key) || key === binding?.fastConfigId)
          ? targetSpeedTiers
          : undefined;
    if (modelControlSupport !== undefined) {
      if (modelControlSupport.length > 0) continue;
      delete values[key];
      changed = true;
      continue;
    }
    const provablyUnsupportedModelControl =
      (isEffortKey && targetEfforts?.length === 0) ||
      (isAcpFastModeConfigId(key) && targetSpeedTiers?.length === 0);
    if (advertised.has(key) && !provablyUnsupportedModelControl) continue;
    const retiredPlanField =
      hasPlan && (key === 'collaboration_mode' || key === 'interaction_mode');
    if (!modelSchemaKnown && !retiredPlanField && !provablyUnsupportedModelControl) continue;
    delete values[key];
    changed = true;
  }
  if (!changed) return runConfig;
  return { ...runConfig, configOptionValues: values };
};

/**
 * Stable serialization of a run config, so two configs that differ only in the
 * order their option keys were authored in do not read as an edit — which would
 * bump `revision` even though the effective Role configuration is unchanged.
 */
const serializeRunConfig = (value: AgentRoleRunConfig): string => {
  const normalized = normalizeAgentRoleRunConfig(value);
  const options = Object.entries(normalized.configOptionValues ?? {}).sort(([left], [right]) =>
    left.localeCompare(right)
  );
  return JSON.stringify([
    normalized.modeId ?? '',
    normalized.modelId ?? '',
    options,
    normalized.memory ?? null,
  ]);
};

const runConfigsEqual = (left: AgentRoleRunConfig, right: AgentRoleRunConfig): boolean =>
  serializeRunConfig(left) === serializeRunConfig(right);

const isStoredRunConfig = (value: unknown): boolean =>
  value === undefined ||
  (isRecord(value) &&
    (value.memory === undefined || MemoryBindingSchema.safeParse(value.memory).success));

const isStoredTarget = (value: unknown): value is Record<string, unknown> =>
  isRecord(value) &&
  isNonEmptyString(value.machineId) &&
  isNonEmptyString(value.agentConfigId) &&
  isStoredRunConfig(value.runConfig) &&
  (value.alias === undefined || typeof value.alias === 'string');

export const normalizeAgentRoleAlias = (value: string | undefined): string =>
  Array.from((value ?? '').trim())
    .slice(0, AGENT_ROLE_ALIAS_MAX_LENGTH)
    .join('')
    .trim();

const normalizeTarget = (value: Record<string, unknown>): AgentRoleTarget => {
  const alias = normalizeAgentRoleAlias(value.alias as string | undefined);
  return {
    machineId: (value.machineId as string).trim() as MachineId,
    agentConfigId: (value.agentConfigId as string).trim() as AgentConfigId,
    runConfig: normalizeAgentRoleRunConfig(value.runConfig),
    // An alias that has no mention token could never be typed after `@`.
    ...(alias && normalizeAgentRoleMentionSlug(alias) ? { alias } : {}),
  };
};

/**
 * The targets a stored or in-memory row carries, in order: a v1 row (or an
 * in-memory Role) has its first target inline plus `additionalTargets`; a v2
 * row has a `targets` list. Undefined when any target is malformed.
 */
const readTargets = (value: Record<string, unknown>): Record<string, unknown>[] | undefined => {
  if (value.v === AGENT_ROLE_MULTI_TARGET_VERSION) {
    if (!Array.isArray(value.targets) || value.targets.length === 0) return undefined;
    return value.targets.every(isStoredTarget) ? value.targets : undefined;
  }
  if (value.v !== AGENT_ROLE_VERSION || !isStoredTarget(value)) return undefined;
  const additional = value.additionalTargets ?? [];
  if (!Array.isArray(additional) || !additional.every(isStoredTarget)) return undefined;
  return [value, ...additional];
};

/**
 * Whether an untrusted value is a Role row.
 *
 * Flock rows arrive from whatever wrote them — an older client, a newer one, or
 * a hand-edited document — so nothing reads a Role without passing through
 * here first.
 */
export const isAgentRole = (value: unknown): value is AgentRole =>
  normalizeAgentRole(value) !== undefined;

/**
 * Read a persisted Role into the shape the product uses.
 *
 * Normalizing on read rather than trusting the row is what keeps a secret-named
 * option written by an older or buggy client from reaching a Session config.
 * A later target on a machine an earlier target already uses is dropped: one
 * machine runs a Role one way.
 */
export const normalizeAgentRole = (value: unknown): AgentRole | undefined => {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value.id) ||
    !isNonEmptyString(value.ownerUserId) ||
    !isAgentRoleVisibility(value.visibility) ||
    !isNonEmptyString(value.name) ||
    !isFiniteNumber(value.revision) ||
    !isFiniteNumber(value.createdAt) ||
    !isFiniteNumber(value.updatedAt)
  ) {
    return undefined;
  }
  if (value.emoji !== undefined && typeof value.emoji !== 'string') return undefined;
  if (value.description !== undefined && typeof value.description !== 'string') return undefined;
  if (value.promptPrefix !== undefined && typeof value.promptPrefix !== 'string') return undefined;
  // A name that normalizes to nothing (only punctuation the token strips) has no
  // mention token, so it could never be used for what a Role is for.
  if (!getAgentRoleMentionSlug({ name: value.name.trim() })) return undefined;
  const storedTargets = readTargets(value);
  if (!storedTargets) return undefined;

  const targets: AgentRoleTarget[] = [];
  for (const stored of storedTargets) {
    const target = normalizeTarget(stored);
    if (!targets.some((existing) => existing.machineId === target.machineId)) targets.push(target);
  }
  const [first, ...additional] = targets as [AgentRoleTarget, ...AgentRoleTarget[]];
  const multi = additional.length > 0;
  const emoji = normalizeAgentRoleEmoji(value.emoji);
  const description = normalizeAgentRoleDescription(value.description);
  const promptPrefix = value.promptPrefix?.trim();
  return {
    v: AGENT_ROLE_VERSION,
    id: value.id.trim() as AgentRoleId,
    ownerUserId: value.ownerUserId.trim(),
    visibility: value.visibility,
    name: value.name.trim(),
    ...(description ? { description } : {}),
    ...(emoji ? { emoji } : {}),
    machineId: first.machineId,
    agentConfigId: first.agentConfigId,
    runConfig: first.runConfig,
    // An alias labels one target among several; a single-target Role is its name.
    ...(multi && first.alias ? { alias: first.alias } : {}),
    ...(multi ? { additionalTargets: additional } : {}),
    ...(promptPrefix ? { promptPrefix } : {}),
    revision: Math.max(1, Math.trunc(value.revision)),
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
};

/**
 * The row a Role is stored as. A single-target Role keeps the v1 shape, so
 * upgrading — including automatic schema reconciliation — changes nothing an
 * older client can see. Only a Role with several targets is written as v2.
 */
export const serializeAgentRoleRow = (role: AgentRole): Record<string, unknown> => {
  const {
    additionalTargets,
    alias: _alias,
    machineId,
    agentConfigId,
    runConfig,
    v: _v,
    ...shared
  } = role;
  if (!additionalTargets?.length) {
    return { v: AGENT_ROLE_VERSION, ...shared, machineId, agentConfigId, runConfig };
  }
  return {
    v: AGENT_ROLE_MULTI_TARGET_VERSION,
    ...shared,
    targets: getAgentRoleTargets(role),
  };
};

/** Every machine target of a Role, first target first. */
export const getAgentRoleTargets = (role: AgentRole): AgentRoleTarget[] => [
  {
    machineId: role.machineId,
    agentConfigId: role.agentConfigId,
    runConfig: role.runConfig,
    ...(role.alias ? { alias: role.alias } : {}),
  },
  ...(role.additionalTargets ?? []),
];

export const getAgentRoleTarget = (
  role: AgentRole,
  machineId: MachineId
): AgentRoleTarget | undefined =>
  getAgentRoleTargets(role).find((target) => target.machineId === machineId);

export const isMultiTargetAgentRole = (role: AgentRole): boolean =>
  Boolean(role.additionalTargets?.length);

/**
 * Rebuild a Role from its shared fields and a target list. Callers pass at
 * least one target; aliases are dropped when only one remains.
 */
export const withAgentRoleTargets = (
  role: AgentRole,
  targets: readonly [AgentRoleTarget, ...AgentRoleTarget[]]
): AgentRole => {
  const [first, ...additional] = targets;
  const { additionalTargets: _additional, alias: _alias, ...shared } = role;
  const multi = additional.length > 0;
  return {
    ...shared,
    machineId: first.machineId,
    agentConfigId: first.agentConfigId,
    runConfig: first.runConfig,
    ...(multi && first.alias ? { alias: first.alias } : {}),
    ...(multi ? { additionalTargets: additional } : {}),
  };
};

declare const BOUND_AGENT_ROLE_BRAND: unique symbol;

/**
 * An `AgentRole` whose inline `machineId`, `agentConfigId`, `runConfig`, and
 * `alias` are guaranteed to belong to the resolved target machine via
 * `bindAgentRoleTarget`. Structurally assignable to `AgentRole`.
 */
export type BoundAgentRole = AgentRole & { readonly [BOUND_AGENT_ROLE_BRAND]: true };

/**
 * The Role as one machine runs it: that target's machine, Agent Config, run
 * config and alias in the inline fields. Execution and provenance read only
 * those, so a bound Role flows through every single-machine path unchanged.
 */
export const bindAgentRoleTarget = (
  role: AgentRole,
  machineId: MachineId
): BoundAgentRole | undefined => {
  // Already inline: the same object, so memoized consumers see no change.
  if (role.machineId === machineId) return role as BoundAgentRole;
  const targets = getAgentRoleTargets(role);
  const target = targets.find((candidate) => candidate.machineId === machineId);
  if (!target) return undefined;
  return withAgentRoleTargets(role, [
    target,
    ...targets.filter((candidate) => candidate.machineId !== machineId),
  ]) as BoundAgentRole;
};

/**
 * The label one target of a Role goes by: its alias, else the Role name. Used
 * for the `@` token, so it is what mention uniqueness checks.
 */
export const getAgentRoleTargetLabel = (
  role: Pick<AgentRole, 'name'>,
  target: Pick<AgentRoleTarget, 'alias'>
): string => target.alias || role.name;

/**
 * The value an `@` range carries for one target of a Role: the Role id, plus
 * the machine when the Role has several targets — the id alone would not say
 * which machine was meant. Role ids never contain `@`.
 */
export const formatAgentRoleMentionValue = (roleId: AgentRoleId, machineId?: MachineId): string =>
  machineId ? `${roleId}@${machineId}` : roleId;

export const parseAgentRoleMentionValue = (
  value: string
): { roleId: AgentRoleId; machineId?: MachineId } => {
  const separator = value.indexOf('@');
  if (separator < 0) return { roleId: value as AgentRoleId };
  return {
    roleId: value.slice(0, separator) as AgentRoleId,
    machineId: value.slice(separator + 1) as MachineId,
  };
};

/**
 * Resolve a mention value to the Role bound to its machine. A bare id resolves
 * only for a single-target Role: for a Role on several machines it names no
 * machine, and nothing picks one.
 */
export const resolveAgentRoleMentionValue = (
  roles: readonly AgentRole[],
  value: string
): AgentRole | undefined => {
  const { roleId, machineId } = parseAgentRoleMentionValue(value);
  const role = roles.find((entry) => entry.id === roleId);
  if (!role) return undefined;
  if (machineId) return bindAgentRoleTarget(role, machineId);
  return isMultiTargetAgentRole(role) ? undefined : role;
};

const targetsEqual = (left: AgentRoleTarget, right: AgentRoleTarget): boolean =>
  left.machineId === right.machineId &&
  left.agentConfigId === right.agentConfigId &&
  (left.alias ?? '') === (right.alias ?? '') &&
  runConfigsEqual(left.runConfig, right.runConfig);

/**
 * Whether two Roles differ in anything worth a new revision.
 *
 * `revision` is recorded as Session provenance and in accepted Operations, so a
 * write that changes nothing must not create a new revision.
 */
export const isAgentRoleContentEqual = (left: AgentRole, right: AgentRole): boolean => {
  const leftTargets = getAgentRoleTargets(left);
  const rightTargets = getAgentRoleTargets(right);
  return (
    left.name === right.name &&
    (left.description ?? '') === (right.description ?? '') &&
    (left.emoji ?? '') === (right.emoji ?? '') &&
    left.visibility === right.visibility &&
    (left.promptPrefix ?? '') === (right.promptPrefix ?? '') &&
    leftTargets.length === rightTargets.length &&
    leftTargets.every((target, index) => {
      const other = rightTargets[index];
      return other !== undefined && targetsEqual(target, other);
    })
  );
};

/**
 * The authoritative trusted-UI discovery rule for Settings and the mention menu.
 */
export const canReadAgentRole = (role: AgentRole, userId: string | null | undefined): boolean =>
  role.visibility === 'workspace' || (Boolean(userId) && role.ownerUserId === userId);

/** V1: only the owner edits, shares, unshares, or deletes. */
export const canManageAgentRole = (role: AgentRole, userId: string | null | undefined): boolean =>
  Boolean(userId) && role.ownerUserId === userId;

export const listAccessibleAgentRoles = (
  roles: readonly AgentRole[],
  userId: string | null | undefined
): AgentRole[] => roles.filter((role) => canReadAgentRole(role, userId));

export type AgentRoleUnavailableReason =
  | 'memory_unsupported'
  | 'machine_unknown'
  | 'machine_offline'
  | 'agent_config_missing'
  | 'agent_config_machine_mismatch'
  | 'mode_unavailable';

export type AgentRoleAvailability =
  | { kind: 'available' }
  /** The binding cannot be judged yet — that machine's configs are not loaded. */
  | { kind: 'unknown' }
  | { kind: 'unavailable'; reason: AgentRoleUnavailableReason };

export type AgentRoleAvailabilityContext = {
  /** Machines the current user may reach at all. */
  authorizedMachineIds: ReadonlySet<MachineId>;
  memoryProviderMachineIds?: ReadonlySet<MachineId>;
  onlineMachineIds: ReadonlySet<MachineId>;
  /** Agent config id -> the machine it belongs to. */
  agentConfigMachineIds: ReadonlyMap<AgentConfigId, MachineId>;
  /**
   * Machines whose agent configs have actually been read. A machine outside
   * this set yields `unknown`, never `agent_config_missing`: reporting a Role
   * broken because its config list has not loaded is the same silent lie as
   * falling back to another config.
   */
  loadedAgentConfigMachineIds: ReadonlySet<MachineId>;
  /**
   * What the Role's bound agent provably offers. Undefined means the pins cannot
   * be judged, which leaves the Role available: `selectAgentRoleCapability`.
   */
  runConfigCapability?: (role: AgentRole) => AcpCapabilityCacheEntry | undefined;
};

/**
 * A capability entry that can prove a permission pin is gone: a runtime probe
 * of this exact agent that lists something. Saved model and permission pins
 * outlive provider updates on purpose, and saved model pins never block Role
 * selection or dispatch; a static default or an empty probe disabling a working
 * Role would be worse than the dispatch error it tried to prevent.
 */
export const selectAgentRoleCapability = (
  entry: AcpCapabilityCacheEntry | undefined,
  config: Pick<AgentConfigMeta, 'agentType' | 'cliType' | 'runtimeOverrides'>
): AcpCapabilityCacheEntry | undefined => {
  const readable = getReadableAcpCapabilityCacheEntryForRuntimeOverrides(
    entry,
    config.runtimeOverrides
  );
  if (
    readable?.provenance !== 'runtime' ||
    readable.agentType !== config.agentType ||
    readable.cliType !== config.cliType
  ) {
    return undefined;
  }
  return readable.modes.length > 0 ||
    (readable.configOptions ?? []).some(
      (option) =>
        (option.category === 'mode' || option.category === '_permission') &&
        option.type === 'select' &&
        option.options.length > 0
    )
    ? readable
    : undefined;
};

/** Which saved permission pin the agent no longer offers. Saved model pins never block selection or dispatch. */
export const findAgentRoleRunConfigIssue = (
  role: Pick<AgentRole, 'runConfig'>,
  capability: AcpCapabilityCacheEntry
): Extract<AgentRoleUnavailableReason, 'mode_unavailable'> | undefined => {
  const { modeId, configOptionValues } = role.runConfig;
  // A Role pins permission as `modeId` (legacy modes or a `mode` option) or as
  // the value of the agent's `_permission` option, e.g. Grok's `permission_mode`.
  // Check each pin against the knob that carries it.
  const modeOption = capability.configOptions?.find((option) => option.category === 'mode');
  const listsModes =
    capability.modes.length > 0 || (modeOption?.type === 'select' && modeOption.options.length > 0);
  const modeOffered = modeOption
    ? modeOption.options.some((option) => option.value === modeId)
    : capability.modes.some((mode) => mode.id === modeId);
  if (modeId && listsModes && !modeOffered) return 'mode_unavailable';
  const permissionGone = (capability.configOptions ?? []).some((option) => {
    if (option.category !== '_permission' || option.type !== 'select' || option.options.length === 0)
      return false;
    const value = configOptionValues?.[option.id];
    return value !== undefined && !option.options.some((candidate) => candidate.value === value);
  });
  return permissionGone ? 'mode_unavailable' : undefined;
};

export const resolveAgentRoleAvailability = (
  role: AgentRole,
  context: AgentRoleAvailabilityContext
): AgentRoleAvailability => {
  if (!context.authorizedMachineIds.has(role.machineId)) {
    return { kind: 'unavailable', reason: 'machine_unknown' };
  }
  if (!context.loadedAgentConfigMachineIds.has(role.machineId)) {
    return { kind: 'unknown' };
  }
  const configMachineId = context.agentConfigMachineIds.get(role.agentConfigId);
  if (configMachineId === undefined) {
    return { kind: 'unavailable', reason: 'agent_config_missing' };
  }
  if (configMachineId !== role.machineId) {
    return { kind: 'unavailable', reason: 'agent_config_machine_mismatch' };
  }
  if (!context.onlineMachineIds.has(role.machineId)) {
    return { kind: 'unavailable', reason: 'machine_offline' };
  }
  if (role.runConfig.memory && !context.memoryProviderMachineIds?.has(role.machineId))
    return { kind: 'unavailable', reason: 'memory_unsupported' };
  const capability = context.runConfigCapability?.(role);
  const issue = capability && findAgentRoleRunConfigIssue(role, capability);
  return issue ? { kind: 'unavailable', reason: issue } : { kind: 'available' };
};
