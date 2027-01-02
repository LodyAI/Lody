#!/usr/bin/env node
/**
 * Exercise a real upgrade from TS 3878436b5 (wire v1) through the Rust writer to current TS.
 * The pinned checkout supplied via --ts-dir or ROOST_INTEROP_TS_DIR only provides dependencies
 * for fresh detached worktrees. The old reader must reject newer writes and retain its own
 * history. Current apps/cli then reopens the same database and replays the entire stream.
 *
 * Usage:
 *   node apps/cli-rs/crates/engine/tests/fixtures/ts_3878436b5_roost_interop.mjs --roundtrip --ts-dir <path>
 *   node apps/cli-rs/crates/engine/tests/fixtures/ts_3878436b5_roost_interop.mjs --generate --ts-dir <path>
 *   node apps/cli-rs/crates/engine/tests/fixtures/ts_3878436b5_roost_interop.mjs --verify-rust --ts-dir <path>
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  constants,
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
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TS_BASELINE_COMMIT = '3878436b569d637749037c9a0eaf06d582f6c6ea';
const EXPECTED_ROOST_REV = '4a915e8615afec99c0a44bb215241eb5f86e9b7f';
const EXPECTED_ROOST_VERSION = '0.4.0';
const EXPECTED_STREAMS_CLIENT_VERSION = '0.17.2';
const EXPECTED_ACP_CORE_REV = '9fc8d81d3bcda55a731d8ceea297b195f09b3109';
const RUST_INTEROP_TEST_PATH =
  'session_loro::roost::tests::ts_3878436b5_real_fixture_projects_identically_in_rust';

const TS_LOCK_AND_MANIFEST_FILES = [
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'package.json',
  'apps/cli/package.json',
  'packages/shared/package.json',
];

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

function gitBaselineBlobOid(relPath) {
  return execFileSync('git', ['-C', repoRoot, 'rev-parse', `${TS_BASELINE_COMMIT}:${relPath}`], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function findLockfileMismatch(candidateRoot) {
  const mismatches = [];
  for (const relPath of TS_LOCK_AND_MANIFEST_FILES) {
    const absPath = join(candidateRoot, relPath);
    if (!existsSync(absPath)) {
      mismatches.push(`${relPath} (missing)`);
      continue;
    }
    const actualOid = execFileSync('git', ['hash-object', absPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    const expectedOid = gitBaselineBlobOid(relPath);
    if (actualOid !== expectedOid) {
      mismatches.push(`${relPath} (differs from ${TS_BASELINE_COMMIT})`);
    }
  }
  return mismatches;
}

function findPackageJson(baseRoot, relPkgPath) {
  const candidates = [
    join(baseRoot, 'node_modules', ...relPkgPath, 'package.json'),
    join(baseRoot, 'apps', 'cli', 'node_modules', ...relPkgPath, 'package.json'),
    join(baseRoot, 'packages', 'shared', 'node_modules', ...relPkgPath, 'package.json'),
  ];
  return candidates.find((candidate) => existsSync(candidate));
}

function resolveAcpCoreSource(rootDir) {
  const dir = join(rootDir, 'packages', 'acp-extension-core');
  if (existsSync(join(dir, 'package.json')) && existsSync(join(dir, 'dist', 'index.js'))) {
    if (existsSync(join(dir, '.git'))) {
      const rev = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (rev !== EXPECTED_ACP_CORE_REV) {
        fail(`${dir} git revision mismatch: expected ${EXPECTED_ACP_CORE_REV}, got ${rev}`);
      }
    }
    return realpathSync(dir);
  }
  return null;
}

function assertTsBaselineDirValid(tsDir) {
  const resolvedTsDir = resolve(tsDir);
  if (!existsSync(resolvedTsDir)) {
    fail(`Specified TS baseline directory does not exist: ${resolvedTsDir}`);
  }
  if (existsSync(join(resolvedTsDir, '.git'))) {
    let actualHead = '';
    try {
      actualHead = execFileSync('git', ['-C', resolvedTsDir, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      fail(`Unable to inspect git HEAD of TS baseline directory ${resolvedTsDir}`);
    }
    if (actualHead !== TS_BASELINE_COMMIT) {
      fail(
        `TS baseline directory ${resolvedTsDir} is at commit ${actualHead}, expected ${TS_BASELINE_COMMIT}`
      );
    }
    const dirtyCheck = spawnSync(
      'git',
      ['-C', resolvedTsDir, 'status', '--porcelain', '--', ...TS_LOCK_AND_MANIFEST_FILES],
      { encoding: 'utf8' }
    );
    if (dirtyCheck.status === 0 && dirtyCheck.stdout.trim().length > 0) {
      fail(
        `TS baseline directory ${resolvedTsDir} has uncommitted lockfile/manifest changes:\n${dirtyCheck.stdout.trim()}`
      );
    }
  }

  const mismatches = findLockfileMismatch(resolvedTsDir);
  if (mismatches.length > 0) {
    fail(
      `Directory ${resolvedTsDir} does not match TS baseline ${TS_BASELINE_COMMIT} manifests/lockfile (${mismatches.join(', ')})`
    );
  }

  const rootNodeModules = join(resolvedTsDir, 'node_modules');
  const pnpmModulesLock = join(rootNodeModules, '.pnpm', 'lock.yaml');
  const cliNodeModules = join(resolvedTsDir, 'apps', 'cli', 'node_modules');
  const sharedNodeModules = join(resolvedTsDir, 'packages', 'shared', 'node_modules');
  const cliVitestPkg = join(cliNodeModules, 'vitest', 'package.json');
  const sharedFlockWasmPkg = join(sharedNodeModules, '@loro-dev', 'flock-wasm', 'package.json');
  const sharedRoostPkg = join(sharedNodeModules, '@loro-dev', 'roost', 'package.json');
  const cliRoostNodePkg = join(cliNodeModules, '@loro-dev', 'roost-node', 'package.json');
  const sharedRepoEnginePkg = join(
    sharedNodeModules,
    '@loro-dev',
    'loro-repo-engine',
    'package.json'
  );
  const streamsClientPkg = findPackageJson(resolvedTsDir, ['@loro-dev', 'streams-client']);
  const acpCoreRealDir = resolveAcpCoreSource(resolvedTsDir);
  const sharedAcpCoreEntry = join(sharedNodeModules, 'acp-extension-core', 'dist', 'index.js');

  const missing = [
    !existsSync(rootNodeModules) ? 'node_modules' : null,
    !existsSync(pnpmModulesLock) ? 'node_modules/.pnpm/lock.yaml' : null,
    !existsSync(cliNodeModules) ? 'apps/cli/node_modules' : null,
    !existsSync(sharedNodeModules) ? 'packages/shared/node_modules' : null,
    !existsSync(cliVitestPkg) ? 'apps/cli/node_modules/vitest/package.json' : null,
    !existsSync(sharedFlockWasmPkg)
      ? 'packages/shared/node_modules/@loro-dev/flock-wasm/package.json'
      : null,
    !existsSync(sharedRoostPkg)
      ? 'packages/shared/node_modules/@loro-dev/roost/package.json'
      : null,
    !existsSync(cliRoostNodePkg) ? 'apps/cli/node_modules/@loro-dev/roost-node/package.json' : null,
    !existsSync(sharedRepoEnginePkg)
      ? 'packages/shared/node_modules/@loro-dev/loro-repo-engine/package.json'
      : null,
    !streamsClientPkg ? '@loro-dev/streams-client/package.json' : null,
    !acpCoreRealDir
      ? `packages/acp-extension-core (rev ${EXPECTED_ACP_CORE_REV} with built dist/index.js)`
      : null,
    !existsSync(sharedAcpCoreEntry)
      ? 'packages/shared/node_modules/acp-extension-core/dist/index.js'
      : null,
  ].filter(Boolean);

  if (missing.length > 0) {
    fail(
      `TS baseline directory ${resolvedTsDir} is missing required dependencies: ${missing.join(', ')}`
    );
  }

  const roostPkg = JSON.parse(readFileSync(sharedRoostPkg, 'utf8'));
  const roostNodePkg = JSON.parse(readFileSync(cliRoostNodePkg, 'utf8'));
  const streamsClient = JSON.parse(readFileSync(streamsClientPkg, 'utf8'));
  if (
    roostPkg.version !== EXPECTED_ROOST_VERSION ||
    roostNodePkg.version !== EXPECTED_ROOST_VERSION
  ) {
    fail(
      `TS baseline Roost npm packages must match Cargo.lock (${EXPECTED_ROOST_VERSION}), got @loro-dev/roost=${roostPkg.version}, @loro-dev/roost-node=${roostNodePkg.version}`
    );
  }
  if (streamsClient.version !== EXPECTED_STREAMS_CLIENT_VERSION) {
    fail(
      `Mixed/wrong dependency version in ${resolvedTsDir}: @loro-dev/streams-client is ${streamsClient.version}, expected ${EXPECTED_STREAMS_CLIENT_VERSION} per ${TS_BASELINE_COMMIT}`
    );
  }

  return {
    sourceRoot: resolvedTsDir,
    rootNodeModules,
    cliNodeModules,
    acpCoreRealDir,
  };
}

function resolveMirroredTarget(srcEntry, entryName, sourceRoot, worktreeDir, acpCoreRealDir) {
  const realSrc = existsSync(srcEntry) ? realpathSync(srcEntry) : srcEntry;
  const sourcePackagesDir = join(sourceRoot, 'packages');
  const sourcePackagesRoot = existsSync(sourcePackagesDir)
    ? realpathSync(sourcePackagesDir)
    : sourcePackagesDir;
  if (entryName === 'acp-extension-core' || realSrc === acpCoreRealDir) {
    return acpCoreRealDir;
  }
  if (dirname(realSrc) === sourcePackagesRoot && existsSync(join(realSrc, 'package.json'))) {
    const relPkg = basename(realSrc);
    const worktreePkg = join(worktreeDir, 'packages', relPkg);
    if (existsSync(join(worktreePkg, 'package.json'))) {
      return worktreePkg;
    }
  }
  return realSrc;
}

/**
 * Mirrors installed node_modules directories from `sourceRoot` (never mutated) into the detached
 * `3878436b5` `worktreeDir`, repointing actual `packages/<name>` workspace packages (where
 * `dirname(realSrc)` is `<sourceRoot>/packages` and `package.json` exists) to `worktreeDir/packages/*`
 * and `acp-extension-core` to the prepared `9fc8d81d3...` checkout while leaving all external and
 * scoped dependencies (such as `@loro-dev/*`) on their resolved `realSrc`.
 */
function mirrorNodeModules(
  srcDir,
  dstDir,
  sourceRoot,
  worktreeDir,
  acpCoreRealDir,
  createdSymlinks
) {
  if (!existsSync(srcDir)) return;
  mkdirSync(dstDir, { recursive: true });
  for (const entry of readdirSync(srcDir)) {
    const srcEntry = join(srcDir, entry);
    const dstEntry = join(dstDir, entry);
    const entryStat = lstatSync(srcEntry, { throwIfNoEntry: false });
    if (entry.startsWith('@') && entryStat?.isDirectory()) {
      mkdirSync(dstEntry, { recursive: true });
      for (const pkgName of readdirSync(srcEntry)) {
        const pkgSrc = join(srcEntry, pkgName);
        if (!existsSync(pkgSrc)) continue;
        const pkgDst = join(dstEntry, pkgName);
        const target = resolveMirroredTarget(
          pkgSrc,
          `${entry}/${pkgName}`,
          sourceRoot,
          worktreeDir,
          acpCoreRealDir
        );
        if (!existsSync(pkgDst)) {
          const targetType = statSync(target, { throwIfNoEntry: false })?.isDirectory()
            ? 'dir'
            : 'file';
          symlinkSync(target, pkgDst, targetType);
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
      const target = resolveMirroredTarget(
        srcEntry,
        entry,
        sourceRoot,
        worktreeDir,
        acpCoreRealDir
      );
      const targetType = statSync(target, { throwIfNoEntry: false })?.isDirectory()
        ? 'dir'
        : 'file';
      symlinkSync(target, dstEntry, targetType);
      createdSymlinks.push(dstEntry);
    }
  }
}

function linkWorkspaceNodeModules(worktreeDir, deps) {
  const createdSymlinks = [];
  const worktreeAcpCore = join(worktreeDir, 'packages', 'acp-extension-core');
  if (
    existsSync(worktreeAcpCore) &&
    lstatSync(worktreeAcpCore).isDirectory() &&
    readdirSync(worktreeAcpCore).length === 0
  ) {
    rmdirSync(worktreeAcpCore);
    symlinkSync(deps.acpCoreRealDir, worktreeAcpCore, 'dir');
    createdSymlinks.push(worktreeAcpCore);
  }

  mirrorNodeModules(
    deps.rootNodeModules,
    join(worktreeDir, 'node_modules'),
    deps.sourceRoot,
    worktreeDir,
    deps.acpCoreRealDir,
    createdSymlinks
  );
  mirrorNodeModules(
    deps.cliNodeModules,
    join(worktreeDir, 'apps', 'cli', 'node_modules'),
    deps.sourceRoot,
    worktreeDir,
    deps.acpCoreRealDir,
    createdSymlinks
  );
  const packagesDir = join(deps.sourceRoot, 'packages');
  if (existsSync(packagesDir)) {
    for (const pkg of readdirSync(packagesDir)) {
      const srcNm = join(packagesDir, pkg, 'node_modules');
      const dstNm = join(worktreeDir, 'packages', pkg, 'node_modules');
      if (existsSync(srcNm) && existsSync(join(worktreeDir, 'packages', pkg))) {
        mirrorNodeModules(
          srcNm,
          dstNm,
          deps.sourceRoot,
          worktreeDir,
          deps.acpCoreRealDir,
          createdSymlinks
        );
      }
    }
  }
  return createdSymlinks;
}

function assertMirroredPackageMatches(srcPkgJson, dstPkgJson, label) {
  if (!existsSync(srcPkgJson)) {
    fail(`TS baseline is missing expected dependency manifest for ${label}: ${srcPkgJson}`);
  }
  if (!existsSync(dstPkgJson)) {
    fail(`Mirrored worktree is missing dependency manifest for ${label}: ${dstPkgJson}`);
  }
  const srcReal = realpathSync(srcPkgJson);
  const dstReal = realpathSync(dstPkgJson);
  if (srcReal !== dstReal) {
    fail(`Mirrored dependency realpath mismatch for ${label}: expected ${srcReal}, got ${dstReal}`);
  }
}

function assertMirroredNodeModulesValid(worktreeDir, deps) {
  assertMirroredPackageMatches(
    join(
      deps.sourceRoot,
      'packages',
      'shared',
      'node_modules',
      '@loro-dev',
      'flock-wasm',
      'package.json'
    ),
    join(
      worktreeDir,
      'packages',
      'shared',
      'node_modules',
      '@loro-dev',
      'flock-wasm',
      'package.json'
    ),
    'packages/shared @loro-dev/flock-wasm'
  );
  const cliFlockWasmSrc = join(
    deps.sourceRoot,
    'apps',
    'cli',
    'node_modules',
    '@loro-dev',
    'flock-wasm',
    'package.json'
  );
  if (existsSync(cliFlockWasmSrc)) {
    assertMirroredPackageMatches(
      cliFlockWasmSrc,
      join(worktreeDir, 'apps', 'cli', 'node_modules', '@loro-dev', 'flock-wasm', 'package.json'),
      'apps/cli @loro-dev/flock-wasm'
    );
  }

  const mirroredRoots = ['node_modules', join('apps', 'cli', 'node_modules')];
  const packagesDir = join(deps.sourceRoot, 'packages');
  if (existsSync(packagesDir)) {
    for (const pkg of readdirSync(packagesDir)) {
      const srcNmRel = join('packages', pkg, 'node_modules');
      if (
        existsSync(join(deps.sourceRoot, srcNmRel)) &&
        existsSync(join(worktreeDir, 'packages', pkg))
      ) {
        mirroredRoots.push(srcNmRel);
      }
    }
  }

  const worktreePackagesRealDir = realpathSync(join(worktreeDir, 'packages'));
  for (const nmRel of mirroredRoots) {
    const srcScopeDir = join(deps.sourceRoot, nmRel, '@loro-dev');
    if (!existsSync(srcScopeDir)) continue;
    const dstScopeDir = join(worktreeDir, nmRel, '@loro-dev');
    if (!existsSync(dstScopeDir)) {
      fail(`Mirrored scope directory missing for ${nmRel}/@loro-dev: ${dstScopeDir}`);
    }
    const dstScopeReal = realpathSync(dstScopeDir);
    if (dirname(dstScopeReal) === worktreePackagesRealDir) {
      fail(
        `Mirrored scope directory ${nmRel}/@loro-dev was wrongly redirected to workspace package ${dstScopeReal}`
      );
    }
    for (const pkgName of readdirSync(srcScopeDir)) {
      const srcPkgJson = join(srcScopeDir, pkgName, 'package.json');
      if (!existsSync(srcPkgJson)) continue;
      assertMirroredPackageMatches(
        srcPkgJson,
        join(dstScopeDir, pkgName, 'package.json'),
        `${nmRel}/@loro-dev/${pkgName}`
      );
    }
  }

  const cliSharedSrc = join(deps.cliNodeModules, '@lody', 'shared', 'package.json');
  if (existsSync(cliSharedSrc)) {
    const expectedWorktreeShared = realpathSync(
      join(worktreeDir, 'packages', 'shared', 'package.json')
    );
    const dstSharedPkg = join(
      worktreeDir,
      'apps',
      'cli',
      'node_modules',
      '@lody',
      'shared',
      'package.json'
    );
    if (!existsSync(dstSharedPkg) || realpathSync(dstSharedPkg) !== expectedWorktreeShared) {
      fail(
        `Workspace package @lody/shared must resolve to ${expectedWorktreeShared}, got ${
          existsSync(dstSharedPkg) ? realpathSync(dstSharedPkg) : 'missing'
        }`
      );
    }
  }
}

function unlinkSymlinks(paths) {
  for (const linkPath of [...paths].reverse()) {
    try {
      if (lstatSync(linkPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
        unlinkSync(linkPath);
      }
    } catch {
    }
  }
}

function resolveTsBaselineDeps(tsDirArg) {
  if (tsDirArg) {
    return assertTsBaselineDirValid(tsDirArg);
  }
  const repoMismatches = findLockfileMismatch(repoRoot);
  if (repoMismatches.length === 0) {
    return assertTsBaselineDirValid(repoRoot);
  }
  fail(
    `Current checkout ${repoRoot} manifests/lockfile do not match TS baseline ${TS_BASELINE_COMMIT} ` +
      `(${repoMismatches.join(', ')}); reusing its node_modules would mix incompatible dependency versions.\n` +
      `Prepare an isolated ${TS_BASELINE_COMMIT} worktree with matching locked dependencies:\n` +
      `  1. Check out ${TS_BASELINE_COMMIT} + submodule packages/acp-extension-core@${EXPECTED_ACP_CORE_REV}\n` +
      `  2. Run \`pnpm install --frozen-lockfile\` and build \`packages/acp-extension-core\` (` +
      `producing dist/index.js)\n` +
      `  3. Pass that read-only directory via --ts-dir (or env ROOST_INTEROP_TS_DIR):\n` +
      `       node apps/cli-rs/crates/engine/tests/fixtures/ts_3878436b5_roost_interop.mjs --roundtrip --ts-dir <ts-3878436b5-dir>`
  );
}

function runWorkerInTsBaseline(mode, extraEnv, deps) {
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
    createdSymlinks = linkWorkspaceNodeModules(worktreeDir, deps);
    assertMirroredNodeModulesValid(worktreeDir, deps);
    const vitestBin = join(deps.cliNodeModules, 'vitest', 'vitest.mjs');
    const workerTarget = join(
      worktreeDir,
      'apps',
      'cli',
      'tests',
      '__roost_3878436b5_interop__.test.ts'
    );
    copyFileSync(workerSourcePath, workerTarget);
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
    unlinkSymlinks(createdSymlinks);
    try {
      execFileSync('git', ['-C', repoRoot, 'worktree', 'remove', '--force', worktreeDir], {
        stdio: 'ignore',
      });
    } catch {
      rmSync(worktreeDir, { recursive: true, force: true });
    }
  }
}

function verifyAfterUpgrade(deps) {
  const dir = mkdtempSync(join(tmpdir(), 'lody-roost-upgrade-'));
  const env = {
    ROOST_INTEROP_INPUT: rustBatchesPath,
    ROOST_INTEROP_ORIGINAL: tsFixturePath,
    ROOST_INTEROP_DB: join(dir, 'verify.db'),
  };
  try {
    runWorkerInTsBaseline('read-legacy', env, deps);
    const cli = join(repoRoot, 'apps', 'cli');
    const name = `tests/__roost_upgrade_${process.pid}.test.ts`;
    const target = join(cli, name);
    copyFileSync(workerSourcePath, target, constants.COPYFILE_EXCL);
    try {
      const vitest = join(cli, 'node_modules', 'vitest', 'vitest.mjs');
      execFileSync(process.execPath, [vitest, 'run', name], {
        cwd: cli,
        env: { ...process.env, ...env, ROOST_INTEROP_MODE: 'verify-rust' },
        stdio: 'inherit',
      });
    } finally {
      unlinkSync(target);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runGeneratePhase(deps) {
  rmSync(tsFixturePath, { force: true });
  const startedAtMs = Date.now();
  runWorkerInTsBaseline('generate', { ROOST_INTEROP_OUTPUT: tsFixturePath }, deps);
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
      maxBuffer: 16 * 1024 * 1024,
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

function parseCliArgs(argv) {
  let mode = null;
  let tsDirArg = process.env.ROOST_INTEROP_TS_DIR || null;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--generate' || arg === '--verify-rust' || arg === '--roundtrip') {
      if (mode && mode !== arg) {
        fail(`Conflicting mode flags: ${mode} and ${arg}`);
      }
      mode = arg;
    } else if (arg === '--ts-dir') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        fail('--ts-dir requires a directory path');
      }
      tsDirArg = next;
      i += 1;
    } else if (arg.startsWith('--ts-dir=')) {
      const value = arg.slice('--ts-dir='.length);
      if (!value) {
        fail('--ts-dir= requires a directory path');
      }
      tsDirArg = value;
    } else {
      fail(`Unknown argument: ${arg}`);
    }
  }

  return { mode, tsDirArg, help };
}

const parsed = parseCliArgs(process.argv.slice(2));
if (parsed.help || !parsed.mode) {
  console.log(
    'Usage:\n' +
      '  node apps/cli-rs/crates/engine/tests/fixtures/ts_3878436b5_roost_interop.mjs --roundtrip --ts-dir <ts-3878436b5-dir>\n' +
      '  Options: --generate | --verify-rust | --roundtrip, --ts-dir <path> (or env ROOST_INTEROP_TS_DIR)'
  );
  process.exit(parsed.help ? 0 : 1);
}

assertCargoLockPinned();
assertTsCommitAvailable();
const deps = resolveTsBaselineDeps(parsed.tsDirArg);
mkdirSync(interopDir, { recursive: true });

if (parsed.mode === '--generate') {
  runGeneratePhase(deps);
  console.log(`[roost-interop] Generated real TS fixture: ${tsFixturePath}`);
} else if (parsed.mode === '--verify-rust') {
  if (!existsSync(tsFixturePath) || !existsSync(rustBatchesPath)) {
    fail('Missing the original TS fixture or Rust export. Run --roundtrip first.');
  }
  verifyAfterUpgrade(deps);
  console.log(
    `[roost-interop] Verified legacy rejection and upgraded TS decode on ${rustBatchesPath}`
  );
} else if (parsed.mode === '--roundtrip') {
  runGeneratePhase(deps);
  runRustInteropTest();
  verifyAfterUpgrade(deps);
  console.log('[roost-interop] Legacy TS -> Rust -> upgraded TS Roost roundtrip succeeded.');
}
