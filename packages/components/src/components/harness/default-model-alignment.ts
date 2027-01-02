import type { SorbetModel } from './store';

export interface AlignSorbetDefaultModelInput {
  models: readonly SorbetModel[];
  /** Previous default `agentType` in this workspace (e.g. `'claude'`, `'codex'`), if known. */
  previousAgentType?: string | null;
  /** Provider IDs that hold explicit stored credentials in `~/.sorbet/credentials.json`. */
  connectedProviderIds?: readonly string[];
}

const AMBIENT_IAM_PROVIDERS = new Set(['amazon-bedrock', 'google-vertex']);

const ORIGIN_PROVIDER_AFFINITY: Record<string, readonly string[]> = {
  claude: ['anthropic'],
  codex: ['openai-codex', 'openai'],
  deepseek: ['deepseek'],
  kimi: ['kimi-coding', 'moonshotai', 'moonshotai-cn'],
  grok: ['xai'],
  gemini: ['google', 'google-gemini-cli', 'anthropic'],
  antigravity: ['google', 'google-gemini-cli', 'anthropic'],
};

const ORIGIN_MODEL_FAMILY_PATTERN: Record<string, RegExp> = {
  claude: /(?:^|[./_-])claude(?:$|[./_-])/iu,
  codex: /(?:^|[./_-])(?:gpt-(?:[5-9]|\d{2})|gpt-4\.1|codex|o3|o4)(?:$|[./_0-9-])/iu,
  deepseek: /(?:^|[./_-])deepseek(?:$|[./_-])/iu,
  kimi: /(?:^|[./_-])(?:kimi|moonshot)(?:$|[./_-])/iu,
  grok: /(?:^|[./_-])grok(?:$|[./_-])/iu,
  gemini: /(?:^|[./_-])gemini(?:$|[./_-])/iu,
  antigravity: /(?:^|[./_-])(?:gemini|claude)(?:$|[./_-])/iu,
};

function stripSnapshotDates(modelId: string): string {
  return modelId.replace(/(?:^|[-.])20\d{6}(?=$|[-.])/gu, '');
}

function parseVersionBonus(modelId: string, pattern: RegExp): number {
  const match = pattern.exec(stripSnapshotDates(modelId));
  if (!match) return 0;
  const major = Number.parseInt(match[1] ?? '0', 10);
  const rawMinor = match[2] !== undefined ? Number.parseInt(match[2], 10) : 0;
  const minor = Number.isFinite(rawMinor) && rawMinor < 10_000 ? rawMinor : 0;
  if (!Number.isFinite(major) || major >= 10_000) return 0;
  return Math.min(95, major * 10 + minor);
}

function scoreCodingFlagshipQuality(modelId: string): number {
  const id = modelId.toLowerCase();
  let score = 0;

  // Prefer cross-region `global.` profiles over unprefixed IDs and penalize single-region Bedrock profiles.
  if (id.startsWith('global.')) {
    score += 25;
  } else if (/^(?:apac|au|ca|eu|in|jp|us|us-gov)\./u.test(id)) {
    score -= 35;
  }

  // Penalize dated snapshots and preview/experimental builds behind stable aliases.
  if (/(?:^|[-.])20\d{6}(?:$|[-.])/u.test(id)) {
    score -= 70;
  } else if (id.includes('preview') || id.includes('experimental')) {
    score -= 45;
  }

  // Penalize non-coding, novelty, deep-research, specialized tool-only, multimodal-only, and tiny tiers.
  if (/(?:^|[./_-])(?:fable|story|creative|roleplay)(?:$|[./_0-9-])/u.test(id)) {
    score -= 800;
  }
  if (/deep-research|research-preview/u.test(id)) {
    score -= 800;
  }
  if (/computer-use|customtools|robotics|(?:^|[./_-])gemma-/u.test(id)) {
    score -= 650;
  }
  if (
    /(?:^|[./_-])(?:realtime|audio|tts|transcribe|whisper|image|imagen|dall-e|embedding|moderation)(?:$|[./_0-9-])/u.test(
      id
    )
  ) {
    score -= 900;
  }
  if (/chat-latest$/u.test(id)) {
    score -= 450;
  }
  if (
    /(?:^|[./_-])(?:nano|micro|lite|mini|haiku|flash-lite|small|8b|7b|3b|1b)(?:$|[./_0-9-])/u.test(
      id
    )
  ) {
    score -= 220;
  }

  // Anthropic coding flagships
  if (/claude-sonnet-(\d+)(?:[-.](\d+))?/u.test(id)) {
    score += 520 + parseVersionBonus(id, /claude-sonnet-(\d+)(?:[-.](\d+))?/u);
  } else if (/claude-(\d+)[-._](\d+)-sonnet/u.test(id)) {
    score += 510 + parseVersionBonus(id, /claude-(\d+)[-._](\d+)-sonnet/u);
  } else if (/claude-opus-(\d+)(?:[-.](\d+))?/u.test(id)) {
    score += 480 + parseVersionBonus(id, /claude-opus-(\d+)(?:[-.](\d+))?/u);
  }

  // OpenAI / Codex coding flagships
  if (/gpt-(\d+)(?:\.(\d+))?-codex/u.test(id)) {
    score += 535 + parseVersionBonus(id, /gpt-(\d+)(?:\.(\d+))?-codex/u);
  } else if (/(?:^|[./_-])codex-mini/u.test(id)) {
    score += 360;
  } else if (/gpt-([5-9]|\d{2})(?:\.(\d+))?/u.test(id)) {
    score += 490 + parseVersionBonus(id, /gpt-([5-9]|\d{2})(?:\.(\d+))?/u);
  } else if (/gpt-4\.1(?!-(?:mini|nano))/u.test(id)) {
    score += 430;
  } else if (/(?:^|[./_-])o3(?:-pro)?(?:$|[./_-])/u.test(id)) {
    score += 420;
  }

  // Google Gemini coding flagships
  if (/gemini-pro-latest/u.test(id)) {
    score += 520;
  } else if (/gemini-(\d+)(?:\.(\d+))?-pro/u.test(id)) {
    score += 500 + parseVersionBonus(id, /gemini-(\d+)(?:\.(\d+))?-pro/u);
  } else if (
    /gemini-([4-9]|\d{2})(?:[.-](\d+))?/u.test(id) &&
    !id.includes('flash') &&
    !id.includes('lite')
  ) {
    score += 505 + parseVersionBonus(id, /gemini-([4-9]|\d{2})(?:[.-](\d+))?/u);
  } else if (/gemini-(\d+)(?:\.(\d+))?-flash(?!-lite)/u.test(id)) {
    score += 360 + parseVersionBonus(id, /gemini-(\d+)(?:\.(\d+))?-flash/u);
  }

  // DeepSeek coding flagships
  if (/deepseek-v(\d+)(?:[-.](\d+))?(?:-pro)?/u.test(id)) {
    const proBonus = id.includes('-pro') ? 25 : 0;
    score += 490 + proBonus + parseVersionBonus(id, /deepseek-v(\d+)(?:[-.](\d+))?/u);
  } else if (/deepseek-(?:chat|coder|v3)/u.test(id)) {
    score += 470;
  } else if (/deepseek-(?:reasoner|r1)/u.test(id)) {
    score += 430;
  }

  // Kimi / Moonshot coding flagships
  if (/kimi-for-coding/u.test(id)) {
    score += 520;
  } else if (/kimi-k(\d+)/u.test(id)) {
    const highspeedPenalty = id.includes('highspeed') ? -20 : 0;
    score += 480 + highspeedPenalty + parseVersionBonus(id, /kimi-k(\d+)(?:[.-](\d+))?/u);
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
 * explicit provider connections unless explicitly stored in `credentials.json`.
 */
export function selectInitialSorbetDefaultModel({
  models,
  previousAgentType,
  connectedProviderIds,
}: AlignSorbetDefaultModelInput): string | null {
  if (models.length === 0) return null;

  const normalizedOrigin = previousAgentType?.trim().toLowerCase() ?? '';
  const preferredProviders = ORIGIN_PROVIDER_AFFINITY[normalizedOrigin] ?? [];
  const preferredFamilyPattern = ORIGIN_MODEL_FAMILY_PATTERN[normalizedOrigin];
  const explicitlyConnected = new Set(
    (connectedProviderIds ?? []).map((providerId) => providerId.trim().toLowerCase())
  );

  let best: SorbetModel | null = null;
  let bestScore = Number.NEGATIVE_INFINITY;

  for (const candidate of models) {
    const providerId = candidate.providerId.toLowerCase();
    const isAmbientIam =
      AMBIENT_IAM_PROVIDERS.has(providerId) && !explicitlyConnected.has(providerId);
    let tierScore = isAmbientIam ? 0 : 1000;

    const providerRank = preferredProviders.indexOf(providerId);
    if (providerRank >= 0 && !isAmbientIam) {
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
