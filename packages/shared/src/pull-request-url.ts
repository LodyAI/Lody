import {
  DEFAULT_GITHUB_BASE_URL,
  normalizeGitHostBaseUrl,
  normalizeRepoPathSegments,
  type GitHostInstanceDescriptor,
} from './git-host';

/**
 * Provider-neutral pull/merge request identity. Every provider that Lody can
 * link registers a parser here; a URL no parser accepts is "not supported yet".
 */
export type PullRequestProvider = 'github' | 'gitlab';

export type PullRequestUrlParts = {
  provider: PullRequestProvider;
  /** Lowercase hostname (without port). */
  host: string;
  /** Canonical HTTP(S) origin + optional subpath, without trailing slash. */
  baseUrl: string;
  /** Repository path below `baseUrl` as written in the URL (case preserved). */
  repoFullName: string;
  number: number;
  /** The URL without suffixes, query or fragment, case preserved. */
  canonicalUrl: string;
  /** Case-folded canonical URL: the identity used for every comparison and record key. */
  key: string;
};

type ProviderParser = (
  url: URL,
  knownInstances: readonly GitHostInstanceDescriptor[]
) => PullRequestUrlParts | null;

const parseGitHub: ProviderParser = (parsed) => {
  if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'github.com') return null;
  const match = parsed.pathname.match(/^\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:\/|$)/);
  const owner = match?.[1]?.trim();
  const repo = match?.[2]?.trim();
  const number = Number(match?.[3]);
  if (!owner || !repo || !Number.isSafeInteger(number) || number <= 0) return null;
  const canonicalUrl = `${DEFAULT_GITHUB_BASE_URL}/${owner}/${repo}/pull/${number}`;
  return {
    provider: 'github',
    host: 'github.com',
    baseUrl: DEFAULT_GITHUB_BASE_URL,
    repoFullName: `${owner}/${repo}`,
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
    number,
    canonicalUrl,
    key: canonicalUrl.toLowerCase(),
  };
};

const PROVIDERS: readonly ProviderParser[] = [parseGitHub, parseGitLab];

export function parsePullRequestUrl(
  url: string,
  knownInstances: readonly GitHostInstanceDescriptor[] = []
): PullRequestUrlParts | null {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  for (const parse of PROVIDERS) {
    const result = parse(parsed, knownInstances);
    if (result) return result;
  }
  return null;
}

/** Comparison key of a supported URL; null when no provider accepts it. */
export function pullRequestUrlKey(
  url: string,
  knownInstances: readonly GitHostInstanceDescriptor[] = []
): string | null {
  return parsePullRequestUrl(url, knownInstances)?.key ?? null;
}
