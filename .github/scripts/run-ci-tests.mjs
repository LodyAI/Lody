#!/usr/bin/env node

import { execFileSync as defaultExecFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { RELATED_FLAGS, relatedTestFiles } from './related-test-files.mjs';

import { REST_PACKAGES } from '../../scripts/vitest-rest.config.mjs';

const EXCLUDED_FILTERS = [
  '!@lody/electron',
  '!{**/acp-extension-*}',
  '!acp-extension-codex',
  '!acp-extension-claude',
];

// The two suites that dominate CI get their own sharded runners. On a 4-vCPU
// runner they are CPU-bound, so overlapping them in one job gains nothing;
// splitting them across jobs does. `rest` runs repository scripts, site-docs
// and the single-boot aggregated Vitest projects; `electron-e2ee` shares one
// runner across `@lody/e2ee-lab` and `@lody/electron` while still filtering each
// independently on affected PR scopes.
const DEDICATED_PACKAGES = { components: '@lody/components', cli: 'lody' };
const DEDICATED_DIRECTORIES = { components: 'packages/components', cli: 'apps/cli' };
const DEDICATED_WORKERS = 4;
export const REST_PACKAGE_DIRS = Object.fromEntries(
  REST_PACKAGES.map((dir) => [dir === 'ignore' ? '@loro-dev/ignore' : `@lody/${dir}`, dir])
);
const SPLIT_REST_DIR = 'e2ee-lab';
export const TEST_GROUPS = [...Object.keys(DEDICATED_PACKAGES), 'rest', 'electron-e2ee'];

function loadScope(scopePath) {
  try {
    const scope = JSON.parse(readFileSync(scopePath, 'utf8'));
    if (!scope || typeof scope !== 'object') return null;
    if (!['full', 'affected', 'skip-tests'].includes(scope.mode)) return null;
    if (
      typeof scope.runTests !== 'boolean' ||
      (scope.runScriptTests !== undefined && typeof scope.runScriptTests !== 'boolean') ||
      (scope.mode === 'skip-tests' && (scope.runTests || scope.runScriptTests)) ||
      (scope.mode === 'affected' &&
        (!Array.isArray(scope.testPackages) ||
          !scope.testPackages.every((name) => typeof name === 'string' && name !== '') ||
          (!scope.runTests && scope.testPackages.length > 0)))
    )
      return null;
    return scope;
  } catch {
    return null;
  }
}

const filters = (names) => names.flatMap((name) => ['--filter', name]);

/**
 * pnpm argv lists for one CI test group. An empty list means the scope leaves
 * nothing for this group. Missing or invalid scope fails open to the full group.
 * `related` (repository-relative changed modules) narrows Vitest suites to the
 * test files whose import graph reaches them; null keeps whole suites.
 */
export function planCiTests({ scope, group, shard = null, full = false, related = null }) {
  if (!TEST_GROUPS.includes(group)) throw new Error(`Unknown test group: ${group}`);
  if (shard !== null && (!(group in DEDICATED_PACKAGES) || !/^[1-9]\d*\/[1-9]\d*$/.test(shard))) {
    throw new Error(`Invalid shard for group ${group}: ${shard}`);
  }
  const forceFull = full || !scope || scope.mode === 'full' || typeof scope.runTests !== 'boolean';
  const runScriptTests = forceFull || scope?.runScriptTests === true;
  if (!forceFull && scope.runTests === false && !runScriptTests) return [];
  const listed = !forceFull && Array.isArray(scope.testPackages) ? scope.testPackages : [];
  // An affected scope that names no package is not trusted to mean "nothing".
  const runAll = forceFull || (listed.length === 0 && scope.runTests !== false);
  const relatedFiles = !runAll && related?.length ? related : null;
  const selected = (name) => runAll || listed.includes(name);

  if (group in DEDICATED_PACKAGES) {
    const name = DEDICATED_PACKAGES[group];
    if (!selected(name)) return [];
    if (relatedFiles) {
      const directory = DEDICATED_DIRECTORIES[group];
      return [
        [
          '--filter',
          name,
          'exec',
          'vitest',
          'related',
          ...RELATED_FLAGS,
          `--maxWorkers=${DEDICATED_WORKERS}`,
          ...(shard ? [`--shard=${shard}`] : []),
          ...relatedFiles.map((file) => path.posix.relative(directory, file)),
        ],
      ];
    }
    return [
      [
        '--filter',
        name,
        'run',
        'test',
        `--maxWorkers=${DEDICATED_WORKERS}`,
        ...(shard ? [`--shard=${shard}`] : []),
      ],
    ];
  }

  const restVitest = (dirs) => [
    relatedFiles ? 'test:rest:related' : 'test:rest',
    ...(relatedFiles ? ['--passWithNoTests'] : []),
    `--maxWorkers=${DEDICATED_WORKERS}`,
    ...dirs.map((dir) => `--project=${dir}:*`),
    ...(relatedFiles ?? []),
  ];
  if (group === 'electron-e2ee') {
    const commands = [];
    if (selected(`@lody/${SPLIT_REST_DIR}`)) commands.push(restVitest([SPLIT_REST_DIR]));
    if (selected('@lody/electron')) commands.push(['--filter', '@lody/electron', 'run', 'test']);
    return commands;
  }

  const dedicated = Object.values(DEDICATED_PACKAGES);
  const recursive = ['-r', '--workspace-concurrency=2', '--no-sort'];
  const commands = [];
  if (runAll) {
    commands.push(['test:scripts']);
    commands.push(['--filter', '@lody/site-docs', 'run', 'test']);
    commands.push(restVitest(REST_PACKAGES.filter((dir) => dir !== SPLIT_REST_DIR)));
  } else {
    if (runScriptTests) commands.push(['test:scripts']);
    const others = listed.filter((name) => name !== '@lody/electron' && !dedicated.includes(name));
    const restDirs = others
      .filter((name) => name in REST_PACKAGE_DIRS)
      .map((name) => REST_PACKAGE_DIRS[name])
      .filter((dir) => dir !== SPLIT_REST_DIR);
    const nonRestPackages = others.filter((name) => !(name in REST_PACKAGE_DIRS));
    if (restDirs.length > 0) commands.push(restVitest(restDirs));
    if (nonRestPackages.length > 0) {
      commands.push([
        ...recursive,
        ...filters(EXCLUDED_FILTERS),
        ...filters(nonRestPackages),
        'run',
        'test',
        '--maxWorkers=2',
      ]);
    }
  }
  return commands;
}

export function runCiTests({
  scope,
  group,
  shard = null,
  full = false,
  execFileSync = defaultExecFileSync,
  cwd = process.cwd(),
} = {}) {
  const related = full ? null : relatedTestFiles(scope, { root: cwd });
  const commands = planCiTests({ scope, group, shard, full, related });
  if (commands.length === 0) console.log(`Nothing to test in group ${group} for this scope.`);
  for (const args of commands) execFileSync('pnpm', args, { cwd, stdio: 'inherit' });
  return commands;
}

function planCiMatrix(scope, full) {
  return TEST_GROUPS.flatMap((group) => {
    if (planCiTests({ scope, group, full }).length === 0) return [];
    return group in DEDICATED_PACKAGES ? [`${group} 1/2`, `${group} 2/2`] : [group];
  });
}

function parseArgs(argv) {
  const options = { scopePath: null, group: null, shard: null, full: false, planMatrix: false };
  for (let index = 2; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--scope') options.scopePath = argv[++index] ?? null;
    else if (arg === '--group') options.group = argv[++index] ?? null;
    else if (arg === '--shard') options.shard = argv[++index] || null;
    else if (arg === '--full') options.full = true;
    else if (arg === '--plan-matrix') options.planMatrix = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!options.planMatrix && !options.group) throw new Error('--group is required');
  if (!options.full && !options.scopePath) throw new Error('--scope or --full is required');
  return options;
}

/** `--plan-matrix` prints the selected runner names as JSON instead of running. */
export function main(argv = process.argv, deps = {}) {
  const options = parseArgs(argv);
  const scope = options.full ? null : loadScope(options.scopePath);
  const request = { scope, group: options.group, shard: options.shard, full: options.full };
  if (options.planMatrix) {
    const log = deps.log ?? console.log;
    log(JSON.stringify(planCiMatrix(scope, options.full)));
    return;
  }
  runCiTests({ ...request, execFileSync: deps.execFileSync, cwd: deps.cwd });
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
