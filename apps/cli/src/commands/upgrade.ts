import { realpathSync } from 'node:fs';
import { Command } from 'commander';
import { isDaemonVersionDowngrade } from '@lody/shared';
import { inspectLocalCliHost, type LocalCliHostMode } from '@lody/shared/node/local-cli-host-lease';
import { runCommandTextLegacy, startProcessLegacy } from '@lody/shared/node/process';
import { toShared } from '@/platform/process-options';
import { version } from '@/pkg';
import { getCliPlatformKind } from '@/lib/cli-platform';
import { fetchLocalProbeHealth } from '@/lib/local-probe-health';
import { npmInstallationChannel } from '@/lib/managed-daemon-migration';
import {
  getSeaContext,
  managedDaemonRoot,
  npmMigrationTrust,
  prepareManagedRelease,
  readManagedOperation,
  resolveManagedRelease,
  resolvePublishedManagedService,
  type ManagedDaemonOperation,
  type ReleaseTrust,
} from '@/lib/managed-daemon-release';
import {
  classifyCliInstallation,
  npmUpgradeSpec,
  packageManagerInstallCommand,
  resolveNpmPackageVersion,
  type CliInstallation,
  type ReleaseChannel,
} from '@/lib/cli-self-upgrade';
import { getDesktopBuildDescription } from '@/utils/desktop-build';
import { readPidFileRecord, resolveLodyBin, stopDaemonProcess } from './daemon-shared';
import {
  InstallActionRequiredError,
  requestManagedDaemonUpgrade,
  type ManagedDaemonUpgradeRequest,
} from './daemon-install';

export type UpgradeOptions = {
  targetVersion: string;
  channel?: ReleaseChannel;
  immediate?: boolean;
  allowChannelChange?: boolean;
  allowDowngrade?: boolean;
  /** `--no-daemon`: upgrade only the CLI and leave a running daemon untouched. */
  daemon: boolean;
};

export type LocalHostState =
  | { status: 'none' }
  | {
      status: 'daemon';
      version: string | null;
      /** Recorded start arguments; null when the running runner predates the record. */
      startArgs: string[] | null;
    }
  | { status: 'other'; mode: LocalCliHostMode; pid: number };

/** Process, network and filesystem effects; replaceable in tests. */
export type UpgradePorts = {
  platform: NodeJS.Platform;
  cliVersion: string;
  installedChannel: ReleaseChannel;
  log: (message: string) => void;
  warn: (message: string) => void;
  detectInstallation: () => Promise<CliInstallation>;
  /** True when daemon starts on this machine run the managed fixed service entry. */
  managedServicePublished: () => boolean;
  inspectHost: () => Promise<LocalHostState>;
  resolveNpmVersion: (spec: string) => Promise<string>;
  /** Runs with inherited stdio; rejects on a non-zero exit. */
  runPackageManager: (command: string, args: readonly string[]) => Promise<void>;
  /** Version reported by the `lody` the user's PATH resolves, or null. */
  probeLodyOnPath: () => Promise<string | null>;
  /** Runs the `lody` on PATH with inherited stdio and resolves with its exit code. */
  runLodyOnPath: (args: readonly string[]) => Promise<number | null>;
  stopDaemon: () => Promise<{ status: string }>;
  resolveManagedVersion: (target: string, channel: ReleaseChannel) => Promise<string>;
  requestManagedUpgrade: (request: ManagedDaemonUpgradeRequest) => Promise<string>;
  readOperation: (requestId: string) => Promise<ManagedDaemonOperation | null>;
  /** Download and verify a release, then run its own `daemon install`. */
  installManagedRelease: (targetVersion: string, channel: ReleaseChannel) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
};

const OPERATION_POLL_MS = 1_000;
// A prepared update still `waiting` after this long is waiting for active turns.
const IDLE_WAIT_REPORT_MS = 10_000;
const SWITCH_DEADLINE_MS = 5 * 60_000;

const hostName = (mode: LocalCliHostMode) =>
  mode === 'electron'
    ? 'The Lody desktop app'
    : mode === 'foreground'
      ? 'A foreground `lody start`'
      : 'Another Lody daemon';

function checkTargetVersion(
  current: string | null,
  target: string,
  options: UpgradeOptions,
  subject: string
): 'current' | 'upgrade' {
  if (current === target) return 'current';
  if (current && isDaemonVersionDowngrade(current, target) && !options.allowDowngrade)
    throw new InstallActionRequiredError(
      `${subject} v${current} is newer than v${target}. Rerun with --allow-downgrade to install the older version.`
    );
  return 'upgrade';
}

async function waitForManagedOutcome(
  requestId: string,
  targetVersion: string,
  ports: UpgradePorts
): Promise<void> {
  const started = ports.now();
  const status = `lody daemon update-status --request-id ${requestId}`;
  for (;;) {
    const operation = await ports.readOperation(requestId);
    const phase = operation?.phase;
    if (phase === 'applied') {
      ports.log(`Daemon upgraded to v${operation?.targetVersion ?? targetVersion} and restarted.`);
      return;
    }
    if (phase === 'rolled-back' || phase === 'failed')
      throw new InstallActionRequiredError(
        `Daemon update ${phase}; the previous release keeps running. Details: ${status}`
      );
    // The watchdog could not prove the candidate stopped or restore the previous
    // release, so the daemon may not be running at all.
    if (phase === 'blocked')
      throw new InstallActionRequiredError(
        `Daemon update recovery is blocked and the daemon may be stopped. Check lody daemon status and follow "Recovering blocked ownership locally" in the managed daemon packaging guide. Details: ${status}`
      );
    const elapsed = ports.now() - started;
    if (phase === 'waiting' && elapsed >= IDLE_WAIT_REPORT_MS) {
      ports.log(
        `Daemon v${targetVersion} is prepared and will restart once active tasks finish (rerun with --immediate to interrupt them). Track it with: ${status}`
      );
      return;
    }
    if (elapsed >= SWITCH_DEADLINE_MS) {
      ports.warn(`Daemon update is still ${phase ?? 'pending'}. Track it with: ${status}`);
      return;
    }
    await ports.sleep(OPERATION_POLL_MS);
  }
}

async function upgradeManaged(
  options: UpgradeOptions,
  channel: ReleaseChannel,
  host: LocalHostState,
  cliIsManaged: boolean,
  ports: UpgradePorts
): Promise<void> {
  if (host.status === 'other')
    throw new InstallActionRequiredError(
      `${hostName(host.mode)} (PID ${host.pid}) owns the local runtime. Stop it, then rerun lody upgrade.`
    );
  if (host.status === 'daemon' && !options.daemon)
    throw new InstallActionRequiredError(
      'The managed CLI and daemon share one installation; omit --no-daemon to upgrade it.'
    );
  const target = await ports.resolveManagedVersion(options.targetVersion, channel);
  const current = host.status === 'daemon' ? host.version : cliIsManaged ? ports.cliVersion : null;
  if (checkTargetVersion(current, target, options, 'Managed Lody') === 'current') {
    ports.log(`Managed Lody is already up to date (v${target}).`);
    return;
  }
  if (host.status === 'daemon') {
    ports.log(`Upgrading the running daemon to v${target}...`);
    const requestId = await ports.requestManagedUpgrade({
      targetVersion: target,
      channel,
      immediate: options.immediate,
      allowChannelChange: options.allowChannelChange,
      allowDowngrade: options.allowDowngrade,
    });
    await waitForManagedOutcome(requestId, target, ports);
    return;
  }
  // No Host runs, so the release's own installer replaces the fixed entry and
  // resets the selection; it refuses or asks if a Host appears meanwhile.
  ports.log(`Installing Lody v${target}...`);
  await ports.installManagedRelease(target, channel);
}

async function restartNpmDaemon(
  expectedVersion: string,
  startArgs: readonly string[],
  ports: UpgradePorts
): Promise<void> {
  const onPath = await ports.probeLodyOnPath();
  const manual = `lody daemon restart${startArgs.length ? ` ${startArgs.join(' ')}` : ''}`;
  if (onPath !== expectedVersion) {
    ports.warn(
      `The lody on your PATH reports ${onPath ? `v${onPath}` : 'no version'}, not the upgraded v${expectedVersion}. Restart the daemon with the upgraded CLI: ${manual}`
    );
    return;
  }
  ports.log(`Restarting the daemon with v${onPath}...`);
  // `daemon restart` starts a stopped daemon too, and skips the start-time auth preflight.
  const code = await ports.runLodyOnPath(['daemon', 'restart', ...startArgs]);
  if (code !== 0)
    throw new InstallActionRequiredError(
      `Daemon restart failed. Check lody daemon status and lody daemon logs, then run: ${manual}`
    );
}

const UNRECORDED_START_ARGS =
  'The running daemon was started by an older lody that did not record its start options, so it cannot be restarted with them automatically.';

async function upgradePackageManager(
  installation: Extract<CliInstallation, { kind: 'package-manager' }>,
  options: UpgradeOptions,
  channel: ReleaseChannel,
  host: LocalHostState,
  managedDaemon: boolean,
  ports: UpgradePorts
): Promise<void> {
  const spec = npmUpgradeSpec(options.targetVersion, channel);
  let target = spec;
  if (options.targetVersion === 'latest') {
    try {
      target = await ports.resolveNpmVersion(spec);
    } catch (error) {
      throw new InstallActionRequiredError(
        `Could not resolve lody@${spec} (${error instanceof Error ? error.message : String(error)}). Retry, or pass --target-version <version>.`
      );
    }
  }
  const daemon = options.daemon && !managedDaemon && host.status === 'daemon' ? host : null;
  if (checkTargetVersion(ports.cliVersion, target, options, 'Lody') === 'current') {
    ports.log(`Lody CLI is already up to date (v${target}).`);
    if (daemon?.version && daemon.version !== target) {
      ports.log(`The running daemon uses v${daemon.version}.`);
      if (daemon.startArgs) await restartNpmDaemon(target, daemon.startArgs, ports);
      else
        ports.warn(`${UNRECORDED_START_ARGS} Restart it yourself: lody daemon restart <options>`);
    }
    return;
  }
  // Windows cannot replace files a running daemon holds open, so stop it first.
  const stopFirst = daemon !== null && ports.platform === 'win32';
  if (stopFirst && !daemon.startArgs)
    throw new InstallActionRequiredError(
      `${UNRECORDED_START_ARGS} Run lody daemon stop, rerun lody upgrade, then start it again with its original options.`
    );
  if (stopFirst) {
    ports.log('Stopping the daemon before replacing its files...');
    const stop = await ports.stopDaemon();
    if (stop.status !== 'stopped' && stop.status !== 'not_running')
      throw new InstallActionRequiredError(
        `Could not stop the daemon (${stop.status}). Run lody daemon stop, then rerun lody upgrade.`
      );
  }
  const install = packageManagerInstallCommand(installation.manager, target);
  ports.log(`Running: ${install.command} ${install.args.join(' ')}`);
  try {
    await ports.runPackageManager(install.command, install.args);
  } catch (error) {
    if (stopFirst && daemon.startArgs) {
      ports.warn('Upgrade failed; starting the previous daemon again.');
      await ports.runLodyOnPath(['daemon', 'restart', ...daemon.startArgs]);
    }
    throw new InstallActionRequiredError(
      `${install.command} could not install lody@${target}: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  ports.log(`Lody CLI upgraded to v${target}.`);
  if (!daemon) return;
  if (daemon.startArgs) await restartNpmDaemon(target, daemon.startArgs, ports);
  else ports.warn(`${UNRECORDED_START_ARGS} Restart it yourself: lody daemon restart <options>`);
}

export async function runCliUpgrade(options: UpgradeOptions, ports: UpgradePorts): Promise<void> {
  const installation = await ports.detectInstallation();
  switch (installation.kind) {
    case 'desktop':
      throw new InstallActionRequiredError(
        'This lody is bundled with the Lody desktop app; update the app instead.'
      );
    case 'npx':
      throw new InstallActionRequiredError(
        'This lody runs from the npx cache. Run `npx lody@latest` to use the newest version, or install it globally with `npm install --global lody`.'
      );
    case 'unknown':
      throw new InstallActionRequiredError(
        `Cannot tell how lody at ${installation.entry} was installed; upgrade it with the tool that installed it.`
      );
  }
  const cliIsManaged = installation.kind === 'managed';
  // The `lody` command runs the fixed service entry, which cannot replace itself while running.
  if (cliIsManaged && ports.platform === 'win32')
    throw new InstallActionRequiredError(
      'On Windows, upgrade the standalone installation by rerunning the PowerShell installer from Lody.'
    );
  const channel = options.channel ?? ports.installedChannel;
  const managedDaemon = cliIsManaged || ports.managedServicePublished();
  if (channel !== ports.installedChannel) {
    if (!options.allowChannelChange)
      throw new InstallActionRequiredError(
        `This installation follows the ${ports.installedChannel} channel. Rerun with --allow-channel-change to switch to ${channel}.`
      );
    // Each channel publishes a separate distribution that a fixed entry does not follow.
    if (managedDaemon)
      throw new InstallActionRequiredError(
        `The managed daemon installs one channel. Rerun the Lody installer with --channel ${channel} to switch.`
      );
  }
  const host = await ports.inspectHost();
  if (installation.kind === 'package-manager')
    await upgradePackageManager(installation, options, channel, host, managedDaemon, ports);
  if (managedDaemon && (cliIsManaged || (options.daemon && host.status !== 'other')))
    await upgradeManaged(options, channel, host, cliIsManaged, ports);
  else if (options.daemon && host.status === 'other')
    ports.log(`${hostName(host.mode)} (PID ${host.pid}) keeps its version until it restarts.`);
}

function product(): 'lody-cloud' | 'lody-oss' {
  return getCliPlatformKind() === 'cloud' ? 'lody-cloud' : 'lody-oss';
}

function releaseTrust(channel: ReleaseChannel): ReleaseTrust {
  return getSeaContext() ?? npmMigrationTrust(product(), channel);
}

async function npmGlobalRoot(): Promise<string | null> {
  try {
    const result = await runCommandTextLegacy(
      { command: 'npm', args: ['root', '--global'], timeout: 15_000, check: 'exit-0' },
      toShared()
    );
    return realpathSync(result.stdout.trim());
  } catch {
    return null;
  }
}

function realEntry(): string {
  const entry = resolveLodyBin();
  try {
    return realpathSync(entry);
  } catch {
    return entry;
  }
}

async function runInherited(command: string, args: readonly string[]): Promise<number | null> {
  const handle = startProcessLegacy(
    {
      command,
      args,
      options: { env: process.env, stdio: 'inherit', windowsHide: true },
      processGroup: false,
    },
    toShared()
  );
  const exit = await handle.exited;
  return exit.code;
}

const defaultPorts = (): UpgradePorts => ({
  platform: process.platform,
  cliVersion: version,
  installedChannel: getSeaContext()?.metadata.channel ?? npmInstallationChannel(version),
  log: (message) => console.log(message),
  warn: (message) => console.warn(message),
  detectInstallation: async () => {
    const entry = realEntry();
    const sea = getSeaContext() !== null;
    const desktop = getDesktopBuildDescription() !== null;
    const needsNpmRoot = !sea && !desktop && /[\\/]node_modules[\\/]lody[\\/]/i.test(entry);
    return classifyCliInstallation({
      entry,
      platform: process.platform,
      desktop,
      sea,
      managedRoot: managedDaemonRoot(),
      npmGlobalRoot: needsNpmRoot ? await npmGlobalRoot() : null,
    });
  },
  managedServicePublished: () =>
    process.platform !== 'win32' && resolvePublishedManagedService(product()) !== null,
  inspectHost: async () => {
    const host = await inspectLocalCliHost();
    if (!host) return { status: 'none' };
    const record = readPidFileRecord();
    if (host.mode !== 'daemon' || record?.pid !== host.pid || record.instanceId !== host.instanceId)
      return { status: 'other', mode: host.mode, pid: host.pid };
    return {
      status: 'daemon',
      version: (await fetchLocalProbeHealth())?.cliVersion ?? null,
      startArgs: record.startArgs ?? null,
    };
  },
  resolveNpmVersion: (spec) =>
    resolveNpmPackageVersion(spec, { registry: process.env.npm_config_registry }),
  runPackageManager: async (command, args) => {
    const code = await runInherited(command, args);
    if (code !== 0) throw new Error(`exit code ${code ?? 'unknown'}`);
  },
  probeLodyOnPath: async () => {
    try {
      const result = await runCommandTextLegacy(
        { command: 'lody', args: ['--version'], timeout: 30_000, check: 'exit-0' },
        toShared()
      );
      return result.stdout.trim().split('\n').at(-1)?.trim() || null;
    } catch {
      return null;
    }
  },
  runLodyOnPath: (args) => runInherited('lody', args),
  stopDaemon: stopDaemonProcess,
  resolveManagedVersion: async (target, channel) => {
    const floating = target === 'latest' ? (channel === 'stable' ? 'latest' : channel) : target;
    return (
      await resolveManagedRelease(releaseTrust(channel), floating, {
        baseUrl: process.env.LODY_RUNTIME_BASE_URL,
      })
    ).release.version;
  },
  requestManagedUpgrade: (request) => requestManagedDaemonUpgrade(request),
  readOperation: (requestId) => readManagedOperation(requestId),
  installManagedRelease: async (targetVersion, channel) => {
    const { capsule } = await prepareManagedRelease(releaseTrust(channel), targetVersion, {
      baseUrl: process.env.LODY_RUNTIME_BASE_URL,
    });
    const code = await runInherited(capsule, ['daemon', 'install', '--no-modify-path']);
    if (code !== 0)
      throw new InstallActionRequiredError(`Installing Lody v${targetVersion} failed.`);
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
});

export const upgradeCommand = new Command('upgrade')
  .description('Upgrade the lody CLI and restart a running daemon on the new version')
  .option('--target-version <version>', 'Exact version or latest', 'latest')
  .option('--channel <channel>', 'stable, next or nightly (default: the installed channel)')
  .option('--immediate', 'Interrupt running tasks instead of waiting for them to finish')
  .option('--allow-channel-change', 'Confirm switching the installed channel')
  .option('--allow-downgrade', 'Confirm installing an older version')
  .option('--no-daemon', 'Upgrade only the CLI; leave a running daemon untouched')
  .action(async (options: UpgradeOptions & { channel?: string }) => {
    if (options.channel && !['stable', 'next', 'nightly'].includes(options.channel)) {
      console.error(`Unsupported channel: ${options.channel}`);
      process.exitCode = 1;
      return;
    }
    try {
      await runCliUpgrade(options, defaultPorts());
    } catch (error) {
      if (!(error instanceof InstallActionRequiredError)) throw error;
      console.error(error.message);
      process.exitCode = 1;
    }
  });
