import {
  resolveGitHubTriggerRepos,
  type GitHubTriggerConfig,
  type GitHubTriggerEventKind,
  type NormalizedTriggerEvent,
} from '@lody/shared';
import type { ConnectorHostContext, ConnectorPluginRuntime } from './types';

export interface GitHubConnectorCursor {
  seededAt: number;
  streamSince: Partial<Record<GitHubTriggerEventKind, number>>;
  /** Per-repo watermarks (`${repo}:${kind}`) for multi-repo triggers. */
  repoStreamSince?: Record<string, number>;
  etags: Record<string, string>;
  seenKeys: string[];
}

const MAX_SEEN_KEYS = 240;
const MAX_MULTI_REPO_SEEN_KEYS = 1_000;
const REQUEST_TIMEOUT_MS = 12_000;

export class GitHubApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterMs?: number
  ) {
    super(message);
    this.name = 'GitHubApiError';
  }
}

function parseRetryAfterMs(headers: Headers, now: number): number | undefined {
  const retryAfter = headers.get('retry-after')?.trim();
  if (retryAfter) {
    if (/^\d+$/.test(retryAfter)) {
      return Math.max(0, Number(retryAfter) * 1_000);
    }
    const parsedDate = Date.parse(retryAfter);
    if (Number.isFinite(parsedDate)) {
      return Math.max(0, parsedDate - now);
    }
  }
  if (headers.get('x-ratelimit-remaining')?.trim() === '0') {
    const resetRaw = headers.get('x-ratelimit-reset')?.trim();
    if (resetRaw && /^\d+$/.test(resetRaw)) {
      return Math.max(0, Number(resetRaw) * 1_000 - now);
    }
  }
  return undefined;
}

function isBotLogin(login: string | undefined, userType: string | undefined): boolean {
  if (!login) return false;
  if (userType?.toLowerCase() === 'bot') return true;
  const lower = login.toLowerCase();
  return lower.endsWith('[bot]') || lower === 'dependabot' || lower === 'github-actions';
}

function cleanBodyText(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\r\n/g, '\n')
    .trim();
  return cleaned ? cleaned.slice(0, 1600) : undefined;
}

function extractLabelNames(rawLabels: unknown): string[] {
  if (!Array.isArray(rawLabels)) return [];
  const names: string[] = [];
  for (const label of rawLabels) {
    if (typeof label === 'string' && label.trim()) {
      names.push(label.trim().toLowerCase());
    } else if (
      label &&
      typeof label === 'object' &&
      typeof (label as { name?: unknown }).name === 'string'
    ) {
      const name = (label as { name: string }).name.trim().toLowerCase();
      if (name) names.push(name);
    }
  }
  return names;
}

function matchesLabelFilter(
  itemLabels: string[],
  requiredLabels: readonly string[] | undefined
): boolean {
  if (!requiredLabels || requiredLabels.length === 0) return true;
  const wanted = requiredLabels.map((l) => l.trim().toLowerCase()).filter(Boolean);
  if (wanted.length === 0) return true;
  const present = new Set(itemLabels);
  return wanted.some((label) => present.has(label));
}

async function fetchGitHubJson<T>(args: {
  ctx: ConnectorHostContext;
  repoFullName: string;
  token: string;
  path: string;
  now: number;
  etag?: string;
}): Promise<{ notModified: true } | { notModified: false; data: T; etag?: string }> {
  const fetchFn = args.ctx.fetchImpl ?? fetch;
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${args.token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'Lody-Bot-Connector',
  };
  if (args.etag) {
    headers['If-None-Match'] = args.etag;
  }

  const response = await fetchFn(`https://api.github.com${args.path}`, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (response.status === 304) {
    return { notModified: true };
  }
  if (response.status === 401) {
    throw new GitHubApiError(
      `GitHub authentication expired or unauthorized for ${args.repoFullName}`,
      401
    );
  }
  if (response.status === 403 || response.status === 429) {
    const retryAfterMs = parseRetryAfterMs(response.headers, args.now);
    throw new GitHubApiError(
      `GitHub API ${response.status} on ${args.path}`,
      response.status,
      retryAfterMs
    );
  }
  if (!response.ok) {
    throw new GitHubApiError(`GitHub API ${response.status} on ${args.path}`, response.status);
  }

  const data = (await response.json()) as T;
  const nextEtag = response.headers.get('etag') ?? undefined;
  return { notModified: false, data, ...(nextEtag ? { etag: nextEtag } : {}) };
}

export const githubConnectorPlugin: ConnectorPluginRuntime<
  GitHubTriggerConfig,
  GitHubConnectorCursor
> = {
  pluginId: 'github',
  deliveryMode: 'poll',

  getPollIntervalMs(config) {
    return config.pollIntervalSec * 1_000;
  },

  async checkAuth(ctx, hints) {
    const suggestedRepos = hints?.suggestedRepos ?? [];
    const repoHint = suggestedRepos[0];
    const cred = await ctx.resolveCredential('github', repoHint);
    if (!cred) {
      return {
        status: 'needs_auth',
        hints: { suggestedRepos },
      };
    }
    return {
      status: cred.source === 'gh' ? 'local_cli' : 'connected',
      ...(cred.source ? { source: cred.source } : {}),
      hints: { suggestedRepos },
    };
  },

  seedCursor(config, now) {
    const streamSince: Partial<Record<GitHubTriggerEventKind, number>> = {};
    const repoStreamSince: Record<string, number> = {};
    const repos = resolveGitHubTriggerRepos(config);
    for (const kind of config.events) {
      streamSince[kind] = now;
      for (const repo of repos) {
        repoStreamSince[`${repo}:${kind}`] = now;
      }
    }
    return {
      seededAt: now,
      streamSince,
      repoStreamSince,
      etags: {},
      seenKeys: [],
    };
  },

  /** Newly added event streams or repositories on an edited trigger start from `now` rather than epoch 0. */
  async pollDelta(ctx, config, prevCursor, now) {
    const repos = resolveGitHubTriggerRepos(config);
    const isMultiRepo = repos.length > 1;
    const cursor: GitHubConnectorCursor = prevCursor
      ? {
          seededAt: prevCursor.seededAt || now,
          streamSince: { ...prevCursor.streamSince },
          repoStreamSince: { ...(prevCursor.repoStreamSince ?? {}) },
          etags: { ...prevCursor.etags },
          seenKeys: [...(prevCursor.seenKeys ?? [])],
        }
      : this.seedCursor(config, now);

    const hadRepoStreamSince = Boolean(
      prevCursor?.repoStreamSince && Object.keys(prevCursor.repoStreamSince).length > 0
    );
    const repoStreamSince = cursor.repoStreamSince ?? (cursor.repoStreamSince = {});
    for (const kind of config.events) {
      if (typeof cursor.streamSince[kind] !== 'number') {
        cursor.streamSince[kind] = now;
      }
      for (const repo of repos) {
        const key = `${repo}:${kind}`;
        if (typeof repoStreamSince[key] !== 'number') {
          // Single-repo triggers upgrading from legacy cursors (without `repoStreamSince`)
          // inherit `streamSince[kind]` for `config.repoFullName`; newly added or replaced repos start from `now`.
          repoStreamSince[key] =
            !hadRepoStreamSince && repo === config.repoFullName
              ? (cursor.streamSince[kind] ?? now)
              : now;
        }
      }
    }

    const seen = new Set(cursor.seenKeys);
    const collected: NormalizedTriggerEvent[] = [];
    const wantedEvents = new Set<GitHubTriggerEventKind>(config.events);
    const repoErrors: Error[] = [];
    let succeededRepoCount = 0;

    for (const repo of repos) {
      const credential = await ctx.resolveCredential('github', repo);
      if (!credential) {
        repoErrors.push(
          new Error(
            `GitHub credential unavailable for ${repo}. Connect GitHub in Settings or run "gh auth login".`
          )
        );
        continue;
      }

      const streamKey = (kind: GitHubTriggerEventKind) => `${repo}:${kind}`;
      const getSinceMs = (kind: GitHubTriggerEventKind) =>
        repoStreamSince[streamKey(kind)] ?? cursor.streamSince[kind] ?? cursor.seededAt;
      const etagKey = (bucket: string) => `${repo}:${bucket}`;
      const issueSubject = (num: number) => `gh:${repo}#${num}`;
      const repoPrefix = isMultiRepo ? `${repo} ` : '';

      const recordEvent = (kind: GitHubTriggerEventKind, ev: NormalizedTriggerEvent) => {
        if (seen.has(ev.dedupKey)) return;
        seen.add(ev.dedupKey);
        cursor.seenKeys.push(ev.dedupKey);
        collected.push(ev);
        const key = streamKey(kind);
        const prevRepoMax = repoStreamSince[key] ?? cursor.seededAt;
        if (ev.occurredAt > prevRepoMax) {
          repoStreamSince[key] = ev.occurredAt;
        }
        const prevMax = cursor.streamSince[kind] ?? cursor.seededAt;
        if (ev.occurredAt > prevMax) {
          cursor.streamSince[kind] = ev.occurredAt;
        }
      };

      try {
        if (wantedEvents.has('issue.opened')) {
          const sinceMs = getSinceMs('issue.opened');
          const endpoint = `/repos/${repo}/issues?state=all&sort=created&direction=desc&per_page=20`;
          const key = etagKey('issues');
          const res = await fetchGitHubJson<Array<Record<string, unknown>>>({
            ctx,
            repoFullName: repo,
            token: credential.token,
            path: endpoint,
            now,
            etag: cursor.etags[key],
          });
          if (!res.notModified) {
            if (res.etag) cursor.etags[key] = res.etag;
            for (const item of res.data) {
              if (item.pull_request) continue;
              const createdMs =
                typeof item.created_at === 'string' ? Date.parse(item.created_at) : 0;
              if (!Number.isFinite(createdMs) || createdMs < sinceMs) continue;
              const user = (item.user ?? {}) as { login?: string; type?: string };
              const bot = isBotLogin(user.login, user.type);
              if (config.excludeBots && bot) continue;
              if (!matchesLabelFilter(extractLabelNames(item.labels), config.labels)) continue;
              const number = typeof item.number === 'number' ? item.number : 0;
              const title = typeof item.title === 'string' ? item.title : `Issue #${number}`;
              recordEvent('issue.opened', {
                dedupKey: `github:${repo}:issue.opened:${number}`,
                eventKind: 'issue.opened',
                occurredAt: createdMs,
                ...(user.login ? { actor: user.login } : {}),
                isBot: bot,
                title: `[${repoPrefix}Issue #${number}] ${title}`,
                cleanBody: cleanBodyText(item.body),
                ...(typeof item.html_url === 'string' ? { url: item.html_url } : {}),
                externalRefLabel: `${repo}#${number}`,
                ...(number > 0 ? { subjectKey: issueSubject(number) } : {}),
              });
            }
          }
        }

        if (wantedEvents.has('issue.commented')) {
          const sinceMs = getSinceMs('issue.commented');
          const sinceIso = new Date(sinceMs).toISOString();
          const endpoint = `/repos/${repo}/issues/comments?sort=created&direction=desc&since=${encodeURIComponent(sinceIso)}&per_page=20`;
          const key = etagKey('comments');
          const res = await fetchGitHubJson<Array<Record<string, unknown>>>({
            ctx,
            repoFullName: repo,
            token: credential.token,
            path: endpoint,
            now,
            etag: cursor.etags[key],
          });
          if (!res.notModified) {
            if (res.etag) cursor.etags[key] = res.etag;
            for (const item of res.data) {
              const createdMs =
                typeof item.created_at === 'string' ? Date.parse(item.created_at) : 0;
              if (!Number.isFinite(createdMs) || createdMs < sinceMs) continue;
              const user = (item.user ?? {}) as { login?: string; type?: string };
              const bot = isBotLogin(user.login, user.type);
              if (config.excludeBots && bot) continue;
              const commentId = item.id ?? createdMs;
              const issueUrl = typeof item.issue_url === 'string' ? item.issue_url : '';
              const numMatch = /\/issues\/(\d+)$/.exec(issueUrl);
              const numLabel = numMatch ? `#${numMatch[1]}` : 'comment';
              const issueNum = numMatch?.[1] ? Number(numMatch[1]) : 0;
              recordEvent('issue.commented', {
                dedupKey: `github:${repo}:issue.commented:${String(commentId)}`,
                eventKind: 'issue.commented',
                occurredAt: createdMs,
                ...(user.login ? { actor: user.login } : {}),
                isBot: bot,
                title: `New comment on ${repo}${numLabel} by @${user.login ?? 'unknown'}`,
                cleanBody: cleanBodyText(item.body),
                ...(typeof item.html_url === 'string' ? { url: item.html_url } : {}),
                externalRefLabel: `${repo}${numLabel}`,
                ...(issueNum > 0 ? { subjectKey: issueSubject(issueNum) } : {}),
              });
            }
          }
        }

        if (wantedEvents.has('pr.opened') || wantedEvents.has('pr.review_requested')) {
          const endpoint = `/repos/${repo}/pulls?state=open&sort=updated&direction=desc&per_page=20`;
          const key = etagKey('pulls');
          const res = await fetchGitHubJson<Array<Record<string, unknown>>>({
            ctx,
            repoFullName: repo,
            token: credential.token,
            path: endpoint,
            now,
            etag: cursor.etags[key],
          });
          if (!res.notModified) {
            if (res.etag) cursor.etags[key] = res.etag;
            for (const item of res.data) {
              const user = (item.user ?? {}) as { login?: string; type?: string };
              const bot = isBotLogin(user.login, user.type);
              if (config.excludeBots && bot) continue;
              if (!matchesLabelFilter(extractLabelNames(item.labels), config.labels)) continue;
              const number = typeof item.number === 'number' ? item.number : 0;
              const title = typeof item.title === 'string' ? item.title : `PR #${number}`;
              const createdMs =
                typeof item.created_at === 'string' ? Date.parse(item.created_at) : 0;
              const updatedMs =
                typeof item.updated_at === 'string' ? Date.parse(item.updated_at) : 0;

              if (
                wantedEvents.has('pr.opened') &&
                Number.isFinite(createdMs) &&
                createdMs >= getSinceMs('pr.opened')
              ) {
                recordEvent('pr.opened', {
                  dedupKey: `github:${repo}:pr.opened:${number}`,
                  eventKind: 'pr.opened',
                  occurredAt: createdMs,
                  ...(user.login ? { actor: user.login } : {}),
                  isBot: bot,
                  title: `[${repoPrefix}PR #${number}] ${title}`,
                  cleanBody: cleanBodyText(item.body),
                  ...(typeof item.html_url === 'string' ? { url: item.html_url } : {}),
                  externalRefLabel: `${repo}#${number}`,
                  ...(number > 0 ? { subjectKey: issueSubject(number) } : {}),
                });
              }

              if (wantedEvents.has('pr.review_requested') && Number.isFinite(updatedMs)) {
                const reviewers = Array.isArray(item.requested_reviewers)
                  ? (item.requested_reviewers as Array<{ login?: string }>)
                      .map((r) => r.login)
                      .filter((l): l is string => Boolean(l))
                  : [];
                if (reviewers.length > 0 && updatedMs >= getSinceMs('pr.review_requested')) {
                  recordEvent('pr.review_requested', {
                    dedupKey: `github:${repo}:pr.review_requested:${number}:${reviewers.sort().join(',')}`,
                    eventKind: 'pr.review_requested',
                    occurredAt: updatedMs,
                    ...(user.login ? { actor: user.login } : {}),
                    isBot: bot,
                    title: `[Review requested: ${reviewers.map((r) => `@${r}`).join(', ')}] ${repoPrefix}PR #${number}: ${title}`,
                    cleanBody: cleanBodyText(item.body),
                    ...(typeof item.html_url === 'string' ? { url: item.html_url } : {}),
                    externalRefLabel: `${repo}#${number}`,
                    ...(number > 0 ? { subjectKey: issueSubject(number) } : {}),
                  });
                }
              }
            }
          }
        }

        if (wantedEvents.has('workflow_run.failed')) {
          const sinceMs = getSinceMs('workflow_run.failed');
          const endpoint = `/repos/${repo}/actions/runs?status=failure&per_page=15`;
          const key = etagKey('workflows');
          const res = await fetchGitHubJson<{ workflow_runs?: Array<Record<string, unknown>> }>({
            ctx,
            repoFullName: repo,
            token: credential.token,
            path: endpoint,
            now,
            etag: cursor.etags[key],
          });
          if (!res.notModified) {
            if (res.etag) cursor.etags[key] = res.etag;
            for (const run of res.data.workflow_runs ?? []) {
              const updatedMs = typeof run.updated_at === 'string' ? Date.parse(run.updated_at) : 0;
              if (!Number.isFinite(updatedMs) || updatedMs < sinceMs) continue;
              const runId = run.id ?? updatedMs;
              const name = typeof run.name === 'string' ? run.name : 'Workflow';
              const branch = typeof run.head_branch === 'string' ? run.head_branch : '';
              const actorObj = (run.actor ?? {}) as { login?: string; type?: string };
              const bot = isBotLogin(actorObj.login, actorObj.type);
              if (config.excludeBots && bot) continue;
              const linkedPrNumber = Array.isArray(run.pull_requests)
                ? (run.pull_requests as Array<{ number?: unknown }>).find(
                    (pr) => typeof pr?.number === 'number' && pr.number > 0
                  )?.number
                : undefined;
              const ciSubjectKey =
                typeof linkedPrNumber === 'number'
                  ? issueSubject(linkedPrNumber)
                  : branch
                    ? `ci:${repo}:${branch.slice(0, 100)}`
                    : `ci:${repo}:${name.slice(0, 100)}`;
              recordEvent('workflow_run.failed', {
                dedupKey: `github:${repo}:workflow_run.failed:${String(runId)}:${String(run.run_attempt ?? 1)}`,
                eventKind: 'workflow_run.failed',
                occurredAt: updatedMs,
                ...(actorObj.login ? { actor: actorObj.login } : {}),
                isBot: bot,
                title: `[${repoPrefix}CI Failed] ${name}${branch ? ` (${branch})` : ''}`,
                cleanBody:
                  typeof run.display_title === 'string'
                    ? run.display_title.slice(0, 600)
                    : undefined,
                ...(typeof run.html_url === 'string' ? { url: run.html_url } : {}),
                externalRefLabel:
                  typeof linkedPrNumber === 'number' ? `${repo}#${linkedPrNumber}` : `${repo} CI`,
                subjectKey: ciSubjectKey,
              });
            }
          }
        }

        if (wantedEvents.has('release.published')) {
          const sinceMs = getSinceMs('release.published');
          const endpoint = `/repos/${repo}/releases?per_page=10`;
          const key = etagKey('releases');
          const res = await fetchGitHubJson<Array<Record<string, unknown>>>({
            ctx,
            repoFullName: repo,
            token: credential.token,
            path: endpoint,
            now,
            etag: cursor.etags[key],
          });
          if (!res.notModified) {
            if (res.etag) cursor.etags[key] = res.etag;
            for (const rel of res.data) {
              if (rel.draft === true) continue;
              const publishedMs =
                typeof rel.published_at === 'string' ? Date.parse(rel.published_at) : 0;
              if (!Number.isFinite(publishedMs) || publishedMs < sinceMs) continue;
              const tag = typeof rel.tag_name === 'string' ? rel.tag_name : 'release';
              const relName =
                typeof rel.name === 'string' && rel.name.trim() ? rel.name.trim() : tag;
              const authorObj = (rel.author ?? {}) as { login?: string; type?: string };
              recordEvent('release.published', {
                dedupKey: `github:${repo}:release.published:${tag}`,
                eventKind: 'release.published',
                occurredAt: publishedMs,
                ...(authorObj.login ? { actor: authorObj.login } : {}),
                title: `[${repoPrefix}Release ${tag}] ${relName}`,
                cleanBody: cleanBodyText(rel.body),
                ...(typeof rel.html_url === 'string' ? { url: rel.html_url } : {}),
                externalRefLabel: `${repo}@${tag}`,
                subjectKey: `release:${repo}:${tag.slice(0, 100)}`,
              });
            }
          }
        }
        succeededRepoCount += 1;
      } catch (error) {
        if (error instanceof GitHubApiError && error.status === 401) {
          ctx.invalidateCredential('github', repo, credential);
        }
        repoErrors.push(error instanceof Error ? error : new Error(String(error)));
      }
    }

    let maxRetryAfterMs: number | undefined;
    for (const err of repoErrors) {
      if (err instanceof GitHubApiError && err.retryAfterMs !== undefined) {
        maxRetryAfterMs =
          maxRetryAfterMs === undefined
            ? err.retryAfterMs
            : Math.max(maxRetryAfterMs, err.retryAfterMs);
      }
    }

    if (succeededRepoCount === 0 && repoErrors.length > 0) {
      const first = repoErrors[0]!;
      if (
        maxRetryAfterMs !== undefined &&
        (!(first instanceof GitHubApiError) || first.retryAfterMs !== maxRetryAfterMs)
      ) {
        throw new GitHubApiError(
          first.message,
          first instanceof GitHubApiError ? first.status : 429,
          maxRetryAfterMs
        );
      }
      throw first;
    }

    const maxSeenKeys = Math.min(
      MAX_MULTI_REPO_SEEN_KEYS,
      Math.max(MAX_SEEN_KEYS, repos.length * 120)
    );
    if (cursor.seenKeys.length > maxSeenKeys) {
      cursor.seenKeys = cursor.seenKeys.slice(-maxSeenKeys);
    }

    collected.sort((a, b) => a.occurredAt - b.occurredAt);
    const partialError =
      repoErrors.length > 0
        ? repoErrors
            .map((e) => e.message)
            .join('; ')
            .slice(0, 500)
        : undefined;
    return {
      events: collected,
      nextCursor: cursor,
      ...(maxRetryAfterMs !== undefined ? { retryAfterMs: maxRetryAfterMs } : {}),
      ...(partialError ? { partialError } : {}),
    };
  },
};
