import {
  DEFAULT_GITHUB_BASE_URL,
  formatPullRequestNumber,
  normalizeGitHostBaseUrl,
  normalizeRepoPathSegments,
  type GitHostInstanceDescriptor,
  type GitHostKind,
  type RemoteRepoRef,
} from './git-host';

/**
 * Provider-neutral pull/merge request identity. Every provider that Lody can
 * link registers a parser here; a URL no parser accepts is "not supported yet".
 */
export type PullRequestProvider = GitHostKind;

export type PullRequestUrlParts = {
  provider: PullRequestProvider;
  /** Lowercase hostname (without port). */
  host: string;
  /** Canonical HTTP(S) origin + optional subpath, without trailing slash. */
  baseUrl: string;
  /** Repository path below `baseUrl` as written in the URL (case preserved). */
  repoFullName: string;
  /** Canonical typed repository reference derived from `(provider, baseUrl, repoFullName)`. */
  remoteRepo: RemoteRepoRef;
  number: number;
  /** The URL without suffixes, query or fragment, case preserved. */
  canonicalUrl: string;
  /** Case-folded canonical URL: the identity used for every comparison and record key. */
  key: string;
};

type ProviderParser = (
  url: URL,
  knownInstances: readonly GitHostInstanceDescriptor[],
  options?: ParsePullRequestUrlOptions
) => PullRequestUrlParts | null;

export type ParsePullRequestUrlOptions = {
  /** Also accept `http:`, `www.github.com`, and case-insensitive `/pull/` (for user-authored markdown links). */
  allowLooseGitHub?: boolean;
};

const parseGitHub: ProviderParser = (parsed, _knownInstances, options) => {
  const allowLoose = options?.allowLooseGitHub === true;
  const protocolOk = allowLoose
    ? parsed.protocol === 'https:' || parsed.protocol === 'http:'
    : parsed.protocol === 'https:';
  const host = parsed.hostname.toLowerCase();
  const hostOk = allowLoose
    ? host === 'github.com' || host === 'www.github.com'
    : host === 'github.com';
  if (!protocolOk || !hostOk) return null;

  const pattern = allowLoose
    ? /^\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:\/|$)/i
    : /^\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:\/|$)/;
  const match = parsed.pathname.match(pattern);
  const owner = match?.[1]?.trim();
  const repo = match?.[2]?.trim();
  const number = Number(match?.[3]);
  if (!owner || !repo || !Number.isSafeInteger(number) || number <= 0) return null;
  const normalizedSegments = normalizeRepoPathSegments(`${owner}/${repo}`);
  if (!normalizedSegments || normalizedSegments.length !== 2) return null;
  const repoFullName = normalizedSegments.join('/');
  const canonicalUrl = `${DEFAULT_GITHUB_BASE_URL}/${repoFullName}/pull/${number}`;
  return {
    provider: 'github',
    host: 'github.com',
    baseUrl: DEFAULT_GITHUB_BASE_URL,
    repoFullName,
    remoteRepo: { provider: 'github', baseUrl: DEFAULT_GITHUB_BASE_URL, repoPath: repoFullName },
    number,
    canonicalUrl,
    key: canonicalUrl.toLowerCase(),
  };
};

const GITLAB_MR_PATH_RE = /^\/(.+?)\/-\/merge_requests\/(\d+)(?:\/|$)/;

const parseGitLab: ProviderParser = (parsed, knownInstances) => {
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  const match = parsed.pathname.match(GITLAB_MR_PATH_RE);
  const fullPathBeforeMr = match?.[1]?.trim();
  const number = Number(match?.[2]);
  if (!fullPathBeforeMr || !Number.isSafeInteger(number) || number <= 0) return null;

  const origin = `${parsed.protocol}//${parsed.host.toLowerCase()}`;
  const fullUrlPrefix = `${origin}/${fullPathBeforeMr}`;

  let baseUrl = origin;
  let rawRepoPath = fullPathBeforeMr;
  const gitlabInstances = knownInstances
    .filter((instance) => instance.kind === 'gitlab')
    .map((instance) => normalizeGitHostBaseUrl(instance.baseUrl))
    .filter((value): value is string => value !== null)
    .sort((a, b) => b.length - a.length);

  const lowerFullPrefix = fullUrlPrefix.toLowerCase();
  for (const instanceBase of gitlabInstances) {
    const lowerBase = instanceBase.toLowerCase();
    if (lowerFullPrefix.startsWith(`${lowerBase}/`)) {
      baseUrl = instanceBase;
      rawRepoPath = fullUrlPrefix.slice(instanceBase.length + 1);
      break;
    }
  }

  const segments = normalizeRepoPathSegments(rawRepoPath);
  if (!segments) return null;
  const repoFullName = segments.join('/');
  const canonicalUrl = `${baseUrl}/${repoFullName}/-/merge_requests/${number}`;
  return {
    provider: 'gitlab',
    host: parsed.hostname.toLowerCase(),
    baseUrl,
    repoFullName,
    remoteRepo: { provider: 'gitlab', baseUrl, repoPath: repoFullName },
    number,
    canonicalUrl,
    key: canonicalUrl.toLowerCase(),
  };
};

const PROVIDERS: readonly ProviderParser[] = [parseGitHub, parseGitLab];

export function parsePullRequestUrl(
  url: string,
  knownInstances: readonly GitHostInstanceDescriptor[] = [],
  options?: ParsePullRequestUrlOptions
): PullRequestUrlParts | null {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  for (const parse of PROVIDERS) {
    const result = parse(parsed, knownInstances, options);
    if (result) return result;
  }
  return null;
}

/** Build the canonical web URL for a GitHub PR or GitLab MR. */
export function formatPullRequestUrl(
  target:
    | { provider: 'github'; repoFullName: string; number: number }
    | { provider: 'gitlab'; baseUrl: string; repoFullName: string; number: number }
): string {
  if (target.provider === 'gitlab') {
    const cleanBase = target.baseUrl.trim().replace(/\/+$/g, '');
    const cleanRepo = target.repoFullName.trim().replace(/^\/+|\/+$/g, '');
    return `${cleanBase}/${cleanRepo}/-/merge_requests/${target.number}`;
  }
  const cleanRepo = target.repoFullName.trim().replace(/^\/+|\/+$/g, '');
  return `${DEFAULT_GITHUB_BASE_URL}/${cleanRepo}/pull/${target.number}`;
}

/** Short display label (`owner/repo#42` or `group/sub/repo!7`), falling back to the raw URL. */
export function formatPullRequestShortLabel(
  url: string,
  knownInstances: readonly GitHostInstanceDescriptor[] = []
): string {
  const parsed = parsePullRequestUrl(url, knownInstances, { allowLooseGitHub: true });
  return parsed
    ? `${parsed.repoFullName}${formatPullRequestNumber(parsed.provider, parsed.number)}`
    : url;
}

/** Comparison key of a supported URL; null when no provider accepts it. */
export function pullRequestUrlKey(
  url: string,
  knownInstances: readonly GitHostInstanceDescriptor[] = []
): string | null {
  return parsePullRequestUrl(url, knownInstances)?.key ?? null;
}
