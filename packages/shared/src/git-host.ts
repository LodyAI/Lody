import { z } from 'zod';
import { createRpcSecretEnvelopeV2Schema } from './rpc-secret';
import type { RemotePullRequestSummary } from './pr-overview/types';
import type {
  GitHostEnvironmentDeployment,
  GitHubCheckRunsSummary,
  GitHubIssueComment,
  GitHubMergeMethod,
  GitHubPullRequestCommit,
  GitHubPullRequestDetails,
  GitHubPullRequestFile,
  GitHubReview,
  GitHubReviewThread,
} from './session-comment-types';

export type GitHostKind = 'github' | 'gitlab';

export type GitHostAuthMode = 'pat' | 'env' | 'cli' | 'auto';
export type GitHostInstanceSource = 'builtin' | 'manual' | 'cli';
export type GitHostConnectionStatus =
  | 'connected'
  | 'unauthenticated'
  | 'unreachable'
  | 'unconfigured';

export type GitHostTlsConfig = {
  caFile?: string;
  insecureSkipVerify?: boolean;
};

export type GitHostInstanceDescriptor = {
  id: string;
  kind: GitHostKind;
  baseUrl: string;
  sshHosts?: readonly string[];
};

export type GitHostInstanceConfig = GitHostInstanceDescriptor & {
  displayName?: string;
  sshHosts?: string[];
  authMode: GitHostAuthMode;
  envVar?: string;
  tls?: GitHostTlsConfig;
};

export type MachineGitHostSummary = GitHostInstanceConfig & {
  source: GitHostInstanceSource;
  hasToken: boolean;
  status: GitHostConnectionStatus;
  account?: string;
  serverVersion?: string;
  graphqlSupported?: boolean;
  lastError?: string;
  checkedAtMs?: number;
};

export type GitHubRepoRef = {
  provider: 'github';
  baseUrl: string;
  repoPath: string;
};

export type GitLabRepoRef = {
  provider: 'gitlab';
  baseUrl: string;
  repoPath: string;
};

export type RemoteRepoRef = GitHubRepoRef | GitLabRepoRef;

export const DEFAULT_GITHUB_BASE_URL = 'https://github.com';
export const DEFAULT_GITLAB_BASE_URL = 'https://gitlab.com';

const MAX_BASE_URL_LEN = 512;
const MAX_REPO_PATH_LEN = 1024;
const REPO_SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const SCP_REMOTE_RE = /^(?:([^@/\s]+)@)?([^:/\s]+):(.+)$/;

export function normalizeGitHostBaseUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_BASE_URL_LEN) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (!parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash) {
    return null;
  }
  const pathname = parsed.pathname.replace(/\/+$/g, '');
  const origin = `${parsed.protocol}//${parsed.host.toLowerCase()}`;
  return pathname && pathname !== '/' ? `${origin}${pathname}` : origin;
}

/**
 * Normalize user-entered Git host URL input, defaulting bare hostnames to `https://`.
 */
export function normalizeUserGitHostUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  return normalizeGitHostBaseUrl(candidate);
}

/** Stable identifier for a Git host instance derived from its canonical `baseUrl`. */
export function deriveGitHostInstanceId(kind: GitHostKind, baseUrl: string): string {
  const normalized = normalizeGitHostBaseUrl(baseUrl);
  if (!normalized) {
    throw new Error(`Invalid Git host base URL: ${JSON.stringify(baseUrl)}`);
  }
  const parsed = new URL(normalized);
  const pathSuffix = parsed.pathname.replace(/^\/+|\/+$/g, '');
  const hostPart = parsed.host.toLowerCase();
  if (kind === 'github' && normalized === DEFAULT_GITHUB_BASE_URL) return 'github.com';
  if (kind === 'gitlab' && normalized === DEFAULT_GITLAB_BASE_URL) return 'gitlab.com';
  const base = pathSuffix ? `${hostPart}/${pathSuffix.toLowerCase()}` : hostPart;
  return parsed.protocol === 'http:' ? `${kind}:http://${base}` : `${kind}:${base}`;
}

export function normalizeRepoPathSegments(rawPath: string): string[] | null {
  const cleaned = rawPath
    .trim()
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '');
  if (!cleaned || cleaned.length > MAX_REPO_PATH_LEN) return null;
  const segments = cleaned.split('/').filter(Boolean);
  if (segments.length < 2) return null;
  for (const segment of segments) {
    if (segment === '.' || segment === '..' || !REPO_SEGMENT_RE.test(segment)) {
      return null;
    }
  }
  return segments;
}

export function normalizeRemoteRepoRef(value: unknown): RemoteRepoRef | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const provider = record.provider;
  if (provider !== 'github' && provider !== 'gitlab') return undefined;
  if (typeof record.baseUrl !== 'string' || typeof record.repoPath !== 'string') return undefined;
  const baseUrl = normalizeGitHostBaseUrl(record.baseUrl);
  if (!baseUrl) return undefined;
  const segments = normalizeRepoPathSegments(record.repoPath);
  if (!segments) return undefined;
  if (provider === 'github' && segments.length !== 2) return undefined;
  return {
    provider,
    baseUrl,
    repoPath: segments.join('/'),
  };
}

export function githubRemoteRepoRef(repoFullName: string): GitHubRepoRef {
  return {
    provider: 'github',
    baseUrl: DEFAULT_GITHUB_BASE_URL,
    repoPath: repoFullName.trim(),
  };
}

export function isDefaultGitHubRemoteRepo(
  ref: RemoteRepoRef | null | undefined
): ref is GitHubRepoRef {
  return (
    !!ref && ref.provider === 'github' && ref.baseUrl.toLowerCase() === DEFAULT_GITHUB_BASE_URL
  );
}

/** Case-folded unique identity for a remote repository across hosts and providers. */
export function remoteRepoKey(ref: RemoteRepoRef): string {
  return `${ref.provider}|${ref.baseUrl.toLowerCase()}|${ref.repoPath.toLowerCase()}`;
}

export function remoteReposEqual(
  a: RemoteRepoRef | null | undefined,
  b: RemoteRepoRef | null | undefined
): boolean {
  if (!a || !b) return false;
  return remoteRepoKey(a) === remoteRepoKey(b);
}

export type ParsedGitRemoteUrl = {
  scheme: 'http' | 'https' | 'ssh' | 'scp';
  /** Hostname with non-default port for HTTP(S), or `hostname:port` for SSH when explicit. */
  host: string;
  hostname: string;
  port?: string;
  /** Leading/trailing slashes and `.git` suffix stripped. */
  path: string;
};

export function parseGitRemoteUrl(remoteUrl: string): ParsedGitRemoteUrl | null {
  const trimmed = remoteUrl.trim().replace(/^['"]+|['"]+$/g, '');
  if (!trimmed) return null;

  if (/^(?:https?|ssh):\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    const protocol = parsed.protocol.slice(0, -1).toLowerCase();
    if (protocol !== 'http' && protocol !== 'https' && protocol !== 'ssh') return null;
    const hostname = parsed.hostname.toLowerCase();
    if (!hostname) return null;
    const path = parsed.pathname
      .replace(/^\/+/, '')
      .replace(/\/+$/, '')
      .replace(/\.git$/i, '');
    if (!path) return null;
    return {
      scheme: protocol,
      host: parsed.host.toLowerCase(),
      hostname,
      ...(parsed.port ? { port: parsed.port } : {}),
      path,
    };
  }

  if (/^[A-Za-z]:[\\/]/.test(trimmed)) return null;

  const scp = SCP_REMOTE_RE.exec(trimmed);
  if (!scp) return null;
  const host = scp[2]?.toLowerCase();
  const rawPath = scp[3]
    ?.replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '');
  if (!host || !rawPath) return null;
  return {
    scheme: 'scp',
    host,
    hostname: host,
    path: rawPath,
  };
}

function splitBaseUrl(baseUrl: string): {
  protocol: string;
  host: string;
  hostname: string;
  port: string;
  basePath: string;
} | null {
  const normalized = normalizeGitHostBaseUrl(baseUrl);
  if (!normalized) return null;
  const parsed = new URL(normalized);
  return {
    protocol: parsed.protocol,
    host: parsed.host.toLowerCase(),
    hostname: parsed.hostname.toLowerCase(),
    port: parsed.port,
    basePath: parsed.pathname.replace(/^\/+|\/+$/g, ''),
  };
}

function stripBasePathPrefix(remotePath: string, basePath: string): string | null {
  if (!basePath) return remotePath;
  const lowerPath = remotePath.toLowerCase();
  const lowerBase = basePath.toLowerCase();
  if (!lowerPath.startsWith(`${lowerBase}/`)) return null;
  return remotePath.slice(basePath.length + 1);
}

function matchesSshHostEntry(parsed: ParsedGitRemoteUrl, entry: string): boolean {
  const normalized = entry.trim().toLowerCase();
  if (!normalized) return false;
  if (normalized === parsed.host || normalized === parsed.hostname) return true;
  if (parsed.port && normalized === `${parsed.hostname}:${parsed.port}`) return true;
  return false;
}

function matchRemoteAgainstInstance(
  parsed: ParsedGitRemoteUrl,
  instance: GitHostInstanceDescriptor
): RemoteRepoRef | null {
  const base = splitBaseUrl(instance.baseUrl);
  if (!base) return null;

  let candidatePath: string | null = null;
  if (parsed.scheme === 'http' || parsed.scheme === 'https') {
    if (parsed.host !== base.host) return null;
    candidatePath = stripBasePathPrefix(parsed.path, base.basePath);
  } else {
    const sshMatch =
      parsed.hostname === base.hostname ||
      (instance.sshHosts?.some((entry) => matchesSshHostEntry(parsed, entry)) ?? false);
    if (!sshMatch) return null;
    // GitLab SSH remotes never carry the HTTP relative_url_root (`base.basePath`).
    candidatePath = parsed.path;
  }

  if (!candidatePath) return null;
  const segments = normalizeRepoPathSegments(candidatePath);
  if (!segments) return null;
  if (instance.kind === 'github' && segments.length !== 2) return null;

  const normalizedBaseUrl = normalizeGitHostBaseUrl(instance.baseUrl);
  if (!normalizedBaseUrl) return null;

  return {
    provider: instance.kind,
    baseUrl: normalizedBaseUrl,
    repoPath: segments.join('/'),
  };
}

function looksLikeGitLabHostname(hostname: string): boolean {
  if (hostname === 'gitlab.com' || hostname === 'www.gitlab.com') return true;
  return hostname.split('.').includes('gitlab');
}

export function resolveRemoteRepoFromUrl(
  remoteUrl: string,
  instances: readonly GitHostInstanceDescriptor[] = []
): RemoteRepoRef | null {
  const parsed = parseGitRemoteUrl(remoteUrl);
  if (!parsed) return null;

  const orderedInstances = [...instances].sort((a, b) => b.baseUrl.length - a.baseUrl.length);
  for (const instance of orderedInstances) {
    const matched = matchRemoteAgainstInstance(parsed, instance);
    if (matched) return matched;
  }

  if (parsed.hostname === 'github.com' || parsed.hostname === 'www.github.com') {
    const segments = normalizeRepoPathSegments(parsed.path);
    if (!segments || segments.length !== 2) return null;
    return {
      provider: 'github',
      baseUrl: DEFAULT_GITHUB_BASE_URL,
      repoPath: segments.join('/'),
    };
  }

  if (looksLikeGitLabHostname(parsed.hostname)) {
    const segments = normalizeRepoPathSegments(parsed.path);
    if (!segments) return null;
    let baseUrl = DEFAULT_GITLAB_BASE_URL;
    if (parsed.hostname !== 'gitlab.com' && parsed.hostname !== 'www.gitlab.com') {
      baseUrl =
        parsed.scheme === 'http' || parsed.scheme === 'https'
          ? `${parsed.scheme}://${parsed.host}`
          : `https://${parsed.hostname}`;
    }
    return {
      provider: 'gitlab',
      baseUrl,
      repoPath: segments.join('/'),
    };
  }

  return null;
}

export function extractUnmatchedRemoteHost(remoteUrl: string): string | null {
  const parsed = parseGitRemoteUrl(remoteUrl);
  if (!parsed) return null;
  return parsed.scheme === 'http' || parsed.scheme === 'https'
    ? `${parsed.scheme}://${parsed.host}`
    : parsed.hostname;
}

export function formatPullRequestNumber(provider: GitHostKind, number: number): string {
  return provider === 'gitlab' ? `!${number}` : `#${number}`;
}

export function pullRequestShortLabel(provider: GitHostKind): 'PR' | 'MR' {
  return provider === 'gitlab' ? 'MR' : 'PR';
}

const GitHostKindSchema = z.enum(['github', 'gitlab']);
const ConfigurableGitHostKindSchema = z.enum(['gitlab']);
export const GitHostAuthModeSchema = z.enum(['pat', 'env', 'cli', 'auto']);
const GitHostInstanceSourceSchema = z.enum(['builtin', 'manual', 'cli']);
const GitHostConnectionStatusSchema = z.enum([
  'connected',
  'unauthenticated',
  'unreachable',
  'unconfigured',
]);

const GitHostTlsConfigSchema = z
  .object({
    caFile: z.string().trim().min(1).max(1024).optional(),
    insecureSkipVerify: z.boolean().optional(),
  })
  .strict();

const MachineGitHostSummarySchema = z
  .object({
    id: z.string().trim().min(1).max(256),
    kind: GitHostKindSchema,
    baseUrl: z.string().trim().min(1).max(1024),
    displayName: z.string().trim().min(1).max(256).optional(),
    sshHosts: z.array(z.string().trim().min(1).max(256)).max(32).optional(),
    authMode: GitHostAuthModeSchema,
    envVar: z.string().trim().min(1).max(128).optional(),
    tls: GitHostTlsConfigSchema.optional(),
    source: GitHostInstanceSourceSchema,
    hasToken: z.boolean(),
    status: GitHostConnectionStatusSchema,
    account: z.string().trim().min(1).max(256).optional(),
    serverVersion: z.string().trim().min(1).max(128).optional(),
    graphqlSupported: z.boolean().optional(),
    lastError: z.string().trim().min(1).max(1024).optional(),
    checkedAtMs: z.number().int().nonnegative().optional(),
  })
  .strict();

const GitHostConnectionTestResultSchema = z
  .object({
    ok: z.boolean(),
    status: GitHostConnectionStatusSchema,
    account: z.string().trim().min(1).max(256).optional(),
    serverVersion: z.string().trim().min(1).max(128).optional(),
    graphqlSupported: z.boolean().optional(),
    error: z.string().trim().min(1).max(1024).optional(),
  })
  .strict();
export type GitHostConnectionTestResult = z.infer<typeof GitHostConnectionTestResultSchema>;

const GitHostUpsertInputSchema = z
  .object({
    id: z.string().trim().min(1).max(256).optional(),
    kind: ConfigurableGitHostKindSchema.optional(),
    displayName: z.string().trim().min(1).max(256).optional(),
    baseUrl: z.string().trim().min(1).max(1024),
    sshHosts: z.array(z.string().trim().min(1).max(256)).max(32).optional(),
    authMode: GitHostAuthModeSchema.optional(),
    envVar: z.string().trim().min(1).max(128).optional(),
    tls: GitHostTlsConfigSchema.nullable().optional(),
    token: z.string().max(4096).nullable().optional(),
  })
  .strict();
export type GitHostUpsertInput = z.infer<typeof GitHostUpsertInputSchema>;

const DiscoveredGitHostSourceSchema = z.enum(['local-project', 'glab', 'ssh-config', 'env']);
export type DiscoveredGitHostSource = z.infer<typeof DiscoveredGitHostSourceSchema>;

const DiscoveredGitHostProbeStatusSchema = z.enum([
  'gitlab-ready',
  'gitlab-auth-required',
  'tls-error',
  'unreachable',
  'unprobed',
]);
export type DiscoveredGitHostProbeStatus = z.infer<typeof DiscoveredGitHostProbeStatusSchema>;

const DiscoveredGitHostCandidateSchema = z
  .object({
    id: z.string().trim().min(1).max(256),
    kind: ConfigurableGitHostKindSchema,
    baseUrl: z.string().trim().min(1).max(1024),
    displayName: z.string().trim().min(1).max(256).optional(),
    sshHosts: z.array(z.string().trim().min(1).max(256)).max(32),
    sources: z.array(DiscoveredGitHostSourceSchema).min(1).max(8),
    projectNames: z.array(z.string().trim().min(1).max(256)).max(32),
    hasCredential: z.boolean(),
    probeStatus: DiscoveredGitHostProbeStatusSchema,
    account: z.string().trim().min(1).max(256).optional(),
    serverVersion: z.string().trim().min(1).max(128).optional(),
    error: z.string().trim().min(1).max(1024).optional(),
    alreadyConfigured: z.boolean(),
  })
  .strict();
export type DiscoveredGitHostCandidate = z.infer<typeof DiscoveredGitHostCandidateSchema>;

/** Extended sealed envelopes for `machine/git-host-control` (covers large MR diffs and repo lists). */
export const MachineGitHostRequestSecretEnvelopeSchema = createRpcSecretEnvelopeV2Schema(131_072);
export const MachineGitHostResultSecretEnvelopeSchema = createRpcSecretEnvelopeV2Schema(
  4 * 1024 * 1024
);

const NormalizedGitHostBaseUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine((value) => normalizeGitHostBaseUrl(value) !== null, {
    message: 'Invalid Git host base URL',
  });

export const GitHubRepoRefSchema = z
  .object({
    provider: z.literal('github'),
    baseUrl: NormalizedGitHostBaseUrlSchema,
    repoPath: z
      .string()
      .trim()
      .min(1)
      .max(512)
      .refine((value) => normalizeRepoPathSegments(value)?.length === 2, {
        message: 'Invalid GitHub repository path',
      }),
  })
  .strict();

export const GitLabRepoRefSchema = z
  .object({
    provider: z.literal('gitlab'),
    baseUrl: NormalizedGitHostBaseUrlSchema,
    repoPath: z
      .string()
      .trim()
      .min(1)
      .max(1024)
      .refine((value) => normalizeRepoPathSegments(value) !== null, {
        message: 'Invalid GitLab repository path',
      }),
  })
  .strict();

export const RemoteRepoRefSchema = z.discriminatedUnion('provider', [
  GitHubRepoRefSchema,
  GitLabRepoRefSchema,
]);

const GitHostRepositorySummarySchema = z
  .object({
    instanceId: z.string().trim().min(1).max(256),
    remoteRepo: GitLabRepoRefSchema,
    name: z.string().trim().min(1).max(256),
    defaultBranch: z.string().trim().min(1).max(256).nullable(),
    visibility: z.string().trim().min(1).max(64).optional(),
    lastActivityAt: z.string().trim().min(1).max(128).optional(),
    webUrl: z.string().trim().min(1).max(1024).optional(),
  })
  .strict();
export type GitHostRepositorySummary = z.infer<typeof GitHostRepositorySummarySchema>;

const GitHostBranchListResultSchema = z
  .object({
    defaultBranch: z.string().trim().min(1).max(256).nullable(),
    branches: z.array(z.string().trim().min(1).max(256)).max(200),
    nextPage: z.number().int().positive().optional(),
  })
  .strict();
export type GitHostBranchListResult = z.infer<typeof GitHostBranchListResultSchema>;

const GitHostMrCommitSelectionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('all') }).strict(),
  z.object({ type: z.literal('commit'), sha: z.string().trim().min(1).max(128) }).strict(),
  z
    .object({
      type: z.literal('range'),
      startSha: z.string().trim().min(1).max(128),
      endSha: z.string().trim().min(1).max(128),
    })
    .strict(),
]);
export type GitHostMrCommitSelection = z.infer<typeof GitHostMrCommitSelectionSchema>;

const GitHostMrActionInputSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('comment'), body: z.string().trim().min(1).max(65_536) }).strict(),
  z
    .object({
      kind: z.literal('reply'),
      discussionId: z.string().trim().min(1).max(256),
      body: z.string().trim().min(1).max(65_536),
    })
    .strict(),
  z
    .object({
      kind: z.literal('resolve-discussion'),
      discussionId: z.string().trim().min(1).max(256),
      resolved: z.boolean(),
    })
    .strict(),
  z.object({ kind: z.literal('approve') }).strict(),
  z.object({ kind: z.literal('unapprove') }).strict(),
  z
    .object({
      kind: z.literal('merge'),
      method: z.enum(['merge', 'squash', 'rebase']),
      sha: z.string().trim().min(1).max(128).optional(),
    })
    .strict(),
  z.object({ kind: z.literal('set-state'), state: z.enum(['open', 'closed']) }).strict(),
  z.object({ kind: z.literal('mark-ready') }).strict(),
  z
    .object({ kind: z.literal('delete-branch'), branch: z.string().trim().min(1).max(256) })
    .strict(),
]);
export type GitHostMrActionInput = z.infer<typeof GitHostMrActionInputSchema>;

export type GitHostMrDetailsPayload = {
  pullRequest: GitHubPullRequestDetails;
  reviewThreads: GitHubReviewThread[];
  reviews: GitHubReview[];
  issueComments: GitHubIssueComment[];
  checkRuns: GitHubCheckRunsSummary;
  environments?: GitHostEnvironmentDeployment[];
  approvedByViewer?: boolean;
  approvalsCount?: number;
  branchExists?: boolean | null;
  mergeMethods?: GitHubMergeMethod[];
};

export type GitHostMrChangesPayload = {
  commits: GitHubPullRequestCommit[];
  files: GitHubPullRequestFile[];
  mergeBaseSha: string | null;
  headSha: string | null;
  truncated?: boolean;
};

const GitHostMrFileContentPayloadSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('ready'),
      oldText: z.string(),
      newText: z.string(),
    })
    .strict(),
  z
    .object({
      status: z.literal('unavailable'),
      reason: z.enum(['binary', 'large', 'missing', 'error']),
    })
    .strict(),
]);
export type GitHostMrFileContentPayload = z.infer<typeof GitHostMrFileContentPayloadSchema>;

const GitHostMrActionResultSchema = z
  .object({
    ok: z.literal(true),
    merged: z.boolean().optional(),
    queued: z.boolean().optional(),
    sha: z.string().optional(),
    message: z.string().optional(),
  })
  .strict();
export type GitHostMrActionResult = z.infer<typeof GitHostMrActionResultSchema>;

export const GitHostPullRequestListStateSchema = z.enum(['open', 'merged', 'closed', 'all']);
export type GitHostPullRequestListState = z.infer<typeof GitHostPullRequestListStateSchema>;

export const GitHostPullRequestsUnavailableReasonSchema = z.enum([
  'gh_missing',
  'gh_not_authenticated',
  'gitlab_unconfigured',
  'gitlab_unauthenticated',
  'permission_denied',
]);
export type GitHostPullRequestsUnavailableReason = z.infer<
  typeof GitHostPullRequestsUnavailableReasonSchema
>;

function isHttpOrHttpsUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export const RemotePullRequestSummarySchema: z.ZodType<RemotePullRequestSummary> = z
  .object({
    key: z.string().trim().min(1).max(1024),
    provider: z.enum(['github', 'gitlab']),
    baseUrl: NormalizedGitHostBaseUrlSchema,
    repoFullName: z.string().trim().min(1).max(256),
    repoKey: z.string().trim().min(1).max(512),
    number: z.number().int().positive(),
    url: z.string().trim().min(1).max(1024).refine(isHttpOrHttpsUrl, {
      message: 'Pull request URL must use http or https',
    }),
    title: z.string().max(1024),
    status: z.enum(['open', 'draft', 'merged', 'closed']),
    displayStatus: z.enum(['open', 'draft', 'queued', 'merged', 'closed']),
    authorLogin: z.string().max(256).optional(),
    authorAvatarUrl: z
      .string()
      .max(1024)
      .refine(isHttpOrHttpsUrl, {
        message: 'Avatar URL must use http or https',
      })
      .optional(),
    headRefName: z.string().max(512).optional(),
    baseRefName: z.string().max(512).optional(),
    updatedAtMs: z.number().finite().nonnegative(),
    createdAtMs: z.number().finite().nonnegative().optional(),
    ci: z.enum(['s', 'f', 'p', 'e', 'x']).nullable(),
    merge: z.enum(['c', 'b', 'd', 'h', 'u', 'q']).nullable(),
    reviewDecision: z
      .enum(['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED'])
      .nullable()
      .optional(),
    commentCount: z.number().int().nonnegative().optional(),
    additions: z.number().int().nonnegative().optional(),
    deletions: z.number().int().nonnegative().optional(),
  })
  .strict();

const GitHubRepoFullNameSchema = z
  .string()
  .trim()
  .min(3)
  .max(256)
  .regex(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/)
  .refine(
    (value) => {
      const parts = value.split('/');
      return (
        parts.length === 2 &&
        parts[0] !== '.' &&
        parts[0] !== '..' &&
        parts[1] !== '.' &&
        parts[1] !== '..'
      );
    },
    { message: 'Invalid GitHub repository path' }
  );

export const MACHINE_OWNER_GITHUB_CONTROL_ACTIONS = new Set<string>([
  'list-github-prs',
  'github-pr-get-details',
  'github-pr-get-changes',
  'github-pr-get-file-content',
]);

export function isMachineOwnerGitHubControlAction(action: string): boolean {
  return MACHINE_OWNER_GITHUB_CONTROL_ACTIONS.has(action);
}

export const MachineGitHostControlOperationSchema = z.union([
  z
    .object({
      action: z.literal('list'),
      probe: z.boolean().optional(),
      forceRefresh: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('discover'),
      probe: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('upsert'),
      input: GitHostUpsertInputSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal('remove'),
      instanceId: z.string().trim().min(1).max(256),
    })
    .strict(),
  z
    .object({
      action: z.literal('test'),
      instanceId: z.string().trim().min(1).max(256),
    })
    .strict(),
  z
    .object({
      action: z.literal('test'),
      input: GitHostUpsertInputSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal('list-repos'),
      instanceId: z.string().trim().min(1).max(256).optional(),
      query: z.string().trim().max(256).optional(),
      page: z.number().int().positive().max(100).optional(),
      perPage: z.number().int().positive().max(100).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('list-branches'),
      remoteRepo: GitLabRepoRefSchema,
      query: z.string().trim().max(256).optional(),
      page: z.number().int().positive().max(100).optional(),
      perPage: z.number().int().positive().max(100).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('mr-get-details'),
      remoteRepo: GitLabRepoRefSchema,
      mrNumber: z.number().int().positive(),
    })
    .strict(),
  z
    .object({
      action: z.literal('mr-get-changes'),
      remoteRepo: GitLabRepoRefSchema,
      mrNumber: z.number().int().positive(),
      selection: GitHostMrCommitSelectionSchema.optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('mr-get-file-content'),
      remoteRepo: GitLabRepoRefSchema,
      path: z.string().trim().min(1).max(1024),
      previousPath: z.string().trim().min(1).max(1024).nullable().optional(),
      baseSha: z.string().trim().min(1).max(128),
      headSha: z.string().trim().min(1).max(128),
      status: z.enum(['added', 'modified', 'removed', 'renamed', 'copied', 'changed']),
    })
    .strict(),
  z
    .object({
      action: z.literal('mr-action'),
      remoteRepo: GitLabRepoRefSchema,
      mrNumber: z.number().int().positive(),
      mrAction: GitHostMrActionInputSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal('list-github-prs'),
      repoFullName: GitHubRepoFullNameSchema,
      states: GitHostPullRequestListStateSchema.optional(),
      limit: z.number().int().min(1).max(50).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('github-pr-get-details'),
      repoFullName: GitHubRepoFullNameSchema,
      prNumber: z.number().int().positive(),
    })
    .strict(),
  z
    .object({
      action: z.literal('github-pr-get-changes'),
      repoFullName: GitHubRepoFullNameSchema,
      prNumber: z.number().int().positive(),
      baseRef: z.string().trim().min(1).max(256),
      baseSha: z.string().trim().min(1).max(128).optional(),
      headSha: z.string().trim().min(1).max(128),
      selection: GitHostMrCommitSelectionSchema.optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('github-pr-get-file-content'),
      repoFullName: GitHubRepoFullNameSchema,
      path: z.string().trim().min(1).max(1024),
      previousPath: z.string().trim().min(1).max(1024).nullable().optional(),
      baseSha: z.string().trim().min(1).max(128),
      headSha: z.string().trim().min(1).max(128),
      status: z.enum(['added', 'modified', 'removed', 'renamed', 'copied', 'changed']),
    })
    .strict(),
  z
    .object({
      action: z.literal('list-gitlab-mrs'),
      remoteRepo: GitLabRepoRefSchema,
      states: GitHostPullRequestListStateSchema.optional(),
      limit: z.number().int().min(1).max(50).optional(),
    })
    .strict(),
]);
export type MachineGitHostControlOperation = z.infer<typeof MachineGitHostControlOperationSchema>;

export function requiredGitHostControlVersion(
  action: MachineGitHostControlOperation['action']
): 1 | 2 | 3 | 4 {
  switch (action) {
    case 'list':
    case 'discover':
    case 'upsert':
    case 'remove':
    case 'test':
      return 1;
    case 'list-github-prs':
    case 'list-gitlab-mrs':
      return 3;
    case 'github-pr-get-details':
    case 'github-pr-get-changes':
    case 'github-pr-get-file-content':
      return 4;
    default:
      return 2;
  }
}

export const MachineGitHostControlResultSchema = z.discriminatedUnion('ok', [
  z
    .object({
      type: z.literal('machine/git-host-control'),
      ok: z.literal(true),
      hosts: z.array(MachineGitHostSummarySchema).optional(),
      discovered: z.array(DiscoveredGitHostCandidateSchema).optional(),
      host: MachineGitHostSummarySchema.optional(),
      removed: z.boolean().optional(),
      testResult: GitHostConnectionTestResultSchema.optional(),
      repos: z.array(GitHostRepositorySummarySchema).optional(),
      nextPage: z.number().int().positive().optional(),
      branches: GitHostBranchListResultSchema.optional(),
      mrDetails: z
        .custom<GitHostMrDetailsPayload>(
          (v) =>
            v !== null &&
            typeof v === 'object' &&
            'pullRequest' in v &&
            Array.isArray((v as GitHostMrDetailsPayload).reviewThreads) &&
            Array.isArray((v as GitHostMrDetailsPayload).issueComments)
        )
        .optional(),
      mrChanges: z
        .custom<GitHostMrChangesPayload>(
          (v) =>
            v !== null &&
            typeof v === 'object' &&
            Array.isArray((v as GitHostMrChangesPayload).commits) &&
            Array.isArray((v as GitHostMrChangesPayload).files)
        )
        .optional(),
      mrFileContent: GitHostMrFileContentPayloadSchema.optional(),
      mrAction: GitHostMrActionResultSchema.optional(),
      pullRequests: z.array(RemotePullRequestSummarySchema).max(50).optional(),
      pullRequestsUnavailableReason: GitHostPullRequestsUnavailableReasonSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('machine/git-host-control'),
      ok: z.literal(false),
      error: z.string().min(1),
    })
    .strict(),
]);
export type MachineGitHostControlResult = z.infer<typeof MachineGitHostControlResultSchema>;
