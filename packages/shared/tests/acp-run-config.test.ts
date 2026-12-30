import { describe, expect, it } from 'vitest';
import { createPlanModeConfigOption } from 'acp-extension-core';

import {
  deriveModelReasoningEffortsFromLegacyModelIds,
  formatAgentAuthorModelDisplayName,
  getStaticBuiltinAcpCapabilities,
  resolveAcpConfigOptionsForModel,
  resolveAgentRunConfigSelection,
  summarizeAgentRunConfigCapabilities,
  type AcpCapabilityCacheEntry,
} from '../src';
import {
  classifyPermissionModeFace,
  getBuiltinDefaultModeId,
  getManagedBuiltinRuntimeByAgentType,
  getManagedBuiltinRuntimeByRuntimeName,
  hasBuiltinRuntimeOverrideValues,
  isBuiltinAgentType,
  isManagedBuiltinAgentType,
  supportsBuiltinProviderSetup,
} from '../src/ai';

describe('builtin independent Plan preflight', () => {
  it.each(['codex', 'grok', 'kimi', 'deepseek'] as const)(
    'dispatches boolean Plan for %s without selecting a permission mode',
    (agentType) => {
      const capability = getStaticBuiltinAcpCapabilities('builtin', agentType);
      expect(capability?.configOptions.find((option) => option.id === 'plan_mode')).toEqual({
        ...createPlanModeConfigOption(false),
        options: [],
      });
      expect(summarizeAgentRunConfigCapabilities(capability).planMode).toBe(true);
      for (const planMode of [true, false]) {
        expect(resolveAgentRunConfigSelection({ planMode }, capability)).toEqual({
          configOptionValues: { plan_mode: planMode },
        });
      }
    }
  );
});

/** Legacy Codex agent: reasoning effort, a boolean fast toggle, and collaboration mode. */
const codexCapability = (): AcpCapabilityCacheEntry => ({
  cliType: 'builtin',
  agentType: 'codex',
  modes: [],
  models: [],
  configOptions: [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: 'agent',
      options: [
        { value: 'agent', name: 'Agent' },
        { value: 'read-only', name: 'Read-only' },
      ],
    },
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'gpt-5.6-sol',
      options: [
        { value: 'gpt-5.6-sol', name: 'GPT-5.6-Sol' },
        { value: 'gpt-5.4-mini', name: 'GPT-5.4-Mini' },
      ],
    },
    {
      id: 'reasoning_effort',
      name: 'Reasoning effort',
      category: 'thought_level',
      type: 'select',
      currentValue: 'medium',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
    {
      id: 'fast-mode',
      name: 'Fast mode',
      category: 'model_config',
      type: 'boolean',
      currentValue: false,
      options: [],
    },
    {
      id: 'collaboration_mode',
      name: 'Collaboration mode',
      category: 'collaboration_mode',
      type: 'select',
      currentValue: 'default',
      options: [
        { value: 'default', name: 'Default' },
        { value: 'plan', name: 'Plan' },
      ],
    },
  ],
  fetchedAt: 1,
});

/** Claude-shaped agent: `effort` by category, `fast` toggle, planning as a permission mode. */
const claudeCapability = (): AcpCapabilityCacheEntry => ({
  cliType: 'builtin',
  agentType: 'claude',
  modes: [],
  models: [],
  configOptions: [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: 'auto',
      options: [
        { value: 'auto', name: 'Auto' },
        { value: 'plan', name: 'Plan Mode' },
      ],
    },
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'default',
      options: [
        { value: 'default', name: 'Default' },
        { value: 'opus', name: 'Opus' },
      ],
    },
    {
      id: 'effort',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      currentValue: 'default',
      options: [
        { value: 'default', name: 'Default' },
        { value: 'high', name: 'High' },
      ],
    },
    {
      id: 'fast',
      name: 'Fast',
      category: 'model_config',
      type: 'select',
      currentValue: 'off',
      options: [
        { value: 'off', name: 'Off' },
        { value: 'on', name: 'On' },
      ],
    },
  ],
  fetchedAt: 1,
});

describe('agent run config selection', () => {
  it('maps the semantic selection onto Codex option ids', () => {
    expect(
      resolveAgentRunConfigSelection(
        {
          modelId: 'gpt-5.4-mini',
          reasoningEffort: 'high',
          fastMode: true,
          planMode: true,
        },
        codexCapability()
      )
    ).toEqual({
      modelId: 'gpt-5.4-mini',
      configOptionValues: {
        reasoning_effort: 'high',
        'fast-mode': true,
        collaboration_mode: 'plan',
      },
      // This agent published no per-model breakdown, and the selection switches
      // away from the probed model, so effort/fast cannot be checked offline.
      validatedConfigIds: ['reasoning_effort'],
      unverifiedSelections: ['reasoningEffort=high', 'fastMode=true'],
    });
  });

  it('turns toggles off with the value shape the option declares', () => {
    expect(
      resolveAgentRunConfigSelection({ fastMode: false, planMode: false }, codexCapability())
    ).toEqual({
      configOptionValues: { 'fast-mode': false, collaboration_mode: 'default' },
    });
  });

  it.each([false, true])('dispatches Core plan_mode=%s without changing permissions', (enabled) => {
    const capability = codexCapability();
    capability.configOptions = [{ ...createPlanModeConfigOption(false), options: [] }];
    expect(summarizeAgentRunConfigCapabilities(capability).planMode).toBe(true);
    expect(resolveAgentRunConfigSelection({ planMode: enabled }, capability)).toEqual({
      configOptionValues: { plan_mode: enabled },
    });
  });

  it('prefers Core planning when both generations are advertised', () => {
    const capability = codexCapability();
    capability.configOptions?.push({ ...createPlanModeConfigOption(false), options: [] });
    expect(resolveAgentRunConfigSelection({ planMode: true }, capability)).toEqual({
      configOptionValues: { plan_mode: true },
    });
  });

  it('rejects unknown plan option identities', () => {
    const other = codexCapability();
    other.configOptions = other.configOptions?.map((option) =>
      option.id === 'collaboration_mode'
        ? {
            ...option,
            id: 'plan-mode',
            category: 'plan-mode',
            currentValue: 'off',
            options: [
              { value: 'off', name: 'Off' },
              { value: 'on', name: 'On' },
            ],
          }
        : option
    );
    expect(() => resolveAgentRunConfigSelection({ planMode: true }, other)).toThrow(
      'does not offer a plan mode'
    );
  });

  it('selects the plan permission mode for agents without a plan toggle', () => {
    expect(
      resolveAgentRunConfigSelection(
        { reasoningEffort: 'high', fastMode: true, planMode: true },
        claudeCapability()
      )
    ).toEqual({
      modeId: 'plan',
      configOptionValues: { effort: 'high', fast: 'on' },
    });
  });

  it('leaves the mode alone when a mode-based plan agent is asked not to plan', () => {
    expect(resolveAgentRunConfigSelection({ planMode: false }, claudeCapability())).toEqual({});
  });

  it('rejects controls the agent does not offer instead of running with other settings', () => {
    const capability: AcpCapabilityCacheEntry = {
      ...codexCapability(),
      configOptions: [],
    };
    expect(() => resolveAgentRunConfigSelection({ reasoningEffort: 'high' }, capability)).toThrow(
      /does not offer a reasoning effort option/
    );
    expect(() => resolveAgentRunConfigSelection({ fastMode: true }, capability)).toThrow(
      /does not offer a fast mode option/
    );
    expect(() => resolveAgentRunConfigSelection({ planMode: true }, capability)).toThrow(
      /does not offer a plan mode/
    );
  });

  it('refuses to select anything when the agent has reported no capabilities', () => {
    expect(() => resolveAgentRunConfigSelection({ modelId: 'gpt-5.4-mini' }, undefined)).toThrow(
      /ACP capabilities are unavailable/
    );
    expect(resolveAgentRunConfigSelection({}, undefined)).toEqual({});
    expect(resolveAgentRunConfigSelection(undefined, codexCapability())).toEqual({});
  });

  it('reports effort per model when the agent published the breakdown', () => {
    const summary = summarizeAgentRunConfigCapabilities({
      ...codexCapability(),
      modelReasoningEfforts: {
        'gpt-5.6-sol': ['low', 'medium', 'high', 'xhigh'],
        'gpt-5.4-mini': ['low', 'medium'],
      },
    });

    expect(summary.models).toEqual([
      {
        id: 'gpt-5.6-sol',
        name: 'GPT-5.6-Sol',
        reasoningEffortValues: ['low', 'medium', 'high', 'xhigh'],
      },
      { id: 'gpt-5.4-mini', name: 'GPT-5.4-Mini', reasoningEffortValues: ['low', 'medium'] },
    ]);
    // The flat list still describes only the probed model.
    expect(summary.measuredForModelId).toBe('gpt-5.6-sol');
  });

  it('validates effort against the model being selected, not the probed one', () => {
    const capability: AcpCapabilityCacheEntry = {
      ...codexCapability(),
      modelReasoningEfforts: {
        'gpt-5.6-sol': ['low', 'medium', 'high', 'xhigh'],
        'gpt-5.4-mini': ['low', 'medium'],
      },
    };

    // `xhigh` is absent from the probed model's snapshot options but valid for
    // the model being selected: it must be accepted and marked pre-validated so
    // the caller's snapshot check does not reject it.
    expect(
      resolveAgentRunConfigSelection(
        { modelId: 'gpt-5.6-sol', reasoningEffort: 'xhigh' },
        capability
      )
    ).toEqual({
      modelId: 'gpt-5.6-sol',
      configOptionValues: { reasoning_effort: 'xhigh' },
      validatedConfigIds: ['reasoning_effort'],
    });

    // Valid for the probed model, unsupported by the target model.
    expect(() =>
      resolveAgentRunConfigSelection(
        { modelId: 'gpt-5.4-mini', reasoningEffort: 'high' },
        capability
      )
    ).toThrow(/Invalid reasoning effort for model gpt-5\.4-mini.*Allowed values: low, medium/s);
  });

  it('flags selections it cannot verify offline instead of pretending they hold', () => {
    // No per-model breakdown: a model switch makes effort and fast unverifiable.
    const resolved = resolveAgentRunConfigSelection(
      { modelId: 'gpt-5.4-mini', reasoningEffort: 'high', fastMode: true },
      codexCapability()
    );

    expect(resolved.unverifiedSelections).toEqual(['reasoningEffort=high', 'fastMode=true']);
    expect(resolved.configOptionValues).toEqual({
      reasoning_effort: 'high',
      'fast-mode': true,
    });

    // Staying on the probed model keeps the snapshot authoritative.
    expect(
      resolveAgentRunConfigSelection({ reasoningEffort: 'high', fastMode: true }, codexCapability())
        .unverifiedSelections
    ).toBeUndefined();
  });

  it('recovers the per-model effort breakdown from a legacy model[effort] list', () => {
    expect(
      deriveModelReasoningEffortsFromLegacyModelIds([
        'gpt-5.6-sol[low]',
        'gpt-5.6-sol[high]',
        'gpt-5.6-sol[high]',
        'gpt-5.4-mini[low]',
      ])
    ).toEqual({
      'gpt-5.6-sol': ['low', 'high'],
      'gpt-5.4-mini': ['low'],
    });
    expect(deriveModelReasoningEffortsFromLegacyModelIds(['opus', 'sonnet'])).toBeUndefined();
    expect(deriveModelReasoningEffortsFromLegacyModelIds([])).toBeUndefined();
  });

  it('falls back to legacy modes/models when the agent reports no config options', () => {
    const legacy: AcpCapabilityCacheEntry = {
      cliType: 'builtin',
      agentType: 'kimi',
      modes: [
        { id: 'default', name: 'Default' },
        { id: 'plan', name: 'Plan' },
      ],
      models: [{ modelId: 'k2', name: 'Kimi K2' }],
      fetchedAt: 1,
    };
    expect(summarizeAgentRunConfigCapabilities(legacy)).toEqual({
      modes: legacy.modes,
      configOptions: [],
      models: [{ id: 'k2', name: 'Kimi K2' }],
      reasoningEffortValues: [],
      fastMode: false,
      planMode: true,
    });
    expect(resolveAgentRunConfigSelection({ planMode: true }, legacy)).toEqual({ modeId: 'plan' });
  });

  it('discovers all advertised option ids without categories or current values', () => {
    const summary = summarizeAgentRunConfigCapabilities({
      modes: [{ id: 'default', name: 'Agent' }],
      models: [],
      configOptions: [
        {
          id: 'permission_mode',
          name: 'Permission',
          type: 'select',
          currentValue: 'ask',
          options: [
            { value: 'ask', name: 'Ask' },
            { value: 'always-approve', name: 'Always approve' },
          ],
        },
        { id: 'custom_toggle', name: 'Custom', type: 'boolean', currentValue: true, options: [] },
        {
          id: 'interaction',
          name: 'Interaction',
          category: 'mode',
          type: 'select',
          currentValue: 'default',
          options: [{ value: 'plan', name: 'Plan' }],
        },
      ],
    });
    expect(summary.modes).toEqual([
      { id: 'default', name: 'Agent' },
      { id: 'plan', name: 'Plan' },
    ]);
    expect(summary.configOptions).toEqual([
      {
        id: 'permission_mode',
        name: 'Permission',
        type: 'select',
        options: [
          { value: 'ask', name: 'Ask' },
          { value: 'always-approve', name: 'Always approve' },
        ],
      },
      { id: 'custom_toggle', name: 'Custom', type: 'boolean', options: [] },
      {
        id: 'interaction',
        name: 'Interaction',
        category: 'mode',
        type: 'select',
        options: [{ value: 'plan', name: 'Plan' }],
      },
    ]);
  });
});

describe('MCP run config against declared per-model controls', () => {
  // A Claude probe that ran on model-a: no effort option, no Fast option.
  const probedClaudeCapability = (): AcpCapabilityCacheEntry => ({
    cliType: 'builtin',
    agentType: 'claude',
    modes: [],
    models: [
      { modelId: 'model-a', name: 'A' },
      { modelId: 'model-b', name: 'B' },
    ],
    configOptions: [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'model-a',
        options: [
          { value: 'model-a', name: 'A' },
          { value: 'model-b', name: 'B' },
        ],
      },
    ],
    declaredModelControls: {
      'model-a': { fastMode: false },
      'model-b': { effortValues: ['low', 'high'], fastMode: true },
    },
    fetchedAt: 1,
  });

  it("maps effort and Fast onto the adapter's own ids for the target model", () => {
    const resolution = resolveAgentRunConfigSelection(
      { modelId: 'model-b', reasoningEffort: 'default', fastMode: true },
      probedClaudeCapability()
    );
    expect(resolution.configOptionValues).toEqual({ effort: 'default', fast: true });
    expect(resolution.validatedConfigIds).toEqual(expect.arrayContaining(['effort', 'fast']));
    expect(summarizeAgentRunConfigCapabilities(probedClaudeCapability()).models).toEqual([
      { id: 'model-a', name: 'A', reasoningEffortValues: [] },
      { id: 'model-b', name: 'B', reasoningEffortValues: ['default', 'low', 'high'] },
    ]);
  });

  it('rejects what the target model declares it does not have', () => {
    expect(() =>
      resolveAgentRunConfigSelection(
        { modelId: 'model-a', reasoningEffort: 'low' },
        probedClaudeCapability()
      )
    ).toThrow(/does not offer a reasoning effort/);
    expect(() =>
      resolveAgentRunConfigSelection(
        { modelId: 'model-a', fastMode: true },
        probedClaudeCapability()
      )
    ).toThrow(/does not offer fast mode/);
    expect(
      resolveAgentRunConfigSelection(
        { modelId: 'model-a', fastMode: false },
        probedClaudeCapability()
      ).configOptionValues
    ).toBeUndefined();
  });
});

describe('observed per-model option lists', () => {
  const thoughtLevel = (values: string[], currentValue = values[0] ?? '') => ({
    id: 'thought_level',
    name: 'Thinking',
    category: 'thought_level',
    type: 'select' as const,
    currentValue,
    options: values.map((value) => ({ value, name: value })),
  });
  const modelSelect = (currentValue: string) => ({
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select' as const,
    currentValue,
    options: ['swe-2-high', 'fusion', 'adaptive'].map((value) => ({ value, name: value })),
  });
  const fast = {
    id: 'fast',
    name: 'Fast',
    type: 'boolean' as const,
    currentValue: false,
    options: [],
  };
  // Probed on swe-2-high (medium/high/max), as in LodyAI/Lody#1215.
  const capability: AcpCapabilityCacheEntry = {
    cliType: 'builtin',
    agentType: 'devin',
    modes: [],
    models: [],
    fetchedAt: 1,
    configOptions: [modelSelect('swe-2-high'), thoughtLevel(['medium', 'high', 'max'])],
    observedModelConfigOptions: {
      fusion: [thoughtLevel(['low', 'medium', 'high', 'xhigh', 'max']), fast],
      adaptive: [],
    },
  };

  it('composes the target model’s own options and keeps the snapshot’s model selector', () => {
    expect(
      resolveAcpConfigOptionsForModel(
        capability.configOptions,
        capability.observedModelConfigOptions,
        'fusion'
      )
    ).toEqual({
      source: 'observed',
      configOptions: [
        modelSelect('swe-2-high'),
        thoughtLevel(['low', 'medium', 'high', 'xhigh', 'max']),
        fast,
      ],
    });
    expect(
      resolveAcpConfigOptionsForModel(
        capability.configOptions,
        capability.observedModelConfigOptions,
        'swe-2-high'
      ).source
    ).toBe('snapshot');
    expect(resolveAcpConfigOptionsForModel(capability.configOptions, {}, 'fusion')).toEqual({
      source: 'borrowed',
      configOptions: capability.configOptions,
    });
  });

  it('validates effort and Fast against the target model’s observed list', () => {
    expect(
      resolveAgentRunConfigSelection(
        { modelId: 'fusion', reasoningEffort: 'low', fastMode: true },
        capability
      )
    ).toEqual({
      modelId: 'fusion',
      configOptionValues: { thought_level: 'low', fast: true },
      validatedConfigIds: ['thought_level', 'fast'],
    });
    expect(() =>
      resolveAgentRunConfigSelection({ modelId: 'fusion', reasoningEffort: 'ultra' }, capability)
    ).toThrow('Invalid reasoning effort for model fusion: ultra.');
    // The agent reported no effort and no Fast for this model.
    expect(() =>
      resolveAgentRunConfigSelection({ modelId: 'adaptive', reasoningEffort: 'low' }, capability)
    ).toThrow('Model adaptive does not offer a reasoning effort option.');
    expect(() =>
      resolveAgentRunConfigSelection({ modelId: 'adaptive', fastMode: true }, capability)
    ).toThrow('Model adaptive does not offer fast mode.');
  });

  it('lists each observed model’s effort values for discovery', () => {
    expect(summarizeAgentRunConfigCapabilities(capability).models).toEqual([
      { id: 'swe-2-high', name: 'swe-2-high' },
      {
        id: 'fusion',
        name: 'fusion',
        reasoningEffortValues: ['low', 'medium', 'high', 'xhigh', 'max'],
      },
      { id: 'adaptive', name: 'adaptive', reasoningEffortValues: [] },
    ]);
  });
});

describe('builtin agent static contracts', () => {
  it('waits for a live probe before advertising DeepSeek or Bub endpoint-dependent options', () => {
    const deepseek = getStaticBuiltinAcpCapabilities('builtin', 'deepseek');
    expect(deepseek?.models).toEqual([]);
    expect(deepseek?.configOptions.map((option) => option.id)).toEqual([
      'plan_mode',
      'mode',
      'agent_preset',
    ]);
    expect(getStaticBuiltinAcpCapabilities('builtin', 'bub')).toBeUndefined();
    expect(getBuiltinDefaultModeId('builtin', 'bub')).toBeUndefined();
  });

  it('accepts Sorbet into the verification queue without treating it as a managed runtime', () => {
    expect(isBuiltinAgentType('sorbet')).toBe(true);
    expect(isManagedBuiltinAgentType('sorbet')).toBe(false);
    expect(supportsBuiltinProviderSetup('sorbet')).toBe(true);
    expect(supportsBuiltinProviderSetup('unknown')).toBe(false);
  });

  it('maps Grok and Kimi builtins to managed runtimes, approval faces, defaults, and override invalidation', () => {
    expect(isBuiltinAgentType('grok')).toBe(true);
    expect(getManagedBuiltinRuntimeByAgentType('grok')).toEqual({
      runtimeName: 'grok-build',
      agentType: 'grok',
      displayName: 'Grok',
      pathKey: 'grokPath',
    });
    expect(getManagedBuiltinRuntimeByRuntimeName('grok-build')?.agentType).toBe('grok');
    expect(classifyPermissionModeFace('always-approve')).toEqual({
      kind: 'full-access',
      tone: 'warning',
      render: 'icon',
    });
    expect(hasBuiltinRuntimeOverrideValues({ grokPath: ' /opt/grok ' })).toBe(true);
    expect(
      getStaticBuiltinAcpCapabilities('builtin', 'grok', { grokPath: '/opt/grok' })
    ).toBeUndefined();

    expect(isBuiltinAgentType('kimi')).toBe(true);
    expect(getManagedBuiltinRuntimeByAgentType('kimi')?.runtimeName).toBe('kimi-code');
    expect(getManagedBuiltinRuntimeByRuntimeName('kimi-code')?.agentType).toBe('kimi');
    expect(getStaticBuiltinAcpCapabilities('builtin', 'kimi')?.models).toEqual([]);
    expect(classifyPermissionModeFace('yolo')).toEqual({
      kind: 'full-access',
      tone: 'warning',
      render: 'icon',
    });
    expect(getBuiltinDefaultModeId('builtin', 'codex')).toBe('agent-auto-review');
    expect(getBuiltinDefaultModeId('builtin', 'claude')).toBe('auto');
    expect(getBuiltinDefaultModeId('builtin', 'kimi')).toBe('auto');
    expect(getBuiltinDefaultModeId('registry', 'codex')).toBeUndefined();
    expect(getBuiltinDefaultModeId('builtin', 'other')).toBeUndefined();
    expect(hasBuiltinRuntimeOverrideValues({ kimiPath: ' /opt/kimi ' })).toBe(true);
    expect(
      getStaticBuiltinAcpCapabilities('builtin', 'kimi', { kimiPath: '/opt/kimi' })
    ).toBeUndefined();
  });

  it('keeps static Claude model labels free of hardcoded versions', () => {
    const capability = getStaticBuiltinAcpCapabilities('builtin', 'claude');
    const modelOptions =
      capability?.configOptions.find((option) => option.id === 'model')?.options ?? [];
    const texts = [
      ...(capability?.models ?? []).flatMap((model) => [model.name, model.description ?? '']),
      ...modelOptions.flatMap((option) => [option.name, option.description ?? '']),
    ];
    expect(capability?.models.length).toBeGreaterThan(0);
    expect(modelOptions.length).toBeGreaterThan(0);
    expect(
      texts.filter(
        (text) => /\d+\.\d+/.test(text) || /\b(?:Opus|Sonnet|Haiku|Fable)\s+\d+\b/i.test(text)
      )
    ).toEqual([]);
  });
});

describe('multi-tier speed options', () => {
  const capability = {
    cliType: 'builtin' as const,
    agentType: 'codex',
    modes: [{ id: 'agent', name: 'Agent' }],
    models: [
      { modelId: 'gpt-6.2-sol', name: '6.2 Sol' },
      { modelId: 'gpt-6.2-astra', name: '6.2 Astra' },
      { modelId: 'slow-model', name: 'Slow' },
    ],
    configOptions: [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select' as const,
        currentValue: 'gpt-6.2-sol',
        options: [
          { value: 'gpt-6.2-sol', name: '6.2 Sol' },
          { value: 'gpt-6.2-astra', name: '6.2 Astra' },
          { value: 'slow-model', name: 'Slow' },
        ],
      },
      {
        id: 'fast-mode',
        name: 'Speed',
        category: 'model_config',
        type: 'select' as const,
        currentValue: 'off',
        options: [
          { value: 'off', name: 'Standard' },
          { value: 'fast', name: 'Fast' },
          { value: 'ultrafast', name: 'Ultrafast' },
        ],
      },
    ],
    declaredModelControls: {
      'gpt-6.2-sol': { fastMode: true, speedTiers: ['fast', 'ultrafast'] },
      'gpt-6.2-astra': { fastMode: true },
      'slow-model': { fastMode: false },
    },
  };

  it('maps semantic fastMode boolean onto a multi-tier speed select', () => {
    expect(
      resolveAgentRunConfigSelection({ modelId: 'gpt-6.2-sol', fastMode: true }, capability)
        .configOptionValues
    ).toEqual({ 'fast-mode': 'fast' });
    expect(
      resolveAgentRunConfigSelection({ modelId: 'gpt-6.2-sol', fastMode: false }, capability)
        .configOptionValues
    ).toEqual({ 'fast-mode': 'off' });
    expect(() =>
      resolveAgentRunConfigSelection({ modelId: 'slow-model', fastMode: true }, capability)
    ).toThrow('Model slow-model does not offer fast mode.');
  });

  it('maps normal, fast, and ultrafast speedTier selections and validates per model', () => {
    expect(
      resolveAgentRunConfigSelection({ modelId: 'gpt-6.2-sol', speedTier: 'ultrafast' }, capability)
    ).toEqual({
      modelId: 'gpt-6.2-sol',
      configOptionValues: { 'fast-mode': 'ultrafast' },
      validatedConfigIds: ['fast-mode'],
    });
    expect(
      resolveAgentRunConfigSelection({ modelId: 'gpt-6.2-sol', speedTier: 'normal' }, capability)
        .configOptionValues
    ).toEqual({ 'fast-mode': 'off' });
    expect(() =>
      resolveAgentRunConfigSelection(
        { modelId: 'gpt-6.2-astra', speedTier: 'ultrafast' },
        capability
      )
    ).toThrow(
      'Model gpt-6.2-astra does not offer speed tier ultrafast. Allowed values: normal, fast.'
    );
    expect(() =>
      resolveAgentRunConfigSelection({ modelId: 'slow-model', speedTier: 'fast' }, capability)
    ).toThrow('Model slow-model does not offer fast speed tier.');
    expect(() =>
      resolveAgentRunConfigSelection(
        { modelId: 'gpt-6.2-sol', fastMode: false, speedTier: 'ultrafast' },
        capability
      )
    ).toThrow(/Conflicting fastMode/);
    expect(() =>
      resolveAgentRunConfigSelection({ modelId: 'gpt-6.2-sol', speedTier: 'warp' }, capability)
    ).toThrow(/Invalid speed tier: warp/);

    const summary = summarizeAgentRunConfigCapabilities(capability);
    expect(summary.speedTiers).toEqual(['fast', 'ultrafast']);
    expect(summary.models).toEqual([
      { id: 'gpt-6.2-sol', name: '6.2 Sol', speedTiers: ['fast', 'ultrafast'] },
      { id: 'gpt-6.2-astra', name: '6.2 Astra', speedTiers: ['fast'] },
      { id: 'slow-model', name: 'Slow', speedTiers: [] },
    ]);
  });
});

describe('Lody Agent (sorbet) run config & author display helpers', () => {
  it('maps semantic planMode onto behavior:plan select options and preserves model descriptions', () => {
    const capability: AcpCapabilityCacheEntry = {
      cliType: 'builtin',
      agentType: 'sorbet',
      modes: [],
      models: [],
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'xiaomi/mimo-v2.6-flash',
          options: [
            {
              value: 'xiaomi/mimo-v2.6-flash',
              name: 'xiaomi/mimo-v2.6-flash',
              description: 'MiMo-V2.6-Flash Free',
            },
          ],
        },
        {
          id: 'behavior:plan',
          name: 'Plan mode',
          type: 'select',
          currentValue: 'off',
          options: [
            { value: 'off', name: 'Off' },
            { value: 'on', name: 'On' },
          ],
        },
      ],
      fetchedAt: 1,
    };

    const summary = summarizeAgentRunConfigCapabilities(capability);
    expect(summary.planMode).toBe(true);
    expect(summary.models).toEqual([
      {
        id: 'xiaomi/mimo-v2.6-flash',
        name: 'xiaomi/mimo-v2.6-flash',
        description: 'MiMo-V2.6-Flash Free',
      },
    ]);
    expect(resolveAgentRunConfigSelection({ planMode: true }, capability)).toEqual({
      configOptionValues: { 'behavior:plan': 'on' },
    });
    expect(resolveAgentRunConfigSelection({ planMode: false }, capability)).toEqual({
      configOptionValues: { 'behavior:plan': 'off' },
    });
  });

  it('strips custom provider UUID prefixes and decodes %2F in message author model display names', () => {
    expect(
      formatAgentAuthorModelDisplayName({
        id: 'e6a9c4b0-1234-4abc-8def-0123456789ab/openai%2Fgpt-5.4-mini',
        name: 'e6a9c4b0-1234-4abc-8def-0123456789ab/openai%2Fgpt-5.4-mini',
      })
    ).toBe('openai/gpt-5.4-mini');
    expect(
      formatAgentAuthorModelDisplayName({
        id: 'anthropic/claude-sonnet-4-6',
        name: 'Claude Sonnet 4.6',
      })
    ).toBe('Claude Sonnet 4.6');
  });
});
