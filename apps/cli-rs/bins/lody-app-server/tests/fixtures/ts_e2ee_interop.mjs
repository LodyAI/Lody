#!/usr/bin/env node
/**
 * Portable TS (`3878436b569d637749037c9a0eaf06d582f6c6ea`) <-> Rust E2EE personal pairing
 * and encrypted Workspace/Streams interop driver.
 *
 * Runs TS strictly against an already frozen-installed & built `3878436b569d637749037c9a0eaf06d582f6c6ea`
 * checkout supplied via `--ts-dir <path>` or `E2EE_INTEROP_TS_DIR=<path>` (never mutated, never
 * mixed with a divergent Rust branch's `node_modules`). Execution always happens inside a fresh
 * detached temporary `git worktree` of `3878436b569d637749037c9a0eaf06d582f6c6ea`.
 *
 * Usage:
 *   node apps/cli-rs/bins/lody-app-server/tests/fixtures/ts_e2ee_interop.mjs --ts-dir <path>
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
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
const EXPECTED_ACP_CORE_REV = '9fc8d81d3bcda55a731d8ceea297b195f09b3109';
const EXPECTED_STREAMS_CLIENT_VERSION = '0.17.2';
const EXPECTED_RIVERRUN_VERSION = '0.5.0';
const RUST_INTEROP_TEST_PATH =
  'connected_interop::ts_and_rust_personal_devices_pair_verify_ledger_and_read_encrypted_doc_via_loopback_cloud';

const TS_LOCK_AND_MANIFEST_FILES = [
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'package.json',
  'apps/electron/package.json',
  'packages/cloud-api/package.json',
  'packages/e2ee-core/package.json',
  'packages/e2ee-client/package.json',
  'packages/client-e2ee/package.json',
  'packages/shared/package.json',
];

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const repoRoot = resolve(__dirname, '../../../../../..');
const cliRsDir = join(repoRoot, 'apps', 'cli-rs');

function fail(message) {
  console.error(`[ts-e2ee-interop] ERROR: ${message}`);
  process.exit(1);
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
    join(baseRoot, 'apps', 'electron', 'node_modules', ...relPkgPath, 'package.json'),
    join(baseRoot, 'apps', 'cli', 'node_modules', ...relPkgPath, 'package.json'),
    join(baseRoot, 'packages', 'shared', 'node_modules', ...relPkgPath, 'package.json'),
    join(baseRoot, 'packages', 'client-e2ee', 'node_modules', ...relPkgPath, 'package.json'),
    join(baseRoot, 'packages', 'e2ee-core', 'node_modules', ...relPkgPath, 'package.json'),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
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
  const sharedNodeModules = join(resolvedTsDir, 'packages', 'shared', 'node_modules');
  const clientE2eeNodeModules = join(resolvedTsDir, 'packages', 'client-e2ee', 'node_modules');
  const e2eeCoreNodeModules = join(resolvedTsDir, 'packages', 'e2ee-core', 'node_modules');

  const typescriptPkg = findPackageJson(resolvedTsDir, ['typescript']);
  const effectPkg = findPackageJson(resolvedTsDir, ['effect']);
  const convexPkg = findPackageJson(resolvedTsDir, ['convex']);
  const loroCrdtPkg = findPackageJson(resolvedTsDir, ['loro-crdt']);
  const repoClientPkg = findPackageJson(resolvedTsDir, ['@loro-dev', 'loro-repo-client']);
  const repoEnginePkg = findPackageJson(resolvedTsDir, ['@loro-dev', 'loro-repo-engine']);
  const riverrunPkg = findPackageJson(resolvedTsDir, ['@loro-dev', 'sqlite-riverrun']);
  const streamsClientPkg = findPackageJson(resolvedTsDir, ['@loro-dev', 'streams-client']);
  const betterSqlitePkg = findPackageJson(resolvedTsDir, ['better-sqlite3']);
  const acpCoreRealDir = resolveAcpCoreSource(resolvedTsDir);

  const missing = [
    !existsSync(rootNodeModules) ? 'node_modules' : null,
    !existsSync(pnpmModulesLock) ? 'node_modules/.pnpm/lock.yaml' : null,
    !existsSync(sharedNodeModules) ? 'packages/shared/node_modules' : null,
    !existsSync(clientE2eeNodeModules) ? 'packages/client-e2ee/node_modules' : null,
    !existsSync(e2eeCoreNodeModules) ? 'packages/e2ee-core/node_modules' : null,
    !typescriptPkg ? 'typescript/package.json' : null,
    !effectPkg ? 'effect/package.json' : null,
    !convexPkg ? 'convex/package.json' : null,
    !loroCrdtPkg ? 'loro-crdt/package.json' : null,
    !repoClientPkg ? '@loro-dev/loro-repo-client/package.json' : null,
    !repoEnginePkg ? '@loro-dev/loro-repo-engine/package.json' : null,
    !riverrunPkg ? '@loro-dev/sqlite-riverrun/package.json' : null,
    !streamsClientPkg ? '@loro-dev/streams-client/package.json' : null,
    !betterSqlitePkg ? 'better-sqlite3/package.json' : null,
    !acpCoreRealDir
      ? `packages/acp-extension-core (rev ${EXPECTED_ACP_CORE_REV} with built dist/index.js)`
      : null,
  ].filter(Boolean);

  if (missing.length > 0) {
    fail(
      `TS baseline directory ${resolvedTsDir} is missing required dependencies: ${missing.join(', ')}`
    );
  }

  const streamsClient = JSON.parse(readFileSync(streamsClientPkg, 'utf8'));
  if (streamsClient.version !== EXPECTED_STREAMS_CLIENT_VERSION) {
    fail(
      `Mixed/wrong dependency version in ${resolvedTsDir}: @loro-dev/streams-client is ${streamsClient.version}, expected ${EXPECTED_STREAMS_CLIENT_VERSION} per ${TS_BASELINE_COMMIT}`
    );
  }

  const riverrun = JSON.parse(readFileSync(riverrunPkg, 'utf8'));
  if (riverrun.version !== EXPECTED_RIVERRUN_VERSION) {
    fail(
      `Mixed/wrong dependency version in ${resolvedTsDir}: @loro-dev/sqlite-riverrun is ${riverrun.version}, expected ${EXPECTED_RIVERRUN_VERSION} per ${TS_BASELINE_COMMIT}`
    );
  }

  return {
    sourceRoot: realpathSync(resolvedTsDir),
    rawSourceRoot: resolvedTsDir,
    rootNodeModules,
    acpCoreRealDir,
  };
}

function resolveMirroredTarget(srcEntry, entryName, sourceRoots, worktreeDir, acpCoreRealDir) {
  const srcStat = lstatSync(srcEntry, { throwIfNoEntry: false });
  const realSrc = existsSync(srcEntry) ? realpathSync(srcEntry) : srcEntry;
  if (entryName === 'acp-extension-core' || realSrc === acpCoreRealDir) {
    return acpCoreRealDir;
  }
  if (srcStat?.isSymbolicLink()) {
    for (const root of sourceRoots) {
      const sourcePackagesPrefix = join(root, 'packages') + '/';
      if (realSrc.startsWith(sourcePackagesPrefix)) {
        const remainder = realSrc.slice(sourcePackagesPrefix.length);
        const relPkg = remainder.split('/')[0];
        const worktreePkg = join(worktreeDir, 'packages', relPkg);
        if (relPkg && remainder === relPkg && existsSync(join(worktreePkg, 'package.json'))) {
          return worktreePkg;
        }
      }
    }
  }
  return realSrc;
}

/**
 * Mirrors installed node_modules directories from read-only `sourceRoot` (never mutated) into
 * the detached `3878436b5` `worktreeDir`, repointing `@lody/*` and workspace `packages/*` symlinks
 * to `worktreeDir/packages/*` while preserving real `@scope` subdirectories (such as `@loro-dev`).
 */
function mirrorNodeModules(
  srcDir,
  dstDir,
  sourceRoots,
  worktreeDir,
  acpCoreRealDir,
  createdSymlinks
) {
  if (!existsSync(srcDir)) return;
  mkdirSync(dstDir, { recursive: true });
  for (const entry of readdirSync(srcDir)) {
    const srcEntry = join(srcDir, entry);
    const dstEntry = join(dstDir, entry);
    const srcStat = lstatSync(srcEntry, { throwIfNoEntry: false });
    if (entry.startsWith('@') && srcStat?.isDirectory() && !srcStat.isSymbolicLink()) {
      mkdirSync(dstEntry, { recursive: true });
      for (const pkgName of readdirSync(srcEntry)) {
        const pkgSrc = join(srcEntry, pkgName);
        const pkgDst = join(dstEntry, pkgName);
        if (!existsSync(pkgSrc)) {
          if (`${entry}/${pkgName}` === 'acp-extension-core' && !existsSync(pkgDst)) {
            symlinkSync(acpCoreRealDir, pkgDst, 'dir');
            createdSymlinks.push(pkgDst);
          }
          continue;
        }
        let target;
        if (entry === '@lody') {
          const worktreePkg = join(worktreeDir, 'packages', pkgName);
          target = existsSync(join(worktreePkg, 'package.json'))
            ? worktreePkg
            : resolveMirroredTarget(
                pkgSrc,
                `${entry}/${pkgName}`,
                sourceRoots,
                worktreeDir,
                acpCoreRealDir
              );
        } else {
          target = resolveMirroredTarget(
            pkgSrc,
            `${entry}/${pkgName}`,
            sourceRoots,
            worktreeDir,
            acpCoreRealDir
          );
        }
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
        sourceRoots,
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
  const sourceRoots = Array.from(new Set([deps.rawSourceRoot, deps.sourceRoot]));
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
    sourceRoots,
    worktreeDir,
    deps.acpCoreRealDir,
    createdSymlinks
  );

  for (const appName of ['electron', 'cli']) {
    const srcAppNm = join(deps.sourceRoot, 'apps', appName, 'node_modules');
    const dstAppNm = join(worktreeDir, 'apps', appName, 'node_modules');
    if (existsSync(srcAppNm) && existsSync(join(worktreeDir, 'apps', appName))) {
      mirrorNodeModules(
        srcAppNm,
        dstAppNm,
        sourceRoots,
        worktreeDir,
        deps.acpCoreRealDir,
        createdSymlinks
      );
    }
  }

  const packagesDir = join(deps.sourceRoot, 'packages');
  if (existsSync(packagesDir)) {
    for (const pkg of readdirSync(packagesDir)) {
      const srcNm = join(packagesDir, pkg, 'node_modules');
      const dstNm = join(worktreeDir, 'packages', pkg, 'node_modules');
      if (existsSync(srcNm) && existsSync(join(worktreeDir, 'packages', pkg))) {
        mirrorNodeModules(
          srcNm,
          dstNm,
          sourceRoots,
          worktreeDir,
          deps.acpCoreRealDir,
          createdSymlinks
        );
      }
    }
  }
  return createdSymlinks;
}

function unlinkSymlinks(paths) {
  for (const linkPath of [...paths].reverse()) {
    try {
      if (lstatSync(linkPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
        unlinkSync(linkPath);
      }
    } catch {
      // Best-effort unlink before removing temporary worktree.
    }
  }
}

function runInteropSuite(deps) {
  const worktreeDir = mkdtempSync(join(tmpdir(), 'lody-ts-e2ee-3878436b5-'));
  let createdSymlinks = [];
  let cleanedUp = false;

  const cleanupWorktree = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    unlinkSymlinks(createdSymlinks);
    try {
      execFileSync('git', ['-C', repoRoot, 'worktree', 'remove', '--force', worktreeDir], {
        stdio: 'ignore',
      });
    } catch {
      rmSync(worktreeDir, { recursive: true, force: true });
    }
  };

  const handleSignal = (signal) => {
    cleanupWorktree();
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  process.once('SIGINT', handleSignal);
  process.once('SIGTERM', handleSignal);

  try {
    execFileSync(
      'git',
      ['-C', repoRoot, 'worktree', 'add', '--detach', worktreeDir, TS_BASELINE_COMMIT],
      { stdio: 'pipe' }
    );
    createdSymlinks = linkWorkspaceNodeModules(worktreeDir, deps);

    const cargoArgs = [
      'test',
      '--manifest-path',
      join(cliRsDir, 'Cargo.toml'),
      '-p',
      'lody-app-server',
      '--features',
      'connected',
      '--test',
      'ts_rust_e2ee_interop',
      RUST_INTEROP_TEST_PATH,
      '--',
      '--ignored',
      '--exact',
      '--nocapture',
    ];
    const res = spawnSync('cargo', cargoArgs, {
      cwd: cliRsDir,
      env: {
        ...process.env,
        E2EE_INTEROP_TS_WORKTREE: worktreeDir,
        E2EE_INTEROP_TS_SOURCE_DIR: deps.sourceRoot,
        E2EE_INTEROP_EXPECTED_TS_COMMIT: TS_BASELINE_COMMIT,
      },
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    if (res.error) {
      throw new Error(`Failed to run cargo test: ${res.error.message}`);
    }
    if (res.status !== 0) {
      throw new Error(`cargo test exited with code ${res.status}`);
    }
    const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
    if (!combined.includes(`test ${RUST_INTEROP_TEST_PATH} ... ok`)) {
      throw new Error(
        `cargo test did not report passing exact test '${RUST_INTEROP_TEST_PATH}'; refusing potential 0-test false pass`
      );
    }
    if (!/\b1 passed;\s*0 failed\b/.test(combined)) {
      throw new Error(
        `cargo test summary did not match '1 passed; 0 failed'; refusing ambiguous summary`
      );
    }
  } finally {
    process.removeListener('SIGINT', handleSignal);
    process.removeListener('SIGTERM', handleSignal);
    cleanupWorktree();
  }
}

function parseCliArgs(argv) {
  let tsDirArg = process.env.E2EE_INTEROP_TS_DIR || null;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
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

  return { tsDirArg, help };
}

const parsed = parseCliArgs(process.argv.slice(2));
if (parsed.help) {
  console.log(
    'Usage:\n' +
      '  node apps/cli-rs/bins/lody-app-server/tests/fixtures/ts_e2ee_interop.mjs --ts-dir <ts-3878436b5-dir>\n' +
      '  Options: --ts-dir <path> (or env E2EE_INTEROP_TS_DIR)'
  );
  process.exit(0);
}
if (!parsed.tsDirArg) {
  fail(
    `Missing required TS baseline directory. Pass --ts-dir <path> (frozen-installed ${TS_BASELINE_COMMIT}) or set E2EE_INTEROP_TS_DIR.`
  );
}

assertTsCommitAvailable();
const deps = assertTsBaselineDirValid(parsed.tsDirArg);
try {
  runInteropSuite(deps);
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
console.log(
  `[ts-e2ee-interop] TS (${TS_BASELINE_COMMIT}) <-> Rust E2EE interop test passed.`
);
