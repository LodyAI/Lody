import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { magpieProfileDirectory, syncCodexMagpieSkills, writeMagpieFile } from './magpie-profile';
import { join } from 'node:path';
import { z } from 'zod';
import { MAGPIE_TOKEN, normalizeMagpieGateway } from '@lody/shared';
import { mergeLoopbackNoProxy } from '@lody/shared/proxy-env';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';

const modelSchema = z.object({
  id: z
    .string()
    .min(1)
    .max(256)
    .regex(/^[^\s\p{Cc}]+$/u),
  // Model metadata is Magpie's relay of each vendor's own answer, with no closed
  // vocabulary or count. Only types are checked here, and the 2 MiB response limit
  // bounds size; a runtime with a closed vocabulary filters in its config builder.
  display_name: z.string().optional(),
  reasoning: z.boolean().optional(),
  supported_reasoning_levels: z.array(z.object({ effort: z.string() })).optional(),
  reasoning_levels: z.array(z.string()).optional(),
  // Safe integers only: larger numbers would render as invalid TOML exponents.
  context_window: z.number().int().positive().optional(),
  max_output_tokens: z.number().int().positive().optional(),
  max_tokens: z.number().int().positive().optional(),
  // Capability metadata is extended information, not an OpenAI list requirement.
  modalities: z.object({ input: z.array(z.string()).optional() }).optional(),
  native_endpoints: z.array(z.string()).optional(),
  magpie_prefers: z.string().optional(),
});
const catalogSchema = z.object({ data: z.array(z.unknown()).min(1).max(2048) });
export type MagpieModel = z.infer<typeof modelSchema>;

/** Missing capability metadata falls back to text-only, never to an image claim. */
const acceptsImageInput = (model: MagpieModel) =>
  model.modalities?.input?.includes('image') ?? false;

/** Validate each entry separately so one bad model names itself instead of the catalog. */
function parseMagpieCatalog(payload: unknown): MagpieModel[] {
  const catalog = catalogSchema.safeParse(payload);
  if (!catalog.success) throw new Error('Magpie returned an invalid or empty model catalog');
  const models: MagpieModel[] = [];
  const problems: string[] = [];
  catalog.data.data.forEach((entry, index) => {
    const parsed = modelSchema.safeParse(entry);
    if (parsed.success) {
      models.push(parsed.data);
      return;
    }
    const id =
      typeof entry === 'object' && entry !== null && 'id' in entry && typeof entry.id === 'string'
        ? ` ${entry.id}`
        : '';
    for (const issue of parsed.error.issues) {
      const field = issue.path.length ? issue.path.join('.') : '<entry>';
      problems.push(`data[${index}]${id}: ${field} ${issue.message}`);
    }
  });
  if (problems.length) {
    const shown = problems.slice(0, 3).join('; ');
    const rest = problems.length > 3 ? ` (+${problems.length - 3} more)` : '';
    throw new Error(`Magpie returned an invalid model catalog: ${shown}${rest}`);
  }
  return models;
}

/** Bound bytes before decoding; never follow a gateway redirect to a different service. */
async function readJson(url: string, signal: AbortSignal, fetcher: typeof fetch): Promise<unknown> {
  const response = await fetcher(url, {
    headers: { Authorization: `Bearer ${MAGPIE_TOKEN}` },
    redirect: 'error',
    signal,
  });
  if (!response.ok || !response.body) throw new Error('Magpie gateway is unavailable');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 2 * 1024 * 1024) throw new Error('Magpie catalog is too large');
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export async function readMagpieModels(
  gateway: string,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch
): Promise<MagpieModel[]> {
  const base = normalizeMagpieGateway(gateway);
  const bounded = AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]);
  const hello = z
    .object({ name: z.literal('magpie') })
    .safeParse(await readJson(`${base}/api/hello`, bounded, fetcher));
  if (!hello.success) throw new Error('The local endpoint is not Magpie');
  const models = parseMagpieCatalog(await readJson(`${base}/v1/models`, bounded, fetcher));
  if (new Set(models.map((m) => m.id)).size !== models.length)
    throw new Error('Magpie returned duplicate models');
  return models;
}

const PI_DEFAULT_MAX_OUTPUT_TOKENS = 16384;
const PI_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
type PiThinkingLevel = (typeof PI_THINKING_LEVELS)[number];

export const PI_ALLOWED_PROVIDERS_ENV = 'LODY_PI_ALLOWED_PROVIDERS';

/**
 * Built-in provider credential env vars that `@earendil-works/pi-ai` auto-discovers
 * from the host process environment. Stripped for Magpie-isolated Pi launches so
 * ambient host API keys cannot activate non-Magpie providers alongside `magpie`.
 */
const PI_BUILTIN_PROVIDER_AUTH_ENV_KEYS_LOWER = new Set(
  [
    'AI_GATEWAY_API_KEY',
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_IDENTITY_TOKEN',
    'ANTHROPIC_OAUTH_TOKEN',
    'ANT_LING_API_KEY',
    'AWS_ACCESS_KEY_ID',
    'AWS_BEARER_TOKEN_BEDROCK',
    'AWS_CONTAINER_CREDENTIALS_FULL_URI',
    'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
    'AWS_PROFILE',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_SESSION_TOKEN',
    'AWS_WEB_IDENTITY_TOKEN_FILE',
    'AZURE_OPENAI_API_KEY',
    'BASETEN_API_KEY',
    'CEREBRAS_API_KEY',
    'CLOUDFLARE_API_KEY',
    'COPILOT_GITHUB_TOKEN',
    'DEEPSEEK_API_KEY',
    'FIREWORKS_API_KEY',
    'GCLOUD_PROJECT',
    'GEMINI_API_KEY',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'GOOGLE_CLOUD_API_KEY',
    'GOOGLE_CLOUD_LOCATION',
    'GOOGLE_CLOUD_PROJECT',
    'GROQ_API_KEY',
    'KIMI_API_KEY',
    'META_API_KEY',
    'MINIMAX_API_KEY',
    'MINIMAX_CN_API_KEY',
    'MISTRAL_API_KEY',
    'MOONSHOT_API_KEY',
    'NVIDIA_API_KEY',
    'OPENAI_API_KEY',
    'OPENCODE_API_KEY',
    'OPENROUTER_API_KEY',
    'QWEN_TOKEN_PLAN_API_KEY',
    'QWEN_TOKEN_PLAN_CN_API_KEY',
    'QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY',
    'QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY',
    'QWEN_TOKEN_PLAN_TEAM_API_KEY',
    'QWEN_TOKEN_PLAN_TEAM_CN_API_KEY',
    'RADIUS_API_KEY',
    'TOGETHER_API_KEY',
    'TYPESAFE_API_KEY',
    'XAI_API_KEY',
    'XIAOMI_API_KEY',
    'XIAOMI_TOKEN_PLAN_AMS_API_KEY',
    'XIAOMI_TOKEN_PLAN_CN_API_KEY',
    'XIAOMI_TOKEN_PLAN_SGP_API_KEY',
    'ZAI_API_KEY',
    'ZAI_CODING_CN_API_KEY',
  ].map((key) => key.toLowerCase())
);

/** Removes ambient host provider API keys so Magpie-managed Pi exposes only Magpie models. */
export function scrubInheritedPiProviderAuthEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  let scrubbed: NodeJS.ProcessEnv | undefined;
  for (const key of Object.keys(env)) {
    if (!PI_BUILTIN_PROVIDER_AUTH_ENV_KEYS_LOWER.has(key.toLowerCase())) continue;
    scrubbed ??= { ...env };
    delete scrubbed[key];
  }
  return scrubbed ?? env;
}

function extractReasoningEfforts(model: MagpieModel): string[] {
  if (model.supported_reasoning_levels?.length) {
    return model.supported_reasoning_levels
      .map((level) => level.effort.trim())
      .filter((effort) => effort.length > 0);
  }
  return (model.reasoning_levels ?? [])
    .map((effort) => effort.trim())
    .filter((effort) => effort.length > 0);
}

function buildPiThinkingLevelMap(
  efforts: readonly string[]
): Record<PiThinkingLevel, string | null> | undefined {
  if (efforts.length === 0) return undefined;
  const byLower = new Map<string, string>();
  for (const effort of efforts) {
    const lower = effort.toLowerCase();
    if (!byLower.has(lower)) byLower.set(lower, effort);
  }
  const map = {} as Record<PiThinkingLevel, string | null>;
  let matchedCount = 0;
  for (const level of PI_THINKING_LEVELS) {
    const matched =
      level === 'off' ? (byLower.get('none') ?? byLower.get('off')) : byLower.get(level);
    if (matched !== undefined) {
      map[level] = matched;
      matchedCount += 1;
    } else {
      map[level] = null;
    }
  }
  return matchedCount > 0 ? map : undefined;
}

function normalizeMagpieEndpointKind(
  value: string | undefined
): 'responses' | 'anthropic' | 'chat' | undefined {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === 'responses' || normalized === 'openai-responses') return 'responses';
  if (normalized === 'anthropic' || normalized === 'anthropic-messages') return 'anthropic';
  if (normalized === 'chat' || normalized === 'openai-completions') return 'chat';
  return undefined;
}

function resolveMagpiePiModelApi(
  gateway: string,
  model: MagpieModel
): {
  api?: 'openai-responses' | 'anthropic-messages';
  baseUrl?: string;
  compat?: { supportsStrictMode: true; supportsOpenAIGrammarTools: true };
} {
  const preferred = normalizeMagpieEndpointKind(model.magpie_prefers);
  const nativeKinds = (model.native_endpoints ?? [])
    .map((endpoint) => normalizeMagpieEndpointKind(endpoint))
    .filter((kind): kind is 'responses' | 'anthropic' | 'chat' => kind !== undefined);
  const selected =
    preferred ??
    (nativeKinds.includes('responses')
      ? 'responses'
      : nativeKinds.includes('anthropic')
        ? 'anthropic'
        : undefined);
  if (selected === 'responses') {
    return {
      api: 'openai-responses',
      compat: { supportsStrictMode: true, supportsOpenAIGrammarTools: true },
    };
  }
  if (selected === 'anthropic') {
    return {
      api: 'anthropic-messages',
      baseUrl: gateway,
    };
  }
  return {};
}

export function buildMagpiePiCatalog(gateway: string, models: readonly MagpieModel[]) {
  return {
    providers: {
      magpie: {
        baseUrl: `${gateway}/v1`,
        api: 'openai-completions',
        apiKey: MAGPIE_TOKEN,
        models: models.map((m) => {
          const efforts = extractReasoningEfforts(m);
          const thinkingLevelMap = buildPiThinkingLevelMap(efforts);
          const apiOverride = resolveMagpiePiModelApi(gateway, m);
          return {
            id: m.id,
            name: m.display_name ?? m.id,
            ...apiOverride,
            reasoning: Boolean(m.reasoning) || efforts.length > 0,
            ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
            input: acceptsImageInput(m) ? ['text', 'image'] : ['text'],
            contextWindow: m.context_window ?? 128000,
            maxTokens: m.max_output_tokens ?? m.max_tokens ?? PI_DEFAULT_MAX_OUTPUT_TOKENS,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          };
        }),
      },
    },
  };
}

// JSON string escaping is also valid for TOML basic strings. Catalog text is
// always quoted, including table keys, so model IDs cannot inject configuration.
const quoted = (value: string) => JSON.stringify(value).replace(/\u007f/g, '\\u007f');
const stringArray = (values: readonly string[]) => `[${values.map(quoted).join(', ')}]`;

export function buildMagpieKimiConfig(gateway: string, models: readonly MagpieModel[]): string {
  return [
    `default_model = ${quoted(`magpie/${models[0]!.id}`)}`,
    '[providers.magpie]',
    'type = "kimi"',
    `base_url = ${quoted(`${gateway}/v1`)}`,
    `api_key = ${quoted(MAGPIE_TOKEN)}`,
    ...models.flatMap((m) => {
      const efforts = (m.supported_reasoning_levels ?? [])
        .map((l) => l.effort)
        .filter((e) => e !== '' && e !== 'none');
      return [
        `[models.${quoted(`magpie/${m.id}`)}]`,
        'provider = "magpie"',
        `model = ${quoted(m.id)}`,
        `display_name = ${quoted(m.display_name ?? m.id)}`,
        `max_context_size = ${m.context_window ?? 128000}`,
        `max_output_size = ${m.max_output_tokens ?? 8192}`,
        `capabilities = ${stringArray(['tool_use', ...(acceptsImageInput(m) ? ['image_in'] : []), ...(m.reasoning || efforts.length ? ['thinking'] : [])])}`,
        ...(efforts.length
          ? [
              `support_efforts = ${stringArray(efforts)}`,
              `default_effort = ${quoted(efforts.includes('medium') ? 'medium' : efforts[0]!)}`,
            ]
          : []),
      ];
    }),
    '',
  ].join('\n');
}

// Grok's effort picker knows only its own ladder; vendor words the catalog
// relays (light, deep, disabled, ultra, …) are dropped rather than written
// into its config.
const grokEfforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

export function buildMagpieGrokConfig(gateway: string, models: readonly MagpieModel[]): string {
  return [
    '[models]',
    `default = ${quoted(`magpie/${models[0]!.id}`)}`,
    `allowed_models = ${stringArray(models.map((m) => `magpie/${m.id}`))}`,
    `session_summary = ${quoted(`magpie/${models[0]!.id}`)}`,
    `prompt_suggestion = ${quoted(`magpie/${models[0]!.id}`)}`,
    `web_search = ${quoted(`magpie/${models[0]!.id}`)}`,
    `image_description = ${quoted(`magpie/${models.find(acceptsImageInput)?.id ?? models[0]!.id}`)}`,
    '[features]',
    'campaigns = false',
    ...models.flatMap((m) => {
      const efforts = (m.supported_reasoning_levels ?? [])
        .map((l) => l.effort)
        .filter((e) => grokEfforts.includes(e));
      return [
        `[model.${quoted(`magpie/${m.id}`)}]`,
        `model = ${quoted(m.id)}`,
        `name = ${quoted(m.display_name ?? m.id)}`,
        `base_url = ${quoted(`${gateway}/v1`)}`,
        `api_key = ${quoted(MAGPIE_TOKEN)}`,
        'api_backend = "chat_completions"',
        `context_window = ${m.context_window ?? 128000}`,
        `max_completion_tokens = ${m.max_output_tokens ?? 8192}`,
        ...(efforts.length ? [`reasoning_efforts = ${stringArray(efforts)}`] : []),
      ];
    }),
    '',
  ].join('\n');
}

/** Local generated catalogs live outside the user's native profiles. */
export async function prepareMagpieRuntime(
  agentType: string,
  gateway: string,
  signal?: AbortSignal,
  root = join(getLodyDataDir(), 'magpie'),
  fetcher: typeof fetch = fetch,
  home = homedir()
): Promise<{ env: Record<string, string>; args: string[] }> {
  const base = normalizeMagpieGateway(gateway);
  if (!['claude', 'codex', 'pi', 'deepseek', 'kimi', 'grok', 'bub'].includes(agentType))
    throw new Error('Unsupported Magpie runtime');
  const models = await readMagpieModels(base, signal, fetcher);
  signal?.throwIfAborted();
  const first = models[0];
  if (!first) throw new Error('Magpie has no enabled models');
  if (agentType === 'claude')
    return {
      args: [],
      env: {
        ANTHROPIC_BASE_URL: base,
        ANTHROPIC_AUTH_TOKEN: MAGPIE_TOKEN,
        ANTHROPIC_MODEL: first.id,
        CLAUDE_MODEL_CONFIG: JSON.stringify({ availableModels: models.map((m) => m.id) }),
      },
    };
  if (agentType === 'deepseek')
    return { args: [], env: { DEEPSEEK_BASE_URL: `${base}/v1`, DEEPSEEK_API_KEY: MAGPIE_TOKEN } };
  if (agentType === 'bub') {
    // Python HTTP clients can inherit macOS system proxies even without HTTP_PROXY.
    const bypass = mergeLoopbackNoProxy(process.env.NO_PROXY, process.env.no_proxy);
    return {
      args: [],
      env: {
        BUB_MODEL: `openai:${first.id}`,
        BUB_MAX_TOKENS: String(first.max_output_tokens ?? 8192),
        BUB_API_BASE: `${base}/v1`,
        BUB_API_KEY: MAGPIE_TOKEN,
        BUB_PROVIDERS: '{}',
        BUB_FALLBACK_MODELS: '[]',
        NO_PROXY: bypass,
        no_proxy: bypass,
      },
    };
  }
  const directory = magpieProfileDirectory(root, base, agentType);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (agentType === 'kimi' || agentType === 'grok') {
    const config =
      agentType === 'kimi'
        ? buildMagpieKimiConfig(base, models)
        : buildMagpieGrokConfig(base, models);
    await writeMagpieFile(join(directory, 'config.toml'), config);
    return {
      args: [],
      env:
        agentType === 'kimi'
          ? { KIMI_CODE_HOME: directory, KIMI_MODEL_NAME: '' }
          : {
              GROK_HOME: directory,
              GROK_CONFIG: '{}',
              GROK_DEFAULT_MODEL: `magpie/${first.id}`,
              GROK_WEB_SEARCH_MODEL: `magpie/${first.id}`,
            },
    };
  }
  if (agentType === 'pi') {
    await writeMagpieFile(join(directory, 'models.json'), buildMagpiePiCatalog(base, models));
    return {
      args: ['--provider', 'magpie', '--model', first.id],
      env: {
        PI_CODING_AGENT_DIR: directory,
        [PI_ALLOWED_PROVIDERS_ENV]: 'magpie',
      },
    };
  }
  await syncCodexMagpieSkills(directory, home);
  // Codex reads the catalog Magpie serves in Codex's own shape, so capability
  // metadata is mapped once, on the side that knows the vendor's answer, the
  // user's per-model override and Codex's field vocabulary. `agent=lody` keeps
  // the models picked for Lody in Magpie rather than Codex's own picks.
  const config = JSON.stringify({
    model_provider: 'magpie',
    model: first.id,
    model_providers: {
      magpie: {
        name: 'Magpie',
        base_url: `${base}/v1`,
        model_catalog_url: `${base}/v1/codex/models?agent=lody`,
        env_key: 'OPENAI_API_KEY',
        wire_api: 'responses',
        requires_openai_auth: false,
        supports_websockets: true,
      },
    },
  });
  return {
    args: [],
    env: {
      CODEX_HOME: directory,
      OPENAI_API_KEY: MAGPIE_TOKEN,
      MODEL_PROVIDER: 'magpie',
      CODEX_CONFIG: config,
      // The adapter applies this overlay before native model/list and auth checks.
      LODY_CODEX_PROFILE_CONFIG: config,
    },
  };
}
