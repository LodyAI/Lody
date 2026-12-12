import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname, platform, release } from 'node:os';
import { dirname, join } from 'node:path';
import {
  formatE2eeDeviceLabel,
  writeE2eeDeviceNotes,
  type E2eeDeviceNotesRepo,
} from '@lody/shared/e2ee-device-notes';

const FIRST_RETRY_MS = 60_000;
/** Doubling from a minute: the last try is about four hours after the first. */
const MAX_ATTEMPTS = 9;

const readText = (path: string) => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
};

/** This machine's hostname and operating system ("Ubuntu 24.04.1 LTS", "macOS 26.1").
 * Kernel versions are not OS versions. */
export function machineOsIdentity(): { name: string; os: string; osVersion?: string } {
  const name = hostname();
  switch (platform()) {
    case 'darwin': {
      const plist = readText('/System/Library/CoreServices/SystemVersion.plist');
      const osVersion = /<key>ProductVersion<\/key>\s*<string>([^<]+)</.exec(plist)?.[1];
      return { name, os: 'macOS', osVersion };
    }
    case 'win32':
      return { name, os: 'Windows', osVersion: release() };
    case 'linux': {
      const distribution = /^PRETTY_NAME="?([^"\n]+)/m.exec(readText('/etc/os-release'))?.[1];
      return { name, os: distribution ?? 'Linux' };
    }
    default:
      return { name, os: platform() };
  }
}

/** "build-01 · Ubuntu 24.04.1 LTS", "MacBook-Pro · macOS 26.1". */
export function machineDeviceLabel(): string | undefined {
  return formatE2eeDeviceLabel(machineOsIdentity());
}

/**
 * Adds this machine's own device note once. Display only: every failure is retried a few
 * times and then left for the next start. A local marker keeps later starts silent.
 */
export function startMachineDeviceNote(input: {
  workspaceId: string;
  directory: string;
  repo: E2eeDeviceNotesRepo;
  engineOwned: boolean;
  deviceId: () => Promise<string>;
  ready: () => Promise<unknown>;
}): () => void {
  const marker = join(input.directory, 'device-note');
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const attempt = async (count: number): Promise<void> => {
    try {
      await input.ready();
      if (stopped) return;
      const deviceId = await input.deviceId();
      if (stopped || readText(marker) === deviceId) return;
      const label = machineDeviceLabel();
      if (!label) return;
      if (
        await writeE2eeDeviceNotes(
          input.repo,
          input.workspaceId,
          [{ by: 'device', deviceId, label }],
          input
        )
      ) {
        mkdirSync(dirname(marker), { recursive: true });
        writeFileSync(marker, deviceId, { mode: 0o600 });
        return;
      }
    } catch {
      // Offline, closing, or a read-only member: the machine works the same without a note.
    }
    if (stopped || count >= MAX_ATTEMPTS) return;
    timer = setTimeout(() => void attempt(count + 1), FIRST_RETRY_MS * 2 ** (count - 1));
    timer.unref?.();
  };
  void attempt(1);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
