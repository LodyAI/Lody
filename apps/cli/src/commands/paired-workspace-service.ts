import {
  inspectLocalCliHost,
  type LocalCliHostRecord,
} from '@lody/shared/node/local-cli-host-lease';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import { resolvePublishedManagedService } from '@/lib/managed-daemon-release';
import { extractAutostartLingerWarning, registerDaemonAutostart } from './daemon-autostart';
import { describeHost } from './daemon-install';
import {
  formatPairingErrorBlock,
  formatPairingSuccess,
  shouldUsePairingColor,
} from './machine-pair-format';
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
export type StartPairedWorkspaceServiceOptions = {
  waitingForKey?: boolean;
  retryingAfterError?: boolean;
  workspaceLabel?: string;
  pathHint?: string;
};

export async function startPairedWorkspaceService(
  reference: string,
  options: StartPairedWorkspaceServiceOptions = {},
  overrides: Partial<PairedWorkspaceServicePorts> = {}
): Promise<number> {
  const ports = { ...defaultPorts, ...overrides };
  const color = shouldUsePairingColor(process.stdout);
  const manualStart = `lody daemon start --paired-workspace ${reference}`;
  const servesOnly = 'Lody on this machine then serves only this encrypted workspace.';
  const host = await ports.inspectHost();
  if (host) {
    if (ports.ownsDaemon(host)) {
      ports.error(
        formatPairingErrorBlock(
          {
            title: `Paired, but Lody daemon is already running (PID ${host.pid})`,
            detail: `Nothing was switched.\nTo switch it, run: lody daemon restart --paired-workspace ${reference}\n${servesOnly}`,
          },
          { color }
        )
      );
    } else {
      const { name, howToStop } = describeHost(host);
      ports.error(
        formatPairingErrorBlock(
          {
            title: `Paired, but ${name} is already running (PID ${host.pid})`,
            detail: `Nothing was switched.\nTo switch, first ${howToStop}, then run: ${manualStart}\n${servesOnly}`,
          },
          { color }
        )
      );
    }
    return 1;
  }

  try {
    ports.record(reference);
  } catch (error) {
    ports.error(
      formatPairingErrorBlock(
        {
          title: 'Paired, but background service mode could not be saved',
          detail: `${error instanceof Error ? error.message : String(error)}\nStart it with: ${manualStart}`,
        },
        { color }
      )
    );
    return 1;
  }

  let autostart: 'enabled' | 'unavailable' | 'not-official';
  let lingerWarning: string | undefined;
  const service = ports.publishedService();
  if (service) {
    try {
      const registered = await ports.registerAutostart(service);
      lingerWarning =
        typeof registered === 'string'
          ? (extractAutostartLingerWarning(registered) ?? undefined)
          : undefined;
      autostart = 'enabled';
    } catch {
      autostart = 'unavailable';
    }
  } else {
    autostart = 'not-official';
  }

  let result: SpawnDaemonRunnerResult;
  try {
    result = await ports.startRunner(['--paired-workspace', reference]);
  } catch (error) {
    ports.error(
      formatPairingErrorBlock(
        {
          title: 'Paired, but the background service did not start',
          detail: `${error instanceof Error ? error.message : String(error)}\nCheck 'lody daemon logs', then run: lody daemon start`,
        },
        { color }
      )
    );
    return 1;
  }
  if (result.status !== 'ready') {
    ports.error(
      formatPairingErrorBlock(
        {
          title: 'Paired, but the background service did not start',
          detail: `Reason: ${describeStartFailure(result)}.\nCheck 'lody daemon logs', then run: lody daemon start`,
        },
        { color }
      )
    );
    return 1;
  }
  const fallbackWorkspace = reference.includes('/')
    ? reference.split('/').slice(1).join('/')
    : reference;
  ports.log(
    formatPairingSuccess({
      workspaceLabel: options.workspaceLabel ?? fallbackWorkspace,
      pid: result.pid,
      waitingForKey: options.waitingForKey,
      retryingAfterError: options.retryingAfterError,
      autostart,
      lingerWarning,
      pathHint: options.pathHint,
      color,
    })
  );
  return 0;
}
