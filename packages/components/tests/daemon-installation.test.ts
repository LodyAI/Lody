import { DEFAULT_RUNTIME_ARTIFACTS_BASE_URL } from '@lody/platform';
import { afterEach, expect, it, vi } from 'vitest';
afterEach(() => vi.unstubAllGlobals());
import { buildDaemonInstallCommands } from '../src/lib/daemon-installation';
it('pairs through official standalone installers, keeps Nightly/next selection and quotes credentials separately from URLs', () => {
  const result = buildDaemonInstallCommands({
    auth: "lody_pair_synthetic'$(echo unsafe)",
    channel: 'nightly',
  });
  expect(result.command).toContain(
    `'${new URL('/install.sh', DEFAULT_RUNTIME_ARTIFACTS_BASE_URL).href}'`
  );
  expect(result.command).toContain("--channel 'nightly'");
  expect(result.command).toContain("--auth 'lody_pair_synthetic'\"'\"'$(echo unsafe)'");
  expect(result.windowsCommand).toContain("-Auth 'lody_pair_synthetic''$(echo unsafe)'");
  expect(result.windowsCommand).toContain(
    `'${new URL('/install.ps1', DEFAULT_RUNTIME_ARTIFACTS_BASE_URL).href}'`
  );
  expect(buildDaemonInstallCommands({ channel: 'staging' }).command).toContain("--channel 'next'");
  expect(() => buildDaemonInstallCommands({ auth: 'bad\ncredential' })).toThrow();
});

it.each([
  ['stable', 'stable'],
  ['staging', 'next'],
  ['nightly', 'nightly'],
])('uses the %s client build to choose the %s initial release', (build, expected) => {
  vi.stubGlobal('__DESKTOP_RELEASE_CHANNEL__', build);
  expect(buildDaemonInstallCommands().command).toContain(`--channel '${expected}'`);
});

it('builds the encrypted one-line pairing command from the pairing payload alone', () => {
  const payload = 'eyJ2ZXJzaW9uIjoyfQ_synthetic-offer';
  const result = buildDaemonInstallCommands({ e2eeOffer: payload, channel: 'stable' });
  expect(result.command).toBe(
    `curl -fsSL '${new URL('/install.sh', DEFAULT_RUNTIME_ARTIFACTS_BASE_URL).href}' | sh -s -- --channel 'stable' --e2ee-offer '${payload}'`
  );
  expect(result.windowsCommand).toContain(` -E2eeOffer '${payload}'`);
  expect(result.command).not.toContain('--auth');
  expect(() => buildDaemonInstallCommands({ e2eeOffer: "x' --auth 'y" })).toThrow();
  expect(() => buildDaemonInstallCommands({ e2eeOffer: payload, auth: 'lody_pair_x' })).toThrow();
});

it('installs the experimental Rust daemon from nightly on macOS and Linux and leaves Windows unchanged', () => {
  const base = `curl -fsSL '${new URL('/install.sh', DEFAULT_RUNTIME_ARTIFACTS_BASE_URL).href}' | sh -s --`;
  const standard = buildDaemonInstallCommands({ channel: 'stable', auth: 'lody_pair_x' });
  const rust = buildDaemonInstallCommands({
    channel: 'stable',
    auth: 'lody_pair_x',
    rustDaemon: true,
  });
  // The Rust daemon is published on nightly only, whichever channel this client was built for.
  expect(rust.command).toBe(`${base} --channel 'nightly' --runtime 'rust' --auth 'lody_pair_x'`);
  expect(rust.windowsCommand).toBe(standard.windowsCommand);
  expect(rust.windowsCommand).not.toContain('rust');

  const payload = 'eyJ2ZXJzaW9uIjoyfQ_synthetic-offer';
  expect(
    buildDaemonInstallCommands({ channel: 'next', e2eeOffer: payload, rustDaemon: true })
  ).toEqual({
    command: `${base} --channel 'nightly' --runtime 'rust' --e2ee-offer '${payload}'`,
    windowsCommand: buildDaemonInstallCommands({ channel: 'next', e2eeOffer: payload })
      .windowsCommand,
  });
  // The Rust daemon never signs in interactively, so a command with no credential for it to
  // connect with stays on the standard daemon whatever the switch says.
  expect(buildDaemonInstallCommands({ channel: 'stable', rustDaemon: true })).toEqual(
    buildDaemonInstallCommands({ channel: 'stable' })
  );
  expect(buildDaemonInstallCommands({ channel: 'stable', rustDaemon: true }).command).not.toContain(
    '--runtime'
  );

  // Off, or unspecified, is exactly the standard command.
  expect(buildDaemonInstallCommands({ channel: 'stable', rustDaemon: false })).toEqual(
    buildDaemonInstallCommands({ channel: 'stable' })
  );
  expect(buildDaemonInstallCommands({ channel: 'stable' }).command).not.toContain('--runtime');
  expect(() => buildDaemonInstallCommands({ auth: 'bad\ncredential', rustDaemon: true })).toThrow();
});
