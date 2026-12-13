#!/usr/bin/env node
/**
 * Portable, reproducible TS (`3878436b569d637749037c9a0eaf06d582f6c6ea`) <-> Rust Roost interop driver.
 *
 * Usage:
 *   node apps/cli-rs/crates/engine/tests/fixtures/ts_3878436b5_roost_interop.mjs --generate
 *   node apps/cli-rs/crates/engine/tests/fixtures/ts_3878436b5_roost_interop.mjs --verify-rust
 *   node apps/cli-rs/crates/engine/tests/fixtures/ts_3878436b5_roost_interop.mjs --roundtrip
 */
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TS_BASELINE_COMMIT = '3878436b569d637749037c9a0eaf06d582f6c6ea';
const EXPECTED_ROOST_REV = 'e607667ee794f9938132a69c6c75e924c9ca3d7b';
const EXPECTED_ROOST_VERSION = '0.4.0';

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
  const vitestPkg = findPackageJson(['vitest']);
  const roostPkgPath = findPackageJson(['@loro-dev', 'roost']);
  const roostNodePkgPath = findPackageJson(['@loro-dev', 'roost-node']);
  const repoEnginePkgPath = findPackageJson(['@loro-dev', 'loro-repo-engine']);
  if (
    !existsSync(rootNodeModules) ||
    !existsSync(cliNodeModules) ||
    !vitestPkg ||
    !roostPkgPath ||
    !roostNodePkgPath ||
    !repoEnginePkgPath
  ) {
    const missing = [
      !existsSync(rootNodeModules) ? 'node_modules' : null,
      !existsSync(cliNodeModules) ? 'apps/cli/node_modules' : null,
      !vitestPkg ? 'vitest' : null,
      !roostPkgPath ? '@loro-dev/roost' : null,
      !roostNodePkgPath ? '@loro-dev/roost-node' : null,
      !repoEnginePkgPath ? '@loro-dev/loro-repo-engine' : null,
    ].filter(Boolean);
    fail(
      `Workspace Node dependencies are not installed in this checkout (missing: ${missing.join(', ')}).\n` +
        `Run on a prepared validation machine:\n` +
        `  cd ${repoRoot}\n` +
        `  pnpm install --frozen-lockfile\n` +
        `  node apps/cli-rs/crates/engine/tests/fixtures/ts_3878436b5_roost_interop.mjs --roundtrip`
    );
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
  return { rootNodeModules, cliNodeModules };
}

/**
 * Mirrors installed node_modules directories into the detached TS baseline worktree while
 * repointing `@lody/*` workspace packages to `worktreeDir/packages/*` so code comes solely
 * from commit `3878436b569d637749037c9a0eaf06d582f6c6ea`.
 */
function mirrorNodeModules(srcDir, dstDir, worktreeDir) {
  if (!existsSync(srcDir)) return;
  mkdirSync(dstDir, { recursive: true });
  for (const entry of readdirSync(srcDir)) {
    const srcEntry = join(srcDir, entry);
    const dstEntry = join(dstDir, entry);
    if (entry === '@lody') {
      mkdirSync(dstEntry, { recursive: true });
      for (const pkgName of readdirSync(srcEntry)) {
        const worktreePkg = join(worktreeDir, 'packages', pkgName);
        const target = existsSync(worktreePkg) ? worktreePkg : join(srcEntry, pkgName);
        if (!existsSync(join(dstEntry, pkgName))) {
          symlinkSync(target, join(dstEntry, pkgName));
        }
      }
      continue;
    }
    if (!existsSync(dstEntry)) {
      const targetType = statSync(srcEntry, { throwIfNoEntry: false })?.isDirectory()
        ? 'dir'
        : 'file';
      symlinkSync(srcEntry, dstEntry, targetType);
    }
  }
}

function linkWorkspaceNodeModules(worktreeDir, dirs) {
  mirrorNodeModules(dirs.rootNodeModules, join(worktreeDir, 'node_modules'), worktreeDir);
  mirrorNodeModules(dirs.cliNodeModules, join(worktreeDir, 'apps', 'cli', 'node_modules'), worktreeDir);
  const packagesDir = join(repoRoot, 'packages');
  if (existsSync(packagesDir)) {
    for (const pkg of readdirSync(packagesDir)) {
      const srcNm = join(packagesDir, pkg, 'node_modules');
      const dstNm = join(worktreeDir, 'packages', pkg, 'node_modules');
      if (existsSync(srcNm) && existsSync(join(worktreeDir, 'packages', pkg))) {
        mirrorNodeModules(srcNm, dstNm, worktreeDir);
      }
    }
  }
}

function runWorkerInTsBaseline(mode, extraEnv) {
  const dirs = assertNodeModulesReady();
  const worktreeDir = mkdtempSync(join(tmpdir(), 'lody-ts-3878436b5-worktree-'));
  try {
    execFileSync('git', ['-C', repoRoot, 'worktree', 'add', '--detach', worktreeDir, TS_BASELINE_COMMIT], {
      stdio: 'inherit',
    });
    linkWorkspaceNodeModules(worktreeDir, dirs);
    const workerTarget = join(
      worktreeDir,
      'apps',
      'cli',
      'tests',
      '__roost_3878436b5_interop__.test.ts'
    );
    copyFileSync(workerSourcePath, workerTarget);
    const vitestBin = join(dirs.cliNodeModules, 'vitest', 'vitest.mjs');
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
    try {
      execFileSync('git', ['-C', repoRoot, 'worktree', 'remove', '--force', worktreeDir], {
        stdio: 'ignore',
      });
    } catch {
      rmSync(worktreeDir, { recursive: true, force: true });
    }
  }
}

function runRustInteropTest() {
  execFileSync(
    'cargo',
    [
      'test',
      '-p',
      'lody-engine',
      '--lib',
      'ts_3878436b5_real_fixture_projects_identically_in_rust',
      '--',
      '--ignored',
      '--exact',
      '--nocapture',
    ],
    {
      cwd: cliRsDir,
      stdio: 'inherit',
    }
  );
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
  runWorkerInTsBaseline('generate', { ROOST_INTEROP_OUTPUT: tsFixturePath });
  console.log(`[roost-interop] Generated real TS fixture: ${tsFixturePath}`);
} else if (args.has('--verify-rust')) {
  if (!existsSync(rustBatchesPath)) {
    fail(`Missing Rust-exported batches at ${rustBatchesPath}; run Rust interop test first.`);
  }
  runWorkerInTsBaseline('verify-rust', { ROOST_INTEROP_INPUT: rustBatchesPath });
  console.log(`[roost-interop] Verified Rust -> TS decode on ${rustBatchesPath}`);
} else if (args.has('--roundtrip')) {
  runWorkerInTsBaseline('generate', { ROOST_INTEROP_OUTPUT: tsFixturePath });
  runRustInteropTest();
  runWorkerInTsBaseline('verify-rust', { ROOST_INTEROP_INPUT: rustBatchesPath });
  console.log('[roost-interop] Real TS <-> Rust Roost bidirectional roundtrip succeeded.');
} else {
  fail(`Unknown arguments: ${Array.from(args).join(' ')}`);
}
