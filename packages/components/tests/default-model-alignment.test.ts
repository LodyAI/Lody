import { describe, expect, it } from 'vitest';

import { selectInitialSorbetDefaultModel } from '../src/components/harness/default-model-alignment';
import type { SorbetModel } from '../src/components/harness/store';

const model = (providerId: string, modelId: string, displayName = modelId): SorbetModel => ({
  selector: `${providerId}/${modelId}`,
  providerId,
  modelId,
  displayName,
});

describe('selectInitialSorbetDefaultModel', () => {
  it('aligns a Claude Code user to an Anthropic coding flagship over novelty and ambient IAM models', () => {
    const models = [
      model('amazon-bedrock', 'amazon.nova-2-lite-v1:0', 'Amazon Nova 2 Lite'),
      model('anthropic', 'claude-fable-5', 'Claude Fable 5'),
      model('anthropic', 'claude-haiku-4-5', 'Claude Haiku 4.5'),
      model('anthropic', 'claude-sonnet-4-6', 'Claude Sonnet 4.6'),
      model('openai', 'gpt-5.2-codex', 'GPT-5.2 Codex'),
    ];

    expect(
      selectInitialSorbetDefaultModel({
        models,
        previousAgentType: 'claude',
      })
    ).toBe('anthropic/claude-sonnet-4-6');
  });

  it('aligns a Codex user to an OpenAI coding flagship over chat-latest and deep-research variants', () => {
    const models = [
      model('anthropic', 'claude-sonnet-4-6', 'Claude Sonnet 4.6'),
      model('openai', 'gpt-5-chat-latest', 'GPT-5 Chat Latest'),
      model('openai', 'o4-mini-deep-research', 'o4-mini Deep Research'),
      model('openai', 'gpt-5.1', 'GPT-5.1'),
      model('openai-codex', 'gpt-5.2-codex', 'GPT-5.2 Codex'),
    ];

    expect(
      selectInitialSorbetDefaultModel({
        models,
        previousAgentType: 'codex',
      })
    ).toBe('openai-codex/gpt-5.2-codex');
  });

  it.each([
    ['deepseek', 'deepseek/deepseek-v4-pro'],
    ['kimi', 'kimi-coding/kimi-for-coding'],
    ['grok', 'xai/grok-4'],
    ['antigravity', 'google/gemini-2.5-pro'],
  ])('aligns %s users to their matching coding flagship (%s)', (previousAgentType, expected) => {
    const models = [
      model('amazon-bedrock', 'amazon.nova-2-lite-v1:0'),
      model('deepseek', 'deepseek-v4-pro'),
      model('kimi-coding', 'kimi-for-coding'),
      model('xai', 'grok-4'),
      model('google', 'gemini-2.5-flash-lite'),
      model('google', 'gemini-2.5-pro'),
    ];

    expect(
      selectInitialSorbetDefaultModel({
        models,
        previousAgentType,
      })
    ).toBe(expected);
  });

  it('matches origin vendor family across Magpie or custom gateway model IDs', () => {
    const models = [
      model('magpie', 'gpt-5.2-codex', 'GPT-5.2 Codex'),
      model('magpie', 'claude-fable-5', 'Claude Fable 5'),
      model('magpie', 'claude-sonnet-4-6', 'Claude Sonnet 4.6'),
    ];

    expect(
      selectInitialSorbetDefaultModel({
        models,
        previousAgentType: 'claude',
      })
    ).toBe('magpie/claude-sonnet-4-6');
    expect(
      selectInitialSorbetDefaultModel({
        models,
        previousAgentType: 'codex',
      })
    ).toBe('magpie/gpt-5.2-codex');
  });

  it('deprioritizes ambient cloud IAM behind explicit providers and picks a coding flagship fallback', () => {
    const withExplicit = [
      model('amazon-bedrock', 'anthropic.claude-sonnet-4-6-v1:0'),
      model('amazon-bedrock', 'amazon.nova-2-lite-v1:0'),
      model('openai', 'gpt-5-nano'),
      model('openai', 'gpt-5.2'),
    ];
    expect(selectInitialSorbetDefaultModel({ models: withExplicit })).toBe('openai/gpt-5.2');

    const bedrockOnly = [
      model('amazon-bedrock', 'amazon.nova-2-lite-v1:0'),
      model('amazon-bedrock', 'anthropic.claude-sonnet-4-6-v1:0'),
    ];
    expect(selectInitialSorbetDefaultModel({ models: bedrockOnly })).toBe(
      'amazon-bedrock/anthropic.claude-sonnet-4-6-v1:0'
    );
  });
});
