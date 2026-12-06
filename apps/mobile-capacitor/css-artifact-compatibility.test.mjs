import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  assertCompatibleCss,
  buildCssFixture,
  buildHtmlStylexFixture,
} from './css-compatibility-fixture.mjs';
import {
  assertInitialStylexStylesheet,
  extractHtmlStylesheetHrefs,
} from './vite-stylex-entry-guard.ts';

void test('the mobile CSS pipeline lowers installed PDF, Monaco, base and StyleX styles', async () => {
  const { css } = await buildCssFixture();
  assertCompatibleCss(css, 'mobile CSS fixture');
  for (const selector of ['.textLayer', '.monaco-editor', '@layer']) {
    assert.ok(css.includes(selector), `missing emitted styles: ${selector}`);
  }
});

void test('HTML entry builds inject StyleX into the initial stylesheet and reject lazy fallback', async () => {
  const bundle = await buildHtmlStylexFixture({ linkEntryCss: true });
  assertInitialStylexStylesheet(bundle);
  const html = String(bundle['index.html']?.source ?? '');
  const linked = extractHtmlStylesheetHrefs(html);
  assert.equal(
    linked.length,
    1,
    `expected one linked initial stylesheet, got: ${linked.join(', ')}`
  );
  assert.match(linked[0], /(^|\/)index-[^/]+\.css$/);
  const linkedCss = String(bundle[linked[0]]?.source ?? '');
  assert.match(linkedCss, /@layer\s+stylex\.priority\d+\b/);

  await assert.rejects(
    buildHtmlStylexFixture({ linkEntryCss: false }),
    /StyleX CSS was injected into a non-entry stylesheet: .*lazy-.*\.css/
  );
});

if (process.env.LODY_MOBILE_CSS_ARTIFACT_DIR) {
  void test('every emitted mobile production stylesheet supports the 16.4 CSS floor and carries StyleX on initial load', async () => {
    const directory = resolve(process.env.LODY_MOBILE_CSS_ARTIFACT_DIR);
    const files = (await readdir(directory, { recursive: true })).filter((name) =>
      name.endsWith('.css')
    );
    assert.ok(files.length > 0, `no CSS assets found in ${directory}; build mobile first`);
    const bundle = {};
    for (const file of files) {
      const normalized = file.replaceAll('\\', '/');
      const css = await readFile(resolve(directory, file), 'utf8');
      assertCompatibleCss(css, file);
      bundle[normalized] = { type: 'asset', source: css };
    }
    const indexHtml = await readFile(resolve(directory, 'index.html'), 'utf8');
    bundle['index.html'] = { type: 'asset', source: indexHtml };
    assertInitialStylexStylesheet(bundle, { requireHtmlLink: true });
  });
}
