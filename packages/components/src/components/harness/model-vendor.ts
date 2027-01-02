/*
 * Permissive model ID parsing, vendor inference, and model-pool curation helpers
 * shared across custom/local gateway management and model pickers.
 */
import type { EndpointModel } from './store';

/** Synthetic vendor key for Magpie / gateway routing groups (pinned first in UI). */
export const ROUTING_GROUP_VENDOR_KEY = '__routing_group__';

const ROUTING_GROUP_OWNER_RE = /^(?:routing[\s_-]?group|group|magpie[\s_-]?group)$/i;

const GENERIC_VENDOR_OWNERS = new Set([
  'system',
  'user',
  'custom',
  'local',
  'default',
  'unknown',
  'none',
  'n/a',
  'organization-owner',
  'magpie',
  'litellm',
  'cliproxy',
  'cliproxyapi',
  'ollama',
  'lm-studio',
  'vllm',
  'llama.cpp',
  'openai-compatible',
]);

const CANONICAL_VENDOR_ALIASES: Record<string, string> = {
  anthropic: 'Anthropic',
  claude: 'Anthropic',
  openai: 'OpenAI',
  google: 'Google',
  gemini: 'Google',
  vertex: 'Google',
  'vertex-ai': 'Google',
  deepseek: 'DeepSeek',
  zhipu: 'Zhipu',
  zhipuai: 'Zhipu',
  'zhipu-ai': 'Zhipu',
  zai: 'Zhipu',
  'z-ai': 'Zhipu',
  bigmodel: 'Zhipu',
  glm: 'Zhipu',
  qwen: 'Qwen',
  alibaba: 'Qwen',
  aliyun: 'Qwen',
  dashscope: 'Qwen',
  tongyi: 'Qwen',
  minimax: 'MiniMax',
  moonshot: 'Moonshot',
  moonshotai: 'Moonshot',
  'moonshot-ai': 'Moonshot',
  kimi: 'Moonshot',
  xai: 'xAI',
  'x-ai': 'xAI',
  grok: 'xAI',
  meta: 'Meta',
  'meta-llama': 'Meta',
  mistral: 'Mistral',
  mistralai: 'Mistral',
  bytedance: 'ByteDance',
  doubao: 'ByteDance',
  volcengine: 'ByteDance',
  tencent: 'Tencent',
  hunyuan: 'Tencent',
  stepfun: 'StepFun',
  '01-ai': '01.AI',
  '01ai': '01.AI',
  yi: '01.AI',
  cohere: 'Cohere',
  amazon: 'Amazon',
  bedrock: 'Amazon',
  aws: 'Amazon',
  microsoft: 'Microsoft',
  perplexity: 'Perplexity',
  nvidia: 'NVIDIA',
  baichuan: 'Baichuan',
  baidu: 'Baidu',
  ernie: 'Baidu',
  internlm: 'InternLM',
};

const FAMILY_RULES: readonly { pattern: RegExp; vendor: string }[] = [
  { pattern: /^claude(?:$|[._\-\s/])/i, vendor: 'Anthropic' },
  {
    pattern:
      /^(?:gpt(?:[._\-\s\d]|$)|chatgpt(?:$|[._\-\s])|codex(?:$|[._\-\s])|o[134](?:$|[._\-\s]))/i,
    vendor: 'OpenAI',
  },
  { pattern: /^(?:gemini|gemma|imagen|veo)(?:$|[._\-\s\d])/i, vendor: 'Google' },
  { pattern: /^deepseek(?:$|[._\-\s\d])/i, vendor: 'DeepSeek' },
  { pattern: /^(?:glm|chatglm|codegeex)(?:$|[._\-\s\d])/i, vendor: 'Zhipu' },
  { pattern: /^(?:qwen|qwq|qvq)(?:$|[._\-\s\d])/i, vendor: 'Qwen' },
  { pattern: /^(?:minimax|abab)(?:$|[._\-\s\d])/i, vendor: 'MiniMax' },
  { pattern: /^(?:kimi|moonshot)(?:$|[._\-\s\d])/i, vendor: 'Moonshot' },
  { pattern: /^grok(?:$|[._\-\s\d])/i, vendor: 'xAI' },
  { pattern: /^(?:llama|meta-llama)(?:$|[._\-\s\d])/i, vendor: 'Meta' },
  {
    pattern: /^(?:mistral|mixtral|codestral|devstral|pixtral|ministral|magistral)(?:$|[._\-\s\d])/i,
    vendor: 'Mistral',
  },
  { pattern: /^(?:doubao|seed-|skylark)(?:$|[._\-\s\d]?)/i, vendor: 'ByteDance' },
  { pattern: /^(?:hunyuan|hy\d)(?:$|[._\-\s\d])/i, vendor: 'Tencent' },
  { pattern: /^step(?:[._\-\s\d]|$)/i, vendor: 'StepFun' },
  { pattern: /^yi[._\-\d]/i, vendor: '01.AI' },
  { pattern: /^(?:command|c4ai)[._\-]/i, vendor: 'Cohere' },
  { pattern: /^(?:nova|titan)[._\-]/i, vendor: 'Amazon' },
  { pattern: /^phi[._\-\d]/i, vendor: 'Microsoft' },
  { pattern: /^(?:sonar|r1-1776)(?:$|[._\-\s])/i, vendor: 'Perplexity' },
  { pattern: /^nemotron(?:$|[._\-\s\d])/i, vendor: 'NVIDIA' },
  { pattern: /^baichuan(?:$|[._\-\s\d])/i, vendor: 'Baichuan' },
  { pattern: /^ernie(?:$|[._\-\s\d])/i, vendor: 'Baidu' },
  { pattern: /^internlm(?:$|[._\-\s\d])/i, vendor: 'InternLM' },
];

export function isRoutingGroupModel(
  input: {
    modelId?: string;
    id?: string;
    ownedBy?: string;
    displayName?: string;
  },
  context?: { isMagpie?: boolean; hasSlashModels?: boolean }
): boolean {
  const id = (input.modelId ?? input.id ?? '').trim();
  const ownedBy = input.ownedBy?.trim();
  const displayName = input.displayName?.trim() ?? '';
  if (ownedBy && ROUTING_GROUP_OWNER_RE.test(ownedBy)) return true;
  if (/^(?:group|auto)\//i.test(id)) return true;
  if (/\brouting\s+group\b/i.test(displayName)) return true;
  if (
    context?.isMagpie &&
    context.hasSlashModels &&
    id.length > 0 &&
    !id.includes('/') &&
    (!ownedBy ||
      ownedBy.toLowerCase() === 'magpie' ||
      ownedBy.toLowerCase() === 'system' ||
      ROUTING_GROUP_OWNER_RE.test(ownedBy))
  ) {
    return true;
  }
  return false;
}

export function canonicalizeVendorName(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed === ROUTING_GROUP_VENDOR_KEY) return ROUTING_GROUP_VENDOR_KEY;
  const lower = trimmed.toLowerCase();
  if (ROUTING_GROUP_OWNER_RE.test(lower)) return undefined;
  if (GENERIC_VENDOR_OWNERS.has(lower)) return undefined;
  return CANONICAL_VENDOR_ALIASES[lower] ?? trimmed;
}

/**
 * Infers a model's vendor across three permissive layers:
 * 1. Explicit slash prefix (`anthropic/claude-opus-4-6`, `opencode-go/deepseek-v4.1-flash`)
 * 2. Endpoint-reported `ownedBy` (skipping generic gateway placeholders like `system`/`magpie`)
 * 3. Well-known model family prefixes (`claude-*`, `gpt-*`, `deepseek-*`, `glm-*`, `gemini-*`, …)
 */
export function inferModelVendor(input: {
  modelId?: string;
  id?: string;
  ownedBy?: string;
  displayName?: string;
}): string | undefined {
  const rawId = (input.modelId ?? input.id ?? '').trim();
  if (rawId) {
    const slash = rawId.indexOf('/');
    if (slash > 0) {
      const prefix = rawId.slice(0, slash).replace(/^@/, '');
      const canonical = canonicalizeVendorName(prefix);
      if (canonical) return canonical;
    }
  }
  const fromOwner = canonicalizeVendorName(input.ownedBy);
  if (fromOwner) return fromOwner;

  const candidateId = rawId.includes('/') ? rawId.slice(rawId.lastIndexOf('/') + 1) : rawId;
  const colonStripped = candidateId.includes(':')
    ? candidateId.slice(0, candidateId.indexOf(':'))
    : candidateId;
  const candidates = [colonStripped, input.displayName?.trim() ?? ''].filter(Boolean);
  for (const text of candidates) {
    for (const rule of FAMILY_RULES) {
      if (rule.pattern.test(text)) return rule.vendor;
    }
  }
  return undefined;
}

/**
 * Infers a model vendor from a selector value that may carry a Sorbet
 * `providerId/modelId` prefix (URI-encoded) or a bare model ID.
 */
export function inferSelectorVendor(selector: string, displayName?: string): string | undefined {
  const slash = selector.indexOf('/');
  if (slash > 0) {
    const rawTail = selector.slice(slash + 1);
    let decodedTail = rawTail;
    try {
      decodedTail = decodeURIComponent(rawTail);
    } catch {
      decodedTail = rawTail;
    }
    const fromTail = inferModelVendor({ modelId: decodedTail, displayName });
    if (fromTail) return fromTail;
  }
  return inferModelVendor({ modelId: selector, displayName });
}

/**
 * Splits a free-form list of model IDs separated by newlines, commas (ASCII or CJK),
 * or semicolons. Trims whitespace, skips blanks, and deduplicates while preserving order.
 */
export function parsePermissiveModelIds(raw: string): EndpointModel[] {
  const seen = new Set<string>();
  const models: EndpointModel[] = [];
  for (const part of raw.split(/[\n,，;；]+/)) {
    const id = part.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({ id });
  }
  return models;
}

export interface EndpointPoolModel extends EndpointModel {
  /** Grouping bucket (may be `ROUTING_GROUP_VENDOR_KEY` for Magpie routing groups). */
  vendor?: string;
  /** Underlying model family brand for displaying the model's own icon even inside Routing Groups. */
  brandVendor?: string;
  isRoutingGroup?: boolean;
  source: 'discovered' | 'manual' | 'both';
}

/**
 * Combines an endpoint's discovered `/v1/models` pool with any user-configured/manual
 * models into one deduplicated list for curation UI.
 */
export function mergeEndpointModelPool(
  discovered: readonly EndpointModel[],
  configured: readonly EndpointModel[],
  options?: { presetId?: string }
): EndpointPoolModel[] {
  const discoveredById = new Map<string, EndpointModel>();
  for (const model of discovered) {
    const id = model.id.trim();
    if (!id || discoveredById.has(id)) continue;
    discoveredById.set(id, {
      id,
      ...(model.name?.trim() ? { name: model.name.trim() } : {}),
      ...(model.ownedBy?.trim() ? { ownedBy: model.ownedBy.trim() } : {}),
    });
  }
  const configuredIds = new Set<string>();
  const configuredById = new Map<string, EndpointModel>();
  for (const model of configured) {
    const id = model.id.trim();
    if (!id || configuredIds.has(id)) continue;
    configuredIds.add(id);
    configuredById.set(id, {
      id,
      ...(model.name?.trim() ? { name: model.name.trim() } : {}),
      ...(model.ownedBy?.trim() ? { ownedBy: model.ownedBy.trim() } : {}),
    });
  }

  const isMagpie = options?.presetId === 'magpie';
  const hasSlashModels =
    isMagpie &&
    ([...discoveredById.keys()].some((id) => id.includes('/')) ||
      [...configuredById.keys()].some((id) => id.includes('/')));
  const groupContext = { isMagpie, hasSlashModels };

  const classify = (
    id: string,
    name: string | undefined,
    ownedBy: string | undefined,
    isDiscovered: boolean
  ) => {
    const routingGroup = isRoutingGroupModel(
      { id, displayName: name, ownedBy },
      isDiscovered ? groupContext : undefined
    );
    const brandVendor = inferModelVendor({ id, ownedBy, displayName: name });
    return {
      isRoutingGroup: routingGroup,
      vendor: routingGroup ? ROUTING_GROUP_VENDOR_KEY : brandVendor,
      brandVendor,
    };
  };

  const result: EndpointPoolModel[] = [];
  for (const [id, remote] of discoveredById) {
    const manual = configuredById.get(id);
    const name = manual?.name ?? remote.name;
    const ownedBy =
      remote.ownedBy && ROUTING_GROUP_OWNER_RE.test(remote.ownedBy)
        ? remote.ownedBy
        : (manual?.ownedBy ?? remote.ownedBy);
    result.push({
      id,
      ...(name ? { name } : {}),
      ...(ownedBy ? { ownedBy } : {}),
      ...classify(id, name, ownedBy, true),
      source: manual ? 'both' : 'discovered',
    });
  }
  for (const [id, manual] of configuredById) {
    if (discoveredById.has(id)) continue;
    result.push({
      id,
      ...(manual.name ? { name: manual.name } : {}),
      ...(manual.ownedBy ? { ownedBy: manual.ownedBy } : {}),
      ...classify(id, manual.name, manual.ownedBy, false),
      source: 'manual',
    });
  }
  return result;
}

export interface VendorModelBucket<TModel> {
  /** Stable key (`ROUTING_GROUP_VENDOR_KEY`, vendor name, or `otherLabel`). */
  key: string;
  vendor: string;
  isRoutingGroup?: boolean;
  isOther: boolean;
  models: TModel[];
}

export function groupModelsByVendor<TModel extends { vendor?: string }>(
  models: readonly TModel[],
  otherLabel: string,
  routingGroupLabel = 'Routing groups'
): VendorModelBucket<TModel>[] {
  const byVendor = new Map<string, VendorModelBucket<TModel>>();
  let routingGroups: VendorModelBucket<TModel> | null = null;
  let other: VendorModelBucket<TModel> | null = null;
  for (const model of models) {
    const vendor = model.vendor?.trim();
    if (!vendor) {
      other ??= { key: '__other__', vendor: otherLabel, isOther: true, models: [] };
      other.models.push(model);
      continue;
    }
    if (vendor === ROUTING_GROUP_VENDOR_KEY) {
      routingGroups ??= {
        key: ROUTING_GROUP_VENDOR_KEY,
        vendor: routingGroupLabel,
        isRoutingGroup: true,
        isOther: false,
        models: [],
      };
      routingGroups.models.push(model);
      continue;
    }
    let bucket = byVendor.get(vendor);
    if (!bucket) {
      bucket = { key: vendor, vendor, isOther: false, models: [] };
      byVendor.set(vendor, bucket);
    }
    bucket.models.push(model);
  }
  const sorted = [...byVendor.values()].sort((a, b) => a.vendor.localeCompare(b.vendor));
  if (routingGroups) sorted.unshift(routingGroups);
  if (other) sorted.push(other);
  return sorted;
}
