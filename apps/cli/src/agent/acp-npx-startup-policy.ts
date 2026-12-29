import { ACP_COLD_NPX_INIT_TIMEOUT_MS, ACP_NPX_STARTUP_MAX_ATTEMPTS } from '@lody/shared';
import type { AcpStartupTimeoutOptions } from './agent-client';
import { AcpTimeoutError } from './agent-client';
import type { Logger } from '@/utils/logger';
import {
  getConfiguredNpxCacheRoot,
  inspectNpxInstallState,
  isLikelyBrokenNpxInstall,
  isLikelyNpmCacheCorruption,
  isNpxCommand,
  parseNpxPackageSpecFromArgs,
  purgeBrokenNpxCache,
  purgeBrokenNpxInstall,
  purgeLodyNpmCache,
  type NpxCacheIo,
  type NpxPackageSpec,
} from './npx-cache';

/**
 * Re-exported so the client-side backstop in `@lody/shared/acp-startup-budget`
 * and this startup path cannot drift into two different worst cases. The
 * backstop has to cover every attempt this policy may make, not just one, so
 * the attempt count is part of the same shared binding as the timeout.
 */
export const COLD_NPX_INIT_TIMEOUT_MS = ACP_COLD_NPX_INIT_TIMEOUT_MS;
export const DEFAULT_NPX_STARTUP_MAX_ATTEMPTS = ACP_NPX_STARTUP_MAX_ATTEMPTS;

export type NpxRuntimeProgressPhase = 'downloading' | 'installed';

export type NpxRuntimeProgressEvent = {
  phase: NpxRuntimeProgressPhase;
  packageName: string;
  version: string;
  attempt?: number;
  maxAttempts?: number;
};

export type NpxRuntimeProgressCallback = (event: NpxRuntimeProgressEvent) => void;

export type NpxStartupAttemptInput = {
  attempt: number;
  args: readonly string[];
  startupTimeouts?: AcpStartupTimeoutOptions;
  installWasCold?: boolean;
  packageSpec?: NpxPackageSpec;
  /**
   * Signal that `npx` finished installing and the ACP agent has booted /
   * initialized. Failures after this point belong to the agent or upstream API,
   * never to a cold `npx` install.
   */
  markRuntimeReady: () => void;
};

export type RunNpxStartupWithRecoveryOptions<T> = {
  command: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  logger: Pick<Logger, 'debug' | 'warn'>;
  logPrefix: string;
  attempt(input: NpxStartupAttemptInput): Promise<T>;
  getStderrTail(): string;
  cleanupFailedAttempt?: () => Promise<void>;
  onRuntimeProgress?: NpxRuntimeProgressCallback;
  signal?: AbortSignal;
  startupTimeouts?: AcpStartupTimeoutOptions;
  coldInitTimeoutMs?: number;
  maxAttempts?: number;
  /** Permit one offline retry beyond maxAttempts only after a proven safe startup failure. */
  canRetryOfflineAfterFailure?: () => boolean;
  npxCacheIo?: NpxCacheIo;
  npxCacheRoots?: string[];
};

function describeStartupError(error: unknown, stderrTail?: string): string {
  const errorMessage = error instanceof Error ? error.message : String(error);
  const embeddedStderrTail =
    typeof error === 'object' &&
    error !== null &&
    'stderrTail' in error &&
    typeof error.stderrTail === 'string'
      ? error.stderrTail
      : undefined;
  const fallbackStderrTail = embeddedStderrTail ?? stderrTail?.trim() ?? '';
  return fallbackStderrTail ? `${errorMessage}\n${fallbackStderrTail}` : errorMessage;
}

function withColdNpxInitTimeout(
  startupTimeouts: AcpStartupTimeoutOptions | undefined,
  coldInitTimeoutMs: number
): AcpStartupTimeoutOptions {
  const currentInitTimeoutMs = startupTimeouts?.initTimeoutMs ?? 0;
  return {
    ...startupTimeouts,
    initTimeoutMs: Math.max(currentInitTimeoutMs, coldInitTimeoutMs),
  };
}

function isColdNpxInitializeTimeout(error: unknown, installWasCold: boolean): boolean {
  return (
    installWasCold &&
    error instanceof AcpTimeoutError &&
    error.operationName === 'connection.initialize'
  );
}

const EXACT_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function isLikelyStaleNpxPackageMetadata(text: string): boolean {
  const normalized = text.toLowerCase();
  return (
    normalized.includes('code etarget') ||
    normalized.includes('no matching version found for') ||
    (normalized.includes('code e404') && normalized.includes('no match found for version'))
  );
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === 'AbortError') ||
    (typeof DOMException !== 'undefined' &&
      error instanceof DOMException &&
      error.name === 'AbortError')
  );
}

// Bare `EPIPE` is excluded because a newly installed child crashing on bad
// flags or auth emits `write EPIPE` on stdin; only explicit npm error codes
// (`npm error code EPIPE` / `E429` / `E502` / `E503` / `E504`) or registry
// transport failures match here.
const TRANSIENT_NPX_NETWORK_ERROR_RE =
  /\b(?:ECONNRESET|ETIMEDOUT|ECONNABORTED|EAI_AGAIN|FETCH_ERROR|ERR_SOCKET_CLOSED)\b|socket hang up|network timeout|npm (?:error|ERR!) code E(?:PIPE|429|502|503|504)\b/i;

/**
 * Matches transient registry/transport failures during a cold `npx` download
 * (for example `ECONNRESET` while fetching the DeepSeek Harness package closure).
 * Retrying with `--prefer-offline` reuses tarballs already written to `_cacache`
 * without clearing the shared cache.
 */
export function isLikelyTransientNpxNetworkError(text: string | null | undefined): boolean {
  if (!text) {
    return false;
  }
  return TRANSIENT_NPX_NETWORK_ERROR_RE.test(text);
}

function preferOnlineNpxArgs(args: readonly string[]): readonly string[] {
  return args.map((arg) => (arg === '--prefer-offline' ? '--prefer-online' : arg));
}

export async function runNpxStartupWithRecovery<T>(
  options: RunNpxStartupWithRecoveryOptions<T>
): Promise<T> {
  const npxSpec = isNpxCommand(options.command)
    ? parseNpxPackageSpecFromArgs(options.args)
    : undefined;
  if (!npxSpec) {
    return options.attempt({
      attempt: 1,
      args: options.args,
      startupTimeouts: options.startupTimeouts,
      markRuntimeReady: () => {},
    });
  }

  const maxAttempts = options.maxAttempts ?? DEFAULT_NPX_STARTUP_MAX_ATTEMPTS;
  const coldInitTimeoutMs = options.coldInitTimeoutMs ?? COLD_NPX_INIT_TIMEOUT_MS;
  const npxCacheRoot = getConfiguredNpxCacheRoot(options.env);
  const roots = options.npxCacheRoots ?? (npxCacheRoot ? [npxCacheRoot] : undefined);
  const allowedRoots = options.npxCacheRoots ?? (npxCacheRoot ? [npxCacheRoot] : []);
  let refreshMetadataOnNextAttempt = false;
  let metadataRefreshAttempted = false;
  let offlineFallback = false;

  const attemptLimit = maxAttempts + (options.canRetryOfflineAfterFailure ? 1 : 0);
  for (let attempt = 1; attempt <= attemptLimit; attempt++) {
    options.signal?.throwIfAborted();
    let installState = inspectNpxInstallState(npxSpec.name, npxSpec.version, {
      env: options.env,
      roots,
      io: options.npxCacheIo,
    });
    let installWasCold = installState.kind === 'missing';

    if (installState.kind === 'broken') {
      const purged = purgeBrokenNpxInstall(installState, {
        io: options.npxCacheIo,
        allowedRoots,
      });
      installWasCold = true;
      options.logger.warn(
        `${options.logPrefix} ${npxSpec.name}@${npxSpec.version} has a broken npx install; ` +
          `purged ${purged.length} npx cache dir(s) before startup (attempt ${attempt}/${maxAttempts})`
      );
      installState = inspectNpxInstallState(npxSpec.name, npxSpec.version, {
        env: options.env,
        roots,
        io: options.npxCacheIo,
      });
    }

    const startupTimeouts = installWasCold
      ? withColdNpxInitTimeout(options.startupTimeouts, coldInitTimeoutMs)
      : options.startupTimeouts;
    const attemptArgs = offlineFallback
      ? ['--offline', ...options.args]
      : refreshMetadataOnNextAttempt
        ? preferOnlineNpxArgs(options.args)
        : options.args;
    refreshMetadataOnNextAttempt = false;

    let runtimeReadyInAttempt = !installWasCold;
    const markRuntimeReady = (): void => {
      if (runtimeReadyInAttempt) return;
      runtimeReadyInAttempt = true;
      if (!options.signal?.aborted) {
        options.onRuntimeProgress?.({
          phase: 'installed',
          packageName: npxSpec.name,
          version: npxSpec.version,
        });
      }
    };

    if (installWasCold) {
      options.onRuntimeProgress?.({
        phase: 'downloading',
        packageName: npxSpec.name,
        version: npxSpec.version,
        attempt,
        maxAttempts,
      });
    } else if (attempt === 1) {
      options.onRuntimeProgress?.({
        phase: 'installed',
        packageName: npxSpec.name,
        version:
          (installState.kind === 'ready' ? installState.resolvedVersion : undefined) ??
          npxSpec.version,
      });
    }

    try {
      return await options.attempt({
        attempt,
        args: attemptArgs,
        startupTimeouts,
        installWasCold,
        packageSpec: npxSpec,
        markRuntimeReady,
      });
    } catch (error) {
      if (options.signal?.aborted || isAbortError(error)) {
        throw error;
      }
      const hintText = describeStartupError(error, options.getStderrTail());
      if (
        !offlineFallback &&
        (attempt < maxAttempts || options.canRetryOfflineAfterFailure?.() === true) &&
        installState.kind === 'ready' &&
        /^[A-Za-z][A-Za-z0-9._-]*$/.test(npxSpec.version) &&
        !options.args.includes('--prefer-offline') &&
        /\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|FETCH_ERROR)\b/i.test(
          hintText
        )
      ) {
        offlineFallback = true;
        await options.cleanupFailedAttempt?.();
        options.logger.warn(
          `${options.logPrefix} npm registry unavailable; retrying cached tag offline`
        );
        continue;
      }
      if (attempt >= maxAttempts) throw error;

      const shouldRefreshPackageMetadata =
        installWasCold &&
        !runtimeReadyInAttempt &&
        !metadataRefreshAttempted &&
        options.args.includes('--prefer-offline') &&
        EXACT_SEMVER_RE.test(npxSpec.version) &&
        isLikelyStaleNpxPackageMetadata(hintText);
      if (shouldRefreshPackageMetadata) {
        metadataRefreshAttempted = true;
        refreshMetadataOnNextAttempt = true;
        await options.cleanupFailedAttempt?.();
        options.logger.warn(
          `${options.logPrefix} ${npxSpec.name}@${npxSpec.version} was missing from cached npm ` +
            `metadata; retrying once with an online metadata refresh (attempt ${
              attempt + 1
            }/${maxAttempts})`
        );
        continue;
      }

      const hasNpmCacheCorruption = isLikelyNpmCacheCorruption(hintText);
      if (hasNpmCacheCorruption || isColdNpxInitializeTimeout(error, installWasCold)) {
        const brokenPurged = purgeBrokenNpxCache({
          packageName: npxSpec.name,
          version: npxSpec.version,
          hintText,
          env: options.env,
          roots,
          allowedRoots,
          io: options.npxCacheIo,
        });
        const lodyPurged =
          hasNpmCacheCorruption && brokenPurged.length === 0
            ? purgeLodyNpmCache({ env: options.env, io: options.npxCacheIo })
            : [];
        await options.cleanupFailedAttempt?.();
        options.logger.warn(
          `${options.logPrefix} ${npxSpec.name}@${npxSpec.version} failed during npx startup; ` +
            `purged ${brokenPurged.length + lodyPurged.length} Lody npm cache dir(s), retrying ` +
            `(attempt ${attempt + 1}/${maxAttempts})`
        );
        continue;
      }

      if (installWasCold && !runtimeReadyInAttempt && isLikelyTransientNpxNetworkError(hintText)) {
        const purged = purgeBrokenNpxCache({
          packageName: npxSpec.name,
          version: npxSpec.version,
          hintText,
          env: options.env,
          roots,
          allowedRoots,
          io: options.npxCacheIo,
        });
        await options.cleanupFailedAttempt?.();
        options.logger.warn(
          `${options.logPrefix} ${npxSpec.name}@${npxSpec.version} hit a transient npm network error ` +
            `during cold npx install; purged ${purged.length} partial npx cache dir(s) while ` +
            `preserving _cacache, retrying (attempt ${attempt + 1}/${maxAttempts})`
        );
        continue;
      }

      if (isLikelyBrokenNpxInstall(hintText)) {
        const purged = purgeBrokenNpxCache({
          packageName: npxSpec.name,
          version: npxSpec.version,
          hintText,
          env: options.env,
          roots,
          allowedRoots,
          io: options.npxCacheIo,
        });
        await options.cleanupFailedAttempt?.();
        options.logger.warn(
          `${options.logPrefix} ${npxSpec.name}@${npxSpec.version} failed with a broken-install error; ` +
            `purged ${purged.length} npx cache dir(s), retrying (attempt ${
              attempt + 1
            }/${maxAttempts})`
        );
        continue;
      }

      throw error;
    }
  }

  throw new Error('[acp-startup] exhausted ACP startup attempts without a result');
}
