/**
 * Pure GitHub API client functions.
 *
 * These functions take a backend-issued GitHub token and call GitHub directly.
 * They are intended to run on the client side (browser, Electron, mobile).
 */
import { z } from 'zod';
import type {
  CommentAnchor,
  GitHubAuthorAssociation,
  GitHubAutoMergeState,
  GitHubCheckRun,
  GitHubCheckRunConclusion,
  GitHubCheckRunStatus,
  GitHubCheckRunsSummary,
  GitHubIssueComment,
  GitHubMergeableState,
  GitHubMergeMethod,
  GitHubMergeQueueEntryState,
  GitHubMergeQueueState,
  GitHubPullRequestDetails,
  GitHubCommitComparison,
  GitHubPullRequestCommit,
  GitHubPullRequestFile,
  GitHubPullRequestState,
  GitHubReactionRollup,
  GitHubReview,
  GitHubReviewComment,
  GitHubReviewState,
  GitHubReviewThread,
  GitHubUser,
} from './session-comment-types';
import type { SessionPullRequestMeta, SessionPullRequestLegacyMetaFields } from './schema';
import { DEFAULT_GITHUB_BASE_URL, remoteRepoKey } from './git-host';
import { formatPullRequestUrl, parsePullRequestUrl } from './pull-request-url';
import {
  resolveSessionPullRequestDisplayStatus,
  type PrStatus,
  type SessionPullRequestCiState,
  type SessionPullRequestMergeState,
} from './session-pull-request-meta';
import type {
  PrOverviewReviewDecision,
  PrOverviewStateFilter,
  RemotePullRequestSummary,
} from './pr-overview/types';
import {
  SKILLS_LOCK_FILE,
  applyProjectSkillsResultBudget,
  buildProjectSkill,
  extractProjectSkillMetadata,
  getSkillMarkdownBody,
  parseSkillsLockFile,
  type ParsedSkillsLockEntry,
  type ProjectSkill,
  type ProjectSkillGroup,
  type ProjectSkillLockfileMeta,
  type ProjectSkillsResult,
} from './acp/skills';

const GithubRepoDefaultBranchSchema = z.object({ default_branch: z.string() }).passthrough();

const GithubBranchItemSchema = z.object({ name: z.string() }).passthrough();
const GithubBranchListSchema = z.array(GithubBranchItemSchema);

const GithubRefSchema = z
  .object({ object: z.object({ sha: z.string() }).passthrough() })
  .passthrough();

const GithubTreeEntrySchema = z
  .object({
    path: z.string(),
    type: z.string().optional(),
    sha: z.string().optional(),
    size: z.number().optional(),
    mode: z.string().optional(),
  })
  .passthrough();

const GithubTreeSchema = z
  .object({ truncated: z.boolean().optional(), tree: z.array(GithubTreeEntrySchema) })
  .passthrough();

const GithubBlobSchema = z
  .object({
    content: z.string(),
    encoding: z.string(),
    size: z.number().optional(),
  })
  .passthrough();

const GithubContentsItemSchema = z
  .object({
    name: z.string(),
    path: z.string(),
    type: z.string(),
    sha: z.string().optional(),
    size: z.number().optional(),
    target: z.string().optional(),
  })
  .passthrough();

const GithubContentsResponseSchema = z.union([
  GithubContentsItemSchema,
  z.array(GithubContentsItemSchema),
]);

const GithubMentionIssueOrPrSchema = z
  .object({
    number: z.number(),
    title: z.string(),
    state: z.string(),
    updated_at: z.string(),
    html_url: z.string().url(),
    pull_request: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

const GithubMentionIssuesResponseSchema = z.array(GithubMentionIssueOrPrSchema);

const GithubPullRequestHeadSchema = z
  .object({
    head: z.object({ sha: z.string() }).passthrough(),
  })
  .passthrough();

const GithubPullRequestCommitSchema = z
  .object({
    sha: z.string(),
    html_url: z.string().url().nullable().optional(),
    commit: z
      .object({
        message: z.string(),
        author: z
          .object({ date: z.string().nullable().optional() })
          .passthrough()
          .nullable()
          .optional(),
      })
      .passthrough(),
    author: z.object({ login: z.string() }).passthrough().nullable().optional(),
    parents: z.array(z.object({ sha: z.string() }).passthrough()).optional(),
  })
  .passthrough();

const GithubPullRequestCommitsSchema = z.array(GithubPullRequestCommitSchema);

const GithubCompareFileSchema = z
  .object({
    filename: z.string(),
    previous_filename: z.string().nullable().optional(),
    status: z.string(),
    additions: z.number().optional(),
    deletions: z.number().optional(),
    changes: z.number().optional(),
    sha: z.string().optional(),
    blob_url: z.string().url().nullable().optional(),
    raw_url: z.string().url().nullable().optional(),
    patch: z.string().nullable().optional(),
  })
  .passthrough();

const GithubCompareResponseSchema = z
  .object({
    merge_base_commit: z.object({ sha: z.string() }).passthrough().nullable().optional(),
    files: z.array(GithubCompareFileSchema).nullable().optional(),
  })
  .passthrough();

const GithubUserSchema = z
  .object({
    login: z.string(),
    id: z.number(),
    avatar_url: z.string(),
    html_url: z.string(),
  })
  .passthrough()
  .transform((item): GitHubUser => ({
    login: item.login,
    id: item.id,
    avatarUrl: item.avatar_url,
    htmlUrl: item.html_url,
  }));

const GithubReactionRollupSchema = z
  .object({
    total_count: z.number().optional(),
    '+1': z.number().optional(),
    '-1': z.number().optional(),
    laugh: z.number().optional(),
    hooray: z.number().optional(),
    confused: z.number().optional(),
    heart: z.number().optional(),
    rocket: z.number().optional(),
    eyes: z.number().optional(),
  })
  .passthrough()
  .transform((item): GitHubReactionRollup => ({
    totalCount: item.total_count ?? 0,
    '+1': item['+1'] ?? 0,
    '-1': item['-1'] ?? 0,
    laugh: item.laugh ?? 0,
    hooray: item.hooray ?? 0,
    confused: item.confused ?? 0,
    heart: item.heart ?? 0,
    rocket: item.rocket ?? 0,
    eyes: item.eyes ?? 0,
  }));

const GITHUB_AUTHOR_ASSOCIATIONS = new Set<string>([
  'COLLABORATOR',
  'CONTRIBUTOR',
  'FIRST_TIMER',
  'FIRST_TIME_CONTRIBUTOR',
  'MANNEQUIN',
  'MEMBER',
  'NONE',
  'OWNER',
]);

function normalizeAuthorAssociation(value: string): GitHubAuthorAssociation {
  return GITHUB_AUTHOR_ASSOCIATIONS.has(value) ? (value as GitHubAuthorAssociation) : 'NONE';
}

function normalizeReviewSide(value: string | null | undefined): 'LEFT' | 'RIGHT' {
  return value === 'LEFT' ? 'LEFT' : 'RIGHT';
}

function normalizeReviewSubjectType(value: string | null | undefined): 'line' | 'file' {
  return value === 'file' ? 'file' : 'line';
}

const GithubReviewCommentSchema = z
  .object({
    id: z.number(),
    node_id: z.string(),
    pull_request_review_id: z.number().nullable().optional(),
    body: z.string(),
    path: z.string(),
    commit_id: z.string(),
    original_commit_id: z.string().nullable().optional(),
    diff_hunk: z.string().optional(),
    in_reply_to_id: z.number().optional(),
    subject_type: z.string().nullable().optional(),
    user: GithubUserSchema.nullable(),
    author_association: z.string(),
    created_at: z.string(),
    updated_at: z.string(),
    html_url: z.string(),
    line: z.number().nullable().optional(),
    original_line: z.number().nullable().optional(),
    side: z.string().nullable().optional(),
    start_line: z.number().nullable().optional(),
    original_start_line: z.number().nullable().optional(),
    start_side: z.string().nullable().optional(),
    reactions: GithubReactionRollupSchema.optional(),
  })
  .passthrough()
  .transform((item): GitHubReviewComment => ({
    id: item.id,
    nodeId: item.node_id,
    pullRequestReviewId: item.pull_request_review_id ?? null,
    body: item.body,
    path: item.path,
    commitId: item.commit_id,
    originalCommitId: item.original_commit_id ?? item.commit_id,
    diffHunk: item.diff_hunk ?? '',
    inReplyToId: item.in_reply_to_id,
    subjectType: normalizeReviewSubjectType(item.subject_type),
    user: item.user,
    authorAssociation: normalizeAuthorAssociation(item.author_association),
    createdAt: item.created_at,
    updatedAt: item.updated_at,
    htmlUrl: item.html_url,
    line: item.line ?? null,
    originalLine: item.original_line ?? null,
    side: normalizeReviewSide(item.side),
    startLine: item.start_line ?? null,
    originalStartLine: item.original_start_line ?? null,
    startSide: item.start_side === 'LEFT' || item.start_side === 'RIGHT' ? item.start_side : null,
    reactions: item.reactions,
  }));

const GithubReviewCommentsResponseSchema = z.array(GithubReviewCommentSchema);

const GITHUB_REVIEW_STATES = new Set<GitHubReviewState>([
  'approved',
  'changes_requested',
  'commented',
  'dismissed',
  'pending',
]);

function normalizeReviewState(value: string | null | undefined): GitHubReviewState {
  if (!value) return 'commented';
  const lower = value.toLowerCase();
  return GITHUB_REVIEW_STATES.has(lower as GitHubReviewState)
    ? (lower as GitHubReviewState)
    : 'commented';
}

const GithubReviewSchema = z
  .object({
    id: z.number(),
    node_id: z.string(),
    body: z.string().nullable().optional(),
    state: z.string(),
    user: GithubUserSchema.nullable(),
    author_association: z.string(),
    commit_id: z.string().nullable().optional(),
    submitted_at: z.string().nullable().optional(),
    html_url: z.string(),
  })
  .passthrough()
  .transform((item): GitHubReview => ({
    id: item.id,
    nodeId: item.node_id,
    body: item.body ?? '',
    state: normalizeReviewState(item.state),
    user: item.user,
    authorAssociation: normalizeAuthorAssociation(item.author_association),
    commitId: item.commit_id ?? null,
    submittedAt: item.submitted_at ?? null,
    htmlUrl: item.html_url,
  }));

const GithubReviewsResponseSchema = z.array(GithubReviewSchema);

export type GitHubIssueOrPR = {
  number: number;
  url: string;
  title: string;
  type: 'issue' | 'pr';
  updatedAtMs: number;
};

export type GitHubBranchesResult = {
  defaultBranch: string;
  branches: string[];
};

export type GitHubFilePathsResult = {
  defaultBranch: string;
  headSha: string;
  paths: string[];
  truncated: boolean;
};

export type GitHubDefaultBranchHeadResult = {
  defaultBranch: string;
  headSha: string;
};

export type GitHubTreeLevelEntry = {
  path: string;
  type: string;
  sha: string;
  size?: number;
};

export type GitHubTreeLevelResult = {
  entries: GitHubTreeLevelEntry[];
  truncated: boolean;
};

export type GitHubReviewCommentPosition = {
  path: string;
  side: 'LEFT' | 'RIGHT';
  line: number;
  commit_id: string;
};

export type GitHubCreateReviewCommentInput = {
  body: string;
  path: string;
  commitId: string;
  line: number;
  side: 'LEFT' | 'RIGHT';
  startLine?: number | null;
  startSide?: 'LEFT' | 'RIGHT' | null;
};

/**
 * Thrown when the GitHub API returns 401 (token expired/revoked).
 * Callers can catch this to invalidate cached tokens and retry.
 */
export class GitHubAuthError extends Error {
  constructor(message?: string) {
    super(
      message ??
        'Your GitHub authorization has expired or been revoked. Please sign in with GitHub again to reconnect.'
    );
    this.name = 'GitHubAuthError';
  }
}

/**
 * Thrown when GitHub rejects a request due to primary or secondary rate limits
 * (typically HTTP 403 with `x-ratelimit-remaining: 0` or HTTP 429).
 */
export class GitHubRateLimitError extends Error {
  readonly code = 'github_rate_limit';
  readonly status: number;
  readonly resetAtMs: number | null;

  constructor(options: { status: number; resetAtMs?: number | null; message?: string }) {
    const resetHint =
      typeof options.resetAtMs === 'number' && Number.isFinite(options.resetAtMs)
        ? ` Resets at ${new Date(options.resetAtMs).toLocaleTimeString()}.`
        : '';
    super(
      options.message ??
        `GitHub API rate limit exceeded.${resetHint} Authenticate with gh on this machine or link this repository in Settings -> Integrations -> GitHub for higher limits.`
    );
    this.name = 'GitHubRateLimitError';
    this.status = options.status;
    this.resetAtMs =
      typeof options.resetAtMs === 'number' && Number.isFinite(options.resetAtMs)
        ? options.resetAtMs
        : null;
  }
}

export function parseGitHubRateLimitResetMs(headers: Headers): number | null {
  const raw = headers.get('x-ratelimit-reset');
  if (!raw) return null;
  const epochSec = Number(raw.trim());
  if (!Number.isFinite(epochSec) || epochSec <= 0) return null;
  return epochSec * 1000;
}

export function isGitHubRateLimitResponse(
  status: number,
  headers: Headers,
  bodyText: string
): boolean {
  if (status === 429) return true;
  if (status !== 403) return false;
  if (headers.get('x-ratelimit-remaining')?.trim() === '0') return true;
  const lower = bodyText.toLowerCase();
  return lower.includes('rate limit') || lower.includes('secondary rate limit');
}

/**
 * Thrown when a GitHub App installation lacks the permission to access a
 * resource (e.g. missing `checks:read`). Callers should surface a CTA to
 * update the app installation permissions.
 */
export class GitHubPermissionError extends Error {
  readonly code = 'github_permission_error';
  readonly resource: string;
  readonly status: number;

  constructor(options: { resource: string; status: number; message?: string }) {
    super(
      options.message ??
        `GitHub App is missing permission to access ${options.resource}. Update the installation to grant access.`
    );
    this.name = 'GitHubPermissionError';
    this.resource = options.resource;
    this.status = options.status;
  }
}

/**
 * Thrown when a file does not exist at the requested GitHub ref.
 */
export class GitHubFileNotFoundError extends Error {
  readonly code = 'github_file_not_found';
  readonly repoFullName: string;
  readonly path: string;
  readonly commitHash: string;

  constructor(options: { repoFullName: string; path: string; commitHash: string }) {
    super(
      `GitHub file not found: ${options.repoFullName}/${options.path} at ${options.commitHash}`
    );
    this.name = 'GitHubFileNotFoundError';
    this.repoFullName = options.repoFullName;
    this.path = options.path;
    this.commitHash = options.commitHash;
  }
}

/**
 * Thrown before reading a GitHub file body that exceeds the caller's byte cap.
 */
export class GitHubFileTooLargeError extends Error {
  readonly code = 'github_file_too_large';
  readonly repoFullName: string;
  readonly path: string;
  readonly commitHash: string;
  readonly maxBytes: number;

  constructor(options: {
    repoFullName: string;
    path: string;
    commitHash: string;
    maxBytes: number;
  }) {
    super(
      `GitHub file is too large to open: ${options.repoFullName}/${options.path} at ${options.commitHash}`
    );
    this.name = 'GitHubFileTooLargeError';
    this.repoFullName = options.repoFullName;
    this.path = options.path;
    this.commitHash = options.commitHash;
    this.maxBytes = options.maxBytes;
  }
}

const GITHUB_API_VERSION = '2022-11-28';
/** Merge queue and stacked-PR reads/actions need the newer REST version. */
const GITHUB_MERGE_QUEUE_API_VERSION = '2026-03-10';

const GITHUB_API_HEADERS = {
  accept: 'application/vnd.github+json',
} as const;

export interface GitHubReadRequestOptions {
  cache?: RequestCache;
}

/**
 * Build request headers with exactly one API version header. Header names are
 * case-insensitive on the wire, so an override spelled differently from the
 * default would otherwise be sent twice and GitHub rejects the joined value
 * (e.g. `2022-11-28,2026-03-10`) with a 400.
 */
function authHeaders(
  token: string,
  apiVersion: string = GITHUB_API_VERSION
): Record<string, string> {
  return {
    ...GITHUB_API_HEADERS,
    'x-github-api-version': apiVersion,
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
}

const DEFAULT_GITHUB_FILE_READ_MAX_BYTES = 1024 * 1024;

type GitHubFileReadOptions = {
  repoFullName: string;
  path: string;
  commitHash: string;
  maxBytes: number;
};

async function readGitHubFileBytesWithLimit(
  response: Response,
  options: GitHubFileReadOptions
): Promise<Uint8Array> {
  const contentLength = Number(response.headers.get('content-length') ?? '');
  if (Number.isFinite(contentLength) && contentLength > options.maxBytes) {
    throw new GitHubFileTooLargeError(options);
  }

  const reader = response.body?.getReader();
  if (!reader) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.byteLength > options.maxBytes) {
      throw new GitHubFileTooLargeError(options);
    }
    return buffer;
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  while (true) {
    const result = await reader.read();
    if (result.done) {
      break;
    }
    const chunk = result.value;
    totalBytes += chunk.byteLength;
    if (totalBytes > options.maxBytes) {
      await reader.cancel();
      throw new GitHubFileTooLargeError(options);
    }
    chunks.push(chunk);
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function readGitHubFileTextWithLimit(
  response: Response,
  options: GitHubFileReadOptions
): Promise<string> {
  return new TextDecoder().decode(await readGitHubFileBytesWithLimit(response, options));
}

const PUBLIC_GITHUB_ETAG_CACHE_MAX_ENTRIES = 128;

type PublicGitHubEtagCacheEntry = {
  etag: string;
  text: string;
};

const publicGitHubEtagCache = new Map<string, PublicGitHubEtagCacheEntry>();

function touchPublicGitHubEtagCache(key: string, entry: PublicGitHubEtagCacheEntry): void {
  publicGitHubEtagCache.delete(key);
  publicGitHubEtagCache.set(key, entry);
  while (publicGitHubEtagCache.size > PUBLIC_GITHUB_ETAG_CACHE_MAX_ENTRIES) {
    const oldest = publicGitHubEtagCache.keys().next().value;
    if (oldest === undefined) break;
    publicGitHubEtagCache.delete(oldest);
  }
}

export function clearPublicGitHubEtagCacheForTest(): void {
  publicGitHubEtagCache.clear();
}

async function requestGithubJson<T>(
  url: string,
  token: string,
  schema: z.ZodType<T>,
  init?: RequestInit
): Promise<T> {
  const headers = new Headers(authHeaders(token));
  if (init?.headers) {
    new Headers(init.headers).forEach((value, key) => {
      headers.set(key, value);
    });
  }
  const method = (init?.method ?? 'GET').toUpperCase();
  const usePublicEtag = !token && method === 'GET';
  const etagKey = usePublicEtag
    ? `${url}|${headers.get('x-github-api-version') ?? ''}|${headers.get('accept') ?? ''}`
    : null;
  const cached = etagKey ? publicGitHubEtagCache.get(etagKey) : undefined;
  if (cached && !headers.has('if-none-match')) {
    headers.set('if-none-match', cached.etag);
  }
  const res = await fetch(url, {
    ...init,
    headers,
  });
  if (res.status === 304 && cached) {
    touchPublicGitHubEtagCache(etagKey!, cached);
    return schema.parse(JSON.parse(cached.text) as unknown);
  }
  const text = await res.text();
  if (!res.ok) {
    if (res.status === 401) {
      throw new GitHubAuthError();
    }
    if (isGitHubRateLimitResponse(res.status, res.headers, text)) {
      throw new GitHubRateLimitError({
        status: res.status,
        resetAtMs: parseGitHubRateLimitResetMs(res.headers),
      });
    }
    throw new Error(`GitHub API error: ${res.status} ${text}`);
  }
  if (etagKey) {
    const etag = res.headers.get('etag')?.trim();
    if (etag) {
      touchPublicGitHubEtagCache(etagKey, { etag, text });
    }
  }
  const json = JSON.parse(text) as unknown;
  return schema.parse(json);
}

async function fetchGithubJson<T>(
  url: string,
  token: string,
  schema: z.ZodType<T>,
  init?: RequestInit
): Promise<T> {
  return requestGithubJson(url, token, schema, init);
}

function parseNextLink(linkHeader: string | null): string | null {
  if (!linkHeader) return null;
  const parts = linkHeader.split(',').map((part) => part.trim());
  for (const part of parts) {
    const match = part.match(/<([^>]+)>;\s*rel="([^"]+)"/);
    if (!match) continue;
    const url = match[1];
    const rel = match[2];
    if (rel === 'next' && url) {
      return url;
    }
  }
  return null;
}

function encodeGitHubPath(path: string): string {
  return path
    .split('/')
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function parseGithubUpdatedAtMs(updatedAt: string): number {
  const ms = Date.parse(updatedAt);
  return Number.isFinite(ms) ? ms : Date.now();
}

type GitHubTreeEntry = z.infer<typeof GithubTreeEntrySchema>;
type GitHubContentsItem = z.infer<typeof GithubContentsItemSchema>;

const GITHUB_SYMLINK_MODE = '120000';
const DEFAULT_GITHUB_SKILL_MD_MAX_BYTES = 256 * 1024;

function normalizeGitHubRepoPath(pathValue: string): string | null {
  const trimmed = pathValue.trim().replace(/\\/g, '/');
  if (!trimmed || trimmed.includes('\0')) {
    return null;
  }
  if (trimmed.startsWith('/')) {
    return null;
  }

  const parts: string[] = [];
  for (const rawPart of trimmed.split('/')) {
    if (!rawPart || rawPart === '.') {
      continue;
    }
    if (rawPart === '..') {
      if (parts.length === 0) {
        return null;
      }
      parts.pop();
      continue;
    }
    parts.push(rawPart);
  }
  return parts.length > 0 ? parts.join('/') : null;
}

function normalizeGitHubSkillDir(skillDir: string): string {
  const normalized = normalizeGitHubRepoPath(skillDir);
  if (!normalized) {
    throw new Error(`Invalid project skill directory: ${skillDir}`);
  }
  return normalized;
}

function getGitHubPathParent(pathValue: string): string {
  const index = pathValue.lastIndexOf('/');
  return index === -1 ? '' : pathValue.slice(0, index);
}

function getGitHubPathBasename(pathValue: string): string {
  const index = pathValue.lastIndexOf('/');
  return index === -1 ? pathValue : pathValue.slice(index + 1);
}

function resolveGitHubSymlinkTarget(linkPath: string, rawTarget: string): string | null {
  const target = rawTarget.trim();
  if (!target || target.startsWith('/')) {
    return null;
  }
  const parent = getGitHubPathParent(linkPath);
  return normalizeGitHubRepoPath(parent ? `${parent}/${target}` : target);
}

function isGitHubSymlinkTreeEntry(
  entry: GitHubTreeEntry | undefined
): entry is GitHubTreeEntry & { mode: typeof GITHUB_SYMLINK_MODE } {
  return entry?.mode === GITHUB_SYMLINK_MODE;
}

function hasTreePathPrefix(treeByPath: ReadonlyMap<string, GitHubTreeEntry>, pathValue: string) {
  const prefix = `${pathValue}/`;
  for (const pathKey of treeByPath.keys()) {
    if (pathKey.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

function decodeBase64Utf8(content: string): string {
  const normalized = content.replace(/\s/g, '');
  const binary = atob(normalized);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new TextDecoder().decode(bytes);
}

async function githubFetchBlobText(
  token: string,
  repoFullName: string,
  sha: string,
  maxBytes = DEFAULT_GITHUB_SKILL_MD_MAX_BYTES
): Promise<string> {
  const blob = await fetchGithubJson(
    `https://api.github.com/repos/${repoFullName}/git/blobs/${encodeURIComponent(sha)}`,
    token,
    GithubBlobSchema
  );
  if (blob.encoding !== 'base64') {
    throw new Error(`Unsupported GitHub blob encoding: ${blob.encoding}`);
  }
  if (typeof blob.size === 'number' && blob.size > maxBytes) {
    throw new GitHubFileTooLargeError({
      repoFullName,
      path: sha,
      commitHash: sha,
      maxBytes,
    });
  }
  const decoded = decodeBase64Utf8(blob.content);
  if (new TextEncoder().encode(decoded).byteLength > maxBytes) {
    throw new GitHubFileTooLargeError({
      repoFullName,
      path: sha,
      commitHash: sha,
      maxBytes,
    });
  }
  return decoded;
}

async function readGitHubSymlinkTreeTarget(
  token: string,
  repoFullName: string,
  entry: GitHubTreeEntry
): Promise<string> {
  if (!entry.sha) {
    throw new Error(`GitHub symlink entry is missing blob sha: ${entry.path}`);
  }
  return await githubFetchBlobText(token, repoFullName, entry.sha);
}

async function resolveGitHubTreeDirectory(args: {
  token: string;
  repoFullName: string;
  treeByPath: ReadonlyMap<string, GitHubTreeEntry>;
  pathValue: string;
  depth?: number;
}): Promise<{ kind: 'directory'; path: string; isSymlink: boolean } | 'external-symlink' | null> {
  const depth = args.depth ?? 0;
  if (depth > 8) {
    throw new Error(`GitHub symlink loop while resolving ${args.pathValue}`);
  }

  const entry = args.treeByPath.get(args.pathValue);
  if (entry?.type === 'tree') {
    return { kind: 'directory', path: args.pathValue, isSymlink: false };
  }
  if (!entry && hasTreePathPrefix(args.treeByPath, args.pathValue)) {
    return { kind: 'directory', path: args.pathValue, isSymlink: false };
  }
  const symlinkEntry = entry;
  if (symlinkEntry === undefined || !isGitHubSymlinkTreeEntry(symlinkEntry)) {
    return null;
  }

  const target = resolveGitHubSymlinkTarget(
    args.pathValue,
    await readGitHubSymlinkTreeTarget(args.token, args.repoFullName, symlinkEntry)
  );
  if (!target) {
    return 'external-symlink';
  }

  const resolved = await resolveGitHubTreeDirectory({
    ...args,
    pathValue: target,
    depth: depth + 1,
  });
  if (resolved === 'external-symlink' || resolved === null) {
    return resolved;
  }
  return { kind: 'directory', path: resolved.path, isSymlink: true };
}

async function resolveGitHubTreeFile(args: {
  token: string;
  repoFullName: string;
  treeByPath: ReadonlyMap<string, GitHubTreeEntry>;
  pathValue: string;
  depth?: number;
}): Promise<{ kind: 'file'; path: string; isSymlink: boolean } | 'external-symlink' | null> {
  const depth = args.depth ?? 0;
  if (depth > 8) {
    throw new Error(`GitHub symlink loop while resolving ${args.pathValue}`);
  }

  const entry = args.treeByPath.get(args.pathValue);
  if (!entry) {
    return null;
  }
  if (entry.type === 'blob' && !isGitHubSymlinkTreeEntry(entry)) {
    return { kind: 'file', path: args.pathValue, isSymlink: false };
  }
  const symlinkEntry = entry;
  if (!isGitHubSymlinkTreeEntry(symlinkEntry)) {
    return null;
  }

  const target = resolveGitHubSymlinkTarget(
    args.pathValue,
    await readGitHubSymlinkTreeTarget(args.token, args.repoFullName, symlinkEntry)
  );
  if (!target) {
    return 'external-symlink';
  }
  const resolved = await resolveGitHubTreeFile({
    ...args,
    pathValue: target,
    depth: depth + 1,
  });
  if (resolved === 'external-symlink' || resolved === null) {
    return resolved;
  }
  return { kind: 'file', path: resolved.path, isSymlink: true };
}

function getGitHubTreeDirectChildren(
  treeByPath: ReadonlyMap<string, GitHubTreeEntry>,
  parentPath: string
): GitHubTreeEntry[] {
  const prefix = `${parentPath}/`;
  const children = new Map<string, GitHubTreeEntry>();
  for (const entry of treeByPath.values()) {
    if (!entry.path.startsWith(prefix)) {
      continue;
    }
    const rest = entry.path.slice(prefix.length);
    if (!rest || rest.includes('/')) {
      continue;
    }
    children.set(rest, entry);
  }
  return Array.from(children.values()).sort((left, right) => left.path.localeCompare(right.path));
}

async function addGitHubTreeSkillFromDirectory(args: {
  token: string;
  repoFullName: string;
  commitHash: string;
  treeByPath: ReadonlyMap<string, GitHubTreeEntry>;
  groupDir: string;
  displaySkillDir: string;
  realSkillDir: string;
  inheritedSymlink: boolean;
  skills: ProjectSkill[];
  fetchRepoText: (pathValue: string) => Promise<string>;
}): Promise<'added' | 'missing' | 'external-symlink'> {
  const skillMd = await resolveGitHubTreeFile({
    token: args.token,
    repoFullName: args.repoFullName,
    treeByPath: args.treeByPath,
    pathValue: `${args.realSkillDir}/SKILL.md`,
  });
  if (skillMd === null) {
    return 'missing';
  }
  if (skillMd === 'external-symlink') {
    return 'external-symlink';
  }

  const markdown = await args.fetchRepoText(skillMd.path);
  const isSymlink = args.inheritedSymlink || skillMd.isSymlink;
  args.skills.push(
    buildProjectSkill({
      groupDir: args.groupDir,
      displaySkillDir: args.displaySkillDir,
      markdown,
      relativePath: `${args.displaySkillDir}/SKILL.md`,
      isSymlink,
      symlinkTarget: isSymlink ? skillMd.path.split('/').slice(0, -1).join('/') : undefined,
    })
  );
  return 'added';
}

async function scanGitHubTreeProjectSkillGroup(args: {
  token: string;
  repoFullName: string;
  commitHash: string;
  treeByPath: ReadonlyMap<string, GitHubTreeEntry>;
  skillDir: string;
  fetchRepoText: (pathValue: string) => Promise<string>;
}): Promise<ProjectSkillGroup | null> {
  const groupDir = normalizeGitHubSkillDir(args.skillDir);
  const resolvedGroup = await resolveGitHubTreeDirectory({
    token: args.token,
    repoFullName: args.repoFullName,
    treeByPath: args.treeByPath,
    pathValue: groupDir,
  });
  if (!resolvedGroup) {
    return null;
  }

  let skippedExternalSymlinks = 0;
  if (resolvedGroup === 'external-symlink') {
    return {
      scope: 'project',
      dir: groupDir,
      skills: [],
      truncated: false,
      skippedExternalSymlinks: 1,
    };
  }

  const skills: ProjectSkill[] = [];
  // No dedup by resolved path: symlinked / duplicate skill dirs are each listed
  // under their own path so the UI shows every entry (depth-1 scan, no loop).
  const rootSkillResult = await addGitHubTreeSkillFromDirectory({
    token: args.token,
    repoFullName: args.repoFullName,
    commitHash: args.commitHash,
    treeByPath: args.treeByPath,
    groupDir,
    displaySkillDir: groupDir,
    realSkillDir: resolvedGroup.path,
    inheritedSymlink: resolvedGroup.isSymlink,
    skills,
    fetchRepoText: args.fetchRepoText,
  });
  if (rootSkillResult === 'external-symlink') {
    skippedExternalSymlinks += 1;
  }

  for (const child of getGitHubTreeDirectChildren(args.treeByPath, resolvedGroup.path)) {
    if (child.path.endsWith('/SKILL.md') || child.path === `${resolvedGroup.path}/SKILL.md`) {
      continue;
    }
    if (child.type !== 'tree' && !isGitHubSymlinkTreeEntry(child)) {
      continue;
    }

    const childName = getGitHubPathBasename(child.path);
    const resolvedChild = await resolveGitHubTreeDirectory({
      token: args.token,
      repoFullName: args.repoFullName,
      treeByPath: args.treeByPath,
      pathValue: child.path,
    });
    if (!resolvedChild) {
      continue;
    }
    if (resolvedChild === 'external-symlink') {
      skippedExternalSymlinks += 1;
      continue;
    }

    const addResult = await addGitHubTreeSkillFromDirectory({
      token: args.token,
      repoFullName: args.repoFullName,
      commitHash: args.commitHash,
      treeByPath: args.treeByPath,
      groupDir,
      displaySkillDir: `${groupDir}/${childName}`,
      realSkillDir: resolvedChild.path,
      inheritedSymlink: resolvedGroup.isSymlink || resolvedChild.isSymlink,
      skills,
      fetchRepoText: args.fetchRepoText,
    });
    if (addResult === 'external-symlink') {
      skippedExternalSymlinks += 1;
    }
  }

  skills.sort((left, right) => {
    const nameCompare = left.name.localeCompare(right.name);
    return nameCompare === 0 ? left.relativePath.localeCompare(right.relativePath) : nameCompare;
  });

  if (skills.length === 0 && skippedExternalSymlinks === 0) {
    return null;
  }
  return {
    scope: 'project',
    dir: groupDir,
    skills,
    truncated: false,
    ...(skippedExternalSymlinks > 0 ? { skippedExternalSymlinks } : {}),
  };
}

async function githubFetchContentsOrNull(
  token: string,
  repoFullName: string,
  pathValue: string,
  ref: string
): Promise<GitHubContentsItem | GitHubContentsItem[] | null> {
  const encodedPath = encodeGitHubPath(pathValue);
  const apiUrl = new URL(`https://api.github.com/repos/${repoFullName}/contents/${encodedPath}`);
  apiUrl.searchParams.set('ref', ref);
  const res = await fetch(apiUrl.toString(), { headers: authHeaders(token) });
  const text = await res.text();
  if (res.status === 404) {
    return null;
  }
  if (res.status === 401) {
    throw new GitHubAuthError();
  }
  if (!res.ok) {
    throw new Error(`GitHub contents API error: ${res.status} ${text}`);
  }
  return GithubContentsResponseSchema.parse(JSON.parse(text) as unknown);
}

function isGitHubContentsDirectory(
  value: GitHubContentsItem | GitHubContentsItem[]
): value is GitHubContentsItem[] {
  return Array.isArray(value);
}

async function resolveGitHubContentsDirectory(args: {
  token: string;
  repoFullName: string;
  commitHash: string;
  pathValue: string;
  depth?: number;
}): Promise<
  | { kind: 'directory'; path: string; entries: GitHubContentsItem[]; isSymlink: boolean }
  | 'external-symlink'
  | null
> {
  const depth = args.depth ?? 0;
  if (depth > 8) {
    throw new Error(`GitHub symlink loop while resolving ${args.pathValue}`);
  }
  const contents = await githubFetchContentsOrNull(
    args.token,
    args.repoFullName,
    args.pathValue,
    args.commitHash
  );
  if (!contents) {
    return null;
  }
  if (isGitHubContentsDirectory(contents)) {
    return { kind: 'directory', path: args.pathValue, entries: contents, isSymlink: false };
  }
  if (contents.type !== 'symlink') {
    return null;
  }

  const rawTarget =
    contents.target ??
    (contents.sha
      ? await githubFetchBlobText(args.token, args.repoFullName, contents.sha)
      : undefined);
  if (!rawTarget) {
    throw new Error(`GitHub symlink is missing target: ${contents.path}`);
  }
  const target = resolveGitHubSymlinkTarget(args.pathValue, rawTarget);
  if (!target) {
    return 'external-symlink';
  }
  const resolved = await resolveGitHubContentsDirectory({
    ...args,
    pathValue: target,
    depth: depth + 1,
  });
  if (!resolved || resolved === 'external-symlink') {
    return resolved;
  }
  return { ...resolved, isSymlink: true };
}

async function resolveGitHubContentsFile(args: {
  token: string;
  repoFullName: string;
  commitHash: string;
  pathValue: string;
  depth?: number;
}): Promise<{ kind: 'file'; path: string; isSymlink: boolean } | 'external-symlink' | null> {
  const depth = args.depth ?? 0;
  if (depth > 8) {
    throw new Error(`GitHub symlink loop while resolving ${args.pathValue}`);
  }
  const contents = await githubFetchContentsOrNull(
    args.token,
    args.repoFullName,
    args.pathValue,
    args.commitHash
  );
  if (!contents || isGitHubContentsDirectory(contents)) {
    return null;
  }
  if (contents.type === 'file') {
    return { kind: 'file', path: args.pathValue, isSymlink: false };
  }
  if (contents.type !== 'symlink') {
    return null;
  }

  const rawTarget =
    contents.target ??
    (contents.sha
      ? await githubFetchBlobText(args.token, args.repoFullName, contents.sha)
      : undefined);
  if (!rawTarget) {
    throw new Error(`GitHub symlink is missing target: ${contents.path}`);
  }
  const target = resolveGitHubSymlinkTarget(args.pathValue, rawTarget);
  if (!target) {
    return 'external-symlink';
  }
  const resolved = await resolveGitHubContentsFile({
    ...args,
    pathValue: target,
    depth: depth + 1,
  });
  if (!resolved || resolved === 'external-symlink') {
    return resolved;
  }
  return { kind: 'file', path: resolved.path, isSymlink: true };
}

async function addGitHubContentsSkillFromDirectory(args: {
  token: string;
  repoFullName: string;
  commitHash: string;
  groupDir: string;
  displaySkillDir: string;
  realSkillDir: string;
  inheritedSymlink: boolean;
  skills: ProjectSkill[];
  fetchRepoText: (pathValue: string) => Promise<string>;
}): Promise<'added' | 'missing' | 'external-symlink'> {
  const skillMd = await resolveGitHubContentsFile({
    token: args.token,
    repoFullName: args.repoFullName,
    commitHash: args.commitHash,
    pathValue: `${args.realSkillDir}/SKILL.md`,
  });
  if (!skillMd) {
    return 'missing';
  }
  if (skillMd === 'external-symlink') {
    return 'external-symlink';
  }

  const markdown = await args.fetchRepoText(skillMd.path);
  const isSymlink = args.inheritedSymlink || skillMd.isSymlink;
  args.skills.push(
    buildProjectSkill({
      groupDir: args.groupDir,
      displaySkillDir: args.displaySkillDir,
      markdown,
      relativePath: `${args.displaySkillDir}/SKILL.md`,
      isSymlink,
      symlinkTarget: isSymlink ? skillMd.path.split('/').slice(0, -1).join('/') : undefined,
    })
  );
  return 'added';
}

async function scanGitHubContentsProjectSkillGroup(args: {
  token: string;
  repoFullName: string;
  commitHash: string;
  skillDir: string;
  fetchRepoText: (pathValue: string) => Promise<string>;
}): Promise<ProjectSkillGroup | null> {
  const groupDir = normalizeGitHubSkillDir(args.skillDir);
  const resolvedGroup = await resolveGitHubContentsDirectory({
    token: args.token,
    repoFullName: args.repoFullName,
    commitHash: args.commitHash,
    pathValue: groupDir,
  });
  if (!resolvedGroup) {
    return null;
  }
  if (resolvedGroup === 'external-symlink') {
    return {
      scope: 'project',
      dir: groupDir,
      skills: [],
      truncated: false,
      skippedExternalSymlinks: 1,
    };
  }

  let skippedExternalSymlinks = 0;
  const skills: ProjectSkill[] = [];
  // No dedup by resolved path: symlinked / duplicate skill dirs are each listed
  // under their own path so the UI shows every entry (depth-1 scan, no loop).
  const rootSkillResult = await addGitHubContentsSkillFromDirectory({
    token: args.token,
    repoFullName: args.repoFullName,
    commitHash: args.commitHash,
    groupDir,
    displaySkillDir: groupDir,
    realSkillDir: resolvedGroup.path,
    inheritedSymlink: resolvedGroup.isSymlink,
    skills,
    fetchRepoText: args.fetchRepoText,
  });
  if (rootSkillResult === 'external-symlink') {
    skippedExternalSymlinks += 1;
  }

  for (const entry of [...resolvedGroup.entries].sort((left, right) =>
    left.path.localeCompare(right.path)
  )) {
    if (entry.name === 'SKILL.md' || (entry.type !== 'dir' && entry.type !== 'symlink')) {
      continue;
    }

    let realSkillDir = entry.path;
    let entryIsSymlink = false;
    if (entry.type === 'symlink') {
      const rawTarget =
        entry.target ??
        (entry.sha ? await githubFetchBlobText(args.token, args.repoFullName, entry.sha) : '');
      const target = resolveGitHubSymlinkTarget(entry.path, rawTarget);
      if (!target) {
        skippedExternalSymlinks += 1;
        continue;
      }
      realSkillDir = target;
      entryIsSymlink = true;
    }

    const addResult = await addGitHubContentsSkillFromDirectory({
      token: args.token,
      repoFullName: args.repoFullName,
      commitHash: args.commitHash,
      groupDir,
      displaySkillDir: `${groupDir}/${entry.name}`,
      realSkillDir,
      inheritedSymlink: resolvedGroup.isSymlink || entryIsSymlink,
      skills,
      fetchRepoText: args.fetchRepoText,
    });
    if (addResult === 'external-symlink') {
      skippedExternalSymlinks += 1;
    }
  }

  skills.sort((left, right) => {
    const nameCompare = left.name.localeCompare(right.name);
    return nameCompare === 0 ? left.relativePath.localeCompare(right.relativePath) : nameCompare;
  });

  if (skills.length === 0 && skippedExternalSymlinks === 0) {
    return null;
  }
  return {
    scope: 'project',
    dir: groupDir,
    skills,
    truncated: false,
    ...(skippedExternalSymlinks > 0 ? { skippedExternalSymlinks } : {}),
  };
}

function normalizeGitHubLocalLockSource(source: string): string | null {
  const trimmed = source.trim().replace(/\\/g, '/');
  if (!trimmed || trimmed.includes('\0') || trimmed.startsWith('/')) {
    return null;
  }
  const parts: string[] = [];
  for (const rawPart of trimmed.split('/')) {
    if (!rawPart || rawPart === '.') {
      continue;
    }
    if (rawPart === '..') {
      if (parts.length === 0) {
        return null;
      }
      parts.pop();
      continue;
    }
    parts.push(rawPart);
  }
  return parts.join('/');
}

function ensureSkillMdPath(rawPath: string): string {
  const trimmed = rawPath.replace(/\/+$/, '');
  const lower = trimmed.toLowerCase();
  if (lower === 'skill.md' || lower.endsWith('/skill.md')) {
    return trimmed;
  }
  return `${trimmed}/SKILL.md`;
}

function getLocalLockSkillCandidatePaths(entry: ParsedSkillsLockEntry): string[] {
  const normalizedSource = normalizeGitHubLocalLockSource(entry.source);
  if (normalizedSource === null) {
    return [];
  }
  const candidates: string[] = [];
  const addCandidate = (rawPath: string) => {
    const normalized = normalizeGitHubRepoPath(rawPath);
    if (normalized && !candidates.includes(normalized)) {
      candidates.push(normalized);
    }
  };

  if (entry.skillPath) {
    addCandidate(ensureSkillMdPath(entry.skillPath));
    if (normalizedSource) {
      addCandidate(ensureSkillMdPath(`${normalizedSource}/${entry.skillPath}`));
    }
  }

  const isSafeKeySegment =
    !entry.key.includes('/') &&
    !entry.key.includes('\\') &&
    entry.key !== '.' &&
    entry.key !== '..';
  if (normalizedSource) {
    if (isSafeKeySegment) {
      addCandidate(`${normalizedSource}/${entry.key}/SKILL.md`);
    }
    addCandidate(`${normalizedSource}/SKILL.md`);
  } else if (isSafeKeySegment) {
    addCandidate(`${entry.key}/SKILL.md`);
  }

  return candidates;
}

function buildLockfileProjectSkill(args: {
  entry: ParsedSkillsLockEntry;
  resolved?: { path: string; isSymlink: boolean };
  markdown?: string;
}): ProjectSkill {
  const { entry, resolved, markdown } = args;
  const lockfile: ProjectSkillLockfileMeta = {
    source: entry.source,
    sourceType: entry.sourceType,
    ...(entry.ref ? { ref: entry.ref } : {}),
    ...(entry.commit ? { commit: entry.commit } : {}),
    ...(entry.skillPath ? { skillPath: entry.skillPath } : {}),
  };

  if (resolved && markdown !== undefined) {
    let metadata: ReturnType<typeof extractProjectSkillMetadata>;
    try {
      metadata = extractProjectSkillMetadata(markdown, entry.key);
    } catch {
      metadata = { name: entry.key };
    }
    const content = getSkillMarkdownBody(markdown);
    return {
      id: `${SKILLS_LOCK_FILE}/${entry.key}`,
      relativePath: resolved.path,
      isSymlink: resolved.isSymlink,
      ...(resolved.isSymlink
        ? { symlinkTarget: resolved.path.split('/').slice(0, -1).join('/') }
        : {}),
      ...(content ? { content } : {}),
      ...metadata,
      lockfile,
    };
  }

  return {
    id: `${SKILLS_LOCK_FILE}/${entry.key}`,
    name: entry.key,
    relativePath: entry.skillPath ?? entry.source,
    isSymlink: false,
    lockfile,
  };
}

async function scanGitHubLockfileProjectSkillGroup(args: {
  resolveFile: (
    pathValue: string
  ) => Promise<{ kind: 'file'; path: string; isSymlink: boolean } | 'external-symlink' | null>;
  fetchRepoText: (pathValue: string) => Promise<string>;
}): Promise<ProjectSkillGroup | null> {
  const lockFile = await args.resolveFile(SKILLS_LOCK_FILE);
  if (!lockFile || lockFile === 'external-symlink') {
    return null;
  }

  let rawLockJson: string;
  try {
    rawLockJson = await args.fetchRepoText(lockFile.path);
  } catch (error) {
    if (error instanceof GitHubAuthError) {
      throw error;
    }
    return null;
  }

  const entries = parseSkillsLockFile(rawLockJson);
  if (entries.length === 0) {
    return null;
  }

  const skills: ProjectSkill[] = [];
  for (const entry of entries) {
    if (entry.sourceType === 'local') {
      let resolved: { path: string; isSymlink: boolean } | undefined;
      let markdown: string | undefined;
      for (const candidatePath of getLocalLockSkillCandidatePaths(entry)) {
        let match: { kind: 'file'; path: string; isSymlink: boolean } | 'external-symlink' | null;
        try {
          match = await args.resolveFile(candidatePath);
        } catch (error) {
          if (error instanceof GitHubAuthError) {
            throw error;
          }
          continue;
        }
        if (!match || match === 'external-symlink') {
          continue;
        }
        try {
          markdown = await args.fetchRepoText(match.path);
          resolved = { path: match.path, isSymlink: match.isSymlink };
          break;
        } catch (error) {
          if (error instanceof GitHubAuthError) {
            throw error;
          }
        }
      }
      skills.push(buildLockfileProjectSkill({ entry, resolved, markdown }));
      continue;
    }

    // External locked entries stay read-only metadata without cross-repo API fetches.
    skills.push(buildLockfileProjectSkill({ entry }));
  }

  skills.sort((left, right) => {
    const nameCompare = left.name.localeCompare(right.name);
    return nameCompare === 0 ? left.id.localeCompare(right.id) : nameCompare;
  });

  return {
    scope: 'project',
    dir: SKILLS_LOCK_FILE,
    sourceKind: 'lockfile',
    skills,
    truncated: false,
  };
}

function resolveGitHubReviewThreadLine(root: GitHubReviewComment): number {
  return root.line ?? root.originalLine ?? root.startLine ?? root.originalStartLine ?? 0;
}

export function groupGitHubReviewComments(
  comments: readonly GitHubReviewComment[]
): GitHubReviewThread[] {
  const roots = new Map<number, GitHubReviewComment>();
  const byRootId = new Map<number, GitHubReviewComment[]>();

  for (const comment of comments) {
    if (comment.inReplyToId === undefined) {
      roots.set(comment.id, comment);
      byRootId.set(comment.id, [comment]);
      continue;
    }

    const existing = byRootId.get(comment.inReplyToId);
    if (existing) {
      existing.push(comment);
    } else {
      byRootId.set(comment.inReplyToId, [comment]);
    }
  }

  for (const [rootId, threadComments] of byRootId) {
    if (roots.has(rootId)) {
      continue;
    }
    const fallbackRoot = threadComments[0];
    if (fallbackRoot) {
      roots.set(rootId, fallbackRoot);
    }
  }

  return Array.from(byRootId.entries())
    .map(([rootId, threadComments]): GitHubReviewThread | null => {
      const root = roots.get(rootId);
      if (!root) {
        return null;
      }
      const sortedComments = [...threadComments].sort((a, b) =>
        a.createdAt.localeCompare(b.createdAt)
      );
      const anchorLine = resolveGitHubReviewThreadLine(root);
      return {
        id: rootId,
        anchor: {
          path: root.path,
          line: anchorLine,
          side: root.side,
          startLine: root.startLine,
          startSide: root.startSide,
        },
        comments: sortedComments,
        outdated: root.line === null,
        diffHunk: root.diffHunk,
        subjectType: root.subjectType,
      };
    })
    .filter((thread): thread is GitHubReviewThread => thread !== null)
    .sort((a, b) => {
      const pathCompare = a.anchor.path.localeCompare(b.anchor.path);
      if (pathCompare !== 0) return pathCompare;
      if (a.anchor.line !== b.anchor.line) return a.anchor.line - b.anchor.line;
      return a.id - b.id;
    });
}

export function lodyAnchorToGitHubParams(
  anchor: CommentAnchor,
  prMeta: SessionPullRequestMeta,
  headCommitSha: string | undefined = (prMeta as SessionPullRequestLegacyMetaFields).headCommitSha
): GitHubReviewCommentPosition {
  if (anchor.anchorType !== 'diff') {
    throw new Error('Only diff comments can be synced to GitHub review comments.');
  }
  const path = anchor.path.trim();
  if (!path) {
    throw new Error('Cannot sync comment to GitHub without a file path.');
  }
  if (anchor.side !== 'additions' && anchor.side !== 'deletions') {
    throw new Error('Cannot sync comment to GitHub without a diff side.');
  }
  if (!Number.isFinite(anchor.lineNumber) || anchor.lineNumber <= 0) {
    throw new Error('Cannot sync comment to GitHub without a valid line number.');
  }
  const commitSha = headCommitSha?.trim();
  if (!commitSha) {
    throw new Error('Cannot sync comment to GitHub without the pull request head commit SHA.');
  }

  return {
    path,
    side: anchor.side === 'additions' ? 'RIGHT' : 'LEFT',
    line: anchor.lineNumber,
    commit_id: commitSha,
  };
}

/**
 * Fetch a file's content at a specific commit.
 * Falls back to raw.githubusercontent.com for large files.
 */
/**
 * Fetch a file's contents from the GitHub contents API at a commit/branch,
 * reading the response body with `readBody` (text or raw bytes). Shared by the
 * text and bytes public helpers so the auth/404/too-large + raw fallback logic
 * stays single-sourced.
 */
async function githubFetchFileBodyAtCommit<T>(
  token: string,
  repoFullName: string,
  path: string,
  commitHash: string,
  maxBytes: number,
  readBody: (response: Response, options: GitHubFileReadOptions) => Promise<T>
): Promise<T> {
  const encodedPath = encodeGitHubPath(path);
  const readOptions: GitHubFileReadOptions = { repoFullName, path, commitHash, maxBytes };

  const apiUrl = new URL(`https://api.github.com/repos/${repoFullName}/contents/${encodedPath}`);
  apiUrl.searchParams.set('ref', commitHash);

  const res = await fetch(apiUrl.toString(), {
    headers: {
      accept: 'application/vnd.github.raw',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      'x-github-api-version': GITHUB_API_VERSION,
    },
  });

  if (res.status === 404) {
    throw new GitHubFileNotFoundError({ repoFullName, path, commitHash });
  }

  if (res.status === 401) {
    throw new GitHubAuthError();
  }

  if (res.ok) {
    return await readBody(res, readOptions);
  }

  const body = await res.text();
  if (isGitHubRateLimitResponse(res.status, res.headers, body)) {
    throw new GitHubRateLimitError({
      status: res.status,
      resetAtMs: parseGitHubRateLimitResetMs(res.headers),
    });
  }
  if (res.status === 403 && body.toLowerCase().includes('too large')) {
    const rawUrl = `https://raw.githubusercontent.com/${repoFullName}/${encodeURIComponent(
      commitHash
    )}/${encodedPath}`;
    const rawRes = await fetch(rawUrl, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    if (rawRes.status === 404) {
      throw new GitHubFileNotFoundError({ repoFullName, path, commitHash });
    }
    if (rawRes.ok) {
      return await readBody(rawRes, readOptions);
    }
    const rawBody = await rawRes.text();
    throw new Error(`GitHub raw fetch error: ${rawRes.status} ${rawBody}`);
  }

  throw new Error(`GitHub contents API error: ${res.status} ${body}`);
}

export async function githubFetchFileAtCommit(
  token: string,
  repoFullName: string,
  path: string,
  commitHash: string,
  options?: { maxBytes?: number }
): Promise<string> {
  return await githubFetchFileBodyAtCommit(
    token,
    repoFullName,
    path,
    commitHash,
    options?.maxBytes ?? DEFAULT_GITHUB_FILE_READ_MAX_BYTES,
    readGitHubFileTextWithLimit
  );
}

/**
 * Like {@link githubFetchFileAtCommit} but returns the raw bytes, for binary
 * files such as images that must not be UTF-8 decoded.
 */
export async function githubFetchFileBytesAtCommit(
  token: string,
  repoFullName: string,
  path: string,
  commitHash: string,
  options?: { maxBytes?: number }
): Promise<Uint8Array> {
  return await githubFetchFileBodyAtCommit(
    token,
    repoFullName,
    path,
    commitHash,
    options?.maxBytes ?? DEFAULT_GITHUB_FILE_READ_MAX_BYTES,
    readGitHubFileBytesWithLimit
  );
}

const GithubMatchingRefListSchema = z.array(z.object({ ref: z.string() }).passthrough());

export const GITHUB_BRANCH_PAGE_SIZE = 100;

export type GitHubBranchPage = {
  branches: string[];
  nextPageUrl: string | null;
};

export type GitHubBranchesFirstPageResult = GitHubBranchesResult & {
  nextPageUrl: string | null;
};

function branchesPageUrl(repoFullName: string): string {
  return `https://api.github.com/repos/${repoFullName}/branches?per_page=${GITHUB_BRANCH_PAGE_SIZE}`;
}

/**
 * The token is attached to every page request, so a cursor must point back at
 * this repository's branch listing on the GitHub API host and nowhere else.
 * GitHub's `next` links may use the `/repositories/<id>/branches` form.
 */
function assertBranchesPageUrl(repoFullName: string, pageUrl: string): void {
  let url: URL;
  try {
    url = new URL(pageUrl);
  } catch {
    throw new Error(`Invalid GitHub branches page URL: ${pageUrl}`);
  }
  const expectedPath = `/repos/${repoFullName}/branches`.toLowerCase();
  const isRepoPath = url.pathname.toLowerCase() === expectedPath;
  const isRepoIdPath = /^\/repositories\/\d+\/branches$/.test(url.pathname);
  if (url.origin !== 'https://api.github.com' || (!isRepoPath && !isRepoIdPath)) {
    throw new Error(`Unexpected GitHub branches page URL: ${pageUrl}`);
  }
}

async function fetchBranchesPage(token: string, pageUrl: string): Promise<GitHubBranchPage> {
  const res = await fetch(pageUrl, { headers: authHeaders(token) });
  const text = await res.text();
  if (!res.ok) {
    if (res.status === 401) {
      throw new GitHubAuthError();
    }
    throw new Error(`GitHub API error: ${res.status} ${text}`);
  }
  const page = GithubBranchListSchema.parse(JSON.parse(text) as unknown);
  const branches: string[] = [];
  for (const item of page) {
    const name = item.name.trim();
    if (name) branches.push(name);
  }
  return { branches, nextPageUrl: parseNextLink(res.headers.get('link')) };
}

function withDefaultBranch(
  branches: Iterable<string>,
  defaultBranch: string
): GitHubBranchesResult {
  const sortedBranches = Array.from(new Set(branches)).sort((a, b) => a.localeCompare(b));
  // Only include defaultBranch if the repo actually has branches.
  if (sortedBranches.length > 0 && !sortedBranches.includes(defaultBranch)) {
    sortedBranches.push(defaultBranch);
    sortedBranches.sort((a, b) => a.localeCompare(b));
  }
  return {
    defaultBranch: sortedBranches.length > 0 ? defaultBranch : '',
    branches: sortedBranches,
  };
}

export async function githubFetchBranchesFirstPage(
  token: string,
  repoFullName: string
): Promise<GitHubBranchesFirstPageResult> {
  const [repoMeta, page] = await Promise.all([
    fetchGithubJson(
      `https://api.github.com/repos/${repoFullName}`,
      token,
      GithubRepoDefaultBranchSchema
    ),
    fetchBranchesPage(token, branchesPageUrl(repoFullName)),
  ]);
  return {
    ...withDefaultBranch(page.branches, repoMeta.default_branch),
    nextPageUrl: page.nextPageUrl,
  };
}

export async function githubFetchBranchesPage(
  token: string,
  repoFullName: string,
  pageUrl: string
): Promise<GitHubBranchPage> {
  assertBranchesPageUrl(repoFullName, pageUrl);
  return await fetchBranchesPage(token, pageUrl);
}

/**
 * Branches whose name starts with `prefix` (GitHub matching-refs). Empty, `.`
 * and `..` segments return no result: they survive `encodeURIComponent` and
 * would normalize the request out of `refs/heads/`.
 */
export async function githubSearchBranches(
  token: string,
  repoFullName: string,
  prefix: string
): Promise<string[]> {
  const segments = prefix.trim().split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return [];
  const encodedPrefix = segments.map((segment) => encodeURIComponent(segment)).join('/');
  const refs = await fetchGithubJson(
    `https://api.github.com/repos/${repoFullName}/git/matching-refs/heads/${encodedPrefix}?per_page=${GITHUB_BRANCH_PAGE_SIZE}`,
    token,
    GithubMatchingRefListSchema
  );
  const branches = new Set<string>();
  for (const { ref } of refs) {
    if (!ref.startsWith('refs/heads/')) continue;
    const name = ref.slice('refs/heads/'.length).trim();
    if (name) branches.add(name);
  }
  return Array.from(branches).sort((a, b) => a.localeCompare(b));
}

/**
 * List every branch in a repository, plus its default branch. This walks all
 * pages serially; interactive pickers use {@link githubFetchBranchesFirstPage}.
 */
export async function githubFetchBranches(
  token: string,
  repoFullName: string
): Promise<GitHubBranchesResult> {
  const first = await githubFetchBranchesFirstPage(token, repoFullName);
  const branches = new Set(first.branches);
  let nextUrl = first.nextPageUrl;
  while (nextUrl) {
    const page = await githubFetchBranchesPage(token, repoFullName, nextUrl);
    for (const branch of page.branches) branches.add(branch);
    nextUrl = page.nextPageUrl;
  }
  return {
    defaultBranch: first.defaultBranch,
    branches: Array.from(branches).sort((a, b) => a.localeCompare(b)),
  };
}

export async function githubFetchDefaultBranch(
  token: string,
  repoFullName: string
): Promise<string> {
  const repoMeta = await fetchGithubJson(
    `https://api.github.com/repos/${repoFullName}`,
    token,
    GithubRepoDefaultBranchSchema
  );
  return repoMeta.default_branch;
}

export async function githubFetchDefaultBranchHead(
  token: string,
  repoFullName: string
): Promise<GitHubDefaultBranchHeadResult> {
  const repoMeta = await fetchGithubJson(
    `https://api.github.com/repos/${repoFullName}`,
    token,
    GithubRepoDefaultBranchSchema
  );
  const defaultBranch = repoMeta.default_branch;

  try {
    const ref = await fetchGithubJson(
      `https://api.github.com/repos/${repoFullName}/git/ref/heads/${encodeURIComponent(defaultBranch)}`,
      token,
      GithubRefSchema
    );
    return { defaultBranch, headSha: ref.object.sha };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('409')) {
      return { defaultBranch, headSha: '' };
    }
    throw error;
  }
}

export async function githubFetchTreeLevel(
  token: string,
  repoFullName: string,
  treeShaOrRef: string
): Promise<GitHubTreeLevelResult> {
  const tree = await fetchGithubJson(
    `https://api.github.com/repos/${repoFullName}/git/trees/${encodeURIComponent(treeShaOrRef)}`,
    token,
    GithubTreeSchema
  );

  return {
    entries: tree.tree
      .filter((entry) => entry.path.trim().length > 0 && entry.type && entry.sha)
      .map((entry) => ({
        path: entry.path,
        type: entry.type as string,
        sha: entry.sha as string,
        ...(entry.size === undefined ? {} : { size: entry.size }),
      }))
      .sort((left, right) => {
        if (left.type !== right.type) {
          return left.type === 'tree' ? -1 : 1;
        }
        return left.path.localeCompare(right.path);
      }),
    truncated: tree.truncated ?? false,
  };
}

export async function githubFetchProjectSkillsAtCommit(
  token: string,
  repoFullName: string,
  commitHash: string,
  skillDirs: readonly string[]
): Promise<ProjectSkillsResult & { treeTruncated: boolean }> {
  const normalizedSkillDirs = [
    ...new Set(skillDirs.map((skillDir) => normalizeGitHubSkillDir(skillDir))),
  ].sort((left, right) => left.localeCompare(right));
  if (!commitHash) {
    return { groups: [], contentFingerprint: '', treeTruncated: false };
  }

  const tree = await fetchGithubJson(
    `https://api.github.com/repos/${repoFullName}/git/trees/${encodeURIComponent(commitHash)}?recursive=1`,
    token,
    GithubTreeSchema
  );

  const fileTextCache = new Map<string, Promise<string>>();
  const fetchRepoText = (pathValue: string): Promise<string> => {
    let pending = fileTextCache.get(pathValue);
    if (!pending) {
      pending = githubFetchFileAtCommit(token, repoFullName, pathValue, commitHash, {
        maxBytes: DEFAULT_GITHUB_SKILL_MD_MAX_BYTES,
      });
      fileTextCache.set(pathValue, pending);
    }
    return pending;
  };

  const groups: ProjectSkillGroup[] = [];
  if (tree.truncated === true) {
    for (const skillDir of normalizedSkillDirs) {
      try {
        const group = await scanGitHubContentsProjectSkillGroup({
          token,
          repoFullName,
          commitHash,
          skillDir,
          fetchRepoText,
        });
        if (group) {
          groups.push(group);
        }
      } catch (error) {
        groups.push({
          scope: 'project',
          dir: skillDir,
          skills: [],
          truncated: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    try {
      const lockfileGroup = await scanGitHubLockfileProjectSkillGroup({
        resolveFile: (pathValue) =>
          resolveGitHubContentsFile({ token, repoFullName, commitHash, pathValue }),
        fetchRepoText,
      });
      if (lockfileGroup) {
        groups.push(lockfileGroup);
      }
    } catch (error) {
      if (error instanceof GitHubAuthError) {
        throw error;
      }
    }
  } else {
    const treeByPath = new Map<string, GitHubTreeEntry>();
    for (const entry of tree.tree) {
      const pathValue = normalizeGitHubRepoPath(entry.path);
      if (!pathValue || !entry.type) {
        continue;
      }
      treeByPath.set(pathValue, { ...entry, path: pathValue });
    }

    for (const skillDir of normalizedSkillDirs) {
      try {
        const group = await scanGitHubTreeProjectSkillGroup({
          token,
          repoFullName,
          commitHash,
          treeByPath,
          skillDir,
          fetchRepoText,
        });
        if (group) {
          groups.push(group);
        }
      } catch (error) {
        groups.push({
          scope: 'project',
          dir: skillDir,
          skills: [],
          truncated: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    try {
      const lockfileGroup = await scanGitHubLockfileProjectSkillGroup({
        resolveFile: (pathValue) =>
          resolveGitHubTreeFile({ token, repoFullName, treeByPath, pathValue }),
        fetchRepoText,
      });
      if (lockfileGroup) {
        groups.push(lockfileGroup);
      }
    } catch (error) {
      if (error instanceof GitHubAuthError) {
        throw error;
      }
    }
  }

  groups.sort((left, right) => left.dir.localeCompare(right.dir));
  return {
    groups: applyProjectSkillsResultBudget(groups),
    contentFingerprint: commitHash,
    treeTruncated: tree.truncated ?? false,
  };
}

/**
 * List all file paths in a repository's default branch (recursive git tree).
 */
export async function githubFetchFilePaths(
  token: string,
  repoFullName: string,
  branch?: string
): Promise<GitHubFilePathsResult> {
  const repoMeta = await fetchGithubJson(
    `https://api.github.com/repos/${repoFullName}`,
    token,
    GithubRepoDefaultBranchSchema
  );
  const defaultBranch = repoMeta.default_branch;
  const selectedBranch = branch?.trim() || defaultBranch;

  // Empty repos return 409 when accessing git refs
  let ref;
  try {
    ref = await fetchGithubJson(
      `https://api.github.com/repos/${repoFullName}/git/ref/heads/${encodeURIComponent(selectedBranch)}`,
      token,
      GithubRefSchema
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('409')) {
      return { defaultBranch, headSha: '', paths: [], truncated: false };
    }
    throw error;
  }

  const headSha = ref.object.sha;

  const tree = await fetchGithubJson(
    `https://api.github.com/repos/${repoFullName}/git/trees/${encodeURIComponent(selectedBranch)}?recursive=1`,
    token,
    GithubTreeSchema
  );

  const paths = tree.tree
    .filter((entry) => entry.type === 'blob' && entry.path.trim().length > 0)
    .map((entry) => entry.path)
    .sort((a, b) => a.localeCompare(b));

  return {
    defaultBranch,
    headSha,
    paths,
    truncated: tree.truncated ?? false,
  };
}

/**
 * Fetch open issues and PRs for #mention autocomplete.
 * Pulls 2 pages of 100, normalizes, dedupes, and returns the top 200.
 */
export async function githubFetchIssuesAndPRs(
  token: string,
  repoFullName: string
): Promise<GitHubIssueOrPR[]> {
  const CACHE_MAX_ITEMS = 200;

  // The two pages are independent, and the dedupe/sort below does not care what
  // order they arrive in — so serializing them only doubled the latency the
  // mention menu waits through.
  const pages = await Promise.all(
    [1, 2].map((page) => {
      const url = new URL(`https://api.github.com/repos/${repoFullName}/issues`);
      url.searchParams.set('state', 'open');
      url.searchParams.set('per_page', '100');
      url.searchParams.set('sort', 'updated');
      url.searchParams.set('direction', 'desc');
      url.searchParams.set('page', String(page));
      return fetchGithubJson(url.toString(), token, GithubMentionIssuesResponseSchema);
    })
  );

  const all: GitHubIssueOrPR[] = [];
  for (const pageItems of pages) {
    for (const item of pageItems) {
      if (item.state !== 'open') continue;
      const type: 'issue' | 'pr' = item.pull_request ? 'pr' : 'issue';
      all.push({
        number: item.number,
        url: item.html_url,
        title: item.title,
        type,
        updatedAtMs: parseGithubUpdatedAtMs(item.updated_at),
      });
    }
  }

  // Dedupe and sort
  const deduped = new Map<string, GitHubIssueOrPR>();
  for (const item of all) {
    const key = `${item.type}:${item.number}`;
    const existing = deduped.get(key);
    if (!existing || item.updatedAtMs > existing.updatedAtMs) {
      deduped.set(key, item);
    }
  }

  return Array.from(deduped.values())
    .sort((a, b) => {
      if (a.updatedAtMs !== b.updatedAtMs) return b.updatedAtMs - a.updatedAtMs;
      if (a.type !== b.type) return a.type === 'issue' ? -1 : 1;
      return b.number - a.number;
    })
    .slice(0, CACHE_MAX_ITEMS);
}

/**
 * Fetch the current PR head SHA. Used when old session metadata does not yet
 * include `headCommitSha`.
 */
export async function githubFetchPullRequestHeadSha(
  token: string,
  repoFullName: string,
  prNumber: number
): Promise<string> {
  const pr = await fetchGithubJson(
    `https://api.github.com/repos/${repoFullName}/pulls/${prNumber}`,
    token,
    GithubPullRequestHeadSchema
  );
  return pr.head.sha;
}

/**
 * Fetch PR review comments, group replies into review threads, and cap the
 * result at the most recent 300 API items.
 */
export async function githubFetchPRReviewComments(
  token: string,
  repoFullName: string,
  prNumber: number,
  options?: GitHubReadRequestOptions
): Promise<GitHubReviewThread[]> {
  const all: GitHubReviewComment[] = [];
  let nextUrl: string | null =
    `https://api.github.com/repos/${repoFullName}/pulls/${prNumber}/comments?per_page=100`;

  while (nextUrl && all.length < 300) {
    const res = await fetch(nextUrl, { headers: authHeaders(token), cache: options?.cache });
    const text = await res.text();
    if (!res.ok) {
      if (res.status === 401) {
        throw new GitHubAuthError();
      }
      throw new Error(`GitHub API error: ${res.status} ${text}`);
    }
    const page = GithubReviewCommentsResponseSchema.parse(JSON.parse(text) as unknown);
    all.push(...page);
    nextUrl = parseNextLink(res.headers.get('link'));
  }

  const recent = all
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .slice(Math.max(0, all.length - 300));
  return groupGitHubReviewComments(recent);
}

/**
 * Create a line-anchored review comment. GitHub validates the body against a
 * oneOf schema whose `line` variant rejects `subject_type`, so it is omitted.
 */
export async function githubCreatePRReviewComment(
  token: string,
  repoFullName: string,
  prNumber: number,
  input: GitHubCreateReviewCommentInput
): Promise<GitHubReviewComment> {
  const payload: Record<string, unknown> = {
    body: input.body,
    commit_id: input.commitId,
    path: input.path,
    line: input.line,
    side: input.side,
  };
  if (input.startLine !== undefined && input.startLine !== null) {
    payload.start_line = input.startLine;
  }
  if (input.startSide !== undefined && input.startSide !== null) {
    payload.start_side = input.startSide;
  }

  return requestGithubJson(
    `https://api.github.com/repos/${repoFullName}/pulls/${prNumber}/comments`,
    token,
    GithubReviewCommentSchema,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }
  );
}

export async function githubReplyPRReviewComment(
  token: string,
  repoFullName: string,
  prNumber: number,
  commentId: number,
  body: string
): Promise<GitHubReviewComment> {
  return requestGithubJson(
    `https://api.github.com/repos/${repoFullName}/pulls/${prNumber}/comments/${commentId}/replies`,
    token,
    GithubReviewCommentSchema,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ body }),
    }
  );
}

/**
 * Fetch PR review submissions — the top-level review bodies (and their
 * approved/changes_requested/commented state) written when a reviewer submits
 * a review. These are separate from the line-anchored review comments that
 * `githubFetchPRReviewComments` handles. Paginates up to 200 most recent
 * submitted reviews; pending reviews (not yet submitted) are dropped.
 */
export async function githubFetchPullRequestReviews(
  token: string,
  repoFullName: string,
  prNumber: number,
  options?: GitHubReadRequestOptions
): Promise<GitHubReview[]> {
  const all: GitHubReview[] = [];
  let nextUrl: string | null =
    `https://api.github.com/repos/${repoFullName}/pulls/${prNumber}/reviews?per_page=100`;

  while (nextUrl && all.length < 200) {
    const res = await fetch(nextUrl, { headers: authHeaders(token), cache: options?.cache });
    const text = await res.text();
    if (!res.ok) {
      if (res.status === 401) {
        throw new GitHubAuthError();
      }
      throw new Error(`GitHub API error: ${res.status} ${text}`);
    }
    const page = GithubReviewsResponseSchema.parse(JSON.parse(text) as unknown);
    all.push(...page);
    nextUrl = parseNextLink(res.headers.get('link'));
  }

  const submitted = all
    .filter((review) => review.submittedAt !== null)
    .sort((a, b) => (a.submittedAt ?? '').localeCompare(b.submittedAt ?? ''));
  return submitted.slice(Math.max(0, submitted.length - 200));
}

const MERGEABLE_STATES = new Set<GitHubMergeableState>([
  'clean',
  'dirty',
  'blocked',
  'behind',
  'unstable',
  'has_hooks',
  'draft',
  'unknown',
]);

function normalizeMergeableState(value: string | null | undefined): GitHubMergeableState {
  if (!value) return 'unknown';
  return MERGEABLE_STATES.has(value as GitHubMergeableState)
    ? (value as GitHubMergeableState)
    : 'unknown';
}

function normalizeMergeMethod(value: string | null | undefined): GitHubMergeMethod | null {
  if (!value) return null;
  const lower = value.toLowerCase();
  if (lower === 'merge' || lower === 'squash' || lower === 'rebase') return lower;
  return null;
}

const MERGE_QUEUE_ENTRY_STATES = new Set<GitHubMergeQueueEntryState>([
  'QUEUED',
  'AWAITING_CHECKS',
  'MERGEABLE',
  'UNMERGEABLE',
  'LOCKED',
]);

const MERGE_QUEUE_NON_FAILURE_REMOVAL_REASONS = new Set([
  'merged',
  'already_merged',
  'manual',
  'dequeued',
  'removed_by_user',
  'closed',
  'converted_to_draft',
  'head_ref_updated',
  'head_ref_deleted',
  'base_ref_changed',
  'reviews_changed',
  'review_required',
  'missing_approvals',
  'branch_protection',
  'stack_out_of_order',
  'stack_invalidated',
]);

const MERGE_QUEUE_FAILURE_REASONS = new Set([
  'ci_failed',
  'timeout',
  'failed_to_merge',
  'merge_failed',
]);
const MERGE_QUEUE_FAILURE_SUBSTRINGS = [
  'ci_fail',
  'ci_error',
  'failed_check',
  'check_fail',
  'checks_fail',
  'required_status_checks',
  'build_fail',
  'timed_out',
  'timeout',
];

export function classifyGitHubMergeQueueRemoval(
  reason: string | null | undefined,
  beforeCommitRollup: SessionPullRequestCiState | null,
  baseMergeState: SessionPullRequestMergeState | null
): 'failed_checks' | 'conflicts' | null {
  const normalized = reason?.trim().toLowerCase() ?? '';
  if (MERGE_QUEUE_NON_FAILURE_REMOVAL_REASONS.has(normalized)) return null;
  if (normalized === 'invalid_merge_commit' || normalized.includes('conflict')) return 'conflicts';
  if (normalized === 'unmergeable') {
    return baseMergeState === 'b' || baseMergeState === 'h' ? null : 'failed_checks';
  }
  if (
    MERGE_QUEUE_FAILURE_REASONS.has(normalized) ||
    MERGE_QUEUE_FAILURE_SUBSTRINGS.some((s) => normalized.includes(s)) ||
    beforeCommitRollup === 'f' ||
    beforeCommitRollup === 'e'
  ) {
    return 'failed_checks';
  }
  return null;
}

const COMPACT_MERGE_STATE: Partial<Record<GitHubMergeableState, SessionPullRequestMergeState>> = {
  blocked: 'b',
  behind: 'h',
  dirty: 'd',
  clean: 'c',
  unstable: 'u',
  has_hooks: 'u',
};

export function resolveGitHubMergeQueueCheckRef(
  pr: Pick<GitHubPullRequestDetails, 'headSha' | 'mergeQueue'> | null | undefined
): string | null {
  const mq = pr?.mergeQueue;
  if (!mq) return null;
  const candidate = mq.inQueue
    ? mq.entry?.headCommitSha?.trim()
    : mq.recentFailure?.commitSha?.trim();
  return candidate && candidate !== pr.headSha?.trim() ? candidate : null;
}

function normalizeMergeQueueEntryState(
  value: string | null | undefined
): GitHubMergeQueueEntryState | null {
  if (!value) return null;
  return MERGE_QUEUE_ENTRY_STATES.has(value as GitHubMergeQueueEntryState)
    ? (value as GitHubMergeQueueEntryState)
    : null;
}

const GithubPullRequestDetailsSchema = z
  .object({
    number: z.number(),
    node_id: z.string(),
    title: z.string(),
    body: z.string().nullable().optional(),
    state: z.string(),
    merged: z.boolean().optional(),
    draft: z.boolean().optional(),
    html_url: z.string(),
    base: z.object({ ref: z.string(), sha: z.string().optional() }).passthrough(),
    head: z.object({ ref: z.string(), sha: z.string() }).passthrough(),
    user: GithubUserSchema.nullable(),
    created_at: z.string(),
    updated_at: z.string(),
    merged_at: z.string().nullable().optional(),
    closed_at: z.string().nullable().optional(),
    additions: z.number().optional(),
    deletions: z.number().optional(),
    changed_files: z.number().optional(),
    commits: z.number().optional(),
    mergeable: z.boolean().nullable().optional(),
    mergeable_state: z.string().nullable().optional(),
    auto_merge: z
      .object({
        merge_method: z.string().nullable().optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
    stack: z
      .object({
        number: z.number().int().positive(),
        position: z.number().int().positive(),
        size: z.number().int().positive(),
        base: z.object({ ref: z.string() }),
      })
      .nullable()
      .optional(),
  })
  .passthrough()
  .transform((item): GitHubPullRequestDetails => ({
    number: item.number,
    nodeId: item.node_id,
    title: item.title,
    body: item.body ?? '',
    state: (item.state === 'closed' ? 'closed' : 'open') as GitHubPullRequestState,
    merged: item.merged ?? false,
    draft: item.draft ?? false,
    htmlUrl: item.html_url,
    baseRef: item.base.ref,
    baseSha: item.base.sha ?? undefined,
    headRef: item.head.ref,
    headSha: item.head.sha,
    user: item.user,
    createdAt: item.created_at,
    updatedAt: item.updated_at,
    mergedAt: item.merged_at ?? null,
    closedAt: item.closed_at ?? null,
    additions: item.additions ?? 0,
    deletions: item.deletions ?? 0,
    changedFiles: item.changed_files ?? 0,
    commits: item.commits ?? 0,
    mergeable: item.mergeable ?? null,
    mergeableState: normalizeMergeableState(item.mergeable_state),
    stack: item.stack
      ? {
          number: item.stack.number,
          position: item.stack.position,
          size: item.stack.size,
          baseRef: item.stack.base.ref,
        }
      : null,
    autoMerge: item.auto_merge
      ? {
          enabled: true,
          mergeMethod: normalizeMergeMethod(item.auto_merge.merge_method),
        }
      : null,
  }));

const GithubIssueCommentSchema = z
  .object({
    id: z.number(),
    node_id: z.string(),
    body: z.string(),
    user: GithubUserSchema.nullable(),
    author_association: z.string(),
    created_at: z.string(),
    updated_at: z.string(),
    html_url: z.string(),
    issue_url: z.string(),
    reactions: GithubReactionRollupSchema.optional(),
  })
  .passthrough()
  .transform((item): GitHubIssueComment => ({
    id: item.id,
    nodeId: item.node_id,
    body: item.body,
    user: item.user,
    authorAssociation: normalizeAuthorAssociation(item.author_association),
    createdAt: item.created_at,
    updatedAt: item.updated_at,
    htmlUrl: item.html_url,
    issueUrl: item.issue_url,
    reactions: item.reactions,
  }));

const GithubIssueCommentsResponseSchema = z.array(GithubIssueCommentSchema);

const CHECK_RUN_STATUSES = new Set<GitHubCheckRunStatus>(['queued', 'in_progress', 'completed']);

function normalizeCheckRunStatus(value: string): GitHubCheckRunStatus {
  return CHECK_RUN_STATUSES.has(value as GitHubCheckRunStatus)
    ? (value as GitHubCheckRunStatus)
    : 'queued';
}

const CHECK_RUN_CONCLUSIONS = new Set<Exclude<GitHubCheckRunConclusion, null>>([
  'success',
  'failure',
  'neutral',
  'cancelled',
  'timed_out',
  'action_required',
  'stale',
  'skipped',
]);

function normalizeCheckRunConclusion(value: string | null | undefined): GitHubCheckRunConclusion {
  if (!value) return null;
  return CHECK_RUN_CONCLUSIONS.has(value as Exclude<GitHubCheckRunConclusion, null>)
    ? (value as GitHubCheckRunConclusion)
    : null;
}

const GithubCheckRunSchema = z
  .object({
    id: z.number(),
    name: z.string(),
    status: z.string(),
    conclusion: z.string().nullable().optional(),
    html_url: z.string().nullable().optional(),
    started_at: z.string().nullable().optional(),
    completed_at: z.string().nullable().optional(),
    app: z.object({ name: z.string().optional() }).passthrough().nullable().optional(),
  })
  .passthrough()
  .transform((item): GitHubCheckRun => ({
    id: item.id,
    name: item.name,
    status: normalizeCheckRunStatus(item.status),
    conclusion: normalizeCheckRunConclusion(item.conclusion),
    htmlUrl: item.html_url ?? null,
    startedAt: item.started_at ?? null,
    completedAt: item.completed_at ?? null,
    appName: item.app?.name ?? null,
  }));

const GithubCheckRunsResponseSchema = z
  .object({
    total_count: z.number().optional(),
    check_runs: z.array(GithubCheckRunSchema),
  })
  .passthrough();

const GithubPullRequestMergeQueueGraphQlSchema = z
  .object({
    data: z
      .object({
        repository: z
          .object({
            autoMergeAllowed: z.boolean().optional(),
            mergeCommitAllowed: z.boolean().optional(),
            squashMergeAllowed: z.boolean().optional(),
            rebaseMergeAllowed: z.boolean().optional(),
            mergeQueue: z
              .object({
                id: z.string(),
                configuration: z
                  .object({ mergeMethod: z.string().nullable().optional() })
                  .passthrough()
                  .nullable()
                  .optional(),
              })
              .passthrough()
              .nullable()
              .optional(),
            pullRequest: z
              .object({
                isInMergeQueue: z.boolean().optional(),
                mergeQueueEntry: z
                  .object({
                    id: z.string(),
                    position: z.number().nullable().optional(),
                    state: z.string().nullable().optional(),
                    headCommit: z.object({ oid: z.string().nullish() }).nullish(),
                  })
                  .passthrough()
                  .nullable()
                  .optional(),
                timelineItems: z
                  .object({
                    nodes: z
                      .array(
                        z
                          .object({
                            __typename: z.string().optional(),
                            reason: z.string().nullish(),
                            beforeCommit: z
                              .object({
                                oid: z.string().nullish(),
                                statusCheckRollup: z
                                  .object({ state: z.string().nullish() })
                                  .nullish(),
                              })
                              .nullish(),
                          })
                          .passthrough()
                          .nullable()
                      )
                      .optional(),
                  })
                  .nullish(),
                autoMergeRequest: z
                  .object({
                    enabledAt: z.string().nullable().optional(),
                    mergeMethod: z.string().nullable().optional(),
                  })
                  .passthrough()
                  .nullable()
                  .optional(),
                viewerCanEnableAutoMerge: z.boolean().optional(),
                viewerCanDisableAutoMerge: z.boolean().optional(),
              })
              .passthrough()
              .nullable()
              .optional(),
          })
          .passthrough()
          .nullable()
          .optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
    errors: z.array(z.object({ message: z.string() }).passthrough()).optional(),
  })
  .passthrough();

async function fetchPullRequestMergeQueueMetadata(
  token: string,
  repoFullName: string,
  prNumber: number,
  baseRef: string,
  mergeableState?: GitHubMergeableState,
  options?: GitHubReadRequestOptions
): Promise<{
  mergeQueue: GitHubMergeQueueState;
  autoMerge: GitHubAutoMergeState;
  allowedMergeMethods?: GitHubMergeMethod[];
} | null> {
  const [owner, name] = repoFullName.split('/');
  if (!token || !owner || !name || !baseRef) return null;
  const query = `query PullRequestMergeQueueState($owner: String!, $name: String!, $number: Int!, $baseRef: String!) {
    repository(owner: $owner, name: $name) {
      autoMergeAllowed
      mergeCommitAllowed
      squashMergeAllowed
      rebaseMergeAllowed
      mergeQueue(branch: $baseRef) { id configuration { mergeMethod } }
      pullRequest(number: $number) {
        isInMergeQueue
        mergeQueueEntry { id position state headCommit { oid } }
        timelineItems(last: 1, itemTypes: [PULL_REQUEST_COMMIT, HEAD_REF_FORCE_PUSHED_EVENT, ADDED_TO_MERGE_QUEUE_EVENT, REMOVED_FROM_MERGE_QUEUE_EVENT]) {
          nodes { __typename ... on RemovedFromMergeQueueEvent { reason beforeCommit { oid statusCheckRollup { state } } } }
        }
        autoMergeRequest { enabledAt mergeMethod }
        viewerCanEnableAutoMerge
        viewerCanDisableAutoMerge
      }
    }
  }`;
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: { ...authHeaders(token), 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables: { owner, name, number: prNumber, baseRef } }),
    cache: options?.cache,
  });
  if (!res.ok) return null;
  const parsed = GithubPullRequestMergeQueueGraphQlSchema.safeParse(
    JSON.parse(await res.text()) as unknown
  );
  if (!parsed.success) return null;
  const repo = parsed.data.data?.repository;
  const pr = repo?.pullRequest;
  if (!repo || !pr) return null;
  const headCommitSha = pr.mergeQueueEntry?.headCommit?.oid?.trim() || null;
  const entry = pr.mergeQueueEntry
    ? {
        id: pr.mergeQueueEntry.id,
        position: pr.mergeQueueEntry.position ?? null,
        state: normalizeMergeQueueEntryState(pr.mergeQueueEntry.state),
        ...(headCommitSha ? { headCommitSha } : {}),
      }
    : null;
  const inQueue = Boolean(pr.isInMergeQueue || entry);
  const latestEvent = !inQueue ? pr.timelineItems?.nodes?.at(-1) : undefined;
  let recentFailure: GitHubMergeQueueState['recentFailure'] = null;
  if (latestEvent?.__typename === 'RemovedFromMergeQueueEvent') {
    const beforeRollup = mapGraphQlRollupCiState(
      latestEvent.beforeCommit?.statusCheckRollup?.state
    );
    const classification = classifyGitHubMergeQueueRemoval(
      latestEvent.reason,
      beforeRollup,
      mergeableState ? (COMPACT_MERGE_STATE[mergeableState] ?? null) : null
    );
    if (classification === 'failed_checks') {
      const normalizedReason = latestEvent.reason?.trim().toLowerCase() ?? '';
      recentFailure = {
        commitSha: latestEvent.beforeCommit?.oid?.trim() || null,
        reason:
          normalizedReason &&
          normalizedReason !== 'failed_checks' &&
          normalizedReason !== 'ci_failed'
            ? normalizedReason
            : null,
      };
    }
  }
  const mergeQueue: GitHubMergeQueueState = {
    enabled: Boolean(repo.mergeQueue) || inQueue,
    inQueue,
    mergeMethod: normalizeMergeMethod(repo.mergeQueue?.configuration?.mergeMethod),
    entry,
    ...(recentFailure ? { recentFailure } : {}),
  };
  const autoMerge: GitHubAutoMergeState = {
    enabled: Boolean(pr.autoMergeRequest),
    mergeMethod: normalizeMergeMethod(pr.autoMergeRequest?.mergeMethod),
    allowed: repo.autoMergeAllowed ?? false,
    viewerCanEnable: pr.viewerCanEnableAutoMerge ?? false,
    viewerCanDisable: pr.viewerCanDisableAutoMerge ?? false,
  };
  const allowedMergeMethods: GitHubMergeMethod[] = [];
  if (repo.mergeCommitAllowed) allowedMergeMethods.push('merge');
  if (repo.squashMergeAllowed) allowedMergeMethods.push('squash');
  if (repo.rebaseMergeAllowed) allowedMergeMethods.push('rebase');
  return {
    mergeQueue,
    autoMerge,
    ...(allowedMergeMethods.length > 0 ? { allowedMergeMethods } : {}),
  };
}

/**
 * Fetch the full Pull Request payload (title/body/branches/diff stats/etc.).
 */
export async function githubFetchPullRequestDetails(
  token: string,
  repoFullName: string,
  prNumber: number,
  options?: GitHubReadRequestOptions
): Promise<GitHubPullRequestDetails> {
  let details = await fetchGithubJson(
    `https://api.github.com/repos/${repoFullName}/pulls/${prNumber}`,
    token,
    GithubPullRequestDetailsSchema,
    { ...options, headers: { 'x-github-api-version': GITHUB_MERGE_QUEUE_API_VERSION } }
  );
  if (token && details.state === 'open' && !details.merged) {
    try {
      const queueMeta = await fetchPullRequestMergeQueueMetadata(
        token,
        repoFullName,
        prNumber,
        details.baseRef,
        details.mergeableState,
        options
      );
      if (queueMeta) {
        details = {
          ...details,
          mergeQueue: queueMeta.mergeQueue,
          autoMerge: queueMeta.autoMerge,
          ...(queueMeta.allowedMergeMethods
            ? { allowedMergeMethods: queueMeta.allowedMergeMethods }
            : {}),
        };
      }
    } catch {}
  }
  if (!details.stack) return details;
  try {
    const stack = await fetchGithubJson(
      `https://api.github.com/repos/${repoFullName}/stacks/${details.stack.number}`,
      token,
      z.object({
        pull_requests: z.array(
          z.object({
            number: z.number(),
            title: z.string(),
            state: z.enum(['open', 'closed']),
            draft: z.boolean(),
            merged_at: z.string().nullable(),
          })
        ),
      }),
      { ...options, headers: { 'x-github-api-version': GITHUB_MERGE_QUEUE_API_VERSION } }
    );
    return {
      ...details,
      stack: {
        ...details.stack,
        pullRequests: stack.pull_requests.map((pr) => ({
          number: pr.number,
          title: pr.title,
          state: pr.state,
          draft: pr.draft,
          merged: pr.merged_at !== null,
        })),
      },
    };
  } catch {
    // Membership still provides useful context when the stack read fails.
    return details;
  }
}

/** Fetch commits in GitHub's oldest-to-newest pull request order. */
export async function githubFetchPullRequestCommits(
  token: string,
  repoFullName: string,
  prNumber: number,
  options?: GitHubReadRequestOptions
): Promise<GitHubPullRequestCommit[]> {
  const commits: GitHubPullRequestCommit[] = [];
  let nextUrl: string | null =
    `https://api.github.com/repos/${repoFullName}/pulls/${prNumber}/commits?per_page=100`;
  while (nextUrl && commits.length < 250) {
    const response = await fetch(nextUrl, { headers: authHeaders(token), cache: options?.cache });
    const text = await response.text();
    if (!response.ok) {
      if (response.status === 401) throw new GitHubAuthError();
      throw new Error(`GitHub API error: ${response.status} ${text}`);
    }
    const page = GithubPullRequestCommitsSchema.parse(JSON.parse(text) as unknown);
    commits.push(
      ...page.map((item): GitHubPullRequestCommit => ({
        sha: item.sha,
        message: item.commit.message.split('\n')[0] ?? item.commit.message,
        authorLogin: item.author?.login ?? null,
        authoredAt: item.commit.author?.date ?? null,
        htmlUrl: item.html_url ?? null,
        parentSha: item.parents?.[0]?.sha ?? null,
      }))
    );
    nextUrl = parseNextLink(response.headers.get('link'));
  }
  return commits.slice(0, 250);
}

/** Compare two immutable refs and return the changed files. */
export async function githubCompareCommits(
  token: string,
  repoFullName: string,
  from: string,
  to: string,
  options?: GitHubReadRequestOptions
): Promise<GitHubCommitComparison> {
  const compareRef = `${from}...${to}`;
  const files: z.infer<typeof GithubCompareFileSchema>[] = [];
  let mergeBaseSha: string | null = null;
  let nextUrl: string | null =
    `https://api.github.com/repos/${repoFullName}/compare/${encodeURIComponent(compareRef)}?per_page=100`;
  while (nextUrl && files.length < 300) {
    const response = await fetch(nextUrl, {
      headers: authHeaders(token),
      cache: options?.cache,
    });
    const text = await response.text();
    if (!response.ok) {
      if (response.status === 401) throw new GitHubAuthError();
      throw new Error(`GitHub API error: ${response.status} ${text}`);
    }
    const result = GithubCompareResponseSchema.parse(JSON.parse(text) as unknown);
    mergeBaseSha ??= result.merge_base_commit?.sha ?? null;
    files.push(...(result.files ?? []));
    nextUrl = parseNextLink(response.headers.get('link'));
  }
  return {
    mergeBaseSha,
    files: files.slice(0, 300).map((item): GitHubPullRequestFile => ({
      path: item.filename,
      previousPath: item.previous_filename ?? null,
      status: (item.status === 'deleted'
        ? 'removed'
        : ['added', 'modified', 'removed', 'renamed', 'copied', 'changed'].includes(item.status)
          ? item.status
          : 'changed') as GitHubPullRequestFile['status'],
      additions: item.additions ?? 0,
      deletions: item.deletions ?? 0,
      changes: item.changes ?? 0,
      sha: item.sha ?? null,
      blobUrl: item.blob_url ?? null,
      rawUrl: item.raw_url ?? null,
      patch: item.patch ?? null,
    })),
  };
}

/**
 * Fetch the general PR conversation comments (not code-line review comments).
 * Paginates up to 200 most recent items.
 */
export async function githubFetchPRIssueComments(
  token: string,
  repoFullName: string,
  prNumber: number,
  options?: GitHubReadRequestOptions
): Promise<GitHubIssueComment[]> {
  const all: GitHubIssueComment[] = [];
  let nextUrl: string | null =
    `https://api.github.com/repos/${repoFullName}/issues/${prNumber}/comments?per_page=100`;

  while (nextUrl && all.length < 200) {
    const res = await fetch(nextUrl, { headers: authHeaders(token), cache: options?.cache });
    const text = await res.text();
    if (!res.ok) {
      if (res.status === 401) {
        throw new GitHubAuthError();
      }
      throw new Error(`GitHub API error: ${res.status} ${text}`);
    }
    const page = GithubIssueCommentsResponseSchema.parse(JSON.parse(text) as unknown);
    all.push(...page);
    nextUrl = parseNextLink(res.headers.get('link'));
  }

  return all
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .slice(Math.max(0, all.length - 200));
}

/**
 * Post a new general PR comment.
 */
export async function githubCreatePRIssueComment(
  token: string,
  repoFullName: string,
  prNumber: number,
  body: string
): Promise<GitHubIssueComment> {
  return requestGithubJson(
    `https://api.github.com/repos/${repoFullName}/issues/${prNumber}/comments`,
    token,
    GithubIssueCommentSchema,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ body }),
    }
  );
}

/**
 * Keep only the newest attempt of each check. A re-run (or a second trigger on
 * the same SHA) adds another check run with the same app and name; the earlier
 * attempt is history, so a failure that was later re-run green must not keep
 * the commit red. Check run ids are allocated monotonically, so the highest id
 * is the latest attempt.
 */
export function selectLatestCheckRuns(runs: readonly GitHubCheckRun[]): GitHubCheckRun[] {
  const latest = new Map<string, GitHubCheckRun>();
  for (const run of runs) {
    const key = `${run.appName ?? ''}\u0000${run.name}`;
    const current = latest.get(key);
    if (!current || run.id > current.id) latest.set(key, run);
  }
  return [...latest.values()];
}

function summarizeLatestCheckRuns(runs: readonly GitHubCheckRun[]): GitHubCheckRunsSummary {
  return summarizeCheckRuns(
    selectLatestCheckRuns(runs).sort((a, b) => a.name.localeCompare(b.name))
  );
}

/**
 * Re-derive a summary under the current rules. Summaries persisted by older
 * builds (e.g. the PR tab's IndexedDB cache) may still list superseded
 * attempts and a verdict computed from them.
 */
export function normalizeCheckRunsSummary(summary: GitHubCheckRunsSummary): GitHubCheckRunsSummary {
  return summarizeLatestCheckRuns(summary.runs);
}

function summarizeCheckRuns(runs: GitHubCheckRun[]): GitHubCheckRunsSummary {
  if (runs.length === 0) {
    return { status: 'none', conclusion: null, total: 0, runs };
  }
  const hasInProgress = runs.some((run) => run.status === 'in_progress');
  const hasQueued = runs.some((run) => run.status === 'queued');
  const status: GitHubCheckRunStatus | 'none' = hasInProgress
    ? 'in_progress'
    : hasQueued
      ? 'queued'
      : 'completed';

  let conclusion: GitHubCheckRunConclusion = null;
  if (status === 'completed') {
    // Cancelled/stale runs were aborted, not judged: they decide the verdict
    // only when nothing else ran.
    const decisive = runs.filter(
      (run) => run.conclusion !== 'cancelled' && run.conclusion !== 'stale'
    );
    if (decisive.some((run) => run.conclusion === 'failure' || run.conclusion === 'timed_out')) {
      conclusion = 'failure';
    } else if (decisive.some((run) => run.conclusion === 'action_required')) {
      conclusion = 'action_required';
    } else if (decisive.length === 0) {
      conclusion = 'cancelled';
    } else if (
      decisive.every((run) => run.conclusion === 'success' || run.conclusion === 'skipped')
    ) {
      conclusion = 'success';
    } else {
      conclusion = 'neutral';
    }
  }

  return { status, conclusion, total: runs.length, runs };
}

const GithubMergeResponseSchema = z
  .object({ sha: z.string(), merged: z.boolean().optional(), message: z.string().optional() })
  .passthrough();

export type GitHubMergeResult =
  | { sha: string; merged: boolean; queued?: false; message: string }
  | { merged: false; queued: true; message: string };

export class GitHubMergeError extends Error {
  readonly status: number;

  constructor(options: { status: number; message: string }) {
    super(options.message);
    this.name = 'GitHubMergeError';
    this.status = options.status;
  }
}

export function isGitHubAutoMergeCleanStatusError(error: unknown): boolean {
  return (
    error instanceof GitHubMergeError && /pull request is in clean status/i.test(error.message)
  );
}

/**
 * Check whether a branch exists in a repo. Returns false on 404, true on
 * 200. Any other status surfaces as an error so the UI can choose not to
 * present stale "Delete branch" affordances.
 */
export async function githubBranchExists(
  token: string,
  repoFullName: string,
  branchName: string,
  options?: { signal?: AbortSignal }
): Promise<boolean> {
  const encoded = encodeGitHubPath(branchName);
  const url = `https://api.github.com/repos/${repoFullName}/branches/${encoded}`;
  const res = await fetch(url, { headers: authHeaders(token), signal: options?.signal });
  if (res.status === 200) return true;
  if (res.status === 404) return false;
  const text = await res.text();
  if (res.status === 401) {
    throw new GitHubAuthError();
  }
  throw new Error(`GitHub API error: ${res.status} ${text}`);
}

/**
 * Delete a branch (git ref). Used after merging a PR to clean up its head
 * branch. Throws on 422 when the branch is protected / the default branch.
 * Silently succeeds if the ref is already gone (GitHub returns 422 with
 * "Reference does not exist" which we swallow).
 */
export async function githubDeleteBranch(
  token: string,
  repoFullName: string,
  branchName: string
): Promise<void> {
  const encoded = encodeGitHubPath(branchName);
  const url = `https://api.github.com/repos/${repoFullName}/git/refs/heads/${encoded}`;
  const res = await fetch(url, {
    method: 'DELETE',
    headers: authHeaders(token),
  });
  if (res.status === 204) return;
  const text = await res.text();
  if (res.status === 401) {
    throw new GitHubAuthError();
  }
  if (res.status === 422 && /reference does not exist/i.test(text)) {
    return;
  }
  throw new Error(`GitHub API error: ${res.status} ${text}`);
}

/**
 * Close or reopen a pull request by patching its `state`. Returns the
 * updated PR details. Closing a merged PR is a no-op on GitHub's side;
 * reopening only works on PRs whose branch still has diverging commits.
 */
export async function githubSetPullRequestState(
  token: string,
  repoFullName: string,
  prNumber: number,
  state: 'open' | 'closed'
): Promise<GitHubPullRequestDetails> {
  return requestGithubJson(
    `https://api.github.com/repos/${repoFullName}/pulls/${prNumber}`,
    token,
    GithubPullRequestDetailsSchema,
    {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state }),
    }
  );
}

/**
 * Convert a draft pull request to "ready for review". GitHub's REST API does
 * not expose this transition (PATCH /pulls/{n} ignores the `draft` field), so
 * we use the GraphQL `markPullRequestReadyForReview` mutation. The PR's
 * GraphQL global node id (`pullRequest.nodeId`) is required.
 */
export async function githubMarkPullRequestReadyForReview(
  token: string,
  pullRequestNodeId: string
): Promise<void> {
  const query = `mutation MarkReady($id: ID!) {
    markPullRequestReadyForReview(input: { pullRequestId: $id }) {
      pullRequest { id isDraft }
    }
  }`;
  await requestGithubGraphQl(token, query, { id: pullRequestNodeId }, GithubGraphQlErrorsSchema, {
    errorMode: 'api',
  });
}

const GitHubAsyncMergeResponseSchema = z.object({
  status: z.enum(['pending', 'merged', 'enqueued', 'failed']),
  details: z.object({
    message: z.string(),
    uuid: z.string().optional(),
    sha: z.string().optional(),
    merge_action: z.string().optional(),
    expected_head_sha: z.string().optional(),
  }),
});

function githubMergeError(status: number, text: string): GitHubMergeError {
  if (status === 401) throw new GitHubAuthError();
  let message = `GitHub merge failed: ${status}`;
  try {
    const body = JSON.parse(text) as { message?: string };
    if (body.message) message = body.message;
  } catch {
    if (text.trim()) message = text;
  }
  return new GitHubMergeError({ status, message });
}

function readGitHubAsyncMergeError(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

async function githubEnqueuePullRequest(
  token: string,
  mergeUrl: string,
  sha: string | undefined
): Promise<GitHubMergeResult> {
  const endpoint = `${mergeUrl}-async`;
  const signal = AbortSignal.timeout(15_000);
  const headers = authHeaders(token, GITHUB_MERGE_QUEUE_API_VERSION);
  let response = await fetch(endpoint, {
    method: 'PUT',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ merge_action: 'merge_queue', sha }),
    signal,
  });
  let statusUrl: string | undefined;
  for (let attempt = 0; attempt < 13; attempt += 1) {
    const text = await response.text();
    const httpError =
      !response.ok && response.status !== 409 ? githubMergeError(response.status, text) : undefined;
    const parsed = GitHubAsyncMergeResponseSchema.safeParse(
      httpError ? readGitHubAsyncMergeError(text) : (JSON.parse(text) as unknown)
    );
    if (!parsed.success) throw httpError ?? parsed.error;
    const { status, details } = parsed.data;
    if (httpError) {
      if (status === 'failed')
        throw new GitHubMergeError({ status: response.status, message: details.message });
      throw httpError;
    }
    if (
      response.status === 409 &&
      (status !== 'pending' ||
        details.merge_action !== 'merge_queue' ||
        (sha !== undefined && details.expected_head_sha !== sha))
    ) {
      throw new GitHubMergeError({ status: 409, message: details.message });
    }
    if (status === 'enqueued') return { merged: false, queued: true, message: details.message };
    if (status === 'merged' && details.sha) {
      return { sha: details.sha, merged: true, message: details.message };
    }
    if (status !== 'pending') {
      throw new GitHubMergeError({ status: response.status, message: details.message });
    }
    if (!statusUrl && details.uuid) statusUrl = `${endpoint}/${encodeURIComponent(details.uuid)}`;
    if (!statusUrl || attempt === 12 || signal.aborted) break;
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 750));
    response = await fetch(statusUrl, { headers, signal, cache: 'no-store' });
  }
  throw new GitHubMergeError({
    status: 504,
    message:
      'GitHub accepted the merge request but has not confirmed the result yet. Check the pull request on GitHub.',
  });
}

export interface GitHubAutoMergeResult {
  enabled: boolean;
  queued: boolean;
  mergeMethod: GitHubMergeMethod | null;
}

const GithubGraphQlErrorsSchema = z
  .object({
    errors: z.array(z.object({ message: z.string() }).passthrough()).optional(),
  })
  .passthrough();

async function requestGithubGraphQl<T>(
  token: string,
  query: string,
  variables: Record<string, unknown>,
  schema: z.ZodType<T>,
  options?: { errorMode?: 'api' | 'merge' }
): Promise<T> {
  const errorMode = options?.errorMode ?? 'merge';
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: { ...authHeaders(token), 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  const text = await res.text();
  if (!res.ok) {
    if (res.status === 401) throw new GitHubAuthError();
    if (errorMode === 'api') throw new Error(`GitHub API error: ${res.status} ${text}`);
    throw githubMergeError(res.status, text);
  }
  const json = JSON.parse(text) as unknown;
  const errCheck = GithubGraphQlErrorsSchema.parse(json);
  if (errCheck.errors && errCheck.errors.length > 0) {
    const message = errCheck.errors.map((e) => e.message).join('; ');
    if (errorMode === 'api') throw new Error(message);
    throw new GitHubMergeError({ status: 422, message });
  }
  return schema.parse(json);
}

const GithubEnableAutoMergeResponseSchema = z
  .object({
    data: z
      .object({
        enablePullRequestAutoMerge: z
          .object({
            pullRequest: z
              .object({
                isInMergeQueue: z.boolean().optional(),
                mergeQueueEntry: z.object({ id: z.string() }).passthrough().nullable().optional(),
                autoMergeRequest: z
                  .object({
                    mergeMethod: z.string().nullable().optional(),
                  })
                  .passthrough()
                  .nullable()
                  .optional(),
              })
              .passthrough()
              .nullable()
              .optional(),
          })
          .passthrough()
          .nullable()
          .optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
  })
  .passthrough();

export async function githubEnablePullRequestAutoMerge(
  token: string,
  pullRequestNodeId: string,
  input?: {
    method?: GitHubMergeMethod;
    expectedHeadOid?: string;
  }
): Promise<GitHubAutoMergeResult> {
  const mutationInput: Record<string, unknown> = { pullRequestId: pullRequestNodeId };
  if (input?.method) {
    mutationInput.mergeMethod = input.method.toUpperCase();
  }
  if (input?.expectedHeadOid) {
    mutationInput.expectedHeadOid = input.expectedHeadOid;
  }
  const query = `mutation EnableAutoMerge($input: EnablePullRequestAutoMergeInput!) {
    enablePullRequestAutoMerge(input: $input) {
      pullRequest {
        isInMergeQueue
        mergeQueueEntry { id }
        autoMergeRequest { mergeMethod }
      }
    }
  }`;
  const parsed = await requestGithubGraphQl(
    token,
    query,
    { input: mutationInput },
    GithubEnableAutoMergeResponseSchema
  );
  const pr = parsed.data?.enablePullRequestAutoMerge?.pullRequest;
  return {
    enabled: Boolean(pr?.autoMergeRequest ?? true),
    queued: Boolean(pr?.isInMergeQueue || pr?.mergeQueueEntry),
    mergeMethod: normalizeMergeMethod(pr?.autoMergeRequest?.mergeMethod) ?? input?.method ?? null,
  };
}

export async function githubDisablePullRequestAutoMerge(
  token: string,
  pullRequestNodeId: string
): Promise<void> {
  const query = `mutation DisableAutoMerge($id: ID!) {
    disablePullRequestAutoMerge(input: { pullRequestId: $id }) {
      pullRequest { id }
    }
  }`;
  await requestGithubGraphQl(token, query, { id: pullRequestNodeId }, GithubGraphQlErrorsSchema);
}

export async function githubDequeuePullRequest(
  token: string,
  pullRequestNodeId: string
): Promise<void> {
  const query = `mutation DequeuePullRequest($id: ID!) {
    dequeuePullRequest(input: { id: $id }) {
      mergeQueueEntry { id }
    }
  }`;
  await requestGithubGraphQl(token, query, { id: pullRequestNodeId }, GithubGraphQlErrorsSchema);
}

/**
 * Merge a pull request with the requested method. Throws `GitHubMergeError`
 * with the GitHub-provided message on 4xx responses so the UI can surface the
 * reason (conflicts, method disabled, required reviews missing, ...).
 */
export async function githubMergePullRequest(
  token: string,
  repoFullName: string,
  prNumber: number,
  input: {
    method: GitHubMergeMethod;
    commitTitle?: string;
    commitMessage?: string;
    sha?: string;
    mergeQueue?: boolean;
  }
): Promise<GitHubMergeResult> {
  const mergeUrl = `https://api.github.com/repos/${repoFullName}/pulls/${prNumber}/merge`;
  if (input.mergeQueue) {
    return githubEnqueuePullRequest(token, mergeUrl, input.sha);
  }
  const payload: Record<string, unknown> = { merge_method: input.method };
  if (input.commitTitle) payload.commit_title = input.commitTitle;
  if (input.commitMessage) payload.commit_message = input.commitMessage;
  if (input.sha) payload.sha = input.sha;

  const res = await fetch(mergeUrl, {
    method: 'PUT',
    headers: { ...authHeaders(token), 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  if (!res.ok) {
    const error = githubMergeError(res.status, text);
    if (
      res.status === 405 &&
      /^changes must be made through the merge queue\.?$/iu.test(error.message.trim())
    ) {
      return githubEnqueuePullRequest(token, mergeUrl, input.sha);
    }
    throw error;
  }
  const parsed = GithubMergeResponseSchema.parse(JSON.parse(text) as unknown);
  return {
    sha: parsed.sha,
    merged: parsed.merged ?? true,
    message: parsed.message ?? 'Pull Request successfully merged',
  };
}

/**
 * Fetch check runs for a given commit (typically the PR head SHA).
 *
 * Throws `GitHubPermissionError` when the token lacks the `checks:read` scope
 * (returned as 403 `Resource not accessible by integration`)
 * or when GitHub returns a gateway-level 503 for the check-runs endpoint —
 * both map to the "please re-authorize" UX.
 */
export async function githubFetchCheckRuns(
  token: string,
  repoFullName: string,
  ref: string,
  options?: GitHubReadRequestOptions
): Promise<GitHubCheckRunsSummary> {
  const url = `https://api.github.com/repos/${repoFullName}/commits/${encodeURIComponent(ref)}/check-runs?per_page=100`;
  const res = await fetch(url, { headers: authHeaders(token), cache: options?.cache });
  const text = await res.text();
  if (!res.ok) {
    if (res.status === 401) {
      throw new GitHubAuthError();
    }
    if (isGitHubRateLimitResponse(res.status, res.headers, text)) {
      throw new GitHubRateLimitError({
        status: res.status,
        resetAtMs: parseGitHubRateLimitResetMs(res.headers),
      });
    }
    if (res.status === 403 || res.status === 503) {
      throw new GitHubPermissionError({
        resource: 'check-runs',
        status: res.status,
        message: text.includes('Resource not accessible')
          ? 'The GitHub App installation does not have permission to read check runs.'
          : undefined,
      });
    }
    throw new Error(`GitHub API error: ${res.status} ${text}`);
  }
  const payload = GithubCheckRunsResponseSchema.parse(JSON.parse(text) as unknown);
  return summarizeLatestCheckRuns(payload.check_runs);
}

const GithubRepoPullRequestsGraphQlNodeSchema = z
  .object({
    number: z.number(),
    title: z.string(),
    url: z.string().url().optional(),
    state: z.string(),
    isDraft: z.boolean().optional(),
    isInMergeQueue: z.boolean().optional(),
    mergeStateStatus: z.string().nullable().optional(),
    mergeable: z.string().nullable().optional(),
    reviewDecision: z.string().nullable().optional(),
    headRefName: z.string().nullable().optional(),
    baseRefName: z.string().nullable().optional(),
    updatedAt: z.string(),
    createdAt: z.string().nullable().optional(),
    additions: z.number().nullable().optional(),
    deletions: z.number().nullable().optional(),
    comments: z.object({ totalCount: z.number().optional() }).passthrough().nullable().optional(),
    author: z
      .object({
        login: z.string(),
        avatarUrl: z.string().nullable().optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
    commits: z
      .object({
        nodes: z
          .array(
            z
              .object({
                commit: z
                  .object({
                    statusCheckRollup: z
                      .object({ state: z.string().nullable().optional() })
                      .passthrough()
                      .nullable()
                      .optional(),
                  })
                  .passthrough()
                  .nullable()
                  .optional(),
              })
              .passthrough()
              .nullable()
          )
          .nullable()
          .optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
  })
  .passthrough();

const GithubRepoPullRequestsGraphQlResponseSchema = z
  .object({
    data: z
      .object({
        repository: z
          .object({
            nameWithOwner: z.string().optional(),
            pullRequests: z
              .object({
                nodes: z
                  .array(GithubRepoPullRequestsGraphQlNodeSchema.nullable())
                  .nullable()
                  .optional(),
              })
              .passthrough()
              .nullable()
              .optional(),
          })
          .passthrough()
          .nullable()
          .optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
    errors: z
      .array(
        z
          .object({
            message: z.string(),
            type: z.string().optional(),
          })
          .passthrough()
      )
      .optional(),
  })
  .passthrough();

const GithubPullRequestsByNumberGraphQlResponseSchema = z.object({
  data: z
    .object({
      repository: z
        .object({ nameWithOwner: z.string() })
        .catchall(GithubRepoPullRequestsGraphQlNodeSchema.nullable())
        .nullable()
        .optional(),
    })
    .nullable()
    .optional(),
  errors: z.array(z.object({ message: z.string(), type: z.string().optional() })).optional(),
});

const GithubRepoPullRequestRestItemSchema = z
  .object({
    number: z.number(),
    title: z.string(),
    html_url: z.string().url().optional(),
    state: z.string(),
    draft: z.boolean().optional(),
    merged_at: z.string().nullable().optional(),
    updated_at: z.string(),
    created_at: z.string().nullable().optional(),
    user: z
      .object({
        login: z.string(),
        avatar_url: z.string().nullable().optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
    head: z.object({ ref: z.string().nullable().optional() }).passthrough().nullable().optional(),
    base: z.object({ ref: z.string().nullable().optional() }).passthrough().nullable().optional(),
  })
  .passthrough();

const GithubRepoPullRequestsRestListSchema = z.array(GithubRepoPullRequestRestItemSchema);

function mapGraphQlRollupCiState(
  state: string | null | undefined
): SessionPullRequestCiState | null {
  switch (state) {
    case 'SUCCESS':
      return 's';
    case 'FAILURE':
      return 'f';
    case 'PENDING':
      return 'p';
    case 'ERROR':
      return 'e';
    case 'EXPECTED':
      return 'x';
    default:
      return null;
  }
}

function mapGraphQlMergeState(args: {
  status: PrStatus;
  isInMergeQueue?: boolean;
  mergeStateStatus?: string | null;
  mergeable?: string | null;
}): SessionPullRequestMergeState | null {
  if (args.status === 'open' && args.isInMergeQueue) return 'q';
  switch (args.mergeStateStatus) {
    case 'CLEAN':
      return 'c';
    case 'BLOCKED':
      return 'b';
    case 'DIRTY':
      return 'd';
    case 'BEHIND':
      return 'h';
    case 'UNSTABLE':
    case 'HAS_HOOKS':
      return 'u';
    case 'DRAFT':
      return null;
    default:
      return args.mergeable === 'CONFLICTING' ? 'd' : null;
  }
}

function mapGraphQlReviewDecision(
  value: string | null | undefined
): PrOverviewReviewDecision | null {
  if (value === 'APPROVED' || value === 'CHANGES_REQUESTED' || value === 'REVIEW_REQUIRED') {
    return value;
  }
  return null;
}

function parseIsoTimestampMs(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

const DEFAULT_REPO_PRS_TIMEOUT_MS = 15_000;

async function postPullRequestGraphQl(
  token: string,
  request: { query: string; variables: Record<string, unknown> },
  init: { cache?: RequestCache; signal: AbortSignal }
): Promise<unknown> {
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: { ...authHeaders(token), 'content-type': 'application/json' },
    body: JSON.stringify(request),
    cache: init.cache,
    signal: init.signal,
  });
  const text = await res.text();
  if (!res.ok) {
    if (res.status === 401) {
      throw new GitHubAuthError();
    }
    if (res.status === 403 || res.status === 404) {
      throw new GitHubPermissionError({
        resource: 'pull-requests',
        status: res.status,
      });
    }
    throw new Error(`GitHub API error: ${res.status} ${text}`);
  }
  return JSON.parse(text) as unknown;
}

function mapGraphQlPullRequestSummary(
  node: z.infer<typeof GithubRepoPullRequestsGraphQlNodeSchema>,
  canonicalRepo: string
): RemotePullRequestSummary {
  const repoKey = remoteRepoKey({
    provider: 'github',
    baseUrl: DEFAULT_GITHUB_BASE_URL,
    repoPath: canonicalRepo,
  });
  const status: PrStatus =
    node.state === 'MERGED'
      ? 'merged'
      : node.state === 'CLOSED'
        ? 'closed'
        : node.isDraft
          ? 'draft'
          : 'open';
  const merge = mapGraphQlMergeState({
    status,
    isInMergeQueue: node.isInMergeQueue,
    mergeStateStatus: node.mergeStateStatus,
    mergeable: node.mergeable,
  });
  const ci = mapGraphQlRollupCiState(node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state);
  const displayStatus = resolveSessionPullRequestDisplayStatus(status, merge);
  const canonicalUrl = formatPullRequestUrl({
    provider: 'github',
    repoFullName: canonicalRepo,
    number: node.number,
  });
  const parsedUrl = parsePullRequestUrl(canonicalUrl);
  const updatedAtMs = parseIsoTimestampMs(node.updatedAt) ?? 0;
  const createdAtMs = parseIsoTimestampMs(node.createdAt);

  return {
    key: parsedUrl?.key ?? canonicalUrl.toLowerCase(),
    provider: 'github',
    baseUrl: DEFAULT_GITHUB_BASE_URL,
    repoFullName: canonicalRepo,
    repoKey,
    number: node.number,
    url: canonicalUrl,
    title: node.title,
    status,
    displayStatus,
    ...(node.author?.login ? { authorLogin: node.author.login } : {}),
    ...(node.author?.avatarUrl ? { authorAvatarUrl: node.author.avatarUrl } : {}),
    ...(node.headRefName ? { headRefName: node.headRefName } : {}),
    ...(node.baseRefName ? { baseRefName: node.baseRefName } : {}),
    updatedAtMs,
    ...(createdAtMs !== undefined ? { createdAtMs } : {}),
    ci,
    merge,
    reviewDecision: mapGraphQlReviewDecision(node.reviewDecision),
    ...(typeof node.comments?.totalCount === 'number'
      ? { commentCount: node.comments.totalCount }
      : {}),
    ...(typeof node.additions === 'number' ? { additions: node.additions } : {}),
    ...(typeof node.deletions === 'number' ? { deletions: node.deletions } : {}),
  };
}

/** Upper bound of pull requests one {@link githubFetchPullRequestsByNumber} call reads. */
export const MAX_PULL_REQUESTS_BY_NUMBER = 50;

/**
 * Status summaries of specific pull requests in one GraphQL request, whatever
 * their age. A number that is not a readable pull request is left out; CI,
 * review and diff fields are not requested.
 */
export async function githubFetchPullRequestsByNumber(
  token: string,
  repoFullName: string,
  numbers: readonly number[],
  options?: GitHubReadRequestOptions
): Promise<RemotePullRequestSummary[]> {
  const requested = [...new Set(numbers)].filter((n) => Number.isSafeInteger(n) && n > 0);
  if (requested.length === 0) return [];
  if (requested.length > MAX_PULL_REQUESTS_BY_NUMBER) {
    throw new Error(`Cannot read more than ${MAX_PULL_REQUESTS_BY_NUMBER} pull requests at once`);
  }
  const [owner, name] = repoFullName.trim().split('/');
  const fields = 'number title url state isDraft isInMergeQueue updatedAt';
  const query = `query PullRequestsByNumber($owner: String!, $name: String!) {
    repository(owner: $owner, name: $name) {
      nameWithOwner
      ${requested.map((n) => `pr${n}: pullRequest(number: ${n}) { ${fields} }`).join('\n      ')}
    }
  }`;
  const { data, errors = [] } = GithubPullRequestsByNumberGraphQlResponseSchema.parse(
    await postPullRequestGraphQl(
      token.trim(),
      { query, variables: { owner, name } },
      { cache: options?.cache, signal: AbortSignal.timeout(DEFAULT_REPO_PRS_TIMEOUT_MS) }
    )
  );
  const repo = data?.repository;
  if (!repo) {
    const denied = errors.find((e) => e.type === 'FORBIDDEN' || e.type === 'NOT_FOUND');
    if (denied) {
      throw new GitHubPermissionError({
        resource: 'pull-requests',
        status: denied.type === 'NOT_FOUND' ? 404 : 403,
        message: denied.message,
      });
    }
    throw new Error(errors.map((e) => e.message).join('; ') || 'GitHub returned no repository');
  }
  // An unknown number resolves to null beside its own error; the others stay valid.
  return requested.flatMap((n) => {
    const node = repo[`pr${n}`];
    return node && typeof node === 'object'
      ? [mapGraphQlPullRequestSummary(node, repo.nameWithOwner)]
      : [];
  });
}

export interface GitHubFetchRepoPullRequestsOptions extends GitHubReadRequestOptions {
  /** Which PR states to request. Defaults to `'open'`. */
  states?: PrOverviewStateFilter;
  /** Maximum number of pull requests to return (clamped to 1..100). Defaults to `50`. */
  limit?: number;
  /** Optional abort signal (combined with a 15-second request timeout). */
  signal?: AbortSignal;
}

/**
 * Fetch repository pull request summaries for the PR overview.
 *
 * When `token` is provided, uses a single GraphQL query that includes CI rollup,
 * merge-queue / conflict state, review decision, and diff stats. When `token` is
 * empty (anonymous public-repository read), falls back to the unauthenticated
 * GitHub REST pulls endpoint with `credentials: 'omit'` and `redirect: 'error'`.
 */
export async function githubFetchRepoPullRequests(
  token: string,
  repoFullName: string,
  options?: GitHubFetchRepoPullRequestsOptions
): Promise<RemotePullRequestSummary[]> {
  const trimmedRepo = repoFullName.trim();
  if (!/^[\w.-]+\/[\w.-]+$/.test(trimmedRepo)) {
    return [];
  }
  const [owner, name] = trimmedRepo.split('/');
  if (!owner || !name) {
    return [];
  }

  const states = options?.states ?? 'open';
  const limit = Math.max(1, Math.min(100, Math.floor(options?.limit ?? 50)));
  const trimmedToken = token.trim();
  const timeoutSignal = AbortSignal.timeout(DEFAULT_REPO_PRS_TIMEOUT_MS);
  const requestSignal = options?.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;

  if (!trimmedToken) {
    const restState = states === 'open' ? 'open' : states === 'all' ? 'all' : 'closed';
    const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls?state=${restState}&sort=updated&direction=desc&per_page=${limit}`;
    const res = await fetch(url, {
      headers: authHeaders(''),
      credentials: 'omit',
      redirect: 'error',
      cache: options?.cache,
      signal: requestSignal,
    });
    const text = await res.text();
    if (!res.ok) {
      if (res.status === 403 || res.status === 404) {
        throw new GitHubPermissionError({
          resource: 'pull-requests',
          status: res.status,
          message: `Cannot read pull requests for ${trimmedRepo} (${res.status}).`,
        });
      }
      throw new Error(`GitHub API error: ${res.status} ${text}`);
    }
    const items = GithubRepoPullRequestsRestListSchema.parse(JSON.parse(text) as unknown);
    const repoKey = remoteRepoKey({
      provider: 'github',
      baseUrl: DEFAULT_GITHUB_BASE_URL,
      repoPath: trimmedRepo,
    });
    const summaries: RemotePullRequestSummary[] = [];
    for (const item of items) {
      const isMerged = Boolean(item.merged_at);
      if (states === 'merged' && !isMerged) continue;
      if (states === 'closed' && (isMerged || item.state !== 'closed')) continue;
      const status: PrStatus = isMerged
        ? 'merged'
        : item.state === 'closed'
          ? 'closed'
          : item.draft
            ? 'draft'
            : 'open';
      const canonicalUrl = formatPullRequestUrl({
        provider: 'github',
        repoFullName: trimmedRepo,
        number: item.number,
      });
      const parsedUrl = parsePullRequestUrl(canonicalUrl);
      const updatedAtMs = parseIsoTimestampMs(item.updated_at) ?? 0;
      const createdAtMs = parseIsoTimestampMs(item.created_at);
      summaries.push({
        key: parsedUrl?.key ?? canonicalUrl.toLowerCase(),
        provider: 'github',
        baseUrl: DEFAULT_GITHUB_BASE_URL,
        repoFullName: trimmedRepo,
        repoKey,
        number: item.number,
        url: canonicalUrl,
        title: item.title,
        status,
        displayStatus: resolveSessionPullRequestDisplayStatus(status, null),
        ...(item.user?.login ? { authorLogin: item.user.login } : {}),
        ...(item.user?.avatar_url ? { authorAvatarUrl: item.user.avatar_url } : {}),
        ...(item.head?.ref ? { headRefName: item.head.ref } : {}),
        ...(item.base?.ref ? { baseRefName: item.base.ref } : {}),
        updatedAtMs,
        ...(createdAtMs !== undefined ? { createdAtMs } : {}),
        ci: null,
        merge: null,
        reviewDecision: null,
      });
    }
    return summaries;
  }

  const graphQlStates =
    states === 'open'
      ? ['OPEN']
      : states === 'merged'
        ? ['MERGED']
        : states === 'closed'
          ? ['CLOSED']
          : ['OPEN', 'MERGED', 'CLOSED'];

  const query = `query RepoPullRequestsOverview($owner: String!, $name: String!, $first: Int!, $states: [PullRequestState!]) {
    repository(owner: $owner, name: $name) {
      nameWithOwner
      pullRequests(first: $first, states: $states, orderBy: { field: UPDATED_AT, direction: DESC }) {
        nodes {
          number
          title
          url
          state
          isDraft
          isInMergeQueue
          mergeStateStatus
          mergeable
          reviewDecision
          headRefName
          baseRefName
          updatedAt
          createdAt
          additions
          deletions
          comments { totalCount }
          author { login avatarUrl }
          commits(last: 1) {
            nodes {
              commit {
                statusCheckRollup { state }
              }
            }
          }
        }
      }
    }
  }`;

  const body = await postPullRequestGraphQl(
    trimmedToken,
    { query, variables: { owner, name, first: limit, states: graphQlStates } },
    { cache: options?.cache, signal: requestSignal }
  );

  const parsed = GithubRepoPullRequestsGraphQlResponseSchema.parse(body);
  const repo = parsed.data?.repository;
  const nodes = repo?.pullRequests?.nodes;
  if (!nodes) {
    const errors = parsed.errors ?? [];
    if (errors.some((e) => e.type === 'FORBIDDEN' || e.type === 'NOT_FOUND')) {
      throw new GitHubPermissionError({
        resource: 'pull-requests',
        status: errors.some((e) => e.type === 'NOT_FOUND') ? 404 : 403,
        message: errors.map((e) => e.message).join('; '),
      });
    }
    if (errors.length > 0) {
      throw new Error(errors.map((e) => e.message).join('; '));
    }
    return [];
  }

  const canonicalRepo = repo.nameWithOwner?.trim() || trimmedRepo;

  const summaries: RemotePullRequestSummary[] = [];
  for (const node of nodes) {
    if (!node) continue;
    summaries.push(mapGraphQlPullRequestSummary(node, canonicalRepo));
  }
  return summaries;
}
