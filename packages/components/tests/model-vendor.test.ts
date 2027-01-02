import { describe, expect, it } from 'vitest';
import {
  ROUTING_GROUP_VENDOR_KEY,
  groupModelsByVendor,
  inferModelVendor,
  isRoutingGroupModel,
  mergeEndpointModelPool,
  parsePermissiveModelIds,
} from '../src/components/harness/model-vendor';

describe('model-vendor helpers', () => {
  it('infers vendors across slash prefixes, ownedBy metadata, and flat model families', () => {
    expect(inferModelVendor({ id: 'opencode-go/deepseek-v4.1-flash' })).toBe('opencode-go');
    expect(inferModelVendor({ id: 'anthropic/claude-opus-4-6' })).toBe('Anthropic');
    expect(inferModelVendor({ id: 'custom-alias', ownedBy: 'openai' })).toBe('OpenAI');
    // Generic gateway owners fall through to model family inference.
    expect(inferModelVendor({ id: 'claude-opus-5.5', ownedBy: 'magpie' })).toBe('Anthropic');
    expect(inferModelVendor({ id: 'deepseek-v4.1-flash', ownedBy: 'system' })).toBe('DeepSeek');
    expect(inferModelVendor({ id: 'gpt-6.3-astra' })).toBe('OpenAI');
    expect(inferModelVendor({ id: 'gemini-4-neon' })).toBe('Google');
    expect(inferModelVendor({ id: 'glm-5.4' })).toBe('Zhipu');
    expect(inferModelVendor({ id: 'minimax-m4' })).toBe('MiniMax');
    expect(inferModelVendor({ id: 'hy4-flash' })).toBe('Tencent');
    expect(inferModelVendor({ id: 'qwen3-coder-plus' })).toBe('Qwen');
    expect(inferModelVendor({ id: 'kimi-k2.5' })).toBe('Moonshot');
    expect(inferModelVendor({ id: 'grok-4' })).toBe('xAI');
    // Unrecognized bespoke IDs return undefined rather than guessing wrong.
    expect(inferModelVendor({ id: 'muse-ember-1.1', ownedBy: 'system' })).toBeUndefined();
    expect(inferModelVendor({ id: 'ollama-custom' })).toBeUndefined();
  });

  it('classifies Magpie routing groups into a dedicated bucket pinned first while preserving model brand icons', () => {
    expect(isRoutingGroupModel({ id: 'group/fast' })).toBe(true);
    expect(isRoutingGroupModel({ id: 'minimax-m4', ownedBy: 'routing-group' })).toBe(true);
    expect(isRoutingGroupModel({ id: 'glm-5.4', displayName: 'glm-5.4 · routing group' })).toBe(
      true
    );

    // Magpie pool with both bare routing-group names and provider/model relay entries.
    const pool = mergeEndpointModelPool(
      [
        { id: 'minimax-m4', ownedBy: 'group' },
        { id: 'glm-5.4' },
        { id: 'gpt-6.3-astra', ownedBy: 'magpie' },
        { id: 'relay-a/claude-opus-5.5', ownedBy: 'anthropic' },
        { id: 'relay-b/deepseek-v4.1-flash', ownedBy: 'deepseek' },
      ],
      [
        // Stale non-group owner on configured entry must not demote a discovered routing group,
        // and a manual-only bare ID must not be misclassified as a routing group.
        { id: 'minimax-m4', ownedBy: 'minimax' },
        { id: 'my-manual-model' },
      ],
      { presetId: 'magpie' }
    );

    expect(
      pool.map((m) => ({
        id: m.id,
        isRoutingGroup: m.isRoutingGroup,
        vendor: m.vendor,
        brandVendor: m.brandVendor,
      }))
    ).toEqual([
      {
        id: 'minimax-m4',
        isRoutingGroup: true,
        vendor: ROUTING_GROUP_VENDOR_KEY,
        brandVendor: 'MiniMax',
      },
      {
        id: 'glm-5.4',
        isRoutingGroup: true,
        vendor: ROUTING_GROUP_VENDOR_KEY,
        brandVendor: 'Zhipu',
      },
      {
        id: 'gpt-6.3-astra',
        isRoutingGroup: true,
        vendor: ROUTING_GROUP_VENDOR_KEY,
        brandVendor: 'OpenAI',
      },
      {
        id: 'relay-a/claude-opus-5.5',
        isRoutingGroup: false,
        vendor: 'relay-a',
        brandVendor: 'relay-a',
      },
      {
        id: 'relay-b/deepseek-v4.1-flash',
        isRoutingGroup: false,
        vendor: 'relay-b',
        brandVendor: 'relay-b',
      },
      {
        id: 'my-manual-model',
        isRoutingGroup: false,
        vendor: undefined,
        brandVendor: undefined,
      },
    ]);

    const buckets = groupModelsByVendor(pool, 'Other', '路由组');
    expect(buckets[0]).toMatchObject({
      key: ROUTING_GROUP_VENDOR_KEY,
      vendor: '路由组',
      isRoutingGroup: true,
    });
    expect(buckets[0]?.models.map((m) => m.id)).toEqual(['minimax-m4', 'glm-5.4', 'gpt-6.3-astra']);
  });

  it('enriches Sorbet composer model selectors with provider labels, routing groups, and brand vendors', async () => {
    const { enrichSorbetComposerModels } =
      await import('../src/components/sessions/sorbet-composer-model-list');
    const enriched = enrichSorbetComposerModels([
      { value: 'anthropic/claude-opus-4-6', label: 'Claude Opus 4.6', description: 'Anthropic' },
      { value: 'local-magpie-1/minimax-m4', label: 'minimax-m4', description: 'Magpie' },
      { value: 'local-magpie-1/glm-5.4', label: 'glm-5.4', description: 'Magpie' },
      {
        value: 'local-magpie-1/openai%2Fgpt-6.3-astra',
        label: 'GPT-6.3 Astra',
        description: 'Magpie',
      },
      {
        value: 'local-magpie-1/deepseek%2Fdeepseek-v4.1-flash',
        label: 'deepseek-v4.1-flash',
        description: 'Magpie',
      },
      {
        value: 'first-gateway/qwen3-coder-plus',
        label: 'Qwen 3 Coder Plus',
        description: 'Team AI Gateway',
      },
    ]);
    expect(
      enriched.map((item) => ({
        id: item.modelId,
        provider: item.providerLabel,
        isRoutingGroup: item.isRoutingGroup,
        vendor: item.vendor,
        brandVendor: item.brandVendor,
      }))
    ).toEqual([
      {
        id: 'claude-opus-4-6',
        provider: 'Anthropic',
        isRoutingGroup: false,
        vendor: 'Anthropic',
        brandVendor: 'Anthropic',
      },
      {
        id: 'minimax-m4',
        provider: 'Magpie',
        isRoutingGroup: true,
        vendor: ROUTING_GROUP_VENDOR_KEY,
        brandVendor: 'MiniMax',
      },
      {
        id: 'glm-5.4',
        provider: 'Magpie',
        isRoutingGroup: true,
        vendor: ROUTING_GROUP_VENDOR_KEY,
        brandVendor: 'Zhipu',
      },
      {
        id: 'openai/gpt-6.3-astra',
        provider: 'Magpie',
        isRoutingGroup: false,
        vendor: 'OpenAI',
        brandVendor: 'OpenAI',
      },
      {
        id: 'deepseek/deepseek-v4.1-flash',
        provider: 'Magpie',
        isRoutingGroup: false,
        vendor: 'DeepSeek',
        brandVendor: 'DeepSeek',
      },
      {
        id: 'qwen3-coder-plus',
        provider: 'Team AI Gateway',
        isRoutingGroup: false,
        vendor: 'Qwen',
        brandVendor: 'Qwen',
      },
    ]);
  });

  it('parses permissive model ID lists with ASCII/CJK commas, semicolons, newlines, and duplicates', () => {
    expect(
      parsePermissiveModelIds(
        '  claude-opus-4-6 , gpt-5.4，deepseek-v3.2;\n\n claude-opus-4-6 ； @cf/meta/llama-3:free , '
      )
    ).toEqual([
      { id: 'claude-opus-4-6' },
      { id: 'gpt-5.4' },
      { id: 'deepseek-v3.2' },
      { id: '@cf/meta/llama-3:free' },
    ]);
  });

  it('merges discovered and manual models and groups by vendor with Other last', () => {
    const pool = mergeEndpointModelPool(
      [
        { id: 'glm-5.4', name: 'GLM 5.4' },
        { id: 'claude-opus-5.5', ownedBy: 'anthropic' },
        { id: 'muse-ember-1.1' },
      ],
      [{ id: 'claude-opus-5.5' }, { id: 'my-hidden-gpt-5.4' }, { id: 'gpt-6.3-astra' }]
    );

    expect(pool.map((m) => ({ id: m.id, source: m.source, vendor: m.vendor }))).toEqual([
      { id: 'glm-5.4', source: 'discovered', vendor: 'Zhipu' },
      { id: 'claude-opus-5.5', source: 'both', vendor: 'Anthropic' },
      { id: 'muse-ember-1.1', source: 'discovered', vendor: undefined },
      { id: 'my-hidden-gpt-5.4', source: 'manual', vendor: undefined },
      { id: 'gpt-6.3-astra', source: 'manual', vendor: 'OpenAI' },
    ]);

    const groups = groupModelsByVendor(pool, 'Other');
    expect(groups.map((g) => [g.vendor, g.isOther, g.models.map((m) => m.id)])).toEqual([
      ['Anthropic', false, ['claude-opus-5.5']],
      ['OpenAI', false, ['gpt-6.3-astra']],
      ['Zhipu', false, ['glm-5.4']],
      ['Other', true, ['muse-ember-1.1', 'my-hidden-gpt-5.4']],
    ]);
  });
});
