import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { findViewsBoundaryViolations } from './check-views-boundary.mjs';

function createFixture(files) {
  const root = mkdtempSync(path.join(tmpdir(), 'views-boundary-'));
  for (const [relativePath, content] of Object.entries(files)) {
    const full = path.join(root, relativePath);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  return root;
}

await test('@lody/views passes boundary checks', () => {
  assert.deepEqual(findViewsBoundaryViolations(), []);
});

await test('forbidden app, CRDT, cloud, state, and locale imports are caught', () => {
  const root = createFixture({
    'package.json': JSON.stringify({
      exports: { '.': './src/index.ts' },
      dependencies: {
        'loro-crdt': '1.0.0',
        jotai: '2.0.0',
        '@lody/shared': 'workspace:*',
      },
    }),
    'src/bad.tsx': [
      "import { LoroDoc } from 'loro-crdt';",
      "import { useAtom } from 'jotai';",
      "import { usePlatform } from '@lody/platform/react';",
      "import { cn } from '@/lib/utils';",
      "import en from '../../../locales/en.json';",
      'const isDesk = Boolean(window.electronAPI);',
    ].join('\n'),
  });

  try {
    const violations = findViewsBoundaryViolations(root);
    assert.ok(violations.some((v) => v.includes('root "." barrel')));
    assert.ok(violations.some((v) => v.includes('dependencies.loro-crdt')));
    assert.ok(violations.some((v) => v.includes('dependencies.jotai')));
    assert.ok(violations.some((v) => v.includes('dependencies.@lody/shared')));
    assert.ok(violations.some((v) => v.includes('src/bad.tsx:1')));
    assert.ok(violations.some((v) => v.includes('src/bad.tsx:2')));
    assert.ok(violations.some((v) => v.includes('src/bad.tsx:3')));
    assert.ok(violations.some((v) => v.includes('src/bad.tsx:4')));
    assert.ok(violations.some((v) => v.includes('src/bad.tsx:5')));
    assert.ok(violations.some((v) => v.includes('src/bad.tsx:6')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
