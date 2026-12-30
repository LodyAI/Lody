import { Command } from 'commander';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { inspectLocalCliHost } from '@lody/shared/node/local-cli-host-lease';
import {
  detectRunningRustDaemon,
  formatRustDaemonOwnershipMessage,
} from '@/lib/rust-daemon-detect';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import { runCommandTextLegacy, startProcessLegacy } from '@lody/shared/node/process';
import { toShared } from '@/platform/process-options';
import { getCliPlatformKind } from '@/lib/cli-platform';
import { removeCommandShim } from '@/lib/command-shim';
import { persistMachineId } from '@/lib/machine-identity';
import { MachineIdSchema } from '@/lib/credentials-file';
import { ps, getWindowsPowerShellExecutable } from '@/lib/powershell';
import {
  UninstallStoppedError,
  uninstallLody,
  type UninstallOptions,
  type UninstallPorts,
  type WorktreeState,
} from '@/lib/managed-uninstall';
import { describeDaemonAutostart, unregisterDaemonAutostart } from './daemon-autostart';
import { readPidFileRecord, stopDaemonProcess } from './daemon-shared';

const ask = async (question: string): Promise<string> => {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const cancel = new AbortController();
  rl.once('SIGINT', () => cancel.abort());
  try {
    return await rl.question(question, { signal: cancel.signal });
  } catch {
    return '';
  } finally {
    rl.close();
  }
};

const git = async (directory: string, args: string[]): Promise<string> =>
  (
    await runCommandTextLegacy(
      {
        command: 'git',
        args: ['-C', directory, ...args],
        timeout: 15_000,
        maxOutputBytes: 1024 * 1024,
        check: 'exit-0',
      },
      toShared()
    )
  ).stdout;

async function inspectWorktree(directory: string): Promise<WorktreeState> {
  const dirty = await git(directory, ['status', '--porcelain']).then(
    (output) => output.trim() !== '',
    () => null
  );
  const unpushedCommits = await git(directory, [
    'rev-list',
    '--count',
    'HEAD',
    '--not',
    '--remotes',
  ])
    .then((output) => Number.parseInt(output.trim(), 10))
    .then(
      (count) => (Number.isInteger(count) ? count : null),
      () => null
    );
  return { dirty, unpushedCommits };
}

function defaultPorts(): UninstallPorts {
  const dataDir = getLodyDataDir();
  const platform = process.platform;
  const service = path.join(
    dataDir,
    'daemon-managed',
    platform === 'win32' ? 'service.exe' : 'service'
  );
  return {
    platform,
    home: os.homedir(),
    dataDir,
    product: getCliPlatformKind() === 'cloud' ? 'cloud' : 'local',
    interactive: !!process.stdin.isTTY && !!process.stdout.isTTY,
    print: (text) => console.log(text),
    confirm: async (question) =>
      ['y', 'yes'].includes((await ask(`${question} [y/N] `)).trim().toLowerCase()),
    ask,
    inspectHost: async () => {
      const rustDaemon = await detectRunningRustDaemon({ dataDir });
      if (rustDaemon) {
        throw new UninstallStoppedError(
          `Cannot uninstall: ${formatRustDaemonOwnershipMessage(rustDaemon)} Nothing was removed.`
        );
      }
      return await inspectLocalCliHost();
    },
    ownsDaemon: (host) => {
      const record = readPidFileRecord();
      return (
        host.mode === 'daemon' && record?.pid === host.pid && record.instanceId === host.instanceId
      );
    },
    stopDaemon: async () => {
      const result = await stopDaemonProcess();
      if (result.status === 'timeout' || result.status === 'control_error')
        throw new UninstallStoppedError(
          `The Lody daemon did not stop (PID ${result.pid}). Run \`lody daemon stop\`, then rerun uninstall. Nothing was removed.`
        );
    },
    describeAutostart: () => describeDaemonAutostart({ service, dataDir }),
    removeAutostart: () => unregisterDaemonAutostart({ service, dataDir }),
    removeShim: (windowsPathAdded) =>
      removeCommandShim({
        service,
        dataDir,
        defaultDataDir: !process.env.LODY_DATA_DIR?.trim(),
        windowsPathAdded,
      }),
    persistMachineId: (machineId) => persistMachineId(MachineIdSchema.parse(machineId)),
    deregister: async (credential) => {
      const { deregisterMachineFromCliToken } = await import('@/lib/cloud-cli-port');
      const result = await deregisterMachineFromCliToken(credential);
      return {
        status: 'removed',
        detail: `removed from your Lody account (${result.revokedCredentialCount} credential(s) revoked, removed from ${result.removedWorkspaceCount} workspace(s))`,
      };
    },
    inspectWorktree,
    /** Windows keeps a running executable's file locked, so it is deleted once this process exits. */
    removeProgram: async (directory) => {
      const runningFromInside = path
        .relative(directory, process.execPath)
        .split(path.sep)
        .every((part) => part !== '..');
      if (platform !== 'win32' || !runningFromInside) {
        await fs.rm(directory, { recursive: true, force: true });
        return 'removed';
      }
      const script = `Wait-Process -Id ${process.pid} -ErrorAction SilentlyContinue; Remove-Item -LiteralPath ${ps(directory)} -Recurse -Force -ErrorAction SilentlyContinue`;
      const { child } = startProcessLegacy({
        command: getWindowsPowerShellExecutable(),
        args: [
          '-NoProfile',
          '-NonInteractive',
          '-EncodedCommand',
          Buffer.from(script, 'utf16le').toString('base64'),
        ],
        processGroup: false,
        windowsDetached: true,
        options: { detached: true, stdio: 'ignore', windowsHide: true },
      });
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      });
      child.unref();
      return 'after-exit';
    },
  };
}

export const uninstallCommand = new Command('uninstall')
  .description(
    'Remove the Lody program, its autostart service and this machine’s sign-in; keeps data'
  )
  .option(
    '--purge',
    'Also permanently delete all Lody data on this machine (asks for confirmation)'
  )
  .option('--remove-from-account', 'Also remove this machine from your Lody account without asking')
  .option('--keep-account', 'Do not ask about, or contact, your Lody account')
  .option(
    '-y, --yes',
    'Do not ask before uninstalling (required without a terminal; not for --purge)'
  )
  .action(async (options: UninstallOptions) => {
    try {
      await uninstallLody(options, defaultPorts());
    } catch (error) {
      if (!(error instanceof UninstallStoppedError)) throw error;
      console.error(error.message);
      process.exitCode = 1;
    }
  });
