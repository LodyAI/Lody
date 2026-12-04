import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { main, planE2eeBrowser } from './plan-e2ee-browser.mjs';

const affected = (changedFiles) => ({ mode: 'affected', changedFiles });

test('runs for E2EE, client-e2ee, loro-streams-rpc and shared changes only', () => {
  for (const file of [
    'packages/e2ee-core/src/index.ts',
    'packages/e2ee-client/test/runtime.browser.test.ts',
    'packages/e2ee-lab/src/cli.ts',
    'packages/client-e2ee/src/recovery.ts',
    'packages/loro-streams-rpc/src/e2ee-client.ts',
    'packages/shared/package.json',
  ])
    assert.equal(planE2eeBrowser(affected(['docs/x.md', file])), true, file);
  for (const file of [
    'packages/components/src/a.tsx',
    'apps/cli/src/a.ts',
    'packages/shared-ui/x.ts',
  ])
    assert.equal(planE2eeBrowser(affected([file])), false, file);
  assert.equal(planE2eeBrowser({ mode: 'skip-tests', changedFiles: ['README.md'] }), false);
});

test('full or unreadable scopes fail open', () => {
  assert.equal(planE2eeBrowser({ mode: 'full', changedFiles: [] }), true);
  assert.equal(planE2eeBrowser(null), true);
  assert.equal(planE2eeBrowser({ mode: 'affected' }), true);
  const out = [];
  main(['node', 'plan', '--scope', join(tmpdir(), 'missing-ci-scope.json')], (line) =>
    out.push(line)
  );
  const dir = mkdtempSync(join(tmpdir(), 'e2ee-browser-plan-'));
  writeFileSync(join(dir, 'scope.json'), JSON.stringify(affected(['apps/cli/x.ts'])));
  main(['node', 'plan', '--scope', join(dir, 'scope.json')], (line) => out.push(line));
  assert.deepEqual(out, ['run=true', 'run=false']);
});
