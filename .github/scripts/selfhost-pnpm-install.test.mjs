import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  installSelfhostWorkspace,
  isTransientPnpmInstallError,
  mergeMinimumReleaseAgeExcludes,
  parseSelfhostPnpmInstallArgs,
  stripSkippedPostinstallPackages,
} from './selfhost-pnpm-install.mjs';

await test('stripSkippedPostinstallPackages removes @posthog/cli only from onlyBuiltDependencies', () => {
  const input = [
    'packages:',
    '  - apps/*',
    '',
    'onlyBuiltDependencies:',
    "  - '@posthog/cli'",
    "  - '@swc/core'",
    '  - esbuild',
    '',
    'overrides:',
    "  '@posthog/cli': 0.7.33",
    '',
  ].join('\n');

  const result = stripSkippedPostinstallPackages(input);
  assert.equal(result.changed, true);
  assert.equal(
    result.content,
    [
      'packages:',
      '  - apps/*',
      '',
      'onlyBuiltDependencies:',
      "  - '@swc/core'",
      '  - esbuild',
      '',
      'overrides:',
      "  '@posthog/cli': 0.7.33",
      '',
    ].join('\n')
  );
});

await test('isTransientPnpmInstallError matches transient GitHub CDN HTTP 618 and network errors only', () => {
  assert.equal(
    isTransientPnpmInstallError(
      'Error fetching release: HTTP 618 from https://release-assets.githubusercontent.com/...'
    ),
    true
  );
  assert.equal(isTransientPnpmInstallError('ERR_PNPM_FETCH_503 Service Unavailable'), true);
  assert.equal(isTransientPnpmInstallError('ERR_PNPM_OUTDATED_LOCKFILE'), false);
});

await test('installSelfhostWorkspace strips @posthog/cli during install, retries transient HTTP 618, and restores pnpm-workspace.yaml', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'selfhost-pnpm-install-'));
  const workspaceYamlPath = join(dir, 'pnpm-workspace.yaml');
  const originalYaml = ['onlyBuiltDependencies:', "  - '@posthog/cli'", '  - esbuild', ''].join(
    '\n'
  );
  writeFileSync(workspaceYamlPath, originalYaml, 'utf8');

  const seenYamlDuringAttempts = [];
  const sleepDelays = [];

  try {
    await installSelfhostWorkspace({
      dir,
      maxRetries: 2,
      baseDelayMs: 250,
      sleep: async (ms) => {
        sleepDelays.push(ms);
      },
      runCommand: async () => {
        seenYamlDuringAttempts.push(readFileSync(workspaceYamlPath, 'utf8'));
        if (seenYamlDuringAttempts.length === 1) {
          return {
            status: 1,
            output:
              'Error fetching release: HTTP 618 from https://release-assets.githubusercontent.com/x',
            error: null,
            errorMessage: 'corepack pnpm install exited with code 1',
          };
        }
        return { status: 0, output: 'Done', error: null };
      },
    });

    assert.equal(seenYamlDuringAttempts.length, 2);
    for (const content of seenYamlDuringAttempts) {
      assert.doesNotMatch(content, /@posthog\/cli/u);
      assert.match(content, /- esbuild/u);
    }
    assert.deepEqual(sleepDelays, [250]);
    assert.equal(readFileSync(workspaceYamlPath, 'utf8'), originalYaml);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test('installSelfhostWorkspace falls back once to --no-frozen-lockfile on lockfile mismatch errors', async () => {
  for (const errorOutput of [
    'ERR_PNPM_OUTDATED_LOCKFILE Cannot install with frozen-lockfile',
    'ERR_PNPM_LOCKFILE_CONFIG_MISMATCH Cannot proceed with the frozen installation. The current "patchedDependencies" configuration doesn\'t match the value found in the lockfile',
  ]) {
    const dir = mkdtempSync(join(tmpdir(), 'selfhost-pnpm-install-lockfile-'));
    const workspaceYamlPath = join(dir, 'pnpm-workspace.yaml');
    const originalYaml = "onlyBuiltDependencies:\n  - '@posthog/cli'\n";
    writeFileSync(workspaceYamlPath, originalYaml, 'utf8');

    const seenArgs = [];
    try {
      await installSelfhostWorkspace({
        dir,
        maxRetries: 2,
        baseDelayMs: 100,
        sleep: async () => {
          throw new Error('should not sleep before lockfile fallback');
        },
        runCommand: async (_command, args) => {
          seenArgs.push(args);
          if (seenArgs.length === 1) {
            return {
              status: 1,
              output: errorOutput,
              error: null,
              errorMessage: 'corepack pnpm install exited with code 1',
            };
          }
          return { status: 0, output: 'Done', error: null };
        },
      });
      assert.deepEqual(seenArgs, [
        ['pnpm', 'install', '--frozen-lockfile', '--prefer-offline'],
        ['pnpm', 'install', '--no-frozen-lockfile', '--prefer-offline'],
      ]);
      assert.equal(readFileSync(workspaceYamlPath, 'utf8'), originalYaml);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

await test('installSelfhostWorkspace fails fast on non-transient install errors and still restores pnpm-workspace.yaml', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'selfhost-pnpm-install-fail-'));
  const workspaceYamlPath = join(dir, 'pnpm-workspace.yaml');
  const originalYaml = "onlyBuiltDependencies:\n  - '@posthog/cli'\n";
  writeFileSync(workspaceYamlPath, originalYaml, 'utf8');

  let attempts = 0;
  try {
    await assert.rejects(
      () =>
        installSelfhostWorkspace({
          dir,
          maxRetries: 2,
          baseDelayMs: 100,
          sleep: async () => {
            throw new Error('should not retry non-transient error');
          },
          runCommand: async () => {
            attempts += 1;
            return {
              status: 1,
              output: 'ERR_PNPM_NO_MATCHING_VERSION No matching version found',
              error: null,
              errorMessage: 'corepack pnpm install exited with code 1',
            };
          },
        }),
      /exited with code 1/u
    );
    assert.equal(attempts, 1);
    assert.equal(readFileSync(workspaceYamlPath, 'utf8'), originalYaml);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test('parseSelfhostPnpmInstallArgs forwards filtered pnpm prefix arguments before install', async () => {
  const parsed = parseSelfhostPnpmInstallArgs([
    '/tmp/selfhost',
    '--',
    '--filter',
    '{.}',
    '--fail-if-no-match',
  ]);
  assert.deepEqual(parsed, {
    dir: '/tmp/selfhost',
    pnpmPrefixArgs: ['--filter', '{.}', '--fail-if-no-match'],
  });

  const seenArgs = [];
  await installSelfhostWorkspace({
    dir: tmpdir(),
    pnpmPrefixArgs: parsed.pnpmPrefixArgs,
    runCommand: async (command, args) => {
      seenArgs.push([command, args]);
      return { status: 0, output: 'Done', error: null };
    },
  });
  assert.deepEqual(seenArgs, [
    [
      'corepack',
      [
        'pnpm',
        '--filter',
        '{.}',
        '--fail-if-no-match',
        'install',
        '--frozen-lockfile',
        '--prefer-offline',
      ],
    ],
  ]);
});

await test('mergeMinimumReleaseAgeExcludes merges only missing entries from lody-oss and restores pnpm-workspace.yaml', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'selfhost-pnpm-install-age-'));
  const workspaceYamlPath = join(dir, 'pnpm-workspace.yaml');
  const ossDir = join(dir, 'lody-oss');
  mkdirSync(ossDir, { recursive: true });
  const originalYaml = [
    'packages:',
    '  - apps/*',
    '',
    'minimumReleaseAge: 10080',
    'minimumReleaseAgeExclude:',
    "  - '@sorbetai/acp@0.1.0-alpha.34'",
    '',
    'onlyBuiltDependencies:',
    '  - esbuild',
    '',
  ].join('\n');
  const ossYaml = [
    'minimumReleaseAge: 10080',
    'minimumReleaseAgeExclude:',
    "  - '@sorbetai/acp@0.1.0-alpha.34'",
    "  - '@sorbetai/acp@0.1.0-alpha.41'",
    "  - '@sorbetai/providers'",
    '',
  ].join('\n');
  writeFileSync(workspaceYamlPath, originalYaml, 'utf8');
  writeFileSync(join(ossDir, 'pnpm-workspace.yaml'), ossYaml, 'utf8');

  const mergedDirect = mergeMinimumReleaseAgeExcludes(originalYaml, ossYaml);
  assert.deepEqual(mergedDirect.added, ['@sorbetai/acp@0.1.0-alpha.41', '@sorbetai/providers']);

  let seenYaml = '';
  try {
    await installSelfhostWorkspace({
      dir,
      runCommand: async () => {
        seenYaml = readFileSync(workspaceYamlPath, 'utf8');
        return { status: 0, output: 'Done', error: null };
      },
    });
    assert.match(seenYaml, /@sorbetai\/acp@0\.1\.0-alpha\.41/u);
    assert.match(seenYaml, /@sorbetai\/providers/u);
    assert.equal(readFileSync(workspaceYamlPath, 'utf8'), originalYaml);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
