import assert from 'node:assert/strict';
import test from 'node:test';
import { findViolations, isBrowserSource } from './check-native-engine-boundary.mjs';

test('browser sources may not load the native engine, its client or Node-only shared modules', () => {
  const file = 'packages/components/src/providers/example.ts';
  const loaded = (content) => findViolations(file, content).map((each) => each.specifier);
  assert.deepEqual(loaded(`import { connectEngine } from '@loro-dev/loro-repo-client/node';`), [
    '@loro-dev/loro-repo-client/node',
  ]);
  assert.deepEqual(loaded(`import * as addon from '@loro-dev/loro-repo-engine';`), [
    '@loro-dev/loro-repo-engine',
  ]);
  assert.deepEqual(loaded(`const m = await import('@lody/shared/node/native-repo');`), [
    '@lody/shared/node/native-repo',
  ]);
  assert.deepEqual(loaded(`export { RepoRpcError } from '@loro-dev/loro-repo-client';`), [
    '@loro-dev/loro-repo-client',
  ]);
  // Type-only references are erased from the bundle.
  assert.deepEqual(
    loaded(
      `import type { RepoClient } from '@loro-dev/loro-repo-client';\nexport type { RoomKey } from '@loro-dev/loro-repo-client';`
    ),
    []
  );
  assert.deepEqual(loaded(`import { createLoroStreamUrl } from '@lody/shared';`), []);
});

test("shared's browser modules may not reach into its Node-only directory", () => {
  assert.deepEqual(
    findViolations(
      'packages/shared/src/session-data/x.ts',
      `import { a } from '../node/native-repo';`
    ),
    [{ file: 'packages/shared/src/session-data/x.ts', specifier: '../node/native-repo' }]
  );
  assert.equal(isBrowserSource('packages/shared/src/node/native-repo.ts'), false);
  assert.equal(isBrowserSource('packages/components/tests/x.test.ts'), false);
  assert.equal(isBrowserSource('packages/components/src/x.tsx'), true);
});
