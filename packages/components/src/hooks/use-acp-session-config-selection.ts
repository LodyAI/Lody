import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { atom, useAtomValue, useStore } from 'jotai';
import { useTranslation } from 'react-i18next';
import type { AcpConfigOptionValue } from '@lody/shared';
import {
  applyAcpSessionUserConfigEdit,
  areAcpSessionConfigPreferencesEqual,
  buildAcpSessionConfigCandidates,
  EMPTY_ACP_SESSION_CONFIG_PREFERENCES,
  EMPTY_ACP_SESSION_USER_CONFIG_EDITS,
  fenceAcpSessionUserEdits,
  findGenericModelSelector,
  hasAcpSessionConfigEditTableEntries,
  isPerModelSelector,
  resolveAcpSessionConfigSelection,
  resolvePreferenceModelId,
  type AcpSessionConfigCandidates,
  type AcpSessionConfigEdit,
  type AcpSessionConfigEditModelContext,
  type AcpSessionConfigPreferences,
  type AcpSessionConfigSelectionInputs,
  type AcpSessionSelectorOptionsInput,
  type AcpSessionUserConfigEdits,
  type ResolvedAcpSessionConfigSelection,
} from '@/lib/acp-session-config-selection';
import type { AcpSelectorTarget } from '@/components/shared/acp-selector-options';
import { localizeAcpConfigOptionSelectors } from '@/lib/acp-selector-i18n';
import {
  chatLandingRunConfigDraftsAtom,
  readChatLandingRunConfigEdits,
  updateChatLandingRunConfigDraftAtom,
} from '@/atoms/chat-landing-draft';
import {
  captureSessionRunConfigDraftAcceptance,
  editSessionRunConfigDraftAtom,
  getSessionRunConfigDraftKey,
  readSessionRunConfigDraftEdits,
  registerSessionRunConfigDraftLeaseAtom,
  releaseSessionRunConfigDraftLeaseAtom,
  sessionRunConfigDraftAccountAtom,
  sessionRunConfigDraftsAtom,
  type SessionRunConfigDraft,
  type SessionRunConfigDraftLease,
  type SessionRunConfigDraftScope,
} from '@/atoms/session-run-config-drafts';

/**
 * ACP run-config selection remains a pure derivation. The only stored state is
 * the user's unsent edits; everything else derives per render
 * (`lib/acp-session-config-selection.ts` has the full story of the reconcile
 * loop this replaces — do not reintroduce a reducer that stores the resolved
 * selection or an effect that pushes inputs into it).
 *
 * Storage is selected via a discriminated union so invalid combinations (such
 * as both session-draft and landing-draft, or mismatched `targetKey` values)
 * are unrepresentable in types:
 * - `'local'`: component-local state fenced on `(targetKey, preferenceRevision)`.
 * - `'landing-draft'`: module-level `chatLandingRunConfigDraftsAtom` per target;
 *   reads fence purely without mutating the store on transient remount frames.
 * - `'session-draft'`: lease-fenced `sessionRunConfigDraftsAtom` retired only
 *   when local turn admission runs `captureForSend`.
 */

type EditsFence = {
  targetKey: string | null;
  preferenceRevision: string | null;
  edits: AcpSessionUserConfigEdits;
};

type ResolvedSelectorHint = {
  resolvedModelId: string | null;
  modelConfigId: string | null;
  perModelConfigIds: ReadonlySet<string>;
};

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const EMPTY_ATOM = atom<undefined>(undefined);

const resolvedHintBySelection = new WeakMap<
  AcpSessionConfigSelectionInputs,
  { current: ResolvedSelectorHint }
>();

export type AcpSessionConfigSelectionStorage =
  | { kind: 'local'; preserveUnsentUserEdits?: boolean }
  | { kind: 'landing-draft'; draftKey: string; preserveUnsentUserEdits?: boolean }
  | { kind: 'session-draft'; scope: Omit<SessionRunConfigDraftScope, 'targetKey'> | undefined };

const DEFAULT_STORAGE: AcpSessionConfigSelectionStorage = { kind: 'local' };

export type UseAcpSessionConfigSelectionStateArgs = {
  /** While false the selection derives from empty inputs and no fencing runs. */
  enabled?: boolean;
  targetKey: string | null;
  preferenceRevision: string;
  preferences: AcpSessionConfigPreferences;
  runtimePreferences?: AcpSessionConfigPreferences | null;
  storage?: AcpSessionConfigSelectionStorage;
};

export type AcpSessionConfigSelectionHandle = {
  /** Inputs for `useResolvedAcpSessionConfigSelection`; treat as opaque. */
  selection: AcpSessionConfigSelectionInputs;
  /** Unvalidated chain heads for capability lookups. */
  candidates: AcpSessionConfigCandidates;
  /**
   * The (targetKey, preferenceRevision) the current edits are fenced for.
   * Multi-step flows (a recent-run-config entry switching the agent before
   * writing its model) wait for these to catch up with what they set.
   */
  appliedTargetKey: string | null;
  appliedPreferenceRevision: string | null;
  /** Whether the current run config contains an unsent user edit. */
  hasUserEdits: boolean;
  selectMode: (value: string | null) => void;
  selectModel: (value: string | null, options?: { preserveUnlisted?: boolean }) => void;
  selectConfigOption: (
    configId: string,
    value: AcpConfigOptionValue,
    options?: { preserveUnlisted?: boolean }
  ) => void;
  captureForSend: (inputConfig: AcpSessionConfigPreferences) => (() => void) | undefined;
};

export function useAcpSessionConfigSelectionState({
  enabled = true,
  targetKey,
  preferenceRevision,
  preferences,
  runtimePreferences,
  storage = DEFAULT_STORAGE,
}: UseAcpSessionConfigSelectionStateArgs): AcpSessionConfigSelectionHandle {
  const store = useStore();
  const storageKind = storage.kind;
  const landingDraftKey = storage.kind === 'landing-draft' ? storage.draftKey : undefined;
  const preserveUnsentUserEdits =
    storage.kind === 'session-draft' ? false : (storage.preserveUnsentUserEdits ?? false);

  const sessionAccountId = storage.kind === 'session-draft' ? storage.scope?.accountId : undefined;
  const sessionWorkspaceId =
    storage.kind === 'session-draft' ? storage.scope?.workspaceId : undefined;
  const sessionId = storage.kind === 'session-draft' ? storage.scope?.sessionId : undefined;
  const sessionScope = useMemo<SessionRunConfigDraftScope | undefined>(
    () =>
      storageKind === 'session-draft' &&
      sessionAccountId &&
      sessionWorkspaceId &&
      sessionId &&
      targetKey
        ? {
            accountId: sessionAccountId,
            workspaceId: sessionWorkspaceId,
            sessionId,
            targetKey,
          }
        : undefined,
    [sessionAccountId, sessionId, sessionWorkspaceId, storageKind, targetKey]
  );

  // Subscribe only to the store owned by the active storage variant.
  const sessionAccountLifetimeAtom = useMemo(
    () =>
      storageKind === 'session-draft'
        ? atom((get) => get(sessionRunConfigDraftAccountAtom).lifetime)
        : EMPTY_ATOM,
    [storageKind]
  );
  const sessionAccountLifetime = useAtomValue(sessionAccountLifetimeAtom);

  const sessionDraftAtom = useMemo(
    () =>
      sessionScope
        ? atom((get) =>
            get(sessionRunConfigDraftsAtom).get(getSessionRunConfigDraftKey(sessionScope))
          )
        : EMPTY_ATOM,
    [sessionScope]
  );
  const sessionDraft = useAtomValue(sessionDraftAtom) as SessionRunConfigDraft | undefined;

  const landingDraftAtom = useMemo(
    () =>
      landingDraftKey
        ? atom((get) => get(chatLandingRunConfigDraftsAtom).get(landingDraftKey))
        : EMPTY_ATOM,
    [landingDraftKey]
  );
  const landingDraft = useAtomValue(landingDraftAtom);

  // Old callbacks retain their own slot when scope, account lifetime, or readiness changes.
  const leaseSlot = useMemo<{ current?: SessionRunConfigDraftLease }>(
    () => ({ current: undefined, scope: sessionScope, lifetime: sessionAccountLifetime, enabled }),
    [sessionScope, sessionAccountLifetime, enabled]
  );
  useLayoutEffect(() => {
    if (storageKind !== 'session-draft' || !enabled || !sessionScope) return undefined;
    const lease = store.set(registerSessionRunConfigDraftLeaseAtom, sessionScope);
    leaseSlot.current = lease;
    return () => {
      store.set(releaseSessionRunConfigDraftLeaseAtom, lease);
    };
  }, [enabled, leaseSlot, sessionScope, storageKind, store]);

  const [fence, setFence] = useState<EditsFence>({
    targetKey: null,
    preferenceRevision: null,
    edits: EMPTY_ACP_SESSION_USER_CONFIG_EDITS,
  });

  if (
    storageKind === 'local' &&
    enabled &&
    (fence.targetKey !== targetKey || fence.preferenceRevision !== preferenceRevision)
  ) {
    setFence({
      targetKey,
      preferenceRevision,
      edits: fenceAcpSessionUserEdits(fence.edits, {
        targetChanged: fence.targetKey !== targetKey,
        preserveUnsentUserEdits,
        preferences,
      }),
    });
  }

  /* VALUE-stabilize the preference inputs. `preferences`/`runtimePreferences`
     are object literals resolved from `sessionDoc.history`, and the doc mirror
     rebuilds `history` with unchanged values on every merge frame while an
     agent streams. Without this cache, frame-fresh identities miss downstream
     memos and rebuild the selector catalog every frame. Ref writes during
     render are safe here because a replaced value is always value-equal. */
  const stablePreferencesRef = useRef(preferences);
  if (!areAcpSessionConfigPreferencesEqual(stablePreferencesRef.current, preferences)) {
    stablePreferencesRef.current = preferences;
  }
  const stableRuntimePreferencesRef = useRef(runtimePreferences ?? null);
  if (
    !areAcpSessionConfigPreferencesEqual(
      stableRuntimePreferencesRef.current,
      runtimePreferences ?? null
    )
  ) {
    stableRuntimePreferencesRef.current = runtimePreferences ?? null;
  }

  const effectivePreferences = enabled
    ? stablePreferencesRef.current
    : EMPTY_ACP_SESSION_CONFIG_PREFERENCES;
  const effectiveRuntimePreferences = enabled ? stableRuntimePreferencesRef.current : null;

  const resolvedHintRef = useRef<ResolvedSelectorHint>({
    resolvedModelId: null,
    modelConfigId: null,
    perModelConfigIds: EMPTY_STRING_SET,
  });
  const modelContextRef = useRef<AcpSessionConfigEditModelContext>({
    fallbackModelId: null,
    resolvedModelId: null,
    modelConfigId: null,
    perModelConfigIds: EMPTY_STRING_SET,
  });
  modelContextRef.current = {
    fallbackModelId:
      resolvePreferenceModelId(effectiveRuntimePreferences) ??
      resolvePreferenceModelId(effectivePreferences),
    resolvedModelId: resolvedHintRef.current.resolvedModelId,
    modelConfigId: resolvedHintRef.current.modelConfigId,
    perModelConfigIds: resolvedHintRef.current.perModelConfigIds,
  };

  const sessionDraftEdits = useMemo(
    () => readSessionRunConfigDraftEdits(sessionDraft),
    [sessionDraft]
  );
  const landingDraftEdits = useMemo(
    () =>
      readChatLandingRunConfigEdits(landingDraft, targetKey, {
        preferenceRevision,
        preserveUnsentUserEdits,
        preferences: effectivePreferences,
      }),
    [effectivePreferences, landingDraft, preferenceRevision, preserveUnsentUserEdits, targetKey]
  );

  const edits = !enabled
    ? EMPTY_ACP_SESSION_USER_CONFIG_EDITS
    : storageKind === 'session-draft'
      ? sessionDraftEdits
      : storageKind === 'landing-draft'
        ? landingDraftEdits
        : fence.edits;

  const selection = useMemo<AcpSessionConfigSelectionInputs>(() => {
    const inputs: AcpSessionConfigSelectionInputs = {
      edits,
      preferences: effectivePreferences,
      runtimePreferences: effectiveRuntimePreferences,
    };
    resolvedHintBySelection.set(inputs, resolvedHintRef);
    return inputs;
  }, [edits, effectivePreferences, effectiveRuntimePreferences]);
  const candidates = useMemo(() => buildAcpSessionConfigCandidates(selection), [selection]);

  const landingWriteContextRef = useRef({
    enabled,
    draftKey: landingDraftKey,
    targetKey,
    preferenceRevision,
    preserveUnsentUserEdits,
    preferences: effectivePreferences,
  });
  landingWriteContextRef.current = {
    enabled,
    draftKey: landingDraftKey,
    targetKey,
    preferenceRevision,
    preserveUnsentUserEdits,
    preferences: effectivePreferences,
  };

  const applyEdit = useCallback(
    (edit: AcpSessionConfigEdit) => {
      const modelContext = modelContextRef.current;
      if (storageKind === 'session-draft') {
        if (leaseSlot.current) {
          store.set(editSessionRunConfigDraftAtom, {
            lease: leaseSlot.current,
            edit,
            modelContext,
          });
        }
        return;
      }
      if (storageKind === 'landing-draft') {
        const ctx = landingWriteContextRef.current;
        if (!ctx.enabled || !ctx.draftKey || !ctx.targetKey) return;
        store.set(updateChatLandingRunConfigDraftAtom, {
          type: 'edit',
          draftKey: ctx.draftKey,
          targetKey: ctx.targetKey,
          preferenceRevision: ctx.preferenceRevision,
          preserveUnsentUserEdits: ctx.preserveUnsentUserEdits,
          preferences: ctx.preferences,
          edit,
          modelContext,
        });
        return;
      }
      setFence((prev) => ({
        ...prev,
        edits: applyAcpSessionUserConfigEdit(prev.edits, edit, modelContext),
      }));
    },
    [leaseSlot, storageKind, store]
  );

  const selectMode = useCallback(
    (value: string | null) => applyEdit({ type: 'mode', value }),
    [applyEdit]
  );
  const selectModel = useCallback(
    (value: string | null, options?: { preserveUnlisted?: boolean }) =>
      applyEdit({
        type: 'model',
        value,
        ...(options?.preserveUnlisted ? { preserveUnlisted: true } : {}),
      }),
    [applyEdit]
  );
  const selectConfigOption = useCallback(
    (configId: string, value: AcpConfigOptionValue, options?: { preserveUnlisted?: boolean }) =>
      applyEdit({
        type: 'config',
        configId,
        value,
        ...(options?.preserveUnlisted ? { preserveUnlisted: true } : {}),
      }),
    [applyEdit]
  );
  const captureForSend = useCallback(
    (inputConfig: AcpSessionConfigPreferences) =>
      storageKind === 'session-draft'
        ? captureSessionRunConfigDraftAcceptance(store, leaseSlot.current, inputConfig, {
            draft: sessionDraft,
          })
        : undefined,
    [leaseSlot, sessionDraft, storageKind, store]
  );

  return {
    selection,
    candidates,
    appliedTargetKey:
      storageKind === 'local'
        ? fence.targetKey
        : storageKind === 'session-draft'
          ? targetKey
          : enabled
            ? targetKey
            : null,
    appliedPreferenceRevision:
      storageKind === 'local'
        ? fence.preferenceRevision
        : storageKind === 'session-draft'
          ? preferenceRevision
          : enabled
            ? preferenceRevision
            : null,
    hasUserEdits: hasAcpSessionConfigEditTableEntries(edits),
    selectMode,
    selectModel,
    selectConfigOption,
    captureForSend,
  };
}

export function useResolvedAcpSessionConfigSelection(
  selection: AcpSessionConfigSelectionInputs,
  selectorOptions: AcpSessionSelectorOptionsInput,
  /**
   * Agent identity for model-dependent selector normalization (Codex reasoning
   * tiers follow the RESOLVED model, not the unvalidated candidate).
   */
  target?: Pick<AcpSelectorTarget, 'cliType' | 'agentType'>
): ResolvedAcpSessionConfigSelection {
  const cliType = target?.cliType ?? null;
  const agentType = target?.agentType ?? null;
  const { t } = useTranslation();
  const resolved = useMemo(() => {
    const target = { cliType, agentType };
    const selected = resolveAcpSessionConfigSelection(selection, selectorOptions, target);
    // Per-model normalization rebuilds effort and speed controls with Lody's
    // English defaults; localize after it, by id.
    return {
      ...selected,
      configOptionSelectors: localizeAcpConfigOptionSelectors(
        selected.configOptionSelectors,
        t,
        target
      ),
    };
  }, [agentType, cliType, selection, selectorOptions, t]);
  const hintSlot = resolvedHintBySelection.get(selection);
  if (hintSlot) {
    const genericModel = findGenericModelSelector(
      selectorOptions.modelOptions,
      selectorOptions.configOptionSelectors
    );
    const genericModelValue = genericModel
      ? resolved.configOptionValues[genericModel.configId]
      : undefined;
    const resolvedModelId = genericModel
      ? typeof genericModelValue === 'string'
        ? genericModelValue
        : typeof genericModel.currentValue === 'string'
          ? genericModel.currentValue
          : null
      : resolved.selectedModelId;
    const perModelIds = new Set<string>();
    for (const selector of selectorOptions.unnormalizedConfigOptionSelectors ??
      resolved.configOptionSelectors) {
      if (isPerModelSelector(selector)) perModelIds.add(selector.configId);
    }
    for (const selector of resolved.configOptionSelectors) {
      if (isPerModelSelector(selector)) perModelIds.add(selector.configId);
    }
    hintSlot.current = {
      resolvedModelId,
      modelConfigId: genericModel?.configId ?? null,
      perModelConfigIds: perModelIds,
    };
  }
  return resolved;
}
