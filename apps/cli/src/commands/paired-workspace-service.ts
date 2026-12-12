import {
  inspectLocalCliHost,
  type LocalCliHostRecord,
} from '@lody/shared/node/local-cli-host-lease';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import { resolvePublishedManagedService } from '@/lib/managed-daemon-release';
import { registerDaemonAutostart } from './daemon-autostart';
import { describeHost } from './daemon-install';
import {
  readPidFileRecord,
  spawnDaemonRunnerAndAwaitReady,
  type SpawnDaemonRunnerResult,
} from './daemon-shared';
import { recordPairedWorkspaceService } from './daemon-service-mode';

/** Filesystem, service-manager and process boundaries; replaceable in tests. */
export type PairedWorkspaceServicePorts = {
  record: (reference: string) => void;
  /** This profile's published fixed service entry, or null for npm and source installs. */
  publishedService: () => string | null;
  registerAutostart: (service: string) => Promise<string>;
  inspectHost: () => Promise<LocalCliHostRecord | null>;
  /** True when `host` is this profile's own daemon, which `lody daemon restart` can switch. */
  ownsDaemon: (host: LocalCliHostRecord) => boolean;
  startRunner: (args: string[]) => Promise<SpawnDaemonRunnerResult>;
  log: (message: string) => void;
  error: (message: string) => void;
};

const defaultPorts: PairedWorkspaceServicePorts = {
  record: recordPairedWorkspaceService,
  publishedService: () => resolvePublishedManagedService('lody-cloud'),
  registerAutostart: (service) => registerDaemonAutostart({ service, dataDir: getLodyDataDir() }),
  inspectHost: () => inspectLocalCliHost(),
  ownsDaemon: (host) => {
    const record = readPidFileRecord();
    return (
      host.mode === 'daemon' && record?.pid === host.pid && record.instanceId === host.instanceId
    );
  },
  startRunner: (args) => spawnDaemonRunnerAndAwaitReady(args),
  log: (message) => console.log(message),
  error: (message) => console.error(message),
};

function describeStartFailure(result: Exclude<SpawnDaemonRunnerResult, { status: 'ready' }>) {
  switch (result.status) {
    case 'error':
      return `startup failed: ${result.message}`;
    case 'occupied':
      return 'another Lody started at the same time';
    case 'missing_child_pid':
      return 'the service process could not be created';
    case 'runner_exited':
      return 'the service exited before it became ready';
    case 'timeout':
      return 'the service did not become ready in time';
    default: {
      const unreachable: never = result;
      return unreachable;
    }
  }
}

/**
 * Runs a newly paired encrypted workspace as this profile's background daemon
 * service instead of a foreground process. The recorded mode makes later
 * flag-less starts and login/boot launches reopen the same workspace with its
 * existing device identity and activation. While any Host runs, nothing is
 * recorded or registered: switching away from it needs the explicit command
 * printed here. Returns the command's exit code.
 */
export async function startPairedWorkspaceService(
  reference: string,
  options: { waitingForKey?: boolean } = {},
  overrides: Partial<PairedWorkspaceServicePorts> = {}
): Promise<number> {
  const ports = { ...defaultPorts, ...overrides };
  const manualStart = `lody daemon start --paired-workspace ${reference}`;
  const servesOnly = 'Lody on this machine then serves only this encrypted workspace.';
  const host = await ports.inspectHost();
  if (host) {
    if (ports.ownsDaemon(host)) {
      ports.error(
        `Paired, but the Lody daemon is already running (PID ${host.pid}), so nothing was switched. To switch it, run: lody daemon restart --paired-workspace ${reference}\n${servesOnly}`
      );
    } else {
      const { name, howToStop } = describeHost(host);
      ports.error(
        `Paired, but ${name} is already running (PID ${host.pid}), so nothing was switched. To switch, first ${howToStop}, then run: ${manualStart}\n${servesOnly}`
      );
    }
    return 1;
  }

  try {
    ports.record(reference);
  } catch (error) {
    ports.error(
      `Paired, but the background service mode could not be saved: ${error instanceof Error ? error.message : String(error)}\nStart it with: ${manualStart}`
    );
    return 1;
  }

  const service = ports.publishedService();
  if (service) {
    try {
      ports.log(await ports.registerAutostart(service));
    } catch {
      ports.log(
        'Automatic start at login or boot could not be registered. After a restart, run: lody daemon start'
      );
    }
  } else {
    ports.log(
      'This Lody was not installed with the official installer, so it does not start automatically after a restart. Then run: lody daemon start'
    );
  }

  let result: SpawnDaemonRunnerResult;
  try {
    result = await ports.startRunner(['--paired-workspace', reference]);
  } catch (error) {
    ports.error(
      `Paired, but the background service did not start: ${error instanceof Error ? error.message : String(error)}\nCheck 'lody daemon logs', then run: lody daemon start`
    );
    return 1;
  }
  if (result.status !== 'ready') {
    ports.error(
      `Paired, but the background service did not start: ${describeStartFailure(result)}.\nCheck 'lody daemon logs', then run: lody daemon start`
    );
    return 1;
  }
  ports.log(
    `${options.waitingForKey ? 'Running in the background, waiting for the workspace key' : 'Running in the background'} (PID ${result.pid}); it keeps running after this terminal closes.\nUse 'lody daemon status', 'lody daemon logs' or 'lody daemon stop'.`
  );
  return 0;
}
