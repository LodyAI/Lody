import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_GITLAB_BASE_URL,
  deriveGitHostInstanceId,
  normalizeGitHostBaseUrl,
  type GitHostInstanceConfig,
} from '@lody/shared';
import { runCommandTextLegacy } from '@lody/shared/node/process';
import { toShared } from '@/platform/process-options';

export const GLAB_DISCOVERY_REFRESH_MS = 60_000;

export type DiscoveredGlabHost = {
  /** Raw host key as written in glab config (e.g. `git.corp.com` or `git.corp.com:8443`). */
  rawHost: string;
  config: GitHostInstanceConfig;
  /** Plaintext token when present directly in glab's config.yml (absent when keyring-backed). */
  inlineToken?: string;
};

function stripYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  const commentIdx = trimmed.indexOf(' #');
  return (commentIdx >= 0 ? trimmed.slice(0, commentIdx) : trimmed).trim();
}

/**
 * Parse the `hosts:` mapping from a `glab-cli/config.yml` file.
 *
 * Intentionally minimal and dependency-free: extracts `token`, `api_protocol`,
 * `api_host`, and `subfolder` per host entry while tolerating unknown keys and
 * comments.
 */
export function parseGlabConfigYaml(content: string): DiscoveredGlabHost[] {
  const lines = content.split(/\r?\n/);
  let inHosts = false;
  let hostsIndent = -1;
  let currentHost: string | null = null;
  let hostIndent = -1;
  const hostEntries = new Map<string, Record<string, string>>();

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = rawLine.length - rawLine.trimStart().length;

    if (!inHosts) {
      if (indent === 0 && /^hosts\s*:\s*$/.test(trimmed)) {
        inHosts = true;
        hostsIndent = indent;
      }
      continue;
    }

    if (indent <= hostsIndent) {
      break;
    }

    if (hostIndent === -1 || indent === hostIndent) {
      const hostMatch = /^([^#\s][^#]*?)\s*:\s*(?:#.*)?$/.exec(trimmed);
      if (hostMatch) {
        hostIndent = indent;
        currentHost = stripYamlScalar(hostMatch[1] ?? '');
        if (currentHost && !hostEntries.has(currentHost)) {
          hostEntries.set(currentHost, {});
        }
      }
      continue;
    }

    if (currentHost && indent > hostIndent) {
      const kvMatch = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(trimmed);
      if (kvMatch) {
        const key = kvMatch[1]!;
        const value = stripYamlScalar(kvMatch[2] ?? '');
        const entry = hostEntries.get(currentHost);
        if (entry && value) {
          entry[key] = value;
        }
      }
    }
  }

  const results: DiscoveredGlabHost[] = [];
  for (const [rawHost, props] of hostEntries.entries()) {
    const protocol = props.api_protocol?.toLowerCase() === 'http' ? 'http' : 'https';
    const apiHost = (props.api_host || rawHost).replace(/^https?:\/\//i, '').replace(/\/+$/g, '');
    const subfolder = (props.subfolder || '').replace(/^\/+|\/+$/g, '');
    const candidateBase = subfolder
      ? `${protocol}://${apiHost}/${subfolder}`
      : `${protocol}://${apiHost}`;
    const baseUrl = normalizeGitHostBaseUrl(candidateBase);
    if (!baseUrl) continue;

    const id = deriveGitHostInstanceId('gitlab', baseUrl);
    const sshHosts =
      rawHost.toLowerCase() !== apiHost.toLowerCase() ? [rawHost.toLowerCase()] : undefined;

    results.push({
      rawHost,
      config: {
        id,
        kind: 'gitlab',
        ...(baseUrl === DEFAULT_GITLAB_BASE_URL ? { displayName: 'GitLab' } : {}),
        baseUrl,
        ...(sshHosts ? { sshHosts } : {}),
        authMode: 'cli',
      },
      ...(props.token ? { inlineToken: props.token } : {}),
    });
  }
  return results;
}

export function getDefaultGlabConfigPaths(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir: string = os.homedir()
): string[] {
  const paths: string[] = [];
  if (env.GLAB_CONFIG_DIR?.trim()) {
    paths.push(path.join(env.GLAB_CONFIG_DIR.trim(), 'config.yml'));
  }
  if (env.XDG_CONFIG_HOME?.trim()) {
    paths.push(path.join(env.XDG_CONFIG_HOME.trim(), 'glab-cli', 'config.yml'));
  }
  if (platform === 'darwin') {
    paths.push(path.join(homeDir, 'Library', 'Application Support', 'glab-cli', 'config.yml'));
  } else if (platform === 'win32' && env.APPDATA?.trim()) {
    paths.push(path.join(env.APPDATA.trim(), 'glab-cli', 'config.yml'));
  }
  paths.push(path.join(homeDir, '.config', 'glab-cli', 'config.yml'));
  return [...new Set(paths)];
}

export type GlabDiscoveryDeps = {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  nowMs?: () => number;
  readFileText?: (filePath: string) => string | null;
  fetchCliToken?: (
    host: string
  ) => Promise<{ outcome: 'token'; token: string } | { outcome: 'missing' | 'not-authed' }>;
};

const defaultReadFileText = (filePath: string): string | null => {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
};

const defaultFetchCliToken = async (
  host: string
): Promise<{ outcome: 'token'; token: string } | { outcome: 'missing' | 'not-authed' }> => {
  try {
    const { stdout } = await runCommandTextLegacy(
      {
        command: 'glab',
        args: ['config', 'get', 'token', '--host', host],
        timeout: 5000,
        check: 'exit-0',
      },
      toShared()
    );
    const token = stdout.trim();
    return token ? { outcome: 'token', token } : { outcome: 'not-authed' };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { outcome: code === 'ENOENT' ? 'missing' : 'not-authed' };
  }
};

export class GlabDiscovery {
  private readonly nowMs: () => number;
  private readonly readFileText: (filePath: string) => string | null;
  private readonly fetchCliToken: NonNullable<GlabDiscoveryDeps['fetchCliToken']>;
  private cachedHosts: DiscoveredGlabHost[] = [];
  private hostsLoadedAtMs = 0;
  private readonly tokenCache = new Map<string, { token: string | null; atMs: number }>();

  constructor(private readonly deps: GlabDiscoveryDeps = {}) {
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.readFileText = deps.readFileText ?? defaultReadFileText;
    this.fetchCliToken = deps.fetchCliToken ?? defaultFetchCliToken;
  }

  listDiscoveredHosts(forceRefresh = false): DiscoveredGlabHost[] {
    const now = this.nowMs();
    if (
      !forceRefresh &&
      this.hostsLoadedAtMs > 0 &&
      now - this.hostsLoadedAtMs < GLAB_DISCOVERY_REFRESH_MS
    ) {
      return this.cachedHosts;
    }
    const candidates = getDefaultGlabConfigPaths(
      this.deps.env ?? process.env,
      this.deps.platform ?? process.platform,
      this.deps.homeDir ?? os.homedir()
    );
    const merged = new Map<string, DiscoveredGlabHost>();
    for (const filePath of candidates) {
      const text = this.readFileText(filePath);
      if (!text) continue;
      for (const entry of parseGlabConfigYaml(text)) {
        if (!merged.has(entry.config.id)) {
          merged.set(entry.config.id, entry);
        }
      }
    }
    this.cachedHosts = [...merged.values()];
    this.hostsLoadedAtMs = now;
    return this.cachedHosts;
  }

  async resolveTokenForInstance(
    instance: Pick<GitHostInstanceConfig, 'id' | 'baseUrl'>
  ): Promise<string | null> {
    const now = this.nowMs();
    const cached = this.tokenCache.get(instance.id);
    if (cached && now - cached.atMs < GLAB_DISCOVERY_REFRESH_MS) {
      return cached.token;
    }

    const discovered = this.listDiscoveredHosts();
    const matched = discovered.find((entry) => entry.config.id === instance.id);
    if (matched?.inlineToken) {
      this.tokenCache.set(instance.id, { token: matched.inlineToken, atMs: now });
      return matched.inlineToken;
    }

    let cliHost = matched?.rawHost;
    if (!cliHost) {
      try {
        cliHost = new URL(instance.baseUrl).host;
      } catch {
        return null;
      }
    }

    const harvested = await this.fetchCliToken(cliHost);
    const token = harvested.outcome === 'token' ? harvested.token : null;
    this.tokenCache.set(instance.id, { token, atMs: now });
    return token;
  }

  invalidate(instanceId?: string): void {
    this.hostsLoadedAtMs = 0;
    if (instanceId) {
      this.tokenCache.delete(instanceId);
    } else {
      this.tokenCache.clear();
    }
  }
}
