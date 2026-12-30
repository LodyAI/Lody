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
import { mapWithConcurrency } from '@/lib/bounded-concurrency';
import { toShared } from '@/platform/process-options';
import type { GitLabInstanceConfig } from './gitlab-protocol';
import type { GitLabTransport } from './gitlab-transport';
import { resolveEnvGitLabToken, type GitHostStore } from './host-store';

const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const DEFAULT_DISCOVERY_BUDGET_MS = 15_000;

const SKIPPED_NON_GITLAB_HOSTS = new Set([
  'github.com',
  'bitbucket.org',
  'source.developers.google.com',
  'gitee.com',
  'codeberg.org',
  'gitea.com',
  'git.sr.ht',
]);

const SKIPPED_NON_GITLAB_SUFFIXES = ['codeup.aliyun.com', 'coding.net', 'dev.azure.com'] as const;

export function isSkippedNonGitLabHost(hostname: string): boolean {
  const bare = hostname
    .trim()
    .toLowerCase()
    .replace(/^www\./, '');
  if (!bare) return false;
  if (SKIPPED_NON_GITLAB_HOSTS.has(bare)) return true;
  return SKIPPED_NON_GITLAB_SUFFIXES.some(
    (suffix) => bare === suffix || bare.endsWith(`.${suffix}`)
  );
}

const SOURCE_CONFIDENCE: Record<DiscoveredGitHostSource, 'explicit' | 'inferred'> = {
  glab: 'explicit',
  env: 'explicit',
  'local-project': 'inferred',
  'ssh-config': 'inferred',
};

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
  probeTimeoutMs?: number;
  totalTimeoutMs?: number;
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
      if (cleaned && !/[*?]/.test(cleaned)) currentHostName = cleaned;
    }
  }
  flush();
  return entries;
}

function defaultReadSshConfigText(): string | null {
  try {
    return fs.readFileSync(path.join(os.homedir(), '.ssh', 'config'), 'utf8');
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

type ParsedRemoteCandidate =
  | { kind: 'explicit'; baseUrl: string }
  | {
      kind: 'ssh';
      host: string;
      hostname: string;
      mappedHost?: string;
      effectiveHost: string;
      sshAlias?: string;
    };

function deriveCandidateFromRemoteUrl(
  remoteUrl: string,
  sshAliasToHost: ReadonlyMap<string, string>
): ParsedRemoteCandidate | null {
  const parsed = parseGitRemoteUrl(remoteUrl);
  if (!parsed) return null;

  const hostname = parsed.hostname.toLowerCase();
  if (isSkippedNonGitLabHost(hostname)) return null;

  if (parsed.scheme === 'http' || parsed.scheme === 'https') {
    const origin = `${parsed.scheme}://${parsed.host}`;
    const segments = parsed.path.split('/').filter(Boolean);
    if (segments.length >= 3 && segments[0]?.toLowerCase() === 'gitlab') {
      const base = normalizeGitHostBaseUrl(`${origin}/${segments[0]}`);
      if (base) return { kind: 'explicit', baseUrl: base };
    }
    const base = normalizeGitHostBaseUrl(origin);
    return base ? { kind: 'explicit', baseUrl: base } : null;
  }

  const mappedHost = sshAliasToHost.get(hostname);
  const effectiveHost = mappedHost ?? hostname;
  if (isSkippedNonGitLabHost(effectiveHost)) return null;
  return {
    kind: 'ssh',
    host: parsed.host.toLowerCase(),
    hostname,
    ...(mappedHost ? { mappedHost } : {}),
    effectiveHost,
    ...(mappedHost && mappedHost !== hostname ? { sshAlias: hostname } : {}),
  };
}

type SshMatchTarget = {
  baseUrl: string;
  baseHostname: string;
  sshHosts: ReadonlySet<string>;
};

function extractBaseHostname(baseUrl: string): string | null {
  try {
    return new URL(baseUrl).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

function toSshMatchTarget(baseUrl: string, sshHosts?: readonly string[]): SshMatchTarget | null {
  const baseHostname = extractBaseHostname(baseUrl);
  if (!baseHostname) return null;
  return {
    baseUrl,
    baseHostname,
    sshHosts: new Set((sshHosts ?? []).map((entry) => entry.trim().toLowerCase()).filter(Boolean)),
  };
}

function matchesSshTarget(
  target: SshMatchTarget,
  query: { host?: string; hostname: string; mappedHost?: string }
): boolean {
  if (query.hostname === target.baseHostname) return true;
  if (query.mappedHost && query.mappedHost === target.baseHostname) return true;
  if (query.host && target.sshHosts.has(query.host)) return true;
  if (target.sshHosts.has(query.hostname)) return true;
  if (query.mappedHost && target.sshHosts.has(query.mappedHost)) return true;
  return false;
}

function collectMatchingBaseUrls(
  targets: readonly SshMatchTarget[],
  query: { host?: string; hostname: string; mappedHost?: string }
): string[] {
  const matched: string[] = [];
  const seen = new Set<string>();
  for (const target of targets) {
    if (!seen.has(target.baseUrl) && matchesSshTarget(target, query)) {
      seen.add(target.baseUrl);
      matched.push(target.baseUrl);
    }
  }
  return matched;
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
    sources: readonly DiscoveredGitHostSource[];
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
  for (const source of args.sources) acc.sources.add(source);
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

export async function discoverGitLabHostCandidates(args: {
  store: GitHostStore;
  transport: GitLabTransport;
  localProjects?: readonly LocalProjectDiscoveryHint[];
  probe?: boolean;
  signal?: AbortSignal;
  deps?: GitHostDiscoveryDeps;
}): Promise<DiscoveredGitHostCandidate[]> {
  const env = args.deps?.env ?? process.env;
  const readSshConfigText = args.deps?.readSshConfigText ?? defaultReadSshConfigText;
  const readRemoteUrls = args.deps?.readRemoteUrls ?? defaultReadRemoteUrls;
  const probeTimeoutMs = args.deps?.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const totalTimeoutMs = args.deps?.totalTimeoutMs ?? DEFAULT_DISCOVERY_BUDGET_MS;

  const sshEntries = parseSshConfigHosts(readSshConfigText() ?? '');
  const sshAliasToHost = new Map<string, string>();
  for (const entry of sshEntries) {
    if (!sshAliasToHost.has(entry.alias)) sshAliasToHost.set(entry.alias, entry.hostName);
  }

  const candidates = new Map<string, CandidateAccumulator>();

  for (const entry of args.store.listGlabHosts(true)) {
    addCandidate(candidates, {
      baseUrl: entry.config.baseUrl,
      sources: ['glab'],
      displayName:
        entry.config.baseUrl === DEFAULT_GITLAB_BASE_URL
          ? 'GitLab'
          : (entry.config.displayName ?? entry.rawHost),
      hasCredential: Boolean(entry.inlineToken),
    });
  }

  const envHost = env.GITLAB_HOST?.trim();
  if (envHost) {
    const normalizedEnvUrl = normalizeUserGitHostUrl(envHost);
    if (normalizedEnvUrl) {
      addCandidate(candidates, {
        baseUrl: normalizedEnvUrl,
        sources: ['env'],
        hasCredential: Boolean(resolveEnvGitLabToken({ baseUrl: normalizedEnvUrl }, env)),
      });
    }
  }

  const pendingSshRemotes: Array<{
    projectName: string;
    remote: Extract<ParsedRemoteCandidate, { kind: 'ssh' }>;
  }> = [];

  await mapWithConcurrency(args.localProjects ?? [], 6, async (project) => {
    const remotes = await readRemoteUrls(project.rootPath);
    for (const remoteUrl of remotes) {
      const derived = deriveCandidateFromRemoteUrl(remoteUrl, sshAliasToHost);
      if (!derived) continue;
      if (derived.kind === 'explicit') {
        addCandidate(candidates, {
          baseUrl: derived.baseUrl,
          sources: ['local-project'],
          projectName: project.name,
        });
      } else {
        pendingSshRemotes.push({ projectName: project.name, remote: derived });
      }
    }
  });

  const storedEntries = args.store.listEntries();
  const manualTargets = storedEntries
    .filter((entry) => entry.source === 'manual')
    .map((entry) => toSshMatchTarget(entry.config.baseUrl, entry.config.sshHosts))
    .filter((target): target is SshMatchTarget => target !== null);
  const secondaryTargets: SshMatchTarget[] = [];
  for (const entry of storedEntries) {
    if (entry.source === 'manual') continue;
    const target = toSshMatchTarget(entry.config.baseUrl, entry.config.sshHosts);
    if (target) secondaryTargets.push(target);
  }
  for (const acc of candidates.values()) {
    const target = toSshMatchTarget(acc.baseUrl, [...acc.sshHosts]);
    if (target) secondaryTargets.push(target);
  }

  const resolveSshBaseUrls = (query: {
    host?: string;
    hostname: string;
    mappedHost?: string;
    fallbackHost: string;
  }): string[] => {
    const manualMatches = collectMatchingBaseUrls(manualTargets, query);
    if (manualMatches.length > 0) return manualMatches;
    const secondaryMatches = collectMatchingBaseUrls(secondaryTargets, query);
    if (secondaryMatches.length > 0) return secondaryMatches;
    const fallback = normalizeGitHostBaseUrl(`https://${query.fallbackHost}`);
    return fallback ? [fallback] : [];
  };

  for (const { projectName, remote } of pendingSshRemotes) {
    const baseUrls = resolveSshBaseUrls({
      host: remote.host,
      hostname: remote.hostname,
      mappedHost: remote.mappedHost,
      fallbackHost: remote.effectiveHost,
    });
    const candidateSshHost = remote.sshAlias ?? remote.hostname;
    for (const baseUrl of baseUrls) {
      const baseHostname = extractBaseHostname(baseUrl);
      const sshHost =
        baseHostname && candidateSshHost !== baseHostname ? candidateSshHost : undefined;
      addCandidate(candidates, {
        baseUrl,
        sources: remote.sshAlias ? ['local-project', 'ssh-config'] : ['local-project'],
        projectName,
        ...(sshHost ? { sshHost } : {}),
      });
    }
  }

  for (const entry of sshEntries) {
    if (
      entry.hostName === 'gitlab.com' ||
      entry.hostName === 'www.gitlab.com' ||
      isSkippedNonGitLabHost(entry.hostName)
    ) {
      continue;
    }
    if (entry.alias.includes('gitlab') || entry.hostName.includes('gitlab')) {
      const baseUrls = resolveSshBaseUrls({
        hostname: entry.alias,
        mappedHost: entry.hostName,
        fallbackHost: entry.hostName,
      });
      for (const baseUrl of baseUrls) {
        const baseHostname = extractBaseHostname(baseUrl);
        const sshHost = baseHostname && entry.alias !== baseHostname ? entry.alias : undefined;
        addCandidate(candidates, {
          baseUrl,
          sources: ['ssh-config'],
          ...(sshHost ? { sshHost } : {}),
        });
      }
    }
  }

  const manualIds = new Set(
    storedEntries.filter((entry) => entry.source === 'manual').map((entry) => entry.config.id)
  );
  const storedById = new Map(storedEntries.map((entry) => [entry.config.id, entry]));

  const shouldProbe = args.probe !== false;
  const budgetSignal = args.signal
    ? AbortSignal.any([args.signal, AbortSignal.timeout(totalTimeoutMs)])
    : AbortSignal.timeout(totalTimeoutMs);

  const resolved = await mapWithConcurrency(
    [...candidates.values()],
    4,
    async (acc): Promise<DiscoveredGitHostCandidate | null> => {
      const alreadyConfigured = manualIds.has(acc.id);
      const existing = storedById.get(acc.id);
      const instanceConfig: GitLabInstanceConfig =
        existing?.config.kind === 'gitlab'
          ? (existing.config as GitLabInstanceConfig)
          : {
              id: acc.id,
              kind: 'gitlab',
              baseUrl: acc.baseUrl,
              ...(acc.sshHosts.size > 0 ? { sshHosts: [...acc.sshHosts] } : {}),
              authMode: 'auto',
            };

      const rawToken = await args.store.resolveRawToken(instanceConfig).catch(() => null);
      const hasCredential = acc.hasCredential || Boolean(existing?.hasToken) || Boolean(rawToken);

      let probeStatus: DiscoveredGitHostProbeStatus = 'unprobed';
      let account: string | undefined;
      let serverVersion: string | undefined;
      let error: string | undefined;

      if (shouldProbe && !budgetSignal.aborted) {
        const probe = await args.transport.testConnection({
          instance: instanceConfig,
          token: rawToken?.token ?? null,
          timeoutMs: probeTimeoutMs,
          signal: budgetSignal,
        });
        if ('serverVersion' in probe) serverVersion = probe.serverVersion;
        if (probe.status === 'connected') {
          probeStatus = 'gitlab-ready';
          account = probe.account;
        } else if (probe.status === 'unauthenticated') {
          probeStatus = 'gitlab-auth-required';
          error = probe.error;
        } else {
          switch (probe.reason) {
            case 'not-gitlab': {
              // Drop unconfigured inferred remotes whose HTTP probe confirms a non-GitLab server.
              const isExplicitSource =
                Boolean(existing) ||
                [...acc.sources].some((source) => SOURCE_CONFIDENCE[source] === 'explicit');
              if (!isExplicitSource) return null;
              probeStatus = 'unreachable';
              error = probe.error;
              break;
            }
            case 'tls-error':
              probeStatus = 'tls-error';
              error = probe.error;
              break;
            case 'network-or-http':
              probeStatus = 'unreachable';
              error = probe.error;
              break;
          }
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

  return resolved
    .filter((item): item is DiscoveredGitHostCandidate => item !== null)
    .sort((a, b) => {
      if (a.alreadyConfigured !== b.alreadyConfigured) return a.alreadyConfigured ? 1 : -1;
      const statusDelta = PROBE_ORDER[a.probeStatus] - PROBE_ORDER[b.probeStatus];
      if (statusDelta !== 0) return statusDelta;
      if (b.projectNames.length !== a.projectNames.length) {
        return b.projectNames.length - a.projectNames.length;
      }
      return a.baseUrl.localeCompare(b.baseUrl);
    });
}
