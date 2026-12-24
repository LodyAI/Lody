import type { SorbetLocalGatewayProbeResult } from '@lody/shared/local-machine-rpc';

interface LocalPresetSpec {
  readonly presetId: string;
  readonly name: string;
  readonly category: 'runtime' | 'gateway';
  readonly defaultProtocol: SorbetLocalGatewayProbeResult['defaultProtocol'];
  readonly defaultBaseUrl: string;
  readonly protocolOptions: SorbetLocalGatewayProbeResult['protocolOptions'];
  readonly defaultAuthMode: SorbetLocalGatewayProbeResult['defaultAuthMode'];
  readonly probeUrls: readonly string[];
}

const DEFAULT_PROBE_TIMEOUT_MS = 600;
const MAX_SAMPLE_MODELS = 6;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

const FALLBACK_LOCAL_PRESETS: readonly LocalPresetSpec[] = [
  {
    presetId: 'ollama',
    name: 'Ollama',
    category: 'runtime',
    defaultProtocol: 'openai-completions',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    protocolOptions: [
      { protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:11434/v1' },
      { protocol: 'anthropic-messages', baseUrl: 'http://127.0.0.1:11434' },
    ],
    defaultAuthMode: 'none',
    probeUrls: ['http://127.0.0.1:11434/api/tags', 'http://127.0.0.1:11434/v1/models'],
  },
  {
    presetId: 'lm-studio',
    name: 'LM Studio',
    category: 'runtime',
    defaultProtocol: 'openai-completions',
    defaultBaseUrl: 'http://127.0.0.1:1234/v1',
    protocolOptions: [
      { protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:1234/v1' },
      { protocol: 'openai-responses', baseUrl: 'http://127.0.0.1:1234/v1' },
    ],
    defaultAuthMode: 'none',
    probeUrls: ['http://127.0.0.1:1234/v1/models'],
  },
  {
    presetId: 'llama-cpp',
    name: 'llama.cpp',
    category: 'runtime',
    defaultProtocol: 'openai-completions',
    defaultBaseUrl: 'http://127.0.0.1:8080/v1',
    protocolOptions: [{ protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:8080/v1' }],
    defaultAuthMode: 'optional',
    probeUrls: ['http://127.0.0.1:8080/v1/models', 'http://127.0.0.1:8080/health'],
  },
  {
    presetId: 'vllm',
    name: 'vLLM',
    category: 'runtime',
    defaultProtocol: 'openai-completions',
    defaultBaseUrl: 'http://127.0.0.1:8000/v1',
    protocolOptions: [
      { protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:8000/v1' },
      { protocol: 'openai-responses', baseUrl: 'http://127.0.0.1:8000/v1' },
    ],
    defaultAuthMode: 'optional',
    probeUrls: ['http://127.0.0.1:8000/v1/models'],
  },
  {
    presetId: 'magpie',
    name: 'Magpie',
    category: 'gateway',
    defaultProtocol: 'openai-responses',
    defaultBaseUrl: 'http://127.0.0.1:3425/v1',
    protocolOptions: [
      { protocol: 'openai-responses', baseUrl: 'http://127.0.0.1:3425/v1' },
      { protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:3425/v1' },
      { protocol: 'anthropic-messages', baseUrl: 'http://127.0.0.1:3425' },
    ],
    defaultAuthMode: 'optional',
    probeUrls: ['http://127.0.0.1:3425/api/hello', 'http://127.0.0.1:3425/v1/models'],
  },
  {
    presetId: 'cliproxy',
    name: 'CLIProxyAPI',
    category: 'gateway',
    defaultProtocol: 'openai-responses',
    defaultBaseUrl: 'http://127.0.0.1:8317/v1',
    protocolOptions: [
      { protocol: 'openai-responses', baseUrl: 'http://127.0.0.1:8317/v1' },
      { protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:8317/v1' },
      { protocol: 'anthropic-messages', baseUrl: 'http://127.0.0.1:8317' },
    ],
    defaultAuthMode: 'optional',
    probeUrls: ['http://127.0.0.1:8317/v1/models'],
  },
  {
    presetId: 'litellm',
    name: 'LiteLLM Proxy',
    category: 'gateway',
    defaultProtocol: 'openai-completions',
    defaultBaseUrl: 'http://127.0.0.1:4000/v1',
    protocolOptions: [
      { protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:4000/v1' },
      { protocol: 'openai-responses', baseUrl: 'http://127.0.0.1:4000/v1' },
      { protocol: 'anthropic-messages', baseUrl: 'http://127.0.0.1:4000' },
    ],
    defaultAuthMode: 'optional',
    probeUrls: ['http://127.0.0.1:4000/v1/models', 'http://127.0.0.1:4000/health/liveliness'],
  },
];

function isLoopbackHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (
      parsed.protocol === 'http:' &&
      parsed.username.length === 0 &&
      parsed.password.length === 0 &&
      LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

function extractModelNames(entries: readonly unknown[]): string[] {
  const names: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null) continue;
    const record = entry as Record<string, unknown>;
    const candidate =
      typeof record.id === 'string' && record.id.length > 0
        ? record.id
        : typeof record.name === 'string' && record.name.length > 0
          ? record.name
          : typeof record.model === 'string' && record.model.length > 0
            ? record.model
            : undefined;
    if (candidate !== undefined) names.push(candidate);
  }
  return names;
}

async function probeUrl(
  url: string,
  presetId: string,
  signal?: AbortSignal
): Promise<{ status: SorbetLocalGatewayProbeResult['status']; models?: string[] }> {
  if (!isLoopbackHttpUrl(url)) return { status: 'offline' };
  const timeout = AbortSignal.timeout(DEFAULT_PROBE_TIMEOUT_MS);
  const reqSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      redirect: 'manual',
      signal: reqSignal,
    });
  } catch {
    return { status: 'offline' };
  }
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
  const isJson = contentType.includes('application/json') || contentType.includes('+json');
  if (response.status === 401 || response.status === 403) {
    return isJson || response.headers.has('www-authenticate')
      ? { status: 'requires_auth' }
      : { status: 'offline' };
  }
  if (!response.ok) return { status: 'offline' };
  const pathname = new URL(url).pathname;
  if (pathname === '/health/liveliness') {
    const text = (await response.text().catch(() => '')).trim().toLowerCase();
    return text.includes("i'm alive") || isJson ? { status: 'online' } : { status: 'offline' };
  }
  if (!isJson) return { status: 'offline' };
  const body = await response.json().catch(() => undefined);
  if (!body || typeof body !== 'object') return { status: 'offline' };
  const record = body as Record<string, unknown>;
  if (pathname === '/api/tags') {
    return Array.isArray(record.models)
      ? { status: 'online', models: extractModelNames(record.models) }
      : { status: 'offline' };
  }
  if (pathname === '/api/hello') {
    return presetId === 'magpie' &&
      (record.ok === true || record.service === 'magpie' || typeof record.version === 'string')
      ? { status: 'online' }
      : { status: 'offline' };
  }
  if (pathname === '/health') {
    const status = typeof record.status === 'string' ? record.status.toLowerCase() : '';
    return status === 'ok' || status === 'loading model' || status === 'no slot available'
      ? { status: 'online' }
      : { status: 'offline' };
  }
  if (pathname.endsWith('/models')) {
    if (Array.isArray(record.data))
      return { status: 'online', models: extractModelNames(record.data) };
    if (Array.isArray(record.models))
      return { status: 'online', models: extractModelNames(record.models) };
  }
  return { status: 'offline' };
}

/** Fallback loopback prober when running against a `@sorbetai/control` release without `providers.probeLocal`. */
export async function probeLocalGatewaysFallback(
  signal?: AbortSignal
): Promise<SorbetLocalGatewayProbeResult[]> {
  signal?.throwIfAborted();
  return Promise.all(
    FALLBACK_LOCAL_PRESETS.map(async (preset): Promise<SorbetLocalGatewayProbeResult> => {
      let healthAlive = false;
      let requiresAuth = false;
      let modelsOnline = false;
      let models: string[] | undefined;
      for (const url of preset.probeUrls) {
        const outcome = await probeUrl(url, preset.presetId, signal);
        if (outcome.status === 'requires_auth') {
          requiresAuth = true;
          continue;
        }
        if (outcome.status === 'online') {
          if (outcome.models !== undefined) {
            modelsOnline = true;
            models = outcome.models;
            break;
          }
          healthAlive = true;
        }
      }
      const status: SorbetLocalGatewayProbeResult['status'] = requiresAuth
        ? 'requires_auth'
        : modelsOnline || healthAlive
          ? 'online'
          : 'offline';
      return {
        presetId: preset.presetId,
        name: preset.name,
        category: preset.category,
        defaultProtocol: preset.defaultProtocol,
        defaultBaseUrl: preset.defaultBaseUrl,
        protocolOptions: preset.protocolOptions.map((option) => ({ ...option })),
        defaultAuthMode: preset.defaultAuthMode,
        status,
        ...(models === undefined || requiresAuth
          ? {}
          : {
              discoveredModelCount: models.length,
              sampleModels: models.slice(0, MAX_SAMPLE_MODELS),
            }),
      };
    })
  );
}
