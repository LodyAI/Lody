import { describe, expect, it } from 'vitest';
import {
  computeTitleGenerationDefaults,
  acpOwnsSessionTitleGeneration,
  trustsUntaggedAcpSessionTitle,
  type AcpConfigOptionSummary,
} from '../src/ai';

const makeOption = (
  id: string,
  category: string | undefined,
  currentValue: string,
  options: Array<{ value: string; name: string }>
): AcpConfigOptionSummary => ({
  id,
  name: id,
  category,
  type: 'select',
  currentValue,
  options: options.map((o) => ({ value: o.value, name: o.name })),
});

describe('computeTitleGenerationDefaults', () => {
  const claudeOptions: AcpConfigOptionSummary[] = [
    makeOption('model', 'model', 'claude-sonnet-4-5-20250514', [
      { value: 'claude-sonnet-4-5-20250514', name: 'Claude Sonnet 4.5' },
      { value: 'claude-haiku-4-5-20251001', name: 'Claude Haiku 4.5' },
      { value: 'claude-opus-4-0-20250514', name: 'Claude Opus 4' },
    ]),
    makeOption('mode', 'mode', 'default', [
      { value: 'default', name: 'Default' },
      { value: 'write', name: 'Write' },
      { value: 'plan', name: 'Plan' },
    ]),
  ];

  const codexOptions: AcpConfigOptionSummary[] = [
    makeOption('model', 'model', 'gpt-5.3-codex', [
      { value: 'gpt-5.1-codex', name: 'GPT-5.1 Codex' },
      { value: 'gpt-5.2-codex', name: 'GPT-5.2 Codex' },
      { value: 'gpt-5.3-codex', name: 'GPT-5.3 Codex' },
      { value: 'gpt-5.3-codex-spark', name: 'GPT-5.3 Codex Spark' },
    ]),
    makeOption('mode', 'mode', 'auto', [
      { value: 'auto', name: 'Auto' },
      { value: 'read-only', name: 'Read Only' },
      { value: 'write', name: 'Write' },
    ]),
    makeOption('reasoning_effort', 'thought_level', 'medium', [
      { value: 'high', name: 'High' },
      { value: 'medium', name: 'Medium' },
      { value: 'low', name: 'Low' },
    ]),
  ];

  it('leaves Amp on its current model when no title model is configured', () => {
    const ampOptions = [
      makeOption('model', 'model', 'medium', [
        { value: 'medium', name: 'Medium' },
        { value: 'ultra', name: 'Ultra' },
      ]),
    ];
    const result = computeTitleGenerationDefaults('registry', 'amp', ampOptions);
    expect(result).not.toHaveProperty('model');
  });

  it('selects the least-privileged mode for claude and never picks dontAsk or bypass modes', () => {
    const result = computeTitleGenerationDefaults('builtin', 'claude', claudeOptions);
    expect(result['mode']).toBe('plan');

    const claudeWithDontAsk: AcpConfigOptionSummary[] = [
      claudeOptions[0]!,
      makeOption('mode', 'mode', 'default', [
        { value: 'default', name: 'Default' },
        { value: 'acceptEdits', name: 'Accept Edits' },
        { value: 'plan', name: 'Plan Mode' },
        { value: 'dontAsk', name: "Don't Ask" },
        { value: 'bypassPermissions', name: 'Bypass Permissions' },
      ]),
    ];
    expect(computeTitleGenerationDefaults('builtin', 'claude', claudeWithDontAsk)['mode']).toBe(
      'plan'
    );
  });

  it('does not force gpt-5.6-luna when Codex runs through a Magpie or custom-API gateway', () => {
    const magpieCodexOptions: AcpConfigOptionSummary[] = [
      makeOption('model', 'model', 'vendor/qwen-coder', [
        { value: 'vendor/qwen-coder', name: 'Qwen Coder' },
      ]),
    ];
    const defaults = computeTitleGenerationDefaults('builtin', 'codex', magpieCodexOptions, {
      magpieGatewayUrl: 'http://127.0.0.1:3425',
    });
    expect(defaults).not.toHaveProperty('model');
    expect(defaults).toMatchObject({
      reasoning_effort: 'low',
      mode: 'agent-full-access',
    });
    expect(
      computeTitleGenerationDefaults('builtin', 'codex', magpieCodexOptions, {
        accountKind: 'gateway',
      })
    ).not.toHaveProperty('model');
  });

  it('uses the requested Codex defaults regardless of catalog order or cached defaults', () => {
    expect(computeTitleGenerationDefaults('builtin', 'codex', codexOptions)).toEqual({
      model: 'gpt-5.6-luna',
      reasoning_effort: 'low',
      mode: 'agent-full-access',
    });
    expect(computeTitleGenerationDefaults('builtin', 'codex', [])).toEqual({
      model: 'gpt-5.6-luna',
      reasoning_effort: 'low',
      mode: 'agent-full-access',
    });
    expect(computeTitleGenerationDefaults('registry', 'codex', codexOptions)).toEqual({
      reasoning_effort: 'low',
      mode: 'read-only',
    });
  });

  it('does not infer a model from catalog order when no static preferred option exists', () => {
    const noHaikuOptions: AcpConfigOptionSummary[] = [
      makeOption('model', 'model', 'claude-sonnet-4-5-20250514', [
        { value: 'claude-sonnet-4-5-20250514', name: 'Claude Sonnet 4.5' },
        { value: 'claude-opus-4-0-20250514', name: 'Claude Opus 4' },
      ]),
    ];
    const result = computeTitleGenerationDefaults('builtin', 'claude', noHaikuOptions);
    expect(result).not.toHaveProperty('model');
  });

  it('leaves models provider-owned for other ACP agents', () => {
    const options: AcpConfigOptionSummary[] = [
      makeOption('model', 'model', 'some-model', [
        { value: 'some-model', name: 'Some Model' },
        { value: 'other-model', name: 'Other Model' },
      ]),
    ];
    const result = computeTitleGenerationDefaults('registry', 'custom-agent', options);
    expect(result).not.toHaveProperty('model');
  });

  it('does not add a model override when the provider has no model capability', () => {
    expect(computeTitleGenerationDefaults('registry', 'amp', [])).toEqual({});
  });

  it('treats Interactive Claude as a registry provider, not a builtin default source', () => {
    const result = computeTitleGenerationDefaults('registry', 'claude-p', claudeOptions);
    expect(result).not.toHaveProperty('model');
    expect(result['mode']).toBe('plan');
  });

  it('selects the least-privileged _permission option for builtin Pi', () => {
    const piOptions: AcpConfigOptionSummary[] = [
      makeOption('model', 'model', 'anthropic/claude-sonnet-4-5', [
        { value: 'anthropic/claude-sonnet-4-5', name: 'Claude Sonnet 4.5 (anthropic)' },
      ]),
      makeOption('thinking', 'thought_level', 'high', [
        { value: 'off', name: 'off' },
        { value: 'low', name: 'low' },
        { value: 'high', name: 'high' },
      ]),
      makeOption('permission_mode', '_permission', 'full-access', [
        { value: 'ask', name: 'Ask' },
        { value: 'full-access', name: 'Full Access' },
      ]),
    ];
    expect(computeTitleGenerationDefaults('builtin', 'pi', piOptions)).toEqual({
      thinking: 'low',
      permission_mode: 'ask',
    });
  });
});

describe('acpOwnsSessionTitleGeneration', () => {
  it('lets the builtin Claude and Grok adapters generate their own titles', () => {
    expect(acpOwnsSessionTitleGeneration('builtin', 'claude')).toBe(true);
    expect(acpOwnsSessionTitleGeneration('builtin', 'codex')).toBe(false);
    expect(acpOwnsSessionTitleGeneration('builtin', 'grok')).toBe(true);
  });

  it('keeps isolated title generation for adapters without ACP title support', () => {
    expect(acpOwnsSessionTitleGeneration('builtin', 'kimi')).toBe(false);
    expect(acpOwnsSessionTitleGeneration('builtin', 'deepseek')).toBe(false);
    expect(acpOwnsSessionTitleGeneration('builtin', 'bub')).toBe(false);
  });

  // The table describes each agent's managed runtime. An override can aim the
  // same agentType at an older executable with no title behaviour, and such a
  // session would otherwise get no title at all -- generator skipped, nothing
  // pushed, and the setting that would fix it hidden.
  it('gives ownership back to the local generator when a runtime is overridden', () => {
    expect(acpOwnsSessionTitleGeneration('builtin', 'codex', { codexPath: '/opt/old-codex' })).toBe(
      false
    );
    expect(acpOwnsSessionTitleGeneration('builtin', 'grok', { grokPath: '/opt/old-grok' })).toBe(
      false
    );
    expect(
      acpOwnsSessionTitleGeneration('builtin', 'claude', { claudeCodeExecutable: '/opt/old' })
    ).toBe(false);
  });

  it('ignores an override object with no usable value', () => {
    expect(acpOwnsSessionTitleGeneration('builtin', 'grok', {})).toBe(true);
    expect(acpOwnsSessionTitleGeneration('builtin', 'grok', { grokPath: '  ' })).toBe(true);
  });

  it('never applies to registry, custom, or unknown agents', () => {
    expect(acpOwnsSessionTitleGeneration('registry', 'codex')).toBe(false);
    expect(acpOwnsSessionTitleGeneration('custom', 'claude')).toBe(false);
    expect(acpOwnsSessionTitleGeneration('builtin', 'not-an-agent')).toBe(false);
  });
});

describe('trustsUntaggedAcpSessionTitle', () => {
  // Claude and Grok both publish a bare session_info_update with no _meta.
  it('trusts the builtin adapters that publish titles without a titleSource tag', () => {
    expect(trustsUntaggedAcpSessionTitle('builtin', 'claude')).toBe(true);
    expect(trustsUntaggedAcpSessionTitle('builtin', 'grok')).toBe(true);
  });

  // Codex tags every title and emits a first-prompt `fallback` preview before its
  // generated `explicit` one. Trusting untagged titles here would promote that
  // preview to the session title, so it must stay outside this set even though it
  // no longer owns its title generation.
  it('does not trust Codex titles that lack an explicit titleSource', () => {
    expect(acpOwnsSessionTitleGeneration('builtin', 'codex')).toBe(false);
    expect(trustsUntaggedAcpSessionTitle('builtin', 'codex')).toBe(false);
  });

  it('never applies to registry or custom providers', () => {
    expect(trustsUntaggedAcpSessionTitle('registry', 'claude')).toBe(false);
    expect(trustsUntaggedAcpSessionTitle('custom', 'claude')).toBe(false);
  });
});

it('uses advertised title ownership for custom providers and runtime overrides', () => {
  expect(acpOwnsSessionTitleGeneration('custom', 'my-provider', undefined, true)).toBe(true);
  expect(
    acpOwnsSessionTitleGeneration('builtin', 'codex', { codexPath: '/opt/runtime' }, true)
  ).toBe(false);
  expect(acpOwnsSessionTitleGeneration('builtin', 'sorbet', undefined, true)).toBe(false);
  expect(trustsUntaggedAcpSessionTitle('builtin', 'sorbet')).toBe(false);
  expect(acpOwnsSessionTitleGeneration('custom', 'my-provider', undefined, false)).toBe(false);
});
