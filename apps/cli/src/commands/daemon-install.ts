import { randomUUID } from 'node:crypto';
import { fetchCliRuntimeState } from '@lody/cli-supervisor';
import { MACHINE_PAIRING_TOKEN_PREFIX, type CliRuntimeState } from '@lody/shared';
import {
  inspectLocalCliHost,
  requestLocalCliHostUpgrade,
  type LocalCliHostRecord,
} from '@lody/shared/node/local-cli-host-lease';
import {
  detectRunningRustDaemon,
  formatRustDaemonOwnershipMessage,
} from '@/lib/rust-daemon-detect';
import { createInterface } from 'node:readline/promises';
import { statSync } from 'node:fs';
import path from 'node:path';
import { runCommandTextLegacy, terminatePidLegacy } from '@lody/shared/node/process';
import { toShared } from '@/platform/process-options';
import { readPidFileRecord, stopDaemonProcess } from './daemon-shared';
import { Command } from 'commander';
import {
  describeDaemonAutostart,
  extractAutostartLingerWarning,
  registerDaemonAutostart,
  runInstallCommand,
} from './daemon-autostart';
import { COMMAND_SHIM_RECEIPT } from '@/lib/managed-uninstall';
import { AuthClient, performLoginWithAuthCredential } from '@/lib/auth';
import { getCliPlatformKind } from '@/lib/cli-platform';
import { getLogger } from '@/utils/logger';
import { ensureDaemonBackendAuth } from './daemon-auth-preflight';
import { clearDaemonServiceMode, readDaemonServiceMode } from './daemon-service-mode';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import {
  getSeaContext,
  installFixedServiceEntry,
  managedDaemonRoot,
  publishManagedInstallation,
  readManagedOperation,
  writeManagedRecord,
} from '@/lib/managed-daemon-release';
import { installCommandShim } from '@/lib/command-shim';

/** An expected installer outcome the owner can act on; printed without a stack or crash report. */
export class InstallActionRequiredError extends Error {
  override name = 'InstallActionRequiredError';
}

/** Explicit local migration boundary. Never rewrite arbitrary user-owned services. */
export const daemonInstallCommand = new Command('install')
  .description('Install this SEA as the fixed managed daemon service entry')
  .option('--auth <credential>', 'Connect using a machine pairing token or CLI API key')
  .option('--start', 'Start the installed fixed entry and wait for daemon readiness')
  .option('--autostart', 'Register this fixed entry for the next login or boot')
  .option('--replace', 'Stop a running Lody (daemon, desktop app or terminal) without asking')
  .option('--no-modify-path', 'Install the lody command without changing PATH or shell profiles')
  .option(
    '--e2ee-offer <payload>',
    'Pair this machine with an encrypted workspace using the command from Lody, then run it in the background'
  )
  .action(async (options: InstallOptions & { modifyPath?: boolean }) => {
    try {
      const code = await installManagedDaemon({
        ...options,
        noModifyPath: options.modifyPath === false,
      });
      if (code !== 0) process.exitCode = code;
    } catch (error) {
      if (!(error instanceof InstallActionRequiredError)) throw error;
      console.error(error.message);
      process.exitCode = 1;
    }
  });

type InstallOptions = {
  auth?: string;
  start?: boolean;
  autostart?: boolean;
  replace?: boolean;
  noModifyPath?: boolean;
  /** The encoded remote-machine offer; it holds the claim secret, so it is never persisted. */
  e2eeOffer?: string;
};

/** Owner interaction and process control; replaceable in tests. */
export type InstallHostPorts = {
  interactive: boolean;
  confirm: (question: string) => Promise<boolean>;
  /** True when this profile's daemon PID record identifies `host`, so it can be stopped. */
  ownsDaemon: (host: LocalCliHostRecord) => boolean;
  stopDaemon: typeof stopDaemonProcess;
  /** SIGTERM, then SIGKILL after the daemon drain budget; resolves once it is gone. */
  terminate: (pid: number) => Promise<void>;
  /** The process runs as this OS user, so ending it cannot reach another account. */
  ownedByCurrentUser: (pid: number) => Promise<boolean>;
  /** Local probe reader used to confirm cloud readiness after a pairing install. */
  fetchRuntimeState?: () => Promise<CliRuntimeState | null>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  pairingCloudTimeoutMs?: number;
  pairingCloudPollIntervalMs?: number;
};

// The daemon Supervisor drains its Worker for 30 seconds, then confirms exit within 5.
const TERMINATION_POLICY = { graceMs: 36_000, killWaitMs: 5_000 };
const PAIRING_CLOUD_CONNECTION_TIMEOUT_MS = 15_000;
const PAIRING_CLOUD_CONNECTION_POLL_MS = 500;

const defaultHostPorts: InstallHostPorts = {
  interactive: !!process.stdin.isTTY && !!process.stdout.isTTY,
  confirm: async (question) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    // Without a listener, Ctrl+C would only pause the stream and leave the question pending.
    const cancel = new AbortController();
    rl.once('SIGINT', () => cancel.abort());
    try {
      const answer = await rl.question(`${question} [Y/n] `, { signal: cancel.signal });
      return ['', 'y', 'yes'].includes(answer.trim().toLowerCase());
    } catch {
      return false;
    } finally {
      rl.close();
    }
  },
  ownsDaemon: (host) => {
    const record = readPidFileRecord();
    return (
      host.mode === 'daemon' && record?.pid === host.pid && record.instanceId === host.instanceId
    );
  },
  stopDaemon: stopDaemonProcess,
  terminate: (pid) => terminatePidLegacy(pid, TERMINATION_POLICY, toShared()),
  ownedByCurrentUser: async (pid) => {
    // Windows Host endpoints are per-user named pipes.
    const uid = process.getuid?.();
    if (uid === undefined) return true;
    try {
      if (process.platform === 'linux') return statSync(`/proc/${pid}`).uid === uid;
      const result = await runCommandTextLegacy(
        { command: 'ps', args: ['-o', 'uid=', '-p', String(pid)], timeout: 5000, check: 'exit-0' },
        toShared()
      );
      return result.stdout.trim() === String(uid);
    } catch {
      return false;
    }
  },
};

export function describeHost(host: LocalCliHostRecord): { name: string; howToStop: string } {
  switch (host.mode) {
    case 'electron':
      return { name: 'Lody desktop app', howToStop: 'quit it' };
    case 'foreground':
      return { name: 'Lody (`lody start`)', howToStop: 'press Ctrl+C in its terminal' };
    default:
      return { name: 'Lody daemon', howToStop: 'run `lody daemon stop`' };
  }
}

const sameHost = (a: LocalCliHostRecord | null, b: LocalCliHostRecord) =>
  a?.pid === b.pid && a.instanceId === b.instanceId;

/**
 * Only one Host may run per user. After the owner agrees (or passes `--replace`),
 * this profile's own daemon is stopped through its authenticated control channel;
 * any other Host, or a daemon that did not stop, is terminated by pid. The pid is
 * re-read from the live Host right before signalling and must belong to this OS user.
 */
async function releaseExistingHost(
  host: LocalCliHostRecord,
  options: InstallOptions,
  ports: InstallHostPorts
): Promise<void> {
  const { name, howToStop } = describeHost(host);
  const running = `${name} is running (PID ${host.pid}).`;
  const manual = `To stop it yourself, ${howToStop}, then rerun the installer.`;
  const afterwards =
    options.e2eeOffer === undefined
      ? ''
      : ' Afterwards Lody on this machine serves only the encrypted workspace being paired.';
  const agreed =
    options.replace ||
    (ports.interactive && (await ports.confirm(`${running}${afterwards} Stop it and continue?`)));
  if (!agreed)
    throw new InstallActionRequiredError(
      ports.interactive
        ? `Cancelled. ${manual}`
        : `${running} Rerun with --replace (PowerShell: -Replace) to stop it. ${manual}`
    );
  console.log(`Stopping ${name}...`);
  if (ports.ownsDaemon(host)) await ports.stopDaemon();
  if (sameHost(await inspectLocalCliHost(), host)) {
    if (!(await ports.ownedByCurrentUser(host.pid)))
      throw new InstallActionRequiredError(
        `${running} It belongs to another OS user and was not stopped.`
      );
    try {
      await ports.terminate(host.pid);
    } catch {
      throw new InstallActionRequiredError(`Could not stop ${name}. ${manual}`);
    }
  }
  const restarted = await inspectLocalCliHost();
  if (restarted)
    throw new InstallActionRequiredError(
      sameHost(restarted, host)
        ? `Could not stop ${name}. ${manual}`
        : `Lody restarted (PID ${restarted.pid}), probably from a system service. Stop that service, then rerun the installer.`
    );
}

/** Refuses an unusable command before anything is stopped or installed. */
async function checkE2eeOffer(options: InstallOptions & { e2eeOffer: string }): Promise<void> {
  if (getCliPlatformKind() !== 'cloud')
    throw new Error('--e2ee-offer is unavailable in the local product');
  if (options.auth !== undefined || options.start || options.autostart)
    throw new InstallActionRequiredError(
      '--e2ee-offer pairs, starts and registers this machine itself; it cannot be combined with --auth, --start or --autostart.'
    );
  const [{ decodeRemoteMachineOffer }, { formatMachinePairingError }] = await Promise.all([
    import('@/lib/e2ee/remote-pairing'),
    import('./machine-pair'),
  ]);
  const offer = await decodeRemoteMachineOffer(options.e2eeOffer).catch(() => null);
  if (!offer)
    throw new InstallActionRequiredError(formatMachinePairingError('e2ee_pairing_invalid_command'));
  if (offer.expiresAt <= Date.now())
    throw new InstallActionRequiredError(
      formatMachinePairingError('e2ee_pairing_expired_create_new_command')
    );
}

async function waitForPairingCloudConnection(
  ports: InstallHostPorts
): Promise<
  | { status: 'connected' }
  | { status: 'rejected'; detail?: string }
  | { status: 'pending'; detail?: string }
> {
  const fetchState = ports.fetchRuntimeState ?? (() => fetchCliRuntimeState({ timeoutMs: 1_000 }));
  const now = ports.now ?? Date.now;
  const sleep =
    ports.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }));
  const timeoutMs = ports.pairingCloudTimeoutMs ?? PAIRING_CLOUD_CONNECTION_TIMEOUT_MS;
  const pollIntervalMs = ports.pairingCloudPollIntervalMs ?? PAIRING_CLOUD_CONNECTION_POLL_MS;
  const deadline = now() + timeoutMs;
  let lastState: CliRuntimeState | null = null;

  for (;;) {
    lastState = await fetchState().catch(() => null);
    if (
      lastState?.backend?.authorization === 'authorized' &&
      lastState.backend.connection === 'connected'
    ) {
      return { status: 'connected' };
    }
    if (lastState?.backend?.authorization === 'rejected') {
      const authIssue = lastState.issues.find((issue) => issue.code === 'auth_token_invalid');
      return { status: 'rejected', detail: authIssue?.message };
    }
    const remaining = deadline - now();
    if (remaining <= 0) {
      const subscriptionIssue = lastState?.issues.find(
        (issue) => issue.code === 'workspace_subscription_error'
      );
      return { status: 'pending', detail: subscriptionIssue?.message };
    }
    await sleep(Math.min(pollIntervalMs, remaining));
  }
}

/** Returns the exit code; only encrypted pairing can end non-zero without throwing. */
export async function installManagedDaemon(
  options: InstallOptions,
  ports: InstallHostPorts = defaultHostPorts
): Promise<number> {
  const context = getSeaContext();
  if (!context)
    throw new Error('Run the downloaded SEA installer; npm keeps its JavaScript entry.');
  if (options.auth && getCliPlatformKind() !== 'cloud')
    throw new Error('--auth is unavailable in the local product');
  if (options.auth !== undefined && !options.auth.trim())
    throw new Error('Missing --auth credential');
  const e2eeOffer = options.e2eeOffer;
  if (e2eeOffer !== undefined) await checkE2eeOffer({ ...options, e2eeOffer });
  let pairedService: ReturnType<typeof readDaemonServiceMode> = null;
  try {
    if (options.auth === undefined && e2eeOffer === undefined)
      pairedService = readDaemonServiceMode();
  } catch (error) {
    throw new InstallActionRequiredError(error instanceof Error ? error.message : String(error));
  }
  const rustDaemon = await detectRunningRustDaemon();
  if (rustDaemon) {
    throw new InstallActionRequiredError(formatRustDaemonOwnershipMessage(rustDaemon));
  }
  const host = await inspectLocalCliHost();
  // Still starting, so it has no control socket to detect yet. This installer cannot stop it.
  if (host?.runtime === 'rust') {
    throw new InstallActionRequiredError(
      `Another Lody engine is running (PID ${host.pid}). Stop it, then rerun the installer.`
    );
  }
  if (host) await releaseExistingHost(host, options, ports);
  {
    const service = await installFixedServiceEntry(context.capsulePath);
    await writeManagedRecord(path.join(managedDaemonRoot(), 'selected.json'), {
      format: 1,
      digest: null,
    });
    await publishManagedInstallation(context.metadata.product, service);
    const isE2eeOffer = e2eeOffer !== undefined;
    if (!isE2eeOffer) {
      console.log(`Installed Lody ${context.metadata.version}: ${service}`);
    }
    let shimPath: string | null = null;
    let pathHint: string | undefined;
    let autostart = 'not registered';
    let autostartLingerWarning: string | null = null;
    try {
      const shim = await installCommandShim(service, { noModifyPath: options.noModifyPath });
      if (shim.status === 'installed') {
        await writeManagedRecord(path.join(managedDaemonRoot(), COMMAND_SHIM_RECEIPT), {
          format: 1,
          pathModified: shim.pathModified,
        });
        shimPath = shim.path;
        if (shim.pathOnPath) {
          if (!isE2eeOffer) {
            console.log(`Installed command shim: ${shim.path}`);
            console.log("Run 'lody --help' to get started.");
          }
        } else if (shim.pathModified) {
          pathHint =
            process.platform === 'win32'
              ? 'Open a new terminal to use `lody`.'
              : 'Open a new terminal (or run `exec $SHELL`) to use `lody`.';
          if (!isE2eeOffer) {
            console.log(`Installed command shim: ${shim.path}`);
            console.log(pathHint);
          }
        } else {
          pathHint =
            process.platform === 'win32'
              ? `Manually add ${shim.binDir} to your user PATH.`
              : `Add this line to your shell profile: export PATH="${shim.binDir}:$PATH"`;
          if (!isE2eeOffer) {
            console.log(`Installed command shim: ${shim.path}`);
            console.log(pathHint);
          }
        }
      }
    } catch (error) {
      console.warn(`Could not install the lody command shim or update PATH: ${String(error)}`);
    }
    if (e2eeOffer !== undefined) {
      const { pairMachineWithOffer } = await import('./machine-pair');
      return pathHint
        ? pairMachineWithOffer(e2eeOffer, { pathHint })
        : pairMachineWithOffer(e2eeOffer);
    }
    if (options.auth || (options.start && !pairedService && getCliPlatformKind() === 'cloud')) {
      const logger = getLogger('daemon-install');
      const authClient = new AuthClient(logger);
      if (options.auth) {
        const login = await performLoginWithAuthCredential(authClient, logger, {
          credential: options.auth,
        });
        if (!login.success)
          throw new InstallActionRequiredError(
            `Installed, but pairing failed: ${login.error}\nCreate a new pairing command in Lody and run it.`
          );
        clearDaemonServiceMode();
      } else {
        const preflight = await ensureDaemonBackendAuth({ authClient, logger });
        if (preflight.status === 'failed')
          throw new InstallActionRequiredError(
            `Installed, but sign-in failed: ${preflight.message}`
          );
      }
    }
    if (options.autostart) {
      try {
        const registered = await registerDaemonAutostart({ service, dataDir: getLodyDataDir() });
        if (typeof registered === 'string') {
          autostartLingerWarning = extractAutostartLingerWarning(registered);
          console.log(registered.split('\n')[0] ?? registered);
        }
        autostart = describeDaemonAutostart({ service, dataDir: getLodyDataDir() });
      } catch {
        console.warn(
          'Automatic startup could not be registered. The daemon can still run now; configure your user service with the installed fixed entry for future boots.'
        );
      }
    }
    const commandLabel = shimPath ? 'lody' : `"${service}"`;
    if (options.start) {
      try {
        await runInstallCommand(service, ['daemon', 'start', '--skip-auth-check'], 240000);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new InstallActionRequiredError(
          `Installed${options.auth ? ' and signed in' : ''}, but the daemon did not finish starting: ${detail}\nCheck \`${commandLabel} daemon logs\`, then retry with \`${commandLabel} daemon restart\`.`
        );
      }
      if (
        options.auth?.trim().startsWith(MACHINE_PAIRING_TOKEN_PREFIX) &&
        getCliPlatformKind() === 'cloud'
      ) {
        const cloudReadiness = await waitForPairingCloudConnection(ports);
        if (cloudReadiness.status === 'rejected') {
          console.warn(
            `The daemon started locally, but Lody Cloud rejected the machine credential${cloudReadiness.detail ? ` (${cloudReadiness.detail})` : ''}. Create a new pairing command in Lody and run \`${commandLabel} daemon restart --auth <token>\`.`
          );
        } else if (cloudReadiness.status === 'pending') {
          console.warn(
            `The daemon started locally, but has not finished connecting to Lody Cloud yet${cloudReadiness.detail ? ` (${cloudReadiness.detail})` : ''}. It keeps retrying in the background; if the Lody app stays on "Machine is signing in", check outbound HTTPS/WebSocket connectivity and run \`${commandLabel} daemon status\`, \`${commandLabel} daemon logs\`, or \`${commandLabel} daemon restart\`.`
          );
        }
      }
    } else console.log(`Start this fixed entry with: "${service}" daemon start`);
    if (!options.autostart)
      console.log(
        'Use the installed absolute executable with daemon-runner in your user service; preserve LODY_DATA_DIR.'
      );
    console.log(
      [
        '',
        'Lody is installed:',
        `  Program:   ${managedDaemonRoot()}`,
        `  Command:   ${shimPath ?? `"${service}" (no lody command shim)`}`,
        `  Data:      ${getLodyDataDir()}`,
        `  Autostart: ${autostart}`,
        ...(autostartLingerWarning ? [`  Warning:   ${autostartLingerWarning}`] : []),
        `To uninstall: ${commandLabel} uninstall  (keeps your data; add --purge to delete it)`,
      ].join('\n')
    );
  }
  return 0;
}

export const daemonUpdateStatusCommand = new Command('update-status')
  .description('Read the durable managed daemon update outcome')
  .option('--request-id <id>', 'Read one accepted operation, including older outcomes')
  .action(async (options: { requestId?: string }) => {
    console.log(JSON.stringify(await readManagedOperation(options.requestId)));
  });

export type ManagedDaemonUpgradeRequest = {
  targetVersion: string;
  channel: string;
  immediate?: boolean;
  allowChannelChange?: boolean;
  allowDowngrade?: boolean;
};

export async function requestManagedDaemonUpgrade(
  options: ManagedDaemonUpgradeRequest,
  requestId: string = randomUUID()
): Promise<string> {
  const record = readPidFileRecord();
  if (!record) throw new Error('Managed daemon is not running');
  const { ManagedDaemonUpgradeOptionsSchema } = await import('@lody/shared');
  const upgrade = ManagedDaemonUpgradeOptionsSchema.parse({
    protocol: 1,
    channel: options.channel,
    switchPolicy: options.immediate ? 'immediate' : 'when-idle',
    confirmChannelChange: !!options.allowChannelChange,
    confirmDowngrade: !!options.allowDowngrade,
  });
  const result = await requestLocalCliHostUpgrade({
    instanceId: record.instanceId,
    token: record.controlToken,
    expectedPid: record.pid,
    expectedMode: 'daemon',
    requestId,
    targetVersion:
      options.targetVersion === 'latest' && options.channel !== 'stable'
        ? options.channel
        : options.targetVersion,
    upgrade,
    timeoutMs: 11 * 60_000,
  });
  if (!result.ok)
    throw new Error(`Update outcome may be unconfirmed (${requestId}): ${result.error}`);
  return requestId;
}

export const daemonUpgradeCommand = new Command('upgrade')
  .description('Prepare a checksummed managed daemon update; wait for idle by default')
  .option('--target-version <version>', 'Exact version or latest', 'latest')
  .option('--channel <channel>', 'stable, next or nightly', 'stable')
  .option('--immediate', 'Interrupt running tasks after preparation')
  .option('--allow-channel-change', 'Confirm switching the installed channel')
  .option('--allow-downgrade', 'Confirm installing an older compatible version')
  .action(async (options: ManagedDaemonUpgradeRequest) => {
    const requestId = await requestManagedDaemonUpgrade(options);
    console.log(
      `Update prepared and queued: ${requestId}. Use daemon update-status --request-id ${requestId} to observe the actual outcome.`
    );
  });
