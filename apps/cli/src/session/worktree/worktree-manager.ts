import { Context, Effect, Exit } from 'effect';
import { squashFileLockFailure } from '@lody/shared/node/file-lock';
import { GITHUB_CREDENTIAL_ENV_KEYS } from '@/lib/gh-token-env';
import {
  RepoId,
  SessionId,
  formatBranchAlreadyExistsError,
  formatBranchNotFoundError,
  isSafeProjectPath,
  isValidGitBranchName,
  type SessionBranchErrorKind,
} from '@lody/shared';
import {
  localProjectsLegacy,
  type LocalProjectWorktreeBase,
} from '@lody/shared/node/local-project';
import * as fs from 'fs';
import * as path from 'path';
import { Logger } from '@/utils/logger';
import { fileLocksLegacy } from '@/utils/file-lock';
import {
  FileLocks,
  LockIoError,
  LockOwnershipLost,
  LockReentrant,
  LockReleaseFailed,
  LockTimeout,
} from '@lody/shared/node/file-lock';
import { redactUrlAuth } from '@/utils/github';
import { getCredentialHelperPath } from '@/lib/git-credential-helper-script';
import { formatErrorMessage } from '@/utils/format-error';

import { CommandTimedOut } from '@lody/shared/node/process';
import type { NodeProcessApi } from '@lody/shared/node/process';
import { ensureLodyDataDir, getLodyDataDir } from '@lody/shared/node/installation-profile';
import { appendGitConfigEnvOverlay } from '@/lib/git/git-config-env';
import {
  BEST_EFFORT_FETCH_TIMEOUT_MS,
  WorktreeGitCommandFailed,
  WorktreeGitExecutionFailed,
} from './git-execution';
import { WorktreeObservations, worktreeObservationLayer } from './worktree-observations';
import {
  LocalWorktreePreparation,
  LocalWorktreeSourceInvalid,
  LocalWorktreeScratchReleaseFailed,
  localWorktreePreparationLayer,
} from './local-worktree-preparation';
import { LodyDataDirUnavailableError } from '@lody/shared/node/installation-profile';
import { worktreeGitLegacy, rethrowWorktreeGitInfrastructureFailure } from './git-execution-legacy';
import {
  getAllocatedSessionBranchName,
  isAllocatedSessionBranchName,
  resolveAvailableBranchName,
} from './branch-name-allocation';
import {
  reclaimWorktree,
  recoverInterruptedReclaim,
  type ReclaimOutcome,
  type ReclaimOwner,
} from './worktree-reclaim';

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const LODY_LOCAL_BRANCH_PREFIX = 'lody/';
const COMMON_BASE_BRANCH_NAMES = new Set([
  'main',
  'master',
  'dev',
  'develop',
  'development',
  'trunk',
  'release',
  'staging',
  'stage',
  'prod',
  'production',
]);

function assertSafeSessionId(sessionId: SessionId): void {
  if (!SAFE_SESSION_ID_RE.test(sessionId)) {
    throw new Error(
      `Invalid sessionId ${JSON.stringify(sessionId)}: expected /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/`
    );
  }
}

function toGitPath(value: string): string {
  return value.replace(/\\/g, '/');
}

function realpathIfExists(value: string): string {
  try {
    if (typeof fs.realpathSync.native === 'function') {
      return fs.realpathSync.native(value);
    }
    return fs.realpathSync(value);
  } catch {
    return value;
  }
}

/**
 * Storage layout (native):
 * - Host: <active installation data root>/repos/<repoId>/
 *   - bare.git/ (bare clone of the repository)
 *   - worktrees/<sessionId>/ (worktree directory for each session)
 *   - cache/{npm,pnpm,pip,...}/ (optional package manager caches)
 */

export type WorktreeCreateTarget =
  | {
      readonly kind: 'restore';
      readonly branchName: string;
      readonly fallbackBaseBranch?: string;
      readonly exactStartPoint?: string;
    }
  | { readonly kind: 'fork'; readonly exactStartPoint: string }
  | { readonly kind: 'fresh'; readonly baseBranch?: string; readonly newBranchName?: string };

export interface CreateWorktreeOptions {
  readonly target?: WorktreeCreateTarget;
  readonly auth?: WorktreeGitAuth | GitCredentialBrokerAuth;
  readonly signal?: AbortSignal;
}

export interface WorktreeInfo {
  sessionId: SessionId;
  hostPath: string;
  branch: string;
  headSha: string | null;
  isClean: boolean;
}

export type WorktreeInspection =
  | { state: 'missing'; path: string }
  | { state: 'clean' | 'dirty'; path: string; info: WorktreeInfo }
  | { state: 'failed'; path: string; message: string };

export interface ArchivedWorktreeResult {
  branchName: string | null;
  backupCommitCreated: boolean;
}

export type WorktreeManagerSource =
  | { kind: 'github'; repoUrl?: string }
  | { kind: 'gitlab'; repoUrl?: string }
  | { kind: 'local-shared'; sourceGitDir?: string; originalRootPath: string };

export interface WorktreeManagerConfig {
  /** Frozen Project layout; repository storage and locking still belong to repoId. */
  projectMember?: { root: string; dir: string };

  repoId: RepoId;
  source?: WorktreeManagerSource;
  repoUrl?: string;
  logger: Logger;
  /** OS process seam of the process layer; tests substitute a fake. */
  nodeProcess?: NodeProcessApi;
}

type RepoFetchMode = 'skip' | 'best-effort' | 'required';

/**
 * Broker coordinates for authenticated host-side git, supplied by the caller.
 *
 * INVARIANT: host git must never resolve the credential broker from ambient
 * `process.env`. Every workspace runtime in a fleet process owns its own
 * `GitCredentialBroker` bound to its own workspace-scoped `GitHubTokenManager`,
 * and they all write the same process-global `LODY_GIT_CRED_BROKER_*` variables,
 * so the ambient value belongs to whichever workspace started or recovered its
 * broker last. A session in workspace A would then authenticate through
 * workspace B's token manager and get `repo_not_linked` for a repo A has linked.
 *
 * This must stay a per-call argument rather than manager state: `getWorktreeManager`
 * caches by `repoId` alone, so two workspaces sharing a repo share one instance.
 */
export type GitCredentialBrokerAuth = {
  /** Host-derived ownership; absent is not permission to inherit machine tokens. */
  allowLocalAuth?: boolean;
  workspaceId: string;
  url: string;
  token: string;
  contextToken: string;
  stateFilePath?: string;
  /** Prepared per-call routing, never shared on the cached WorktreeManager. */
  transportEnv: Record<string, string>;
};

const buildBrokerAuthEnv = (auth: GitCredentialBrokerAuth | undefined): NodeJS.ProcessEnv =>
  auth
    ? {
        ...auth.transportEnv,
        ...(!auth.allowLocalAuth
          ? Object.fromEntries(
              [
                ...GITHUB_CREDENTIAL_ENV_KEYS,
                ...Object.keys(process.env).filter((key) =>
                  GITHUB_CREDENTIAL_ENV_KEYS.includes(key.toUpperCase())
                ),
              ].map((key) => [key, undefined])
            )
          : {}),
        LODY_GIT_CRED_BROKER_URL: auth.url,
        LODY_GIT_CRED_BROKER_TOKEN: auth.token,
        LODY_GIT_CRED_CONTEXT_TOKEN: auth.contextToken,
        LODY_GIT_CRED_CONTEXT_FILE: undefined,
        LODY_GIT_CRED_BROKER_STATE_FILE: auth.stateFilePath,
        LODY_GIT_OPERATION: 'read',
      }
    : {
        LODY_GIT_CRED_BROKER_URL: undefined,
        LODY_GIT_CRED_BROKER_TOKEN: undefined,
        LODY_GIT_CRED_CONTEXT_TOKEN: undefined,
        LODY_GIT_CRED_CONTEXT_FILE: undefined,
        LODY_GIT_CRED_BROKER_STATE_FILE: undefined,
      };

export type WorktreeGitAuth =
  | { kind: 'github-broker'; broker: GitCredentialBrokerAuth }
  | { kind: 'gitlab-config'; configEntries: ReadonlyArray<readonly [string, string]> };

function normalizeWorktreeGitAuth(
  auth: WorktreeGitAuth | GitCredentialBrokerAuth | undefined
): WorktreeGitAuth | undefined {
  if (!auth) return undefined;
  if ('kind' in auth) return auth;
  return { kind: 'github-broker', broker: auth };
}

const buildGitAuthEnv = (auth: WorktreeGitAuth | undefined): NodeJS.ProcessEnv => {
  if (!auth) return buildBrokerAuthEnv(undefined);
  if (auth.kind === 'github-broker') return buildBrokerAuthEnv(auth.broker);
  return {
    ...buildBrokerAuthEnv(undefined),
    GIT_TERMINAL_PROMPT: '0',
    ...appendGitConfigEnvOverlay(process.env, auth.configEntries),
  };
};

export type RemoveWorktreeOptions = {
  baseBranchName?: string;
  /** Keep the session branch; only the worktree directory goes away. */
  preserveBranch?: boolean;
};

const DEFAULT_ARCHIVE_BACKUP_AUTHOR_NAME = 'Lody Archive';
const DEFAULT_ARCHIVE_BACKUP_AUTHOR_EMAIL = 'archive@lody.ai';

/**
 * Per-repo file lock for git operations (cross-process safe)
 */
async function withRepoLock<T>(repoId: RepoId, fn: () => Promise<T>): Promise<T> {
  return fileLocksLegacy.withLock(`worktree-${repoId}`, fn, {
    timeout: 120000, // 120 seconds timeout for git operations (clone can be slow)
  });
}

const maskGitUrl = (raw?: string): string | undefined => {
  if (!raw) return raw;
  try {
    return redactUrlAuth(raw);
  } catch {
    return raw;
  }
};

const isSshGitUrl = (raw?: string): boolean =>
  !!raw && (/^git@/i.test(raw) || /^ssh:\/\//i.test(raw));

// Keep host normalization aligned with the credential helper to avoid "detected as GitHub
// here but skipped by helper" mismatches (e.g. www.github.com).
const normalizeGitHubHost = (rawHost: string): string => {
  const normalized = rawHost.trim().toLowerCase();
  if (normalized === 'www.github.com') return 'github.com';
  return normalized;
};

// Parse GitHub HTTPS remote and derive a stable owner/repo for broker lookup.
// This is only used for diagnostics; it intentionally ignores query/fragment pieces.
const parseGitHubHttpsRemote = (
  rawUrl?: string
): { host: string; normalizedHost: string; repoFullName: string } | null => {
  if (!rawUrl) return null;
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== 'https:') return null;

    const host = url.hostname.toLowerCase();
    const normalizedHost = normalizeGitHubHost(host);
    if (normalizedHost !== 'github.com') return null;

    const cleanedPath = url.pathname
      .replace(/^\/+/, '')
      .replace(/\/+$/, '')
      .replace(/\.git$/i, '');
    const parts = cleanedPath.split('/').filter(Boolean);
    if (parts.length < 2) return null;
    const owner = parts[0];
    const repo = parts[1];
    if (!owner || !repo) return null;
    return { host, normalizedHost, repoFullName: `${owner}/${repo}` };
  } catch {
    return null;
  }
};

// Detect git's "prompt disabled" failure mode, which is what we want to diagnose.
// We keep this loose to catch variations across git versions.
const isTerminalPromptsDisabledErrorMessage = (message: string): boolean => {
  const normalized = message.toLowerCase();
  return (
    normalized.includes('terminal prompts disabled') ||
    normalized.includes("could not read username for 'https://") ||
    normalized.includes('could not read username for "https://')
  );
};

const WORKTREE_FETCH_RETRY_DELAYS_MS = [1_000, 3_000] as const;

const NON_TRANSIENT_FETCH_ERROR_RE =
  /terminal prompts disabled|could not read username|authentication failed|permission denied|access denied|invalid username or token|bad credentials|repository not found|does not appear to be a git repository|couldn't find remote ref|ssl certificate problem|certificate verify failed|self-signed certificate|unable to get local issuer certificate|\bcurl (?:51|60|77)\b|\b(?:http(?:\/[0-9.]+)?|returned error:)\s*4\d\d\b/i;

const TRANSIENT_FETCH_TRANSPORT_ERROR_RE =
  /\bcurl (?:16|18|52|55|56|92)\b|transfer closed with outstanding read data remaining|expected flush after ref listing|\bearly eof\b|connection reset by peer|unexpected eof while reading/i;

const isTransientFetchTransportError = (error: unknown): boolean => {
  if (!(error instanceof WorktreeGitCommandFailed) || error.signal !== null) {
    return false;
  }
  const detail = `${error.stderr}\n${error.message}`;
  if (NON_TRANSIENT_FETCH_ERROR_RE.test(detail)) {
    return false;
  }
  return TRANSIENT_FETCH_TRANSPORT_ERROR_RE.test(detail);
};

const abortErrorFor = (signal: AbortSignal): unknown =>
  signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');

const sleepWithSignal = (ms: number, signal?: AbortSignal): Promise<void> => {
  if (signal?.aborted) {
    return Promise.reject(abortErrorFor(signal));
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortErrorFor(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
};

// Clear inherited helpers before installing Lody's helper. Without the empty
// helper entry, git can fall through to host helpers such as osxkeychain, which
// may block indefinitely in non-interactive clone/fetch paths.
export const buildGitHubCredentialConfigArgs = (helperValue: string): string[] => [
  '-c',
  'credential.https://github.com.helper=',
  '-c',
  `credential.https://github.com.helper=${helperValue}`,
  '-c',
  'credential.https://github.com.useHttpPath=true',
];

type HelperDebugEntry = {
  ts?: string;
  pid?: number;
  event?: string;
  data?: Record<string, unknown>;
};

const parseHelperDebugEntry = (value: unknown): HelperDebugEntry | null => {
  if (!value || typeof value !== 'object') return null;
  const obj = value as Record<string, unknown>;
  const data = obj.data;
  return {
    ts: typeof obj.ts === 'string' ? obj.ts : undefined,
    pid: typeof obj.pid === 'number' ? obj.pid : undefined,
    event: typeof obj.event === 'string' ? obj.event : undefined,
    data: data && typeof data === 'object' ? (data as Record<string, unknown>) : undefined,
  };
};

// We only read the last helper debug entry to keep logs small while still giving
// a clear reason (e.g. missing env, unsupported host, fetch_error).
const readLastJsonLine = (filePath: string): HelperDebugEntry | null => {
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    const lines = content.split(/\r?\n/).filter((line) => line.trim().length > 0);
    const last = lines[lines.length - 1];
    if (!last) return null;
    return parseHelperDebugEntry(JSON.parse(last) as unknown);
  } catch {
    return null;
  }
};

/**
 * WorktreeManager handles git worktree operations for a single repository.
 * Each fresh session gets its own worktree directory and a newly allocated branch.
 * Existing branches are reattached only for an explicit same-session restore.
 */
export class WorktreeManager {
  private readonly repoId: RepoId;
  private source: WorktreeManagerSource;
  private repoUrl?: string;
  private readonly logger: Logger;
  private readonly nodeProcess?: NodeProcessApi;

  /** Base directory on host: <active installation data root>/repos */
  private readonly baseDir: string;
  /** Repo directory on host: <active installation data root>/repos/<repoId> */
  private readonly repoDir: string;
  /** Bare git directory: <active installation data root>/repos/<repoId>/bare.git */
  private readonly bareGitDir: string;
  /** Worktrees directory: <active installation data root>/repos/<repoId>/worktrees */
  private readonly worktreesDir: string;
  private readonly worktreeSubdirectory: string;
  /** Cache directory: <active installation data root>/repos/<repoId>/cache */
  private readonly cacheDir: string;

  constructor(config: WorktreeManagerConfig) {
    this.repoId = config.repoId;
    this.source = config.source ?? { kind: 'github', repoUrl: config.repoUrl };
    this.repoUrl = this.source.kind === 'local-shared' ? undefined : this.source.repoUrl;
    this.logger = config.logger;
    this.nodeProcess = config.nodeProcess;

    this.baseDir = path.join(getLodyDataDir(), 'repos');
    this.repoDir = path.join(this.baseDir, this.repoId);
    this.bareGitDir = path.join(this.repoDir, 'bare.git');
    const placement = config.projectMember;
    if (
      placement &&
      (!placement.root.startsWith('project-') ||
        !isSafeProjectPath(placement.root) ||
        placement.root.includes('/') ||
        !isSafeProjectPath(placement.dir) ||
        placement.dir.includes('/'))
    ) {
      throw new Error('Invalid Project worktree placement');
    }
    this.worktreesDir = path.join(
      placement ? path.join(this.baseDir, placement.root) : this.repoDir,
      'worktrees'
    );
    this.worktreeSubdirectory = placement?.dir ?? '';
    this.cacheDir = path.join(this.repoDir, 'cache');
  }

  updateRepoUrl(repoUrl?: string): void {
    if (!repoUrl) return;
    this.updateSource({
      kind: this.source.kind === 'gitlab' ? 'gitlab' : 'github',
      repoUrl,
    });
  }

  updateSource(source?: WorktreeManagerSource): void {
    if (!source) return;
    this.source = source;
    if (source.kind === 'local-shared') {
      this.repoUrl = undefined;
      this.logger.debug(`[${this.repoId}] Updated local shared source: ${source.originalRootPath}`);
      return;
    }
    const repoUrl = source.repoUrl;
    if (!repoUrl) return;
    if (this.repoUrl === repoUrl) return;
    this.repoUrl = repoUrl;
    this.logger.debug(`[${this.repoId}] Updated repo url: ${maskGitUrl(repoUrl)}`);
    if (isSshGitUrl(repoUrl)) {
      this.logger.debug(
        `[${this.repoId}] Repo URL uses SSH; credential.helper provides HTTPS credentials only (ensure SSH keys/agent are available)`
      );
    }
  }

  private runGit(
    args: string[],
    cwd: string,
    env?: NodeJS.ProcessEnv,
    timeout?: number,
    input?: string,
    signal?: AbortSignal
  ): Promise<string> {
    return worktreeGitLegacy.run(
      { args, cwd, env, timeout, ...(input !== undefined ? { input } : {}) },
      {
        logger: this.logger,
        logPrefix: `[${this.repoId}]`,
        nodeProcess: this.nodeProcess,
        ...(signal !== undefined ? { signal } : {}),
      }
    );
  }

  private isLocalSharedSource(): boolean {
    return this.source.kind === 'local-shared';
  }

  private getGitAdminCwd(): string {
    return this.source.kind === 'local-shared' ? this.source.originalRootPath : this.bareGitDir;
  }

  private ensureLocalSharedRepoLocked(): Promise<void> {
    if (this.source.kind !== 'local-shared') return Promise.resolve();
    const source = {
      repoId: this.repoId,
      dataDir: getLodyDataDir(),
      repoDir: this.repoDir,
      worktreesDir: this.worktreesDir,
      cacheDir: this.cacheDir,
      originalRootPath: this.source.originalRootPath,
      sourceGitDir: this.source.sourceGitDir,
    };
    return this.runWorktreeLegacy(
      Effect.flatMap(LocalWorktreePreparation, (preparation) =>
        preparation.prepareLocked(source)
      ).pipe(
        Effect.provide(
          localWorktreePreparationLayer({
            logger: this.logger,
            logPrefix: `[${this.repoId}]`,
            nodeProcess: this.nodeProcess,
          })
        )
      )
    );
  }

  // When git fails with "terminal prompts disabled" during host-side clone/fetch,
  // it usually means the helper/broker chain did not return credentials.
  // We emit a structured warning with:
  // - broker reachability/status (204 => no token)
  // - helper probe results + last debug entry
  // This keeps failures debuggable without logging sensitive tokens.
  private async diagnoseGitHubGitAuthFailure(options: {
    operation: string;
    errorMessage: string;
    brokerAuth?: GitCredentialBrokerAuth;
  }): Promise<void> {
    if (!isTerminalPromptsDisabledErrorMessage(options.errorMessage)) {
      return;
    }

    const remote = parseGitHubHttpsRemote(this.repoUrl);
    const helperPath = options.brokerAuth?.stateFilePath
      ? getCredentialHelperPath(options.brokerAuth.stateFilePath)
      : undefined;
    // Probe the SAME broker the failing git command used. Reading process.env here
    // would probe whichever workspace wrote the global pointer last, which is exactly
    // the misrouting this argument exists to prevent — the resulting `repo_not_linked`
    // then looks like the caller's workspace lacks the link when it does not.
    const brokerUrl = options.brokerAuth?.url;
    const brokerToken = options.brokerAuth?.token;

    // Write helper debug JSONL under the repo mount so it persists and is easy to retrieve.
    const debugFile = path.join(this.repoDir, `git-cred-helper-${Date.now()}-${process.pid}.jsonl`);

    const diagnostics: Record<string, unknown> = {
      repoId: this.repoId,
      operation: options.operation,
      // Names the workspace whose broker/token manager was actually used, so a
      // multi-workspace misroute is visible in the log instead of inferred.
      brokerWorkspaceId: options.brokerAuth?.workspaceId ?? null,
      repoUrl: maskGitUrl(this.repoUrl),
      isSshRepoUrl: isSshGitUrl(this.repoUrl),
      remoteHost: remote?.host ?? null,
      remoteHostNormalized: remote?.normalizedHost ?? null,
      repoFullName: remote?.repoFullName ?? null,
      hasBrokerUrl: !!brokerUrl,
      hasBrokerToken: !!brokerToken,
      helperPath,
      helperExists: !!helperPath && fs.existsSync(helperPath),
      helperDebugFile: debugFile,
    };

    // Broker probe is best-effort; it helps differentiate "broker reachable but 204"
    // from "broker not reachable", without invoking git itself.
    // When the broker returns 403, it includes structured error info from the backend.
    const fetchImpl = globalThis.fetch;
    if (remote?.repoFullName && brokerUrl && brokerToken && typeof fetchImpl === 'function') {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 5000);
      try {
        const res = await fetchImpl(`${brokerUrl}/git-credential`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${brokerToken}`,
          },
          body: JSON.stringify({
            repoFullName: remote.repoFullName,
            contextToken: options.brokerAuth?.contextToken,
          }),
          signal: controller.signal,
        });

        // Try to parse structured error response from broker (403 with JSON body)
        let errorInfo: { error?: string; message?: string } | null = null;
        if (res.status === 403) {
          try {
            errorInfo = (await res.json()) as { error?: string; message?: string };
          } catch {
            // Ignore JSON parse errors
          }
        } else {
          res.body?.cancel().catch(() => {});
        }

        diagnostics.brokerProbe = {
          ok: res.ok,
          status: res.status,
          ...(errorInfo?.error && { errorCode: errorInfo.error }),
          ...(errorInfo?.message && { errorMessage: errorInfo.message }),
        };
      } catch (error) {
        diagnostics.brokerProbe = {
          ok: false,
          error: formatErrorMessage(error),
        };
      } finally {
        clearTimeout(timeoutId);
      }
    } else {
      diagnostics.brokerProbe = { ok: false, skipped: true };
    }

    if (!remote?.repoFullName) {
      this.logger.debug(
        `[${this.repoId}] Git auth failed with terminal prompts disabled, but repo URL is not a GitHub HTTPS remote`,
        diagnostics
      );
      return;
    }

    if (!helperPath) {
      diagnostics.helperProbe = { skipped: true };
      this.logger.debug(`[${this.repoId}] GitHub HTTPS auth diagnostics`, diagnostics);
      return;
    }

    try {
      fs.mkdirSync(this.repoDir, { recursive: true });
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        ...buildBrokerAuthEnv(options.brokerAuth),
        LODY_GIT_CRED_HELPER_DEBUG: 'true',
        LODY_GIT_CRED_HELPER_DEBUG_FILE: debugFile,
      };

      const probe = await this.runCredentialHelperProbe({
        helperPath,
        host: remote.host,
        repoFullName: remote.repoFullName,
        env,
      });

      diagnostics.helperProbe = {
        exitCode: probe.exitCode,
        returnedCredentials: probe.returnedCredentials,
        stderrNonEmpty: probe.stderrNonEmpty,
        lastDebugEntry: readLastJsonLine(debugFile),
      };
    } catch (error) {
      if (!(error instanceof WorktreeGitExecutionFailed))
        rethrowWorktreeGitInfrastructureFailure(error);
      diagnostics.helperProbe = {
        ok: false,
        error: formatErrorMessage(error),
        lastDebugEntry: readLastJsonLine(debugFile),
      };
    }

    this.logger.debug(`[${this.repoId}] GitHub HTTPS auth diagnostics`, diagnostics);
  }

  // Run the helper directly (outside of git) to isolate whether the helper
  // itself can return credentials for the given repo.
  private async runCredentialHelperProbe(options: {
    helperPath: string;
    host: string;
    repoFullName: string;
    env: NodeJS.ProcessEnv;
  }): Promise<{ exitCode: number | null; returnedCredentials: boolean; stderrNonEmpty: boolean }> {
    return worktreeGitLegacy.probeCredentials(options, {
      logger: this.logger,
      logPrefix: `[${this.repoId}]`,
      nodeProcess: this.nodeProcess,
    });
  }

  /**
   * Ensures the bare repo has a valid `origin` remote and a fetchspec that brings in branch heads.
   *
   * In a bare clone, git may fetch branch heads into `refs/heads/*` instead of remote-tracking refs.
   * We rely on `origin/<branch>` refs for base-ref selection, so we ensure a fetchspec for those.
   */
  private async ensureOriginRemoteConfigured(): Promise<void> {
    if (!this.repoUrl) return;

    try {
      const currentOrigin = (
        await this.runGit(['remote', 'get-url', 'origin'], this.bareGitDir)
      ).trim();
      if (this.source.kind === 'gitlab' && currentOrigin !== this.repoUrl) {
        await this.runGit(['remote', 'set-url', 'origin', this.repoUrl], this.bareGitDir);
      }
    } catch (error) {
      rethrowWorktreeGitInfrastructureFailure(error);
      await this.runGit(['remote', 'add', 'origin', this.repoUrl], this.bareGitDir);
    }

    let fetchSpec = '';
    try {
      fetchSpec = await this.runGit(
        ['config', '--get-all', 'remote.origin.fetch'],
        this.bareGitDir
      );
    } catch (error) {
      rethrowWorktreeGitInfrastructureFailure(error);
      fetchSpec = '';
    }

    const fetchSpecs = fetchSpec
      .split(/\r?\n/)
      .map((spec) => spec.trim())
      .filter(Boolean);

    const hasRemoteTrackingFetchSpec = fetchSpecs.some((spec) =>
      spec.includes('refs/remotes/origin/')
    );

    if (!hasRemoteTrackingFetchSpec) {
      await this.runGit(
        ['config', '--add', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'],
        this.bareGitDir
      );
    }
  }

  /**
   * Git worktrees created from a bare repo write an absolute `gitdir:` pointer into `<worktree>/.git`.
   * That absolute host path can break if the repo is moved across mount points. To make the worktree
   * more portable across environments, rewrite the
   * `gitdir:` pointer to a relative path (relative to the worktree directory).
   */
  private ensureWorktreeGitdirIsRelative(sessionId: SessionId): void {
    if (this.isLocalSharedSource()) return;
    const worktreePath = this.getWorktreeHostPath(sessionId);
    const gitFilePath = path.join(worktreePath, '.git');
    if (!fs.existsSync(gitFilePath)) return;

    let stat: fs.Stats;
    try {
      stat = fs.statSync(gitFilePath);
    } catch {
      return;
    }

    if (!stat.isFile()) {
      return;
    }

    let content = '';
    try {
      content = fs.readFileSync(gitFilePath, 'utf8');
    } catch {
      return;
    }

    const lines = content.split(/\r?\n/);
    const gitdirIndex = lines.findIndex((line) => line.trimStart().startsWith('gitdir:'));
    if (gitdirIndex === -1) return;

    const raw = lines[gitdirIndex] ?? '';
    const currentGitdir = raw.replace(/^\s*gitdir:\s*/i, '').trim();
    if (!currentGitdir) return;

    if (!path.isAbsolute(currentGitdir)) {
      return;
    }

    const worktreeName = path.basename(currentGitdir) as SessionId;
    const expectedGitdir = path.join(this.bareGitDir, 'worktrees', worktreeName);
    const relative = path.relative(worktreePath, expectedGitdir);
    lines[gitdirIndex] = `gitdir: ${toGitPath(relative)}`;
    try {
      fs.writeFileSync(gitFilePath, lines.join('\n'));
    } catch {
      // ignore
    }
  }

  /**
   * Ensures the bare repo exists and is optionally up-to-date with origin.
   *
   * - `skip`: do not fetch (used for repos without a remote).
   * - `best-effort`: tolerate a Git exit failure; infrastructure/release failures propagate.
   * - `required`: fetch must succeed; otherwise throw (used when cutting a new worktree).
   */
  private async ensureRepoLocked(
    fetchMode: RepoFetchMode = 'best-effort',
    auth?: WorktreeGitAuth,
    signal?: AbortSignal
  ): Promise<boolean> {
    const brokerAuth = auth?.kind === 'github-broker' ? auth.broker : undefined;
    // Both branches below build every path they hand git out of this root, so prove it
    // is reachable once, here, and report it as Lody's own directory when it is not.
    if (this.source.kind === 'local-shared') {
      await this.ensureLocalSharedRepoLocked();
      return false;
    }

    ensureLodyDataDir();
    // Ensure directories exist
    fs.mkdirSync(this.worktreesDir, { recursive: true });
    fs.mkdirSync(this.cacheDir, { recursive: true });

    if (!fs.existsSync(this.bareGitDir)) {
      if (!this.repoUrl) {
        // Create an empty bare repository
        this.logger.debug(`[${this.repoId}] Creating empty bare repository`);
        fs.mkdirSync(this.bareGitDir, { recursive: true });
        await this.runGit(['init', '--bare'], this.bareGitDir);
        // Create initial commit so we have a main branch
        await this.createInitialCommit();
        return false;
      }

      // Clone bare repository
      this.logger.debug(`[${this.repoId}] Cloning bare repository: ${maskGitUrl(this.repoUrl)}`);
      const cloneUrl = this.repoUrl;
      try {
        await this.runGit(
          ['clone', '--bare', cloneUrl, this.bareGitDir],
          this.baseDir,
          buildGitAuthEnv(auth)
        );
      } catch (error) {
        rethrowWorktreeGitInfrastructureFailure(error);
        const message = formatErrorMessage(error);
        await this.diagnoseGitHubGitAuthFailure({
          operation: 'clone',
          errorMessage: message,
          brokerAuth,
        });
        throw new Error(`[${this.repoId}] Failed to clone bare repository: ${message}`, {
          cause: error,
        });
      }

      this.logger.debug(`[${this.repoId}] Bare repository ready: ${this.bareGitDir}`);
      await this.ensureOriginRemoteConfigured();

      // If the remote repo is empty (no commits/branches), create an initial commit
      // so that worktree creation has a valid base ref to work with.
      if (await this.isRepoEmpty()) {
        this.logger.debug(`[${this.repoId}] Remote repository is empty, creating initial commit`);
        await this.createInitialCommit();
        return false;
      }
      // Populate `refs/remotes/origin/*` locally from the freshly cloned `refs/heads/*`
      // so `createWorktree` does not have to run a redundant second network `git fetch`.
      return await this.populateOriginRefsFromBareClone();
    }

    if (!this.repoUrl || fetchMode === 'skip') {
      return false;
    }

    await this.ensureOriginRemoteConfigured();
    this.logger.debug(`[${this.repoId}] Fetching latest changes from origin (mode=${fetchMode})`);
    const fetchAuthEnv = buildGitAuthEnv(auth);
    const fetchDeadlineMs =
      fetchMode === 'best-effort' ? Date.now() + BEST_EFFORT_FETCH_TIMEOUT_MS : undefined;
    const totalAttempts = WORKTREE_FETCH_RETRY_DELAYS_MS.length + 1;

    for (let attempt = 0; ; attempt += 1) {
      signal?.throwIfAborted();
      const timeout =
        fetchDeadlineMs === undefined
          ? undefined
          : attempt === 0
            ? BEST_EFFORT_FETCH_TIMEOUT_MS
            : fetchDeadlineMs - Date.now();
      try {
        await this.runGit(
          ['fetch', 'origin', '--prune'],
          this.bareGitDir,
          fetchAuthEnv,
          timeout,
          undefined,
          signal
        );
        this.logger.debug(`[${this.repoId}] Fetch completed`);
        return true;
      } catch (error) {
        if (signal?.aborted) {
          throw error;
        }
        // A bare timeout is projected only after the process Scope released.
        // Mixed timeout/release failures retain ProcessCleanupFailed and still escape.
        if (
          fetchMode === 'best-effort' &&
          error instanceof WorktreeGitExecutionFailed &&
          error.cause instanceof CommandTimedOut
        ) {
          this.logger.warn(`[${this.repoId}] Fetch timed out; continuing from local refs`);
          return false;
        }
        rethrowWorktreeGitInfrastructureFailure(error);

        const retryDelayMs = WORKTREE_FETCH_RETRY_DELAYS_MS[attempt];
        if (retryDelayMs !== undefined && isTransientFetchTransportError(error)) {
          if (fetchDeadlineMs === undefined || fetchDeadlineMs - Date.now() > retryDelayMs) {
            this.logger.warn(
              `[${this.repoId}] Fetch hit a transient transport error; retrying attempt ${attempt + 2} of ${totalAttempts} in ${retryDelayMs}ms: ${formatErrorMessage(error)}`
            );
            await sleepWithSignal(retryDelayMs, signal);
            if (fetchDeadlineMs === undefined || fetchDeadlineMs - Date.now() > 0) {
              continue;
            }
          }
        }

        const message = error instanceof Error ? error.message : 'Unknown error';
        await this.diagnoseGitHubGitAuthFailure({
          operation: 'fetch',
          errorMessage: message,
          brokerAuth,
        });
        if (fetchMode === 'required') {
          throw new Error(`[${this.repoId}] Failed to fetch from origin: ${message}`, {
            cause: error,
          });
        }
        this.logger.debug(`[${this.repoId}] Failed to fetch from origin: ${message}`);
        return false;
      }
    }
  }

  /**
   * Resolve host (outside-container) global git identity.
   * Prefer env vars (from session config), then `git config --global` values.
   * Returns undefined for name/email if not found.
   */
  private async resolveHostGitIdentity(): Promise<{
    name: string | undefined;
    email: string | undefined;
  }> {
    // First check env vars (injected from session config)
    // Git uses GIT_AUTHOR_* and GIT_COMMITTER_* environment variables
    const envName = process.env.GIT_AUTHOR_NAME ?? process.env.GIT_COMMITTER_NAME;
    const envEmail = process.env.GIT_AUTHOR_EMAIL ?? process.env.GIT_COMMITTER_EMAIL;

    if (envName && envEmail) {
      return { name: envName, email: envEmail };
    }

    // Fall back to host git config
    let hostName = '';
    let hostEmail = '';

    try {
      hostName = await this.runGit(['config', '--global', 'user.name'], process.cwd());
    } catch (error) {
      rethrowWorktreeGitInfrastructureFailure(error);
      hostName = '';
    }

    try {
      hostEmail = await this.runGit(['config', '--global', 'user.email'], process.cwd());
    } catch (error) {
      rethrowWorktreeGitInfrastructureFailure(error);
      hostEmail = '';
    }

    return {
      name: envName || hostName || undefined,
      email: envEmail || hostEmail || undefined,
    };
  }

  /**
   * Checks whether the bare repo has any commits at all.
   * Uses `git show-ref --heads` which lists local branch refs; exits non-zero when none exist.
   */
  private async isRepoEmpty(): Promise<boolean> {
    try {
      const refs = await this.runGit(['show-ref', '--heads'], this.bareGitDir);
      return !refs.trim();
    } catch (error) {
      rethrowWorktreeGitInfrastructureFailure(error);
      // git show-ref exits with code 1 when no refs are found
      return true;
    }
  }

  /**
   * Creates an initial empty commit on the `main` branch in the bare repo.
   * Used when the remote repo is empty (no commits/branches) so that
   * worktree creation has a valid base ref.
   */
  private async createInitialCommit(): Promise<void> {
    const tempDir = path.join(this.repoDir, '.temp-init');
    fs.mkdirSync(tempDir, { recursive: true });
    try {
      await this.runGit(['init'], tempDir);

      const { name, email } = await this.resolveHostGitIdentity();
      const commitEnv: Record<string, string | undefined> = {
        ...process.env,
      };
      const commitName = name || 'LodyAI';
      const commitEmail = email || 'agent@lody.ai';
      commitEnv.GIT_AUTHOR_NAME = commitName;
      commitEnv.GIT_COMMITTER_NAME = commitName;
      commitEnv.GIT_AUTHOR_EMAIL = commitEmail;
      commitEnv.GIT_COMMITTER_EMAIL = commitEmail;

      await this.runGit(
        ['-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'Initial commit'],
        tempDir,
        commitEnv
      );
      await this.runGit(['push', this.bareGitDir, 'HEAD:main'], tempDir);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }

  private async resolveDefaultBranch(): Promise<string> {
    const cwd = this.getGitAdminCwd();
    if (this.isLocalSharedSource()) {
      try {
        const branch = await this.runGit(['branch', '--show-current'], cwd);
        return branch || 'HEAD';
      } catch (error) {
        rethrowWorktreeGitInfrastructureFailure(error);
        return 'HEAD';
      }
    }
    try {
      const head = await this.runGit(['symbolic-ref', '--short', 'HEAD'], cwd);
      return head || 'main';
    } catch (error) {
      rethrowWorktreeGitInfrastructureFailure(error);
      return 'main';
    }
  }

  private async resolveDefaultRemoteRef(): Promise<string | null> {
    if (!this.repoUrl) {
      return null;
    }

    try {
      const ref = await this.runGit(['rev-parse', '--abbrev-ref', 'origin/HEAD'], this.bareGitDir);
      if (!ref || ref === 'origin/HEAD') {
        return 'origin/HEAD';
      }
      return ref;
    } catch (error) {
      rethrowWorktreeGitInfrastructureFailure(error);
      return null;
    }
  }

  /**
   * Picks a primary base ref from the fetched remote refs.
   *
   * Preference order:
   * - `origin/main`
   * - `origin/master`
   * - `origin/HEAD` (symbolic ref if configured)
   */
  private async resolvePrimaryRemoteBaseRef(env?: NodeJS.ProcessEnv): Promise<string | null> {
    if (!this.repoUrl) {
      return null;
    }

    if (await this.hasCommitish('origin/main', env)) {
      return 'origin/main';
    }

    if (await this.hasCommitish('origin/master', env)) {
      return 'origin/master';
    }

    const originHead = await this.resolveDefaultRemoteRef();
    if (originHead && (await this.hasCommitish(originHead, env))) {
      return originHead;
    }

    return null;
  }

  private async hasCommitish(rev: string, env?: NodeJS.ProcessEnv): Promise<boolean> {
    try {
      await this.runGit(['rev-parse', '--verify', `${rev}^{commit}`], this.getGitAdminCwd(), env);
      return true;
    } catch (error) {
      rethrowWorktreeGitInfrastructureFailure(error);
      return false;
    }
  }

  private async resolveBaseRef(preferredBranch?: string, env?: NodeJS.ProcessEnv): Promise<string> {
    if (this.source.kind === 'local-shared') {
      const preferred = preferredBranch?.trim();
      if (preferred === 'HEAD') return this.resolveDefaultBranch();
      if (preferred) {
        if (preferred.startsWith('refs/heads/') || preferred.startsWith('refs/remotes/')) {
          if (await this.hasCommitish(preferred, env)) return preferred;
          throw new Error(formatBranchNotFoundError('local', preferred));
        }
        // `preferred` can still be a pre-selector bare name, which git itself
        // would resolve local-first rather than reject.
        return (
          await localProjectsLegacy.resolveLocalProjectBranchAtRootPath(
            this.source.originalRootPath,
            preferred,
            {
              preferLocalOnCollision: true,
            }
          )
        ).refName;
      }
      if (await this.hasCommitish('HEAD', env)) return 'HEAD';
      throw new Error(`[${this.repoId}] Local repository has no commit to use as a worktree base`);
    }

    if (preferredBranch === 'HEAD') {
      const remoteHead = await this.runGit(
        ['ls-remote', '--symref', 'origin', 'HEAD'],
        this.getGitAdminCwd(),
        env
      );
      preferredBranch =
        /^ref: refs\/heads\/(.+)\tHEAD$/m.exec(remoteHead)?.[1] ??
        (await this.resolveDefaultBranch());
    }
    const candidates: string[] = [];

    if (preferredBranch) {
      const explicitCandidates = this.repoUrl
        ? [`origin/${preferredBranch}`, preferredBranch]
        : [preferredBranch];
      for (const candidate of explicitCandidates) {
        if (await this.hasCommitish(candidate, env)) {
          return candidate;
        }
      }
      // `main` / `master` may be synthesized when a caller omitted `branch` on a repo
      // whose default branch differs; any other explicit branch must fail closed.
      if (preferredBranch !== 'main' && preferredBranch !== 'master') {
        throw new Error(formatBranchNotFoundError(this.getBranchErrorKind(), preferredBranch));
      }
    } else if (this.repoUrl) {
      const primary = await this.resolvePrimaryRemoteBaseRef(env);
      if (primary) {
        candidates.push(primary);
      }
      candidates.push('origin/main', 'origin/master');
    }

    const defaultBranch = await this.resolveDefaultBranch();
    if (this.repoUrl) {
      candidates.push(`origin/${defaultBranch}`);
      const defaultRemote = await this.resolveDefaultRemoteRef();
      if (defaultRemote) {
        candidates.push(defaultRemote);
      }
    }

    candidates.push(defaultBranch);
    candidates.push('main', 'master');

    for (const candidate of candidates) {
      if (await this.hasCommitish(candidate, env)) {
        return candidate;
      }
    }

    return preferredBranch ?? defaultBranch;
  }

  /**
   * Get the host path for the repository root
   */
  getRepoHostPath(): string {
    return this.repoDir;
  }

  /**
   * Get the host path for a session's worktree
   */
  getWorktreeHostPath(sessionId: SessionId): string {
    assertSafeSessionId(sessionId);
    return path.join(this.getWorktreesHostPath(), sessionId, this.worktreeSubdirectory);
  }

  private getWorktreesHostPath(): string {
    return realpathIfExists(this.worktreesDir);
  }

  /**
   * Get the cache directory host path
   */
  getCacheHostPath(): string {
    return this.cacheDir;
  }

  /**
   * Ensure the base repository is cloned/fetched
   */
  async ensureRepo(options?: {
    auth?: WorktreeGitAuth;
    brokerAuth?: GitCredentialBrokerAuth;
    signal?: AbortSignal;
  }): Promise<void> {
    const auth = options?.auth ?? normalizeWorktreeGitAuth(options?.brokerAuth);
    return withRepoLock(this.repoId, async () => {
      await this.ensureRepoLocked('best-effort', auth, options?.signal);
    });
  }

  private getDefaultSessionBranchName(sessionId: SessionId): string {
    return getAllocatedSessionBranchName(sessionId, this.isLocalSharedSource());
  }

  private isLodyManagedLocalBranch(branchName: string): boolean {
    return this.normalizeBranchName(branchName).startsWith(LODY_LOCAL_BRANCH_PREFIX);
  }

  private normalizeBranchName(branchName: string): string {
    return branchName
      .trim()
      .replace(/^refs\/heads\//, '')
      .replace(/^origin\//, '');
  }

  private isCommonBaseBranchName(branchName: string): boolean {
    const normalized = this.normalizeBranchName(branchName).toLowerCase();
    if (!normalized) {
      return false;
    }
    if (COMMON_BASE_BRANCH_NAMES.has(normalized)) {
      return true;
    }
    return normalized.startsWith('release/') || normalized.startsWith('releases/');
  }

  private isLegacyReusedBaseBranch(branchName?: string): branchName is string {
    const trimmed = branchName?.trim();
    return !!trimmed && !this.isCommonBaseBranchName(trimmed);
  }

  private async hasLocalBranch(
    branchName: string,
    cwd: string = this.getGitAdminCwd()
  ): Promise<boolean> {
    const sanitized = branchName.trim();
    if (!sanitized) {
      return false;
    }
    try {
      await this.runGit(['show-ref', '--verify', `refs/heads/${sanitized}`], cwd);
      return true;
    } catch (error) {
      rethrowWorktreeGitInfrastructureFailure(error);
      return false;
    }
  }

  private async resolveRestoreBranchName(restoreBranchName?: string): Promise<string | null> {
    const trimmed = restoreBranchName?.trim();
    if (!trimmed) {
      return null;
    }
    if (!(await this.hasLocalBranch(trimmed))) {
      throw new Error(`Session restore branch not found: ${trimmed}`);
    }
    return trimmed;
  }

  private shouldPreserveRemovedBranch(
    branchName: string,
    options?: RemoveWorktreeOptions
  ): boolean {
    const baseBranchName = options?.baseBranchName?.trim();
    return (
      !!baseBranchName &&
      branchName === baseBranchName &&
      this.isLegacyReusedBaseBranch(baseBranchName)
    );
  }

  private shouldDeleteRemovedBranch(branchName: string, options?: RemoveWorktreeOptions): boolean {
    if (this.shouldPreserveRemovedBranch(branchName, options)) {
      this.logger.debug(
        `[${this.repoId}] Preserving reused base branch after worktree removal: ${branchName}`
      );
      return false;
    }

    if (this.isLocalSharedSource() && !this.isLodyManagedLocalBranch(branchName)) {
      this.logger.warn(
        `[${this.repoId}] Preserving non-lody local branch after worktree removal: ${branchName}`
      );
      return false;
    }

    return true;
  }

  private isLikelyStaleWorktreeError(error: unknown): boolean {
    const message = formatErrorMessage(error).toLowerCase();
    return (
      message.includes('missing') ||
      message.includes('locked') ||
      message.includes('administrative') ||
      message.includes('not a working tree') ||
      message.includes('already exists')
    );
  }

  private async runWorktreeAddWithPruneRetry(
    args: string[],
    cwd: string,
    env: NodeJS.ProcessEnv
  ): Promise<void> {
    try {
      await this.runGit(args, cwd, env);
    } catch (error) {
      rethrowWorktreeGitInfrastructureFailure(error);
      if (!this.isLikelyStaleWorktreeError(error)) {
        throw error;
      }
      this.logger.debug(
        `[${this.repoId}] git worktree add failed; pruning stale entries and retrying once: ${formatErrorMessage(error)}`
      );
      try {
        await this.runGit(['worktree', 'prune'], cwd);
      } catch (pruneError) {
        rethrowWorktreeGitInfrastructureFailure(pruneError);
        this.logger.debug(
          `[${this.repoId}] git worktree prune failed before retry: ${formatErrorMessage(pruneError)}`
        );
      }
      await this.runGit(args, cwd, env);
    }
  }

  private isBranchNameConflictError(error: unknown): boolean {
    const message = formatErrorMessage(error).toLowerCase();
    return (
      (message.includes('branch named') && message.includes('already exists')) ||
      message.includes('cannot lock ref')
    );
  }

  private async populateOriginRefsFromBareClone(): Promise<boolean> {
    try {
      // Mirror cloned heads into `refs/remotes/origin/*` locally via `update-ref`
      // without invoking `git fetch` or hitting the network again.
      const headsOutput = await this.runGit(['show-ref', '--heads'], this.bareGitDir);
      const commands: string[] = [];
      for (const rawLine of headsOutput.split('\n')) {
        const line = rawLine.trim();
        if (!line) continue;
        const spaceIdx = line.indexOf(' ');
        if (spaceIdx <= 0) continue;
        const sha = line.slice(0, spaceIdx);
        const ref = line.slice(spaceIdx + 1);
        if (!ref.startsWith('refs/heads/')) continue;
        const branch = ref.slice('refs/heads/'.length);
        commands.push(`update refs/remotes/origin/${branch}\0${sha}\0\0`);
      }
      if (commands.length > 0) {
        await this.runGit(
          ['update-ref', '--stdin', '-z'],
          this.bareGitDir,
          undefined,
          undefined,
          commands.join('')
        );
      }
      const headSymref = (
        await this.runGit(['symbolic-ref', '--quiet', 'HEAD'], this.bareGitDir).catch((error) => {
          rethrowWorktreeGitInfrastructureFailure(error);
          return '';
        })
      ).trim();
      if (headSymref.startsWith('refs/heads/')) {
        const defaultBranch = headSymref.slice('refs/heads/'.length);
        await this.runGit(
          ['symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${defaultBranch}`],
          this.bareGitDir
        ).catch((error) => {
          rethrowWorktreeGitInfrastructureFailure(error);
        });
      }
      return true;
    } catch (error) {
      rethrowWorktreeGitInfrastructureFailure(error);
      this.logger.debug(
        `[${this.repoId}] Local bare-clone origin ref mirror failed: ${formatErrorMessage(error)}`
      );
      return false;
    }
  }

  private getBranchErrorKind(): SessionBranchErrorKind {
    if (this.source.kind === 'local-shared') return 'local';
    if (this.source.kind === 'gitlab') return 'gitlab';
    return 'github';
  }

  private async hasRefNamespaceConflict(
    branchName: string,
    options?: { includeOriginRemotes?: boolean }
  ): Promise<boolean> {
    const adminCwd = this.getGitAdminCwd();
    const prefixes = options?.includeOriginRemotes
      ? ['refs/heads/', 'refs/remotes/origin/']
      : ['refs/heads/'];
    const segments = branchName.split('/');
    const checks: Promise<boolean>[] = [];
    for (const prefix of prefixes) {
      for (let i = 1; i < segments.length; i += 1) {
        const ancestorRef = `${prefix}${segments.slice(0, i).join('/')}`;
        checks.push(
          this.runGit(['show-ref', '--verify', '--quiet', ancestorRef], adminCwd).then(
            () => true,
            (error) => {
              rethrowWorktreeGitInfrastructureFailure(error);
              return false;
            }
          )
        );
      }
      checks.push(
        this.runGit(
          ['for-each-ref', '--count=1', '--format=%(refname)', `${prefix}${branchName}`],
          adminCwd
        ).then((out) => out.trim().length > 0)
      );
    }
    return (await Promise.all(checks)).some(Boolean);
  }

  private async runFreshWorktreeAddWithPruneRetry(
    sessionId: SessionId,
    worktreePath: string,
    startPoint: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
    requestedNewBranch?: string
  ): Promise<string> {
    const explicitBranch = requestedNewBranch?.trim();
    const branchName = explicitBranch
      ? await this.validateAvailableExplicitBranchName(explicitBranch)
      : await this.resolveAvailableSessionBranchName(sessionId);
    const createArgs = ['worktree', 'add', '-b', branchName, worktreePath, startPoint];
    try {
      await this.runGit(createArgs, cwd, env);
      return branchName;
    } catch (error) {
      rethrowWorktreeGitInfrastructureFailure(error);
      if (explicitBranch && this.isBranchNameConflictError(error)) {
        throw new Error(formatBranchAlreadyExistsError(this.getBranchErrorKind(), explicitBranch), {
          cause: error,
        });
      }
      if (!this.isLikelyStaleWorktreeError(error)) {
        throw error;
      }
      this.logger.debug(
        `[${this.repoId}] Fresh worktree add failed; pruning stale entries before retry: ${formatErrorMessage(error)}`
      );
      try {
        await this.runGit(['worktree', 'prune'], cwd);
      } catch (pruneError) {
        rethrowWorktreeGitInfrastructureFailure(pruneError);
        this.logger.debug(
          `[${this.repoId}] git worktree prune failed before fresh-branch retry: ${formatErrorMessage(pruneError)}`
        );
      }

      // `git worktree add -b` creates the branch before every later setup step.
      // If a stale worktree registration made that setup fail, reattach only the
      // branch this invocation just created. A pre-existing/racing branch-name
      // conflict must never take this path.
      if (!this.isBranchNameConflictError(error) && (await this.hasLocalBranch(branchName))) {
        const [branchHead, startPointHead] = await Promise.all([
          this.runGit(['rev-parse', '--verify', `${branchName}^{commit}`], cwd, env),
          this.runGit(['rev-parse', '--verify', `${startPoint}^{commit}`], cwd, env),
        ]);
        if (branchHead === startPointHead) {
          await this.runWorktreeAddWithPruneRetry(
            ['worktree', 'add', worktreePath, branchName],
            cwd,
            env
          );
          return branchName;
        }
      }

      if (explicitBranch) {
        await this.validateAvailableExplicitBranchName(explicitBranch);
        await this.runGit(
          ['worktree', 'add', '-b', explicitBranch, worktreePath, startPoint],
          cwd,
          env
        );
        return explicitBranch;
      }

      // The branch was not created by the failed command (or another writer won
      // its name). Allocate a new suffix instead of attaching to that ref.
      const retryBranchName = await this.resolveAvailableSessionBranchName(sessionId);
      await this.runGit(
        ['worktree', 'add', '-b', retryBranchName, worktreePath, startPoint],
        cwd,
        env
      );
      return retryBranchName;
    }
  }

  private async validateAvailableExplicitBranchName(requestedBranch: string): Promise<string> {
    if (!isValidGitBranchName(requestedBranch)) {
      throw new Error(`Invalid git branch name: ${requestedBranch}`);
    }
    const hasConflict = await this.hasRefNamespaceConflict(requestedBranch, {
      includeOriginRemotes: !this.isLocalSharedSource(),
    });
    if (hasConflict) {
      throw new Error(formatBranchAlreadyExistsError(this.getBranchErrorKind(), requestedBranch));
    }
    return requestedBranch;
  }

  private async resolveAvailableSessionBranchName(sessionId: SessionId): Promise<string> {
    const baseName = this.getDefaultSessionBranchName(sessionId);
    // Fast bounded check avoids scanning every branch in large repositories when
    // neither an ancestor ref (e.g. `lody` or `session`) nor the exact/descendant
    // ref (`<baseName>` or `<baseName>/*`) collides.
    if (!(await this.hasRefNamespaceConflict(baseName))) {
      return baseName;
    }
    const output = await this.runGit(
      ['for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads'],
      this.getGitAdminCwd()
    );
    return resolveAvailableBranchName(
      baseName,
      output
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
    );
  }

  /**
   * Create or restore a worktree for a session.
   *
   * `target` makes `restore`, `fork`, and `fresh` branch lifecycle modes mutually
   * exclusive: an explicit `newBranchName` is only representable on `fresh`,
   * fails closed on collision (never auto-suffixing), and is ignored whenever
   * an on-disk worktree or persisted restore branch already exists.
   */
  async createWorktree(
    sessionId: SessionId,
    options?: CreateWorktreeOptions
  ): Promise<WorktreeInfo & { baseRef?: string; localBase?: LocalProjectWorktreeBase }> {
    const target = options?.target;
    const baseBranch =
      target?.kind === 'fresh'
        ? target.baseBranch
        : target?.kind === 'restore'
          ? target.fallbackBaseBranch
          : undefined;
    const restoreBranchName = target?.kind === 'restore' ? target.branchName : undefined;
    const exactStartPoint =
      target?.kind === 'fork' || target?.kind === 'restore' ? target.exactStartPoint : undefined;
    const newBranchName = target?.kind === 'fresh' ? target.newBranchName : undefined;
    const auth = normalizeWorktreeGitAuth(options?.auth);
    return withRepoLock(this.repoId, async () => {
      assertSafeSessionId(sessionId);
      let baseRef: string | undefined;
      let localBase: LocalProjectWorktreeBase | undefined;
      const worktreePath = this.getWorktreeHostPath(sessionId);
      const gitAdminCwd = this.getGitAdminCwd();
      recoverInterruptedReclaim(worktreePath);

      // Check if worktree already exists. Restoring an on-disk worktree only
      // reads local git state, so it must not depend on origin being reachable.
      if (fs.existsSync(worktreePath)) {
        this.ensureWorktreeGitdirIsRelative(sessionId);
        const info = await this.getWorktreeInfo(sessionId);
        if (exactStartPoint && info.headSha !== exactStartPoint) {
          throw new Error(
            `[${this.repoId}] Existing worktree HEAD ${info.headSha ?? 'unknown'} does not match captured fork HEAD ${exactStartPoint}`
          );
        }
        this.logger.debug(
          `[${this.repoId}] Worktree already exists (sessionId=${sessionId} branch=${info.branch} head=${info.headSha ?? 'unknown'}): ${info.hostPath}`
        );
        return info;
      }

      // A lost cache must be cloned before validating a persisted restore branch.
      // Fresh clones mirror `refs/heads/*` into `refs/remotes/origin/*` locally,
      // avoiding a redundant second network `git fetch origin --prune` when
      // mirroring succeeded.
      let originRefsFresh = false;
      if (!this.isLocalSharedSource() && !fs.existsSync(this.bareGitDir)) {
        originRefsFresh = await this.ensureRepoLocked('skip', auth);
      }
      const gitEnv = buildGitAuthEnv(auth);
      const existingBranchName = await this.resolveRestoreBranchName(restoreBranchName);

      // Cutting a fresh branch on an existing cache needs up-to-date origin refs
      // for its base, so the fetch is required there. Restoring from an existing
      // local branch only needs local refs; fetch best-effort so an unreachable
      // origin (offline, dead proxy) does not block the restore.
      if (!originRefsFresh) {
        await this.ensureRepoLocked(
          this.repoUrl ? (existingBranchName ? 'best-effort' : 'required') : 'skip',
          auth,
          options?.signal
        );
      }

      let createdBranch: string;
      let knownHeadSha: string | undefined;
      if (existingBranchName) {
        if (exactStartPoint) {
          const existingHead = await this.runGit(
            ['rev-parse', '--verify', `${existingBranchName}^{commit}`],
            gitAdminCwd,
            gitEnv
          );
          if (existingHead !== exactStartPoint) {
            throw new Error(
              `[${this.repoId}] Existing fork branch HEAD ${existingHead} does not match captured fork HEAD ${exactStartPoint}`
            );
          }
          knownHeadSha = existingHead;
        }
        // Worktree missing but branch exists - create worktree from existing branch
        this.logger.debug(
          `[${this.repoId}] Creating worktree from existing branch: ${existingBranchName}`
        );
        await this.runWorktreeAddWithPruneRetry(
          ['worktree', 'add', worktreePath, existingBranchName],
          gitAdminCwd,
          gitEnv
        );
        createdBranch = existingBranchName;
      } else {
        if (exactStartPoint) {
          const verifiedStartPoint = await this.runGit(
            ['rev-parse', '--verify', `${exactStartPoint}^{commit}`],
            gitAdminCwd,
            gitEnv
          );
          if (verifiedStartPoint !== exactStartPoint) {
            throw new Error(
              `[${this.repoId}] Captured fork HEAD did not resolve exactly: ${exactStartPoint}`
            );
          }
          knownHeadSha = verifiedStartPoint;
          this.logger.debug(
            `[${this.repoId}] Creating fork worktree from captured HEAD (sessionId=${sessionId} head=${exactStartPoint})`
          );
          createdBranch = await this.runFreshWorktreeAddWithPruneRetry(
            sessionId,
            worktreePath,
            exactStartPoint,
            gitAdminCwd,
            gitEnv
          );
        } else {
          let resolvedBase = await this.resolveBaseRef(baseBranch, gitEnv);
          if (baseBranch === 'HEAD') baseRef = resolvedBase;
          // Only a fresh cut from a selected local branch fetches, like GitHub sources do
          // above; HEAD resolves to a bare current-branch name and keeps its old behavior.
          if (
            this.source.kind === 'local-shared' &&
            /^refs\/(heads|remotes)\//.test(resolvedBase)
          ) {
            localBase = await localProjectsLegacy.refreshLocalProjectWorktreeBaseAtRootPath(
              this.source.originalRootPath,
              resolvedBase
            );
            resolvedBase = localBase.baseRef;
          }
          this.logger.debug(
            `[${this.repoId}] Creating new worktree (sessionId=${sessionId} base=${resolvedBase}): ${worktreePath}`
          );
          createdBranch = await this.runFreshWorktreeAddWithPruneRetry(
            sessionId,
            worktreePath,
            resolvedBase,
            gitAdminCwd,
            gitEnv,
            newBranchName
          );
        }
      }

      this.ensureWorktreeGitdirIsRelative(sessionId);
      const headSha =
        knownHeadSha ??
        ((
          await this.runGit(['rev-parse', '--verify', 'HEAD^{commit}'], worktreePath).catch(
            (error) => {
              rethrowWorktreeGitInfrastructureFailure(error);
              return '';
            }
          )
        ).trim() ||
          null);
      const info: WorktreeInfo = {
        sessionId,
        hostPath: this.getWorktreeHostPath(sessionId),
        branch: createdBranch,
        isClean: true,
        headSha,
      };
      this.logger.debug(
        `[${this.repoId}] Worktree ready (sessionId=${sessionId} branch=${info.branch} head=${info.headSha ?? 'unknown'}): host=${info.hostPath}`
      );
      return { ...info, ...(baseRef ? { baseRef } : {}), ...(localBase ? { localBase } : {}) };
    });
  }

  /** @deprecated Execute only while this manager's mutation owner remains Promise-based. */
  private runObservationLegacy<A, E>(
    query: (
      observations: Context.Service.Shape<typeof WorktreeObservations>,
      source: {
        repoId: RepoId;
        worktreesDir: string;
        worktreeSubdirectory?: string;
        localShared: boolean;
      }
    ) => Effect.Effect<A, E>
  ): Promise<A> {
    const source = {
      repoId: this.repoId,
      worktreesDir: this.worktreesDir,
      worktreeSubdirectory: this.worktreeSubdirectory,
      localShared: this.isLocalSharedSource(),
    };
    return this.runWorktreeLegacy(
      Effect.flatMap(WorktreeObservations, (observations) => query(observations, source)).pipe(
        Effect.provide(
          worktreeObservationLayer({
            logger: this.logger,
            logPrefix: `[${this.repoId}]`,
            nodeProcess: this.nodeProcess,
          })
        )
      )
    );
  }

  /** @deprecated Delete when the mutation owner receives native services. */
  private runWorktreeLegacy<A, E>(program: Effect.Effect<A, E, FileLocks>): Promise<A> {
    return fileLocksLegacy
      .runPromise(Effect.exit(program))
      .then((exit) => {
        if (Exit.isSuccess(exit)) return exit.value;
        const primary = squashFileLockFailure(exit.cause);
        const releases = exit.cause.reasons.flatMap((reason) =>
          reason._tag === 'Die' && reason.defect instanceof LocalWorktreeScratchReleaseFailed
            ? [reason.defect]
            : []
        );
        const firstRelease = releases[0];
        if (firstRelease)
          throw new WorktreeGitExecutionFailed({
            message: firstRelease.message,
            cause: new AggregateError(
              [primary, ...releases],
              'Worktree operation and metadata scratch release failed',
              { cause: exit.cause }
            ),
          });
        throw primary;
      })
      .catch((error: unknown) => {
        rethrowWorktreeGitInfrastructureFailure(error);
        if (
          error instanceof WorktreeGitCommandFailed ||
          error instanceof LocalWorktreeSourceInvalid ||
          error instanceof LodyDataDirUnavailableError ||
          error instanceof LockIoError ||
          error instanceof LockReentrant ||
          error instanceof LockReleaseFailed ||
          error instanceof LockOwnershipLost ||
          error instanceof LockTimeout
        )
          throw error;
        throw new WorktreeGitExecutionFailed({
          message: error instanceof Error ? error.message : 'Worktree operation failed',
          cause: error,
        });
      });
  }

  /** Read information while the mutation caller holds the repo lock. */
  private getWorktreeInfo(sessionId: SessionId): Promise<WorktreeInfo> {
    return this.runObservationLegacy((observations, source) =>
      observations.info(source, sessionId)
    );
  }

  /** Read a session worktree's current state without creating or mutating it. */
  inspectWorktree(sessionId: SessionId): Promise<WorktreeInspection> {
    return this.runObservationLegacy((observations, source) =>
      observations.inspect(source, sessionId)
    );
  }

  /** Git requires --force even after deinit; allow it only for the clean saved branch. */
  async removeBackedUpProjectWorktree(sessionId: SessionId, branch: string): Promise<void> {
    await withRepoLock(this.repoId, async () => {
      const workdir = this.getWorktreeHostPath(sessionId);
      if (!fs.existsSync(workdir)) return;
      if (await this.runGit(['status', '--porcelain'], workdir))
        throw new Error('Project group member changed after backup');
      if ((await this.runGit(['branch', '--show-current'], workdir)) !== branch)
        throw new Error('Project group member branch changed after backup');
      const modules = await this.runGit(['submodule', 'status', '--recursive'], workdir);
      if (modules.split('\n').some((line) => line && !line.startsWith('-')))
        throw new Error('Project group submodules must be deinitialized before removal');
      await this.removeWorktreeInternal(sessionId, {
        force: true,
        deleteBranch: false,
        branchName: branch,
      });
    });
  }

  async verifyProjectBranch(branch: string): Promise<void> {
    await withRepoLock(this.repoId, async () => {
      await this.runGit(
        ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`],
        this.getGitAdminCwd()
      );
    });
  }

  async backupProjectSubmodule(memberPath: string, sessionId: SessionId): Promise<string> {
    return withRepoLock(this.repoId, () =>
      worktreeGitLegacy.persistProjectSubmoduleBranch({
        memberPath,
        sessionId,
        repositoryPath:
          this.source.kind === 'local-shared' ? this.source.originalRootPath : this.bareGitDir,
      })
    );
  }

  /** Submodule storage belongs to this repository; checkout storage belongs to its parent. */
  async materializeProjectSubmodule(
    input: {
      parentPath: string;
      submodulePath: string;
      expectedRepositoryUrl: string;
      sessionId: SessionId;
      restoreBranch?: string;
    },
    brokerAuth?: GitCredentialBrokerAuth
  ): Promise<{ branch: string; commit: string; path: string; existed?: boolean }> {
    return withRepoLock(this.repoId, async () => {
      const memberPath = path.join(input.parentPath, input.submodulePath);
      if (fs.existsSync(path.join(memberPath, '.git'))) {
        const actualRoot = await this.runGit(['rev-parse', '--show-toplevel'], memberPath);
        if (realpathIfExists(actualRoot) !== realpathIfExists(memberPath))
          throw new Error('Invalid project group submodule checkout');
        const current = await this.runGit(['branch', '--show-current'], memberPath);
        // The session branch only enters the repository store on archive. A live checkout
        // that already owns it but sits on a detached HEAD (a parent merge re-pinning the
        // gitlink) finished materializing; resume it as the agent left it.
        const branch =
          current ||
          (input.restoreBranch && (await this.hasLocalBranch(input.restoreBranch, memberPath))
            ? input.restoreBranch
            : '');
        if (
          branch &&
          (input.restoreBranch || isAllocatedSessionBranchName(branch, input.sessionId))
        ) {
          const tree = await this.runGit(
            ['ls-tree', 'HEAD', '--', input.submodulePath],
            input.parentPath
          );
          const commit = /^160000 commit ([0-9a-f]+)/.exec(tree)?.[1];
          if (!commit) throw new Error('Project group member is no longer a submodule');
          return { branch, commit, path: memberPath, existed: true };
        }
        const status = await this.runGit(['status', '--porcelain'], memberPath);
        if (status) throw new Error('Project group submodule has unrecorded changes');
      }
      const repositoryPath =
        this.source.kind === 'local-shared' ? this.source.originalRootPath : this.bareGitDir;
      if (this.source.kind !== 'local-shared' && !fs.existsSync(this.bareGitDir)) {
        fs.mkdirSync(this.repoDir, { recursive: true });
        await this.runGit(['init', '--bare', this.bareGitDir], this.repoDir);
      }
      if (this.source.kind !== 'local-shared') await this.ensureOriginRemoteConfigured();
      return worktreeGitLegacy.checkoutProjectSubmodule({
        ...input,
        local: this.source.kind === 'local-shared',
        repositoryPath,
        ...(input.restoreBranch
          ? { restore: { repositoryPath, branch: input.restoreBranch } }
          : {}),
        env: buildBrokerAuthEnv(brokerAuth),
      });
    });
  }

  /**
   * Remove a worktree for a session
   * @param force - If true, remove even if dirty
   */
  async removeWorktree(
    sessionId: SessionId,
    force: boolean = false,
    branchName?: string,
    options?: RemoveWorktreeOptions
  ): Promise<void> {
    return withRepoLock(this.repoId, async () => {
      const resolvedBranchName = await this.removeWorktreeInternal(sessionId, {
        force,
        deleteBranch: true,
        branchName,
      });
      if (resolvedBranchName && options?.preserveBranch !== true) {
        if (this.shouldDeleteRemovedBranch(resolvedBranchName, options)) {
          await this.cleanupBranch(resolvedBranchName);
        }
      }
    });
  }

  /** Reclaims a settled Session's worktree under this repository's lock (`worktree-reclaim.ts`). */
  async reclaimDormantWorktree(sessionId: SessionId, owner: ReclaimOwner): Promise<ReclaimOutcome> {
    assertSafeSessionId(sessionId);
    if (this.worktreeSubdirectory) throw new Error('Project group worktrees are not reclaimed');
    const worktreePath = this.getWorktreeHostPath(sessionId);
    return await reclaimWorktree({
      worktreePath,
      owner,
      withRepoLock: (run) => withRepoLock(this.repoId, run),
      unregister: async () => {
        try {
          await this.runGit(['worktree', 'remove', '--force', worktreePath], this.getGitAdminCwd());
        } catch (error) {
          // The directory is gone either way; creation prunes a stale registration.
          this.logger.warn(
            `[${this.repoId}] Could not unregister reclaimed worktree ${sessionId}: ${formatErrorMessage(error)}`
          );
        }
      },
    });
  }

  /**
   * Archive a worktree for a session.
   * If the worktree has non-ignored changes, stage and commit them before removing the worktree directory.
   * The branch is preserved so the worktree can be restored later.
   */
  async archiveWorktree(
    sessionId: SessionId,
    options?: { retainWorktree?: boolean }
  ): Promise<ArchivedWorktreeResult> {
    return withRepoLock(this.repoId, async () => {
      assertSafeSessionId(sessionId);
      const worktreePath = this.getWorktreeHostPath(sessionId);
      const branchName = (await this.getCurrentBranchName(sessionId)) ?? null;

      if (!fs.existsSync(worktreePath)) {
        this.logger.debug(`[${this.repoId}] Worktree for session ${sessionId} does not exist`);
        return {
          branchName,
          backupCommitCreated: false,
        };
      }

      let backupCommitCreated = false;
      const status = await this.runGit(['status', '--porcelain'], worktreePath);
      if (status.trim().length > 0) {
        this.logger.debug(
          `[${this.repoId}] Creating archive backup commit for session ${sessionId}`
        );
        await this.runGit(['add', '-A'], worktreePath);
        const cachedDiff = await this.runGit(['diff', '--cached', '--name-only'], worktreePath);
        if (cachedDiff.trim().length > 0) {
          const commitEnv: NodeJS.ProcessEnv = {
            GIT_AUTHOR_NAME: DEFAULT_ARCHIVE_BACKUP_AUTHOR_NAME,
            GIT_COMMITTER_NAME: DEFAULT_ARCHIVE_BACKUP_AUTHOR_NAME,
            GIT_AUTHOR_EMAIL: DEFAULT_ARCHIVE_BACKUP_AUTHOR_EMAIL,
            GIT_COMMITTER_EMAIL: DEFAULT_ARCHIVE_BACKUP_AUTHOR_EMAIL,
          };
          await this.runGit(
            [
              '-c',
              'commit.gpgsign=false',
              'commit',
              '-m',
              `chore: archive backup for session ${sessionId.slice(0, 8)}`,
            ],
            worktreePath,
            commitEnv
          );
          backupCommitCreated = true;
        }
      }

      if (options?.retainWorktree) return { branchName, backupCommitCreated };
      const resolvedBranchName = await this.removeWorktreeInternal(sessionId, {
        force: true,
        deleteBranch: false,
        branchName: branchName ?? undefined,
      });
      return {
        branchName: resolvedBranchName,
        backupCommitCreated,
      };
    });
  }

  private async removeWorktreeInternal(
    sessionId: SessionId,
    options: {
      force: boolean;
      deleteBranch: boolean;
      branchName?: string;
    }
  ): Promise<string | null> {
    assertSafeSessionId(sessionId);
    const worktreePath = this.getWorktreeHostPath(sessionId);

    const preferredBranchName = options.branchName?.trim() || undefined;
    const currentBranchName = await this.getCurrentBranchName(sessionId);
    const resolvedBranchName =
      currentBranchName ??
      (preferredBranchName && (await this.hasLocalBranch(preferredBranchName))
        ? preferredBranchName
        : null);

    if (!fs.existsSync(worktreePath)) {
      this.logger.debug(`[${this.repoId}] Worktree for session ${sessionId} does not exist`);
      return resolvedBranchName;
    }

    if (!options.force) {
      const info = await this.getWorktreeInfo(sessionId);
      if (!info.isClean) {
        throw new Error(
          `Worktree for session ${sessionId} has uncommitted changes. Use force=true to remove anyway.`
        );
      }
    }

    const relative = path.relative(this.getWorktreesHostPath(), worktreePath);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error(`Invalid worktree path: ${worktreePath}`);
    }

    this.logger.debug(
      `[${this.repoId}] Removing worktree for session ${sessionId}${options.deleteBranch ? '' : ' (preserving branch)'}`
    );

    try {
      const args = ['worktree', 'remove', worktreePath];
      if (options.force) args.splice(2, 0, '--force');
      await this.runGit(args, this.getGitAdminCwd());
    } catch (error) {
      rethrowWorktreeGitInfrastructureFailure(error);
      if (!options.force) {
        throw error;
      }
      this.logger.debug(`[${this.repoId}] git worktree remove failed, removing directory manually`);
      fs.rmSync(worktreePath, { recursive: true, force: true });
      await this.runGit(['worktree', 'prune'], this.getGitAdminCwd());
    }

    return resolvedBranchName;
  }

  /**
   * Clean up a branch (best effort)
   */
  private async cleanupBranch(branchName: string): Promise<void> {
    if (this.isLocalSharedSource() && !this.isLodyManagedLocalBranch(branchName)) {
      return;
    }
    try {
      await this.runGit(['branch', '-D', branchName], this.getGitAdminCwd());
      this.logger.debug(`[${this.repoId}] Deleted branch: ${branchName}`);
    } catch (error) {
      rethrowWorktreeGitInfrastructureFailure(error);
      // Branch might not exist or be in use, ignore
    }
  }

  /**
   * List all worktrees for this repository
   */
  listWorktrees(): Promise<WorktreeInfo[]> {
    return this.runObservationLegacy((observations, source) => observations.list(source));
  }

  /**
   * Check if a worktree exists for a task
   */
  hasWorktree(sessionId: SessionId): boolean {
    if (!SAFE_SESSION_ID_RE.test(sessionId)) {
      return false;
    }
    return fs.existsSync(this.getWorktreeHostPath(sessionId));
  }

  /**
   * Prune orphaned worktrees and branches
   */
  async prune(): Promise<void> {
    return withRepoLock(this.repoId, async () => {
      this.logger.debug(`[${this.repoId}] Pruning orphaned worktrees`);
      await this.runGit(['worktree', 'prune'], this.getGitAdminCwd());
    });
  }

  /**
   * Rename the branch for a session's worktree.
   * This allows changing from the current branch to a meaningful name.
   *
   * @param sessionId - The session ID
   * @param newBranchName - The new branch name (e.g., "feat/add-dark-mode")
   * @returns The updated WorktreeInfo with the new branch name
   */
  async renameBranch(sessionId: SessionId, newBranchName: string): Promise<WorktreeInfo> {
    return withRepoLock(this.repoId, async () => {
      assertSafeSessionId(sessionId);

      const worktreePath = this.getWorktreeHostPath(sessionId);
      if (!fs.existsSync(worktreePath)) {
        throw new Error(`Worktree for session ${sessionId} does not exist`);
      }

      // Get the actual current branch name from git
      const currentBranch = await this.getCurrentBranchName(sessionId);
      if (!currentBranch) {
        throw new Error(`Cannot determine current branch for session ${sessionId}`);
      }

      // Validate the new branch name
      if (!newBranchName || typeof newBranchName !== 'string') {
        throw new Error('Invalid branch name');
      }

      const sanitizedName = newBranchName.trim();
      if (sanitizedName === currentBranch) {
        // Already on the same branch, just return current info
        return this.getWorktreeInfo(sessionId);
      }

      // Check if new branch name already exists
      let newBranchExists = false;
      try {
        await this.runGit(
          ['show-ref', '--verify', `refs/heads/${sanitizedName}`],
          this.getGitAdminCwd()
        );
        newBranchExists = true;
      } catch (error) {
        rethrowWorktreeGitInfrastructureFailure(error);
        newBranchExists = false;
      }

      if (newBranchExists) {
        throw new Error(`Branch '${sanitizedName}' already exists`);
      }

      this.logger.debug(
        `[${this.repoId}] Renaming branch for session ${sessionId}: ${currentBranch} -> ${sanitizedName}`
      );

      // Rename the branch in the worktree
      await this.runGit(['branch', '-m', currentBranch, sanitizedName], worktreePath);

      // Update worktree info - now we need to get the actual branch name from git
      let headSha: string | null = null;
      try {
        headSha = await this.runGit(['rev-parse', 'HEAD'], worktreePath);
      } catch (error) {
        rethrowWorktreeGitInfrastructureFailure(error);
        headSha = null;
      }

      let isClean = true;
      try {
        const status = await this.runGit(['status', '--porcelain'], worktreePath);
        isClean = status.trim() === '';
      } catch (error) {
        rethrowWorktreeGitInfrastructureFailure(error);
        isClean = false;
      }

      this.logger.debug(
        `[${this.repoId}] Branch renamed successfully for session ${sessionId}: ${sanitizedName}`
      );

      return {
        sessionId,
        hostPath: worktreePath,
        branch: sanitizedName,
        headSha,
        isClean,
      };
    });
  }

  /**
   * Get the current branch name for a session's worktree.
   * This resolves the actual branch name from git, which may differ from `session/<sessionId>`
   * if the branch was renamed.
   */
  getCurrentBranchName(sessionId: SessionId): Promise<string | null> {
    return this.runObservationLegacy((observations, source) =>
      observations.currentBranch(source, sessionId)
    );
  }
}

/**
 * Cache of WorktreeManager instances per repo
 */
const worktreeManagers = new Map<RepoId, WorktreeManager>();

/**
 * Get or create a WorktreeManager for a repository
 */
export function getWorktreeManager(config: WorktreeManagerConfig): WorktreeManager {
  if (config.projectMember) return new WorktreeManager(config);
  let manager = worktreeManagers.get(config.repoId);
  if (!manager) {
    manager = new WorktreeManager(config);
    worktreeManagers.set(config.repoId, manager);
  } else {
    manager.updateSource(config.source);
    manager.updateRepoUrl(config.repoUrl);
  }
  return manager;
}
