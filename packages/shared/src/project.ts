import type { AgentConfigCliType, AgentType } from './ai';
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
      workingTree?: LocalProjectWorkingTreeState;
    };

export type LocalProjectGitSummary =
  | { git: false }
  | {
      git: true;
      currentBranch: string | null;
      defaultBranch: string | null;
      githubRepoFullName: string | null;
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
  | { kind: 'github'; repoFullName: string; branch: string }
  | {
      kind: 'local';
      localProjectId: LocalProjectId;
      branch?: string;
      githubRepoFullName?: string;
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
  /** Explicit standalone membership; false for folder-only imports. Legacy rows default true. */
  standaloneVisible?: boolean;
  git?: boolean;
  defaultBranch?: string | null;
  currentBranch?: string | null;
};

const DEFAULT_BASE_BRANCH = 'main';

function getTrimmedBranch(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function getTrimmedRepoFullName(value: unknown): string | undefined {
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
  return getTrimmedBranch((project as { branch?: unknown }).branch);
}

export function resolveProjectGitHubRepo(project: unknown): string | undefined {
  if (!project || typeof project !== 'object') {
    return undefined;
  }
  const typedProject = project as {
    kind?: unknown;
    repoFullName?: unknown;
    githubRepoFullName?: unknown;
  };
  if (typedProject.kind === 'github') {
    return getTrimmedRepoFullName(typedProject.repoFullName);
  }
  if (typedProject.kind === 'local') {
    return getTrimmedRepoFullName(typedProject.githubRepoFullName);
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
    const typedProject = meta.project as { kind?: unknown };
    if (typedProject.kind === 'github') {
      return true;
    }
    if (typedProject.kind === 'local') {
      return !isDirectLocalProject(typedProject, meta.isWorktree);
    }
  }
  if (meta.isWorktree === true) {
    return true;
  }
  return getTrimmedRepoFullName(meta.repoFullName) !== undefined;
}

export function resolveBaseBranchPreference(options: {
  preferredBranch?: unknown;
  baseBranch?: unknown;
  project?: unknown;
  fallbackBranch?: string;
}): string {
  const fallback = getTrimmedBranch(options.fallbackBranch) ?? DEFAULT_BASE_BRANCH;
  return (
    getTrimmedBranch(options.preferredBranch) ??
    getTrimmedBranch(options.baseBranch) ??
    getProjectRefBranch(options.project) ??
    fallback
  );
}
