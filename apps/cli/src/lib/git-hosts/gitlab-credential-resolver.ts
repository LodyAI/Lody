import {
  DEFAULT_GITLAB_BASE_URL,
  normalizeUserGitHostUrl,
  type GitHostInstanceConfig,
} from '@lody/shared';
import type { Logger } from '@/utils/logger';
import type { ResolvedPollCredential } from '@/lib/pr-poller/pr-poll-provider';
import type { GitHostInstanceStore } from './instance-store';
import type { GitLabClient } from './gitlab-client';

const VIEWER_CACHE_TTL_MS = 5 * 60_000;

export type GitLabCredentialResolverDeps = {
  instanceStore: GitHostInstanceStore;
  client: GitLabClient;
  env?: NodeJS.ProcessEnv;
  nowMs?: () => number;
  logger?: Logger;
};

function envMatchesInstance(
  instance: Pick<GitHostInstanceConfig, 'id' | 'baseUrl'>,
  env: NodeJS.ProcessEnv
): boolean {
  const configuredHost = env.GITLAB_HOST?.trim();
  if (!configuredHost) {
    return instance.baseUrl.toLowerCase() === DEFAULT_GITLAB_BASE_URL;
  }
  const normalizedEnvHost = normalizeUserGitHostUrl(configuredHost);
  if (!normalizedEnvHost) return false;
  return normalizedEnvHost.toLowerCase() === instance.baseUrl.toLowerCase();
}

function resolveEnvToken(
  instance: Pick<GitHostInstanceConfig, 'id' | 'baseUrl' | 'envVar'>,
  env: NodeJS.ProcessEnv
): string | null {
  if (instance.envVar) {
    const custom = env[instance.envVar]?.trim();
    return custom || null;
  }
  if (!envMatchesInstance(instance, env)) return null;
  const standard = env.GITLAB_TOKEN?.trim() || env.GL_TOKEN?.trim();
  return standard || null;
}

/**
 * Per-instance GitLab credential resolver.
 *
 * Precedence for `authMode: 'auto'`:
 * 1. Stored machine-local PAT (`git-host-credentials.json`, 0600)
 * 2. Environment variable (`instance.envVar` or `GITLAB_TOKEN`/`GL_TOKEN` matching `GITLAB_HOST`)
 * 3. Ambient `glab` CLI token (cached for 60s)
 *
 * Rate-limit scopes use stable `(instanceId, userId)` identity rather than raw
 * token bytes, falling back to a conservative shared scope if `/api/v4/user`
 * cannot be read (e.g., restricted project access token).
 */
export class GitLabCredentialResolver {
  private readonly nowMs: () => number;
  private readonly viewerCache = new Map<
    string,
    { token: string; userId: string | null; atMs: number }
  >();

  constructor(private readonly deps: GitLabCredentialResolverDeps) {
    this.nowMs = deps.nowMs ?? (() => Date.now());
  }

  async resolve(instance: GitHostInstanceConfig): Promise<ResolvedPollCredential | null> {
    const env = this.deps.env ?? process.env;
    let token: string | null = null;
    let source: 'pat' | 'env' | 'glab' | null = null;

    if (instance.authMode === 'pat' || instance.authMode === 'auto') {
      const stored = this.deps.instanceStore.getStoredToken(instance.id);
      if (stored) {
        token = stored;
        source = 'pat';
      }
    }

    if (!token && (instance.authMode === 'env' || instance.authMode === 'auto')) {
      const fromEnv = resolveEnvToken(instance, env);
      if (fromEnv) {
        token = fromEnv;
        source = 'env';
      }
    }

    if (!token && (instance.authMode === 'cli' || instance.authMode === 'auto')) {
      const fromGlab = await this.deps.instanceStore
        .getGlabDiscovery()
        .resolveTokenForInstance(instance);
      if (fromGlab) {
        token = fromGlab;
        source = 'glab';
      }
    }

    if (!token || !source) return null;

    const userId = await this.resolveViewerId(instance, token);
    const credentialScope = userId
      ? `gitlab:${instance.id}:user:${userId}`
      : `gitlab:${instance.id}:unidentified`;

    return { token, source, credentialScope };
  }

  invalidate(instanceId: string, token?: string): void {
    const cached = this.viewerCache.get(instanceId);
    if (!token || cached?.token === token) {
      this.viewerCache.delete(instanceId);
    }
    this.deps.instanceStore.getGlabDiscovery().invalidate(instanceId);
  }

  private async resolveViewerId(
    instance: GitHostInstanceConfig,
    token: string
  ): Promise<string | null> {
    const now = this.nowMs();
    const cached = this.viewerCache.get(instance.id);
    if (cached && cached.token === token && now - cached.atMs < VIEWER_CACHE_TTL_MS) {
      return cached.userId;
    }
    const viewer = await this.deps.client.fetchViewer({ instance, token });
    const userId = viewer.ok ? viewer.viewer.id : null;
    this.viewerCache.set(instance.id, { token, userId, atMs: now });
    return userId;
  }
}
