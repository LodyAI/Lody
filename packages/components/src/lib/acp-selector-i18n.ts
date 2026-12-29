import {
  isAcpFastModeConfigId,
  LODY_PLAN_MODE_CONFIG_ID,
  normalizePermissionModeId,
} from '@lody/shared';
import {
  isOnOffSelectSelector,
  isSpeedTierSelector,
  isThoughtLevelSelector,
  type AcpConfigOptionSelector,
  type AcpSelectorOptions,
  type AcpSelectorTarget,
} from '../components/shared/acp-selector-options';
import type { AcpSessionSelectOption } from '../components/shared/acp-session-select';

/**
 * Localizes ACP run-config labels by id.
 *
 * Policy: option ids that Lody's own adapters (Claude, Codex, Kimi, Pi,
 * DeepSeek Harness, Grok) or Lody itself define are translated here, keyed by
 * agent, config id and option value. Anything else — registry/custom agents,
 * dynamic providers such as Devin or MiniMax, model names, unknown ids — keeps
 * the provider's text verbatim. The id decides, never the displayed text, with
 * one exception: the legacy modes/models fallback synthesizes the literal
 * names `Mode` / `Model`, which are translated for every agent.
 */

type Translate = (key: string, defaultValue: string) => string;
type Text = { key: string; fallback: string };
type OptionText = { label?: Text; description?: Text };
type SelectorText = {
  label?: Text;
  description?: Text;
  /** Option texts keyed by option value (permission ids are normalized). */
  options?: Record<string, OptionText>;
};
type AgentVocabulary = {
  selectors: Record<string, SelectorText>;
  /** Dedicated mode list (`modeOptions`), keyed by normalized permission id. */
  modes?: Record<string, OptionText>;
};

export type AcpSelectorI18nTarget = Pick<AcpSelectorTarget, 'cliType' | 'agentType'> | undefined;

const text = (key: string, fallback: string): Text => ({ key, fallback });

const MODE_LABEL = text('chat.runConfig.modeLabel', 'Mode');
const MODEL_LABEL = text('chat.runConfig.modelLabel', 'Model');
const PERMISSION_LABEL = text('chat.runConfig.permissionLabel', 'Permission');
const DEFAULT_LABEL = text('chat.runConfig.value.default', 'Default');
const PLAN_LABEL = text('chat.runConfig.config.plan.label', 'Plan');
const EFFORT_LABEL = text('chat.runConfig.config.effort.label', 'Effort');
const REASONING_EFFORT_LABEL = text(
  'chat.runConfig.config.reasoningEffort.label',
  'Reasoning effort'
);
const REASONING_EFFORT_DESCRIPTION = text(
  'chat.runConfig.config.reasoningEffort.description',
  'How much reasoning effort the model should use'
);
const THINKING_LABEL = text('chat.runConfig.config.thinking.label', 'Thinking');

const permissionModeLabel = (id: string, fallback: string) =>
  text(`chat.runConfig.permissionMode.${id}.label`, fallback);
const permissionModeOption = (
  agent: string,
  id: string,
  label: Text,
  description: string
): OptionText => ({
  label,
  description: text(`chat.runConfig.permissionMode.${agent}.${id}.description`, description),
});

const AUTO_LABEL = permissionModeLabel('auto', 'Auto');
const READ_ONLY_LABEL = permissionModeLabel('readOnly', 'Read-only');
const FULL_ACCESS_LABEL = permissionModeLabel('fullAccess', 'Full access');

const CLAUDE_MODES: Record<string, OptionText> = {
  default: permissionModeOption(
    'claude',
    'default',
    permissionModeLabel('manual', 'Manual'),
    'Always ask before making changes'
  ),
  'accept-edits': permissionModeOption(
    'claude',
    'acceptEdits',
    permissionModeLabel('acceptEdits', 'Accept edits'),
    'Automatically accept all file edits'
  ),
  plan: permissionModeOption('claude', 'plan', PLAN_LABEL, 'Create a plan before making changes'),
  auto: permissionModeOption('claude', 'auto', AUTO_LABEL, 'Claude handles permission decisions'),
  'bypass-permissions': permissionModeOption(
    'claude',
    'bypassPermissions',
    permissionModeLabel('bypassPermissions', 'Bypass permissions'),
    'Accepts all permissions'
  ),
  'dont-ask': permissionModeOption(
    'claude',
    'dontAsk',
    permissionModeLabel('dontAsk', "Don't ask"),
    "Don't prompt for permissions, deny if not pre-approved"
  ),
};

const CODEX_MODES: Record<string, OptionText> = {
  'read-only': permissionModeOption(
    'codex',
    'readOnly',
    READ_ONLY_LABEL,
    'Requires approval to edit files and run commands.'
  ),
  agent: permissionModeOption(
    'codex',
    'agent',
    permissionModeLabel('agent', 'Agent'),
    'Read and edit files, and run commands.'
  ),
  'agent-auto-review': permissionModeOption(
    'codex',
    'autoReview',
    permissionModeLabel('autoReview', 'Auto review'),
    'Read and edit files, and run commands. Approval requests are reviewed automatically by a Codex subagent.'
  ),
  'agent-full-access': permissionModeOption(
    'codex',
    'fullAccess',
    FULL_ACCESS_LABEL,
    'Codex can edit files outside this workspace and run commands with network access. Exercise caution when using.'
  ),
};

const KIMI_MODES: Record<string, OptionText> = {
  default: permissionModeOption(
    'kimi',
    'default',
    DEFAULT_LABEL,
    'Manual approvals; tools execute normally.'
  ),
  plan: permissionModeOption('kimi', 'plan', PLAN_LABEL, 'Read-only planning; no tool execution.'),
  auto: permissionModeOption('kimi', 'auto', AUTO_LABEL, 'Auto-approve safe operations.'),
  yolo: permissionModeOption(
    'kimi',
    'yolo',
    permissionModeLabel('yolo', 'YOLO'),
    'Auto-approve everything.'
  ),
};

const DEEPSEEK_MODES: Record<string, OptionText> = {
  'read-only': permissionModeOption(
    'deepseek',
    'readOnly',
    READ_ONLY_LABEL,
    'Read inside the workspace; protected writes require one-time approval.'
  ),
  'workspace-write': permissionModeOption(
    'deepseek',
    'workspaceWrite',
    permissionModeLabel('workspaceWrite', 'Workspace write'),
    'Read and write inside the workspace; wider access requires one-time approval.'
  ),
  'danger-full-access': permissionModeOption(
    'deepseek',
    'fullAccess',
    FULL_ACCESS_LABEL,
    'Allow unrestricted file and command access without approval prompts.'
  ),
};

const agentPreset = (id: string, label: string, description: string): OptionText => ({
  label: text(`chat.runConfig.agentPreset.${id}.label`, label),
  description: text(`chat.runConfig.agentPreset.${id}.description`, description),
});

const DEEPSEEK_AGENT_PRESETS: Record<string, OptionText> = {
  standard: agentPreset(
    'standard',
    'Standard mode',
    'Full coding agent with file editing, shell, search, skills, planning, goals, subagents, and workflows.'
  ),
  ptc: agentPreset(
    'ptc',
    'PTC mode',
    'Full coding agent without the workflow tools; other tools are exposed through the PTC SDK so one TypeScript program composes multi-step work.'
  ),
  minimal: agentPreset(
    'minimal',
    'Minimal mode',
    'Single-tool coding agent with a persistent shell.'
  ),
  cordis: agentPreset(
    'cordis',
    'Creator mode',
    'Standard capabilities plus runtime inspection, plugin experiments, and preset-authoring guidance.'
  ),
};

const grokOption = (group: string, id: string, label: string, description: string) => ({
  label: text(`chat.runConfig.grok.${group}.${id}.label`, label),
  description: text(`chat.runConfig.grok.${group}.${id}.description`, description),
});

const AGENT_VOCABULARIES: Record<string, AgentVocabulary> = {
  claude: {
    modes: CLAUDE_MODES,
    selectors: {
      mode: {
        label: MODE_LABEL,
        description: text(
          'chat.runConfig.config.mode.claudeDescription',
          'Session permission mode'
        ),
        options: CLAUDE_MODES,
      },
      model: {
        label: MODEL_LABEL,
        description: text('chat.runConfig.config.model.claudeDescription', 'AI model to use'),
        options: { default: { label: DEFAULT_LABEL } },
      },
      effort: {
        label: EFFORT_LABEL,
        description: text(
          'chat.runConfig.config.effort.description',
          'Available effort levels for this model'
        ),
      },
    },
  },
  codex: {
    modes: CODEX_MODES,
    selectors: {
      mode: {
        label: MODE_LABEL,
        description: text(
          'chat.runConfig.config.mode.codexDescription',
          'Approval and sandboxing preset for the session'
        ),
        options: CODEX_MODES,
      },
      model: {
        label: MODEL_LABEL,
        description: text(
          'chat.runConfig.config.model.codexDescription',
          'Model Codex uses for the session'
        ),
      },
      reasoning_effort: {
        label: REASONING_EFFORT_LABEL,
        description: REASONING_EFFORT_DESCRIPTION,
      },
      'fast-mode': {
        description: text(
          'chat.runConfig.config.fastMode.codexDescription',
          '1.5x speed, increased usage'
        ),
      },
    },
  },
  kimi: {
    modes: KIMI_MODES,
    selectors: {
      model: { label: MODEL_LABEL },
      thinking: { label: THINKING_LABEL },
      permission_mode: { label: PERMISSION_LABEL, options: KIMI_MODES },
    },
  },
  pi: {
    selectors: {
      model: { label: MODEL_LABEL },
      thinking: { label: THINKING_LABEL },
    },
  },
  deepseek: {
    modes: DEEPSEEK_MODES,
    selectors: {
      mode: {
        label: PERMISSION_LABEL,
        description: text(
          'chat.runConfig.config.mode.deepseekDescription',
          'Sandbox and approval policy for the session'
        ),
        options: DEEPSEEK_MODES,
      },
      agent_preset: {
        label: text('chat.runConfig.config.agentPreset.label', 'Agent preset'),
        description: text(
          'chat.runConfig.config.agentPreset.description',
          'Tools, prompt, and capabilities composed for the session'
        ),
        options: DEEPSEEK_AGENT_PRESETS,
      },
      model: {
        label: MODEL_LABEL,
        description: text(
          'chat.runConfig.config.model.deepseekDescription',
          'Provider route and model used for the session'
        ),
      },
      reasoning_effort: {
        label: REASONING_EFFORT_LABEL,
        description: REASONING_EFFORT_DESCRIPTION,
      },
    },
  },
  // The Lody-owned compatibility options synthesized for builtin Grok.
  grok: {
    selectors: {
      model: { label: MODEL_LABEL },
      interaction_mode: {
        label: text('chat.runConfig.grok.interaction.label', 'Interaction Mode'),
        description: text(
          'chat.runConfig.grok.interaction.description',
          'Controls whether Grok acts, plans, or answers read-only questions'
        ),
        options: {
          agent: grokOption(
            'interaction',
            'agent',
            'Agent',
            'Use tools and make changes when needed'
          ),
          plan: grokOption(
            'interaction',
            'plan',
            'Plan',
            'Plan and reason without modifying the workspace'
          ),
          ask: grokOption(
            'interaction',
            'ask',
            'Ask',
            'Answer questions without modifying the workspace'
          ),
        },
      },
      permission_mode: {
        label: text('chat.runConfig.grok.permission.label', 'Permission Mode'),
        description: text(
          'chat.runConfig.grok.permission.description',
          'Controls how protected tool actions are approved'
        ),
        options: {
          ask: grokOption(
            'permission',
            'ask',
            'Ask Every Time',
            'Request approval before protected actions'
          ),
          auto: grokOption(
            'permission',
            'auto',
            'Auto',
            'Let Grok decide when approval is required (experimental)'
          ),
          'always-approve': grokOption(
            'permission',
            'alwaysApprove',
            'Always Approve',
            'Approve protected actions automatically'
          ),
        },
      },
    },
  },
};

const ON_OFF_OPTIONS: Record<string, OptionText> = {
  on: { label: text('chat.runConfig.value.on', 'On') },
  off: { label: text('chat.runConfig.value.off', 'Off') },
};

/** Effort ladders are Lody's shared vocabulary across every adapter. */
const EFFORT_OPTIONS: Record<string, OptionText> = {
  default: { label: DEFAULT_LABEL },
  off: ON_OFF_OPTIONS.off!,
  minimal: { label: text('chat.runConfig.effort.minimal', 'Minimal') },
  low: { label: text('chat.runConfig.effort.low', 'Low') },
  medium: { label: text('chat.runConfig.effort.medium', 'Medium') },
  high: { label: text('chat.runConfig.effort.high', 'High') },
  xhigh: { label: text('chat.runConfig.effort.xhigh', 'X-High') },
  max: { label: text('chat.runConfig.effort.max', 'Max') },
  ultra: { label: text('chat.runConfig.effort.ultra', 'Ultra') },
};

/** Speed tiers: Lody synthesizes these for declared per-model speed controls. */
const SPEED_TIER_OPTIONS: Record<string, OptionText> = {
  off: {
    label: text('chat.runConfig.speed.standard.label', 'Standard'),
    description: text('chat.runConfig.speed.standard.description', 'Default speed, normal usage'),
  },
  fast: { label: text('chat.runConfig.fastLabel', 'Fast') },
  ultrafast: {
    label: text('chat.runConfig.speed.ultrafast.label', 'Ultrafast'),
    description: text(
      'chat.runConfig.speed.ultrafast.description',
      'The fastest available responses for latency-sensitive work.'
    ),
  },
};

/** Lody-defined ids whose meaning does not depend on the agent. */
const genericSelectorText = (selector: AcpConfigOptionSelector): SelectorText | undefined => {
  if (selector.configId === LODY_PLAN_MODE_CONFIG_ID) {
    return {
      label: PLAN_LABEL,
      description: text(
        'chat.runConfig.config.plan.description',
        'Plan before implementing; permissions are controlled separately.'
      ),
    };
  }
  if (isAcpFastModeConfigId(selector.configId)) {
    return isSpeedTierSelector(selector)
      ? {
          label: text('chat.runConfig.config.speed.label', 'Speed'),
          description: text(
            'chat.runConfig.config.speed.description',
            'Response speed tier for the session'
          ),
          options: SPEED_TIER_OPTIONS,
        }
      : { label: text('chat.runConfig.config.fastMode.label', 'Fast mode') };
  }
  if (isThoughtLevelSelector(selector)) return { options: EFFORT_OPTIONS };
  if (selector.type === 'select' && isOnOffSelectSelector(selector)) {
    return { options: ON_OFF_OPTIONS };
  }
  // The legacy modes/models fallback synthesizes these exact names.
  if (selector.configId === 'mode' && selector.label === 'Mode') return { label: MODE_LABEL };
  if (selector.configId === 'model' && selector.label === 'Model') return { label: MODEL_LABEL };
  return undefined;
};

const resolveAgentVocabulary = (target: AcpSelectorI18nTarget): AgentVocabulary | undefined =>
  target?.cliType === 'builtin' && target.agentType
    ? AGENT_VOCABULARIES[target.agentType.toLowerCase()]
    : undefined;

const lookupOption = (
  table: Record<string, OptionText> | undefined,
  value: string
): OptionText | undefined => table && (table[value] ?? table[normalizePermissionModeId(value)]);

const localizeOption = (
  option: AcpSessionSelectOption,
  t: Translate,
  ...tables: Array<Record<string, OptionText> | undefined>
): AcpSessionSelectOption => {
  let label: Text | undefined;
  let description: Text | undefined;
  for (const table of tables) {
    const known = lookupOption(table, option.value);
    label ??= known?.label;
    description ??= known?.description;
  }
  if (!label && !description) return option;
  return {
    ...option,
    ...(label ? { label: t(label.key, label.fallback) } : {}),
    ...(description ? { description: t(description.key, description.fallback) } : {}),
  };
};

const localizeSelector = (
  selector: AcpConfigOptionSelector,
  t: Translate,
  vocabulary: AgentVocabulary | undefined
): AcpConfigOptionSelector => {
  const own = vocabulary?.selectors[selector.configId];
  const generic = genericSelectorText(selector);
  if (!own && !generic) return selector;
  const label = own?.label ?? generic?.label;
  const description = own?.description ?? generic?.description;
  const base = {
    ...selector,
    ...(label ? { label: t(label.key, label.fallback) } : {}),
    ...(description ? { description: t(description.key, description.fallback) } : {}),
  };
  if (base.type !== 'select') return base;
  return {
    ...base,
    options: base.options.map((option) =>
      localizeOption(option, t, own?.options, generic?.options)
    ),
  };
};

/** Localizes a selector list (composer menus, title generation, role surfaces). */
export const localizeAcpConfigOptionSelectors = (
  selectors: AcpConfigOptionSelector[],
  t: Translate,
  target: AcpSelectorI18nTarget
): AcpConfigOptionSelector[] => {
  const vocabulary = resolveAgentVocabulary(target);
  return selectors.map((selector) => localizeSelector(selector, t, vocabulary));
};

/** Localizes every label `buildAcpSelectorOptions` returns. */
export const localizeAcpSelectorOptions = (
  options: AcpSelectorOptions,
  t: Translate,
  target: AcpSelectorI18nTarget
): AcpSelectorOptions => {
  const vocabulary = resolveAgentVocabulary(target);
  const localizeSelectors = (selectors: AcpConfigOptionSelector[]) =>
    selectors.map((selector) => localizeSelector(selector, t, vocabulary));
  return {
    ...options,
    modeOptions: vocabulary?.modes
      ? options.modeOptions.map((option) => localizeOption(option, t, vocabulary.modes))
      : options.modeOptions,
    modelOptions: vocabulary?.selectors.model?.options
      ? options.modelOptions.map((option) =>
          localizeOption(option, t, vocabulary.selectors.model?.options)
        )
      : options.modelOptions,
    configOptionSelectors: localizeSelectors(options.configOptionSelectors),
    ...(options.unnormalizedConfigOptionSelectors
      ? {
          unnormalizedConfigOptionSelectors: localizeSelectors(
            options.unnormalizedConfigOptionSelectors
          ),
        }
      : {}),
  };
};
