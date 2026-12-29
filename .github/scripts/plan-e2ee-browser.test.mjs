import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { main, planE2eeBrowser, planE2eeBrowserFromPush } from './plan-e2ee-browser.mjs';
import { finalizeWorkspace } from './select-ci-scope.mjs';

const affected = ({ seeds = [], fanout = [], files = [] }) => ({
  mode: 'affected',
  seedPackages: seeds,
  fanoutPackages: fanout,
  changedFiles: files,
});

test('runs when the seeds or their dependents include an E2EE browser package', () => {
  assert.equal(planE2eeBrowser(affected({ seeds: ['@lody/e2ee-core'] })), true);
  assert.equal(planE2eeBrowser(affected({ seeds: ['@lody/e2ee-client'] })), true);
  // An upstream change (shared, platform, cloud-api, loro-streams-rpc) fans out to e2ee-client.
  for (const seed of [
    '@lody/shared',
    '@lody/platform',
    '@lody/cloud-api',
    '@lody/loro-streams-rpc',
  ])
    assert.equal(
      planE2eeBrowser(affected({ seeds: [seed], fanout: ['@lody/e2ee-client', 'lody'] })),
      true,
      seed
    );
  assert.equal(planE2eeBrowser(affected({ seeds: ['lody'], files: ['apps/cli/src/a.ts'] })), false);
});

test('runs for the components the e2ee-client browser suite bundles', () => {
  for (const file of [
    'packages/components/src/routes/workspace/e2ee/$workspaceId.tsx',
    'packages/components/src/components/pages/e2ee-workspace-console.tsx',
    'packages/components/src/lib/e2ee-account.ts',
    'packages/components/src/providers/workspace-runtime-retirements.ts',
    'packages/components/tests/browser/e2ee-control-route-fixture.tsx',
    'packages/components/src/providers/cloud-e2ee-workspaces.ts',
    'packages/components/tests/fixtures/e2ee-workspaces.ts',
    'packages/ui/src/tokens/colors.stylex.ts',
  ])
    assert.equal(
      planE2eeBrowser(affected({ seeds: ['@lody/components', '@lody/ui'], files: [file] })),
      true,
      file
    );
  assert.equal(
    planE2eeBrowser(
      affected({ seeds: ['@lody/components'], files: ['packages/components/src/pages/home.tsx'] })
    ),
    false
  );
});

test('docs-only scopes skip; full and malformed scopes fail open', () => {
  assert.equal(
    planE2eeBrowser({ mode: 'skip-tests', changedFiles: ['packages/e2ee-core/README.md'] }),
    false
  );
  assert.equal(planE2eeBrowser({ mode: 'full', changedFiles: [] }), true);
  assert.equal(planE2eeBrowser(null), true);
  assert.equal(planE2eeBrowser({ mode: 'affected', changedFiles: [] }), true);
  const dir = mkdtempSync(join(tmpdir(), 'e2ee-browser-plan-'));
  writeFileSync(join(dir, 'scope.json'), JSON.stringify(affected({ seeds: ['lody'] })));
  const out = [];
  main(['node', 'plan', '--scope', join(dir, 'missing.json')], (line) => out.push(line));
  main(['node', 'plan', '--scope', join(dir, 'scope.json')], (line) => out.push(line));
  assert.deepEqual(out, ['run=true', 'run=false']);
});

test('push planning scopes before..HEAD diffs and fails open on missing or invalid SHAs', () => {
  const workspace = finalizeWorkspace([
    { name: '@lody/shared', dir: 'packages/shared', hasTest: true, hasTypecheck: true, workspaceDeps: [] },
    { name: '@lody/e2ee-core', dir: 'packages/e2ee-core', hasTest: true, hasTypecheck: true, workspaceDeps: [] },
    {
      name: '@lody/e2ee-client',
      dir: 'packages/e2ee-client',
      hasTest: true,
      hasTypecheck: true,
      workspaceDeps: ['@lody/e2ee-core', '@lody/shared'],
    },
    { name: 'lody', dir: 'apps/cli', hasTest: true, hasTypecheck: true, workspaceDeps: ['@lody/shared'] },
    { name: '@lody/components', dir: 'packages/components', hasTest: true, hasTypecheck: true, workspaceDeps: [] },
  ]);
  const validSha = 'a'.repeat(40);
  const runPush = (files) =>
    planE2eeBrowserFromPush(validSha, {
      loadWs: () => workspace,
      listFiles: () => files,
    });

  assert.equal(runPush(['README.md']), false);
  assert.equal(runPush(['apps/cli/src/index.ts']), false);
  assert.equal(runPush(['packages/components/src/pages/home.tsx']), false);
  assert.equal(runPush(['packages/e2ee-core/src/index.ts']), true);
  assert.equal(runPush(['packages/shared/src/index.ts']), true);
  assert.equal(runPush(['packages/components/src/lib/e2ee-account.ts']), true);
  assert.equal(runPush(['package.json']), true);

  // Fail open on zero/invalid SHA or git errors.
  assert.equal(planE2eeBrowserFromPush('0'.repeat(40), { loadWs: () => workspace, listFiles: () => [] }), true);
  assert.equal(planE2eeBrowserFromPush('not-a-sha', { loadWs: () => workspace, listFiles: () => [] }), true);
  assert.equal(
    planE2eeBrowserFromPush(validSha, {
      loadWs: () => workspace,
      listFiles: () => {
        throw new Error('git failed');
      },
    }),
    true
  );
});
