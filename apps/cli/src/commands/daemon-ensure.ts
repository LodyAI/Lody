import { Command } from 'commander';
import { isDaemonVersionDowngrade } from '@lody/shared';
import {
  inspectLocalCliHost,
  type LocalCliHostRecord,
} from '@lody/shared/node/local-cli-host-lease';
import { version } from '@/pkg';
import { AuthClient, resolveDefaultMachineName } from '@/lib/auth';
import { getCliPlatformKind } from '@/lib/cli-platform';
import { fetchLocalProbeHealth } from '@/lib/local-probe-health';
import { npmInstallationChannel } from '@/lib/managed-daemon-migration';
import { getLogger } from '@/utils/logger';
import { consumeElectronBootstrapCredentials } from '../electron-bootstrap-env';
import {
  describeHost,
  InstallActionRequiredError,
  requestManagedDaemonUpgrade,
} from './daemon-install';
import { readDaemonServiceMode } from './daemon-service-mode';
import { spawnDaemonRunnerAndAwaitReady, type SpawnDaemonRunnerResult } from './daemon-shared';
import { downloadManagedRelease, installManagedRelease, managedServicePublished } from './upgrade';

export type DaemonEnsurePorts = {
  cliVersion: string;
  inspectHost: () => Promise<LocalCliHostRecord | null>;
  runningVersion: () => Promise<string | null>;
  hasPairedWorkspaceService: () => boolean;
  servicePublished: () => boolean;
  download: () => Promise<void>;
  install: () => Promise<void>;
  signIn: () => Promise<void>;
  start: () => Promise<SpawnDaemonRunnerResult>;
  requestUpgrade: () => Promise<void>;
};

/**
 * Makes the managed daemon the running local Host at this CLI's release:
 * installs it when absent, starts it when no Host runs, and queues an idle
 * update when an older one does. The desktop app calls this, so every state
 * that is already correct is a success and running work is never interrupted.
 */
export async function ensureDaemon(
  options: { downloadOnly?: boolean },
  ports: DaemonEnsurePorts
): Promise<void> {
  const host = await ports.inspectHost();
  if (host?.mode === 'daemon') {
    if (options.downloadOnly) return;
    const running = await ports.runningVersion();
    if (
      running &&
      running !== ports.cliVersion &&
      !isDaemonVersionDowngrade(running, ports.cliVersion)
    )
      await ports.requestUpgrade();
    return;
  }
  // A paired-workspace service runs without account login; starting it here
  // would replace the desktop's account mode.
  if (ports.hasPairedWorkspaceService())
    throw new InstallActionRequiredError(
      'The daemon on this computer is set up for a paired encrypted workspace.'
    );
  const published = ports.servicePublished();
  if (options.downloadOnly) {
    // The Host that is still running blocks installation, not the download.
    if (!published) await ports.download();
    return;
  }
  if (host)
    throw new InstallActionRequiredError(
      `${describeHost(host).name} is running (PID ${host.pid}).`
    );
  if (!published) await ports.install();
  await ports.signIn();
  const result = await ports.start();
  if (result.status === 'ready' || (result.status === 'occupied' && result.ownerMode === 'daemon'))
    return;
  throw new InstallActionRequiredError(
    `The daemon did not start: ${result.status === 'error' ? result.message : result.status}`
  );
}

/** Reuses this machine's login unless it is missing or belongs to another desktop account. */
async function signInWithDesktopSession(credentials: {
  sessionToken: string | undefined;
  sessionUserId: string | undefined;
}): Promise<void> {
  if (getCliPlatformKind() !== 'cloud') return;
  const authClient = new AuthClient(getLogger('daemon'));
  const existing = authClient.getAuthInfo();
  const { sessionToken } = credentials;
  const sessionUserId =
    credentials.sessionUserId ??
    (sessionToken ? (await authClient.getSessionUserFromSessionToken(sessionToken))?.id : null);
  if (existing && (!sessionUserId || existing.user.id === sessionUserId)) return;
  if (!sessionToken)
    throw new InstallActionRequiredError('This machine is not connected to Lody yet.');
  const login = await authClient.bootstrapFromSessionToken(
    sessionToken,
    resolveDefaultMachineName()
  );
  if (!login.success) throw new InstallActionRequiredError(`Sign-in failed: ${login.error}`);
}

export const daemonEnsureCommand = new Command('ensure')
  .description('(internal) Install, start or update the managed daemon for the desktop app')
  .option('--download-only', 'Fetch the release while another Host keeps running')
  .action(async (options: { downloadOnly?: boolean }) => {
    // Consumed first, so neither the installer nor the detached daemon inherits them.
    const credentials = consumeElectronBootstrapCredentials(process.env);
    const channel = npmInstallationChannel(version);
    try {
      await ensureDaemon(options, {
        cliVersion: version,
        inspectHost: () => inspectLocalCliHost(),
        runningVersion: async () => (await fetchLocalProbeHealth())?.cliVersion ?? null,
        hasPairedWorkspaceService: () => readDaemonServiceMode() !== null,
        servicePublished: managedServicePublished,
        download: async () => void (await downloadManagedRelease(version, channel)),
        install: () => installManagedRelease(version, channel),
        signIn: () => signInWithDesktopSession(credentials),
        start: () => spawnDaemonRunnerAndAwaitReady([]),
        requestUpgrade: async () =>
          void (await requestManagedDaemonUpgrade({ targetVersion: version, channel })),
      });
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  });
