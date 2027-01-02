import { describe, expect, it } from 'vitest';
import { createStore } from 'jotai';
import {
  ACP_CAPABILITY_CACHE_VERSION,
  type AcpCapabilityCacheEntry,
  type AgentConfigId,
  type AgentRoleId,
} from '@lody/shared';
import {
  buildChatLandingDraftKey,
  buildChatLandingSurfaceDraftKey,
  chatLandingRunConfigDraftsAtom,
  readChatLandingRunConfigEdits,
  updateChatLandingRunConfigDraftAtom,
} from '../src/atoms/chat-landing-draft';
import { buildAcpSelectorOptions } from '../src/components/shared/acp-selector-options';
import {
  EMPTY_ACP_SESSION_USER_CONFIG_EDITS,
  applyAcpSessionUserConfigEdit,
  buildAcpSessionConfigCandidates,
  fenceAcpSessionUserEdits,
  filterAcpSessionConfigOptionValues,
  overlayFlatAcpSessionConfigPreferences,
  resolveAcpSessionConfigSelection,
  type AcpSessionConfigSelectionInputs,
  type AcpSessionSelectorOptionsInput,
  type AcpSessionUserConfigEdits,
} from '../src/lib/acp-session-config-selection';
import {
  captureSessionRunConfigDraftAcceptance,
  editSessionRunConfigDraftAtom,
  getSessionRunConfigDraftKey,
  registerSessionRunConfigDraftLeaseAtom,
  sessionRunConfigDraftsAtom,
  setSessionRunConfigDraftAccountAtom,
} from '../src/atoms/session-run-config-drafts';

const emptyEdits = EMPTY_ACP_SESSION_USER_CONFIG_EDITS;

const baseOptions: AcpSessionSelectorOptionsInput = {
  capabilityAuthority: 'provisional',
  modeOptions: [],
  modelOptions: [{ value: 'gpt-5.5', label: '5.5' }],
  defaultModeId: null,
  defaultModelId: 'gpt-5.5',
  configOptionSelectors: [],
};

describe('ACP session config derivation', () => {
  it('replaces an invalid preference only after authoritative validation', () => {
    const inputs = { edits: emptyEdits, preferences: { modelId: 'removed-model' } };
    expect(resolveAcpSessionConfigSelection(inputs, baseOptions).selectedModelId).toBe(
      'removed-model'
    );
    expect(
      resolveAcpSessionConfigSelection(inputs, {
        ...baseOptions,
        capabilityAuthority: 'authoritative',
      }).selectedModelId
    ).toBe('gpt-5.5');
  });

  it('derives fresh defaults but preserves explicit user selections', () => {
    const authoritative: AcpSessionSelectorOptionsInput = {
      ...baseOptions,
      capabilityAuthority: 'authoritative',
      modelOptions: [
        { value: 'gpt-5.6-sol', label: '5.6 Sol' },
        { value: 'gpt-5.5', label: '5.5' },
      ],
      defaultModelId: 'gpt-5.6-sol',
    };
    // No edit: the default follows the capability catalog.
    expect(
      resolveAcpSessionConfigSelection({ edits: emptyEdits, preferences: {} }, authoritative)
        .selectedModelId
    ).toBe('gpt-5.6-sol');
    // A user edit outranks the default and survives an authority change.
    const edited: AcpSessionUserConfigEdits = { model: { value: 'gpt-5.5' }, configOptions: {} };
    expect(
      resolveAcpSessionConfigSelection({ edits: edited, preferences: {} }, authoritative)
        .selectedModelId
    ).toBe('gpt-5.5');
    // An INVALID user edit falls through the chain under authoritative caps.
    const invalidEdit: AcpSessionUserConfigEdits = { model: { value: 'gone' }, configOptions: {} };
    expect(
      resolveAcpSessionConfigSelection({ edits: invalidEdit, preferences: {} }, authoritative)
        .selectedModelId
    ).toBe('gpt-5.6-sol');
  });

  it('keeps unknown config keys provisionally and removes them authoritatively', () => {
    const selectors = [
      {
        configId: 'fast-mode',
        label: 'Fast mode',
        type: 'select' as const,
        currentValue: 'off',
        options: [
          { value: 'off', label: 'Off' },
          { value: 'on', label: 'On' },
        ],
      },
    ];
    const inputs = {
      edits: emptyEdits,
      preferences: {
        configOptionValues: { future_option: 'enabled', 'fast-mode': 'future-value' },
      },
    };
    expect(
      resolveAcpSessionConfigSelection(inputs, {
        ...baseOptions,
        configOptionSelectors: selectors,
      }).configOptionValues
    ).toEqual({ future_option: 'enabled', 'fast-mode': 'future-value' });
    expect(
      resolveAcpSessionConfigSelection(inputs, {
        ...baseOptions,
        capabilityAuthority: 'authoritative',
        configOptionSelectors: selectors,
      }).configOptionValues
    ).toEqual({ 'fast-mode': 'off' });
  });

  it('applies the runtime baseline over non-user fields', () => {
    const selectors = [
      {
        configId: 'collaboration_mode',
        label: 'Collaboration mode',
        type: 'select' as const,
        currentValue: 'plan',
        options: [
          { value: 'default', label: 'Default' },
          { value: 'plan', label: 'Plan' },
        ],
      },
      {
        configId: 'reasoning_effort',
        label: 'Reasoning effort',
        type: 'select' as const,
        currentValue: 'low',
        options: [
          { value: 'low', label: 'Low' },
          { value: 'high', label: 'High' },
        ],
      },
    ];
    const options: AcpSessionSelectorOptionsInput = {
      ...baseOptions,
      capabilityAuthority: 'authoritative',
      configOptionSelectors: selectors,
    };
    // Deterministic across collaborators: same inputs, same result.
    const resolved = resolveAcpSessionConfigSelection(
      {
        edits: emptyEdits,
        preferences: { configOptionValues: { collaboration_mode: 'plan' } },
        runtimePreferences: { configOptionValues: { collaboration_mode: 'default' } },
      },
      options
    );
    expect(resolved.configOptionValues.collaboration_mode).toBe('default');
    // A local unsent edit outranks the runtime baseline for its own field only.
    expect(
      resolveAcpSessionConfigSelection(
        {
          edits: { configOptions: { reasoning_effort: 'high' } },
          preferences: {
            configOptionValues: { collaboration_mode: 'plan', reasoning_effort: 'low' },
          },
          runtimePreferences: {
            configOptionValues: { collaboration_mode: 'default', reasoning_effort: 'low' },
          },
        },
        options
      ).configOptionValues
    ).toEqual({ collaboration_mode: 'default', reasoning_effort: 'high' });
  });

  it('removes non-user options omitted from a full runtime snapshot', () => {
    expect(
      resolveAcpSessionConfigSelection(
        {
          edits: emptyEdits,
          preferences: { configOptionValues: { removed_option: 'enabled' } },
          runtimePreferences: { configOptionValues: {} },
        },
        baseOptions
      ).configOptionValues
    ).toEqual({});
  });

  it('resolves independent per-model preferences and edits without bleeding outgoing model values', () => {
    const options: AcpSessionSelectorOptionsInput = {
      capabilityAuthority: 'authoritative',
      modeOptions: [],
      modelOptions: [
        { value: 'model-a', label: 'Model A' },
        { value: 'model-b', label: 'Model B' },
      ],
      defaultModeId: null,
      defaultModelId: 'model-a',
      configOptionSelectors: [
        {
          configId: 'reasoning_effort',
          category: 'thought_level',
          label: 'Reasoning effort',
          type: 'select',
          currentValue: 'medium',
          options: ['low', 'medium', 'high'].map((value) => ({ value, label: value })),
        },
        {
          configId: 'fast-mode',
          label: 'Fast',
          type: 'boolean',
          currentValue: false,
          options: [],
        },
        {
          configId: 'plan_mode',
          label: 'Plan',
          type: 'boolean',
          currentValue: false,
          options: [],
        },
      ],
    };

    const preferences = {
      modelId: 'model-a',
      configOptionValues: { plan_mode: true },
      modelConfigOptionValues: {
        'model-a': { reasoning_effort: 'high', 'fast-mode': true },
        'model-b': { reasoning_effort: 'low', 'fast-mode': false },
      },
    };

    expect(
      resolveAcpSessionConfigSelection({ edits: emptyEdits, preferences }, options)
        .configOptionValues
    ).toEqual({
      plan_mode: true,
      reasoning_effort: 'high',
      'fast-mode': true,
    });

    expect(
      resolveAcpSessionConfigSelection(
        {
          edits: { model: { value: 'model-b' }, configOptions: {} },
          preferences,
          runtimePreferences: {
            modelId: 'model-a',
            configOptionValues: {
              plan_mode: true,
              reasoning_effort: 'high',
              'fast-mode': true,
            },
          },
        },
        options
      ).configOptionValues
    ).toEqual({
      plan_mode: true,
      reasoning_effort: 'low',
      'fast-mode': false,
    });

    expect(
      resolveAcpSessionConfigSelection(
        {
          edits: {
            model: { value: 'model-b' },
            configOptions: {},
            modelConfigOptions: {
              'model-a': { reasoning_effort: 'low' },
              'model-b': { 'fast-mode': true },
            },
          },
          preferences,
        },
        options
      ).configOptionValues
    ).toEqual({
      plan_mode: true,
      reasoning_effort: 'low',
      'fast-mode': true,
    });
  });

  it('normalizes model-dependent selectors against the RESOLVED model', () => {
    /* An authoritative capability refresh removed the persisted extended Codex
       model (`gpt-5.6-sol`). The selector catalog was built for that stale
       CANDIDATE, so the reasoning selector still carries the extended tiers —
       without re-normalization against the resolved model's declared ladder,
       `max` would stay valid and dispatchable after the model resolved to one
       that does not support it. */
    const staleNormalizedReasoningSelector = {
      configId: 'reasoning_effort',
      label: 'Reasoning effort',
      type: 'select' as const,
      currentValue: 'medium',
      options: [
        { value: 'medium', label: 'Medium' },
        { value: 'high', label: 'High' },
        { value: 'max', label: 'Max' },
        { value: 'ultra', label: 'Ultra' },
      ],
    };
    const resolved = resolveAcpSessionConfigSelection(
      {
        edits: emptyEdits,
        preferences: {
          modelId: 'gpt-5.6-sol',
          configOptionValues: { reasoning_effort: 'max' },
        },
      },
      {
        capabilityAuthority: 'authoritative',
        modeOptions: [],
        modelOptions: [{ value: 'gpt-5.5', label: '5.5' }],
        defaultModeId: null,
        defaultModelId: 'gpt-5.5',
        configOptionSelectors: [staleNormalizedReasoningSelector],
        modelReasoningEfforts: undefined,
        declaredModelControls: { 'gpt-5.5': { effortValues: ['medium', 'high'] } },
      },
      { cliType: 'builtin', agentType: 'codex' }
    );
    expect(resolved.selectedModelId).toBe('gpt-5.5');
    // `max` is not a reasoning tier of the resolved model: the stale
    // preference falls through to the normalized selector's own value.
    expect(resolved.configOptionValues.reasoning_effort).toBe('medium');
  });

  it('returns the resolved-model selectors so dispatch filtering keeps resolved-valid values', () => {
    /* The resolver keeps `xhigh` for the resolved 4.6, but the caller's
       candidate-4.5 selector would drop it at dispatch. The resolved selectors
       must travel with the values so filtering follows the model the turn
       will actually run on. */
    const staleGrokReasoningSelector = {
      configId: 'reasoning_effort',
      label: 'Reasoning effort',
      type: 'select' as const,
      currentValue: 'high',
      options: [
        { value: 'high', label: 'High' },
        { value: 'medium', label: 'Medium' },
        { value: 'low', label: 'Low' },
      ],
    };
    const resolved = resolveAcpSessionConfigSelection(
      {
        edits: emptyEdits,
        preferences: {
          modelId: 'grok-4.5',
          configOptionValues: { reasoning_effort: 'xhigh' },
        },
      },
      {
        capabilityAuthority: 'authoritative',
        modeOptions: [],
        modelOptions: [{ value: 'grok-4.6', label: '4.6' }],
        defaultModeId: null,
        defaultModelId: 'grok-4.6',
        configOptionSelectors: [staleGrokReasoningSelector],
        modelReasoningEfforts: {
          'grok-4.6': ['xhigh', 'high', 'medium', 'low'],
        },
      },
      { cliType: 'builtin', agentType: 'grok' }
    );
    expect(resolved.selectedModelId).toBe('grok-4.6');
    expect(resolved.configOptionValues.reasoning_effort).toBe('xhigh');
    expect(
      resolved.configOptionSelectors
        ?.find((selector) => selector.configId === 'reasoning_effort')
        ?.options.map((option) => option.value)
    ).toEqual(['xhigh', 'high', 'medium', 'low']);
    expect(
      filterAcpSessionConfigOptionValues(
        resolved.configOptionValues,
        resolved.configOptionSelectors ?? []
      ).reasoning_effort
    ).toBe('xhigh');
    expect(
      filterAcpSessionConfigOptionValues(resolved.configOptionValues, [staleGrokReasoningSelector])
        .reasoning_effort
    ).toBeUndefined();
  });

  it('lets a pinned effort through when the same pick moves the model', () => {
    const selectors = [
      {
        configId: 'reasoning_effort',
        label: 'Reasoning',
        category: 'thought_level' as const,
        type: 'select' as const,
        currentValue: 'high',
        options: [
          { value: 'high', label: 'High' },
          { value: 'low', label: 'Low' },
        ],
      },
      {
        configId: 'collaboration_mode',
        label: 'Collaboration mode',
        type: 'select' as const,
        currentValue: 'default',
        options: [{ value: 'default', label: 'Default' }],
      },
    ];
    const pinned = { reasoning_effort: 'xhigh', collaboration_mode: 'invalid' };
    // These selectors belong to the model being left behind; only the effort is
    // model-dependent, so everything else is still validated against them.
    expect(filterAcpSessionConfigOptionValues(pinned, selectors, { switchesModel: true })).toEqual({
      reasoning_effort: 'xhigh',
    });
    expect(filterAcpSessionConfigOptionValues(pinned, selectors)).toEqual({});
  });

  it('retains unlisted Role models in Stage 2 with enriched options until runtime or manual edits override them', () => {
    const authoritative: AcpSessionSelectorOptionsInput = {
      ...baseOptions,
      capabilityAuthority: 'authoritative',
      modelOptions: [{ value: 'listed', label: 'Listed' }],
      defaultModelId: 'listed',
      configOptionSelectors: [],
    };
    const rolePrefs = { modelId: 'unlisted-role-model', preserveUnlistedModel: true };
    const fromRole = resolveAcpSessionConfigSelection(
      { edits: emptyEdits, preferences: rolePrefs },
      authoritative
    );
    expect(fromRole.selectedModelId).toBe('unlisted-role-model');
    expect(fromRole.modelOptions.map((option) => option.value)).toEqual([
      'listed',
      'unlisted-role-model',
    ]);
    const synthesized = resolveAcpSessionConfigSelection(
      { edits: emptyEdits, preferences: rolePrefs },
      { ...authoritative, modelOptions: [], defaultModelId: null }
    );
    expect(synthesized.selectedModelId).toBe('unlisted-role-model');
    expect(synthesized.modelOptions.map((option) => option.value)).toEqual(['unlisted-role-model']);
    // Runtime baseline wins over preserveUnlistedModel.
    expect(
      resolveAcpSessionConfigSelection(
        {
          edits: emptyEdits,
          preferences: rolePrefs,
          runtimePreferences: { modelId: 'listed' },
        },
        authoritative
      ).selectedModelId
    ).toBe('listed');
    expect(
      resolveAcpSessionConfigSelection(
        { edits: { model: { value: 'listed' }, configOptions: {} }, preferences: rolePrefs },
        authoritative
      ).selectedModelId
    ).toBe('listed');
    const pinnedModelEdit = applyAcpSessionUserConfigEdit(
      emptyEdits,
      { type: 'model', value: 'unlisted-role-model', preserveUnlisted: true },
      { fallbackModelId: null, resolvedModelId: null, modelConfigId: null, perModelConfigIds: new Set() }
    );
    expect(pinnedModelEdit.unlistedModelPin).toEqual({
      kind: 'model',
      value: 'unlisted-role-model',
    });
    expect(
      resolveAcpSessionConfigSelection({ edits: pinnedModelEdit, preferences: {} }, authoritative)
        .selectedModelId
    ).toBe('unlisted-role-model');

    const genericSelectors: AcpSessionSelectorOptionsInput['configOptionSelectors'] = [
      {
        configId: 'agent_model',
        category: 'model',
        label: 'Model',
        type: 'select',
        currentValue: 'listed',
        options: [{ value: 'listed', label: 'Listed' }],
      },
      {
        configId: 'mode',
        category: 'mode',
        label: 'Mode',
        type: 'select',
        currentValue: 'ask',
        options: [{ value: 'ask', label: 'Ask' }],
      },
    ];
    const genericAuth: AcpSessionSelectorOptionsInput = {
      capabilityAuthority: 'authoritative',
      modeOptions: [],
      modelOptions: [],
      defaultModeId: null,
      defaultModelId: null,
      configOptionSelectors: genericSelectors,
      unnormalizedConfigOptionSelectors: genericSelectors,
    };
    const genericRoleEdit = applyAcpSessionUserConfigEdit(
      emptyEdits,
      { type: 'config', configId: 'agent_model', value: 'unlisted-generic', preserveUnlisted: true },
      {
        fallbackModelId: null,
        resolvedModelId: null,
        modelConfigId: null,
        perModelConfigIds: new Set(),
      }
    );
    expect(genericRoleEdit.unlistedModelPin).toEqual({
      kind: 'config',
      configId: 'agent_model',
      value: 'unlisted-generic',
    });
    const genericResolved = resolveAcpSessionConfigSelection(
      { edits: genericRoleEdit, preferences: {} },
      genericAuth
    );
    expect(genericResolved.configOptionValues).toMatchObject({ agent_model: 'unlisted-generic' });
    expect(genericResolved.configOptionSelectors[0]?.options.map((o) => o.value)).toEqual([
      'listed',
      'unlisted-generic',
    ]);
    // Fencing keeps pin while the config edit diverges, and retires it once captured or replaced.
    expect(
      fenceAcpSessionUserEdits(genericRoleEdit, {
        targetChanged: false,
        preserveUnsentUserEdits: true,
        preferences: { configOptionValues: { other: 'x' } },
      }).unlistedModelPin
    ).toEqual({ kind: 'config', configId: 'agent_model', value: 'unlisted-generic' });
    expect(
      fenceAcpSessionUserEdits(genericRoleEdit, {
        targetChanged: false,
        preserveUnsentUserEdits: true,
        preferences: { configOptionValues: { agent_model: 'unlisted-generic' } },
      }).unlistedModelPin
    ).toBeUndefined();
    expect(
      resolveAcpSessionConfigSelection(
        {
          edits: emptyEdits,
          preferences: {
            configOptionValues: { agent_model: 'unlisted-generic' },
            preserveUnlistedModel: true,
          },
          runtimePreferences: { configOptionValues: { agent_model: 'listed' } },
        },
        genericAuth
      ).configOptionValues
    ).toMatchObject({ agent_model: 'listed' });
    expect(
      filterAcpSessionConfigOptionValues(
        { agent_model: 'unlisted-generic', mode: 'gone-mode' },
        genericSelectors,
        { preserveUnlistedModel: true }
      )
    ).toEqual({ agent_model: 'unlisted-generic' });

    // Draft acceptance retires unlistedModelPin only when the pinned generic model is sent.
    const store = createStore();
    store.set(setSessionRunConfigDraftAccountAtom, 'acct-1');
    const scope = { accountId: 'acct-1', workspaceId: 'ws-1', sessionId: 's-1', targetKey: 't-1' };
    const lease = store.set(registerSessionRunConfigDraftLeaseAtom, scope);
    store.set(editSessionRunConfigDraftAtom, {
      lease,
      edit: {
        type: 'config',
        configId: 'agent_model',
        value: 'unlisted-generic',
        preserveUnlisted: true,
      },
    });
    store.set(editSessionRunConfigDraftAtom, {
      lease,
      edit: { type: 'config', configId: 'mode', value: 'ask' },
    });
    const draftKey = getSessionRunConfigDraftKey(scope);
    const acceptModeOnly = captureSessionRunConfigDraftAcceptance(store, lease, {
      configOptionValues: { mode: 'ask' },
    });
    acceptModeOnly?.();
    expect(store.get(sessionRunConfigDraftsAtom).get(draftKey)?.unlistedModelPin).toEqual({
      kind: 'config',
      configId: 'agent_model',
      value: 'unlisted-generic',
    });
    const acceptModel = captureSessionRunConfigDraftAcceptance(store, lease, {
      configOptionValues: { agent_model: 'unlisted-generic' },
    });
    acceptModel?.();
    expect(store.get(sessionRunConfigDraftsAtom).get(draftKey)).toBeUndefined();

    // P1 #1: runtime confirming an unlisted Role model keeps it; fallback to A detaches it.
    expect(
      resolveAcpSessionConfigSelection(
        {
          edits: emptyEdits,
          preferences: rolePrefs,
          runtimePreferences: { modelId: 'unlisted-role-model' },
        },
        authoritative
      )
    ).toMatchObject({
      selectedModelId: 'unlisted-role-model',
      modelOptions: expect.arrayContaining([
        expect.objectContaining({ value: 'unlisted-role-model' }),
      ]),
    });
    expect(
      resolveAcpSessionConfigSelection(
        {
          edits: emptyEdits,
          preferences: {
            configOptionValues: { agent_model: 'unlisted-generic' },
            preserveUnlistedModel: true,
          },
          runtimePreferences: { configOptionValues: { agent_model: 'unlisted-generic' } },
        },
        genericAuth
      ).configOptionValues
    ).toMatchObject({ agent_model: 'unlisted-generic' });

    // P1 #2: borrowed effort ladder and absent thought_level selector preserve Role-pinned values.
    const borrowedEffortSelectors: AcpSessionSelectorOptionsInput['configOptionSelectors'] = [
      {
        configId: 'thought_level',
        category: 'thought_level',
        label: 'Thinking Level',
        type: 'select',
        currentValue: 'medium',
        options: [
          { value: 'medium', label: 'Medium' },
          { value: 'high', label: 'High' },
        ],
      },
    ];
    const borrowedAuth: AcpSessionSelectorOptionsInput = {
      ...authoritative,
      configOptionSelectors: borrowedEffortSelectors,
      modelConfigOptionsSource: 'borrowed',
    };
    const borrowedPrefs = {
      modelId: 'unlisted-role-model',
      preserveUnlistedModel: true,
      configOptionValues: { thought_level: 'xhigh' },
    };
    const borrowedResolved = resolveAcpSessionConfigSelection(
      { edits: emptyEdits, preferences: borrowedPrefs },
      borrowedAuth
    );
    expect(borrowedResolved.selectedModelId).toBe('unlisted-role-model');
    expect(borrowedResolved.configOptionValues.thought_level).toBe('xhigh');
    expect(
      borrowedResolved.configOptionSelectors[0]?.options.map((option) => option.value)
    ).toEqual(['medium', 'high', 'xhigh']);
    expect(
      filterAcpSessionConfigOptionValues(
        borrowedResolved.configOptionValues,
        borrowedResolved.configOptionSelectors,
        { preserveUnlistedPerModelValues: true }
      )
    ).toEqual({ thought_level: 'xhigh' });
    expect(
      resolveAcpSessionConfigSelection(
        {
          edits: emptyEdits,
          preferences: borrowedPrefs,
          runtimePreferences: {
            modelId: 'unlisted-role-model',
            configOptionValues: { thought_level: 'xhigh' },
          },
        },
        borrowedAuth
      ).configOptionValues.thought_level
    ).toBe('xhigh');
    expect(
      resolveAcpSessionConfigSelection(
        {
          edits: emptyEdits,
          preferences: borrowedPrefs,
          runtimePreferences: {
            modelId: 'listed',
            configOptionValues: { thought_level: 'medium' },
          },
        },
        borrowedAuth
      )
    ).toMatchObject({
      selectedModelId: 'listed',
      configOptionValues: { thought_level: 'medium' },
    });

    const absentEffortAuth: AcpSessionSelectorOptionsInput = {
      ...authoritative,
      configOptionSelectors: [],
      modelConfigOptionsSource: 'borrowed',
    };
    const absentEffortResolved = resolveAcpSessionConfigSelection(
      {
        edits: emptyEdits,
        preferences: {
          modelId: 'unlisted-role-model',
          preserveUnlistedModel: true,
          configOptionValues: { thought_level: 'medium' },
        },
      },
      absentEffortAuth
    );
    expect(absentEffortResolved.configOptionValues.thought_level).toBe('medium');
    expect(
      filterAcpSessionConfigOptionValues(
        absentEffortResolved.configOptionValues,
        absentEffortResolved.configOptionSelectors,
        { preserveUnlistedPerModelValues: true }
      )
    ).toEqual({ thought_level: 'medium' });

    // Round 2 P1 #2: custom-agent Role pinning configOptionValues.model survives when the probe omits the model selector.
    const customModelPrefs = {
      preserveUnlistedModel: true,
      configOptionValues: { model: 'B', thought_level: 'xhigh' },
    };
    for (const modelOptions of [[], [{ value: 'A', label: 'A' }]]) {
      const absentModelAuth: AcpSessionSelectorOptionsInput = {
        ...authoritative,
        modelOptions,
        defaultModelId: modelOptions[0]?.value ?? null,
        configOptionSelectors: borrowedEffortSelectors,
        modelConfigOptionsSource: 'borrowed',
      };
      const resolved = resolveAcpSessionConfigSelection(
        { edits: emptyEdits, preferences: customModelPrefs },
        absentModelAuth
      );
      expect(resolved.configOptionValues).toEqual({ model: 'B', thought_level: 'xhigh' });
      expect(
        resolved.configOptionSelectors[0]?.options.map((option) => option.value)
      ).toEqual(['medium', 'high', 'xhigh']);
      expect(
        filterAcpSessionConfigOptionValues(
          resolved.configOptionValues,
          resolved.configOptionSelectors,
          { preserveUnlistedModel: true, preserveUnlistedPerModelValues: true }
        )
      ).toEqual({ model: 'B', thought_level: 'xhigh' });

      expect(
        resolveAcpSessionConfigSelection(
          {
            edits: emptyEdits,
            preferences: customModelPrefs,
            runtimePreferences: { configOptionValues: { model: 'B', thought_level: 'xhigh' } },
          },
          absentModelAuth
        ).configOptionValues
      ).toEqual({ model: 'B', thought_level: 'xhigh' });

      const fallenBack = resolveAcpSessionConfigSelection(
        {
          edits: emptyEdits,
          preferences: customModelPrefs,
          runtimePreferences: { configOptionValues: { model: 'A', thought_level: 'medium' } },
        },
        absentModelAuth
      );
      expect(fallenBack.configOptionValues).toEqual({ model: 'A', thought_level: 'medium' });
      expect(
        fallenBack.configOptionSelectors[0]?.options.map((option) => option.value)
      ).toEqual(['medium', 'high']);

      const edited = resolveAcpSessionConfigSelection(
        {
          edits: {
            configOptions: { model: 'B' },
            unlistedModelPin: { kind: 'config', configId: 'model', value: 'B' },
            modelConfigOptions: { B: { thought_level: 'xhigh' } },
          },
          preferences: {},
          runtimePreferences: { configOptionValues: { model: 'A', thought_level: 'medium' } },
        },
        absentModelAuth
      );
      expect(edited.configOptionValues).toEqual({ model: 'B', thought_level: 'xhigh' });
    }
  });
});

describe('ACP session config with declared per-model controls', () => {
  const configId = 'per-model-config' as AgentConfigId;
  const modelOption = {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select' as const,
    currentValue: 'model-a',
    options: [
      { value: 'model-a', name: 'A' },
      { value: 'model-b', name: 'B' },
    ],
  };
  const entry = (
    agentType: string,
    configOptions: AcpCapabilityCacheEntry['configOptions']
  ): AcpCapabilityCacheEntry => ({
    cliType: 'builtin',
    agentType,
    cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
    provenance: 'runtime',
    modes: [],
    models: [],
    configOptions,
    declaredModelControls: {
      'model-a': { effortValues: [], fastMode: false },
      'model-b': { effortValues: ['low', 'medium', 'high'], fastMode: true },
    },
    fetchedAt: 1,
  });
  const selectorOptions = (capability: AcpCapabilityCacheEntry, selectedModelId: string) =>
    buildAcpSelectorOptions({
      configId,
      cliType: 'builtin',
      agentType: capability.agentType,
      selectedModelId,
      machine: { acpCapabilities: { [configId]: capability } },
    });

  it("keeps Claude's provider default instead of pinning medium", () => {
    // What Claude publishes for model-b to a client without AIR recommendedValue.
    const capability = entry('claude', [
      { ...modelOption, currentValue: 'model-b' },
      {
        id: 'effort',
        name: 'Effort',
        category: 'thought_level',
        type: 'select',
        currentValue: 'default',
        options: [
          { value: 'default', name: 'Default' },
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
    ]);

    const resolved = resolveAcpSessionConfigSelection(
      {
        edits: emptyEdits,
        preferences: { modelId: 'model-b', configOptionValues: { effort: 'default' } },
      },
      selectorOptions(capability, 'model-b'),
      { cliType: 'builtin', agentType: 'claude' }
    );

    expect(resolved.configOptionValues.effort).toBe('default');
  });

  it("keeps a Role's Fast=true when it switches away from a model without Fast", () => {
    const capability = entry('codex', [
      modelOption,
      { id: 'fast-mode', name: 'Fast', type: 'boolean', currentValue: false, options: [] },
    ]);
    // The Role applies with the OUTGOING model's selectors, which have no Fast.
    const outgoing = selectorOptions(capability, 'model-a').configOptionSelectors;
    expect(outgoing.some((selector) => selector.configId === 'fast-mode')).toBe(false);
    const edits = filterAcpSessionConfigOptionValues({ 'fast-mode': true }, outgoing, {
      switchesModel: true,
    });

    const resolved = resolveAcpSessionConfigSelection(
      {
        edits: { model: { value: 'model-b' }, configOptions: edits },
        preferences: { modelId: 'model-a' },
      },
      selectorOptions(capability, 'model-b'),
      { cliType: 'builtin', agentType: 'codex' }
    );

    expect(resolved.selectedModelId).toBe('model-b');
    expect(resolved.configOptionValues['fast-mode']).toBe(true);
  });
});

describe.each(['custom', 'registry'] as const)('%s legacy model selection', (cliType) => {
  const configId = 'legacy-model-selection' as AgentConfigId;
  const target = { cliType, agentType: 'synthetic-agent' };
  const capability: AcpCapabilityCacheEntry = {
    ...target,
    cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
    provenance: 'runtime',
    fetchedAt: 1,
    modes: [],
    models: [
      { modelId: 'model-a', name: 'Model A' },
      { modelId: 'model-b', name: 'Model B' },
    ],
    configOptions: [],
    modelReasoningEfforts: {
      'model-a': ['low', 'high'],
      'model-b': ['low', 'medium', 'high'],
    },
  };
  const machine = { acpCapabilities: { [configId]: capability } };
  const build = (
    selectedModelId: string | null | undefined,
    configOptionValues?: Record<string, string>
  ) =>
    buildAcpSelectorOptions({
      ...target,
      configId,
      selectedModelId,
      configOptionValues,
      machine,
    });
  const withEffort = (options: ReturnType<typeof buildAcpSelectorOptions>) => {
    const effortSelector = {
      configId: 'reasoning_effort',
      label: 'Reasoning effort',
      category: 'thought_level',
      type: 'select' as const,
      currentValue: 'medium',
      options: [],
    };
    return {
      ...options,
      configOptionSelectors: [...options.configOptionSelectors, effortSelector],
      unnormalizedConfigOptionSelectors: [
        ...(options.unnormalizedConfigOptionSelectors ?? options.configOptionSelectors),
        effortSelector,
      ],
    };
  };
  const effortValues = (options: AcpSessionSelectorOptionsInput) =>
    options.configOptionSelectors
      .find((selector) => selector.configId === 'reasoning_effort')
      ?.options.map((option) => option.value);

  it('initializes the synthesized selector and model-specific effort from the confirmed model', () => {
    const options = build('model-b');
    expect(
      options.configOptionSelectors.find((selector) => selector.category === 'model')?.currentValue
    ).toBe('model-b');

    const resolved = resolveAcpSessionConfigSelection(
      {
        edits: emptyEdits,
        preferences: {
          modelId: 'model-b',
          configOptionValues: { model: 'model-b', reasoning_effort: 'medium' },
        },
      },
      withEffort(options),
      target
    );
    expect(resolved.configOptionValues.model).toBe('model-b');
    expect(resolved.configOptionValues.reasoning_effort).toBe('medium');
    expect(effortValues(resolved)).toEqual(['low', 'medium', 'high']);
  });

  it('keeps the synthesized selector and effort on the model chosen by a switch', () => {
    const options = build('model-b');
    const resolved = resolveAcpSessionConfigSelection(
      {
        edits: { configOptions: { model: 'model-a' } },
        preferences: {
          modelId: 'model-a',
          configOptionValues: { model: 'model-a', reasoning_effort: 'high' },
        },
      },
      withEffort(options),
      target
    );
    expect(resolved.configOptionValues.model).toBe('model-a');
    expect(resolved.configOptionValues.reasoning_effort).toBe('high');
    expect(effortValues(resolved)).toEqual(['low', 'high']);
  });

  it('restores the confirmed model and its effort from the runtime snapshot', () => {
    const options = build('model-b');
    const resolved = resolveAcpSessionConfigSelection(
      {
        edits: emptyEdits,
        preferences: {
          modelId: 'model-a',
          configOptionValues: { model: 'model-a', reasoning_effort: 'high' },
        },
        runtimePreferences: {
          modelId: 'model-b',
          configOptionValues: { model: 'model-b', reasoning_effort: 'medium' },
        },
      },
      withEffort(options),
      target
    );
    expect(resolved.configOptionValues.model).toBe('model-b');
    expect(resolved.configOptionValues.reasoning_effort).toBe('medium');
    expect(effortValues(resolved)).toEqual(['low', 'medium', 'high']);
  });
});

describe.each(['custom', 'registry'] as const)('%s model-category effort selection', (cliType) => {
  const configId = 'generic-effort' as AgentConfigId;
  const target = { cliType, agentType: 'synthetic-agent' };
  const machine = {
    acpCapabilities: {
      [configId]: {
        ...target,
        cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
        provenance: 'runtime' as const,
        fetchedAt: 1,
        modes: [],
        models: [],
        configOptions: [
          {
            id: 'provider_model',
            name: 'Model',
            category: 'model',
            type: 'select' as const,
            currentValue: 'a',
            options: ['a', 'b', 'adaptive'].map((value) => ({ value, name: value })),
          },
          {
            id: 'provider_effort',
            name: 'Effort',
            category: 'thought_level',
            type: 'select' as const,
            currentValue: 'high',
            options: ['medium', 'high', 'max'].map((value) => ({ value, name: value })),
          },
        ],
        declaredModelControls: {
          a: { effortValues: ['medium', 'high', 'max'] },
          b: { effortValues: ['low', 'medium', 'high', 'xhigh', 'max'] },
          adaptive: { effortValues: [] },
        },
      },
    },
  };
  const build = (inputs: AcpSessionConfigSelectionInputs) => {
    const candidate = buildAcpSessionConfigCandidates(inputs);
    return buildAcpSelectorOptions({
      ...target,
      configId,
      machine,
      selectedModelId: candidate.modelId,
      configOptionValues: candidate.configOptionValues,
    });
  };
  const resolve = (inputs: AcpSessionConfigSelectionInputs) =>
    resolveAcpSessionConfigSelection(inputs, build(inputs), target);
  const efforts = (value: {
    configOptionSelectors: AcpSessionSelectorOptionsInput['configOptionSelectors'];
  }) =>
    value.configOptionSelectors
      .find((selector) => selector.configId === 'provider_effort')
      ?.options.map((option) => option.value);
  const inputsFor = (model: string): AcpSessionConfigSelectionInputs => ({
    edits: { configOptions: { provider_model: model } },
    preferences: {},
  });

  it('derives both stages from the real model config id and preserves config-option dispatch', () => {
    const inputs = {
      ...inputsFor('b'),
      runtimePreferences: { configOptionValues: { provider_model: 'a', provider_effort: 'high' } },
    };
    expect(efforts(build(inputs))).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    const resolved = resolve(inputs);
    expect(efforts(resolved)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(resolved.selectedModelId).toBeNull();
    expect(resolved.configOptionValues.provider_model).toBe('b');
    expect(
      filterAcpSessionConfigOptionValues(
        resolved.configOptionValues,
        resolved.configOptionSelectors
      )
    ).toEqual({ provider_model: 'b', provider_effort: 'high' });
  });

  it('hides empty effort declarations and restores the control on switching back', () => {
    const hidden = resolve(inputsFor('adaptive'));
    expect(efforts(hidden)).toBeUndefined();
    expect(hidden.configOptionValues).toEqual({ provider_model: 'adaptive' });
    const restored = resolve({
      edits: { configOptions: { provider_model: 'b' } },
      preferences: { configOptionValues: hidden.configOptionValues },
    });
    expect(efforts(restored)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(restored.configOptionValues.provider_effort).toBe('high');
  });

  it('validates the model before effort and falls back from an invalid edit to the runtime model', () => {
    const inputs: AcpSessionConfigSelectionInputs = {
      edits: { configOptions: { provider_model: 'removed', provider_effort: 'xhigh' } },
      runtimePreferences: {
        configOptionValues: { provider_model: 'b', provider_effort: 'medium' },
      },
      preferences: { configOptionValues: { provider_model: 'a' } },
    };
    const resolved = resolve(inputs);
    expect(resolved.configOptionValues).toEqual({ provider_model: 'b', provider_effort: 'xhigh' });
    expect(efforts(resolved)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('restores controls when an unsupported candidate is removed from the authoritative catalog', () => {
    const inputs: AcpSessionConfigSelectionInputs = {
      edits: { configOptions: { provider_model: 'adaptive' } },
      preferences: { configOptionValues: { provider_model: 'b' } },
    };
    const capability = machine.acpCapabilities[configId];
    const options = buildAcpSelectorOptions({
      ...target,
      configId,
      configOptionValues: { provider_model: 'adaptive' },
      machine: {
        acpCapabilities: {
          [configId]: {
            ...capability,
            configOptions: capability.configOptions.map((option) =>
              option.category === 'model'
                ? { ...option, options: option.options.filter((item) => item.value !== 'adaptive') }
                : option
            ),
          },
        },
      },
    });
    expect(efforts(options)).toBeUndefined();
    const resolved = resolveAcpSessionConfigSelection(inputs, options, target);
    expect(efforts(resolved)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(resolved.configOptionValues.provider_model).toBe('b');
  });

  it('uses the generic config value even if a stale dedicated model id exists', () => {
    const options = buildAcpSelectorOptions({
      ...target,
      configId,
      machine,
      selectedModelId: 'a',
      configOptionValues: { provider_model: 'b' },
    });
    expect(efforts(options)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('keeps runtime snapshots authoritative over missing keys and invalid values', () => {
    for (const runtimeValues of [{}, { provider_model: 'removed', provider_effort: 'removed' }]) {
      const resolved = resolve({
        edits: emptyEdits,
        runtimePreferences: { configOptionValues: runtimeValues },
        preferences: { configOptionValues: { provider_model: 'b', provider_effort: 'xhigh' } },
      });
      expect(resolved.configOptionValues).toEqual({});
      expect(efforts(resolved)).toEqual(['medium', 'high', 'max']);
    }
  });
});

describe('overlayFlatAcpSessionConfigPreferences', () => {
  it('lets flat draft overrides beat base modelConfigOptionValues only for the active model', () => {
    const merged = overlayFlatAcpSessionConfigPreferences(
      {
        modeId: 'ask',
        modelId: 'model-a',
        configOptionValues: { plan_mode: true },
        modelConfigOptionValues: {
          'model-a': { thought_level: 'medium', 'fast-mode': true },
          'model-b': { thought_level: 'low' },
        },
      },
      {
        modeId: null,
        modelId: 'model-a',
        configOptionValues: { thought_level: 'xhigh' },
      }
    );
    expect(merged).toEqual({
      modeId: 'ask',
      modelId: 'model-a',
      configOptionValues: { plan_mode: true, thought_level: 'xhigh' },
      modelConfigOptionValues: {
        'model-a': { 'fast-mode': true },
        'model-b': { thought_level: 'low' },
      },
    });
  });
});

describe('landing run-config draft store', () => {
  const modelContext = {
    fallbackModelId: 'model-alpha',
    resolvedModelId: 'model-alpha',
    modelConfigId: null,
    perModelConfigIds: new Set(['thought_level']),
  };

  it('migrates flat per-model edits on model switch and isolates targets, workspaces, and surfaces', () => {
    let edits = applyAcpSessionUserConfigEdit(
      EMPTY_ACP_SESSION_USER_CONFIG_EDITS,
      { type: 'config', configId: 'thought_level', value: 'high' },
      { ...modelContext, fallbackModelId: null }
    );
    edits = applyAcpSessionUserConfigEdit(
      edits,
      { type: 'model', value: 'model-beta' },
      { ...modelContext, fallbackModelId: null }
    );
    expect(edits).toEqual({
      model: { value: 'model-beta' },
      configOptions: {},
      modelConfigOptions: { 'model-alpha': { thought_level: 'high' } },
    });

    const store = createStore();
    const wsA = buildChatLandingDraftKey('user-1', 'ws-a');
    const wsB = buildChatLandingDraftKey('user-1', 'ws-b');
    const surfaceA = buildChatLandingSurfaceDraftKey('user-1', 'today-convert', 'ws-a');

    store.set(updateChatLandingRunConfigDraftAtom, {
      type: 'edit',
      draftKey: wsA,
      targetKey: 'm1:a1',
      preferenceRevision: 'a1',
      preserveUnsentUserEdits: false,
      preferences: {},
      edit: { type: 'model', value: 'model-beta' },
      modelContext,
    });
    store.set(updateChatLandingRunConfigDraftAtom, {
      type: 'edit',
      draftKey: wsA,
      targetKey: 'm1:a1',
      preferenceRevision: 'a1',
      preserveUnsentUserEdits: false,
      preferences: {},
      edit: { type: 'config', configId: 'thought_level', value: 'xhigh' },
      modelContext,
    });

    const read = (draftKey: string, targetKey: string | null, preferenceRevision = 'a1') =>
      readChatLandingRunConfigEdits(
        store.get(chatLandingRunConfigDraftsAtom).get(draftKey),
        targetKey,
        { preferenceRevision, preserveUnsentUserEdits: false, preferences: {} }
      );

    expect(read(wsA, 'm1:a1')).toEqual({
      model: { value: 'model-beta' },
      configOptions: {},
      modelConfigOptions: { 'model-beta': { thought_level: 'xhigh' } },
    });
    expect(read(wsA, 'm1:a2', 'a2')).toEqual(EMPTY_ACP_SESSION_USER_CONFIG_EDITS);
    expect(read(wsB, 'm1:a1')).toEqual(EMPTY_ACP_SESSION_USER_CONFIG_EDITS);
    expect(read(surfaceA, 'm1:a1')).toEqual(EMPTY_ACP_SESSION_USER_CONFIG_EDITS);
    // Transient null target or mismatched revision during remount must not mutate stored edits.
    expect(read(wsA, null)).toEqual(EMPTY_ACP_SESSION_USER_CONFIG_EDITS);
    expect(read(wsA, 'm1:a1', 'role:r1:1:1')).toEqual(EMPTY_ACP_SESSION_USER_CONFIG_EDITS);
    expect(read(wsA, 'm1:a1', 'a1').model).toEqual({ value: 'model-beta' });

    // Selecting a Role atomically clears that target's prior edits and mints a monotonic token.
    store.set(updateChatLandingRunConfigDraftAtom, {
      type: 'select-role',
      draftKey: wsA,
      roleId: 'role-1' as AgentRoleId,
      targetKey: 'm1:a1',
    });
    const afterRole = store.get(chatLandingRunConfigDraftsAtom).get(wsA);
    expect(afterRole?.role?.kind).toBe('selected');
    expect(afterRole?.byTarget['m1:a1']).toBeUndefined();

    // Accepted send with active Role clears edits while retaining Role identity; logout clears all.
    store.set(updateChatLandingRunConfigDraftAtom, {
      type: 'edit',
      draftKey: wsA,
      targetKey: 'm1:a1',
      preferenceRevision: 'role:role-1:1:1',
      preserveUnsentUserEdits: false,
      preferences: {},
      edit: { type: 'config', configId: 'plan_mode', value: true },
      modelContext,
    });
    store.set(updateChatLandingRunConfigDraftAtom, {
      type: 'clear-draft',
      draftKey: wsA,
      preserveRole: true,
    });
    expect(store.get(chatLandingRunConfigDraftsAtom).get(wsA)?.byTarget).toEqual({});
    expect(store.get(chatLandingRunConfigDraftsAtom).get(wsA)?.role?.kind).toBe('selected');

    store.set(updateChatLandingRunConfigDraftAtom, { type: 'clear-all' });
    expect(store.get(chatLandingRunConfigDraftsAtom).size).toBe(0);
  });
});
