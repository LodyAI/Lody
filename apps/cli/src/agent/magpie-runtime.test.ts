import { mkdir, mkdtemp, writeFile, readFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { prepareMagpieRuntime, readMagpieModels } from './magpie-runtime';
const gateway = 'http://127.0.0.1:3425';
const models = [
  {
    id: 'vendor/model',
    display_name: 'Test model',
    reasoning: true,
    supported_reasoning_levels: [{ effort: 'medium' }],
    context_window: 64000,
    max_output_tokens: 4096,
    modalities: { input: ['text', 'image'] },
  },
];
const directories: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});
const fetcher: typeof fetch = async (input, init) => {
  expect(init?.redirect).toBe('error');
  expect(init?.headers).toEqual({ Authorization: 'Bearer magpie-lody' });
  if (String(input) === `${gateway}/api/hello`) return Response.json({ name: 'magpie' });
  if (String(input) === `${gateway}/v1/models`) return Response.json({ data: models });
  throw new Error('Unexpected destination');
};
async function root() {
  const d = await mkdtemp(join(tmpdir(), 'lody-magpie-test-'));
  directories.push(d);
  return d;
}
describe('Magpie runtime preparation', () => {
  it('exposes only installed Magpie skills, preserves local entries and removes stale links', async () => {
    const home = await root();
    const directory = join(home, 'magpie');
    const native = join(home, '.codex', 'skills');
    for (const name of ['magpie-skills', 'magpie-setup', 'private-skill']) {
      await mkdir(join(native, name), { recursive: true });
      await writeFile(join(native, name, 'SKILL.md'), name);
    }
    const launch = () =>
      prepareMagpieRuntime('codex', gateway, undefined, directory, fetcher, home);
    const skills = join((await launch()).env.CODEX_HOME!, 'skills');
    expect((await readdir(skills)).sort()).toEqual(['magpie-setup', 'magpie-skills']);
    expect(await readFile(join(skills, 'magpie-skills/SKILL.md'), 'utf8')).toBe('magpie-skills');
    await rm(join(skills, 'magpie-setup'));
    await mkdir(join(skills, 'magpie-setup'));
    await writeFile(join(skills, 'magpie-setup/SKILL.md'), 'user-owned');
    await rm(native, { recursive: true });
    await launch();
    expect(await readdir(skills)).toEqual(['magpie-setup']);
    expect(await readFile(join(skills, 'magpie-setup/SKILL.md'), 'utf8')).toBe('user-owned');
  });

  it('produces isolated usable Codex and Pi profiles from the gateway catalog', async () => {
    const directory = await root();
    const codex = await prepareMagpieRuntime(
      'codex',
      gateway,
      undefined,
      directory,
      fetcher,
      directory
    );
    const config = JSON.parse(codex.env.CODEX_CONFIG ?? '{}');
    expect(config.model_provider).toBe('magpie');
    expect(config.model_catalog_json).toBeUndefined();
    expect(config.model_providers.magpie).toMatchObject({
      base_url: `${gateway}/v1`,
      model_catalog_url: `${gateway}/v1/codex/models?agent=lody`,
      requires_openai_auth: false,
      wire_api: 'responses',
      supports_websockets: true,
    });
    expect(codex.env.LODY_CODEX_PROFILE_CONFIG).toBe(codex.env.CODEX_CONFIG);
    expect(codex.env.CODEX_HOME?.startsWith(directory)).toBe(true);
    // Codex asks the gateway for the catalog; Lody writes none of its own.
    expect(await readdir(codex.env.CODEX_HOME ?? '')).toEqual([]);
    const pi = await prepareMagpieRuntime('pi', gateway, undefined, directory, fetcher);
    expect(pi.args).toEqual(['--provider', 'magpie', '--model', 'vendor/model']);
    const piCatalog = JSON.parse(
      await readFile(join(pi.env.PI_CODING_AGENT_DIR ?? '', 'models.json'), 'utf8')
    );
    expect(piCatalog.providers.magpie).toMatchObject({
      baseUrl: `${gateway}/v1`,
      api: 'openai-completions',
      apiKey: 'magpie-lody',
    });
    expect(piCatalog.providers.magpie).not.toHaveProperty('supports_websockets');
    expect(piCatalog.providers.magpie.models[0]).toMatchObject({
      id: 'vendor/model',
      contextWindow: 64000,
      maxTokens: 4096,
    });
  });
  it('loads isolated Kimi and Grok TOML with literal model keys and bounded model selection', async () => {
    const directory = await root();
    const tricky = {
      ...models[0],
      id: 'vendor/"quoted".model',
      display_name: 'A "name"\n[providers.injected]\u007f',
    };
    const catalog: typeof fetch = async (input, init) =>
      String(input).endsWith('/models')
        ? Response.json({ data: [tricky, { id: 'second/model' }] })
        : fetcher(input, init);
    const kimi = await prepareMagpieRuntime('kimi', gateway, undefined, directory, catalog);
    const grok = await prepareMagpieRuntime('grok', gateway, undefined, directory, catalog);
    expect(kimi.env.KIMI_CODE_HOME?.startsWith(directory)).toBe(true);
    expect(grok.env.GROK_HOME?.startsWith(directory)).toBe(true);
    expect(kimi.env.KIMI_CODE_HOME).not.toBe(grok.env.GROK_HOME);
    const k = parseToml(await readFile(join(kimi.env.KIMI_CODE_HOME!, 'config.toml'), 'utf8'));
    const g = parseToml(await readFile(join(grok.env.GROK_HOME!, 'config.toml'), 'utf8'));
    const selected = `magpie/${tricky.id}`;
    expect(k).toMatchObject({
      default_model: selected,
      providers: { magpie: { type: 'kimi', base_url: `${gateway}/v1`, api_key: 'magpie-lody' } },
      models: {
        [selected]: {
          model: tricky.id,
          display_name: tricky.display_name,
          max_context_size: 64000,
          support_efforts: ['medium'],
          capabilities: ['tool_use', 'image_in', 'thinking'],
        },
      },
    });
    expect(Object.keys(k.providers as object)).toEqual(['magpie']);
    expect(g).toMatchObject({
      features: { campaigns: false },
      models: {
        default: selected,
        allowed_models: [selected, 'magpie/second/model'],
        session_summary: selected,
        prompt_suggestion: selected,
      },
      model: {
        [selected]: {
          model: tricky.id,
          name: tricky.display_name,
          api_backend: 'chat_completions',
          base_url: `${gateway}/v1`,
          api_key: 'magpie-lody',
          reasoning_efforts: ['medium'],
        },
      },
    });
    expect(Object.keys(g.model as object)).toEqual([selected, 'magpie/second/model']);
  });
  it('projects Magpie reasoning levels into Pi thinkingLevelMap', async () => {
    const directory = await root();
    const catalog: typeof fetch = async (input, init) =>
      String(input).endsWith('/models')
        ? Response.json({
            data: [
              {
                id: 'none-low-high-max/model',
                reasoning: true,
                supported_reasoning_levels: [
                  { effort: 'none' },
                  { effort: 'low' },
                  { effort: 'high' },
                  { effort: 'max' },
                ],
              },
              {
                id: 'tiers/model',
                reasoning: true,
                supported_reasoning_levels: [
                  { effort: 'low' },
                  { effort: 'medium' },
                  { effort: 'high' },
                  { effort: 'xhigh' },
                  { effort: 'max' },
                ],
              },
              {
                id: 'vendor-words/model',
                reasoning: true,
                supported_reasoning_levels: [{ effort: 'light' }, { effort: 'max' }],
              },
              { id: 'empty/model', reasoning: true, supported_reasoning_levels: [] },
              { id: 'absent/model', reasoning: true },
            ],
          })
        : fetcher(input, init);
    const pi = await prepareMagpieRuntime('pi', gateway, undefined, directory, catalog);
    const piCatalog = JSON.parse(
      await readFile(join(pi.env.PI_CODING_AGENT_DIR ?? '', 'models.json'), 'utf8')
    );
    const maps = Object.fromEntries(
      piCatalog.providers.magpie.models.map(
        (model: { id: string; thinkingLevelMap?: Record<string, string | null> }) => [
          model.id,
          model.thinkingLevelMap,
        ]
      )
    );
    expect(maps['none-low-high-max/model']).toEqual({
      off: 'none',
      minimal: null,
      low: 'low',
      medium: null,
      high: 'high',
      xhigh: null,
      max: 'max',
    });
    expect(maps['tiers/model']).toEqual({
      off: null,
      minimal: null,
      low: 'low',
      medium: 'medium',
      high: 'high',
      xhigh: 'xhigh',
      max: 'max',
    });
    expect(maps['vendor-words/model']).toEqual({
      off: null,
      minimal: null,
      low: null,
      medium: null,
      high: null,
      xhigh: null,
      max: 'max',
    });
    expect(maps['empty/model']).toBeUndefined();
    expect(maps['absent/model']).toBeUndefined();
    expect(piCatalog.providers.magpie.models[3]).not.toHaveProperty('thinkingLevelMap');
  });
  it('accepts unbounded vendor metadata and scopes Grok to its own ladder', async () => {
    const directory = await root();
    const catalog: typeof fetch = async (input, init) =>
      String(input).endsWith('/models')
        ? Response.json({
            data: [
              {
                id: 'auto/group-free',
                reasoning: true,
                supported_reasoning_levels: [
                  { effort: 'light' },
                  { effort: 'balanced' },
                  { effort: 'deep' },
                ],
              },
              {
                id: 'vendor/wide-model',
                display_name: 'w'.repeat(300),
                context_window: 200_000_000,
                supported_reasoning_levels: [
                  '',
                  ...Array.from({ length: 19 }, (_, i) => `tier-${i}`),
                  'high',
                ].map((effort) => ({ effort })),
                modalities: {
                  input: ['text', 'audio', 'video', 'pdf', 'file', 'csv', 'docx', 'xlsx', 'image'],
                },
              },
              {
                id: 'vendor/free-model',
                reasoning: true,
                supported_reasoning_levels: [
                  { effort: 'disabled' },
                  { effort: 'low' },
                  { effort: 'medium' },
                  { effort: 'high' },
                ],
              },
            ],
          })
        : fetcher(input, init);
    expect(await readMagpieModels(gateway, undefined, catalog)).toHaveLength(3);
    const kimi = await prepareMagpieRuntime('kimi', gateway, undefined, directory, catalog);
    const k = parseToml(await readFile(join(kimi.env.KIMI_CODE_HOME!, 'config.toml'), 'utf8'));
    expect(k).toMatchObject({
      models: {
        'magpie/auto/group-free': {
          support_efforts: ['light', 'balanced', 'deep'],
          default_effort: 'light',
          capabilities: ['tool_use', 'thinking'],
        },
        'magpie/vendor/free-model': {
          support_efforts: ['disabled', 'low', 'medium', 'high'],
          default_effort: 'medium',
        },
        'magpie/vendor/wide-model': {
          max_context_size: 200_000_000,
          capabilities: ['tool_use', 'image_in', 'thinking'],
          support_efforts: [...Array.from({ length: 19 }, (_, i) => `tier-${i}`), 'high'],
          default_effort: 'tier-0',
        },
      },
    });
    const grok = await prepareMagpieRuntime('grok', gateway, undefined, directory, catalog);
    const g = parseToml(await readFile(join(grok.env.GROK_HOME!, 'config.toml'), 'utf8'));
    const grokModels = g.model as Record<string, Record<string, unknown>>;
    // Vendor words stay out of Grok's picker; its own ladder is kept.
    expect(grokModels['magpie/auto/group-free']).not.toHaveProperty('reasoning_efforts');
    expect(grokModels['magpie/vendor/free-model']).toMatchObject({
      reasoning_efforts: ['low', 'medium', 'high'],
    });
    expect(grokModels['magpie/vendor/wide-model']).toMatchObject({ reasoning_efforts: ['high'] });
  });
  it('configures Bub through its native OpenAI environment without enabling fallback models', async () => {
    const directory = await root();
    vi.stubEnv('NO_PROXY', 'corp.internal');
    vi.stubEnv('no_proxy', 'other.internal,corp.internal');
    const bub = await prepareMagpieRuntime('bub', gateway, undefined, directory, fetcher);
    expect(bub).toEqual({
      args: [],
      env: {
        BUB_MODEL: 'openai:vendor/model',
        BUB_MAX_TOKENS: '4096',
        BUB_API_BASE: `${gateway}/v1`,
        BUB_API_KEY: 'magpie-lody',
        BUB_PROVIDERS: '{}',
        BUB_FALLBACK_MODELS: '[]',
        NO_PROXY: 'corp.internal,other.internal,localhost,127.0.0.1,::1',
        no_proxy: 'corp.internal,other.internal,localhost,127.0.0.1,::1',
      },
    });
    expect(await readdir(directory)).toEqual([]);
  });
  it('rejects other services, empty and malformed catalogs before writing profiles', async () => {
    const directory = await root();
    for (const response of [
      { name: 'other' },
      { name: 'magpie', data: [] },
      { name: 'magpie', data: [{ id: 'bad\nmodel' }] },
    ]) {
      const invalid: typeof fetch = async () => Response.json(response);
      await expect(
        prepareMagpieRuntime('pi', gateway, undefined, directory, invalid)
      ).rejects.toThrow();
    }
    expect(await readdir(directory)).toEqual([]);
  });
  it('treats missing or incomplete capability metadata as text-only', async () => {
    const directory = await root();
    const mixed: typeof fetch = async (input, init) =>
      String(input).endsWith('/models')
        ? Response.json({
            data: [
              { id: 'declared-text/model', modalities: { input: ['text'] } },
              { id: 'output-only/model', modalities: { output: ['text'] } },
              { id: 'bare/model' },
              { id: 'vision/model', modalities: { input: ['text', 'image'] } },
              {
                id: 'mime-vision/model',
                modalities: {
                  input: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'],
                },
              },
            ],
          })
        : fetcher(input, init);
    expect((await readMagpieModels(gateway, undefined, mixed)).map((m) => m.id)).toEqual([
      'declared-text/model',
      'output-only/model',
      'bare/model',
      'vision/model',
      'mime-vision/model',
    ]);
    const codex = await prepareMagpieRuntime(
      'codex',
      gateway,
      undefined,
      directory,
      mixed,
      directory
    );
    expect(
      JSON.parse(codex.env.CODEX_CONFIG ?? '{}').model_providers.magpie.model_catalog_url
    ).toBe(`${gateway}/v1/codex/models?agent=lody`);
    const pi = await prepareMagpieRuntime('pi', gateway, undefined, directory, mixed);
    const piCatalog = JSON.parse(
      await readFile(join(pi.env.PI_CODING_AGENT_DIR ?? '', 'models.json'), 'utf8')
    );
    expect(piCatalog.providers.magpie.models.map((m: { input: string[] }) => m.input)).toEqual([
      ['text'],
      ['text'],
      ['text'],
      ['text', 'image'],
      ['text', 'image'],
    ]);
    const kimi = await prepareMagpieRuntime('kimi', gateway, undefined, directory, mixed);
    const k = parseToml(await readFile(join(kimi.env.KIMI_CODE_HOME!, 'config.toml'), 'utf8'));
    expect(k).toMatchObject({
      models: {
        'magpie/output-only/model': { capabilities: ['tool_use'] },
        'magpie/vision/model': { capabilities: ['tool_use', 'image_in'] },
        'magpie/mime-vision/model': { capabilities: ['tool_use', 'image_in'] },
      },
    });
    const grok = await prepareMagpieRuntime('grok', gateway, undefined, directory, mixed);
    const g = parseToml(await readFile(join(grok.env.GROK_HOME!, 'config.toml'), 'utf8'));
    expect(g).toMatchObject({ models: { image_description: 'magpie/vision/model' } });
    // The Harness resolves image support only from this catalog, so the gateway
    // modalities must reach the launch, not just the deepseek environment.
    const dsh = await prepareMagpieRuntime('deepseek', gateway, undefined, directory, mixed);
    expect(dsh.modelCatalog).toEqual([
      { id: 'declared-text/model', name: 'declared-text/model', inputModalities: ['text'] },
      { id: 'output-only/model', name: 'output-only/model', inputModalities: ['text'] },
      { id: 'bare/model', name: 'bare/model', inputModalities: ['text'] },
      { id: 'vision/model', name: 'vision/model', inputModalities: ['text', 'image'] },
      {
        id: 'mime-vision/model',
        name: 'mime-vision/model',
        inputModalities: ['text', 'image'],
      },
    ]);
  });
  it('rejects an oversized response without accepting a partial catalog', async () => {
    const oversized: typeof fetch = async () => new Response('x'.repeat(2 * 1024 * 1024 + 1));
    await expect(readMagpieModels(gateway, undefined, oversized)).rejects.toThrow('too large');
  });

  it('sanitizes lone UTF-16 surrogates in vendor display names into valid TOML', async () => {
    const directory = await root();
    const surrogateCatalog: typeof fetch = async (input, init) =>
      String(input).endsWith('/models')
        ? Response.json({
            data: [{ ...models[0], id: 'vendor/surrogate', display_name: 'Broken \uD83D emoji' }],
          })
        : fetcher(input, init);
    const kimi = await prepareMagpieRuntime(
      'kimi',
      gateway,
      undefined,
      directory,
      surrogateCatalog
    );
    const grok = await prepareMagpieRuntime(
      'grok',
      gateway,
      undefined,
      directory,
      surrogateCatalog
    );
    const parsedKimi = parseToml(
      await readFile(join(kimi.env.KIMI_CODE_HOME!, 'config.toml'), 'utf8')
    );
    const parsedGrok = parseToml(await readFile(join(grok.env.GROK_HOME!, 'config.toml'), 'utf8'));
    expect(
      (parsedKimi.models as Record<string, { display_name: string }>)['magpie/vendor/surrogate']
        ?.display_name
    ).toBe('Broken \uFFFD emoji');
    expect(
      (parsedGrok.model as Record<string, { name: string }>)['magpie/vendor/surrogate']?.name
    ).toBe('Broken \uFFFD emoji');
  });
});
