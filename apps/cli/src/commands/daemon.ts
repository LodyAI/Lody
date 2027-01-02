import {
  daemonInstallCommand,
  daemonUpdateStatusCommand,
  daemonUpgradeCommand,
} from './daemon-install';
import { daemonEnsureCommand } from './daemon-ensure';
import { Command } from 'commander';
import chalk from 'chalk';
import { Effect } from 'effect';
import {
  fetchCliRuntimeState,
  probeHostRuntime,
  type HostRuntimeProbe,
} from '@lody/cli-supervisor';
import {
  inspectLocalCliHost,
  type LocalCliHostRecord,
} from '@lody/shared/node/local-cli-host-lease';
import {
  detectRunningRustDaemon,
  formatRustDaemonOwnershipMessage,
  requestRustDaemonShutdown,
  type RunningRustDaemon,
} from '@/lib/rust-daemon-detect';
import { isLocalCliWorkerAlive } from '@lody/shared/node/local-cli-worker-lease';
import { version } from '@/pkg';
import {
  LODY_LOG_DIR,
  readPidFileRecord,
  spawnDaemonRunnerAndAwaitReady,
  stopDaemonProcess,
} from './daemon-shared';
import { flushTelemetry } from '@/instrument';
import { captureDaemonEvent } from './analytics-events';
import { fetchLocalProbeHealth } from '@/lib/local-probe-health';
import { AuthClient, performLoginWithAuthCredential } from '@/lib/auth';
import { getCliPlatformKind } from '@/lib/cli-platform';
import { createHybridLogger, getLogger } from '@/utils/logger';
import { ensureDaemonBackendAuth, type DaemonAuthPreflightOutcome } from './daemon-auth-preflight';
import { buildDaemonStartPassthroughArgs, type DaemonStartOptions } from './daemon-start-options';
import {
  applyDaemonServiceMode,
  applyDaemonServiceModeToPreviousArgs,
  clearDaemonServiceMode,
  pairedWorkspacesWaitingForKey,
  readDaemonServiceMode,
  recordPairedWorkspaceService,
  withoutPairedWorkspace,
  type DaemonServiceMode,
} from './daemon-service-mode';
import { formatDaemonBackendStatus, formatDaemonConnectivityStatus } from './daemon-status-format';
import { inspectDaemonLinuxLingerWarning } from './daemon-autostart';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import { readLatestLogTail } from '@/utils/log-files';

async function exitDaemonCommand(code: number): Promise<void> {
  process.exitCode = code;
  // Flush buffered analytics before the one-shot daemon command exits.
  await flushTelemetry();
  process.exit(code);
}

type StartResult =
  | { status: 'started'; pid: number }
  | { status: 'missing_child_pid' }
  | { status: 'ownership_conflict'; pid: number; ownerMode?: string | undefined }
  | { status: 'startup_error'; pid: number; message: string }
  | { status: 'runner_exited'; pid: number }
  | { status: 'startup_timeout'; pid: number };

type StartReadinessResult =
  | { status: 'ready' }
  | { status: 'rust_running'; daemon: RunningRustDaemon }
  | { status: 'host_running'; host: LocalCliHostRecord }
  | { status: 'probe_running'; existingPid: number; phase: string };

async function checkDaemonStartReadiness(): Promise<StartReadinessResult> {
  const rustDaemon = await detectRunningRustDaemon();
  if (rustDaemon) return { status: 'rust_running', daemon: rustDaemon };

  const existingHost = await inspectLocalCliHost();
  if (existingHost) return { status: 'host_running', host: existingHost };

  const existingState = await fetchCliRuntimeState({ timeoutMs: 1000 });
  if (existingState) {
    return {
      status: 'probe_running',
      existingPid: existingState.pid,
      phase: existingState.phase,
    };
  }

  return { status: 'ready' };
}

async function startDaemonProcess(passthroughArgs: string[]): Promise<StartResult> {
  const result = await spawnDaemonRunnerAndAwaitReady(passthroughArgs);
  switch (result.status) {
    case 'ready':
      return { status: 'started', pid: result.pid };
    case 'occupied':
      return {
        status: 'ownership_conflict',
        pid: result.ownerPid ?? result.runnerPid,
        ownerMode: result.ownerMode,
      };
    case 'error':
      return { status: 'startup_error', pid: result.runnerPid, message: result.message };
    case 'missing_child_pid':
      return { status: 'missing_child_pid' };
    case 'runner_exited':
      return { status: 'runner_exited', pid: result.runnerPid };
    case 'timeout':
      return { status: 'startup_timeout', pid: result.runnerPid };
    default: {
      const unreachable: never = result;
      return unreachable;
    }
  }
}

function daemonAuthFailureHint(
  reason: Exclude<DaemonAuthPreflightOutcome, { status: 'authenticated' }>['reason']
): string {
  switch (reason) {
    case 'backend_unreachable':
      return `Retry once the connection is back, or start anyway with ${chalk.yellow('--skip-auth-check')}.`;
    case 'login_required_non_interactive':
      // No terminal is attached, so device authorization would block for
      // minutes with nobody to open the link.
      return `Run ${chalk.yellow('lody login')} from a terminal, or pass ${chalk.yellow('--auth <cli_token>')}.`;
    case 'login_failed':
      return `Run ${chalk.yellow('lody login')} and retry.`;
    default: {
      const unreachable: never = reason;
      return unreachable;
    }
  }
}

function hasCliFlag(args: readonly string[], flag: string): boolean {
  return args.some((arg) => arg === flag || arg.startsWith(`${flag}=`));
}

function readCliFlagValue(args: readonly string[], flag: string): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === flag) return args[index + 1];
    if (arg?.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
  }
  return undefined;
}

async function runDaemonAuthPreflight(input: {
  options: DaemonStartOptions;
  pairedWorkspace: boolean;
  machineName?: string;
  platformKind: ReturnType<typeof getCliPlatformKind>;
}): Promise<boolean> {
  const { options, pairedWorkspace, machineName, platformKind } = input;
  const trimmedAuth = options.auth?.trim();

  if (pairedWorkspace && (platformKind !== 'cloud' || options.auth !== undefined)) {
    console.error(
      'Paired workspace mode requires cloud composition and cannot use account authentication.'
    );
    await exitDaemonCommand(1);
    return false;
  }

  if (options.auth !== undefined && !trimmedAuth) {
    console.error('Missing credential for --auth.');
    await exitDaemonCommand(1);
    return false;
  }

  if (platformKind === 'local' && options.auth !== undefined) {
    console.error('--auth is not available on the local platform.');
    await exitDaemonCommand(1);
    return false;
  }

  // The daemon runner is detached, so a credential problem discovered inside it
  // is invisible. Resolve authentication in this foreground process first —
  // including the interactive device-authorization flow.
  if (platformKind === 'cloud' && !pairedWorkspace && (trimmedAuth || !options.skipAuthCheck)) {
    createHybridLogger({ level: 'info' });
    const logger = getLogger('daemon');
    const authClient = new AuthClient(logger);

    if (trimmedAuth) {
      const loginResult = await performLoginWithAuthCredential(authClient, logger, {
        credential: trimmedAuth,
        machineName,
      });
      if (!loginResult.success) {
        captureDaemonEvent('daemon_start_failed', { reason_code: 'auth_credential' });
        console.error(loginResult.error);
        await exitDaemonCommand(1);
        return false;
      }
    } else {
      const preflight = await ensureDaemonBackendAuth({
        authClient,
        logger,
        machineName,
      });
      if (preflight.status === 'failed') {
        captureDaemonEvent('daemon_start_failed', { reason_code: preflight.reason });
        console.error(preflight.message);
        console.error(daemonAuthFailureHint(preflight.reason));
        await exitDaemonCommand(1);
        return false;
      }
    }
  }

  return true;
}

async function reportStartFailure(
  result: Exclude<StartResult, { status: 'started' }>,
  via?: 'restart'
): Promise<void> {
  const eventExtra = via ? { via } : {};
  switch (result.status) {
    case 'missing_child_pid':
      captureDaemonEvent('daemon_start_failed', {
        reason_code: 'missing_child_pid',
        ...eventExtra,
      });
      console.error('Failed to start daemon process');
      break;
    case 'ownership_conflict':
      if (!via) {
        captureDaemonEvent('daemon_start_failed', { reason_code: 'ownership_conflict' });
      }
      console.error(
        `Another local agent Host won the startup race (${result.ownerMode ?? 'unknown'} process ${result.pid}).`
      );
      break;
    case 'startup_error':
      if (!via) {
        captureDaemonEvent('daemon_start_failed', { reason_code: 'startup_error' });
      }
      console.error(`Daemon startup (runner PID ${result.pid}) failed: ${result.message}`);
      break;
    case 'runner_exited':
      if (!via) {
        captureDaemonEvent('daemon_start_failed', { reason_code: 'runner_exited' });
      }
      console.error(`Daemon runner (PID ${result.pid}) exited before its worker became ready.`);
      break;
    case 'startup_timeout':
      if (!via) {
        captureDaemonEvent('daemon_start_failed', { reason_code: 'startup_timeout' });
      }
      console.error(`Daemon worker (PID ${result.pid}) did not become ready in time.`);
      break;
    default: {
      const unreachable: never = result;
      return unreachable;
    }
  }
  await exitDaemonCommand(1);
}

/** Reads the recorded service mode, reporting an unreadable record instead of guessing. */
async function readServiceModeOrExit(): Promise<DaemonServiceMode | null | undefined> {
  try {
    return readDaemonServiceMode();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    await exitDaemonCommand(1);
    return undefined;
  }
}

/**
 * An explicit mode becomes the service mode for later flag-less starts and
 * login/boot launches: `--paired-workspace` records it, `--auth` clears it.
 */
async function persistExplicitServiceMode(options: DaemonStartOptions): Promise<boolean> {
  try {
    if (options.pairedWorkspace) recordPairedWorkspaceService(options.pairedWorkspace);
    else if (options.auth !== undefined) clearDaemonServiceMode();
    return true;
  } catch (error) {
    console.error(
      `Could not record the daemon service mode: ${error instanceof Error ? error.message : String(error)}`
    );
    await exitDaemonCommand(1);
    return false;
  }
}

function addDaemonStartOptions(command: Command): Command {
  return command
    .option('--auth <credential>', 'Connect with a CLI API key or machine connection token')
    .option('--machine-name <name>', 'Machine name to register (defaults to hostname)')
    .option(
      '--paired-workspace <account/workspace>',
      'Run only an already paired encrypted workspace, without account login'
    )
    .option(
      '--skip-auth-check',
      'Skip the backend connectivity and sign-in check before entering daemon mode'
    )
    .allowUnknownOption(true);
}

function printStartTips(): void {
  console.log(`Use ${chalk.yellow('lody daemon status')} to check status`);
  console.log(`Use ${chalk.yellow('lody daemon stop')} to stop`);
  console.log(`Use ${chalk.yellow('lody daemon logs')} to view logs`);
}

// Prints the user-facing message for a blocked start (pid-file or probe already
// running) and exits non-zero. Returns true when it handled a blocked state, so
// the caller can bail; false means the daemon is clear to start.
async function reportDaemonStartBlocked(
  readiness: StartReadinessResult,
  opts: { restart: boolean }
): Promise<boolean> {
  if (readiness.status === 'rust_running') {
    console.error(formatRustDaemonOwnershipMessage(readiness.daemon));
    await exitDaemonCommand(1);
    return true;
  }
  if (readiness.status === 'host_running') {
    const subject = opts.restart ? 'Another daemon' : 'Daemon';
    console.log(
      `${subject} cannot start because the local agent Host is owned by ${readiness.host.mode} process ${readiness.host.pid}.`
    );
    await exitDaemonCommand(1);
    return true;
  }
  if (readiness.status === 'probe_running') {
    console.log(
      `A lody instance is already running on the probe port (PID ${readiness.existingPid}).`
    );
    console.log(`Stop it first, or use ${chalk.yellow('lody daemon status')} to check its state.`);
    await exitDaemonCommand(1);
    return true;
  }
  return false;
}

function reportDaemonHostStatus(pid: number, probe: HostRuntimeProbe): void {
  const { runtime } = probe;
  const phase = runtime?.phase ?? 'unknown';
  captureDaemonEvent('daemon_status_checked', {
    daemon_status: 'running',
    phase,
    probe_status: probe.status,
    connectivity: runtime?.connectivity,
    active_session_count: runtime?.activeSessionCount,
  });
  if (!runtime) console.log(chalk.yellow('● Daemon host is running, worker state unknown'));
  else if (phase === 'starting') console.log(chalk.yellow('● Daemon is starting'));
  else console.log(chalk.green('● Daemon is running'));
  console.log(`  PID:          ${pid}`);
  console.log(`  Phase:        ${phase}`);
  if (!runtime) {
    const reason =
      probe.status === 'timeout'
        ? `timeout (${probe.timeoutMs} ms)`
        : probe.status.replaceAll('_', ' ');
    console.log(`  Probe:        ${reason}`);
    return;
  }
  if (runtime.startupStage || phase === 'starting') {
    console.log(`  Stage:        ${runtime.startupStage ?? 'unavailable'}`);
  }
  if (runtime.connectivity) {
    console.log(`  Connectivity: ${formatDaemonConnectivityStatus(runtime.connectivity)}`);
  }
  if (getCliPlatformKind() === 'cloud') {
    for (const line of formatDaemonBackendStatus(runtime)) console.log(line);
  }
  if (runtime.machineId) console.log(`  Machine ID:   ${runtime.machineId}`);
  if (runtime.activeSessionCount !== undefined)
    console.log(`  Sessions:     ${runtime.activeSessionCount}`);
  if (runtime.connectedRoomCount !== undefined)
    console.log(`  Rooms:        ${runtime.connectedRoomCount}`);
  for (const reference of pairedWorkspacesWaitingForKey()) {
    console.log(
      `  Encrypted:    ${reference} approved; waiting for the workspace key from the Lody app`
    );
  }
  if (runtime.issues.length > 0) {
    console.log('  Issues:');
    for (const issue of runtime.issues) {
      console.log(`    - [${issue.severity}] ${issue.message}`);
    }
  }
}

export const daemonCommand = new Command('daemon')
  .addCommand(daemonInstallCommand)
  .addCommand(daemonUpdateStatusCommand)
  .addCommand(daemonUpgradeCommand)
  .addCommand(daemonEnsureCommand, { hidden: true })
  .description('Run lody as a background daemon service')
  .addCommand(
    addDaemonStartOptions(
      new Command('start').description('Start lody daemon in the background')
    ).action(async (options: DaemonStartOptions, cmd: Command) => {
      const readiness = await checkDaemonStartReadiness();
      if (await reportDaemonStartBlocked(readiness, { restart: false })) {
        return;
      }

      const explicitArgs = buildDaemonStartPassthroughArgs(options, cmd.args);
      let passthroughArgs = explicitArgs;
      if (options.auth === undefined) {
        const mode = await readServiceModeOrExit();
        if (mode === undefined) return;
        passthroughArgs = applyDaemonServiceMode(explicitArgs, mode);
      }
      const platformKind = getCliPlatformKind();
      const machineName =
        options.machineName?.trim() || process.env.LODY_MACHINE_NAME?.trim() || undefined;
      if (
        !(await runDaemonAuthPreflight({
          options,
          pairedWorkspace: hasCliFlag(passthroughArgs, '--paired-workspace'),
          machineName,
          platformKind,
        }))
      ) {
        return;
      }
      if (!(await persistExplicitServiceMode(options))) return;

      captureDaemonEvent('daemon_start_requested');
      const result = await startDaemonProcess(passthroughArgs);
      if (result.status !== 'started') {
        await reportStartFailure(result);
        return;
      }

      captureDaemonEvent('daemon_start_succeeded');
      console.log(`Daemon started (PID ${result.pid})`);
      printStartTips();
      await exitDaemonCommand(0);
      return;
    })
  )
  .addCommand(
    new Command('stop').description('Stop the running lody daemon').action(async () => {
      captureDaemonEvent('daemon_stop_requested');
      const rustDaemon = await detectRunningRustDaemon();
      if (rustDaemon) {
        if (rustDaemon.kind === 'app-server') {
          console.error(formatRustDaemonOwnershipMessage(rustDaemon));
          await exitDaemonCommand(1);
          return;
        }
        const shutdown = await requestRustDaemonShutdown(rustDaemon);
        if (shutdown.status === 'stopped') {
          const pidText = rustDaemon.pid ? ` (PID ${rustDaemon.pid})` : '';
          console.log(`Rust daemon${pidText} stopped successfully.`);
          await exitDaemonCommand(0);
          return;
        }
        if (shutdown.status === 'timeout') {
          console.error(
            `Rust daemon${rustDaemon.pid ? ` (PID ${rustDaemon.pid})` : ''} did not finish stopping in time.`
          );
          await exitDaemonCommand(1);
          return;
        }
        console.error(`Failed to stop Rust daemon: ${shutdown.message}`);
        await exitDaemonCommand(1);
        return;
      }
      const result = await stopDaemonProcess();
      captureDaemonEvent('daemon_stop_result', { result: result.status });
      if (result.status === 'not_running') {
        console.log('No daemon PID file found. Daemon is not running.');
        await exitDaemonCommand(0);
        return;
      }
      if (result.status === 'stale_pid_file') {
        console.log(`Daemon ownership is absent; ignoring stale PID record ${result.pid}.`);
        await exitDaemonCommand(0);
        return;
      }
      if (result.status === 'stopped') {
        console.log(`Daemon (PID ${result.pid}) accepted the authenticated shutdown request.`);
        console.log('Daemon stopped successfully.');
        await exitDaemonCommand(0);
        return;
      }
      if (result.status === 'timeout') {
        console.log(
          `Daemon (PID ${result.pid}) did not finish stopping in time. Check ${chalk.yellow('lody daemon status')} and ${chalk.yellow('lody daemon logs')} before retrying; avoid killing only the watchdog PID while its worker is draining.`
        );
        await exitDaemonCommand(1);
        return;
      }
      if (result.status === 'host_mismatch') {
        console.error(
          `Refusing to stop: the local agent Host is owned by ${result.host.mode} process ${result.host.pid}, not the recorded daemon (PID ${result.pid}).`
        );
        await exitDaemonCommand(1);
        return;
      }
      console.error(`Failed to stop daemon: ${result.errorMessage}`);
      await exitDaemonCommand(1);
      return;
    })
  )
  .addCommand(
    new Command('status').description('Show daemon status').action(async () => {
      const printLingerWarning = async () => {
        const warning = await inspectDaemonLinuxLingerWarning({ dataDir: getLodyDataDir() });
        if (warning) console.log(`  Linger:       ${chalk.yellow(warning)}`);
      };
      const host = await inspectLocalCliHost();
      const rustDaemon = host && host.runtime !== 'rust' ? null : await detectRunningRustDaemon();
      if (host && !rustDaemon) {
        if (host.mode === 'daemon') {
          reportDaemonHostStatus(host.pid, await Effect.runPromise(probeHostRuntime(host)));
          await printLingerWarning();
          // Service managers use the exit code for Host ownership, including while
          // a worker is starting or unreachable. A failed probe never allows a restart.
          await exitDaemonCommand(0);
          return;
        }
        captureDaemonEvent('daemon_status_checked', { daemon_status: 'not_running' });
        console.log(chalk.red('● Daemon is not running'));
        console.log(`  Local agent Host: ${host.mode} process ${host.pid}`);
        await exitDaemonCommand(1);
        return;
      }

      const runtimeState = await fetchCliRuntimeState();
      if (rustDaemon) {
        captureDaemonEvent('daemon_status_checked', {
          daemon_status: 'running',
          phase: runtimeState?.phase ?? 'running',
        });
        if (rustDaemon.kind === 'app-server') {
          console.log(chalk.green('● Rust desktop engine (lody-app-server) is running'));
          if (rustDaemon.pid) console.log(`  PID:          ${rustDaemon.pid}`);
          console.log('  Owner:        Lody desktop app');
        } else {
          console.log(chalk.green('● Rust daemon is running'));
          if (rustDaemon.pid) console.log(`  PID:          ${rustDaemon.pid}`);
          if (rustDaemon.version) console.log(`  Version:      ${rustDaemon.version}`);
          if (runtimeState?.phase) console.log(`  Phase:        ${runtimeState.phase}`);
          if (runtimeState?.machineId) console.log(`  Machine ID:   ${runtimeState.machineId}`);
          if (runtimeState?.activeSessionCount !== undefined) {
            console.log(`  Sessions:     ${runtimeState.activeSessionCount}`);
          }
          await printLingerWarning();
        }
        await exitDaemonCommand(0);
        return;
      }

      if (runtimeState) {
        captureDaemonEvent('daemon_status_checked', { daemon_status: 'orphan_runtime' });
        console.log(chalk.yellow('● Daemon Host is absent, but an orphan runtime is responding'));
        console.log(`  Runtime PID: ${runtimeState.pid}`);
        await exitDaemonCommand(1);
        return;
      }

      if (await isLocalCliWorkerAlive({ platform: getCliPlatformKind() })) {
        captureDaemonEvent('daemon_status_checked', { daemon_status: 'orphan_runtime' });
        console.log(
          chalk.yellow('● Daemon Host is absent, but a worker process is still draining')
        );
        await exitDaemonCommand(1);
        return;
      }

      const pidRecord = readPidFileRecord();
      const pid = pidRecord?.pid ?? null;
      if (pid) {
        captureDaemonEvent('daemon_status_checked', { daemon_status: 'stale_pid' });
        console.log(chalk.red('● Daemon is not running (stale PID file)'));
      } else {
        captureDaemonEvent('daemon_status_checked', { daemon_status: 'not_running' });
        console.log(chalk.red('● Daemon is not running'));
      }
      await printLingerWarning();
      await exitDaemonCommand(1);
      return;
    })
  )
  .addCommand(
    new Command('logs')
      .description('Show daemon logs')
      .option('-n, --lines <count>', 'number of lines to show', '50')
      .action(async (options: { lines: string }) => {
        const lineCount = parseInt(options.lines, 10) || 50;

        try {
          const tail = await readLatestLogTail(LODY_LOG_DIR, lineCount);
          if (!tail) {
            console.log(`No log files found in ${LODY_LOG_DIR}`);
            await exitDaemonCommand(1);
            return;
          }
          console.log(
            chalk.dim(`--- ${LODY_LOG_DIR}/${tail.files.join(', ')} (last ${lineCount} lines) ---`)
          );
          console.log(tail.text);
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          console.error(`Failed to read log file: ${message}`);
          await exitDaemonCommand(1);
          return;
        }
        await exitDaemonCommand(0);
        return;
      })
  )
  .addCommand(
    addDaemonStartOptions(
      new Command('restart').description('Restart the lody daemon (stop if running, then start)')
    ).action(async (options: DaemonStartOptions, cmd: Command) => {
      const rustDaemon = await detectRunningRustDaemon();
      if (rustDaemon) {
        console.error(
          rustDaemon.kind === 'app-server'
            ? formatRustDaemonOwnershipMessage(rustDaemon)
            : `Cannot restart: a standalone Rust daemon${rustDaemon.pid ? ` (PID ${rustDaemon.pid})` : ''} owns this data directory. Restart it with the Rust \`lody\` binary instead.`
        );
        await exitDaemonCommand(1);
        return;
      }
      const priorPidRecord = readPidFileRecord();
      const hasExplicitStartArgs =
        options.machineName !== undefined ||
        options.pairedWorkspace !== undefined ||
        cmd.args.length > 0;
      const previousArgs = buildDaemonStartPassthroughArgs({}, priorPidRecord?.startArgs ?? []);
      let passthroughArgs: string[];
      if (options.auth !== undefined) {
        passthroughArgs = hasExplicitStartArgs
          ? buildDaemonStartPassthroughArgs(options, cmd.args)
          : withoutPairedWorkspace(previousArgs);
      } else {
        const mode = await readServiceModeOrExit();
        if (mode === undefined) return;
        passthroughArgs = hasExplicitStartArgs
          ? applyDaemonServiceMode(buildDaemonStartPassthroughArgs(options, cmd.args), mode)
          : applyDaemonServiceModeToPreviousArgs(previousArgs, mode);
      }

      const platformKind = getCliPlatformKind();
      const effectivePairedWorkspace = Boolean(
        options.pairedWorkspace || hasCliFlag(passthroughArgs, '--paired-workspace')
      );
      const effectiveMachineName =
        options.machineName?.trim() ||
        readCliFlagValue(passthroughArgs, '--machine-name')?.trim() ||
        process.env.LODY_MACHINE_NAME?.trim() ||
        undefined;

      const existingHost = await inspectLocalCliHost(undefined, 500);
      const blockedByForeignHost =
        existingHost !== null &&
        (!priorPidRecord ||
          existingHost.mode !== 'daemon' ||
          existingHost.pid !== priorPidRecord.pid ||
          existingHost.instanceId !== priorPidRecord.instanceId);
      if (
        !blockedByForeignHost &&
        !(await runDaemonAuthPreflight({
          options,
          pairedWorkspace: effectivePairedWorkspace,
          machineName: effectiveMachineName,
          platformKind,
        }))
      ) {
        return;
      }
      if (!blockedByForeignHost && !(await persistExplicitServiceMode(options))) return;

      captureDaemonEvent('daemon_restart_requested');
      const runningProbeHealth = await fetchLocalProbeHealth();
      const versionMismatchHealth =
        runningProbeHealth && runningProbeHealth.cliVersion !== version ? runningProbeHealth : null;
      if (versionMismatchHealth) {
        console.log(
          `Running daemon uses lody v${versionMismatchHealth.cliVersion}; current CLI is v${version}. Restarting with current CLI.`
        );
      }

      const stopResult = await stopDaemonProcess();
      captureDaemonEvent('daemon_stop_result', { result: stopResult.status, via: 'restart' });
      if (stopResult.status === 'not_running') {
        console.log('No daemon was running.');
      } else if (stopResult.status === 'stale_pid_file') {
        console.log(`Daemon ownership was absent; ignored stale PID record ${stopResult.pid}.`);
      } else if (stopResult.status === 'stopped') {
        console.log(`Daemon (PID ${stopResult.pid}) accepted the authenticated shutdown request.`);
        console.log('Daemon stopped successfully.');
      } else if (stopResult.status === 'timeout') {
        console.log(
          `Daemon (PID ${stopResult.pid}) did not finish stopping in time. Check ${chalk.yellow('lody daemon status')} and ${chalk.yellow('lody daemon logs')} before retrying; avoid killing only the watchdog PID while its worker is draining.`
        );
        await exitDaemonCommand(1);
        return;
      } else if (stopResult.status === 'host_mismatch') {
        console.error(
          `Refusing to stop: the local agent Host is owned by ${stopResult.host.mode} process ${stopResult.host.pid}, not the recorded daemon (PID ${stopResult.pid}).`
        );
        await exitDaemonCommand(1);
        return;
      } else {
        console.error(`Failed to stop daemon: ${stopResult.errorMessage}`);
        await exitDaemonCommand(1);
        return;
      }

      console.log('Starting daemon...');
      const readiness = await checkDaemonStartReadiness();
      if (await reportDaemonStartBlocked(readiness, { restart: true })) {
        return;
      }

      captureDaemonEvent('daemon_start_requested', { via: 'restart' });
      const startResult = await startDaemonProcess(passthroughArgs);
      if (startResult.status !== 'started') {
        await reportStartFailure(startResult, 'restart');
        return;
      }

      captureDaemonEvent('daemon_start_succeeded', { via: 'restart' });
      console.log(`Daemon started (PID ${startResult.pid})`);
      printStartTips();
      await exitDaemonCommand(0);
      return;
    })
  );
