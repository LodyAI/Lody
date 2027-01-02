// https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json

export type Price = {
  inputCostPerToken: number;
  outputCostPerToken: number;
  cacheReadInputTokenCost: number;
};

export const PRICE_DATA: { [key: string]: Price } = {
  // https://developers.openai.com/api/docs/pricing (Standard, short context)
  'gpt-6.3-astra': {
    inputCostPerToken: 8e-6,
    cacheReadInputTokenCost: 4e-7,
    outputCostPerToken: 4e-5,
  },
  'gpt-6.2-astra': {
    inputCostPerToken: 8e-6,
    cacheReadInputTokenCost: 4e-7,
    outputCostPerToken: 4e-5,
  },
  'gpt-6.2-sol': {
    inputCostPerToken: 2e-6,
    cacheReadInputTokenCost: 1e-7,
    outputCostPerToken: 1e-5,
  },
  'gpt-6-astra': {
    inputCostPerToken: 1e-5,
    cacheReadInputTokenCost: 1e-6,
    outputCostPerToken: 5e-5,
  },
  'gpt-6.1-sol': {
    inputCostPerToken: 2e-6,
    cacheReadInputTokenCost: 1e-7,
    outputCostPerToken: 1e-5,
  },
  'gpt-6-sol': {
    inputCostPerToken: 2e-6,
    cacheReadInputTokenCost: 2e-7,
    outputCostPerToken: 1e-5,
  },
  'gpt-6-luna': {
    inputCostPerToken: 1e-7,
    cacheReadInputTokenCost: 1e-8,
    outputCostPerToken: 5e-7,
  },
  'gpt-5.6': {
    inputCostPerToken: 5e-6,
    cacheReadInputTokenCost: 5e-7,
    outputCostPerToken: 3e-5,
  },
  'gpt-5.6-sol': {
    inputCostPerToken: 5e-6,
    cacheReadInputTokenCost: 5e-7,
    outputCostPerToken: 3e-5,
  },
  'gpt-5.6-terra': {
    inputCostPerToken: 2.5e-6,
    cacheReadInputTokenCost: 2.5e-7,
    outputCostPerToken: 1.5e-5,
  },
  'gpt-5.6-luna': {
    inputCostPerToken: 1e-6,
    cacheReadInputTokenCost: 1e-7,
    outputCostPerToken: 6e-6,
  },
  'gpt-5.5': {
    inputCostPerToken: 5e-6,
    cacheReadInputTokenCost: 5e-7,
    outputCostPerToken: 3e-5,
  },
  'gpt-5.4': {
    inputCostPerToken: 2.5e-6,
    cacheReadInputTokenCost: 2.5e-7,
    outputCostPerToken: 1.5e-5,
  },
  'gpt-5.3-codex-spark': {
    inputCostPerToken: 1.75e-6,
    cacheReadInputTokenCost: 1.75e-7,
    outputCostPerToken: 1.4e-5,
  },
  'gpt-5.3-codex': {
    inputCostPerToken: 1.75e-6,
    cacheReadInputTokenCost: 1.75e-7,
    outputCostPerToken: 1.4e-5,
  },
  'gpt-5.2-codex': {
    inputCostPerToken: 1.75e-6,
    cacheReadInputTokenCost: 1.75e-7,
    outputCostPerToken: 1.4e-5,
  },
  'gpt-5.1-codex': {
    inputCostPerToken: 1.25e-6,
    cacheReadInputTokenCost: 1.25e-7,
    outputCostPerToken: 1e-5,
  },
  'gpt-5.1-codex-max': {
    inputCostPerToken: 1.25e-6,
    cacheReadInputTokenCost: 1.25e-7,
    outputCostPerToken: 1e-5,
  },
  'gpt-5.1-codex-mini': {
    inputCostPerToken: 2.5e-7,
    cacheReadInputTokenCost: 2.5e-8,
    outputCostPerToken: 2e-6,
  },
  'gpt-5.2': {
    inputCostPerToken: 1.75e-6,
    cacheReadInputTokenCost: 1.75e-7,
    outputCostPerToken: 1.4e-5,
  },
  // https://www.kimi.com/resources/kimi-k2-7-code-pricing
  'kimi-for-coding': {
    inputCostPerToken: 0.95e-6,
    cacheReadInputTokenCost: 0.19e-6,
    outputCostPerToken: 4e-6,
  },
  'kimi-for-coding-highspeed': {
    inputCostPerToken: 0.95e-6,
    cacheReadInputTokenCost: 0.19e-6,
    outputCostPerToken: 8e-6,
  },
  // https://ai.google.dev/gemini-api/docs/pricing (Standard)
  'gemini-4-carbon': {
    inputCostPerToken: 4e-6,
    cacheReadInputTokenCost: 2e-7,
    outputCostPerToken: 2e-5,
  },
  'gemini-4-neon': {
    inputCostPerToken: 3e-6,
    cacheReadInputTokenCost: 1.5e-7,
    outputCostPerToken: 1.5e-5,
  },
  'gemini-4-hydrogen': {
    inputCostPerToken: 1.5e-6,
    cacheReadInputTokenCost: 7.5e-8,
    outputCostPerToken: 7.5e-6,
  },
  'gemini-helium': {
    inputCostPerToken: 1.5e-6,
    cacheReadInputTokenCost: 7.5e-8,
    outputCostPerToken: 7.5e-6,
  },
};
