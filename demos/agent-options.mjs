// Menu fields from local ACP v1 probes (2026-12-24). Demo sessions never launch
// a provider. Usage counters are synthetic and independent of real accounts.
const choices = (rows) =>
  rows.map(([value, name, description, kind]) => ({
    value,
    name,
    ...(description && { description }),
    ...(kind && { _meta: { kind } }),
  }));

function select(id, name, category, currentValue, options, description) {
  return {
    id,
    name,
    category,
    type: 'select',
    currentValue,
    options,
    ...(description && { description }),
  };
}

function toggle(id, name, category, description) {
  return {
    id,
    name,
    type: 'boolean',
    currentValue: false,
    ...(category && { category }),
    description,
  };
}

const effort = choices([
  ['low', 'Low', 'Fast responses with lighter reasoning'],
  ['medium', 'Medium', 'Balances speed and reasoning depth for everyday tasks'],
  ['high', 'High', 'Greater reasoning depth for complex problems'],
  ['xhigh', 'XHigh', 'Extra high reasoning depth for complex problems'],
  ['max', 'Max', 'Maximum reasoning depth for the hardest problems'],
  ['ultra', 'Ultra', 'Maximum reasoning with automatic task delegation'],
  ['persistent', 'Persistent', 'Keep working on long-running tasks'],
]);

// Codex 0.179.0 / acp-extension-codex 1.12.0
const codex = {
  usage: { used: 104_000, size: 400_000, weekly: 70 },
  model: select(
    'model',
    'Model',
    'model',
    'gpt-6.3-astra',
    choices([
      ['gpt-6.3-astra', '6.3 Astra', 'Our most capable and intuitive model.'],
      [
        'gpt-6.2-astra',
        '6.2 Astra',
        'Previous generation model for complex coding and professional work.',
      ],
      ['gpt-6.2-sol', '6.2 Sol', 'Fast, go-to model for coding and everyday work.'],
      [
        'gpt-6.1-terra',
        '6.1 Terra',
        'Efficient model that excels at visual understanding and computer use.',
      ],
      ['gpt-6.1-sol', '6.1 Sol', 'Previous generation model for coding and everyday work.'],
      [
        'gpt-6-astra',
        '6 Astra',
        'Previous generation model for complex coding and professional work.',
      ],
      ['gpt-6-sol', '6 Sol', 'Legacy model for coding and everyday work.'],
      ['gpt-6-luna', '6 Luna', 'Fast and affordable model for easier tasks.'],
      ['gpt-5.6-luna', '5.6 Luna', 'Legacy fast model for simpler tasks.'],
    ]),
    'Model Codex uses for the session'
  ),
  controls(model) {
    const count = model === 'gpt-6.3-astra' ? 7 : model.endsWith('-luna') ? 5 : 6;
    return [
      select(
        'reasoning_effort',
        'Reasoning effort',
        'thought_level',
        'medium',
        effort.slice(0, count),
        'How much reasoning effort the model should use'
      ),
      model === 'gpt-6.2-sol'
        ? select(
            'fast-mode',
            'Speed',
            'speed',
            'off',
            choices([
              ['off', 'Standard', 'Default speed, normal usage'],
              ['fast', 'Fast', '2x speed, increased usage'],
              [
                'ultrafast',
                'Ultrafast',
                'The fastest available responses for latency-sensitive work.',
              ],
            ]),
            'Response speed tier for the session'
          )
        : toggle('fast-mode', 'Fast mode', 'speed', '1.5x speed, increased usage'),
      select(
        'mode',
        'Mode',
        'mode',
        'agent',
        choices([
          [
            'read-only',
            'Read-only',
            'Requires approval to edit files and run commands.',
            'standard',
          ],
          ['agent', 'Agent', 'Read and edit files, and run commands.', 'standard'],
          [
            'agent-auto-review',
            'Agent (auto review)',
            'Read and edit files, and run commands. Approval requests are reviewed automatically by a Codex subagent.',
            'auto_review',
          ],
          [
            'agent-full-access',
            'Agent (full access)',
            'Codex can edit files outside this workspace and run commands with network access. Exercise caution when using.',
            'full_access',
          ],
        ]),
        'Approval and sandboxing preset for the session'
      ),
      toggle(
        'plan_mode',
        'Plan',
        null,
        'Plan before implementing; permissions are controlled separately.'
      ),
    ];
  },
};

// Claude Code 2.1.354 / acp-extension-claude 0.79.0
const claude = {
  usage: { used: 18_000, size: 200_000 },
  model: select(
    'model',
    'Model',
    'model',
    'opus',
    choices([
      ['default', 'Default (recommended)', 'Opus'],
      ['opus', 'Opus 5.6', 'Opus 5.6 · For complex work and everyday tasks · $4/$20 per Mtok'],
      [
        'claude-fable-5-1[1m]',
        'Fable 5.1',
        'Fable 5.1 · Most capable for your hardest and longest-running tasks',
      ],
      ['sonnet', 'Sonnet 5.6', 'Sonnet 5.6 · Most efficient for simpler tasks · $2/$10 per Mtok'],
      [
        'haiku',
        'Haiku 5.5',
        'Haiku 5.5 · Fastest for quick answers · $0.10/$0.50 per Mtok ($0.50/$2.50 for prompts over 100k)',
      ],
    ]),
    'AI model to use'
  ),
  controls: () => [
    select(
      'effort',
      'Effort',
      'thought_level',
      'xhigh',
      choices([
        ['default', 'Default'],
        ['low', 'Low'],
        ['medium', 'Medium'],
        ['high', 'High'],
        ['xhigh', 'Xhigh'],
        ['max', 'Max'],
      ]),
      'Available effort levels for this model'
    ),
    toggle(
      'ultracode',
      'Ultracode',
      'model_config',
      'Dynamic workflows on every task, at any effort level'
    ),
    select(
      'mode',
      'Mode',
      'mode',
      'auto',
      choices([
        ['default', 'Manual', 'Always ask before making changes'],
        ['acceptEdits', 'Accept edits', 'Automatically accept all file edits'],
        ['plan', 'Plan', 'Create a plan before making changes'],
        ['auto', 'Auto', 'Claude handles permission decisions'],
        ['bypassPermissions', 'Bypass permissions', 'Accepts all permissions'],
      ]),
      'Session permission mode'
    ),
  ],
};

// Antigravity CLI 1.6.1
const antigravity = {
  usage: { used: 70_000, size: 1_000_000 },
  model: select(
    'model',
    'Model',
    'model',
    'gemini-4-neon',
    choices([
      ['gemini-4-neon', 'Gemini Neon'],
      ['gemini-4-carbon', 'Gemini Carbon'],
      ['gemini-helium', 'Gemini Helium'],
      ['gemini-4-hydrogen', 'Gemini Hydrogen'],
      ['gemini-pro-orchestrator-neon', 'Orchestrator (Neon)'],
      ['gemini-pro-orchestrator', 'Orchestrator (Carbon)'],
      ['claude-opus-5-5', 'Claude Opus 5.5'],
      ['claude-sonnet-5-5', 'Claude Sonnet 5.5'],
    ])
  ),
  controls(model) {
    const mode = select(
      'mode',
      'Mode',
      'mode',
      'default',
      choices([
        ['default', 'Default', 'Ask before edits and commands, per your permission settings.'],
        ['accept-edits', 'Accept edits', 'Approve file edits in the workspace without asking.'],
        ['auto', 'Auto', 'Approve edits and safe commands; ask before irreversible actions.'],
        ['plan', 'Plan', 'Plan carefully before executing a task.'],
      ])
    );
    if (model.startsWith('gemini-pro-orchestrator')) return [mode];
    const levels = choices([
      ['low', 'Low'],
      ['medium', 'Medium'],
      ['high', 'High'],
    ]);
    if (model !== 'gemini-4-carbon' && !model.startsWith('claude-')) {
      levels.push({ value: 'xhigh', name: 'Extra' });
    }
    return [
      select(
        'thought_level',
        'Thinking Level',
        'thought_level',
        model.startsWith('claude-') ? 'medium' : 'high',
        levels
      ),
      mode,
    ];
  },
};

const profiles = new Map([
  ['demo-codex', codex],
  ['demo-claude', claude],
  ['demo-antigravity', antigravity],
]);

function accepts(option, value) {
  return option.type === 'boolean'
    ? typeof value === 'boolean'
    : option.options.some((choice) => choice.value === value);
}

// Demo agents use the custom ACP transport. Give Lody the complete per-model
// controls on discovery, since it cannot safely cycle through a custom CLI's
// models (some CLIs persist changes globally).
function describeModels(profile) {
  const modelConfigOptions = {};
  const models = {};
  for (const { value } of profile.model.options) {
    const controls = profile.controls(value);
    modelConfigOptions[value] = controls;
    const effort = controls.find((o) => o.category === 'thought_level');
    const speed = controls.find((o) => o.category === 'speed');
    models[value] = {
      effortValues: (effort?.options ?? []).map((c) => c.value).filter((v) => v !== 'default'),
      fastMode: Boolean(speed),
      ...(speed?.type === 'select' && { speedTiers: speed.options.slice(1).map((o) => o.value) }),
    };
  }
  return {
    modelConfigOptions,
    ...(profile !== antigravity && { modelCapabilities: { version: 1, models } }),
  };
}

// V1 session/new also carries a flat list of model/effort pairs. Generate
// those IDs from the selectors so they cannot drift from the visible menu.
function legacyModels(profile, perModel, selected) {
  function id(model, level) {
    if (!level) return model;
    return profile === codex ? `${model}[${level}]` : `${model}-${level}`;
  }
  const reasoning = (options) => options.find((o) => o.category === 'thought_level');
  const availableModels = profile.model.options.flatMap(({ value, name, description }) => {
    const levels = reasoning(perModel[value])?.options;
    if (!levels) return [{ modelId: value, name }];
    if (profile === codex) {
      return levels.map((level) => ({
        modelId: id(value, level.value),
        name: `${name} (${level.value})`,
        description: `${description} ${level.description}`,
      }));
    }
    // agy orders its flat Gemini list differently from its Thinking Level menu.
    const order =
      value === 'gemini-4-carbon' ? ['medium', 'high', 'low'] : ['high', 'xhigh', 'medium', 'low'];
    const ordered = value.startsWith('gemini-')
      ? levels.toSorted((a, b) => order.indexOf(a.value) - order.indexOf(b.value))
      : levels;
    return ordered.map((level) => ({
      modelId: id(value, level.value),
      name: `${name} (${level.value === 'xhigh' ? 'XHigh' : level.name})`,
    }));
  });
  return {
    availableModels,
    currentModelId: id(
      selected.find((o) => o.category === 'model').currentValue,
      reasoning(selected)?.currentValue
    ),
  };
}

export function demoAgentOptions(agentId) {
  const profile = profiles.get(agentId);
  if (!profile) return null;
  const metadata = describeModels(profile);
  function selectModel(model, previous = []) {
    const next = [{ ...profile.model, currentValue: model }, ...profile.controls(model)];
    for (const option of next.slice(1)) {
      const prior = previous.find((o) => o.id === option.id);
      if (!prior) continue;
      if (accepts(option, prior.currentValue)) {
        option.currentValue = prior.currentValue;
      } else if (profile === codex && option.category === 'thought_level') {
        option.currentValue = option.options[0].value;
      }
    }
    return next;
  }

  function set(options, { configId, value }) {
    const option = options.find((o) => o.id === configId);
    if (!option || !accepts(option, value)) return null;
    if (configId === 'model') return selectModel(value, options);
    return options.map((o) => (o === option ? { ...o, currentValue: value } : o));
  }

  function create(entries, parent) {
    let options = parent ?? selectModel(profile.model.currentValue);
    for (const entry of entries ?? []) options = set(options, entry) ?? options;
    return options;
  }

  function describe(configOptions, { session = false } = {}) {
    const mode = configOptions.find((o) => o.id === 'mode');
    return {
      configOptions,
      ...(session &&
        profile !== claude && {
          models: legacyModels(profile, metadata.modelConfigOptions, configOptions),
        }),
      modes: {
        currentModeId: mode.currentValue,
        availableModes: mode.options.map(({ value, ...rest }) => ({ id: value, ...rest })),
      },
      _meta: { lody: metadata },
    };
  }

  return { create, set, describe, usage: profile.usage, supportsOptions: profile !== antigravity };
}
