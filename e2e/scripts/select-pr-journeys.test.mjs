import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseRequestedFeatures, planJourneys, readFeatures } from './select-pr-journeys.mjs';

const features = readFeatures(fileURLToPath(new URL('../src/features', import.meta.url)));
const plan = (mode, requested = []) => planJourneys({ mode, requested, features });

test('a PR body names features on an E2E line, tolerating backticks and the extension', () => {
  const body = 'Summary\n\nE2E: `mcp-catalog`, session-fork.feature\ne2e: mcp-catalog lifecycle\n';
  assert.deepEqual(parseRequestedFeatures(body), ['mcp-catalog', 'session-fork', 'lifecycle']);
  assert.deepEqual(parseRequestedFeatures('No journeys here'), []);
});

test('targeted runs cover the named features plus every P0 feature exactly once', () => {
  const { paths, script } = plan('targeted', ['mcp-catalog', 'session-fork']);
  const p0 = features.filter((feature) => feature.p0).map((feature) => feature.path);
  assert.equal(new Set(paths).size, paths.length);
  for (const path of [
    'src/features/mcp-catalog.feature',
    'src/features/session-fork.feature',
    ...p0,
  ]) {
    assert.ok(paths.includes(path), path);
  }
  assert.ok(paths.length < features.length);
  assert.equal(script, 'full');
});

test('smoke runs only P0 features with the P0 tag filter; full runs every feature', () => {
  const smoke = plan('smoke');
  assert.equal(smoke.script, 'smoke');
  assert.equal(smoke.paths.length, features.filter((feature) => feature.p0).length);
  assert.equal(plan('full').paths.length, features.length);
});

test('an unknown or malformed feature name fails with the list of valid names', () => {
  assert.throws(
    () => plan('targeted', ['mcp']),
    /Unknown E2E feature\(s\): mcp\. Available: .*mcp-catalog/u
  );
  assert.throws(() => plan('targeted', ['../x']), /Unknown E2E feature/u);
});

test('the README selection table lists every feature with its P0 marker', async () => {
  const { readFile } = await import('node:fs/promises');
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  const section = readme.slice(readme.indexOf('## PR journey selection'));
  const rows = [...section.matchAll(/^\| `([a-z0-9-]+)`( \(P0\))?\s*\|/gmu)].map((match) => [
    match[1],
    Boolean(match[2]),
  ]);
  assert.deepEqual(rows.sort(), features.map((feature) => [feature.name, feature.p0]).sort());
});
