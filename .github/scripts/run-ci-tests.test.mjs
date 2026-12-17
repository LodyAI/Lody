import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { main, planCiTests, REST_PACKAGE_DIRS, TEST_GROUPS } from './run-ci-tests.mjs';
import { relatedTestFiles } from './related-test-files.mjs';
import { selectIrohNative } from './select-iroh-native.mjs';

const affected = (testPackages) => ({ mode: 'affected', runTests: true, testPackages });

// Every package must be tested by exactly one group, or a full run silently
// drops (or doubles) a suite when the matrix is split.
function packagesCoveredInFullRun() {
  const all = [
    '@lody/components',
    'lody',
    '@lody/site-docs',
    '@lody/electron',
    ...Object.keys(REST_PACKAGE_DIRS),
  ];
  const owners = new Map(all.map((name) => [name, []]));
  for (const group of TEST_GROUPS) {
    for (const args of planCiTests({ scope: null, group })) {
      if (args[0] === 'test:rest') {
        const projects = args.filter((arg) => arg.startsWith('--project='));
        for (const [name, dir] of Object.entries(REST_PACKAGE_DIRS)) {
          if (projects.length === 0 || projects.includes(`--project=${dir}:*`)) {
            owners.get(name).push(group);
          }
        }
        continue;
      }
      // Root scripts such as `test:scripts` run no workspace package.
      if (!args.includes('-r') && !args.includes('--filter')) continue;
      const positive = [];
      const negative = [];
      for (let i = 0; i < args.length; i += 1) {
        if (args[i] !== '--filter') continue;
        const value = args[i + 1];
        (value.startsWith('!') ? negative : positive).push(
          value.slice(value.startsWith('!') ? 1 : 0)
        );
      }
      for (const name of all) {
        const included = positive.length > 0 ? positive.includes(name) : !negative.includes(name);
        if (included) owners.get(name).push(group);
      }
    }
  }
  return owners;
}

void test('full run assigns each package to exactly one group', () => {
  for (const [name, groups] of packagesCoveredInFullRun()) {
    assert.equal(groups.length, 1, `${name} ran in [${groups.join(', ')}]`);
  }
});

void test('full rest group runs repository scripts, site-docs and single-boot rest vitest', () => {
  const plan = planCiTests({ scope: null, group: 'rest' });
  const restProjects = Object.values(REST_PACKAGE_DIRS)
    .filter((dir) => dir !== 'e2ee-lab')
    .map((dir) => `--project=${dir}:*`);
  assert.deepEqual(plan, [
    ['test:scripts'],
    ['--filter', '@lody/site-docs', 'run', 'test'],
    ['test:rest', '--maxWorkers=4', ...restProjects],
  ]);
  assert.deepEqual(planCiTests({ scope: null, group: 'e2ee-lab' }), [
    ['test:rest', '--maxWorkers=4', '--project=e2ee-lab:*'],
  ]);
  assert.deepEqual(planCiTests({ scope: null, group: 'electron' }), [
    ['--filter', '@lody/electron', 'run', 'test'],
  ]);
});

void test('dedicated groups forward shard to vitest; rest rejects a shard', () => {
  assert.deepEqual(planCiTests({ scope: null, group: 'components', shard: '2/2' }), [
    ['--filter', '@lody/components', 'run', 'test', '--maxWorkers=4', '--shard=2/2'],
  ]);
  assert.deepEqual(planCiTests({ scope: null, group: 'cli', shard: '1/2' }), [
    ['--filter', 'lody', 'run', 'test', '--maxWorkers=4', '--shard=1/2'],
  ]);
  assert.throws(() => planCiTests({ scope: null, group: 'rest', shard: '1/2' }), /Invalid shard/);
  assert.throws(
    () => planCiTests({ scope: null, group: 'components', shard: '0/2' }),
    /Invalid shard/
  );
  assert.throws(() => planCiTests({ scope: null, group: 'cli', shard: '0/2' }), /Invalid shard/);
});

void test('affected scope runs only the groups that own a listed package', () => {
  const scope = affected(['lody', '@lody/electron']);
  assert.deepEqual(planCiTests({ scope, group: 'components', shard: '1/2' }), []);
  assert.deepEqual(planCiTests({ scope, group: 'cli', shard: '1/2' }), [
    ['--filter', 'lody', 'run', 'test', '--maxWorkers=4', '--shard=1/2'],
  ]);
  assert.deepEqual(planCiTests({ scope, group: 'rest' }), []);
  assert.deepEqual(planCiTests({ scope, group: 'electron' }), [
    ['--filter', '@lody/electron', 'run', 'test'],
  ]);
});

void test('affected e2ee-lab runs on its own group and narrows to related files', () => {
  const scope = affected(['@lody/e2ee-lab', '@lody/e2ee-core']);
  assert.deepEqual(planCiTests({ scope, group: 'rest' }), [
    ['test:rest', '--maxWorkers=4', '--project=e2ee-core:*'],
  ]);
  assert.deepEqual(planCiTests({ scope, group: 'e2ee-lab' }), [
    ['test:rest', '--maxWorkers=4', '--project=e2ee-lab:*'],
  ]);
  const changed = 'packages/e2ee-core/src/value.ts';
  assert.deepEqual(planCiTests({ scope, group: 'e2ee-lab', related: [changed] }), [
    ['test:rest:related', '--passWithNoTests', '--maxWorkers=4', '--project=e2ee-lab:*', changed],
  ]);
  assert.deepEqual(planCiTests({ scope: affected(['@lody/shared']), group: 'e2ee-lab' }), []);
});

void test('affected rest group filters to its own listed packages via single-boot projects and recursive fallback', () => {
  const plan = planCiTests({
    scope: affected(['@lody/shared', '@loro-dev/ignore', '@lody/site-docs', 'lody']),
    group: 'rest',
  });
  assert.deepEqual(plan[0], [
    'test:rest',
    '--maxWorkers=4',
    '--project=shared:*',
    '--project=ignore:*',
  ]);
  assert.ok(plan[1].includes('@lody/site-docs'));
  assert.ok(!plan[1].includes('lody'));
});

void test('a pull request touching only importable modules runs only Vitest tests that import them', () => {
  const changed = 'packages/shared/src/value.ts';
  const scope = { ...affected(['@lody/shared', '@lody/components', '@lody/electron']) };
  assert.deepEqual(planCiTests({ scope, group: 'components', shard: '1/2', related: [changed] }), [
    [
      '--filter',
      '@lody/components',
      'exec',
      'vitest',
      'related',
      '--run',
      '--passWithNoTests',
      '--maxWorkers=4',
      '--shard=1/2',
      '../shared/src/value.ts',
    ],
  ]);
  assert.deepEqual(planCiTests({ scope, group: 'rest', related: [changed] }), [
    ['test:rest:related', '--passWithNoTests', '--maxWorkers=4', '--project=shared:*', changed],
  ]);
  // Electron's node:test suites have no import-graph selection and stay whole.
  assert.deepEqual(planCiTests({ scope, group: 'electron', related: [changed] }), [
    ['--filter', '@lody/electron', 'run', 'test'],
  ]);
  // A full run never narrows, even if a caller passes related files.
  assert.deepEqual(planCiTests({ scope: null, group: 'cli', related: [changed] }), [
    ['--filter', 'lody', 'run', 'test', '--maxWorkers=4'],
  ]);
});

void test('changes Vitest cannot trace through imports keep whole package suites', () => {
  const exists = () => true;
  const scopeFor = (changedFiles, mode = 'affected') => ({ mode, changedFiles });
  assert.deepEqual(
    relatedTestFiles(scopeFor(['apps/cli/src/a.ts', 'apps/cli/tests/b.test.ts', 'README.md']), {
      exists,
    }),
    ['apps/cli/src/a.ts', 'apps/cli/tests/b.test.ts']
  );
  for (const untraceable of [
    'apps/cli/vitest.config.ts',
    'apps/cli/tests/vitest-setup.ts',
    'packages/components/tests/fixtures/data.ts',
    'packages/components/src/__mocks__/x.ts',
    'packages/components/src/styles.css',
    'packages/shared/package.json',
    'scripts/helper.mjs',
  ]) {
    assert.equal(
      relatedTestFiles(scopeFor(['apps/cli/src/a.ts', untraceable]), { exists }),
      null,
      untraceable
    );
  }
  // A deleted module's former importers are invisible to the graph.
  assert.equal(relatedTestFiles(scopeFor(['apps/cli/src/a.ts']), { exists: () => false }), null);
  // Only an affected pull-request scope may narrow.
  assert.equal(relatedTestFiles(scopeFor(['apps/cli/src/a.ts'], 'full'), { exists }), null);
});

void test('affected scope flagged for repository scripts runs test:scripts in the rest group', () => {
  const scope = { ...affected(['@lody/components', 'lody']), runScriptTests: true };
  assert.deepEqual(planCiTests({ scope, group: 'rest' }), [['test:scripts']]);
  assert.deepEqual(planCiTests({ scope, group: 'components', shard: '1/2' }), [
    ['--filter', '@lody/components', 'run', 'test', '--maxWorkers=4', '--shard=1/2'],
  ]);

  const withRest = { ...affected(['@lody/shared']), runScriptTests: true };
  assert.deepEqual(planCiTests({ scope: withRest, group: 'rest' }), [
    ['test:scripts'],
    ['test:rest', '--maxWorkers=4', '--project=shared:*'],
  ]);

  const scriptOnly = {
    mode: 'affected',
    runTests: false,
    testPackages: [],
    runScriptTests: true,
  };
  assert.deepEqual(planCiTests({ scope: scriptOnly, group: 'rest' }), [['test:scripts']]);
  for (const group of TEST_GROUPS.filter((name) => name !== 'rest')) {
    assert.deepEqual(planCiTests({ scope: scriptOnly, group }), []);
  }
  assert.deepEqual(
    planCiTests({ scope: scriptOnly, full: true, group: 'rest' }),
    planCiTests({ scope: null, group: 'rest' })
  );
});

void test('affected scope without repository script flag omits test:scripts', () => {
  const scope = affected(['@lody/shared']);
  assert.deepEqual(planCiTests({ scope, group: 'rest' }), [
    ['test:rest', '--maxWorkers=4', '--project=shared:*'],
  ]);
});

void test('skip-tests scope runs nothing; empty affected list fails open to full', () => {
  const skip = { mode: 'skip-tests', runTests: false, testPackages: [] };
  for (const group of TEST_GROUPS) assert.deepEqual(planCiTests({ scope: skip, group }), []);
  assert.deepEqual(
    planCiTests({ scope: affected([]), group: 'rest' }),
    planCiTests({ scope: null, group: 'rest' })
  );
});

const fullMatrix = [
  'components 1/2',
  'components 2/2',
  'cli 1/2',
  'cli 2/2',
  'rest',
  'e2ee-lab',
  'electron',
];

void test('matrix planning selects both shards and represents docs-only as an empty array', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-matrix-'));
  try {
    const scopePath = join(dir, 'scope.json');
    function plan(scope, flags = []) {
      writeFileSync(scopePath, JSON.stringify(scope));
      const lines = [];
      main(['node', 'run-ci-tests.mjs', '--scope', scopePath, '--plan-matrix', ...flags], {
        log: (line) => lines.push(line),
      });
      assert.equal(lines.length, 1);
      return JSON.parse(lines[0]);
    }
    const skip = { mode: 'skip-tests', runTests: false, testPackages: [] };
    assert.deepEqual(plan(skip), []);
    assert.deepEqual(plan(skip, ['--full']), fullMatrix);
    assert.deepEqual(plan(affected(['@lody/components', 'lody', '@lody/e2ee-lab'])), [
      'components 1/2',
      'components 2/2',
      'cli 1/2',
      'cli 2/2',
      'e2ee-lab',
    ]);
    assert.deepEqual(plan(affected(['@lody/shared', '@lody/electron'])), ['rest', 'electron']);
    assert.deepEqual(plan({ ...affected(['@lody/components']), runScriptTests: true }), [
      'components 1/2',
      'components 2/2',
      'rest',
    ]);
    assert.deepEqual(
      plan({ mode: 'affected', runTests: false, testPackages: [], runScriptTests: true }),
      ['rest']
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test('matrix planning fails open for missing, malformed, or contradictory scope', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-matrix-'));
  try {
    const scopePath = join(dir, 'scope.json');
    for (const scope of [
      null,
      '{',
      JSON.stringify({ mode: 'skip-tests', runTests: 'false' }),
      JSON.stringify({ mode: 'affected', runTests: false }),
      JSON.stringify({ mode: 'affected', runTests: false, testPackages: ['lody'] }),
      JSON.stringify({ mode: 'affected', runTests: true, testPackages: [null] }),
      JSON.stringify({
        mode: 'affected',
        runTests: true,
        testPackages: ['lody'],
        runScriptTests: 1,
      }),
      JSON.stringify({ mode: 'skip-tests', runTests: false, runScriptTests: true }),
    ]) {
      if (scope !== null) writeFileSync(scopePath, scope);
      main(['node', 'run-ci-tests.mjs', '--scope', scopePath, '--plan-matrix'], {
        log: (line) => assert.deepEqual(JSON.parse(line), fullMatrix),
      });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test('test group planning boots in a fresh checkout before dependency installation', () => {
  const root = mkdtempSync(join(tmpdir(), 'lody-ci-plan-'));
  try {
    mkdirSync(join(root, '.github/scripts'), { recursive: true });
    mkdirSync(join(root, 'scripts'));
    for (const file of ['run-ci-tests.mjs', 'related-test-files.mjs']) {
      copyFileSync(new URL(`./${file}`, import.meta.url), join(root, '.github/scripts', file));
    }
    copyFileSync(
      new URL('../../scripts/vitest-rest.config.mjs', import.meta.url),
      join(root, 'scripts/vitest-rest.config.mjs')
    );
    const output = execFileSync(
      process.execPath,
      ['.github/scripts/run-ci-tests.mjs', '--full', '--plan-matrix'],
      { cwd: root, encoding: 'utf8' }
    );
    assert.deepEqual(JSON.parse(output), fullMatrix);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test('Linux iroh selection uses the push range, including CLI workspace dependencies', () => {
  const run = (args, cwd) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  const root = mkdtempSync(join(tmpdir(), 'lody-iroh-ci-'));
  try {
    const commitFile = (file, text) => {
      mkdirSync(join(root, file, '..'), { recursive: true });
      writeFileSync(join(root, file), text);
      run(['add', file], root);
      run(['commit', '-qm', file], root);
      return run(['rev-parse', 'HEAD'], root);
    };
    run(['init', '-q'], root);
    run(['config', 'user.email', 'ci-test@example.invalid'], root);
    run(['config', 'user.name', 'CI Test'], root);
    run(['config', 'commit.gpgsign', 'false'], root);
    commitFile('pnpm-workspace.yaml', 'packages:\n  - apps/*\n  - packages/*\n');
    commitFile(
      'apps/cli/package.json',
      JSON.stringify({
        name: 'lody',
        dependencies: { '@lody/iroh-native': 'workspace:*', '@lody/shared': 'workspace:*' },
      })
    );
    commitFile('packages/iroh-native/package.json', '{"name":"@lody/iroh-native"}');
    const before = commitFile('packages/shared/package.json', '{"name":"@lody/shared"}');
    const docs = commitFile('README.md', 'unrelated');
    assert.equal(selectIrohNative(before, { cwd: root }), false);

    const consumer = commitFile('packages/shared/src/rpc.ts', 'consumer change');
    commitFile('README.md', 'latest commit is only docs');
    assert.equal(selectIrohNative(docs, { cwd: root }), true);
    assert.equal(selectIrohNative(consumer, { cwd: root }), false);

    const desktopConsumer = commitFile(
      'apps/electron/src/main/services/e2ee-local-pairing.mts',
      'desktop consumer change'
    );
    assert.equal(selectIrohNative(consumer, { cwd: root }), true);
    commitFile('packages/iroh-native/Cargo.lock', 'native change');
    assert.equal(selectIrohNative(desktopConsumer, { cwd: root }), true);
    assert.equal(selectIrohNative('', { cwd: root }), true);
    assert.equal(selectIrohNative('0'.repeat(40), { cwd: root }), true);
    assert.equal(selectIrohNative('1'.repeat(40), { cwd: root }), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
