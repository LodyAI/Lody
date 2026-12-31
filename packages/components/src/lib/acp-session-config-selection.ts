import {
  getDeclaredModelControls,
  isModelScopedSessionDefaultConfigId,
  type AcpCapabilityAuthority,
  type AcpConfigOptionValue,
  type AcpModelConfigOptionsSource,
  type AcpModelControls,
} from '@lody/shared';
import {
  coerceFastModeConfigOptionValue,
  isConfigOptionValueValid,
  isModelConfigOptionSelector,
  isPerModelSelector,
  isThoughtLevelSelector,
  normalizePerModelSelectors,
  withPreservedUnlistedModelOptions,
  type AcpConfigOptionSelector,
  type AcpSelectorTarget,
} from '@/components/shared/acp-selector-options';
export { isPerModelSelector };
import type { AcpSessionSelectOption } from '@/components/shared/acp-session-select';

/**
 * ACP run-config selection is a PURE DERIVATION, not reconciled state.
 *
 * The composer's effective mode/model/config values are a function of four
 * inputs: the user's unsent edits, the latest turn's preferences, the shared
 * runtime baseline the agent reported, and the capability catalog. The
 * previous design stored the RESULT in a reducer and pushed the inputs into it
 * with two layout-effect dispatches (`reconcile` + `apply-runtime`). Those two
 * writers disagreed about a preference key missing from a full runtime
 * snapshot — one re-seeded it, the other deleted it — so the state never
 * reached a fixed point, and because the selector options are themselves
 * rebuilt from the selection, the effect's deps changed every commit: a
 * synchronous nested-update loop that crashed the renderer with React #185
 * the moment such a session opened (0.89.x, session `51e236e0…`).
 *
 * Deriving instead of reconciling makes that loop unrepresentable: the only
 * state left is the user's unsent edits (creation drafts use
 * `fenceAcpSessionUserEdits`; existing sessions use local admission acknowledgments), and every disagreement between inputs is
 * settled by ONE priority rule inside `resolveAcpSessionConfigSelection` —
 * user edit > runtime baseline > turn preference > capability default, with a
 * full runtime snapshot owning the whole non-user config table. Resolved values
 * never feed back into stored state, so there is nothing to oscillate.
 */

export type AcpSessionConfigPreferences = {
  modeId?: string | null;
  modelId?: string | null;
  preserveUnlistedModel?: boolean;
  configOptionValues?: Record<string, AcpConfigOptionValue>;
  /** Per-model saved controls (`thought_level`, `fast-mode`, etc.), keyed by `modelId`. */
  modelConfigOptionValues?: Record<string, Record<string, AcpConfigOptionValue>>;
};

/**
 * The user's unsent edits — the ONLY stored selection state. `mode`/`model`
 * wrap their value so an explicit `null` choice stays distinguishable from
 * "untouched". Model-scoped controls (`thought_level`, `fast-mode`, etc.) live
 * under `modelConfigOptions[modelId]` whenever a candidate model is known, so
 * switching models in the composer preserves each model's independent choice.
 */
export type AcpUnlistedModelPin =
  | { readonly kind: 'model'; readonly value: string }
  | { readonly kind: 'config'; readonly configId: string; readonly value: string };

export const retainUnlistedModelPin = <V>(
  pin: AcpUnlistedModelPin | undefined,
  table: Pick<AcpSessionConfigEditTable<V>, 'model' | 'configOptions'>,
  unwrap: (entry: V) => AcpConfigOptionValue
): AcpUnlistedModelPin | undefined => {
  if (!pin) return undefined;
  if (pin.kind === 'model') return table.model?.value === pin.value ? pin : undefined;
  const entry = table.configOptions[pin.configId];
  return entry !== undefined && unwrap(entry) === pin.value ? pin : undefined;
};

export type AcpSessionUserConfigEdits = {
  mode?: { value: string | null };
  model?: { value: string | null };
  configOptions: Record<string, AcpConfigOptionValue>;
  unlistedModelPin?: AcpUnlistedModelPin;
  modelConfigOptions?: Record<string, Record<string, AcpConfigOptionValue>>;
};

export const EMPTY_ACP_SESSION_CONFIG_PREFERENCES: AcpSessionConfigPreferences = {};

export const EMPTY_ACP_SESSION_USER_CONFIG_EDITS: AcpSessionUserConfigEdits = {
  configOptions: {},
};

export type AcpSessionConfigEdit =
  | { type: 'mode'; value: string | null }
  | { type: 'model'; value: string | null; preserveUnlisted?: boolean }
  | { type: 'config'; configId: string; value: AcpConfigOptionValue; preserveUnlisted?: boolean };

export type AcpSessionConfigEditModelContext = {
  fallbackModelId: string | null;
  resolvedModelId: string | null;
  modelConfigId: string | null;
  perModelConfigIds: ReadonlySet<string>;
};

export type AcpSessionConfigEditTable<V> = {
  readonly mode?: { readonly value: string | null };
  readonly model?: { readonly value: string | null };
  readonly configOptions: Readonly<Record<string, V>>;
  readonly unlistedModelPin?: AcpUnlistedModelPin;
  readonly modelConfigOptions?: Readonly<Record<string, Readonly<Record<string, V>>>>;
};

export type AcpSessionConfigEditCodec<V> = {
  readonly wrap: (value: AcpConfigOptionValue) => V;
  readonly unwrap: (entry: V) => AcpConfigOptionValue;
};

const IDENTITY_EDIT_CODEC: AcpSessionConfigEditCodec<AcpConfigOptionValue> = {
  wrap: (value) => value,
  unwrap: (entry) => entry,
};

export const hasAcpSessionConfigEditTableEntries = <V>(
  table: AcpSessionConfigEditTable<V>
): boolean =>
  table.mode !== undefined ||
  table.model !== undefined ||
  Object.keys(table.configOptions).length > 0 ||
  Object.keys(table.modelConfigOptions ?? {}).length > 0;

const isPerModelEditConfigId = (configId: string, extra?: ReadonlySet<string>): boolean =>
  isModelScopedSessionDefaultConfigId(configId) || Boolean(extra?.has(configId));

const resolveEditTableModelId = <V>(
  table: AcpSessionConfigEditTable<V>,
  fallbackModelId: string | null,
  modelConfigId: string | null,
  unwrap: (entry: V) => AcpConfigOptionValue
): string | null => {
  if (table.model) return table.model.value;
  const key = modelConfigId ?? 'model';
  const rawEntry = table.configOptions[key] ?? table.configOptions.model;
  if (rawEntry !== undefined) {
    const value = unwrap(rawEntry);
    if (typeof value === 'string') return value;
  }
  return fallbackModelId;
};

const migrateFlatPerModelEditEntries = <V>(
  table: AcpSessionConfigEditTable<V>,
  outgoingModelId: string | null,
  nextModelId: string | null,
  perModelConfigIds?: ReadonlySet<string>
): Pick<AcpSessionConfigEditTable<V>, 'configOptions' | 'modelConfigOptions'> => {
  if (!outgoingModelId || outgoingModelId === nextModelId) {
    return {
      configOptions: table.configOptions,
      ...(table.modelConfigOptions ? { modelConfigOptions: table.modelConfigOptions } : {}),
    };
  }
  let moved = false;
  const remainingCommon: Record<string, V> = {};
  const outgoingEntries: Record<string, V> = {
    ...table.modelConfigOptions?.[outgoingModelId],
  };
  for (const [configId, entry] of Object.entries(table.configOptions)) {
    if (isPerModelEditConfigId(configId, perModelConfigIds)) {
      if (!(configId in outgoingEntries)) {
        outgoingEntries[configId] = entry;
      }
      moved = true;
    } else {
      remainingCommon[configId] = entry;
    }
  }
  if (!moved) {
    return {
      configOptions: table.configOptions,
      ...(table.modelConfigOptions ? { modelConfigOptions: table.modelConfigOptions } : {}),
    };
  }
  const nextModelMap = {
    ...table.modelConfigOptions,
    ...(Object.keys(outgoingEntries).length > 0 ? { [outgoingModelId]: outgoingEntries } : {}),
  };
  return {
    configOptions: remainingCommon,
    ...(Object.keys(nextModelMap).length > 0 ? { modelConfigOptions: nextModelMap } : {}),
  };
};

/**
 * Single pure edit reducer shared by session-draft generation fields and
 * landing/local user edits. Switching models migrates any flat per-model keys
 * onto the outgoing model so independent per-model effort/speed edits never
 * bleed across models.
 */
export const applyAcpSessionConfigEditTable = <V>(
  table: AcpSessionConfigEditTable<V>,
  edit: AcpSessionConfigEdit,
  ctx: AcpSessionConfigEditModelContext,
  codec: AcpSessionConfigEditCodec<V>
): AcpSessionConfigEditTable<V> => {
  if (edit.type === 'mode') {
    return { ...table, mode: { value: edit.value } };
  }
  if (edit.type === 'model') {
    const outgoingModelId = resolveEditTableModelId(
      table,
      ctx.fallbackModelId ?? ctx.resolvedModelId,
      ctx.modelConfigId,
      codec.unwrap
    );
    const migrated = migrateFlatPerModelEditEntries(
      table,
      outgoingModelId,
      edit.value,
      ctx.perModelConfigIds
    );
    const unlistedModelPin: AcpUnlistedModelPin | undefined =
      edit.preserveUnlisted && edit.value ? { kind: 'model', value: edit.value } : undefined;
    return {
      ...(table.mode ? { mode: table.mode } : {}),
      model: { value: edit.value },
      configOptions: migrated.configOptions,
      ...(unlistedModelPin ? { unlistedModelPin } : {}),
      ...(migrated.modelConfigOptions ? { modelConfigOptions: migrated.modelConfigOptions } : {}),
    };
  }
  const modelOptionId = ctx.modelConfigId ?? 'model';
  const isModelOptionEdit = edit.configId === modelOptionId && typeof edit.value === 'string';
  const nextPin: AcpUnlistedModelPin | undefined =
    edit.preserveUnlisted && typeof edit.value === 'string' && edit.value.length > 0
      ? { kind: 'config', configId: edit.configId, value: edit.value }
      : table.unlistedModelPin?.kind === 'config' &&
          table.unlistedModelPin.configId === edit.configId
        ? undefined
        : isModelOptionEdit
          ? undefined
          : table.unlistedModelPin;
  if (edit.configId === modelOptionId && typeof edit.value === 'string') {
    const outgoingModelId = resolveEditTableModelId(
      table,
      ctx.fallbackModelId ?? ctx.resolvedModelId,
      modelOptionId,
      codec.unwrap
    );
    const migrated = migrateFlatPerModelEditEntries(
      table,
      outgoingModelId,
      edit.value,
      ctx.perModelConfigIds
    );
    return {
      ...(table.mode ? { mode: table.mode } : {}),
      ...(table.model ? { model: table.model } : {}),
      configOptions: { ...migrated.configOptions, [edit.configId]: codec.wrap(edit.value) },
      ...(nextPin ? { unlistedModelPin: nextPin } : {}),
      ...(migrated.modelConfigOptions ? { modelConfigOptions: migrated.modelConfigOptions } : {}),
    };
  }
  if (isPerModelEditConfigId(edit.configId, ctx.perModelConfigIds)) {
    const activeModelId = resolveEditTableModelId(
      table,
      ctx.fallbackModelId,
      modelOptionId,
      codec.unwrap
    );
    if (activeModelId) {
      const nextCommon = { ...table.configOptions };
      delete nextCommon[edit.configId];
      return {
        ...(table.mode ? { mode: table.mode } : {}),
        ...(table.model ? { model: table.model } : {}),
        configOptions: nextCommon,
        ...(nextPin ? { unlistedModelPin: nextPin } : {}),
        modelConfigOptions: {
          ...table.modelConfigOptions,
          [activeModelId]: {
            ...table.modelConfigOptions?.[activeModelId],
            [edit.configId]: codec.wrap(edit.value),
          },
        },
      };
    }
  }
  return {
    ...(table.mode ? { mode: table.mode } : {}),
    ...(table.model ? { model: table.model } : {}),
    configOptions: { ...table.configOptions, [edit.configId]: codec.wrap(edit.value) },
    ...(nextPin ? { unlistedModelPin: nextPin } : {}),
    ...(table.modelConfigOptions ? { modelConfigOptions: table.modelConfigOptions } : {}),
  };
};

export const applyAcpSessionUserConfigEdit = (
  edits: AcpSessionUserConfigEdits,
  edit: AcpSessionConfigEdit,
  ctx: AcpSessionConfigEditModelContext
): AcpSessionUserConfigEdits =>
  applyAcpSessionConfigEditTable(
    edits,
    edit,
    ctx,
    IDENTITY_EDIT_CODEC
  ) as AcpSessionUserConfigEdits;

export const resolvePreferenceModelId = (
  source: AcpSessionConfigPreferences | null | undefined,
  genericModelConfigId?: string | null
): string | null => {
  if (source?.modelId) return source.modelId;
  if (
    genericModelConfigId &&
    typeof source?.configOptionValues?.[genericModelConfigId] === 'string'
  ) {
    return source.configOptionValues[genericModelConfigId] as string;
  }
  return typeof source?.configOptionValues?.model === 'string'
    ? source.configOptionValues.model
    : null;
};

/**
 * Overlays flat draft preferences (such as `DraftSessionTab`) onto a base
 * preference snapshot that may carry `modelConfigOptionValues`. Because
 * `resolveConfigOptionValues` lets `modelConfigOptionValues[effectiveModelId]`
 * outrank flat `configOptionValues`, any key explicitly present in the overlay
 * must be cleared from the base's per-model entry for the effective model while
 * retaining other models' defaults untouched.
 */
export const overlayFlatAcpSessionConfigPreferences = (
  base: AcpSessionConfigPreferences | null | undefined,
  overlay: Pick<AcpSessionConfigPreferences, 'modeId' | 'modelId' | 'configOptionValues'>
): AcpSessionConfigPreferences => {
  const effectiveModelId = resolvePreferenceModelId(overlay) ?? resolvePreferenceModelId(base);
  const overlayKeys = overlay.configOptionValues ? Object.keys(overlay.configOptionValues) : [];
  let modelConfigOptionValues: Record<string, Record<string, AcpConfigOptionValue>> | undefined =
    base?.modelConfigOptionValues;
  if (
    base?.modelConfigOptionValues &&
    effectiveModelId &&
    overlayKeys.length > 0 &&
    effectiveModelId in base.modelConfigOptionValues
  ) {
    const overlayKeySet = new Set(overlayKeys);
    const filtered: Record<string, Record<string, AcpConfigOptionValue>> = {};
    for (const [modelId, values] of Object.entries(base.modelConfigOptionValues)) {
      if (modelId !== effectiveModelId) {
        filtered[modelId] = values;
        continue;
      }
      const remaining = Object.fromEntries(
        Object.entries(values).filter(([key]) => !overlayKeySet.has(key))
      );
      if (Object.keys(remaining).length > 0) {
        filtered[modelId] = remaining;
      }
    }
    modelConfigOptionValues = Object.keys(filtered).length > 0 ? filtered : undefined;
  }
  return {
    modeId: overlay.modeId ?? base?.modeId,
    modelId: overlay.modelId ?? base?.modelId,
    configOptionValues: {
      ...(base?.configOptionValues ?? {}),
      ...(overlay.configOptionValues ?? {}),
    },
    ...(modelConfigOptionValues ? { modelConfigOptionValues } : {}),
  };
};

export const findGenericModelSelector = (
  modelOptions: readonly AcpSessionSelectOption[],
  configOptionSelectors: readonly AcpConfigOptionSelector[]
): AcpConfigOptionSelector | undefined =>
  modelOptions.length === 0 ? configOptionSelectors.find(isModelConfigOptionSelector) : undefined;

/**
 * Carry unsent edits across a preference-revision boundary (a turn was
 * accepted / a Role re-seeded the composer). An edit the new preference
 * captured is dropped — it is the preference now, so the runtime baseline may
 * move that field again — while a still-diverging edit survives. A target
 * change (different session/agent) or a caller that does not preserve edits
 * clears everything.
 */
export const fenceAcpSessionUserEdits = (
  edits: AcpSessionUserConfigEdits,
  options: {
    targetChanged: boolean;
    preserveUnsentUserEdits: boolean;
    preferences: AcpSessionConfigPreferences;
  }
): AcpSessionUserConfigEdits => {
  if (options.targetChanged || !options.preserveUnsentUserEdits) {
    return EMPTY_ACP_SESSION_USER_CONFIG_EDITS;
  }
  const configOptions: Record<string, AcpConfigOptionValue> = {};
  for (const [configId, value] of Object.entries(edits.configOptions)) {
    if (options.preferences.configOptionValues?.[configId] !== value) {
      configOptions[configId] = value;
    }
  }
  const prefModelId = resolvePreferenceModelId(options.preferences);
  const modelConfigOptions: Record<string, Record<string, AcpConfigOptionValue>> = {};
  for (const [modelId, entries] of Object.entries(edits.modelConfigOptions ?? {})) {
    const remaining: Record<string, AcpConfigOptionValue> = {};
    for (const [configId, value] of Object.entries(entries)) {
      const prefValue =
        options.preferences.modelConfigOptionValues?.[modelId]?.[configId] ??
        (prefModelId === modelId ? options.preferences.configOptionValues?.[configId] : undefined);
      if (prefValue !== value) {
        remaining[configId] = value;
      }
    }
    if (Object.keys(remaining).length > 0) {
      modelConfigOptions[modelId] = remaining;
    }
  }
  const mode =
    edits.mode && edits.mode.value !== (options.preferences.modeId ?? null)
      ? edits.mode
      : undefined;
  const model =
    edits.model && edits.model.value !== (options.preferences.modelId ?? null)
      ? edits.model
      : undefined;
  const hasModelConfigOptions = Object.keys(modelConfigOptions).length > 0;
  if (!mode && !model && Object.keys(configOptions).length === 0 && !hasModelConfigOptions) {
    return EMPTY_ACP_SESSION_USER_CONFIG_EDITS;
  }
  const unlistedModelPin = retainUnlistedModelPin(
    edits.unlistedModelPin,
    { model, configOptions },
    (value) => value
  );
  return {
    ...(mode ? { mode } : {}),
    ...(model ? { model } : {}),
    configOptions,
    ...(unlistedModelPin ? { unlistedModelPin } : {}),
    ...(hasModelConfigOptions ? { modelConfigOptions } : {}),
  };
};

const areFlatConfigRecordsEqual = (
  left: Record<string, AcpConfigOptionValue> | undefined,
  right: Record<string, AcpConfigOptionValue> | undefined
): boolean => {
  if (left === right) return true;
  if (!left || !right) return false;
  const leftKeys = Object.keys(left);
  if (leftKeys.length !== Object.keys(right).length) return false;
  return leftKeys.every((key) => key in right && left[key] === right[key]);
};

const areModelConfigMapsEqual = (
  left: Record<string, Record<string, AcpConfigOptionValue>> | undefined,
  right: Record<string, Record<string, AcpConfigOptionValue>> | undefined
): boolean => {
  if (left === right) return true;
  const leftEntries = left ? Object.keys(left) : [];
  const rightEntries = right ? Object.keys(right) : [];
  if (leftEntries.length === 0 && rightEntries.length === 0) return true;
  if (!left || !right || leftEntries.length !== rightEntries.length) return false;
  return leftEntries.every(
    (modelId) => modelId in right && areFlatConfigRecordsEqual(left[modelId], right[modelId])
  );
};

/**
 * Value equality for preference inputs. The reducer this derivation replaced
 * returned the SAME state object for a no-op reconcile, which doubled as a
 * value-level debounce: session-doc merge frames rebuild `history` (and thus
 * the resolved preference/runtime object literals) with unchanged values many
 * times per second while an agent streams. The selection hook uses this to
 * keep its output identities stable across such frames, so the selector
 * catalog and the memoized composer subtree are not rebuilt per frame.
 *
 * An absent `configOptionValues` is NOT equal to an empty one: for the runtime
 * baseline, `undefined` means "no snapshot" (selector fallbacks seed) while
 * `{}` is a full snapshot that owns — and empties — the non-user table.
 */
export const areAcpSessionConfigPreferencesEqual = (
  left: AcpSessionConfigPreferences | null | undefined,
  right: AcpSessionConfigPreferences | null | undefined
): boolean => {
  if (left === right) return true;
  if (!left || !right) return false;
  if ((left.modeId ?? null) !== (right.modeId ?? null)) return false;
  if ((left.modelId ?? null) !== (right.modelId ?? null)) return false;
  if (Boolean(left.preserveUnlistedModel) !== Boolean(right.preserveUnlistedModel)) return false;
  if (!areFlatConfigRecordsEqual(left.configOptionValues, right.configOptionValues)) return false;
  return areModelConfigMapsEqual(left.modelConfigOptionValues, right.modelConfigOptionValues);
};

export type AcpSessionConfigSelectionInputs = {
  edits: AcpSessionUserConfigEdits;
  preferences: AcpSessionConfigPreferences;
  runtimePreferences?: AcpSessionConfigPreferences | null;
};

export type AcpSessionConfigCandidates = {
  modeId: string | null;
  modelId: string | null;
  configOptionValues: Record<string, AcpConfigOptionValue>;
};

/**
 * Stage 1 — the UNVALIDATED head of each priority chain, computed without any
 * capability knowledge. This feeds pure catalog lookups
 * (`useSessionAcpSelectorContext`), keeping the dependency ACYCLIC and leaving
 * authoritative catalog checks (Role editor compatibility and stale non-Role
 * fallbacks) untouched. Unlisted Role-model preservation and enriched selector
 * options live exclusively in Stage 2 (`resolveAcpSessionConfigSelection`).
 */
export const buildAcpSessionConfigCandidates = (
  inputs: AcpSessionConfigSelectionInputs
): AcpSessionConfigCandidates => {
  const { edits, preferences, runtimePreferences } = inputs;
  const modeId = edits.mode
    ? edits.mode.value
    : (runtimePreferences?.modeId ?? preferences.modeId ?? null);
  const modelId = edits.model
    ? edits.model.value
    : (runtimePreferences?.modelId ?? preferences.modelId ?? null);
  const baseTable = runtimePreferences?.configOptionValues ?? preferences.configOptionValues ?? {};
  const configModelId =
    typeof edits.configOptions.model === 'string'
      ? edits.configOptions.model
      : typeof baseTable.model === 'string'
        ? baseTable.model
        : null;
  const effectiveModelId = modelId ?? configModelId;
  return {
    modeId,
    modelId,
    configOptionValues: {
      ...baseTable,
      ...(effectiveModelId ? preferences.modelConfigOptionValues?.[effectiveModelId] : undefined),
      ...edits.configOptions,
      ...(effectiveModelId ? edits.modelConfigOptions?.[effectiveModelId] : undefined),
    },
  };
};

export type AcpSessionSelectorOptionsInput = {
  capabilityAuthority: AcpCapabilityAuthority;
  modeOptions: AcpSessionSelectOption[];
  modelOptions: AcpSessionSelectOption[];
  defaultModeId: string | null;
  defaultModelId: string | null;
  configOptionSelectors: AcpConfigOptionSelector[];
  /** Generic agents retain the probed controls so model validation can restore hidden selectors. */
  unnormalizedConfigOptionSelectors?: AcpConfigOptionSelector[];
  /** Per-model reasoning-effort ladders when the capability source publishes them. */
  modelReasoningEfforts: Record<string, string[]> | undefined;
  /** Per-model effort and Fast support the adapter declared, when stored. */
  declaredModelControls?: Record<string, AcpModelControls>;
  /** Whether the active selector options came from the target model or were borrowed. */
  modelConfigOptionsSource?: AcpModelConfigOptionsSource;
};

export type ResolvedAcpSessionConfigSelection = {
  selectedModeId: string | null;
  selectedModelId: string | null;
  modelOptions: AcpSessionSelectOption[];
  configOptionValues: Record<string, AcpConfigOptionValue>;
  /** Selectors re-normalized for the RESOLVED model; dispatch filtering must use these, not the candidate-model input ones. */
  configOptionSelectors: AcpConfigOptionSelector[];
};

const isSelectValueValid = (
  options: AcpSessionSelectOption[],
  value: string | null | undefined
): value is string => Boolean(value && options.some((option) => option.value === value));

const resolveSelectField = (
  edit: { value: string | null } | undefined,
  runtimeValue: string | null | undefined,
  preferredValue: string | null | undefined,
  options: AcpSessionSelectOption[],
  defaultValue: string | null,
  authority: AcpCapabilityAuthority,
  unlistedPolicy?: { readonly allowEdit?: boolean; readonly allowPreference?: boolean }
): string | null => {
  if (authority !== 'authoritative') {
    // Non-authoritative capabilities take stored values at their word — an
    // edit wins even when it is an explicit null ("cleared").
    if (edit) return edit.value;
    return runtimeValue ?? preferredValue ?? defaultValue;
  }
  if (unlistedPolicy?.allowEdit && edit?.value) {
    return edit.value;
  }
  for (const candidate of [edit?.value, runtimeValue, preferredValue]) {
    if (isSelectValueValid(options, candidate)) {
      return candidate;
    }
  }
  if (
    unlistedPolicy?.allowPreference &&
    !edit &&
    preferredValue &&
    (!runtimeValue || runtimeValue === preferredValue)
  ) {
    return preferredValue;
  }
  if (options.length === 0) {
    return null;
  }
  return isSelectValueValid(options, defaultValue) ? defaultValue : (options[0]?.value ?? null);
};

type ConfigTableModelContext = {
  effectiveModelId?: string | null;
  genericModelConfigId?: string;
  uncoveredModelConfig?: { readonly configId: string; readonly value: string };
  preserveUnlistedModelControls?: boolean;
};

const matchesSelectorValueType = (
  selector: AcpConfigOptionSelector,
  value: unknown
): value is AcpConfigOptionValue =>
  selector.type === 'boolean'
    ? typeof value === 'boolean'
    : typeof value === 'string' && value.length > 0;

const resolveConfigOptionValues = (
  inputs: AcpSessionConfigSelectionInputs,
  selectors: AcpConfigOptionSelector[],
  capabilityAuthority: AcpCapabilityAuthority,
  modelContext: ConfigTableModelContext = {}
): Record<string, AcpConfigOptionValue> => {
  const { edits, preferences, runtimePreferences } = inputs;
  const { effectiveModelId = null, genericModelConfigId, preserveUnlistedModelControls } =
    modelContext;
  const runtimeTable = runtimePreferences?.configOptionValues;
  const userSwitchedModel = Boolean(
    edits.model || (genericModelConfigId && genericModelConfigId in edits.configOptions)
  );
  const runtimeModelId = resolvePreferenceModelId(runtimePreferences, genericModelConfigId);
  const prefModelId = resolvePreferenceModelId(preferences, genericModelConfigId);
  const perModelSelectorIds = new Set(
    selectors.filter(isPerModelSelector).map((selector) => selector.configId)
  );
  const isModelScopedKey = (configId: string) =>
    perModelSelectorIds.has(configId) || isModelScopedSessionDefaultConfigId(configId);
  const runtimeAppliesToModel =
    !userSwitchedModel ||
    !runtimeModelId ||
    !effectiveModelId ||
    runtimeModelId === effectiveModelId;
  const flatPreferencesApplyToModel =
    !userSwitchedModel || !prefModelId || !effectiveModelId || prefModelId === effectiveModelId;

  /* A present runtime table owns the whole non-user KEY SET, not just the
     values: a selector key it omits stays omitted (the agent did not report a
     value for it) rather than being back-filled from the selector's fallback.
     Selector fallbacks seed only the no-runtime path (or per-model controls
     after the user explicitly switched away from the runtime snapshot's model). */
  const configOptionValues: Record<string, AcpConfigOptionValue> = {};
  if (capabilityAuthority !== 'authoritative') {
    if (runtimeTable) {
      for (const [configId, value] of Object.entries(runtimeTable)) {
        if (!runtimeAppliesToModel && isModelScopedKey(configId)) continue;
        configOptionValues[configId] = value;
      }
      if (!runtimeAppliesToModel) {
        if (flatPreferencesApplyToModel && preferences.configOptionValues) {
          for (const [configId, value] of Object.entries(preferences.configOptionValues)) {
            if (isModelScopedKey(configId)) configOptionValues[configId] = value;
          }
        }
        if (effectiveModelId && preferences.modelConfigOptionValues?.[effectiveModelId]) {
          Object.assign(configOptionValues, preferences.modelConfigOptionValues[effectiveModelId]);
        }
        for (const selector of selectors) {
          if (isPerModelSelector(selector) && !(selector.configId in configOptionValues)) {
            configOptionValues[selector.configId] = selector.currentValue;
          }
        }
      }
    } else {
      for (const [configId, value] of Object.entries(preferences.configOptionValues ?? {})) {
        if (!flatPreferencesApplyToModel && isModelScopedKey(configId)) continue;
        configOptionValues[configId] = value;
      }
      if (effectiveModelId && preferences.modelConfigOptionValues?.[effectiveModelId]) {
        Object.assign(configOptionValues, preferences.modelConfigOptionValues[effectiveModelId]);
      }
      for (const selector of selectors) {
        if (!(selector.configId in configOptionValues)) {
          configOptionValues[selector.configId] = selector.currentValue;
        }
      }
    }
    Object.assign(configOptionValues, edits.configOptions);
    if (effectiveModelId && edits.modelConfigOptions?.[effectiveModelId]) {
      Object.assign(configOptionValues, edits.modelConfigOptions[effectiveModelId]);
    }
  } else {
    // Authoritative: only cataloged selectors exist and invalid stored values
    // fall through the chain.
    const perModelEdits = effectiveModelId
      ? edits.modelConfigOptions?.[effectiveModelId]
      : undefined;
    const perModelPrefs = effectiveModelId
      ? preferences.modelConfigOptionValues?.[effectiveModelId]
      : undefined;
    const coveredSelectorIds = new Set<string>();
    for (const selector of selectors) {
      const configId = selector.configId;
      coveredSelectorIds.add(configId);
      const perModel = isPerModelSelector(selector);
      const hasPerModelEdit = Boolean(perModel && perModelEdits && configId in perModelEdits);
      const rawEditValue = hasPerModelEdit
        ? perModelEdits?.[configId]
        : configId in edits.configOptions
          ? edits.configOptions[configId]
          : undefined;
      const editValue =
        hasPerModelEdit || configId in edits.configOptions
          ? coerceFastModeConfigOptionValue(selector, rawEditValue)
          : undefined;
      const isModelSelect = isModelConfigOptionSelector(selector);
      if (
        isModelSelect &&
        edits.unlistedModelPin?.kind === 'config' &&
        edits.unlistedModelPin.configId === configId &&
        edits.unlistedModelPin.value === rawEditValue
      ) {
        configOptionValues[configId] = rawEditValue;
        continue;
      }
      if (isConfigOptionValueValid(selector, editValue)) {
        configOptionValues[configId] = editValue;
        continue;
      }
      if (
        perModel &&
        preserveUnlistedModelControls &&
        edits.unlistedModelPin &&
        matchesSelectorValueType(selector, rawEditValue)
      ) {
        configOptionValues[configId] = rawEditValue;
        continue;
      }
      const rawPreferredValue =
        perModel && perModelPrefs && configId in perModelPrefs
          ? perModelPrefs[configId]
          : !perModel || flatPreferencesApplyToModel
            ? preferences.configOptionValues?.[configId]
            : undefined;
      if (runtimeTable && (!perModel || runtimeAppliesToModel)) {
        const runtimeRaw = runtimeTable[configId];
        const runtimeValue = coerceFastModeConfigOptionValue(selector, runtimeRaw);
        if (isConfigOptionValueValid(selector, runtimeValue)) {
          configOptionValues[configId] = runtimeValue;
        } else if (
          isModelSelect &&
          preferences.preserveUnlistedModel &&
          typeof runtimeRaw === 'string' &&
          runtimeRaw &&
          runtimeRaw === preferences.configOptionValues?.[configId]
        ) {
          configOptionValues[configId] = runtimeRaw;
        } else if (
          perModel &&
          preserveUnlistedModelControls &&
          preferences.preserveUnlistedModel &&
          matchesSelectorValueType(selector, runtimeRaw) &&
          runtimeRaw === rawPreferredValue
        ) {
          configOptionValues[configId] = runtimeRaw;
        }
        continue;
      }
      const preferredValue = coerceFastModeConfigOptionValue(selector, rawPreferredValue);
      if (
        isModelSelect &&
        !runtimeTable &&
        preferences.preserveUnlistedModel &&
        !(configId in edits.configOptions) &&
        typeof rawPreferredValue === 'string' &&
        rawPreferredValue &&
        !isConfigOptionValueValid(selector, preferredValue)
      ) {
        configOptionValues[configId] = rawPreferredValue;
        continue;
      }
      if (
        perModel &&
        preserveUnlistedModelControls &&
        preferences.preserveUnlistedModel &&
        !hasPerModelEdit &&
        !(configId in edits.configOptions) &&
        matchesSelectorValueType(selector, rawPreferredValue) &&
        !isConfigOptionValueValid(selector, preferredValue)
      ) {
        configOptionValues[configId] = rawPreferredValue;
        continue;
      }
      configOptionValues[configId] = isConfigOptionValueValid(selector, preferredValue)
        ? preferredValue
        : selector.currentValue;
    }
    if (preserveUnlistedModelControls) {
      const candidateKeys = new Set<string>();
      for (const source of [
        perModelEdits,
        edits.configOptions,
        perModelPrefs,
        preferences.configOptionValues,
      ]) {
        for (const key of Object.keys(source ?? {})) {
          if (isModelScopedSessionDefaultConfigId(key) && !coveredSelectorIds.has(key)) {
            candidateKeys.add(key);
          }
        }
      }
      for (const configId of candidateKeys) {
        const preferredVal =
          perModelPrefs && configId in perModelPrefs
            ? perModelPrefs[configId]
            : flatPreferencesApplyToModel
              ? preferences.configOptionValues?.[configId]
              : undefined;
        const editVal =
          perModelEdits && configId in perModelEdits
            ? perModelEdits[configId]
            : edits.configOptions[configId];
        if (edits.unlistedModelPin && editVal !== undefined) {
          configOptionValues[configId] = editVal;
        } else if (runtimeTable && runtimeAppliesToModel) {
          if (
            preferences.preserveUnlistedModel &&
            runtimeTable[configId] !== undefined &&
            runtimeTable[configId] === preferredVal
          ) {
            configOptionValues[configId] = runtimeTable[configId];
          }
        } else if (preferences.preserveUnlistedModel && preferredVal !== undefined) {
          configOptionValues[configId] = preferredVal;
        }
      }
    }
    if (
      modelContext.uncoveredModelConfig &&
      !coveredSelectorIds.has(modelContext.uncoveredModelConfig.configId)
    ) {
      configOptionValues[modelContext.uncoveredModelConfig.configId] =
        modelContext.uncoveredModelConfig.value;
    }
  }

  return configOptionValues;
};

/**
 * Stage 2 — resolve the effective selection against the capability catalog.
 *
 * Priority per field: user edit > runtime baseline > turn preference >
 * capability default. A present `runtimePreferences.configOptionValues` is a
 * FULL snapshot and owns the whole non-user config table — a key it omits is
 * gone, whether it came from a preference or a selector fallback (the exact
 * disagreement that used to oscillate). Authoritative capabilities validate
 * every value; non-authoritative ones keep stored values verbatim, unknown
 * keys included. Selector fallbacks seed only the no-runtime path.
 *
 * The MODEL resolves before the config table because model-dependent selectors
 * (Codex reasoning tiers) arrive normalized for the UNVALIDATED candidate
 * model. When authoritative validation moves the model — a capability refresh
 * removed the persisted/runtime one — that stale normalization would leave
 * extended reasoning values valid and dispatchable for a model that does not
 * support them, so `target` re-normalizes the selectors against the RESOLVED
 * model. Generic agents retain the unnormalized controls as well: hiding a
 * control for the candidate model must not erase it for the resolved model.
 */
export const resolveAcpSessionConfigSelection = (
  inputs: AcpSessionConfigSelectionInputs,
  selectorOptions: AcpSessionSelectorOptionsInput,
  target?: Pick<AcpSelectorTarget, 'cliType' | 'agentType'>
): ResolvedAcpSessionConfigSelection => {
  const { edits, preferences, runtimePreferences } = inputs;
  const {
    capabilityAuthority,
    modeOptions,
    modelOptions,
    defaultModeId,
    defaultModelId,
    configOptionSelectors,
    modelReasoningEfforts,
    declaredModelControls,
  } = selectorOptions;

  const selectedModeId = resolveSelectField(
    edits.mode,
    runtimePreferences?.modeId,
    preferences.modeId,
    modeOptions,
    defaultModeId,
    capabilityAuthority
  );
  const genericModel = findGenericModelSelector(modelOptions, configOptionSelectors);
  const synthesizeDedicatedModel =
    !genericModel && selectorOptions.unnormalizedConfigOptionSelectors === undefined;
  const selectedModelId = resolveSelectField(
    edits.model,
    runtimePreferences?.modelId,
    preferences.modelId,
    modelOptions,
    defaultModelId,
    capabilityAuthority,
    synthesizeDedicatedModel
      ? {
          allowEdit:
            edits.unlistedModelPin?.kind === 'model' &&
            edits.unlistedModelPin.value === edits.model?.value,
          allowPreference: preferences.preserveUnlistedModel,
        }
      : undefined
  );
  const readNonEmptyString = (value: unknown): string | null =>
    typeof value === 'string' && value.length > 0 ? value : null;
  const uncoveredModelConfigId = !genericModel
    ? edits.unlistedModelPin?.kind === 'config'
      ? edits.unlistedModelPin.configId
      : preferences.preserveUnlistedModel &&
          readNonEmptyString(preferences.configOptionValues?.model)
        ? 'model'
        : undefined
    : undefined;
  const uncoveredEditValue = uncoveredModelConfigId
    ? readNonEmptyString(edits.configOptions[uncoveredModelConfigId])
    : null;
  const uncoveredModelValue = uncoveredModelConfigId
    ? edits.unlistedModelPin?.kind === 'config' &&
      edits.unlistedModelPin.configId === uncoveredModelConfigId &&
      edits.unlistedModelPin.value === uncoveredEditValue
      ? uncoveredEditValue
      : runtimePreferences?.configOptionValues
        ? readNonEmptyString(runtimePreferences.configOptionValues[uncoveredModelConfigId])
        : preferences.preserveUnlistedModel && !(uncoveredModelConfigId in edits.configOptions)
          ? readNonEmptyString(preferences.configOptionValues?.[uncoveredModelConfigId])
          : null
    : null;
  // Generic agents send the model through its category-bound config id, never
  // the dedicated modelId field. Validate it with the same table rules first;
  // a full runtime snapshot must not resurrect preference keys it omitted.
  const modelValues = genericModel
    ? resolveConfigOptionValues(inputs, [genericModel], capabilityAuthority)
    : undefined;
  const modelValue = genericModel && modelValues?.[genericModel.configId];
  const effectiveModelId = genericModel
    ? typeof modelValue === 'string'
      ? modelValue
      : typeof genericModel.currentValue === 'string'
        ? genericModel.currentValue
        : null
    : (uncoveredModelValue ?? selectedModelId);
  let selectors = configOptionSelectors;
  if (target) {
    selectors = normalizePerModelSelectors(
      selectorOptions.unnormalizedConfigOptionSelectors ?? selectors,
      {
        cliType: target.cliType,
        agentType: target.agentType,
        modelReasoningEfforts,
        declaredModelControls,
        selectedModelId: effectiveModelId,
      }
    );
  }

  const uncoveredModelMatchesRole = Boolean(
    uncoveredModelConfigId &&
      uncoveredModelValue &&
      ((edits.unlistedModelPin?.kind === 'config' &&
        edits.unlistedModelPin.configId === uncoveredModelConfigId &&
        edits.unlistedModelPin.value === uncoveredModelValue) ||
        (preferences.preserveUnlistedModel &&
          preferences.configOptionValues?.[uncoveredModelConfigId] === uncoveredModelValue))
  );
  const effectiveModelIsUnlisted = Boolean(
    effectiveModelId &&
      (genericModel
        ? genericModel.type !== 'select' ||
          !genericModel.options.some((option) => option.value === effectiveModelId)
        : uncoveredModelConfigId
          ? uncoveredModelMatchesRole
          : !modelOptions.some((option) => option.value === effectiveModelId))
  );
  const preserveUnlistedModelControls =
    effectiveModelIsUnlisted &&
    Boolean(edits.unlistedModelPin || preferences.preserveUnlistedModel) &&
    selectorOptions.modelConfigOptionsSource !== 'observed' &&
    !(
      effectiveModelId &&
      modelReasoningEfforts &&
      Object.hasOwn(modelReasoningEfforts, effectiveModelId)
    ) &&
    getDeclaredModelControls({ declaredModelControls }, effectiveModelId ?? undefined) ===
      undefined;

  const configOptionValues = resolveConfigOptionValues(inputs, selectors, capabilityAuthority, {
    effectiveModelId,
    genericModelConfigId: genericModel?.configId ?? uncoveredModelConfigId,
    uncoveredModelConfig:
      uncoveredModelConfigId && uncoveredModelValue
        ? { configId: uncoveredModelConfigId, value: uncoveredModelValue }
        : undefined,
    preserveUnlistedModelControls,
  });

  const enriched =
    edits.unlistedModelPin || preferences.preserveUnlistedModel
      ? withPreservedUnlistedModelOptions(
          { modelOptions, configOptionSelectors: selectors },
          {
            agentType: target?.agentType,
            selectedModelId,
            configOptionValues,
            synthesizeDedicatedModel,
            preserveUnlistedPerModelValues: preserveUnlistedModelControls,
          }
        )
      : { modelOptions, configOptionSelectors: selectors };

  return {
    selectedModeId,
    selectedModelId,
    modelOptions: enriched.modelOptions,
    configOptionValues,
    configOptionSelectors: enriched.configOptionSelectors,
  };
};

/**
 * Keeps the values the given selectors still offer.
 *
 * `switchesModel` says the caller applies these values together with a new
 * model. Reasoning effort and Fast are per model and the selectors still
 * describe the OUTGOING one: validating against them would drop a value the
 * incoming model does offer (Grok 4.5 has no `xhigh`, Grok 4.6 does), and a
 * control the outgoing model lacks entirely (no Fast toggle on model A) would
 * drop the incoming model's value outright. Those keys pass through, and the
 * selection resolution re-validates them against the resolved model.
 */
export const filterAcpSessionConfigOptionValues = (
  values: Record<string, AcpConfigOptionValue> | undefined,
  selectors: readonly AcpConfigOptionSelector[],
  options: {
    switchesModel?: boolean;
    preserveUnlistedModel?: boolean;
    preserveUnlistedPerModelValues?: boolean;
  } = {}
): Record<string, AcpConfigOptionValue> => {
  const filtered: Record<string, AcpConfigOptionValue> = {};
  for (const selector of selectors) {
    const value = values?.[selector.configId];
    if (value === undefined) {
      continue;
    }
    if (
      options.preserveUnlistedModel === true &&
      isModelConfigOptionSelector(selector) &&
      typeof value === 'string' &&
      value.length > 0
    ) {
      filtered[selector.configId] = value;
      continue;
    }
    if (
      options.preserveUnlistedPerModelValues === true &&
      isPerModelSelector(selector) &&
      matchesSelectorValueType(selector, value)
    ) {
      filtered[selector.configId] = value;
      continue;
    }
    if (options.switchesModel === true && isThoughtLevelSelector(selector)) {
      filtered[selector.configId] = value;
      continue;
    }
    const coerced = coerceFastModeConfigOptionValue(selector, value);
    if (isConfigOptionValueValid(selector, coerced)) {
      filtered[selector.configId] = coerced;
    }
  }
  if (
    options.switchesModel === true ||
    options.preserveUnlistedPerModelValues === true ||
    options.preserveUnlistedModel === true
  ) {
    for (const [configId, value] of Object.entries(values ?? {})) {
      if (configId in filtered) continue;
      if (
        options.preserveUnlistedModel === true &&
        configId === 'model' &&
        typeof value === 'string' &&
        value.length > 0
      ) {
        filtered[configId] = value;
        continue;
      }
      if (
        (options.switchesModel === true || options.preserveUnlistedPerModelValues === true) &&
        isModelScopedSessionDefaultConfigId(configId)
      ) {
        filtered[configId] = value;
      }
    }
  }
  return filtered;
};
