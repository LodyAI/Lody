import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_GITLAB_BASE_URL,
  deriveGitHostInstanceId,
  normalizeGitHostBaseUrl,
  normalizeUserGitHostUrl,
  parseGitRemoteUrl,
  type DiscoveredGitHostCandidate,
  type DiscoveredGitHostProbeStatus,
  type DiscoveredGitHostSource,
} from '@lody/shared';
import { runCommandTextLegacy } from '@lody/shared/node/process';
import { toShared } from '@/platform/process-options';
import type { GitLabClient } from './gitlab-client';
import type { GitLabCredentialResolver } from './gitlab-credential-resolver';
import type { GlabDiscovery } from './glab-discovery';
import type { GitHostInstanceStore } from './instance-store';

const SKIPPED_NON_GITLAB_HOSTS = new Set([
  'github.com',
  'www.github.com',
  'bitbucket.org',
  'www.bitbucket.org',
  'ssh.dev.azure.com',
  'dev.azure.com',
  'source.developers.google.com',
]);

const TLS_ERROR_RE =
  /(SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|UNABLE_TO_VERIFY_LEAF_SIGNATURE|CERT_HAS_EXPIRED|ERR_TLS_CERT_ALTNAME_INVALID|UNABLE_TO_GET_ISSUER_CERT|certificate|self[- ]signed)/i;

export type LocalProjectDiscoveryHint = {
  name: string;
  rootPath: string;
};

export type SshConfigHostEntry = {
  alias: string;
  hostName: string;
};

export type GitHostDiscoveryDeps = {
  env?: NodeJS.ProcessEnv;
  readSshConfigText?: () => string | null;
  readRemoteUrls?: (rootPath: string) => Promise<string[]>;
};

export function parseSshConfigHosts(content: string): SshConfigHostEntry[] {
  const entries: SshConfigHostEntry[] = [];
  let currentAliases: string[] = [];
  let currentHostName: string | null = null;

  const flush = () => {
    if (currentAliases.length > 0 && currentHostName) {
      for (const alias of currentAliases) {
        entries.push({ alias: alias.toLowerCase(), hostName: currentHostName.toLowerCase() });
      }
    }
    currentAliases = [];
    currentHostName = null;
  };

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const match = line.match(/^([A-Za-z0-9_-]+)(?:\s+|\s*=\s*)(.+)$/);
    if (!match) continue;
    const key = match[1]!.toLowerCase();
    const value = match[2]!.trim();

    if (key === 'host') {
      flush();
      currentAliases = value
        .split(/\s+/)
        .map((token) => token.trim())
        .filter((token) => token.length > 0 && !/[*?!]/.test(token));
    } else if (key === 'hostname' && currentAliases.length > 0) {
      const cleaned = value.replace(/^['"]|['"]$/g, '').trim();
      if (cleaned && !/[*?]/.test(cleaned)) {
        currentHostName = cleaned;
      }
    }
  }
  flush();
  return entries;
}

function defaultReadSshConfigText(): string | null {
  try {
    const sshConfigPath = path.join(os.homedir(), '.ssh', 'config');
    return fs.readFileSync(sshConfigPath, 'utf8');
  } catch {
    return null;
  }
}

async function defaultReadRemoteUrls(rootPath: string): Promise<string[]> {
  try {
    const { stdout } = await runCommandTextLegacy(
      {
        command: 'git',
        args: ['remote', '-v'],
        cwd: rootPath,
        timeout: 2_500,
        check: 'exit-0',
      },
      toShared()
    );
    const urls = new Set<string>();
    for (const line of stdout.split(/\r?\n/)) {
      const match = line.trim().match(/^\S+\s+(\S+)\s+\((fetch|push)\)$/);
      if (match?.[1]) urls.add(match[1]);
    }
    return [...urls];
  } catch {
    return [];
  }
}

function deriveCandidateFromRemoteUrl(
  remoteUrl: string,
  sshAliasToHost: ReadonlyMap<string, string>
): { baseUrl: string; sshAlias?: string } | null {
  const parsed = parseGitRemoteUrl(remoteUrl);
  if (!parsed) return null;

  const hostname = parsed.hostname.toLowerCase();
  if (SKIPPED_NON_GITLAB_HOSTS.has(hostname)) return null;

  if (parsed.scheme === 'http' || parsed.scheme === 'https') {
    const origin = `${parsed.scheme}://${parsed.host}`;
    const segments = parsed.path.split('/').filter(Boolean);
    if (segments.length >= 3 && segments[0]?.toLowerCase() === 'gitlab') {
      const base = normalizeGitHostBaseUrl(`${origin}/${segments[0]}`);
      if (base) return { baseUrl: base };
    }
    const base = normalizeGitHostBaseUrl(origin);
    return base ? { baseUrl: base } : null;
  }

  const mappedHost = sshAliasToHost.get(hostname);
  const effectiveHost = mappedHost ?? hostname;
  if (SKIPPED_NON_GITLAB_HOSTS.has(effectiveHost)) return null;
  const base = normalizeGitHostBaseUrl(`https://${effectiveHost}`);
  if (!base) return null;
  return {
    baseUrl: base,
    ...(mappedHost && mappedHost !== hostname ? { sshAlias: hostname } : {}),
  };
}

type CandidateAccumulator = {
  id: string;
  baseUrl: string;
  displayName?: string;
  sshHosts: Set<string>;
  sources: Set<DiscoveredGitHostSource>;
  projectNames: Set<string>;
  hasCredential: boolean;
};

function addCandidate(
  map: Map<string, CandidateAccumulator>,
  args: {
    baseUrl: string;
    source: DiscoveredGitHostSource;
    displayName?: string;
    sshHost?: string;
    projectName?: string;
    hasCredential?: boolean;
  }
): void {
  const normalized = normalizeGitHostBaseUrl(args.baseUrl);
  if (!normalized) return;
  const id = deriveGitHostInstanceId('gitlab', normalized);
  let acc = map.get(id);
  if (!acc) {
    acc = {
      id,
      baseUrl: normalized,
      ...(args.displayName ? { displayName: args.displayName } : {}),
      sshHosts: new Set<string>(),
      sources: new Set<DiscoveredGitHostSource>(),
      projectNames: new Set<string>(),
      hasCredential: false,
    };
    map.set(id, acc);
  }
  acc.sources.add(args.source);
  if (args.displayName && !acc.displayName) acc.displayName = args.displayName;
  if (args.sshHost) acc.sshHosts.add(args.sshHost);
  if (args.projectName) acc.projectNames.add(args.projectName);
  if (args.hasCredential) acc.hasCredential = true;
}

const PROBE_ORDER: Record<DiscoveredGitHostProbeStatus, number> = {
  'gitlab-ready': 0,
  'gitlab-auth-required': 1,
  'tls-error': 2,
  unprobed: 3,
  unreachable: 4,
};

async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx]!);
    }
  });
  await Promise.all(runners);
  return results;
}

export async function discoverGitLabHostCandidates(args: {
  store: GitHostInstanceStore;
  glabDiscovery: GlabDiscovery;
  client: GitLabClient;
  credentials: GitLabCredentialResolver;
  localProjects?: readonly LocalProjectDiscoveryHint[];
  probe?: boolean;
  deps?: GitHostDiscoveryDeps;
}): Promise<DiscoveredGitHostCandidate[]> {
  const env = args.deps?.env ?? process.env;
  const readSshConfigText = args.deps?.readSshConfigText ?? defaultReadSshConfigText;
  const readRemoteUrls = args.deps?.readRemoteUrls ?? defaultReadRemoteUrls;

  const sshEntries = parseSshConfigHosts(readSshConfigText() ?? '');
  const sshAliasToHost = new Map<string, string>();
  for (const entry of sshEntries) {
    if (!sshAliasToHost.has(entry.alias)) {
      sshAliasToHost.set(entry.alias, entry.hostName);
    }
  }

  const candidates = new Map<string, CandidateAccumulator>();

  // 1. Local glab CLI configuration
  for (const entry of args.glabDiscovery.listDiscoveredHosts(true)) {
    addCandidate(candidates, {
      baseUrl: entry.config.baseUrl,
      source: 'glab',
      displayName:
        entry.config.baseUrl === DEFAULT_GITLAB_BASE_URL
          ? 'GitLab'
          : (entry.config.displayName ?? entry.rawHost),
      hasCredential: Boolean(entry.inlineToken),
    });
  }

  // 2. GITLAB_HOST environment variable
  const envHost = env.GITLAB_HOST?.trim();
  if (envHost) {
    const normalizedEnvUrl = normalizeUserGitHostUrl(envHost);
    if (normalizedEnvUrl) {
      addCandidate(candidates, {
        baseUrl: normalizedEnvUrl,
        source: 'env',
        hasCredential: Boolean(env.GITLAB_TOKEN?.trim() || env.GL_TOKEN?.trim()),
      });
    }
  }

  // 3. Registered local project Git remotes
  const projects = args.localProjects ?? [];
  await runWithConcurrency(projects, 6, async (project) => {
    const remotes = await readRemoteUrls(project.rootPath);
    for (const remoteUrl of remotes) {
      const derived = deriveCandidateFromRemoteUrl(remoteUrl, sshAliasToHost);
      if (!derived) continue;
      addCandidate(candidates, {
        baseUrl: derived.baseUrl,
        source: 'local-project',
        projectName: project.name,
        ...(derived.sshAlias ? { sshHost: derived.sshAlias } : {}),
      });
      if (derived.sshAlias) {
        const acc = candidates.get(deriveGitHostInstanceId('gitlab', derived.baseUrl));
        acc?.sources.add('ssh-config');
      }
    }
  });

  // 4. SSH config aliases explicitly mentioning gitlab
  for (const entry of sshEntries) {
    if (
      entry.hostName === 'gitlab.com' ||
      entry.hostName === 'www.gitlab.com' ||
      SKIPPED_NON_GITLAB_HOSTS.has(entry.hostName)
    ) {
      continue;
    }
    if (entry.alias.includes('gitlab') || entry.hostName.includes('gitlab')) {
      addCandidate(candidates, {
        baseUrl: `https://${entry.hostName}`,
        source: 'ssh-config',
        ...(entry.alias !== entry.hostName ? { sshHost: entry.alias } : {}),
      });
    }
  }

  const storedEntries = args.store.listEntries();
  const manualIds = new Set(
    storedEntries.filter((entry) => entry.source === 'manual').map((entry) => entry.config.id)
  );
  const storedById = new Map(storedEntries.map((entry) => [entry.config.id, entry]));

  const accList = [...candidates.values()].filter((acc) => {
    // Exclude built-in gitlab.com from self-hosted discovery when it has no local project/glab/env signal
    if (acc.baseUrl === DEFAULT_GITLAB_BASE_URL && acc.sources.size === 0) return false;
    return true;
  });

  const shouldProbe = args.probe !== false;
  const resolved = await runWithConcurrency(
    accList,
    4,
    async (acc): Promise<DiscoveredGitHostCandidate> => {
      const alreadyConfigured = manualIds.has(acc.id);
      const existing = storedById.get(acc.id);
      const instanceConfig = existing?.config ?? {
        id: acc.id,
        kind: 'gitlab' as const,
        baseUrl: acc.baseUrl,
        ...(acc.sshHosts.size > 0 ? { sshHosts: [...acc.sshHosts] } : {}),
        authMode: 'auto' as const,
      };

      const resolvedCred = await args.credentials.resolve(instanceConfig).catch(() => null);
      const hasCredential =
        acc.hasCredential || Boolean(existing?.hasToken) || Boolean(resolvedCred);

      let probeStatus: DiscoveredGitHostProbeStatus = 'unprobed';
      let account: string | undefined;
      let serverVersion: string | undefined;
      let error: string | undefined;

      if (shouldProbe) {
        const probe = await args.client.testConnection({
          instance: instanceConfig,
          token: resolvedCred?.token ?? null,
        });
        serverVersion = probe.serverVersion;
        account = probe.account;
        if (probe.status === 'connected') {
          probeStatus = 'gitlab-ready';
        } else if (probe.status === 'unauthenticated') {
          probeStatus = 'gitlab-auth-required';
          error = probe.error;
        } else if (probe.error && TLS_ERROR_RE.test(probe.error)) {
          probeStatus = 'tls-error';
          error = probe.error;
        } else {
          probeStatus = 'unreachable';
          error = probe.error;
        }
      }

      return {
        id: acc.id,
        kind: 'gitlab',
        baseUrl: acc.baseUrl,
        ...(acc.displayName ? { displayName: acc.displayName } : {}),
        sshHosts: [...acc.sshHosts].sort(),
        sources: [...acc.sources],
        projectNames: [...acc.projectNames].sort(),
        hasCredential,
        probeStatus,
        ...(account ? { account } : {}),
        ...(serverVersion ? { serverVersion } : {}),
        ...(error ? { error } : {}),
        alreadyConfigured,
      };
    }
  );

  return resolved.sort((a, b) => {
    if (a.alreadyConfigured !== b.alreadyConfigured) return a.alreadyConfigured ? 1 : -1;
    const statusDelta = PROBE_ORDER[a.probeStatus] - PROBE_ORDER[b.probeStatus];
    if (statusDelta !== 0) return statusDelta;
    if (b.projectNames.length !== a.projectNames.length) {
      return b.projectNames.length - a.projectNames.length;
    }
    return a.baseUrl.localeCompare(b.baseUrl);
  });
}
