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
  codex: /(?:^|[./_-])(?:gpt-|codex|o[134](?:$|[-.]))/iu,
  deepseek: /(?:^|[./_-])deepseek(?:$|[./_-])/iu,
  kimi: /(?:^|[./_-])(?:kimi|moonshot)(?:$|[./_-])/iu,
  grok: /(?:^|[./_-])grok(?:$|[./_-])/iu,
  gemini: /(?:^|[./_-])gemini(?:$|[./_-])/iu,
  antigravity: /(?:^|[./_-])(?:gemini|claude)(?:$|[./_-])/iu,
};

/**
 * Default chat model per provider, mirrored from
 * `@earendil-works/pi-coding-agent`'s `defaultModelPerProvider` (1.6.0),
 * except `deepseek`: the catalog's `deepseek-flash` is DeepSeek V4.1 Flash,
 * newer than the map's V4 Pro. Keep in sync with the pi-ai catalog.
 */
const PREFERRED_MODEL_PER_PROVIDER: Readonly<Record<string, string>> = {
  'amazon-bedrock': 'us.anthropic.claude-opus-5-5',
  'ant-ling': 'Ring-2.6-1T',
  anthropic: 'claude-opus-5-5',
  openai: 'gpt-6.2-sol',
  azure: 'gpt-6.2-sol',
  'openai-codex': 'gpt-6.2-sol',
  radius: 'balanced',
  nvidia: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  deepseek: 'deepseek-flash',
  google: 'gemini-4-argon',
  'google-vertex': 'gemini-4-argon',
  'github-copilot': 'gpt-6.1-sol',
  openrouter: 'moonshotai/kimi-k2.7-code',
  'vercel-ai-gateway': 'zai/glm-5.3',
  xai: 'grok-4.7',
  groq: 'openai/gpt-oss-120b',
  cerebras: 'gpt-oss-120b',
  zai: 'glm-5.3',
  'zai-coding-cn': 'glm-5.3',
  mistral: 'devstral-medium-latest',
  minimax: 'MiniMax-M3',
  'minimax-cn': 'MiniMax-M3',
  moonshotai: 'kimi-k2.7-code',
  'moonshotai-cn': 'kimi-k2.7-code',
  huggingface: 'moonshotai/Kimi-K2.7-Code',
  fireworks: 'accounts/fireworks/models/kimi-k3',
  together: 'moonshotai/Kimi-K3',
  baseten: 'zai-org/GLM-5.3',
  opencode: 'kimi-k2.7-code',
  'opencode-go': 'kimi-k3.1-pro',
  'kimi-coding': 'kimi-for-coding',
  meta: 'muse-spark-1.3',
  'cloudflare-workers-ai': '@cf/moonshotai/kimi-k2.7-code',
  'cloudflare-ai-gateway': 'workers-ai/@cf/moonshotai/kimi-k2.7-code',
  'qwen-token-plan': 'qwen3.8-max',
  'qwen-token-plan-cn': 'qwen3.8-max',
  'qwen-token-plan-individual': 'qwen3.8-max',
  'qwen-token-plan-individual-cn': 'qwen3.8-max',
  xiaomi: 'mimo-v2.6-pro',
  'xiaomi-token-plan-cn': 'mimo-v2.6-pro',
  'xiaomi-token-plan-ams': 'mimo-v2.6-pro',
  'xiaomi-token-plan-sgp': 'mimo-v2.6-pro',
};

/**
 * Preferred model ids when one custom gateway (for example Magpie) serves
 * several vendors' models under a single provider id. Checked in order; the
 * first match wins, otherwise the first model of the origin family is used.
 */
const PREFERRED_MODEL_BY_ORIGIN: Record<string, readonly string[]> = {
  claude: ['claude-opus-5-5'],
  codex: ['gpt-6.2-sol'],
  deepseek: ['deepseek-flash', 'deepseek-v4.1-flash'],
  kimi: ['kimi-for-coding', 'kimi-k2.7-code'],
  grok: ['grok-4.7'],
  gemini: ['gemini-4-argon'],
  antigravity: ['gemini-4-argon', 'claude-opus-5-5'],
};

function pickProviderDefault(
  providerId: string,
  models: readonly SorbetModel[]
): SorbetModel | undefined {
  const lowerProvider = providerId.toLowerCase();
  const providerModels = models.filter((model) => model.providerId.toLowerCase() === lowerProvider);
  if (providerModels.length === 0) return undefined;

  const preferredId = PREFERRED_MODEL_PER_PROVIDER[lowerProvider];
  if (preferredId !== undefined) {
    const preferred = providerModels.find((model) => model.modelId === preferredId);
    if (preferred !== undefined) return preferred;
  }
  return providerModels[0];
}

/**
 * Picks an initial default model for a newly configured Lody Agent instance:
 * the origin agent's provider first, then a custom gateway's model of the
 * origin vendor family, using the provider's known default id when present
 * and otherwise that provider's (or family's) first available model.
 * Ambient cloud IAM providers (`amazon-bedrock`, `google-vertex`) stay behind
 * explicit provider connections unless the user stored credentials for them.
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
  const isAmbient = (model: SorbetModel) =>
    AMBIENT_IAM_PROVIDERS.has(model.providerId.toLowerCase()) &&
    !explicitlyConnected.has(model.providerId.toLowerCase());
  const nonAmbient = models.filter((model) => !isAmbient(model));

  for (const providerId of preferredProviders) {
    if (AMBIENT_IAM_PROVIDERS.has(providerId) && !explicitlyConnected.has(providerId)) continue;
    const candidate = pickProviderDefault(providerId, nonAmbient.length > 0 ? nonAmbient : models);
    if (candidate !== undefined) return candidate.selector;
  }

  if (preferredFamilyPattern !== undefined) {
    const familyModels = nonAmbient.filter((model) => preferredFamilyPattern.test(model.modelId));
    if (familyModels.length > 0) {
      for (const preferredId of PREFERRED_MODEL_BY_ORIGIN[normalizedOrigin] ?? []) {
        const preferred = familyModels.find((model) =>
          model.modelId.toLowerCase().endsWith(preferredId)
        );
        if (preferred !== undefined) return preferred.selector;
      }
      return familyModels[0]?.selector ?? null;
    }
  }

  const candidates = nonAmbient.length > 0 ? nonAmbient : models;
  const firstProviderId = candidates[0]?.providerId;
  if (firstProviderId === undefined) return null;
  return (
    pickProviderDefault(firstProviderId, candidates)?.selector ?? candidates[0].selector ?? null
  );
}
