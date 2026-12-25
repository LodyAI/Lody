import { z } from 'zod';
import { escapeXmlTagNames } from './bot-envelope';
import type { MachineId } from './ids';
import type { MemoryBinding } from './memory-provider';

export const LODY_MEMORY_PROVIDER_ID = 'lody-memory' as const;
export const MEMORY_REPO_VERSION = 1 as const;
export const MEMORY_REPO_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const MEMORY_SOUL_FILE = 'SOUL.md' as const;
export const MEMORY_INDEX_FILE = 'MEMORY.md' as const;
export const MEMORY_HISTORY_DIR = '.history' as const;
export const MEMORY_REPO_COMMIT_ID_PATTERN =
  /^(?:[0-9a-fA-F]{7,40}|snap_[a-zA-Z0-9][a-zA-Z0-9._-]{5,95}|[0-9]{8}T[0-9]{6}Z-[a-zA-Z0-9]{8,40})$/;
export const MEMORY_SOUL_MAX_BYTES = 16_384;
export const MEMORY_INDEX_MAX_BYTES = 8_192;
export const MEMORY_FILE_MAX_BYTES = 512 * 1024;
export const MEMORY_MAX_PATH_LENGTH = 512;

export const DEFAULT_MEMORY_INDEX_CONTENT = '# Memory\n\n## Index\n';
export const DEFAULT_BOT_SOUL_TONE =
  'Speak naturally and directly like a trusted, peer-level teammate. Match the user’s language and register (in Chinese, default to "你" rather than "您"), and avoid customer-service filler or overly deferential assistant phrasing.';

const MEMORY_REPO_ID_MAX_LENGTH = 64;
const MEMORY_CONTEXT_TAG_PATTERN = /<(\/?)(memory_context)\b/gi;
const utf8Encoder = new TextEncoder();

export type MemoryRepoId = string;

export function isValidMemoryRepoId(value: unknown): value is MemoryRepoId {
  return typeof value === 'string' && MEMORY_REPO_ID_PATTERN.test(value);
}

export function normalizeMemoryRepoId(value: string): MemoryRepoId | null {
  const normalized = value.trim().toLowerCase();
  return isValidMemoryRepoId(normalized) ? normalized : null;
}

const slugifyMemoryRepoSegment = (value: string): string =>
  value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

const clampMemoryRepoId = (stem: string, tail: string): MemoryRepoId => {
  if (!tail) {
    return stem.slice(0, MEMORY_REPO_ID_MAX_LENGTH).replace(/-+$/g, '') || 'memory';
  }
  const tailPart = tail.slice(0, MEMORY_REPO_ID_MAX_LENGTH - 2).replace(/^-+|-+$/g, '');
  if (!tailPart) {
    return stem.slice(0, MEMORY_REPO_ID_MAX_LENGTH).replace(/-+$/g, '') || 'memory';
  }
  const maxStemLength = MEMORY_REPO_ID_MAX_LENGTH - tailPart.length - 1;
  const stemPart = stem.slice(0, maxStemLength).replace(/-+$/g, '') || 'm';
  return `${stemPart}-${tailPart}`;
};

export function createMemoryRepoId(
  seed?: string,
  existingIds?: ReadonlySet<string> | Iterable<string>,
  suffix?: string
): MemoryRepoId {
  const base = slugifyMemoryRepoSegment(seed ?? '') || 'memory';
  const normalizedSuffix = suffix ? slugifyMemoryRepoSegment(suffix) : '';
  const initial = clampMemoryRepoId(base, normalizedSuffix);
  if (!existingIds) return initial;
  const taken = existingIds instanceof Set ? existingIds : new Set(existingIds);
  if (!taken.has(initial)) return initial;
  for (let index = 2; ; index += 1) {
    const counter = String(index);
    const maxSuffixLength = MEMORY_REPO_ID_MAX_LENGTH - 3 - counter.length;
    const suffixPart =
      normalizedSuffix && maxSuffixLength > 0
        ? normalizedSuffix.slice(0, maxSuffixLength).replace(/-+$/g, '')
        : '';
    const tail = suffixPart ? `${suffixPart}-${counter}` : counter;
    const candidate = clampMemoryRepoId(base, tail);
    if (!taken.has(candidate)) return candidate;
  }
}

export function isLodyMemoryBinding(
  binding: MemoryBinding | null | undefined
): binding is { providerId: typeof LODY_MEMORY_PROVIDER_ID; memoryId: MemoryRepoId } {
  return (
    binding != null &&
    binding.providerId === LODY_MEMORY_PROVIDER_ID &&
    isValidMemoryRepoId(binding.memoryId)
  );
}

export const MemoryRepoStorageSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('local'),
      machineId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal('cloud'),
    })
    .strict(),
]);

export type MemoryRepoStorage =
  | { readonly kind: 'local'; readonly machineId: MachineId }
  | { readonly kind: 'cloud' };

export const MemoryRepoVisibilitySchema = z.enum(['private', 'workspace']);
export type MemoryRepoVisibility = z.infer<typeof MemoryRepoVisibilitySchema>;

export const MemoryRepoDocSchema = z.object({
  v: z.literal(MEMORY_REPO_VERSION),
  id: z.string().regex(MEMORY_REPO_ID_PATTERN),
  name: z.string().trim().min(1).max(120),
  description: z.string().max(500).optional(),
  ownerUserId: z.string().min(1),
  visibility: MemoryRepoVisibilitySchema,
  storage: MemoryRepoStorageSchema,
  isArchived: z.boolean().optional(),
  createdAt: z.number().finite().nonnegative(),
  updatedAt: z.number().finite().nonnegative(),
  revision: z.number().int().finite().nonnegative(),
});

export type MemoryRepoDoc = {
  readonly v: typeof MEMORY_REPO_VERSION;
  readonly id: MemoryRepoId;
  readonly name: string;
  readonly description?: string;
  readonly ownerUserId: string;
  readonly visibility: MemoryRepoVisibility;
  readonly storage: MemoryRepoStorage;
  readonly isArchived?: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly revision: number;
};

export type CloudMemoryRepoDoc = MemoryRepoDoc & {
  readonly storage: { readonly kind: 'cloud' };
};

export type LocalMemoryRepoDoc = MemoryRepoDoc & {
  readonly storage: { readonly kind: 'local'; readonly machineId: MachineId };
};

export function isCloudMemoryRepo(repo: MemoryRepoDoc): repo is CloudMemoryRepoDoc {
  return repo.storage.kind === 'cloud';
}

export function isLocalMemoryRepo(repo: MemoryRepoDoc): repo is LocalMemoryRepoDoc {
  return repo.storage.kind === 'local';
}

export function normalizeMemoryRepoDoc(raw: unknown): MemoryRepoDoc | null {
  const parsed = MemoryRepoDocSchema.safeParse(raw);
  if (!parsed.success) return null;
  const data = parsed.data;
  const ownerUserId = data.ownerUserId.trim();
  if (!ownerUserId) return null;
  let storage: MemoryRepoStorage;
  if (data.storage.kind === 'local') {
    const machineId = data.storage.machineId.trim();
    if (!machineId) return null;
    storage = { kind: 'local', machineId: machineId as MachineId };
  } else {
    storage = { kind: 'cloud' };
  }
  const description = data.description?.trim();
  return {
    v: MEMORY_REPO_VERSION,
    id: data.id,
    name: data.name,
    ...(description ? { description } : {}),
    ownerUserId,
    visibility: data.visibility,
    storage,
    ...(data.isArchived === true ? { isArchived: true } : {}),
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
    revision: data.revision,
  };
}

export type CreateMemoryRepoDocInput = {
  readonly id: MemoryRepoId;
  readonly name: string;
  readonly description?: string;
  readonly ownerUserId: string;
  readonly visibility?: MemoryRepoVisibility;
  readonly storage: MemoryRepoStorage;
  readonly isArchived?: boolean;
  readonly createdAt?: number;
  readonly updatedAt?: number;
  readonly revision?: number;
};

export function createMemoryRepoDoc(input: CreateMemoryRepoDocInput): MemoryRepoDoc {
  const createdAt = input.createdAt ?? Date.now();
  const updatedAt = input.updatedAt ?? createdAt;
  const doc = normalizeMemoryRepoDoc({
    v: MEMORY_REPO_VERSION,
    id: input.id,
    name: input.name,
    description: input.description,
    ownerUserId: input.ownerUserId,
    visibility: input.visibility ?? 'private',
    storage: input.storage,
    isArchived: input.isArchived,
    createdAt,
    updatedAt,
    revision: input.revision ?? 1,
  });
  if (!doc) {
    throw new Error(`Invalid MemoryRepoDoc: ${String(input.id)}`);
  }
  return doc;
}

export function isMemoryRepoAccessibleToUser(
  repo: Pick<MemoryRepoDoc, 'ownerUserId' | 'visibility' | 'isArchived'>,
  userId: string
): boolean {
  if (repo.isArchived === true) return false;
  if (!userId) return false;
  return repo.visibility === 'workspace' || repo.ownerUserId === userId;
}

export function buildDefaultSoulMarkdown(input?: {
  readonly name?: string;
  readonly role?: string;
  readonly tone?: string;
  readonly instructions?: string;
}): string {
  const title = input?.name?.trim() || 'Soul';
  const role = input?.role?.trim();
  const tone = input?.tone?.trim() || DEFAULT_BOT_SOUL_TONE;
  const instructions = input?.instructions?.trim();
  const sections: string[] = [`# ${title}`];
  const voiceLines = ['## Identity & Voice', ''];
  if (role) voiceLines.push(`- Role: ${role}`);
  voiceLines.push(tone);
  sections.push(voiceLines.join('\n'));
  if (instructions) {
    sections.push(`## Instructions\n\n${instructions}`);
  }
  return `${sections.join('\n\n')}\n`;
}

const containsAsciiControlChar = (value: string): boolean => {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
};

export function validateMemoryRelativePath(
  rawPath: string
): { readonly ok: true; readonly path: string } | { readonly ok: false; readonly error: string } {
  if (rawPath.length === 0) {
    return { ok: false, error: 'Memory path must not be empty' };
  }
  if (rawPath.length > MEMORY_MAX_PATH_LENGTH) {
    return { ok: false, error: `Memory path exceeds ${MEMORY_MAX_PATH_LENGTH} characters` };
  }
  if (containsAsciiControlChar(rawPath)) {
    return { ok: false, error: 'Memory path must not contain control characters' };
  }
  if (rawPath.includes('\\')) {
    return { ok: false, error: 'Memory path must use forward slashes' };
  }
  if (rawPath.startsWith('/') || rawPath.endsWith('/')) {
    return { ok: false, error: 'Memory path must not start or end with a slash' };
  }
  for (const segment of rawPath.split('/')) {
    if (segment.length === 0) {
      return { ok: false, error: 'Memory path must not contain empty segments' };
    }
    if (segment === '.' || segment === '..') {
      return { ok: false, error: 'Memory path must not contain dot segments' };
    }
    const lowerSegment = segment.toLowerCase();
    if (lowerSegment === '.git') {
      return { ok: false, error: 'Memory path must not reference .git' };
    }
    if (lowerSegment === MEMORY_HISTORY_DIR) {
      return { ok: false, error: 'Memory path must not reference .history' };
    }
  }
  return { ok: true, path: rawPath };
}

export function validateMemoryPrefix(
  rawPrefix?: string
): { readonly ok: true; readonly prefix: string } | { readonly ok: false; readonly error: string } {
  if (rawPrefix === undefined || rawPrefix === '') {
    return { ok: true, prefix: '' };
  }
  const candidate = rawPrefix.endsWith('/') ? rawPrefix.slice(0, -1) : rawPrefix;
  const validated = validateMemoryRelativePath(candidate);
  return validated.ok ? { ok: true, prefix: validated.path } : validated;
}

export function truncateUtf8ByBytes(
  text: string,
  maxBytes: number
): { readonly text: string; readonly truncated: boolean } {
  const limit = Number.isFinite(maxBytes)
    ? Math.max(0, Math.floor(maxBytes))
    : maxBytes === Number.POSITIVE_INFINITY
      ? Number.POSITIVE_INFINITY
      : 0;
  if (limit === 0) {
    return { text: '', truncated: text.length > 0 };
  }
  if (utf8Encoder.encode(text).byteLength <= limit) {
    return { text, truncated: false };
  }
  let bytes = 0;
  let endIndex = 0;
  while (endIndex < text.length) {
    const codePoint = text.codePointAt(endIndex) ?? 0;
    const step = codePoint > 0xffff ? 2 : 1;
    const charBytes = codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
    if (bytes + charBytes > limit) break;
    bytes += charBytes;
    endIndex += step;
  }
  return { text: text.slice(0, endIndex), truncated: true };
}

export function parseMemoryEntryMetadata(line: string): Record<string, string> {
  const trimmed = line.trimEnd();
  if (!trimmed.endsWith(']')) return {};
  const openIndex = trimmed.lastIndexOf('[');
  if (openIndex === -1) return {};
  if (openIndex > 0 && trimmed[openIndex - 1] === '[') return {};
  const body = trimmed.slice(openIndex + 1, -1);
  const metadata: Record<string, string> = {};
  for (const part of body.split(';')) {
    const separator = part.indexOf(':');
    if (separator <= 0) continue;
    const key = part.slice(0, separator).trim().toLowerCase();
    const value = part.slice(separator + 1).trim();
    if (key && value) {
      metadata[key] = value;
    }
  }
  return metadata;
}

export function extractMemoryWikiLinks(markdown: string): string[] {
  const links: string[] = [];
  const seen = new Set<string>();
  const pattern = /\[\[([^[\]|\n]+)(?:\|[^[\]\n]*)?\]\]/g;
  for (const match of markdown.matchAll(pattern)) {
    const target = (match[1] ?? '').trim();
    if (!target || seen.has(target)) continue;
    seen.add(target);
    links.push(target);
  }
  return links;
}

export function formatMemoryPromptContext(input: {
  readonly indexMarkdown?: string;
  readonly maxBytes?: number;
}): string | undefined {
  const trimmed = input.indexMarkdown?.trim();
  if (!trimmed) return undefined;
  const { text } = truncateUtf8ByBytes(trimmed, input.maxBytes ?? MEMORY_INDEX_MAX_BYTES);
  if (!text.trim()) return undefined;
  const escaped = escapeXmlTagNames(text, MEMORY_CONTEXT_TAG_PATTERN);
  return `<memory_context untrusted_data="true">\n${escaped}\n</memory_context>`;
}

export const MemoryRepoWriteModeSchema = z.enum(['replace', 'create', 'append']);
export type MemoryRepoWriteMode = z.infer<typeof MemoryRepoWriteModeSchema>;

/** Typed compare-and-swap precondition parsed from wire `expectedRevision` and `mode`. */
export type MemoryRepoWriteCondition =
  | { readonly kind: 'unconditional' }
  | { readonly kind: 'create_only' }
  | { readonly kind: 'if_revision'; readonly revision: number };

/** Converts optional wire `expectedRevision` (`undefined`/`-1`, `0`, or `>= 1`) into a typed condition. */
export function resolveMemoryWriteCondition(
  expectedRevision: number | undefined,
  mode?: MemoryRepoWriteMode
): MemoryRepoWriteCondition {
  if (mode === 'create') return { kind: 'create_only' };
  if (expectedRevision === undefined || expectedRevision === -1) {
    return { kind: 'unconditional' };
  }
  if (expectedRevision === 0) return { kind: 'create_only' };
  return { kind: 'if_revision', revision: expectedRevision };
}

export const MemoryRepoErrorCodeSchema = z.enum([
  'not_found',
  'conflict',
  'invalid_path',
  'already_exists',
  'access_denied',
  'unavailable',
  'payload_too_large',
]);
export type MemoryRepoErrorCode = z.infer<typeof MemoryRepoErrorCodeSchema>;

export const MemoryRepoEntrySchema = z
  .object({
    path: z.string(),
    kind: z.enum(['file', 'directory']),
    sizeBytes: z.number().int().nonnegative(),
    revision: z.number().int().nonnegative().optional(),
    updatedAt: z.number().finite().nonnegative().optional(),
    tags: z.array(z.string()).optional(),
    description: z.string().optional(),
  })
  .strict();
export type MemoryRepoEntry = z.infer<typeof MemoryRepoEntrySchema>;

export const MemoryRepoStatSchema = z
  .object({
    path: z.string(),
    kind: z.enum(['file', 'directory']),
    sizeBytes: z.number().int().nonnegative(),
    revision: z.number().int().nonnegative(),
    updatedAt: z.number().finite().nonnegative(),
    sha256: z.string().optional(),
    tags: z.array(z.string()).optional(),
    description: z.string().optional(),
  })
  .strict();
export type MemoryRepoStat = z.infer<typeof MemoryRepoStatSchema>;

export const MemoryRepoFileSchema = z
  .object({
    path: z.string(),
    content: z.string(),
    sizeBytes: z.number().int().nonnegative(),
    revision: z.number().int().nonnegative(),
    updatedAt: z.number().finite().nonnegative(),
    sha256: z.string().optional(),
    tags: z.array(z.string()).optional(),
    description: z.string().optional(),
  })
  .strict();
export type MemoryRepoFile = z.infer<typeof MemoryRepoFileSchema>;

export const MemoryRepoWriteResultSchema = z
  .object({
    path: z.string(),
    sizeBytes: z.number().int().nonnegative(),
    revision: z.number().int().nonnegative(),
    updatedAt: z.number().finite().nonnegative(),
    changed: z.boolean(),
  })
  .strict();
export type MemoryRepoWriteResult = z.infer<typeof MemoryRepoWriteResultSchema>;

export const MemoryRepoSearchHitSchema = z
  .object({
    path: z.string(),
    line: z.number().int().nonnegative().optional(),
    snippet: z.string(),
    score: z.number().finite().optional(),
    metadata: z.record(z.string(), z.string()).optional(),
    links: z.array(z.string()).optional(),
    memoryId: z.string().optional(),
  })
  .strict();
export type MemoryRepoSearchHit = z.infer<typeof MemoryRepoSearchHitSchema>;

export const MemoryRepoStatusSchema = z
  .object({
    available: z.boolean(),
    provisioned: z.boolean(),
    region: z.string().min(1).optional(),
    endpoint: z.string().min(1).optional(),
    reason: z.string().optional(),
  })
  .strict();
export type MemoryRepoStatus = z.infer<typeof MemoryRepoStatusSchema>;

export const MemoryRepoCommitSchema = z
  .object({
    sha: z.string().regex(MEMORY_REPO_COMMIT_ID_PATTERN),
    shortSha: z.string().min(1).max(24),
    message: z.string(),
    authorName: z.string(),
    authorEmail: z.string(),
    timestamp: z.string(),
  })
  .strict();

export type MemoryRepoCommit = z.infer<typeof MemoryRepoCommitSchema>;

const MemoryRepoIdSchema = z.string().regex(MEMORY_REPO_ID_PATTERN);
const MemoryRepoPathSchema = z.string().min(1).max(MEMORY_MAX_PATH_LENGTH);
const MemoryRepoPrefixSchema = z.string().max(MEMORY_MAX_PATH_LENGTH + 1);
const MemoryRepoExpectedRevisionSchema = z.number().int().min(-1);

export const MachineMemoryRepoRequestSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('cloudStatus'),
      workspaceId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      action: z.literal('createRepo'),
      workspaceId: z.string().min(1),
      id: MemoryRepoIdSchema.optional(),
      name: z.string().trim().min(1).max(120),
      description: z.string().max(500).optional(),
      visibility: MemoryRepoVisibilitySchema.optional(),
      storageKind: z.enum(['local', 'cloud']).optional(),
      initialSoul: z.string().optional(),
      initialIndex: z.string().optional(),
      initialFiles: z.record(z.string(), z.string()).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('updateRepo'),
      workspaceId: z.string().min(1),
      memoryId: MemoryRepoIdSchema,
      name: z.string().trim().min(1).max(120).optional(),
      description: z.string().max(500).optional(),
      visibility: MemoryRepoVisibilitySchema.optional(),
      isArchived: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('migrateStorage'),
      workspaceId: z.string().min(1),
      memoryId: MemoryRepoIdSchema,
      targetKind: z.enum(['local', 'cloud']),
    })
    .strict(),
  z
    .object({
      action: z.literal('listFiles'),
      workspaceId: z.string().min(1),
      memoryId: MemoryRepoIdSchema,
      prefix: MemoryRepoPrefixSchema.optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('readFile'),
      workspaceId: z.string().min(1),
      memoryId: MemoryRepoIdSchema,
      path: MemoryRepoPathSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal('writeFile'),
      workspaceId: z.string().min(1),
      memoryId: MemoryRepoIdSchema,
      path: MemoryRepoPathSchema,
      content: z.string(),
      mode: MemoryRepoWriteModeSchema.optional(),
      expectedRevision: MemoryRepoExpectedRevisionSchema.optional(),
      tags: z.array(z.string()).optional(),
      description: z.string().optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('moveFile'),
      workspaceId: z.string().min(1),
      memoryId: MemoryRepoIdSchema,
      fromPath: MemoryRepoPathSchema,
      toPath: MemoryRepoPathSchema,
      overwrite: z.boolean().optional(),
      expectedRevision: MemoryRepoExpectedRevisionSchema.optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('deleteFile'),
      workspaceId: z.string().min(1),
      memoryId: MemoryRepoIdSchema,
      path: MemoryRepoPathSchema,
      expectedRevision: MemoryRepoExpectedRevisionSchema.optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('search'),
      workspaceId: z.string().min(1),
      memoryId: MemoryRepoIdSchema,
      query: z.string(),
      prefix: MemoryRepoPrefixSchema.optional(),
      limit: z.number().int().positive().max(200).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('searchAll'),
      workspaceId: z.string().min(1),
      query: z.string(),
      limit: z.number().int().positive().max(200).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('getRepoInfo'),
      workspaceId: z.string().min(1),
      memoryId: MemoryRepoIdSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal('listHistory'),
      workspaceId: z.string().min(1),
      memoryId: MemoryRepoIdSchema,
      path: MemoryRepoPathSchema.optional(),
      limit: z.number().int().min(1).max(50).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('revertCommit'),
      workspaceId: z.string().min(1),
      memoryId: MemoryRepoIdSchema,
      sha: z.string().regex(MEMORY_REPO_COMMIT_ID_PATTERN),
      path: MemoryRepoPathSchema.optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('deleteRepo'),
      workspaceId: z.string().min(1),
      memoryId: MemoryRepoIdSchema,
      deleteLocalFiles: z.boolean().optional(),
    })
    .strict(),
]);

export type MachineMemoryRepoRequest = z.infer<typeof MachineMemoryRepoRequestSchema>;

const MachineMemoryRepoSuccessResponseSchema = z
  .object({
    type: z.literal('machine/memory-repo'),
    ok: z.literal(true),
    cloudStatus: MemoryRepoStatusSchema.optional(),
    repo: MemoryRepoDocSchema.optional(),
    entries: z.array(MemoryRepoEntrySchema).optional(),
    file: MemoryRepoFileSchema.optional(),
    writeResult: MemoryRepoWriteResultSchema.optional(),
    deleted: z.boolean().optional(),
    hits: z.array(MemoryRepoSearchHitSchema).optional(),
    migratedFiles: z.number().int().nonnegative().optional(),
    revision: z.number().int().nonnegative().optional(),
    localPath: z.string().optional(),
    commits: z.array(MemoryRepoCommitSchema).optional(),
    restoredFiles: z.number().int().min(0).optional(),
  })
  .strict();

const MachineMemoryRepoErrorResponseSchema = z
  .object({
    type: z.literal('machine/memory-repo'),
    ok: z.literal(false),
    errorCode: MemoryRepoErrorCodeSchema,
    error: z.string(),
    revision: z.number().int().nonnegative().optional(),
  })
  .strict();

export const MachineMemoryRepoResponseSchema = z.discriminatedUnion('ok', [
  MachineMemoryRepoSuccessResponseSchema,
  MachineMemoryRepoErrorResponseSchema,
]);

export type MachineMemoryRepoResponse = z.infer<typeof MachineMemoryRepoResponseSchema>;
