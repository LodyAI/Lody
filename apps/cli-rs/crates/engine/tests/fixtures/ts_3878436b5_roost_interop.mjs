#!/usr/bin/env node
/**
 * Portable, reproducible TS (`3878436b569d637749037c9a0eaf06d582f6c6ea`) <-> Rust Roost interop driver.
 *
 * Usage:
 *   node apps/cli-rs/crates/engine/tests/fixtures/ts_3878436b5_roost_interop.mjs --generate
 *   node apps/cli-rs/crates/engine/tests/fixtures/ts_3878436b5_roost_interop.mjs --verify-rust
 *   node apps/cli-rs/crates/engine/tests/fixtures/ts_3878436b5_roost_interop.mjs --roundtrip
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TS_BASELINE_COMMIT = '3878436b569d637749037c9a0eaf06d582f6c6ea';
const EXPECTED_ROOST_REV = 'e607667ee794f9938132a69c6c75e924c9ca3d7b';
const EXPECTED_ROOST_VERSION = '0.4.0';
const EXPECTED_ACP_CORE_REV = '9fc8d81d3bcda55a731d8ceea297b195f09b3109';
const RUST_INTEROP_TEST_PATH =
  'session_loro::roost::tests::ts_3878436b5_real_fixture_projects_identically_in_rust';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const repoRoot = resolve(__dirname, '../../../../../..');
const cliRsDir = join(repoRoot, 'apps', 'cli-rs');
const cargoLockPath = join(cliRsDir, 'Cargo.lock');
const workerSourcePath = join(__dirname, 'ts_3878436b5_roost_worker.ts');
const interopDir = join(cliRsDir, 'target', 'roost-interop');
const tsFixturePath = join(interopDir, 'ts_3878436b5_roost_interop.json');
const rustBatchesPath = join(interopDir, 'rust_to_ts_roost_batches.json');

function fail(message) {
  console.error(`[roost-interop] ERROR: ${message}`);
  process.exit(1);
}

function assertCargoLockPinned() {
  if (!existsSync(cargoLockPath)) {
    fail(`Missing ${cargoLockPath}`);
  }
  const lockText = readFileSync(cargoLockPath, 'utf8');
  const roostBlock =
    /\[\[package\]\]\s*\nname = "loro-roost"\s*\nversion = "([^"]+)"\s*\nsource = "([^"]+)"/.exec(
      lockText
    );
  if (!roostBlock) {
    fail(`Could not locate loro-roost entry in ${cargoLockPath}`);
  }
  const [, version, source] = roostBlock;
  if (version !== EXPECTED_ROOST_VERSION || !source.includes(EXPECTED_ROOST_REV)) {
    fail(
      `Cargo.lock loro-roost mismatch: expected ${EXPECTED_ROOST_VERSION} @ ${EXPECTED_ROOST_REV}, got ${version} (${source})`
    );
  }
}

function assertTsCommitAvailable() {
  try {
    execFileSync('git', ['-C', repoRoot, 'cat-file', '-e', `${TS_BASELINE_COMMIT}^{commit}`], {
      stdio: 'ignore',
    });
  } catch {
    fail(
      `TS baseline commit ${TS_BASELINE_COMMIT} is missing locally. Fetch it first:\n` +
        `  git -C ${repoRoot} fetch origin ${TS_BASELINE_COMMIT}`
    );
  }
}

function findPackageJson(relPkgPath) {
  const candidates = [
    join(repoRoot, 'node_modules', ...relPkgPath, 'package.json'),
    join(repoRoot, 'apps', 'cli', 'node_modules', ...relPkgPath, 'package.json'),
    join(repoRoot, 'packages', 'shared', 'node_modules', ...relPkgPath, 'package.json'),
  ];
  return candidates.find((candidate) => existsSync(candidate));
}

function assertNodeModulesReady() {
  const rootNodeModules = join(repoRoot, 'node_modules');
  const cliNodeModules = join(repoRoot, 'apps', 'cli', 'node_modules');
  const sharedNodeModules = join(repoRoot, 'packages', 'shared', 'node_modules');
  const acpCoreDir = join(repoRoot, 'packages', 'acp-extension-core');
  const acpCorePkg = join(acpCoreDir, 'package.json');
  const acpCoreDist = join(acpCoreDir, 'dist', 'index.js');
  const sharedAcpCoreEntry = join(sharedNodeModules, 'acp-extension-core', 'dist', 'index.js');
  const vitestPkg = findPackageJson(['vitest']);
  const roostPkgPath = findPackageJson(['@loro-dev', 'roost']);
  const roostNodePkgPath = findPackageJson(['@loro-dev', 'roost-node']);
  const repoEnginePkgPath = findPackageJson(['@loro-dev', 'loro-repo-engine']);

  const missing = [
    !existsSync(rootNodeModules) ? 'node_modules' : null,
    !existsSync(cliNodeModules) ? 'apps/cli/node_modules' : null,
    !existsSync(sharedNodeModules) ? 'packages/shared/node_modules' : null,
    !vitestPkg ? 'vitest' : null,
    !roostPkgPath ? '@loro-dev/roost' : null,
    !roostNodePkgPath ? '@loro-dev/roost-node' : null,
    !repoEnginePkgPath ? '@loro-dev/loro-repo-engine' : null,
    !existsSync(acpCorePkg) ? 'packages/acp-extension-core/package.json' : null,
    !existsSync(acpCoreDist) ? 'packages/acp-extension-core/dist/index.js' : null,
    !existsSync(sharedAcpCoreEntry)
      ? 'packages/shared/node_modules/acp-extension-core/dist/index.js'
      : null,
  ].filter(Boolean);

  if (missing.length > 0) {
    fail(
      `Workspace Node/submodule dependencies are not ready in ${repoRoot} (missing: ${missing.join(', ')}).\n` +
        `This script does not fetch packages from the network. Ensure the validation checkout already has:\n` +
        `  1. packages/acp-extension-core checked out at ${EXPECTED_ACP_CORE_REV} with built dist/index.js\n` +
        `  2. matching workspace node_modules (e.g. offline pnpm install / prepared node_modules + acp-extension-core)\n` +
        `Then re-run:\n` +
        `  node apps/cli-rs/crates/engine/tests/fixtures/ts_3878436b5_roost_interop.mjs --roundtrip`
    );
  }

  if (existsSync(join(acpCoreDir, '.git'))) {
    let actualRev = '';
    try {
      actualRev = execFileSync('git', ['-C', acpCoreDir, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      fail(`Unable to read git HEAD of ${acpCoreDir}`);
    }
    if (actualRev !== EXPECTED_ACP_CORE_REV) {
      fail(
        `packages/acp-extension-core git revision mismatch: expected ${EXPECTED_ACP_CORE_REV}, got ${actualRev}`
      );
    }
  }

  const roostPkg = JSON.parse(readFileSync(roostPkgPath, 'utf8'));
  const roostNodePkg = JSON.parse(readFileSync(roostNodePkgPath, 'utf8'));
  if (
    roostPkg.version !== EXPECTED_ROOST_VERSION ||
    roostNodePkg.version !== EXPECTED_ROOST_VERSION
  ) {
    fail(
      `Installed Roost npm packages must match Cargo.lock (${EXPECTED_ROOST_VERSION}), got @loro-dev/roost=${roostPkg.version}, @loro-dev/roost-node=${roostNodePkg.version}`
    );
  }

  return {
    rootNodeModules,
    cliNodeModules,
    acpCoreRealDir: realpathSync(acpCoreDir),
  };
}

function resolveMirroredTarget(srcEntry, entryName, worktreeDir, acpCoreRealDir) {
  const realSrc = existsSync(srcEntry) ? realpathSync(srcEntry) : srcEntry;
  const repoPackagesPrefix = join(repoRoot, 'packages') + '/';
  if (entryName === 'acp-extension-core' || realSrc === acpCoreRealDir) {
    return acpCoreRealDir;
  }
  if (realSrc.startsWith(repoPackagesPrefix)) {
    const relPkg = realSrc.slice(repoPackagesPrefix.length).split('/')[0];
    const worktreePkg = join(worktreeDir, 'packages', relPkg);
    if (existsSync(join(worktreePkg, 'package.json'))) {
      return worktreePkg;
    }
  }
  return realSrc;
}

/**
 * Mirrors installed node_modules directories into the detached TS baseline worktree while
 * repointing `@lody/*` and non-gitlink `packages/*` workspace packages to `worktreeDir/packages/*`,
 * and pointing `acp-extension-core` to the prepared `9fc8d81d3bcda55a731d8ceea297b195f09b3109` dir.
 */
function mirrorNodeModules(srcDir, dstDir, worktreeDir, acpCoreRealDir, createdSymlinks) {
  if (!existsSync(srcDir)) return;
  mkdirSync(dstDir, { recursive: true });
  for (const entry of readdirSync(srcDir)) {
    const srcEntry = join(srcDir, entry);
    const dstEntry = join(dstDir, entry);
    if (entry === '@lody') {
      mkdirSync(dstEntry, { recursive: true });
      for (const pkgName of readdirSync(srcEntry)) {
        const pkgSrc = join(srcEntry, pkgName);
        if (!existsSync(pkgSrc)) continue;
        const pkgDst = join(dstEntry, pkgName);
        const worktreePkg = join(worktreeDir, 'packages', pkgName);
        const target = existsSync(join(worktreePkg, 'package.json'))
          ? worktreePkg
          : realpathSync(pkgSrc);
        if (!existsSync(pkgDst)) {
          symlinkSync(target, pkgDst, 'dir');
          createdSymlinks.push(pkgDst);
        }
      }
      continue;
    }
    if (!existsSync(srcEntry)) {
      if (entry === 'acp-extension-core' && !existsSync(dstEntry)) {
        symlinkSync(acpCoreRealDir, dstEntry, 'dir');
        createdSymlinks.push(dstEntry);
      }
      continue;
    }
    if (!existsSync(dstEntry)) {
      const target = resolveMirroredTarget(srcEntry, entry, worktreeDir, acpCoreRealDir);
      const targetType = statSync(target, { throwIfNoEntry: false })?.isDirectory()
        ? 'dir'
        : 'file';
      symlinkSync(target, dstEntry, targetType);
      createdSymlinks.push(dstEntry);
    }
  }
}

function linkWorkspaceNodeModules(worktreeDir, dirs) {
  const createdSymlinks = [];
  const worktreeAcpCore = join(worktreeDir, 'packages', 'acp-extension-core');
  if (
    existsSync(worktreeAcpCore) &&
    lstatSync(worktreeAcpCore).isDirectory() &&
    readdirSync(worktreeAcpCore).length === 0
  ) {
    rmdirSync(worktreeAcpCore);
    symlinkSync(dirs.acpCoreRealDir, worktreeAcpCore, 'dir');
    createdSymlinks.push(worktreeAcpCore);
  }

  mirrorNodeModules(
    dirs.rootNodeModules,
    join(worktreeDir, 'node_modules'),
    worktreeDir,
    dirs.acpCoreRealDir,
    createdSymlinks
  );
  mirrorNodeModules(
    dirs.cliNodeModules,
    join(worktreeDir, 'apps', 'cli', 'node_modules'),
    worktreeDir,
    dirs.acpCoreRealDir,
    createdSymlinks
  );
  const packagesDir = join(repoRoot, 'packages');
  if (existsSync(packagesDir)) {
    for (const pkg of readdirSync(packagesDir)) {
      const srcNm = join(packagesDir, pkg, 'node_modules');
      const dstNm = join(worktreeDir, 'packages', pkg, 'node_modules');
      if (existsSync(srcNm) && existsSync(join(worktreeDir, 'packages', pkg))) {
        mirrorNodeModules(srcNm, dstNm, worktreeDir, dirs.acpCoreRealDir, createdSymlinks);
      }
    }
  }
  return createdSymlinks;
}

function runWorkerInTsBaseline(mode, extraEnv) {
  const dirs = assertNodeModulesReady();
  const worktreeDir = mkdtempSync(join(tmpdir(), 'lody-ts-3878436b5-worktree-'));
  let createdSymlinks = [];
  try {
    execFileSync(
      'git',
      ['-C', repoRoot, 'worktree', 'add', '--detach', worktreeDir, TS_BASELINE_COMMIT],
      {
        stdio: 'inherit',
      }
    );
    createdSymlinks = linkWorkspaceNodeModules(worktreeDir, dirs);
    const workerTarget = join(
      worktreeDir,
      'apps',
      'cli',
      'tests',
      '__roost_3878436b5_interop__.test.ts'
    );
    copyFileSync(workerSourcePath, workerTarget);
    const vitestPkg = findPackageJson(['vitest']);
    const vitestBin = join(dirname(vitestPkg), 'vitest.mjs');
    execFileSync(
      process.execPath,
      [vitestBin, 'run', 'tests/__roost_3878436b5_interop__.test.ts'],
      {
        cwd: join(worktreeDir, 'apps', 'cli'),
        env: {
          ...process.env,
          ROOST_INTEROP_MODE: mode,
          ...extraEnv,
        },
        stdio: 'inherit',
      }
    );
  } finally {
    for (const linkPath of createdSymlinks.reverse()) {
      try {
        if (lstatSync(linkPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
          unlinkSync(linkPath);
        }
      } catch {
        // Best-effort unlink before removing temporary worktree.
      }
    }
    try {
      execFileSync('git', ['-C', repoRoot, 'worktree', 'remove', '--force', worktreeDir], {
        stdio: 'ignore',
      });
    } catch {
      rmSync(worktreeDir, { recursive: true, force: true });
    }
  }
}

function runGeneratePhase() {
  rmSync(tsFixturePath, { force: true });
  const startedAtMs = Date.now();
  runWorkerInTsBaseline('generate', { ROOST_INTEROP_OUTPUT: tsFixturePath });
  if (!existsSync(tsFixturePath)) {
    fail(`TS generator finished without writing ${tsFixturePath}`);
  }
  const stat = statSync(tsFixturePath);
  if (stat.mtimeMs < startedAtMs - 1000 || stat.size === 0) {
    fail(`Generated TS fixture at ${tsFixturePath} appears stale or empty`);
  }
}

function runRustInteropTest() {
  rmSync(rustBatchesPath, { force: true });
  const startedAtMs = Date.now();
  const res = spawnSync(
    'cargo',
    [
      'test',
      '-p',
      'lody-engine',
      '--lib',
      RUST_INTEROP_TEST_PATH,
      '--',
      '--ignored',
      '--exact',
      '--nocapture',
    ],
    {
      cwd: cliRsDir,
      encoding: 'utf8',
    }
  );
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  if (res.error) {
    fail(`Failed to run cargo test: ${res.error.message}`);
  }
  if (res.status !== 0) {
    fail(`cargo test exited with code ${res.status}`);
  }
  const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
  if (!combined.includes(`test ${RUST_INTEROP_TEST_PATH} ... ok`)) {
    fail(
      `cargo test did not report passing exact test '${RUST_INTEROP_TEST_PATH}'; refusing potential 0-test false pass`
    );
  }
  if (!/\b1 passed;\s*0 failed\b/.test(combined)) {
    fail(`cargo test summary did not match '1 passed; 0 failed'; refusing ambiguous test summary`);
  }
  if (!existsSync(rustBatchesPath)) {
    fail(`Rust interop test finished without writing ${rustBatchesPath}`);
  }
  const stat = statSync(rustBatchesPath);
  if (stat.mtimeMs < startedAtMs - 1000 || stat.size === 0) {
    fail(`Rust exported batches file at ${rustBatchesPath} appears stale or empty`);
  }
}

const args = new Set(process.argv.slice(2));
if (args.size === 0 || args.has('--help') || args.has('-h')) {
  console.log(
    'Usage: node apps/cli-rs/crates/engine/tests/fixtures/ts_3878436b5_roost_interop.mjs [--generate | --verify-rust | --roundtrip]'
  );
  process.exit(0);
}

assertCargoLockPinned();
assertTsCommitAvailable();
mkdirSync(interopDir, { recursive: true });

if (args.has('--generate')) {
  runGeneratePhase();
  console.log(`[roost-interop] Generated real TS fixture: ${tsFixturePath}`);
} else if (args.has('--verify-rust')) {
  if (!existsSync(rustBatchesPath)) {
    fail(`Missing Rust-exported batches at ${rustBatchesPath}; run Rust interop test first.`);
  }
  runWorkerInTsBaseline('verify-rust', { ROOST_INTEROP_INPUT: rustBatchesPath });
  console.log(`[roost-interop] Verified Rust -> TS decode on ${rustBatchesPath}`);
} else if (args.has('--roundtrip')) {
  runGeneratePhase();
  runRustInteropTest();
  runWorkerInTsBaseline('verify-rust', { ROOST_INTEROP_INPUT: rustBatchesPath });
  console.log('[roost-interop] Real TS <-> Rust Roost bidirectional roundtrip succeeded.');
} else {
  fail(`Unknown arguments: ${Array.from(args).join(' ')}`);
}
