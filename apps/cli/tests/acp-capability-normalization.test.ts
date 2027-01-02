import { describe, expect, it } from 'vitest';

import {
  normalizeAcpSessionCapabilities,
  readLegacySessionModelState,
} from '@/agent/acp-capability-normalization';

/**
 * Shape of a Codex `NewSessionResponse`: `configOptions` describe only the model
 * that is current right now, while the legacy `models.availableModels` list
 * carries every `model[effort]` combination the agent supports.
 */
const codexSessionResponse = {
  modes: { availableModes: [{ id: 'agent', name: 'Agent' }] },
  models: {
    currentModelId: 'gpt-5.6-sol[xhigh]',
    availableModels: [
      { modelId: 'gpt-5.6-sol[low]', name: 'GPT-5.6-Sol (low)' },
      { modelId: 'gpt-5.6-sol[xhigh]', name: 'GPT-5.6-Sol (xhigh)' },
      { modelId: 'gpt-5.4-mini[low]', name: 'GPT-5.4-Mini (low)' },
    ],
  },
  configOptions: [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select' as const,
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
      type: 'select' as const,
      currentValue: 'low',
      // Only the current model's efforts.
      options: [
        { value: 'low', name: 'Low' },
        { value: 'xhigh', name: 'XHigh' },
      ],
    },
  ],
};

describe('ACP capability normalization', () => {
  it('reads the complete legacy model state used for model switching', () => {
    expect(readLegacySessionModelState(codexSessionResponse)).toEqual({
      currentModelId: 'gpt-5.6-sol[xhigh]',
      availableModels: [
        {
          modelId: 'gpt-5.6-sol[low]',
          name: 'GPT-5.6-Sol (low)',
          description: undefined,
        },
        {
          modelId: 'gpt-5.6-sol[xhigh]',
          name: 'GPT-5.6-Sol (xhigh)',
          description: undefined,
        },
        {
          modelId: 'gpt-5.4-mini[low]',
          name: 'GPT-5.4-Mini (low)',
          description: undefined,
        },
      ],
    });
  });

  it('recovers per-model reasoning efforts the config options cannot express', () => {
    const capabilities = normalizeAcpSessionCapabilities(codexSessionResponse, {
      agent: { cliType: 'builtin', agentType: 'codex' },
    });

    // configOptions still win for the model list itself (clean model ids).
    expect(capabilities.models.map((model) => model.modelId)).toEqual([
      'gpt-5.6-sol',
      'gpt-5.4-mini',
    ]);
    // ...and the legacy combination list becomes the model-independent view,
    // so a caller selecting gpt-5.4-mini can be told it has no `xhigh`.
    expect(capabilities.modelReasoningEfforts).toEqual({
      'gpt-5.6-sol': ['low', 'xhigh'],
      'gpt-5.4-mini': ['low'],
    });
  });

  it("does not read another agent's bracketed model ids as effort ladders", () => {
    /* Claude lists context-window variants with the same bracket syntax Codex
       uses for effort (`opus[1m]`); reading them as a ladder would rebuild
       Claude's effort picker to the sole value `1m`. */
    const capabilities = normalizeAcpSessionCapabilities(
      {
        modes: { availableModes: [] },
        models: {
          currentModelId: 'opus',
          availableModels: [
            { modelId: 'opus', name: 'Opus' },
            { modelId: 'opus[1m]', name: 'Opus (1M context)' },
          ],
        },
      },
      { agent: { cliType: 'builtin', agentType: 'claude' } }
    );

    expect(capabilities.modelReasoningEfforts).toBeUndefined();
    expect(capabilities.models.map((model) => model.modelId)).toEqual(['opus', 'opus[1m]']);
  });

  it('omits the breakdown for agents that do not publish model/effort combinations', () => {
    const capabilities = normalizeAcpSessionCapabilities({
      modes: { availableModes: [] },
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'opus',
          options: [
            { value: 'opus', name: 'Opus' },
            { value: 'sonnet', name: 'Sonnet' },
          ],
        },
      ],
    });

    expect(capabilities.modelReasoningEfforts).toBeUndefined();
    expect(capabilities.models.map((model) => model.modelId)).toEqual(['opus', 'sonnet']);
  });

  it('reads the Lody per-model reasoning-effort map published on the session response meta', () => {
    const capabilities = normalizeAcpSessionCapabilities({
      modes: { availableModes: [] },
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'grok-4.6',
          options: [
            { value: 'grok-4.6', name: 'Grok 4.6' },
            { value: 'grok-4.5', name: 'Grok 4.5' },
          ],
        },
      ],
      _meta: {
        lody: {
          modelReasoningEfforts: {
            'grok-4.6': ['xhigh', 'high', 'medium', 'low'],
            'grok-4.5': ['high', 'medium', 'low'],
          },
        },
      },
    });

    expect(capabilities.modelReasoningEfforts).toEqual({
      'grok-4.6': ['xhigh', 'high', 'medium', 'low'],
      'grok-4.5': ['high', 'medium', 'low'],
    });
  });

  it('ignores a malformed Lody reasoning-effort map', () => {
    const capabilities = normalizeAcpSessionCapabilities({
      modes: { availableModes: [] },
      _meta: { lody: { modelReasoningEfforts: { 'grok-4.6': 'xhigh' } } },
    });

    expect(capabilities.modelReasoningEfforts).toBeUndefined();
  });

  it('preserves acknowledged steering support and config policy discovered from the live client', () => {
    const activeCaps = normalizeAcpSessionCapabilities(
      { modes: { availableModes: [] } },
      { acknowledgedSteer: true, steerConfigPolicy: 'active' }
    );
    expect(activeCaps.acknowledgedSteer).toBe(true);
    expect(activeCaps.steerConfigPolicy).toBe('active');

    const applyCaps = normalizeAcpSessionCapabilities(
      { modes: { availableModes: [] } },
      { acknowledgedSteer: true, steerConfigPolicy: 'apply' }
    );
    expect(applyCaps.steerConfigPolicy).toBe('apply');

    const unsupportedCaps = normalizeAcpSessionCapabilities(
      { modes: { availableModes: [] } },
      { acknowledgedSteer: false, steerConfigPolicy: 'active' }
    );
    expect(unsupportedCaps.acknowledgedSteer).toBe(false);
    expect(unsupportedCaps.steerConfigPolicy).toBeUndefined();
  });

  it('backfills legacy modes and modelReasoningEfforts for ACP v2 responses without top-level modes/models', () => {
    const codexV2 = normalizeAcpSessionCapabilities(
      {
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'gpt-6.2-sol',
            options: [
              { value: 'gpt-6.2-sol', name: '6.2 Sol' },
              { value: 'gpt-6.2-astra', name: '6.2 Astra' },
            ],
          },
          {
            id: 'mode',
            name: 'Mode',
            category: 'mode',
            type: 'select',
            currentValue: 'agent',
            options: [
              { value: 'read-only', name: 'Read-only', description: 'Ask first' },
              { value: 'agent-full-access', name: 'Full access' },
            ],
          },
        ],
        _meta: {
          'ai.lody/model_capabilities': {
            version: 1,
            models: {
              'gpt-6.2-sol': { effortValues: ['low', 'medium'], fastMode: false },
              'gpt-6.2-astra': { effortValues: ['medium', 'high', 'xhigh'], fastMode: true },
            },
          },
        },
      },
      { agent: { cliType: 'builtin', agentType: 'codex' } }
    );

    expect(codexV2.modes).toEqual([
      { id: 'read-only', name: 'Read-only', description: 'Ask first' },
      { id: 'agent-full-access', name: 'Full access', description: undefined },
    ]);
    expect(codexV2.modelCapabilities).toEqual({
      'gpt-6.2-sol': { effortValues: ['low', 'medium'], fastMode: false },
      'gpt-6.2-astra': { effortValues: ['medium', 'high', 'xhigh'], fastMode: true },
    });
    expect(codexV2.modelReasoningEfforts).toEqual({
      'gpt-6.2-sol': ['low', 'medium'],
      'gpt-6.2-astra': ['medium', 'high', 'xhigh'],
    });

    const claudeV2 = normalizeAcpSessionCapabilities(
      {
        configOptions: [
          {
            id: 'mode',
            name: 'Mode',
            category: 'mode',
            type: 'select',
            currentValue: 'auto',
            options: [
              { value: 'default', name: 'Manual' },
              { value: 'auto', name: 'Auto' },
              { value: 'bypassPermissions', name: 'Bypass permissions' },
            ],
          },
        ],
        _meta: {
          lody: {
            modelCapabilities: {
              version: 1,
              models: {
                opus: { effortValues: ['low', 'high'], fastMode: true },
                haiku: { fastMode: false },
              },
            },
          },
        },
      },
      { agent: { cliType: 'builtin', agentType: 'claude' } }
    );

    expect(claudeV2.modes.map((m) => m.id)).toEqual(['default', 'auto', 'bypassPermissions']);
    expect(claudeV2.modelReasoningEfforts).toEqual({
      opus: ['default', 'low', 'high'],
      haiku: [],
    });

    // Agents with an explicit `_permission` selector + `interaction_mode` must not
    // backfill `interaction_mode` into legacy permission `modes`.
    const grokLike = normalizeAcpSessionCapabilities({
      configOptions: [
        {
          id: 'interaction_mode',
          name: 'Interaction',
          category: 'mode',
          type: 'select',
          currentValue: 'agent',
          options: [{ value: 'agent', name: 'Agent' }],
        },
        {
          id: 'permission_mode',
          name: 'Permission',
          category: '_permission',
          type: 'select',
          currentValue: 'ask',
          options: [{ value: 'ask', name: 'Ask' }],
        },
      ],
    });
    expect(grokLike.modes).toEqual([]);
  });
});

it('preserves the runtime quota declaration including push-only support', () => {
  expect(
    normalizeAcpSessionCapabilities({}, { rateLimits: { version: 1, query: true } }).rateLimits
  ).toEqual({ version: 1, query: true });
  expect(normalizeAcpSessionCapabilities({}, { rateLimits: { version: 1 } }).rateLimits).toEqual({
    version: 1,
  });
  expect(normalizeAcpSessionCapabilities({}).rateLimits).toBeUndefined();
});

it('keeps native Antigravity declarations authoritative and does not enable custom namesakes', () => {
  const agent = { cliType: 'builtin', agentType: 'antigravity' };
  expect(
    normalizeAcpSessionCapabilities({}, { agent, rateLimits: { version: 1 } }).rateLimits
  ).toEqual({ version: 1 });
  for (const other of [
    { cliType: 'custom', agentType: 'antigravity' },
    { cliType: 'custom', agentType: 'antigravity-acp' },
    { cliType: 'registry', agentType: 'another-agent' },
  ])
    expect(normalizeAcpSessionCapabilities({}, { agent: other }).rateLimits).toBeUndefined();
});
