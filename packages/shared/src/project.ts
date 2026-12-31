import type { AgentConfigCliType, AgentType } from './ai';
import {
  githubRemoteRepoRef,
  isDefaultGitHubRemoteRepo,
  normalizeRemoteRepoRef,
  type GitLabRepoRef,
  type RemoteRepoRef,
} from './git-host';
import type { AgentConfigId } from './ids';

export type LocalProjectId = string & { __brand: 'LocalProjectId' };

export type WorktreeSetupShell = 'bash' | 'powershell';

export type WorktreeScriptPhase = 'setup' | 'cleanup';

export type WorktreeSetupScriptConfig = {
  scripts: Partial<Record<WorktreeSetupShell, string>>;
  timeoutMs?: number;
};

export type WorktreeCleanupScriptConfig = WorktreeSetupScriptConfig;

export const DEFAULT_WORKTREE_SETUP_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_WORKTREE_CLEANUP_TIMEOUT_MS = DEFAULT_WORKTREE_SETUP_TIMEOUT_MS;

/**
 * Maps a machine platform string (`process.platform` / `MachineMeta.os`) to the
 * worktree-setup shell that machine runs. Windows uses PowerShell; every other
 * platform (macOS, Linux, WSL) uses Bash. Shared so the UI can probe a local
 * project's machine and show only the relevant shell, and so the CLI runner and
 * the settings UI never drift on the mapping.
 */
export function resolveWorktreeSetupShellForPlatform(
  platform: string | undefined | null
): WorktreeSetupShell {
  return platform === 'win32' ? 'powershell' : 'bash';
}

export function getWorktreeSetupScriptForShell(
  config: WorktreeSetupScriptConfig,
  shell: WorktreeSetupShell
): string | null {
  const script = config.scripts[shell]?.trim();
  if (!script) {
    return null;
  }
  return script;
}

export type LocalProjectWorkingTreeState = {
  upstream?: { ahead: number; behind: number };
  clean: boolean;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  conflicted: boolean;
};

export type LocalProjectGitState =
  | { git: false }
  | {
      git: true;
      currentBranch: string | null;
      defaultBranch: string | null;
      branches: string[];
      githubRepoFullName: string | null;
      /** Provider-neutral remote repository identity (GitHub or GitLab, including self-hosted). */
      remoteRepo?: RemoteRepoRef | null;
      /** Remote host hint when a Git remote exists but matched no known Git host instance. */
      unmatchedRemoteHost?: string | null;
      workingTree?: LocalProjectWorkingTreeState;
    };

export type LocalProjectGitSummary =
  | { git: false }
  | {
      git: true;
      currentBranch: string | null;
      defaultBranch: string | null;
      githubRepoFullName: string | null;
      remoteRepo?: RemoteRepoRef | null;
      unmatchedRemoteHost?: string | null;
    };

export type LocalProjectListBranchesOptions = {
  query?: string;
  limit?: number;
  cursor?: string;
};

export type LocalProjectBranchListResult =
  | { git: false }
  | {
      git: true;
      currentBranch: string | null;
      defaultBranch: string | null;
      pinnedBranches: string[];
      branches: string[];
      truncated: boolean;
      nextCursor?: string;
      totalCount: number;
    };

export type LocalProjectHistoryProvider = {
  /** Exact launch configuration; omitted only by legacy clients. */
  agentConfigId?: AgentConfigId;
  cliType: AgentConfigCliType;
  agentType: AgentType;
};

export type LocalProjectHistoryProviderKey = string & { __brand: 'LocalProjectHistoryProviderKey' };
export type ExternalAcpHistoryImportKey = string & { __brand: 'ExternalAcpHistoryImportKey' };

export function getLocalProjectHistoryProviderKey(
  provider: LocalProjectHistoryProvider
): LocalProjectHistoryProviderKey {
  return `${provider.cliType}:${provider.agentType}` as LocalProjectHistoryProviderKey;
}

/** Catalogs are account-scoped; replay/import IDs retain their historical family key. */
export function getLocalProjectHistoryCatalogKey(
  provider: LocalProjectHistoryProvider
): LocalProjectHistoryProviderKey {
  const family = getLocalProjectHistoryProviderKey(provider);
  return (
    provider.agentConfigId ? `${family}:${provider.agentConfigId}` : family
  ) as LocalProjectHistoryProviderKey;
}

/** Unbound legacy imports may be claimed only after the selected provider lists them. */
export function matchesHistoryProviderBinding(
  agentConfigId: AgentConfigId | undefined,
  provider: LocalProjectHistoryProvider
): boolean {
  return !provider.agentConfigId || !agentConfigId || agentConfigId === provider.agentConfigId;
}

export function getExternalAcpHistoryImportKey(options: {
  machineId: string;
  localProjectId: LocalProjectId;
  provider: LocalProjectHistoryProvider;
  sourceAcpSessionId: string;
}): ExternalAcpHistoryImportKey {
  return [
    options.machineId,
    options.localProjectId,
    getLocalProjectHistoryProviderKey(options.provider),
    options.sourceAcpSessionId,
  ].join(':') as ExternalAcpHistoryImportKey;
}

export type LocalProjectHistoryCatalogItem = {
  acpSessionId: string;
  title: string;
  updatedAt?: string;
  importedSessionId?: string;
  status?: 'available' | 'imported' | 'sync_conflict';
};

export type LocalProjectHistoryCatalog = {
  lastListedAt: number;
  sessions: Record<string, LocalProjectHistoryCatalogItem>;
};

export type LocalProjectHistoryCatalogs = Partial<
  Record<LocalProjectHistoryProviderKey, LocalProjectHistoryCatalog>
>;

export type ProjectRef =
  | { kind: 'github'; repoFullName: string; branch: string; newBranch?: string }
  | { kind: 'gitlab'; remoteRepo: GitLabRepoRef; branch: string; newBranch?: string }
  | {
      kind: 'local';
      localProjectId: LocalProjectId;
      branch?: string;
      /** Explicit new branch name to create from `branch` (or default/current HEAD). */
      newBranch?: string;
      githubRepoFullName?: string;
      /** Provider-neutral remote repository identity observed for this local project. */
      remoteRepo?: RemoteRepoRef;
      /** When true, create the session in an isolated git worktree for this local project. */
      useWorktree?: boolean;
    };

export type LocalProjectMeta = {
  annotations?: import('./plugins/annotations').PluginAnnotations;
  id: LocalProjectId;
  name: string;
  rootPath: string;
  createdAtMs: number;
  lastOpenedAtMs?: number;
  history?: LocalProjectHistoryCatalogs;
  /**
   * `owner/repo` of the folder's GitHub remote, observed by the owning daemon.
   * The renderer may persist its validated prepare-add inspection on registration.
   * Absent for folders without one and from older daemons.
   */
  githubRepoFullName?: string;
  /**
   * Provider-neutral remote repository identity (GitHub or GitLab, including self-hosted),
   * observed by the owning daemon.
   */
  remoteRepo?: RemoteRepoRef;
  /** Explicit standalone membership; false for folder-only imports. Legacy rows default true. */
  standaloneVisible?: boolean;
  git?: boolean;
  defaultBranch?: string | null;
  currentBranch?: string | null;
};

/** Longest name a user may give a local project. Folder names are not cut to it. */
export const LOCAL_PROJECT_NAME_MAX_LENGTH = 100;

/** A user-typed project name on one line, or `null` when nothing is left of it. */
export function normalizeLocalProjectName(raw: string): string | null {
  const name = raw.replace(/[\s\p{Cc}]+/gu, ' ').trim();
  return name || null;
}

/** The name a project has until it is given another: its folder's. */
export function getLocalProjectFolderName(rootPath: string): string {
  const separator = rootPath.startsWith('/') ? '/' : /[\\/]/;
  return rootPath.split(separator).filter(Boolean).at(-1) ?? rootPath;
}

const DEFAULT_BASE_BRANCH = 'main';

function getTrimmedNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

export function getProjectRefBranch(project: unknown): string | undefined {
  if (!project || typeof project !== 'object') {
    return undefined;
  }
  return getTrimmedNonEmptyString((project as { branch?: unknown }).branch);
}

/**
 * Pure validator matching `git check-ref-format --branch` rules for a user-supplied
 * branch name. Rejects leading `-`, `HEAD`, `@`, `..`, `@{`, control/whitespace chars,
 * git ref metacharacters, empty or dot-prefixed/lock-suffixed path segments.
 */
export function isValidGitBranchName(raw: string): boolean {
  const name = raw.trim();
  if (!name || name !== raw) return false;
  if (name.startsWith('-') || name === 'HEAD' || name === '@') return false;
  if (name.startsWith('/') || name.endsWith('/') || name.endsWith('.')) return false;
  if (name.includes('..') || name.includes('@{') || name.includes('//')) return false;
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(name)) return false;
  const segments = name.split('/');
  for (const segment of segments) {
    if (!segment || segment.startsWith('.') || segment.endsWith('.lock')) return false;
  }
  return true;
}

/** Whether `candidate` collides with any existing local branch name (exact or ref-namespace prefix). */
export function hasGitBranchRefConflict(
  candidate: string,
  existingBranches: Iterable<string>
): boolean {
  for (const existing of existingBranches) {
    if (
      existing === candidate ||
      existing.startsWith(`${candidate}/`) ||
      candidate.startsWith(`${existing}/`)
    ) {
      return true;
    }
  }
  return false;
}

export type SessionBranchErrorKind = 'github' | 'gitlab' | 'local';

export function formatBranchNotFoundError(kind: SessionBranchErrorKind, branch: string): string {
  if (kind === 'local') {
    return `BRANCH_NOT_FOUND: Local project branch not found: ${branch}. --branch selects an existing branch; omit --branch to use the current/default branch, or pass --new-branch <name> to create a new branch.`;
  }
  const label = kind === 'gitlab' ? 'GitLab' : 'GitHub';
  return `BRANCH_NOT_FOUND: ${label} branch "${branch}" was not found on origin. --branch selects an existing base branch; push it first, omit --branch to use the repository default branch (auto-creating a session/<id> branch), or pass --new-branch <name> to create a new branch.`;
}

export function formatBranchAlreadyExistsError(
  kind: SessionBranchErrorKind,
  branch: string
): string {
  if (kind === 'local') {
    return `BRANCH_ALREADY_EXISTS: Local project branch "${branch}" already exists. Pass --branch "${branch}" to use it, or choose a different --new-branch name.`;
  }
  const label = kind === 'gitlab' ? 'GitLab' : 'GitHub';
  return `BRANCH_ALREADY_EXISTS: ${label} branch "${branch}" already exists on origin. Pass --branch "${branch}" to start from it, or choose a different --new-branch name.`;
}

export function resolveProjectGitHubRepo(project: unknown): string | undefined {
  if (!project || typeof project !== 'object') {
    return undefined;
  }
  const typedProject = project as {
    kind?: unknown;
    repoFullName?: unknown;
    githubRepoFullName?: unknown;
    remoteRepo?: unknown;
  };
  if (typedProject.kind === 'github') {
    return getTrimmedNonEmptyString(typedProject.repoFullName);
  }
  if (typedProject.kind === 'local') {
    const direct = getTrimmedNonEmptyString(typedProject.githubRepoFullName);
    if (direct) return direct;
    const remoteRepo = normalizeRemoteRepoRef(typedProject.remoteRepo);
    if (isDefaultGitHubRemoteRepo(remoteRepo)) {
      return remoteRepo.repoPath;
    }
  }
  return undefined;
}

export function resolveProjectRemoteRepo(project: unknown): RemoteRepoRef | undefined {
  if (!project || typeof project !== 'object') {
    return undefined;
  }
  const typedProject = project as {
    kind?: unknown;
    repoFullName?: unknown;
    githubRepoFullName?: unknown;
    remoteRepo?: unknown;
  };
  if (typedProject.kind === 'github') {
    const repoFullName = getTrimmedNonEmptyString(typedProject.repoFullName);
    return repoFullName ? githubRemoteRepoRef(repoFullName) : undefined;
  }
  if (typedProject.kind === 'gitlab') {
    const explicit = normalizeRemoteRepoRef(typedProject.remoteRepo);
    return explicit?.provider === 'gitlab' ? explicit : undefined;
  }
  if (typedProject.kind === 'local') {
    const explicit = normalizeRemoteRepoRef(typedProject.remoteRepo);
    if (explicit) return explicit;
    const githubRepo = getTrimmedNonEmptyString(typedProject.githubRepoFullName);
    return githubRepo ? githubRemoteRepoRef(githubRepo) : undefined;
  }
  return undefined;
}

/**
 * Whether a local-project Session runs in the project's original shared
 * directory rather than a Session-owned worktree.
 *
 * `SessionMeta.isWorktree` is accepted separately for legacy/restored local
 * worktree Sessions whose persisted `ProjectRef` predates `useWorktree`.
 */
export function isManagedRemoteProject(
  project: ProjectRef | null | undefined
): project is Extract<ProjectRef, { kind: 'github' | 'gitlab' }> {
  return project?.kind === 'github' || project?.kind === 'gitlab';
}

/** Human-readable repository path across GitHub, GitLab, local-with-remote, or legacy repoFullName. */
export function resolveProjectRepoLabel(
  project: unknown,
  legacyRepoFullName?: string | null
): string | undefined {
  const remote = resolveProjectRemoteRepo(project);
  if (remote) return remote.repoPath;
  return getTrimmedNonEmptyString(legacyRepoFullName);
}

/**
 * Reconstruct a normalized `ProjectRef` from persisted `SessionMeta` fields
 * (supporting GitHub, GitLab, local projects, and legacy `repoFullName`-only metadata).
 */
export function resolveProjectFromSessionMeta(
  meta:
    | {
        readonly project?: unknown;
        readonly repoFullName?: string | null;
        readonly baseBranch?: string | null;
        readonly branchName?: string | null;
      }
    | null
    | undefined,
  preferredBranch?: string | null,
  defaultBranch = 'main'
): ProjectRef | undefined {
  const resolvedDefaultBranch =
    getTrimmedNonEmptyString(preferredBranch) ??
    getTrimmedNonEmptyString(meta?.baseBranch) ??
    getTrimmedNonEmptyString(meta?.branchName) ??
    defaultBranch;

  const rawProject = meta?.project as
    | (
        | { kind: 'github'; repoFullName?: unknown; branch?: unknown; newBranch?: unknown }
        | { kind: 'gitlab'; remoteRepo?: unknown; branch?: unknown; newBranch?: unknown }
        | {
            kind: 'local';
            localProjectId?: unknown;
            branch?: unknown;
            newBranch?: unknown;
            githubRepoFullName?: unknown;
            remoteRepo?: unknown;
            useWorktree?: unknown;
          }
      )
    | undefined;

  if (rawProject?.kind === 'github') {
    const repoFullName = getTrimmedNonEmptyString(rawProject.repoFullName);
    if (!repoFullName) return undefined;
    const projectBranch = getTrimmedNonEmptyString(rawProject.branch) ?? resolvedDefaultBranch;
    const newBranch = getTrimmedNonEmptyString(rawProject.newBranch);
    return {
      kind: 'github',
      repoFullName,
      branch: projectBranch,
      ...(newBranch ? { newBranch } : {}),
    };
  }

  if (rawProject?.kind === 'gitlab') {
    const remoteRepo = normalizeRemoteRepoRef(rawProject.remoteRepo);
    if (!remoteRepo || remoteRepo.provider !== 'gitlab') return undefined;
    const projectBranch = getTrimmedNonEmptyString(rawProject.branch) ?? resolvedDefaultBranch;
    const newBranch = getTrimmedNonEmptyString(rawProject.newBranch);
    return {
      kind: 'gitlab',
      remoteRepo,
      branch: projectBranch,
      ...(newBranch ? { newBranch } : {}),
    };
  }

  if (rawProject?.kind === 'local') {
    const localProjectId = getTrimmedNonEmptyString(rawProject.localProjectId);
    if (!localProjectId) {
      return undefined;
    }
    const projectBranch =
      getTrimmedNonEmptyString(rawProject.branch) ?? getTrimmedNonEmptyString(preferredBranch);
    const newBranch = getTrimmedNonEmptyString(rawProject.newBranch);
    const githubRepoFullName =
      getTrimmedNonEmptyString(rawProject.githubRepoFullName) ??
      getTrimmedNonEmptyString(meta?.repoFullName);
    const remoteRepo = normalizeRemoteRepoRef(rawProject.remoteRepo);
    return {
      kind: 'local',
      localProjectId: localProjectId as LocalProjectId,
      ...(githubRepoFullName ? { githubRepoFullName } : {}),
      ...(remoteRepo ? { remoteRepo } : {}),
      ...(projectBranch ? { branch: projectBranch } : {}),
      ...(newBranch ? { newBranch } : {}),
      ...(typeof rawProject.useWorktree === 'boolean'
        ? { useWorktree: rawProject.useWorktree }
        : {}),
    };
  }

  const repoFullName = getTrimmedNonEmptyString(meta?.repoFullName);
  if (!repoFullName) return undefined;
  return { kind: 'github', repoFullName, branch: resolvedDefaultBranch };
}

export function isDirectLocalProject(project: unknown, sessionIsWorktree?: unknown): boolean {
  if (!project || typeof project !== 'object') {
    return false;
  }
  const typedProject = project as { kind?: unknown; useWorktree?: unknown };
  return (
    typedProject.kind === 'local' && typedProject.useWorktree !== true && sessionIsWorktree !== true
  );
}

export type WorktreeSessionMetaInput = {
  readonly projectRun?: {
    readonly members?: Readonly<Record<string, { readonly access?: string }>>;
  };
  readonly project?: unknown;
  readonly isWorktree?: unknown;
  readonly repoFullName?: unknown;
};

/**
 * Whether a Session runs in a Session-owned Git worktree (GitHub Session,
 * local-project worktree Session, or Project group with any worktree member)
 * rather than directly in a local checkout or plain chat directory.
 */
export function isWorktreeSessionMeta(meta: WorktreeSessionMetaInput | null | undefined): boolean {
  if (!meta) {
    return false;
  }
  if (meta.projectRun?.members) {
    return Object.values(meta.projectRun.members).some(
      (member) => member.access !== 'additional' && member.access !== 'link'
    );
  }
  if (meta.project && typeof meta.project === 'object') {
    const typedProject = meta.project as ProjectRef;
    if (isManagedRemoteProject(typedProject)) {
      return true;
    }
    if (typedProject.kind === 'local') {
      return !isDirectLocalProject(typedProject, meta.isWorktree);
    }
  }
  if (meta.isWorktree === true) {
    return true;
  }
  return getTrimmedNonEmptyString(meta.repoFullName) !== undefined;
}

export function resolveBaseBranchPreference(options: {
  preferredBranch?: unknown;
  baseBranch?: unknown;
  project?: unknown;
  fallbackBranch?: string;
}): string {
  const fallback = getTrimmedNonEmptyString(options.fallbackBranch) ?? DEFAULT_BASE_BRANCH;
  return (
    getTrimmedNonEmptyString(options.preferredBranch) ??
    getTrimmedNonEmptyString(options.baseBranch) ??
    getProjectRefBranch(options.project) ??
    fallback
  );
}
