import { describe, expect, it } from 'vitest';
import type { ManagedDaemonOperation } from '@/lib/managed-daemon-release';
import {
  classifyCliInstallation,
  npmUpgradeSpec,
  resolveNpmPackageVersion,
  type CliInstallation,
} from '@/lib/cli-self-upgrade';
import { InstallActionRequiredError } from './daemon-install';
import {
  runCliUpgrade,
  type LocalHostState,
  type UpgradeOptions,
  type UpgradePorts,
} from './upgrade';

const NPM: CliInstallation = {
  kind: 'package-manager',
  manager: 'npm',
  packageDir: '/usr/local/lib/node_modules/lody',
};

type Fake = {
  installation?: CliInstallation;
  platform?: NodeJS.Platform;
  cliVersion?: string;
  host?: LocalHostState;
  managedPublished?: boolean;
  registryVersion?: string | Error;
  managedVersion?: string;
  /** Version `lody --version` reports after the package manager ran. */
  pathVersionAfterInstall?: string | null;
  installFails?: boolean;
  phases?: ManagedDaemonOperation['phase'][];
};

function harness(fake: Fake = {}) {
  const events: string[] = [];
  const output: string[] = [];
  let installed = false;
  let clock = 0;
  const phases = [...(fake.phases ?? ['applied'])];
  const cliVersion = fake.cliVersion ?? '1.0.0';
  const ports: UpgradePorts = {
    platform: fake.platform ?? 'linux',
    cliVersion,
    installedChannel: 'stable',
    log: (message) => output.push(message),
    warn: (message) => output.push(`warn: ${message}`),
    detectInstallation: async () => fake.installation ?? NPM,
    managedServicePublished: () => fake.managedPublished ?? false,
    inspectHost: async () => fake.host ?? { status: 'none' },
    resolveNpmVersion: async (spec) => {
      events.push(`resolve-npm ${spec}`);
      if (fake.registryVersion instanceof Error) throw fake.registryVersion;
      return fake.registryVersion ?? '1.1.0';
    },
    runPackageManager: async (command, args) => {
      events.push(`${command} ${args.join(' ')}`);
      if (fake.installFails) throw new Error('exit code 1');
      installed = true;
    },
    probeLodyOnPath: async () =>
      installed
        ? fake.pathVersionAfterInstall === undefined
          ? ((fake.registryVersion as string | undefined) ?? '1.1.0')
          : fake.pathVersionAfterInstall
        : cliVersion,
    runLodyOnPath: async (args) => {
      events.push(`lody ${args.join(' ')}`);
      return 0;
    },
    stopDaemon: async () => {
      events.push('stop-daemon');
      return { status: 'stopped' };
    },
    resolveManagedVersion: async (target, channel) => {
      events.push(`resolve-managed ${target} ${channel}`);
      return fake.managedVersion ?? '1.1.0';
    },
    requestManagedUpgrade: async (request) => {
      events.push(`managed-upgrade ${request.targetVersion} ${request.channel}`);
      return 'request-1';
    },
    readOperation: async (requestId) => {
      const phase = phases.length > 1 ? phases.shift() : phases[0];
      return phase
        ? {
            format: 1,
            requestId,
            machineId: 'machine',
            serviceInstanceId: 'service',
            targetVersion: fake.managedVersion ?? '1.1.0',
            releaseDigest: 'a'.repeat(64),
            previousVersion: cliVersion,
            requestedTarget: 'latest',
            phase,
          }
        : null;
    },
    installManagedRelease: async (version, channel) => {
      events.push(`managed-install ${version} ${channel}`);
    },
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  };
  return { ports, events, output };
}

const options = (overrides: Partial<UpgradeOptions> = {}): UpgradeOptions => ({
  targetVersion: 'latest',
  daemon: true,
  ...overrides,
});

describe('lody upgrade installation detection', () => {
  const base = {
    platform: 'linux' as const,
    desktop: false,
    sea: false,
    managedRoot: '/home/u/.lody/daemon-managed',
    npmGlobalRoot: '/usr/local/lib/node_modules',
  };
  it.each([
    ['/usr/local/lib/node_modules/lody/dist/index.js', 'npm'],
    ['/home/u/.local/share/pnpm/global/5/.pnpm/lody@1.0.0/node_modules/lody/dist/index.js', 'pnpm'],
    ['/home/u/.config/yarn/global/node_modules/lody/dist/index.js', 'yarn'],
    ['/home/u/.bun/install/global/node_modules/lody/dist/index.js', 'bun'],
    ['/home/u/.volta/tools/image/packages/lody/lib/node_modules/lody/dist/index.js', 'volta'],
  ])('maps %s to %s', (entry, manager) => {
    expect(classifyCliInstallation({ ...base, entry })).toMatchObject({
      kind: 'package-manager',
      manager,
    });
  });
  it('recognises npm on Windows through the global root regardless of case', () => {
    expect(
      classifyCliInstallation({
        ...base,
        platform: 'win32',
        managedRoot: 'C:\\Users\\u\\.lody\\daemon-managed',
        npmGlobalRoot: 'C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules',
        entry: 'c:\\users\\u\\appdata\\roaming\\npm\\node_modules\\lody\\dist\\index.js',
      })
    ).toMatchObject({ kind: 'package-manager', manager: 'npm' });
  });
  it('never upgrades a project-local dependency, npx cache or checkout', () => {
    for (const entry of [
      '/work/app/node_modules/lody/dist/index.js',
      '/repo/apps/cli/dist/index.js',
    ])
      expect(classifyCliInstallation({ ...base, entry }).kind).toBe('unknown');
    expect(
      classifyCliInstallation({
        ...base,
        entry: '/home/u/.npm/_npx/abc/node_modules/lody/dist/index.js',
      }).kind
    ).toBe('npx');
  });
  it('treats SEA entries and managed payloads as managed and desktop builds as desktop', () => {
    expect(
      classifyCliInstallation({
        ...base,
        entry: '/home/u/.lody/daemon-managed/payloads/abc/index.js',
      }).kind
    ).toBe('managed');
    expect(classifyCliInstallation({ ...base, sea: true, entry: '/x/index.js' }).kind).toBe(
      'managed'
    );
    expect(
      classifyCliInstallation({
        ...base,
        desktop: true,
        entry: '/usr/local/lib/node_modules/lody/dist/index.js',
      }).kind
    ).toBe('desktop');
  });
  it('maps channels to npm dist-tags and rejects arbitrary specs', () => {
    expect(npmUpgradeSpec('latest', 'stable')).toBe('latest');
    expect(npmUpgradeSpec('latest', 'next')).toBe('next');
    expect(npmUpgradeSpec('2.0.0-nightly.1', 'nightly')).toBe('2.0.0-nightly.1');
    expect(() => npmUpgradeSpec('file:../evil', 'stable')).toThrow('Invalid target version');
  });
  it('reads the version a dist-tag names from the configured registry', async () => {
    const requested: string[] = [];
    const version = await resolveNpmPackageVersion('next', {
      registry: 'https://mirror.example/',
      fetch: async (url) => {
        requested.push(String(url));
        return new Response(JSON.stringify({ name: 'lody', version: '2.0.0-next.3' }));
      },
    });
    expect({ version, requested }).toEqual({
      version: '2.0.0-next.3',
      requested: ['https://mirror.example/lody/next'],
    });
  });
});

describe('lody upgrade', () => {
  it('upgrades a global npm CLI and restarts its running daemon on the new version', async () => {
    const { ports, events } = harness({
      host: { status: 'daemon', version: '1.0.0', startArgs: [] },
    });
    await runCliUpgrade(options(), ports);
    expect(events).toEqual([
      'resolve-npm latest',
      'npm install --global lody@1.1.0',
      'lody daemon restart',
    ]);
  });

  it('stops a Windows npm daemon before replacing its files and starts it afterwards', async () => {
    const { ports, events } = harness({
      platform: 'win32',
      host: { status: 'daemon', version: '1.0.0', startArgs: [] },
    });
    await runCliUpgrade(options(), ports);
    expect(events).toEqual([
      'resolve-npm latest',
      'stop-daemon',
      'npm install --global lody@1.1.0',
      'lody daemon restart',
    ]);
  });

  it('restores a stopped Windows daemon when the install fails', async () => {
    const { ports, events } = harness({
      platform: 'win32',
      host: { status: 'daemon', version: '1.0.0', startArgs: [] },
      installFails: true,
    });
    await expect(runCliUpgrade(options(), ports)).rejects.toBeInstanceOf(
      InstallActionRequiredError
    );
    expect(events.at(-1)).toBe('lody daemon restart');
  });

  it('only restarts an outdated daemon when the CLI is already current', async () => {
    const { ports, events, output } = harness({
      cliVersion: '1.1.0',
      host: { status: 'daemon', version: '1.0.0', startArgs: [] },
    });
    await runCliUpgrade(options(), ports);
    expect(events).toEqual(['resolve-npm latest', 'lody daemon restart']);
    expect(output[0]).toContain('already up to date');
  });

  it('leaves the daemon running when the upgraded CLI is shadowed on PATH', async () => {
    const { ports, events, output } = harness({
      host: { status: 'daemon', version: '1.0.0', startArgs: [] },
      pathVersionAfterInstall: '0.9.0',
    });
    await runCliUpgrade(options(), ports);
    expect(events).not.toContain('lody daemon restart');
    expect(output.at(-1)).toContain('lody daemon restart');
  });

  it('honours --no-daemon and does not touch desktop or foreground hosts', async () => {
    const skipped = harness({ host: { status: 'daemon', version: '1.0.0', startArgs: [] } });
    await runCliUpgrade(options({ daemon: false }), skipped.ports);
    expect(skipped.events).toEqual(['resolve-npm latest', 'npm install --global lody@1.1.0']);

    const desktop = harness({ host: { status: 'other', mode: 'electron', pid: 42 } });
    await runCliUpgrade(options(), desktop.ports);
    expect(desktop.events).toEqual(['resolve-npm latest', 'npm install --global lody@1.1.0']);
    expect(desktop.output.at(-1)).toContain('desktop app');
  });

  it('refuses downgrades and channel switches without confirmation', async () => {
    const downgrade = harness({ cliVersion: '2.0.0' });
    await expect(runCliUpgrade(options(), downgrade.ports)).rejects.toThrow('--allow-downgrade');
    expect(downgrade.events).toEqual(['resolve-npm latest']);

    const channel = harness();
    await expect(runCliUpgrade(options({ channel: 'next' }), channel.ports)).rejects.toThrow(
      '--allow-channel-change'
    );
    await runCliUpgrade(options({ channel: 'next', allowChannelChange: true }), channel.ports);
    expect(channel.events).toContain('npm install --global lody@1.1.0');
  });

  it('refuses to install a floating tag it could not resolve to an exact version', async () => {
    const { ports, events } = harness({ registryVersion: new Error('offline') });
    await expect(runCliUpgrade(options(), ports)).rejects.toThrow('--target-version');
    expect(events).toEqual(['resolve-npm latest']);
  });

  it('checks an explicit version locally, so a downgrade needs confirmation offline', async () => {
    const offline = harness({ cliVersion: '2.0.0', registryVersion: new Error('offline') });
    await expect(runCliUpgrade(options({ targetVersion: '1.0.0' }), offline.ports)).rejects.toThrow(
      '--allow-downgrade'
    );
    expect(offline.events).toEqual([]);
    await runCliUpgrade(options({ targetVersion: '1.0.0', allowDowngrade: true }), offline.ports);
    expect(offline.events).toEqual(['npm install --global lody@1.0.0']);
  });

  it('restarts the daemon with its recorded start options', async () => {
    const { ports, events } = harness({
      host: {
        status: 'daemon',
        version: '1.0.0',
        startArgs: ['--paired-workspace', 'acme/team', '--machine-name', 'build-box'],
      },
    });
    await runCliUpgrade(options(), ports);
    expect(events.at(-1)).toBe(
      'lody daemon restart --paired-workspace acme/team --machine-name build-box'
    );
  });

  it('never restarts a daemon whose start options were not recorded', async () => {
    const posix = harness({ host: { status: 'daemon', version: '1.0.0', startArgs: null } });
    await runCliUpgrade(options(), posix.ports);
    expect(posix.events).toEqual(['resolve-npm latest', 'npm install --global lody@1.1.0']);
    expect(posix.output.at(-1)).toContain('did not record its start options');

    const windows = harness({
      platform: 'win32',
      host: { status: 'daemon', version: '1.0.0', startArgs: null },
    });
    await expect(runCliUpgrade(options(), windows.ports)).rejects.toThrow('lody daemon stop');
    expect(windows.events).toEqual(['resolve-npm latest']);
  });

  it.each(['desktop', 'npx', 'unknown'] as const)('refuses a %s installation', async (kind) => {
    const installation: CliInstallation =
      kind === 'desktop'
        ? { kind }
        : kind === 'npx'
          ? { kind, packageDir: '/x' }
          : { kind, entry: '/x/dist/index.js' };
    const { ports, events } = harness({ installation });
    await expect(runCliUpgrade(options(), ports)).rejects.toBeInstanceOf(
      InstallActionRequiredError
    );
    expect(events).toEqual([]);
  });

  it('upgrades a running managed daemon in place and reports the applied release', async () => {
    const { ports, events, output } = harness({
      installation: { kind: 'managed' },
      host: { status: 'daemon', version: '1.0.0', startArgs: [] },
      phases: ['waiting', 'switching', 'observing', 'applied'],
    });
    await runCliUpgrade(options(), ports);
    expect(events).toEqual(['resolve-managed latest stable', 'managed-upgrade 1.1.0 stable']);
    expect(output.at(-1)).toContain('upgraded to v1.1.0');
  });

  it('returns once a managed update waits for active tasks', async () => {
    const { ports, output } = harness({
      installation: { kind: 'managed' },
      host: { status: 'daemon', version: '1.0.0', startArgs: [] },
      phases: ['waiting'],
    });
    await runCliUpgrade(options(), ports);
    expect(output.at(-1)).toContain('once active tasks finish');
  });

  it('reports rolled-back and blocked managed updates differently', async () => {
    const rolledBack = harness({
      installation: { kind: 'managed' },
      host: { status: 'daemon', version: '1.0.0', startArgs: [] },
      phases: ['observing', 'rolled-back'],
    });
    await expect(runCliUpgrade(options(), rolledBack.ports)).rejects.toThrow(
      'the previous release keeps running'
    );
    const blocked = harness({
      installation: { kind: 'managed' },
      host: { status: 'daemon', version: '1.0.0', startArgs: [] },
      phases: ['observing', 'blocked'],
    });
    await expect(runCliUpgrade(options(), blocked.ports)).rejects.toThrow(
      'the daemon may be stopped'
    );
  });

  it('installs a new managed release when no daemon runs', async () => {
    const { ports, events } = harness({ installation: { kind: 'managed' } });
    await runCliUpgrade(options(), ports);
    expect(events).toEqual(['resolve-managed latest stable', 'managed-install 1.1.0 stable']);
  });

  it('sends Windows managed installations to the PowerShell installer', async () => {
    const { ports, events } = harness({
      installation: { kind: 'managed' },
      platform: 'win32',
      host: { status: 'daemon', version: '1.0.0', startArgs: [] },
    });
    await expect(runCliUpgrade(options(), ports)).rejects.toThrow('PowerShell installer');
    expect(events).toEqual([]);
  });

  it('sends managed channel switches to the installer of the target channel', async () => {
    const { ports, events } = harness({ installation: { kind: 'managed' } });
    await expect(
      runCliUpgrade(options({ channel: 'next', allowChannelChange: true }), ports)
    ).rejects.toThrow('--channel next');
    expect(events).toEqual([]);
  });

  it('upgrades both an npm CLI and the managed daemon it forwards to', async () => {
    const { ports, events } = harness({
      managedPublished: true,
      host: { status: 'daemon', version: '1.0.0', startArgs: [] },
    });
    await runCliUpgrade(options(), ports);
    expect(events).toEqual([
      'resolve-npm latest',
      'npm install --global lody@1.1.0',
      'resolve-managed latest stable',
      'managed-upgrade 1.1.0 stable',
    ]);
  });

  it('skips a managed release that is already current', async () => {
    const { ports, events } = harness({
      installation: { kind: 'managed' },
      cliVersion: '1.1.0',
    });
    await runCliUpgrade(options(), ports);
    expect(events).toEqual(['resolve-managed latest stable']);
  });
});
