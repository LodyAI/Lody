import os from 'node:os';
import { Command } from 'commander';
import { Effect, Exit } from 'effect';
import {
  spawnProcess,
  squashProcessFailure,
  type ProcessExit,
  type SpawnSpec,
} from '@lody/shared/node/process';
import { TonboHoldManager } from '@/lib/tonbo-hold';
import { platformLayer } from '@/platform/process-options';

export const DEFAULT_CLOUD_KEEPALIVE_DURATION = '30m';
export const MIN_CLOUD_KEEPALIVE_DURATION_MS = 1_000;
export const MAX_CLOUD_KEEPALIVE_DURATION_MS = 2 * 60 * 60 * 1000;

const DURATION_PATTERN = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)$/i;

/** Parse a wake-hold duration string (`s`, `m`, `h`, `ms`) within `[1s, 2h]`. */
export function parseCloudKeepaliveDurationMs(raw: string): number {
  const trimmed = raw.trim();
  const match = DURATION_PATTERN.exec(trimmed);
  if (!match) {
    throw new Error(
      `Invalid duration "${raw}". Use a value with unit s, m, or h (for example 15m or 2h; max 2h).`
    );
  }
  const value = Number(match[1]);
  const unit = match[2]!.toLowerCase();
  const multiplier =
    unit === 'ms' ? 1 : unit === 's' ? 1_000 : unit === 'm' ? 60_000 : 60 * 60 * 1_000;
  const ms = Math.round(value * multiplier);
  if (!Number.isFinite(ms) || ms < MIN_CLOUD_KEEPALIVE_DURATION_MS) {
    throw new Error('Keepalive duration must be at least 1s.');
  }
  if (ms > MAX_CLOUD_KEEPALIVE_DURATION_MS) {
    throw new Error('Keepalive duration cannot exceed 2h.');
  }
  return ms;
}

export type CloudKeepaliveHold = {
  readonly isEnabled: boolean;
  beginWork(id: string): void;
  stop(): Promise<void>;
};

export type RunCloudKeepaliveOptions = {
  command: readonly string[];
  durationMs: number;
  hold?: CloudKeepaliveHold;
  runChild?: (spec: SpawnSpec, signal: AbortSignal) => Promise<ProcessExit>;
};

function signalToExitCode(signal: NodeJS.Signals | null | undefined): number {
  if (!signal) return 1;
  const signalNumber = os.constants.signals[signal];
  return typeof signalNumber === 'number' ? 128 + signalNumber : 1;
}

async function runChildWithEffectProcess(
  spec: SpawnSpec,
  signal: AbortSignal,
  getAbortSignalName: () => NodeJS.Signals | null
): Promise<ProcessExit> {
  const program = Effect.scoped(
    Effect.gen(function* () {
      const managed = yield* spawnProcess(spec);
      return yield* managed.exited;
    })
  ).pipe(Effect.provide(platformLayer({})));

  const exit = await Effect.runPromiseExit(program, { signal });
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }
  if (signal.aborted) {
    return { code: null, signal: getAbortSignalName() ?? 'SIGTERM' };
  }
  throw squashProcessFailure(exit.cause);
}

/**
 * Run a child command while holding an isolated cloud-machine wake lease for at
 * most `durationMs`, releasing the lease immediately on exit or deadline expiry.
 */
export async function runCloudKeepalive(options: RunCloudKeepaliveOptions): Promise<number> {
  const [executable, ...args] = options.command;
  if (!executable) {
    throw new Error('Command is required after `--`.');
  }

  const hold =
    options.hold ??
    new TonboHoldManager({
      holdPath: `/holds/lody-keepalive-${process.pid}`,
      ttlSeconds: Math.min(300, Math.max(60, Math.ceil(options.durationMs / 1_000))),
      idleWindowMs: 0,
    });

  const abortController = new AbortController();
  let durationTimer: ReturnType<typeof setTimeout> | null = null;
  let stopHoldPromise: Promise<void> | null = null;
  const stopHoldOnce = (): Promise<void> => {
    stopHoldPromise ??= hold.stop();
    return stopHoldPromise;
  };

  let receivedSignal: NodeJS.Signals | null = null;
  const onSigint = () => {
    receivedSignal ??= 'SIGINT';
    abortController.abort();
  };
  const onSigterm = () => {
    receivedSignal ??= 'SIGTERM';
    abortController.abort();
  };
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);

  hold.beginWork('cloud-keepalive');
  durationTimer = setTimeout(() => {
    void stopHoldOnce();
  }, options.durationMs);
  durationTimer.unref?.();

  try {
    const runChild =
      options.runChild ??
      ((spec, signal) => runChildWithEffectProcess(spec, signal, () => receivedSignal));
    const exit = await runChild(
      {
        command: executable,
        args,
        options: {
          stdio: 'inherit',
          env: process.env,
        },
        processGroup: true,
      },
      abortController.signal
    );
    if (typeof exit.code === 'number') {
      return exit.code;
    }
    return signalToExitCode(exit.signal ?? receivedSignal);
  } finally {
    if (durationTimer) {
      clearTimeout(durationTimer);
      durationTimer = null;
    }
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    await stopHoldOnce();
  }
}

export const cloudKeepaliveCommand = new Command('cloud-keepalive')
  .passThroughOptions()
  .description('Run a command with an active cloud machine wake hold (max 2h)')
  .option(
    '--for <duration>',
    'Maximum duration to keep the cloud machine awake (e.g. 15m, 1h; max 2h)',
    DEFAULT_CLOUD_KEEPALIVE_DURATION
  )
  .argument('<command...>', 'Command and arguments to execute (use `--` before command flags)')
  .action(async (commandParts: string[], options: { for: string }) => {
    const normalized = commandParts[0] === '--' ? commandParts.slice(1) : commandParts;
    const durationMs = parseCloudKeepaliveDurationMs(options.for);
    const exitCode = await runCloudKeepalive({
      command: normalized,
      durationMs,
    });
    if (exitCode !== 0) {
      process.exitCode = exitCode;
    }
  });
