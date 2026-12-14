import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { findAppBoundaryViolations } from './app-boundary.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function fixture(files) {
  const root = mkdtempSync(path.join(tmpdir(), 'site-boundary-'));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), content);
  }
  return root;
}

await test('the site imports nothing from the app', () => {
  assert.deepEqual(findAppBoundaryViolations(packageRoot), []);
});

await test('app imports, scans and dependencies are reported', () => {
  const root = fixture({
    'package.json': JSON.stringify({
      dependencies: { '@lody/shared': 'workspace:*', '@lody/components': 'workspace:*' },
    }),
    'components/preview.tsx': [
      "import { ChatComposer } from '@/components/chat/chat-composer';",
      "import type { SessionMeta } from '@lody/shared';",
      "const lazyView = () => import('@/components/ai-gui/view');",
      "import { App } from '@lody/components';",
    ].join('\n'),
    'app/global.css': "@source '../../packages/components/src/**/*.{ts,tsx}';",
    'vite.config.ts': "const src = path.resolve(dirname, '../packages/components/src');",
  });
  try {
    assert.deepEqual(findAppBoundaryViolations(root), [
      'components/preview.tsx:1 imports the app through the `@/*` alias',
      'components/preview.tsx:2 imports an app workspace package',
      'components/preview.tsx:3 imports the app through the `@/*` alias',
      'components/preview.tsx:4 imports an app workspace package',
      'app/global.css:1 points at `packages/components/src` (alias, Tailwind @source, or path)',
      'vite.config.ts:1 points at `packages/components/src` (alias, Tailwind @source, or path)',
      'package.json dependencies depends on @lody/components',
      'package.json dependencies depends on @lody/shared',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test('site-owned aliases, pure @lody/ui/@lody/views, and prose mentions are allowed', () => {
  const root = fixture({
    'package.json': JSON.stringify({
      dependencies: {
        react: '19.0.0',
        '@lody/ui': 'workspace:*',
        '@lody/views': 'workspace:*',
      },
    }),
    'components/section.tsx': [
      "import { scheduleAfterLoadIdle } from '@site/lib/after-first-paint';",
      "import { Button } from '@lody/ui/button';",
      "import { SessionGoalBanner } from '@lody/views/session-goal-banner';",
      '// Mirrors the app composer in @lody/components; copy, never import.',
    ].join('\n'),
    'vite.config.ts': "import { stylexOptions } from '../packages/ui/stylex-options';",
  });
  try {
    assert.deepEqual(findAppBoundaryViolations(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test('published association preserves webcredentials and scopes applinks to mobile conversation URLs only', () => {
  const read = (name) =>
    JSON.parse(readFileSync(path.join(packageRoot, 'public/.well-known', name), 'utf8'));
  const aasa = read('apple-app-site-association');
  assert.deepEqual(aasa.webcredentials, {
    apps: ['YTRMX32C99.ai.lody.desktop', 'YTRMX32C99.ai.lody.mobile'],
  });
  assert.equal(aasa.appclips, undefined);
  assert.equal(aasa.applinks?.details?.length, 1);
  const [detail] = aasa.applinks.details;
  assert.deepEqual(detail.appIDs, ['YTRMX32C99.ai.lody.mobile']);
  const includes = detail.components.filter((component) => !component.exclude);
  assert.deepEqual(
    includes.map((component) => component['/']),
    ['/?*/sessions/?*']
  );
  const excludes = new Set(
    detail.components.filter((component) => component.exclude).map((component) => component['/'])
  );
  for (const required of [
    '/docs/*',
    '/zh/*',
    '/recovery/*',
    '/sessions/*',
    '/*/sessions/',
    '/*/sessions/*/?*',
  ]) {
    assert.ok(excludes.has(required), `missing AASA exclude for ${required}`);
  }
  const headers = readFileSync(path.join(packageRoot, 'public/_headers'), 'utf8');
  assert.ok(headers.includes('/.well-known/apple-app-site-association'));
  assert.ok(headers.includes('Content-Type: application/json'));
  const assetlinks = read('assetlinks.json');
  assert.deepEqual(assetlinks, [
    {
      relation: ['delegate_permission/common.handle_all_urls'],
      target: {
        namespace: 'android_app',
        package_name: 'ai.lody.android',
        sha256_cert_fingerprints: [
          'D3:96:54:3A:90:E4:E2:32:FD:1B:25:5F:CB:7C:06:5B:5C:A4:40:04:33:8A:06:22:C1:70:B7:10:FA:85:C9:E1',
          'CC:D6:64:51:7B:C8:18:79:96:1B:85:85:13:FF:FB:4E:96:EE:AE:58:A7:98:2B:D9:C7:05:E4:1B:AC:B5:B1:31',
        ],
      },
    },
  ]);
});
