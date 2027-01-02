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
  it('aligns a Claude Code user to the Anthropic provider default (Opus) over other Anthropic models and ambient IAM models', () => {
    const models = [
      model('amazon-bedrock', 'amazon.nova-2-lite-v1:0', 'Amazon Nova 2 Lite'),
      model('anthropic', 'claude-fable-5-2', 'Claude Fable 5.2'),
      model('anthropic', 'claude-haiku-5-5', 'Claude Haiku 5.5'),
      model('anthropic', 'claude-sonnet-5-5', 'Claude Sonnet 5.5'),
      model('anthropic', 'claude-opus-5-5', 'Claude Opus 5.5'),
      model('openai', 'gpt-6.2-sol', 'GPT-6.2 Sol'),
    ];

    expect(
      selectInitialSorbetDefaultModel({
        models,
        previousAgentType: 'claude',
      })
    ).toBe('anthropic/claude-opus-5-5');
  });

  it('falls back to the preferred provider first available model when its known default is absent', () => {
    const models = [
      model('anthropic', 'claude-sonnet-4-8', 'Claude Sonnet 4.8'),
      model('anthropic', 'claude-opus-4-8', 'Claude Opus 4.8'),
    ];

    expect(
      selectInitialSorbetDefaultModel({
        models,
        previousAgentType: 'claude',
      })
    ).toBe('anthropic/claude-sonnet-4-8');
  });

  it('aligns a Codex user to the OpenAI provider default (Sol) over Astra/Luna/legacy and chat-latest', () => {
    const models = [
      model('openai-codex', 'gpt-6.2-sol', 'GPT-6.2 Sol'),
      model('openai-codex', 'gpt-6.2-astra', 'GPT-6.2 Astra'),
      model('openai-codex', 'gpt-6.2-luna', 'GPT-6.2 Luna'),
      model('openai', 'gpt-5-chat-latest', 'GPT-5 Chat Latest'),
      model('openai', 'o4-mini-deep-research', 'o4-mini Deep Research'),
      model('openai', 'gpt-5.4', 'GPT-5.4'),
    ];

    expect(
      selectInitialSorbetDefaultModel({
        models,
        previousAgentType: 'codex',
      })
    ).toBe('openai-codex/gpt-6.2-sol');
  });

  it('falls back to the first OpenAI model when the provider default is absent', () => {
    const models = [
      model('openai-codex', 'gpt-6.2-luna', 'GPT-6.2 Luna'),
      model('openai-codex', 'gpt-6.2-astra', 'GPT-6.2 Astra'),
    ];

    expect(
      selectInitialSorbetDefaultModel({
        models,
        previousAgentType: 'codex',
      })
    ).toBe('openai-codex/gpt-6.2-luna');
  });

  it.each([
    ['deepseek', 'deepseek/deepseek-flash'],
    ['kimi', 'kimi-coding/kimi-for-coding'],
    ['grok', 'xai/grok-4.7'],
    ['antigravity', 'google/gemini-4-argon'],
  ])('aligns %s users to their matching provider default (%s)', (previousAgentType, expected) => {
    const models = [
      model('amazon-bedrock', 'amazon.nova-2-lite-v1:0'),
      model('deepseek', 'deepseek-flash', 'DeepSeek V4.1 Flash'),
      model('deepseek', 'deepseek-v4-pro', 'DeepSeek V4 Pro'),
      model('kimi-coding', 'kimi-for-coding'),
      model('xai', 'grok-4.7'),
      model('google', 'gemini-2.5-flash-lite'),
      model('google', 'gemini-2.5-pro'),
      model('google', 'gemini-pro-latest'),
      model('google', 'gemini-4-argon'),
    ];

    expect(
      selectInitialSorbetDefaultModel({
        models,
        previousAgentType,
      })
    ).toBe(expected);
  });

  it('uses the vendor-preferred model on a custom gateway instead of the older or fast DeepSeek variant', () => {
    const models = [
      model('magpie', 'deepseek-v4.1-flash-fast', 'DeepSeek V4.1 Flash Fast'),
      model('magpie', 'deepseek-v4.1-flash', 'DeepSeek V4.1 Flash'),
      model('magpie', 'deepseek-v4-pro', 'DeepSeek V4 Pro'),
    ];

    expect(
      selectInitialSorbetDefaultModel({
        models,
        previousAgentType: 'deepseek',
      })
    ).toBe('magpie/deepseek-v4.1-flash');
  });

  it('matches origin vendor family across Magpie or custom gateway model IDs', () => {
    const models = [
      model('magpie', 'gpt-6.2-sol', 'GPT-6.2 Sol'),
      model('magpie', 'gpt-6.2-astra', 'GPT-6.2 Astra'),
      model('magpie', 'claude-fable-5-2', 'Claude Fable 5.2'),
      model('magpie', 'claude-opus-5-5', 'Claude Opus 5.5'),
      model('magpie', 'claude-sonnet-5-5', 'Claude Sonnet 5.5'),
    ];

    expect(
      selectInitialSorbetDefaultModel({
        models,
        previousAgentType: 'claude',
      })
    ).toBe('magpie/claude-opus-5-5');
    expect(
      selectInitialSorbetDefaultModel({
        models,
        previousAgentType: 'codex',
      })
    ).toBe('magpie/gpt-6.2-sol');
  });

  it('deprioritizes ambient cloud IAM behind explicit providers and picks the provider default otherwise', () => {
    const withExplicit = [
      model('amazon-bedrock', 'anthropic.claude-sonnet-4-6-v1:0'),
      model('amazon-bedrock', 'amazon.nova-2-lite-v1:0'),
      model('openai', 'gpt-5-nano'),
      model('openai', 'gpt-6.2-sol'),
    ];
    expect(selectInitialSorbetDefaultModel({ models: withExplicit })).toBe('openai/gpt-6.2-sol');

    const bedrockOnly = [
      model('amazon-bedrock', 'amazon.nova-2-lite-v1:0'),
      model('amazon-bedrock', 'apac.anthropic.claude-sonnet-4-20250514-v1:0'),
      model('amazon-bedrock', 'anthropic.claude-sonnet-4-6-v1:0'),
      model('amazon-bedrock', 'us.anthropic.claude-opus-5-5'),
    ];
    expect(selectInitialSorbetDefaultModel({ models: bedrockOnly })).toBe(
      'amazon-bedrock/us.anthropic.claude-opus-5-5'
    );
  });

  it('honors explicitly stored Bedrock credentials and the vendor default on custom gateways', () => {
    expect(
      selectInitialSorbetDefaultModel({
        models: [
          model('amazon-bedrock', 'global.anthropic.claude-opus-5-5'),
          model('openai', 'gpt-5.2'),
        ],
        previousAgentType: 'claude',
        connectedProviderIds: ['amazon-bedrock'],
      })
    ).toBe('amazon-bedrock/global.anthropic.claude-opus-5-5');

    expect(
      selectInitialSorbetDefaultModel({
        models: [model('magpie', 'gpt-4.1'), model('magpie', 'gpt-6.2-sol')],
        previousAgentType: 'codex',
      })
    ).toBe('magpie/gpt-6.2-sol');

    expect(selectInitialSorbetDefaultModel({ models: [] })).toBeNull();
  });
});
