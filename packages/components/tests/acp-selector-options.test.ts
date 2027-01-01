import { describe, expect, it } from 'vitest';
import { orderAcpConfigOptionSelectors } from '../src/lib/acp-selector-order';
import {
  localizeAcpConfigOptionSelectors,
  localizeAcpSelectorOptions,
} from '../src/lib/acp-selector-i18n';
import { createTestI18n } from './test-i18n';
import {
  ACP_CAPABILITY_CACHE_VERSION,
  type AcpConfigOptionSummary,
  type AgentConfigId,
  type MachineViewMeta,
} from '@lody/shared';
import {
  buildAcpSelectorOptions,
  buildAllConfigOptionSelectors,
  resolveConfigOptionValue,
  resolvePlanModeSelectorEnabled,
  togglePlanModeSelectorValue,
  withPreservedUnlistedModelOptions,
  type AcpConfigOptionSelector,
} from '../src/components/shared/acp-selector-options';
import {
  isDerivedSorbetProviderId,
  sorbetBaseProviderId,
  sorbetProviderTint,
} from '../src/components/settings/sorbet-provider-icon';

const agentConfigId = 'config-1' as AgentConfigId;

const machineWithCapabilities = (acpCapabilities: MachineViewMeta['acpCapabilities']) =>
  ({ acpCapabilities }) as Pick<MachineViewMeta, 'acpCapabilities'>;

const codexMachineWithConfigOptions = (configOptions: AcpConfigOptionSummary[]) =>
  machineWithCapabilities({
    [agentConfigId]: {
      cliType: 'builtin',
      agentType: 'codex',
      cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
      provenance: 'runtime',
      modes: [],
      models: [],
      configOptions,
      fetchedAt: 1,
    },
  });

const codexModelAndReasoningOptions = (
  currentValue: string,
  reasoningOptions: Array<{ value: string; name: string; description?: string }>
): AcpConfigOptionSummary[] => [
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: 'gpt-5.6-sol',
    options: [
      { value: 'gpt-6-astra', name: 'GPT-6 Astra' },
      { value: 'gpt-6-sol', name: 'GPT-6 Sol' },
      { value: 'gpt-6-luna', name: 'GPT-6 Luna' },
      { value: 'gpt-5.6-sol', name: 'GPT-5.6 Sol' },
      { value: 'gpt-5.6-terra', name: 'GPT-5.6 Terra' },
      { value: 'gpt-5.6-luna', name: 'GPT-5.6 Luna' },
      { value: 'gpt-5.6-other', name: 'GPT-5.6 Other' },
    ],
  },
  {
    id: 'reasoning_effort',
    name: 'Reasoning effort',
    category: 'thought_level',
    type: 'select',
    currentValue,
    options: reasoningOptions,
  },
];

/**
 * A runtime-probed builtin Grok cache entry: the model option and flat
 * thought-level list measured at probe time, plus the per-model ladder map
 * the adapter publishes.
 */
const grokMachineWithLadderProbe = ({
  currentModelId,
  models,
  currentEffort,
  effortOptions,
  modelReasoningEfforts,
}: {
  currentModelId: string;
  models: Array<{ modelId: string; name: string }>;
  currentEffort: string;
  effortOptions: Array<{ value: string; name: string }>;
  modelReasoningEfforts: Record<string, string[]>;
}) =>
  machineWithCapabilities({
    [agentConfigId]: {
      cliType: 'builtin',
      agentType: 'grok',
      cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
      provenance: 'runtime',
      modes: [],
      models: [],
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: currentModelId,
          options: models.map((model) => ({ value: model.modelId, name: model.name })),
        },
        {
          id: 'reasoning_effort',
          name: 'Reasoning Effort',
          category: 'thought_level',
          type: 'select',
          currentValue: currentEffort,
          options: effortOptions,
        },
      ],
      modelReasoningEfforts,
      fetchedAt: 1,
    },
  });

describe('declared per-model controls', () => {
  // The probe ran on gpt-5.6-sol: its snapshot has no Fast option and a short
  // effort list. The adapter's declaration covers the other models.
  const machine = machineWithCapabilities({
    [agentConfigId]: {
      cliType: 'builtin',
      agentType: 'codex',
      cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
      provenance: 'runtime',
      modes: [],
      models: [],
      configOptions: codexModelAndReasoningOptions('high', [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
      ]),
      declaredModelControls: {
        'gpt-6-luna': { effortValues: ['low', 'medium'], fastMode: true },
        'gpt-5.6-sol': { effortValues: ['low', 'high'], fastMode: false },
      },
      fetchedAt: 1,
    },
  });
  const selectorsFor = (selectedModelId: string) =>
    buildAcpSelectorOptions({
      configId: agentConfigId,
      cliType: 'builtin',
      agentType: 'codex',
      selectedModelId,
      machine,
    }).configOptionSelectors;
  const effortValues = (selectors: AcpConfigOptionSelector[]) =>
    selectors
      .find((selector) => selector.configId === 'reasoning_effort')
      ?.options.map((option) => option.value);
  const hasFast = (selectors: AcpConfigOptionSelector[]) =>
    selectors.some((selector) => selector.configId === 'fast-mode');

  it("shows the selected model's own effort levels and Fast toggle", () => {
    expect(effortValues(selectorsFor('gpt-6-luna'))).toEqual(['low', 'medium']);
    expect(hasFast(selectorsFor('gpt-6-luna'))).toBe(true);

    expect(effortValues(selectorsFor('gpt-5.6-sol'))).toEqual(['low', 'high']);
    expect(hasFast(selectorsFor('gpt-5.6-sol'))).toBe(false);
  });

  it('adds the built-in effort control when the probed model had none', () => {
    const probedWithoutEffort = (agentType: string) =>
      machineWithCapabilities({
        [agentConfigId]: {
          cliType: 'builtin',
          agentType,
          cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
          provenance: 'runtime',
          modes: [],
          models: [],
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
            'model-a': { effortValues: [] },
            'model-b': { effortValues: ['low', 'medium', 'high'] },
          },
          fetchedAt: 1,
        },
      });
    const effortFor = (agentType: string, selectedModelId: string) =>
      buildAcpSelectorOptions({
        configId: agentConfigId,
        cliType: 'builtin',
        agentType,
        selectedModelId,
        machine: probedWithoutEffort(agentType),
      }).configOptionSelectors.find((selector) => selector.category === 'thought_level');

    expect(effortFor('codex', 'model-b')).toMatchObject({
      configId: 'reasoning_effort',
      currentValue: 'medium',
    });
    // Claude's control carries its provider default and starts on it.
    expect(effortFor('claude', 'model-b')).toMatchObject({
      configId: 'effort',
      currentValue: 'default',
    });
    expect(effortFor('claude', 'model-b')?.options.map((option) => option.value)).toEqual([
      'default',
      'low',
      'medium',
      'high',
    ]);
    // Declared without effort: no control, rather than a guessed one.
    expect(effortFor('codex', 'model-a')).toBeUndefined();
  });
});

describe('buildAcpSelectorOptions', () => {
  it('does not reuse registry Pi models after a same-ID builtin migration', () => {
    const options = buildAcpSelectorOptions({
      configId: agentConfigId,
      cliType: 'builtin',
      agentType: 'pi',
      machine: machineWithCapabilities({
        [agentConfigId]: {
          cliType: 'registry',
          agentType: 'pi-acp',
          cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
          provenance: 'runtime',
          modes: [],
          models: [{ modelId: 'old-pi-model' }],
          configOptions: [],
          fetchedAt: 1,
        },
      }),
    });
    expect(options.capabilityAuthority).toBe('unavailable');
    expect(options.modelOptions).toEqual([]);
  });
  it('uses GPT-6 from an older daemon probe instead of the builtin fallback', () => {
    const options = buildAcpSelectorOptions({
      configId: agentConfigId,
      cliType: 'builtin',
      agentType: 'codex',
      machine: machineWithCapabilities({
        [agentConfigId]: {
          cliType: 'builtin',
          agentType: 'codex',
          cacheVersion: ACP_CAPABILITY_CACHE_VERSION - 1,
          provenance: 'runtime',
          modes: [],
          models: [],
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: 'gpt-5.6-sol',
              options: [
                { value: 'gpt-6-astra', name: 'GPT-6 Astra' },
                { value: 'gpt-5.6-sol', name: 'GPT-5.6 Sol' },
              ],
            },
          ],
          fetchedAt: 1,
        },
      }),
    });

    expect(options.capabilityAuthority).toBe('authoritative');
    expect(options.modelOptions.map((option) => option.value)).toEqual([
      'gpt-6-astra',
      'gpt-5.6-sol',
    ]);
  });

  it('synthesizes registry model selectors when a stale cache stores empty config options', () => {
    const options = buildAcpSelectorOptions({
      configId: agentConfigId,
      cliType: 'registry',
      agentType: 'grok',
      machine: machineWithCapabilities({
        [agentConfigId]: {
          cliType: 'registry',
          agentType: 'grok',
          cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
          provenance: 'runtime',
          modes: [],
          models: [
            { modelId: 'grok-4.5', name: 'Grok 4.5' },
            { modelId: 'grok-code-fast-1', name: 'Grok Code Fast 1' },
          ],
          configOptions: [],
          fetchedAt: 1,
        },
      }),
    });

    const modelSelector = options.configOptionSelectors.find(
      (selector) => selector.category === 'model'
    );
    expect(modelSelector).toMatchObject({ configId: 'model' });
    expect(modelSelector?.options.map((option) => option.value)).toEqual([
      'grok-4.5',
      'grok-code-fast-1',
    ]);
  });

  it('does not inject Lody-owned registry mode config selectors', () => {
    const options = buildAcpSelectorOptions({
      configId: agentConfigId,
      cliType: 'registry',
      agentType: 'custom-agent',
      machine: machineWithCapabilities({
        [agentConfigId]: {
          cliType: 'registry',
          agentType: 'custom-agent',
          cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
          modes: [],
          models: [],
          configOptions: [
            {
              id: 'mode',
              name: 'Mode',
              category: 'mode',
              type: 'select',
              currentValue: 'default',
              options: [
                { value: 'default', name: 'Default' },
                { value: 'planning', name: 'Planning' },
              ],
            },
          ],
          fetchedAt: 1,
        },
      }),
    });

    expect(options.modeOptions).toEqual([]);
    const modeSelector = options.configOptionSelectors.find(
      (selector) => selector.category === 'mode'
    );
    expect(modeSelector?.currentValue).toBe('default');
    expect(modeSelector?.options.map((option) => option.value)).toEqual(['default', 'planning']);
  });

  it('renders agent modes with their agent-provided names (no remapping)', () => {
    const options = buildAcpSelectorOptions({
      configId: agentConfigId,
      cliType: 'builtin',
      agentType: 'claude',
      machine: machineWithCapabilities({
        [agentConfigId]: {
          cliType: 'builtin',
          agentType: 'claude',
          cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
          modes: [],
          models: [],
          configOptions: [
            {
              id: 'mode',
              name: 'Mode',
              category: 'mode',
              type: 'select',
              currentValue: 'default',
              options: [
                { value: 'auto', name: 'Auto' },
                { value: 'default', name: 'Default' },
              ],
            },
          ],
          fetchedAt: 1,
        },
      }),
    });

    const byValue = new Map(options.modeOptions.map((option) => [option.value, option]));
    // Agent modes are passed through verbatim: no i18n remapping, so `auto` keeps
    // its own "Auto" label instead of collapsing onto a second "Default" entry.
    expect(byValue.get('auto')?.label).toBe('Auto');
    expect(byValue.get('default')?.label).toBe('Default');
    expect(options.defaultModeId).toBe('auto');
  });

  it('uses auto as the static builtin Kimi permission default', () => {
    const options = buildAcpSelectorOptions({
      configId: agentConfigId,
      cliType: 'builtin',
      agentType: 'kimi',
      machine: machineWithCapabilities({}),
    });

    expect(options.defaultModeId).toBeNull();
    expect(
      orderAcpConfigOptionSelectors(options.configOptionSelectors).permissionModeSelectors
    ).toMatchObject([{ configId: 'permission_mode', currentValue: 'auto' }]);
  });

  it('keeps legacy Codex fast and plan config options', () => {
    const options = buildAcpSelectorOptions({
      configId: agentConfigId,
      cliType: 'builtin',
      agentType: 'codex',
      machine: machineWithCapabilities({
        [agentConfigId]: {
          cliType: 'builtin',
          agentType: 'codex',
          cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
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
                { value: 'read-only', name: 'Read-only' },
                { value: 'agent', name: 'Agent' },
              ],
            },
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: 'gpt-5.5',
              options: [{ value: 'gpt-5.5', name: 'GPT-5.5' }],
            },
            {
              id: 'reasoning_effort',
              name: 'Reasoning effort',
              category: 'thought_level',
              type: 'select',
              currentValue: 'xhigh',
              options: [{ value: 'xhigh', name: 'Extra high' }],
            },
            {
              id: 'fast-mode',
              name: 'Fast mode',
              category: 'fast-mode',
              type: 'select',
              currentValue: 'off',
              options: [
                { value: 'off', name: 'Off' },
                { value: 'on', name: 'On' },
              ],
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
        },
      }),
    });

    expect(options.modeOptions.map((option) => option.value)).toEqual(['read-only', 'agent']);
    expect(options.modelOptions.map((option) => option.value)).toEqual(['gpt-5.5']);
    expect(options.configOptionSelectors.map((selector) => selector.configId)).toEqual([
      'reasoning_effort',
      'fast-mode',
      'collaboration_mode',
    ]);
    expect(options.capabilityAuthority).toBe('provisional');
    expect(options.defaultModelId).toBe('gpt-5.5');
  });

  it('distinguishes runtime probes from legacy provisional cache entries', () => {
    const configOptions: AcpConfigOptionSummary[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'gpt-5.6-sol',
        options: [{ value: 'gpt-5.6-sol', name: 'GPT-5.6 Sol' }],
      },
    ];
    const runtime = buildAcpSelectorOptions({
      configId: agentConfigId,
      cliType: 'builtin',
      agentType: 'codex',
      machine: codexMachineWithConfigOptions(configOptions),
    });
    const legacy = buildAcpSelectorOptions({
      configId: agentConfigId,
      cliType: 'builtin',
      agentType: 'codex',
      machine: machineWithCapabilities({
        [agentConfigId]: {
          cliType: 'builtin',
          agentType: 'codex',
          cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
          modes: [],
          models: [],
          configOptions,
          fetchedAt: 1,
        },
      }),
    });

    expect(runtime.capabilityAuthority).toBe('authoritative');
    expect(legacy.capabilityAuthority).toBe('provisional');
  });

  it('treats a persisted empty model select as degraded even when legacy models exist', () => {
    // The picker renders the model select directly — an empty select is a
    // broken catalog, not something the legacy `models` list can cover.
    const options = buildAcpSelectorOptions({
      configId: agentConfigId,
      cliType: 'builtin',
      agentType: 'codex',
      selectedModelId: 'gpt-5.6-sol',
      machine: machineWithCapabilities({
        [agentConfigId]: {
          cliType: 'builtin',
          agentType: 'codex',
          cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
          provenance: 'runtime',
          modes: [],
          models: [{ modelId: 'gpt-5.6-sol', name: 'GPT-5.6 Sol' }],
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: 'gpt-5.6-sol',
              options: [],
            },
          ],
          fetchedAt: 1,
        },
      }),
    });

    expect(options.capabilityAuthority).toBe('degraded');
    // Degraded authority keeps the currently selected model visible instead of
    // presenting an empty picker.
    expect(options.modelOptions.map((option) => option.value)).toEqual(['gpt-5.6-sol']);
  });

  it('keeps a provisional persisted value visible until runtime validation', () => {
    const options = buildAcpSelectorOptions({
      configId: agentConfigId,
      cliType: 'builtin',
      agentType: 'codex',
      selectedModelId: 'gpt-5.6-sol',
      machine: machineWithCapabilities({
        [agentConfigId]: {
          cliType: 'builtin',
          agentType: 'codex',
          cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
          modes: [],
          models: [],
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: 'gpt-5.5',
              options: [{ value: 'gpt-5.5', name: 'GPT-5.5' }],
            },
          ],
          fetchedAt: 1,
        },
      }),
    });

    expect(options.capabilityAuthority).toBe('provisional');
    expect(options.modelOptions.map((option) => option.value)).toEqual(['gpt-5.5', 'gpt-5.6-sol']);
  });

  it.each([
    ['legacy entries without a version', undefined],
    ['older-version entries', ACP_CAPABILITY_CACHE_VERSION - 1],
    ['newer-version entries with understood fields', ACP_CAPABILITY_CACHE_VERSION + 1],
  ])('keeps %s readable while the cache converges', (_label, cacheVersion) => {
    const options = buildAcpSelectorOptions({
      configId: agentConfigId,
      cliType: 'registry',
      agentType: 'codex',
      machine: machineWithCapabilities({
        [agentConfigId]: {
          cliType: 'registry',
          agentType: 'codex',
          cacheVersion,
          provenance: 'runtime',
          modes: [],
          models: [],
          configOptions: [
            {
              id: 'safe_mode',
              name: 'Safe Mode',
              type: 'boolean',
              currentValue: false,
              options: [],
            },
          ],
          fetchedAt: 1,
        },
      }),
    });

    expect(options.capabilityAuthority).toBe('authoritative');
    expect(options.configOptionSelectors).toEqual([
      {
        configId: 'safe_mode',
        label: 'Safe Mode',
        description: undefined,
        category: undefined,
        type: 'boolean',
        currentValue: false,
        options: [],
      },
    ]);
  });

  it('provides no mode options before registry capabilities have loaded', () => {
    const options = buildAcpSelectorOptions({
      configId: agentConfigId,
      cliType: 'registry',
      agentType: 'custom-agent',
      machine: machineWithCapabilities({}),
    });

    expect(options.modeOptions).toEqual([]);
  });

  it('prefers auto review as the default mode over the probed adapter default', () => {
    const options = buildAcpSelectorOptions({
      configId: agentConfigId,
      cliType: 'builtin',
      agentType: 'codex',
      machine: codexMachineWithConfigOptions([
        {
          id: 'mode',
          name: 'Mode',
          category: 'mode',
          type: 'select',
          currentValue: 'agent',
          options: [
            { value: 'read-only', name: 'Read-only' },
            { value: 'agent', name: 'Agent' },
            { value: 'agent-auto-review', name: 'Agent (auto review)' },
            { value: 'agent-full-access', name: 'Agent (full access)' },
          ],
        },
      ]),
    });

    expect(options.capabilityAuthority).toBe('authoritative');
    expect(options.defaultModeId).toBe('agent-auto-review');
  });

  it('falls back to the probed default mode when the adapter has no auto review mode', () => {
    const options = buildAcpSelectorOptions({
      configId: agentConfigId,
      cliType: 'builtin',
      agentType: 'codex',
      machine: codexMachineWithConfigOptions([
        {
          id: 'mode',
          name: 'Mode',
          category: 'mode',
          type: 'select',
          currentValue: 'agent',
          options: [
            { value: 'read-only', name: 'Read-only' },
            { value: 'agent', name: 'Agent' },
            { value: 'agent-full-access', name: 'Agent (full access)' },
          ],
        },
      ]),
    });

    expect(options.capabilityAuthority).toBe('authoritative');
    expect(options.defaultModeId).toBe('agent');
  });

  it.each(['codex', 'grok', 'kimi', 'deepseek'] as const)(
    'offers independent Plan before the first %s probe',
    (agentType) => {
      const options = buildAcpSelectorOptions({
        configId: agentConfigId,
        cliType: 'builtin',
        agentType,
        machine: machineWithCapabilities({}),
      });

      expect(options.capabilityAuthority).toBe('provisional');
      const ordered = orderAcpConfigOptionSelectors(options.configOptionSelectors);
      expect(ordered.planModeSelectors).toMatchObject([
        { configId: 'plan_mode', type: 'boolean', currentValue: false },
      ]);
      expect(ordered.interactionModeSelectors).toEqual([]);
      expect(options.modeOptions.some((option) => option.value === 'plan')).toBe(false);
      expect(
        ordered.permissionModeSelectors
          .flatMap((selector) => selector.options)
          .some((option) => option.value === 'plan')
      ).toBe(false);
    }
  );

  it('rebuilds the Grok thought-level ladder for the selected model, not the probed one', () => {
    /* The capability probe measured the thought-level list while a model with
       a `high`/`low`/`max` ladder was current; selecting Grok 4.6 must restore
       its own ladder instead of the probed one (LodyAI/Lody#149). */
    const grokMachineWithProbedKimiLadder = grokMachineWithLadderProbe({
      currentModelId: 'kimi-k3-256k',
      models: [
        { modelId: 'grok-4.6', name: 'Grok 4.6' },
        { modelId: 'grok-4.5', name: 'Grok 4.5' },
        { modelId: 'kimi-k3-256k', name: 'Kimi K3 256K' },
      ],
      currentEffort: 'high',
      effortOptions: [
        { value: 'high', name: 'High' },
        { value: 'low', name: 'Low' },
        { value: 'max', name: 'Max' },
      ],
      modelReasoningEfforts: {
        'grok-4.6': ['xhigh', 'high', 'medium', 'low'],
        'grok-4.5': ['high', 'medium', 'low'],
        'kimi-k3-256k': ['high', 'low', 'max'],
      },
    });

    const options46 = buildAcpSelectorOptions({
      configId: agentConfigId,
      cliType: 'builtin',
      agentType: 'grok',
      selectedModelId: 'grok-4.6',
      machine: grokMachineWithProbedKimiLadder,
    });
    const selector46 = options46.configOptionSelectors.find(
      (candidate) => candidate.configId === 'reasoning_effort'
    );
    expect(selector46?.options).toEqual([
      { value: 'xhigh', label: 'X-High', description: undefined },
      { value: 'high', label: 'High', description: undefined },
      { value: 'medium', label: 'Medium', description: undefined },
      { value: 'low', label: 'Low', description: undefined },
    ]);
    expect(selector46?.currentValue).toBe('high');

    const options45 = buildAcpSelectorOptions({
      configId: agentConfigId,
      cliType: 'builtin',
      agentType: 'grok',
      selectedModelId: 'grok-4.5',
      machine: grokMachineWithProbedKimiLadder,
    });
    expect(
      options45.configOptionSelectors
        .find((candidate) => candidate.configId === 'reasoning_effort')
        ?.options.map((option) => option.value)
    ).toEqual(['high', 'medium', 'low']);
  });

  it('hides the thought-level selector when modelReasoningEfforts explicitly maps the selected model to []', () => {
    const machine = grokMachineWithLadderProbe({
      currentModelId: 'grok-4.6',
      models: [
        { modelId: 'grok-4.6', name: 'Grok 4.6' },
        { modelId: 'grok-code-fast-1', name: 'Grok Code Fast 1' },
        { modelId: 'grok-unlisted', name: 'Grok Unlisted' },
      ],
      currentEffort: 'high',
      effortOptions: [
        { value: 'high', name: 'High' },
        { value: 'low', name: 'Low' },
      ],
      modelReasoningEfforts: {
        'grok-4.6': ['high', 'low'],
        'grok-code-fast-1': [],
      },
    });

    const withoutEffort = buildAcpSelectorOptions({
      configId: agentConfigId,
      cliType: 'builtin',
      agentType: 'grok',
      selectedModelId: 'grok-code-fast-1',
      machine,
    });
    expect(
      withoutEffort.configOptionSelectors.find(
        (candidate) => candidate.configId === 'reasoning_effort'
      )
    ).toBeUndefined();

    const unlisted = buildAcpSelectorOptions({
      configId: agentConfigId,
      cliType: 'builtin',
      agentType: 'grok',
      selectedModelId: 'grok-unlisted',
      machine,
    });
    expect(
      unlisted.configOptionSelectors
        .find((candidate) => candidate.configId === 'reasoning_effort')
        ?.options.map((option) => option.value)
    ).toEqual(['high', 'low']);
  });

  it('falls back to medium rather than the highest target-model tier', () => {
    /* The probed model's current effort (`max`) is invalid for Grok 4.6,
       whose ladder starts at `xhigh`: the fallback must pick the neutral
       tier instead of silently defaulting the next turn to maximum effort. */
    const options = buildAcpSelectorOptions({
      configId: agentConfigId,
      cliType: 'builtin',
      agentType: 'grok',
      selectedModelId: 'grok-4.6',
      machine: grokMachineWithLadderProbe({
        currentModelId: 'kimi-k3-256k',
        models: [
          { modelId: 'grok-4.6', name: 'Grok 4.6' },
          { modelId: 'kimi-k3-256k', name: 'Kimi K3 256K' },
        ],
        currentEffort: 'max',
        effortOptions: [
          { value: 'high', name: 'High' },
          { value: 'low', name: 'Low' },
          { value: 'max', name: 'Max' },
        ],
        modelReasoningEfforts: {
          'grok-4.6': ['xhigh', 'high', 'medium', 'low'],
        },
      }),
    });

    const selector = options.configOptionSelectors.find(
      (candidate) => candidate.configId === 'reasoning_effort'
    );
    expect(selector?.currentValue).toBe('medium');
  });

  it('does not use static or default cached builtin capabilities when a runtime override is set', () => {
    const options = buildAcpSelectorOptions({
      configId: agentConfigId,
      cliType: 'builtin',
      agentType: 'codex',
      runtimeOverrides: { codexPath: '/tmp/codex' },
      machine: machineWithCapabilities({
        [agentConfigId]: {
          cliType: 'builtin',
          agentType: 'codex',
          cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
          sourceVersion: 'builtin-codex-default',
          modes: [],
          models: [],
          configOptions: [
            {
              id: 'mode',
              name: 'Mode',
              category: 'mode',
              type: 'select',
              currentValue: 'agent',
              options: [{ value: 'agent', name: 'Agent' }],
            },
          ],
          fetchedAt: 1,
        },
      }),
    });

    expect(options.modeOptions).toEqual([]);
    expect(options.modelOptions).toEqual([]);
    expect(options.configOptionSelectors).toEqual([]);
  });

  it.each([
    {
      model: 'gpt-6-astra',
      values: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      current: 'ultra',
    },
    { model: 'gpt-6-luna', values: ['low', 'medium', 'high', 'xhigh', 'max'], current: 'medium' },
    // An undeclared model keeps the snapshot's own ladder; nothing is hard-coded.
    { model: 'gpt-5.6-other', values: ['low', 'medium', 'high', 'xhigh'], current: 'medium' },
  ])(
    'takes Codex Max/Ultra for $model from the adapter declaration only',
    ({ model, values, current }) => {
      const options = buildAcpSelectorOptions({
        configId: agentConfigId,
        cliType: 'builtin',
        agentType: 'codex',
        selectedModelId: model,
        // A previous selection the incoming model may not offer.
        configOptionValues: { reasoning_effort: 'ultra' },
        machine: machineWithCapabilities({
          [agentConfigId]: {
            cliType: 'builtin',
            agentType: 'codex',
            cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
            provenance: 'runtime',
            modes: [],
            models: [],
            configOptions: codexModelAndReasoningOptions(
              'medium',
              ['low', 'medium', 'high', 'xhigh'].map((value) => ({ value, name: value }))
            ),
            declaredModelControls: {
              'gpt-6-astra': { effortValues: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
              'gpt-6-luna': { effortValues: ['low', 'medium', 'high', 'xhigh', 'max'] },
            },
            fetchedAt: 1,
          },
        }),
      });

      const selector = options.configOptionSelectors.find(
        (candidate) => candidate.configId === 'reasoning_effort'
      );
      expect(selector?.options.map((option) => option.value)).toEqual(values);
      const resolved = selector && resolveConfigOptionValue(selector, 'ultra');
      expect(resolved).toBe(current);
    }
  );
});

describe('plan mode selector value semantics', () => {
  it.each(['codex', 'grok', 'kimi', 'deepseek'] as const)(
    'does not reintroduce static Plan when the %s runtime omits it',
    (agentType) => {
      const options = buildAcpSelectorOptions({
        cliType: 'builtin',
        agentType,
        configId: agentConfigId,
        machine: machineWithCapabilities({
          [agentConfigId]: {
            cliType: 'builtin',
            agentType,
            provenance: 'runtime',
            cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
            fetchedAt: 1,
            models: [],
            modes: [],
            configOptions: [
              {
                id: 'permission_mode',
                name: 'Permission',
                category: '_permission',
                type: 'select',
                currentValue: 'ask',
                options: [{ value: 'ask', name: 'Ask' }],
              },
            ],
          },
        }),
      });
      expect(options.capabilityAuthority).toBe('authoritative');
      expect(
        orderAcpConfigOptionSelectors(options.configOptionSelectors).planModeSelectors
      ).toEqual([]);
    }
  );

  // Older adapters and caches still use the default/plan select.
  const collaborationModeSelector: AcpConfigOptionSelector = {
    configId: 'collaboration_mode',
    label: 'Collaboration mode',
    category: 'collaboration_mode',
    type: 'select',
    currentValue: 'default',
    options: [
      { value: 'default', label: 'Default' },
      { value: 'plan', label: 'Plan' },
    ],
  };

  it('toggles to a value the selector accepts', () => {
    /* Regression: writing 'on' here is invalid for the selector, so the value
       fell back to `currentValue` and the toggle never flipped. */
    const enabled = togglePlanModeSelectorValue(collaborationModeSelector, undefined);
    expect(enabled).toBe('plan');
    expect(resolvePlanModeSelectorEnabled(collaborationModeSelector, enabled)).toBe(true);

    const disabled = togglePlanModeSelectorValue(collaborationModeSelector, enabled);
    expect(disabled).toBe('default');
    expect(resolvePlanModeSelectorEnabled(collaborationModeSelector, disabled)).toBe(false);
  });
});

describe('observed per-model option lists', () => {
  const thoughtLevel = (values: string[]): AcpConfigOptionSummary => ({
    id: 'thought_level',
    name: 'Thinking',
    category: 'thought_level',
    type: 'select',
    currentValue: values[0] ?? '',
    options: values.map((value) => ({ value, name: value })),
  });
  // Dimcode probed on mimo (LodyAI/Lody#2568): one ladder for every model.
  const machine = machineWithCapabilities({
    [agentConfigId]: {
      cliType: 'registry',
      agentType: 'dimcode',
      cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
      provenance: 'runtime',
      modes: [],
      models: [],
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'mimo',
          options: ['mimo', 'deepseek-flash', 'gemini-orchestrator', 'qwen'].map((value) => ({
            value,
            name: value,
          })),
        },
        thoughtLevel(['auto', 'none', 'low', 'medium', 'high']),
      ],
      observedModelConfigOptions: {
        'deepseek-flash': [thoughtLevel(['auto', 'low', 'high', 'max'])],
        'gemini-orchestrator': [],
      },
      fetchedAt: 1,
    },
  });
  const ladder = (model: string) => {
    const options = buildAcpSelectorOptions({
      configId: agentConfigId,
      cliType: 'registry',
      agentType: 'dimcode',
      configOptionValues: { model },
      machine,
    });
    const effort = options.configOptionSelectors.find(
      (selector) => selector.configId === 'thought_level'
    );
    return {
      values: effort?.type === 'select' ? effort.options.map((option) => option.value) : [],
      hasEffortSelector: Boolean(effort),
      source: options.modelConfigOptionsSource,
    };
  };

  it('shows the selected model’s own recorded ladder', () => {
    expect(ladder('deepseek-flash')).toEqual({
      values: ['auto', 'low', 'high', 'max'],
      hasEffortSelector: true,
      source: 'observed',
    });
    expect(ladder('mimo')).toEqual({
      values: ['auto', 'none', 'low', 'medium', 'high'],
      hasEffortSelector: true,
      source: 'snapshot',
    });
  });

  it('hides thought_level when the selected model was observed without config options', () => {
    expect(ladder('gemini-orchestrator')).toEqual({
      values: [],
      hasEffortSelector: false,
      source: 'observed',
    });
  });

  it('keeps the snapshot for an unrecorded model and says it is borrowed', () => {
    expect(ladder('qwen')).toEqual({
      values: ['auto', 'none', 'low', 'medium', 'high'],
      hasEffortSelector: true,
      source: 'borrowed',
    });
  });
});

describe('multi-tier Codex speed selector normalization and legacy boolean compatibility', () => {
  const machine = machineWithCapabilities({
    [agentConfigId]: {
      cliType: 'builtin',
      agentType: 'codex',
      cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
      provenance: 'runtime',
      modes: [],
      models: [],
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'gpt-6.2-astra',
          options: [
            { value: 'gpt-6.2-sol', name: '6.2 Sol' },
            { value: 'gpt-6.2-astra', name: '6.2 Astra' },
            { value: 'slow-model', name: 'Slow' },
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
      ],
      declaredModelControls: {
        'gpt-6.2-sol': { fastMode: true, speedTiers: ['fast', 'ultrafast'] },
        'gpt-6.2-astra': { fastMode: true },
        'slow-model': { fastMode: false },
      },
      fetchedAt: 1,
    },
  });

  const selectorsFor = (selectedModelId: string) =>
    buildAcpSelectorOptions({
      configId: agentConfigId,
      cliType: 'builtin',
      agentType: 'codex',
      selectedModelId,
      machine,
    }).configOptionSelectors;

  it('shows a Standard/Fast/Ultrafast select for multi-tier models, a boolean toggle for Fast-only, and hides speed for unsupported models', () => {
    const solOrder = orderAcpConfigOptionSelectors(selectorsFor('gpt-6.2-sol'));
    expect(solOrder.fastModeSelectors).toEqual([]);
    expect(solOrder.speedTierSelectors).toHaveLength(1);
    expect(solOrder.speedTierSelectors[0]?.options.map((opt) => opt.value)).toEqual([
      'off',
      'fast',
      'ultrafast',
    ]);

    const astraOrder = orderAcpConfigOptionSelectors(selectorsFor('gpt-6.2-astra'));
    expect(astraOrder.speedTierSelectors).toEqual([]);
    expect(astraOrder.fastModeSelectors).toHaveLength(1);
    expect(astraOrder.fastModeSelectors[0]?.type).toBe('boolean');

    const slowOrder = orderAcpConfigOptionSelectors(selectorsFor('slow-model'));
    expect(slowOrder.speedTierSelectors).toEqual([]);
    expect(slowOrder.fastModeSelectors).toEqual([]);
  });

  it('coerces legacy boolean and normal/standard speed aliases across multi-tier and Fast-only models', () => {
    const solSpeed = orderAcpConfigOptionSelectors(selectorsFor('gpt-6.2-sol'))
      .speedTierSelectors[0]!;
    expect(resolveConfigOptionValue(solSpeed, true)).toBe('fast');
    expect(resolveConfigOptionValue(solSpeed, false)).toBe('off');
    expect(resolveConfigOptionValue(solSpeed, 'normal')).toBe('off');
    expect(resolveConfigOptionValue(solSpeed, 'standard')).toBe('off');
    expect(resolveConfigOptionValue(solSpeed, 'ultrafast')).toBe('ultrafast');

    const astraFast = orderAcpConfigOptionSelectors(selectorsFor('gpt-6.2-astra'))
      .fastModeSelectors[0]!;
    expect(resolveConfigOptionValue(astraFast, 'fast')).toBe(true);
    expect(resolveConfigOptionValue(astraFast, 'off')).toBe(false);
    expect(resolveConfigOptionValue(astraFast, 'normal')).toBe(false);
    expect(resolveConfigOptionValue(astraFast, 'standard')).toBe(false);
    expect(resolveConfigOptionValue(astraFast, 'ultrafast')).toBe(false);
  });
});

describe('Lody Agent (sorbet) human model labels, effort capitalization, and behavior toggles', () => {
  it('uses human display names for Sorbet models, disambiguates cross-provider collisions, capitalizes effort, and orders behavior toggles', () => {
    const options = buildAcpSelectorOptions({
      configId: agentConfigId,
      cliType: 'builtin',
      agentType: 'sorbet',
      machine: machineWithCapabilities({
        [agentConfigId]: {
          cliType: 'builtin',
          agentType: 'sorbet',
          cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
          provenance: 'runtime',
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
                {
                  value: 'anthropic/claude-sonnet-4-6',
                  name: 'anthropic/claude-sonnet-4-6',
                  description: 'Claude Sonnet 4.6',
                },
                {
                  value: 'openrouter/anthropic%2Fclaude-sonnet-4-6',
                  name: 'openrouter/anthropic%2Fclaude-sonnet-4-6',
                  description: 'Claude Sonnet 4.6',
                },
              ],
            },
            {
              id: 'thought_level',
              name: 'Thinking',
              category: 'thought_level',
              type: 'select',
              currentValue: 'medium',
              options: [
                { value: 'low', name: 'low' },
                { value: 'medium', name: 'medium' },
                { value: 'xhigh', name: 'xhigh' },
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
            {
              id: 'behavior:prompt_suggestion',
              name: 'Prompt suggestions',
              type: 'select',
              currentValue: 'on',
              options: [
                { value: 'off', name: 'Off' },
                { value: 'on', name: 'On' },
              ],
            },
          ],
          fetchedAt: 1,
        },
      }),
    });

    expect(options.modelOptions).toEqual([
      {
        value: 'xiaomi/mimo-v2.6-flash',
        label: 'MiMo-V2.6-Flash Free',
        description: 'xiaomi/mimo-v2.6-flash',
      },
      {
        value: 'anthropic/claude-sonnet-4-6',
        label: 'Claude Sonnet 4.6 (Anthropic)',
        description: 'anthropic/claude-sonnet-4-6',
      },
      {
        value: 'openrouter/anthropic%2Fclaude-sonnet-4-6',
        label: 'Claude Sonnet 4.6 (OpenRouter)',
        description: 'openrouter/anthropic/claude-sonnet-4-6',
      },
    ]);

    const ordered = orderAcpConfigOptionSelectors(options.configOptionSelectors);
    expect(ordered.thoughtLevelSelectors[0]?.options.map((opt) => opt.label)).toEqual([
      'Low',
      'Medium',
      'X-High',
    ]);

    const planSelector = ordered.planModeSelectors[0]!;
    expect(planSelector.configId).toBe('behavior:plan');
    expect(resolvePlanModeSelectorEnabled(planSelector, undefined)).toBe(false);
    expect(togglePlanModeSelectorValue(planSelector, undefined)).toBe('on');
    expect(resolvePlanModeSelectorEnabled(planSelector, 'on')).toBe(true);
    expect(togglePlanModeSelectorValue(planSelector, 'on')).toBe('off');

    expect(ordered.toggleSelectors.map((selector) => selector.configId)).toEqual([
      'behavior:prompt_suggestion',
    ]);
  });
});

describe('localized selector labels', () => {
  // Labels resolve to their keys so assertions name the translation, not a locale's text.
  const t = createTestI18n({ keyLabels: true }).t;

  it('translates the known Claude permission modes and selector names by id', () => {
    const target = { configId: agentConfigId, cliType: 'builtin', agentType: 'claude' } as const;
    const options = localizeAcpSelectorOptions(buildAcpSelectorOptions(target), t, target);
    const auto = options.modeOptions.find((option) => option.value === 'auto');
    expect(auto).toEqual({
      value: 'auto',
      label: 'chat.runConfig.permissionMode.auto.label',
      description: 'chat.runConfig.permissionMode.claude.auto.description',
    });
    expect(options.modeOptions.find((option) => option.value === 'acceptEdits')?.label).toBe(
      'chat.runConfig.permissionMode.acceptEdits.label'
    );

    const title = localizeAcpConfigOptionSelectors(
      buildAllConfigOptionSelectors(target),
      t,
      target
    );
    const mode = title.find((selector) => selector.configId === 'mode');
    expect(mode?.label).toBe('chat.runConfig.modeLabel');
    expect(mode?.type === 'select' && mode.options.find((o) => o.value === 'default')?.label).toBe(
      'chat.runConfig.permissionMode.manual.label'
    );
    expect(title.find((selector) => selector.configId === 'model')?.label).toBe(
      'chat.runConfig.modelLabel'
    );
  });

  it('keeps ids Lody does not own verbatim', () => {
    const selectors: AcpConfigOptionSelector[] = [
      {
        configId: 'mode',
        label: 'Approval style',
        category: 'mode',
        type: 'select',
        currentValue: 'careful',
        options: [{ value: 'careful', label: 'Careful', description: 'Asks a lot' }],
      },
      {
        configId: 'ultracode',
        label: 'Ultracode',
        category: 'model_config',
        type: 'boolean',
        currentValue: false,
        options: [],
      },
    ];
    expect(
      localizeAcpConfigOptionSelectors(selectors, t, { cliType: 'registry', agentType: 'devin' })
    ).toEqual(selectors);
    expect(
      localizeAcpConfigOptionSelectors(selectors.slice(1), t, {
        cliType: 'builtin',
        agentType: 'claude',
      })
    ).toEqual(selectors.slice(1));
  });

  it('keeps the builtin Grok interaction and permission keys', () => {
    const selectors: AcpConfigOptionSelector[] = [
      {
        configId: 'interaction_mode',
        label: 'Interaction Mode',
        category: 'mode',
        type: 'select',
        currentValue: 'agent',
        options: [{ value: 'agent', label: 'Agent' }],
      },
      {
        configId: 'permission_mode',
        label: 'Permission Mode',
        category: 'mode',
        type: 'select',
        currentValue: 'always-approve',
        options: [{ value: 'always-approve', label: 'Always Approve' }],
      },
    ];
    const [interaction, permission] = localizeAcpConfigOptionSelectors(selectors, t, {
      cliType: 'builtin',
      agentType: 'grok',
    });
    expect(interaction).toMatchObject({
      label: 'chat.runConfig.grok.interaction.label',
      description: 'chat.runConfig.grok.interaction.description',
      options: [
        {
          value: 'agent',
          label: 'chat.runConfig.grok.interaction.agent.label',
          description: 'chat.runConfig.grok.interaction.agent.description',
        },
      ],
    });
    expect(permission).toMatchObject({
      label: 'chat.runConfig.grok.permission.label',
      options: [{ label: 'chat.runConfig.grok.permission.alwaysApprove.label' }],
    });
  });
});

describe('withPreservedUnlistedModelOptions', () => {
  it('keeps buildAcpSelectorOptions catalog-only under authoritative capabilities while preserving unlisted Role models on demand', () => {
    const machine = machineWithCapabilities({
      [agentConfigId]: {
        agentType: 'codex',
        cliType: 'builtin',
        provenance: 'runtime',
        modes: [],
        models: [{ modelId: 'listed-model', name: 'Listed' }],
        fetchedAt: 1,
      },
    });
    const strict = buildAcpSelectorOptions({
      configId: agentConfigId,
      cliType: 'builtin',
      agentType: 'codex',
      selectedModelId: 'unlisted-role-model',
      machine,
    });
    expect(strict.capabilityAuthority).toBe('authoritative');
    expect(strict.modelOptions.map((option) => option.value)).toEqual(['listed-model']);

    const preserved = withPreservedUnlistedModelOptions(strict, {
      selectedModelId: 'unlisted-role-model',
    });
    expect(preserved.modelOptions.map((option) => option.value)).toEqual([
      'listed-model',
      'unlisted-role-model',
    ]);
    expect(withPreservedUnlistedModelOptions(strict, { selectedModelId: 'listed-model' })).toBe(
      strict
    );

    const synthesized = withPreservedUnlistedModelOptions(
      { modelOptions: [], configOptionSelectors: [] },
      { selectedModelId: 'gemini-4-carbon', synthesizeDedicatedModel: true }
    );
    expect(synthesized.modelOptions.map((option) => option.value)).toEqual(['gemini-4-carbon']);

    const genericSelectors: AcpConfigOptionSelector[] = [
      {
        configId: 'agent_model',
        category: 'model',
        label: 'Model',
        type: 'select',
        currentValue: 'listed',
        options: [{ value: 'listed', label: 'Listed' }],
      },
    ];
    const genericPreserved = withPreservedUnlistedModelOptions(
      { modelOptions: [], configOptionSelectors: genericSelectors },
      { configOptionValues: { agent_model: 'unlisted' } }
    );
    expect(genericPreserved.configOptionSelectors[0]?.options.map((opt) => opt.value)).toEqual([
      'listed',
      'unlisted',
    ]);
  });
});

describe('Sorbet derived multi-account provider resolution', () => {
  it('extracts base official provider IDs and brand tints from <baseProviderId>--<uuid> IDs', () => {
    const derivedCodex = 'openai-codex--00000000-0000-4000-8000-000000000001';
    const derivedAnthropic = 'anthropic--a1b2c3d4-e5f6-4789-8012-3456789abcde';
    const customUuid = '00000000-0000-4000-8000-000000000099';

    expect(sorbetBaseProviderId(derivedCodex)).toBe('openai-codex');
    expect(isDerivedSorbetProviderId(derivedCodex)).toBe(true);
    expect(sorbetProviderTint(derivedCodex)).toBe(sorbetProviderTint('openai-codex'));

    expect(sorbetBaseProviderId(derivedAnthropic)).toBe('anthropic');
    expect(isDerivedSorbetProviderId(derivedAnthropic)).toBe(true);
    expect(sorbetProviderTint(derivedAnthropic)).toBe(sorbetProviderTint('anthropic'));

    expect(sorbetBaseProviderId('openai-codex')).toBe('openai-codex');
    expect(isDerivedSorbetProviderId('openai-codex')).toBe(false);
    expect(sorbetBaseProviderId(customUuid)).toBe(customUuid);
    expect(isDerivedSorbetProviderId(customUuid)).toBe(false);
  });

  it('disambiguates duplicate Sorbet models across base and derived accounts and resolves fallback brand labels', () => {
    const derivedCodex = 'openai-codex--00000000-0000-4000-8000-000000000001';
    const derivedAnthropic = 'anthropic--a1b2c3d4-e5f6-4789-8012-3456789abcde';
    const machine = machineWithCapabilities({
      [agentConfigId]: {
        cliType: 'builtin',
        agentType: 'sorbet',
        cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
        provenance: 'runtime',
        modes: [],
        models: [],
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'openai-codex/gpt-5-codex',
            options: [
              {
                value: 'openai-codex/gpt-5-codex',
                name: 'openai-codex/gpt-5-codex',
                description: 'GPT-5 Codex',
                group: 'OpenAI Codex',
              },
              {
                value: `${derivedCodex}/gpt-5-codex`,
                name: `${derivedCodex}/gpt-5-codex`,
                description: 'GPT-5 Codex',
                group: 'OpenAI Codex · Work',
              },
              {
                value: 'anthropic/claude-sonnet-4-6',
                name: 'anthropic/claude-sonnet-4-6',
                description: 'Claude Sonnet 4.6',
              },
              {
                value: `${derivedAnthropic}/claude-sonnet-4-6`,
                name: `${derivedAnthropic}/claude-sonnet-4-6`,
                description: 'Claude Sonnet 4.6',
              },
            ],
          },
        ],
        fetchedAt: 1,
      },
    });

    const resolved = buildAcpSelectorOptions({
      configId: agentConfigId,
      cliType: 'builtin',
      agentType: 'sorbet',
      machine,
    });

    expect(resolved.modelOptions.map((option) => option.label)).toEqual([
      'GPT-5 Codex (OpenAI Codex)',
      'GPT-5 Codex (OpenAI Codex · Work)',
      'Claude Sonnet 4.6 (Anthropic)',
      'Claude Sonnet 4.6 (Anthropic)',
    ]);
  });
});
