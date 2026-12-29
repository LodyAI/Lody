import type { Logger } from '@/utils/logger';
import { TURN_BUDGETS } from '@/session/turn-budgets';

export const START_SHUTDOWN_TIMEOUT_MS = TURN_BUDGETS.cliShutdownMs;

type ShutdownExit = (code: number) => void;
export type StartShutdownRequest =
  | NodeJS.Signals
  | {
      signal?: NodeJS.Signals;
      exitCode?: number;
      reason?: string;
    };

export interface StartShutdownController {
  register(): void;
  unregister(): void;
  /** A repeated signal forces exit; a repeated internal request joins the one in flight. */
  shutdown(request?: StartShutdownRequest): Promise<void>;
}

export interface StartShutdownControllerOptions {
  signals: NodeJS.Signals[];
  logger: Logger;
  shutdown: () => Promise<void>;
  flushTelemetry: () => Promise<void>;
  exit: ShutdownExit;
  timeoutMs?: number;
}

const SIGNAL_EXIT_CODES: Partial<Record<NodeJS.Signals, number>> = {
  SIGHUP: 129,
  SIGINT: 130,
  SIGQUIT: 131,
  SIGTERM: 143,
  SIGBREAK: 130,
};

export function getExitCodeForSignal(signal?: NodeJS.Signals): number {
  return signal ? (SIGNAL_EXIT_CODES[signal] ?? 1) : 0;
}

const getGracefulExitCodeForSignal = (signal?: NodeJS.Signals): number =>
  signal === 'SIGTERM' ? 0 : getExitCodeForSignal(signal);

const normalizeShutdownRequest = (
  request?: StartShutdownRequest
): { signal?: NodeJS.Signals; exitCode: number; reason?: string } => {
  if (typeof request === 'string') {
    return { signal: request, exitCode: getGracefulExitCodeForSignal(request) };
  }
  const signal = request?.signal;
  return {
    signal,
    exitCode: request?.exitCode ?? getGracefulExitCodeForSignal(signal),
    reason: request?.reason,
  };
};

export function createStartShutdownController(
  options: StartShutdownControllerOptions
): StartShutdownController {
  const shutdownHandlers = new Map<NodeJS.Signals, () => void>();
  const timeoutMs = options.timeoutMs ?? START_SHUTDOWN_TIMEOUT_MS;

  let isShuttingDown = false;
  let exitRequested = false;
  let inFlight: Promise<void> | null = null;
  let pendingExitCode = 0;
  let pendingSignal: NodeJS.Signals | undefined;
  let shutdownTimeout: NodeJS.Timeout | null = null;

  const clearShutdownTimeout = () => {
    if (!shutdownTimeout) {
      return;
    }
    clearTimeout(shutdownTimeout);
    shutdownTimeout = null;
  };

  const unregister = () => {
    for (const [signal, handler] of shutdownHandlers.entries()) {
      process.off(signal, handler);
    }
    shutdownHandlers.clear();
  };

  const exitAfterTelemetry = async (cleanupFailed: boolean) => {
    if (exitRequested) {
      return;
    }

    try {
      await options.flushTelemetry();
    } catch (error) {
      options.logger.debug(
        `Telemetry shutdown failed: ${error instanceof Error ? error.message : 'Unknown error'}`
      );
    } finally {
      if (!exitRequested) {
        exitRequested = true;
        clearShutdownTimeout();
        unregister();
        // Read after the flush: a request that joined meanwhile may have set it.
        options.exit(cleanupFailed ? pendingExitCode || 1 : pendingExitCode);
      }
    }
  };

  const forceExit = async (
    request: { signal?: NodeJS.Signals; exitCode: number },
    reason: string
  ) => {
    options.logger.warn(reason);
    if (exitRequested) return;
    exitRequested = true;
    clearShutdownTimeout();
    unregister();
    options.exit(request.exitCode || getExitCodeForSignal(request.signal) || 1);
  };

  const shutdown = async (request?: StartShutdownRequest) => {
    const normalized = normalizeShutdownRequest(request);
    if (isShuttingDown) {
      if (normalized.signal) {
        await forceExit(
          normalized,
          `Received ${normalized.signal} while shutdown is still in progress; forcing exit...`
        );
        return;
      }
      // A lifecycle code (upgrade 43) tells the supervisor what to launch next.
      if (!pendingSignal && pendingExitCode <= 1 && normalized.exitCode > 1) {
        pendingExitCode = normalized.exitCode;
      }
      options.logger.info(
        `Shutdown already in progress; joining it${normalized.reason ? ` (${normalized.reason})` : ''}.`
      );
      await inFlight;
      return;
    }

    isShuttingDown = true;
    pendingExitCode = normalized.exitCode;
    pendingSignal = normalized.signal;
    const reason = normalized.reason ? ` (${normalized.reason})` : '';
    options.logger.info(
      normalized.signal
        ? `\nReceived ${normalized.signal}, shutting down gracefully${reason}...`
        : `\nShutting down gracefully${reason}...`
    );

    shutdownTimeout = setTimeout(() => {
      void forceExit(
        { signal: pendingSignal, exitCode: pendingExitCode },
        `Graceful shutdown did not finish within ${timeoutMs}ms; forcing exit...`
      );
    }, timeoutMs);

    inFlight = (async () => {
      let failed = false;
      try {
        await options.shutdown();
      } catch (error) {
        failed = true;
        options.logger.error(
          `Shutdown error: ${error instanceof Error ? error.message : 'Unknown error'}`
        );
      } finally {
        await exitAfterTelemetry(failed);
      }
    })();
    await inFlight;
  };

  return {
    register() {
      if (shutdownHandlers.size > 0) {
        return;
      }

      for (const signal of options.signals) {
        const handler = () => {
          void shutdown(signal);
        };
        shutdownHandlers.set(signal, handler);
        process.on(signal, handler);
      }
    },
    unregister,
    shutdown,
  };
}

export interface LoroMemoryRestartDeps {
  supervised: boolean;
  logger: Pick<Logger, 'error' | 'warn'>;
  runtimeState: { upsertIssue: (issue: CliRuntimeIssueInput) => void };
  shutdown: (request: { exitCode: number; reason: string }) => Promise<void>;
  drainTurns: (timeoutMs: number) => Promise<'idle' | 'timeout'>;
  activeTurnCount: () => number;
}

interface CliRuntimeIssueInput {
  code: string;
  severity: 'warning' | 'error' | 'fatal';
  recoverable: boolean;
  message: string;
}

/** Drain and exit 1 only when a supervisor will relaunch the Worker; otherwise degrade. */
export async function handleLoroMemoryRestart(
  request: { detail: string },
  drainMs: number,
  deps: LoroMemoryRestartDeps
): Promise<void> {
  if (!deps.supervised) {
    deps.logger.warn(
      `${request.detail}; no supervisor will relaunch this process, so it keeps running ` +
        'degraded. Restart lody start to recover Loro memory.'
    );
    deps.runtimeState.upsertIssue({
      code: 'loro_wasm_memory_degraded',
      severity: 'warning',
      recoverable: true,
      message: `Loro memory is degraded until lody start is restarted: ${request.detail}`,
    });
    return;
  }
  deps.logger.error(
    `${request.detail}; draining ${deps.activeTurnCount()} active turns for up to ` +
      `${Math.round(drainMs / 1000)}s, then restarting`
  );
  deps.runtimeState.upsertIssue({
    code: 'loro_wasm_memory_restart',
    severity: 'error',
    recoverable: true,
    message: `Restarting to recover Loro memory: ${request.detail}`,
  });
  if ((await deps.drainTurns(drainMs)) === 'timeout') {
    deps.logger.warn(
      `${deps.activeTurnCount()} turns still running after the drain; stopping them for restart`
    );
  }
  await deps.shutdown({ exitCode: 1, reason: 'Loro WebAssembly memory' });
}
