import type { SorbetModel } from './store';

export interface AlignSorbetDefaultModelInput {
  models: readonly SorbetModel[];
  /** Previous default `agentType` in this workspace (e.g. `'claude'`, `'codex'`), if known. */
  previousAgentType?: string | null;
}

const AMBIENT_IAM_PROVIDERS = new Set(['amazon-bedrock', 'google-vertex']);

const ORIGIN_PROVIDER_AFFINITY: Record<string, readonly string[]> = {
  claude: ['anthropic'],
  codex: ['openai-codex', 'openai'],
  deepseek: ['deepseek'],
  kimi: ['kimi-coding', 'moonshotai'],
  grok: ['xai'],
  gemini: ['google', 'google-gemini-cli', 'anthropic'],
  antigravity: ['google', 'google-gemini-cli', 'anthropic'],
};

const ORIGIN_MODEL_FAMILY_PATTERN: Record<string, RegExp> = {
  claude: /(?:^|[./_-])claude(?:$|[./_-])/iu,
  codex: /(?:^|[./_-])(?:gpt-5|gpt-4\.1|codex|o3|o4)(?:$|[./_0-9-])/iu,
  deepseek: /(?:^|[./_-])deepseek(?:$|[./_-])/iu,
  kimi: /(?:^|[./_-])(?:kimi|moonshot)(?:$|[./_-])/iu,
  grok: /(?:^|[./_-])grok(?:$|[./_-])/iu,
  gemini: /(?:^|[./_-])gemini(?:$|[./_-])/iu,
  antigravity: /(?:^|[./_-])(?:gemini|claude)(?:$|[./_-])/iu,
};

function parseVersionBonus(modelId: string, pattern: RegExp): number {
  const match = pattern.exec(modelId);
  if (!match) return 0;
  const major = Number.parseInt(match[1] ?? '0', 10);
  const minor = Number.parseInt(match[2] ?? '0', 10);
  if (!Number.isFinite(major)) return 0;
  return Math.min(80, major * 10 + (Number.isFinite(minor) ? minor : 0));
}

function scoreCodingFlagshipQuality(modelId: string): number {
  const id = modelId.toLowerCase();
  let score = 0;

  // Penalize non-coding, novelty, deep-research, multimodal-only, and tiny tiers.
  if (/(?:^|[./_-])(?:fable|story|creative|roleplay)(?:$|[./_0-9-])/u.test(id)) {
    score -= 800;
  }
  if (/deep-research|research-preview/u.test(id)) {
    score -= 800;
  }
  if (
    /(?:^|[./_-])(?:realtime|audio|tts|transcribe|whisper|image|imagen|dall-e|embedding|moderation)(?:$|[./_0-9-])/u.test(
      id
    )
  ) {
    score -= 1000;
  }
  if (/chat-latest/u.test(id)) {
    score -= 350;
  }
  if (/(?:^|[./_-])(?:nano|micro|lite)(?:$|[./_0-9:-])/u.test(id)) {
    score -= 450;
  }
  if (/(?:^|[./_-])(?:mini|haiku|flash)(?:$|[./_0-9:-])/u.test(id)) {
    score -= 220;
  }

  // Anthropic Claude coding flagships
  if (
    /claude-sonnet-(\d+)(?:[.-](\d+))?/u.test(id) ||
    /claude-(\d+)(?:[.-](\d+))?-sonnet/u.test(id)
  ) {
    score +=
      520 +
      Math.max(
        parseVersionBonus(id, /claude-sonnet-(\d+)(?:[.-](\d+))?/u),
        parseVersionBonus(id, /claude-(\d+)(?:[.-](\d+))?-sonnet/u)
      );
  } else if (
    /claude-opus-(\d+)(?:[.-](\d+))?/u.test(id) ||
    /claude-(\d+)(?:[.-](\d+))?-opus/u.test(id)
  ) {
    score +=
      460 +
      Math.max(
        parseVersionBonus(id, /claude-opus-(\d+)(?:[.-](\d+))?/u),
        parseVersionBonus(id, /claude-(\d+)(?:[.-](\d+))?-opus/u)
      );
  }

  // OpenAI / Codex coding flagships
  if (/gpt-(\d+)(?:\.(\d+))?[^/]*-codex/u.test(id) || /(?:^|[./_-])codex-/u.test(id)) {
    score += 530 + parseVersionBonus(id, /gpt-(\d+)(?:\.(\d+))?/u);
  } else if (/(?:^|[./_-])gpt-(\d+)(?:\.(\d+))?/u.test(id)) {
    score += 490 + parseVersionBonus(id, /gpt-(\d+)(?:\.(\d+))?/u);
  } else if (/(?:^|[./_-])o[34](?:$|[./_-])/u.test(id)) {
    score += 360;
  }

  // Google Gemini Pro flagships
  if (/gemini-(\d+)(?:\.(\d+))?-pro/u.test(id)) {
    score += 500 + parseVersionBonus(id, /gemini-(\d+)(?:\.(\d+))?-pro/u);
  }

  // DeepSeek coding flagships
  if (/deepseek-v(\d+)(?:[.-](\d+))?-pro/u.test(id)) {
    score += 500 + parseVersionBonus(id, /deepseek-v(\d+)(?:[.-](\d+))?/u);
  } else if (/deepseek-(?:chat|coder|v3)/u.test(id)) {
    score += 470;
  } else if (/deepseek-(?:reasoner|r1)/u.test(id)) {
    score += 430;
  }

  // Kimi / Moonshot coding flagships
  if (/kimi-for-coding/u.test(id)) {
    score += 520;
  } else if (/kimi-k(\d+)/u.test(id)) {
    score += 480 + parseVersionBonus(id, /kimi-k(\d+)(?:[.-](\d+))?/u);
  }

  // xAI Grok coding flagships
  if (/grok-code/u.test(id)) {
    score += 490;
  } else if (/grok-(\d+)(?:\.(\d+))?/u.test(id)) {
    score += 470 + parseVersionBonus(id, /grok-(\d+)(?:\.(\d+))?/u);
  }

  return score;
}

/**
 * Picks an initial coding-flagship model selector for a newly configured Lody Agent
 * instance, aligning to the user's previous default CLI harness family when available
 * and deprioritizing ambient cloud IAM (`amazon-bedrock`, `google-vertex`) behind
 * explicit provider connections.
 */
export function selectInitialSorbetDefaultModel({
  models,
  previousAgentType,
}: AlignSorbetDefaultModelInput): string | null {
  if (models.length === 0) return null;

  const normalizedOrigin = previousAgentType?.trim().toLowerCase() ?? '';
  const preferredProviders = ORIGIN_PROVIDER_AFFINITY[normalizedOrigin] ?? [];
  const preferredFamilyPattern = ORIGIN_MODEL_FAMILY_PATTERN[normalizedOrigin];

  let best: SorbetModel | null = null;
  let bestScore = Number.NEGATIVE_INFINITY;

  for (const candidate of models) {
    const providerId = candidate.providerId.toLowerCase();
    const isAmbientIam = AMBIENT_IAM_PROVIDERS.has(providerId);
    let tierScore = isAmbientIam ? 0 : 1000;

    const providerRank = preferredProviders.indexOf(providerId);
    if (providerRank >= 0) {
      tierScore = 3000 - providerRank * 50;
    } else if (!isAmbientIam && preferredFamilyPattern?.test(candidate.modelId)) {
      tierScore = 2500;
    }

    const totalScore = tierScore + scoreCodingFlagshipQuality(candidate.modelId);
    if (totalScore > bestScore) {
      bestScore = totalScore;
      best = candidate;
    }
  }

  return best?.selector ?? null;
}
