import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commentHeadroom, updatedBaselineScopes } from './check-comment-ratchet.mjs';

const counts = (entries) => new Map(Object.entries(entries));

await test('a tightened baseline still admits a concurrently queued change that adds a few comments', () => {
  const tightened = updatedBaselineScopes(
    { 'packages/components': 18879 },
    counts({ 'packages/components': 18654 })
  );
  const concurrentlyQueued = 18654 + 31;

  assert.equal(tightened['packages/components'], 18654 + commentHeadroom(18654));
  assert.ok(concurrentlyQueued <= tightened['packages/components']);
});

await test('--update never loosens a scope beyond its previous baseline', () => {
  assert.deepEqual(
    updatedBaselineScopes(
      { 'apps/cli': 7370, 'packages/shared': 2116 },
      counts({ 'apps/cli': 7368, 'packages/shared': 2116 })
    ),
    { 'apps/cli': 7370, 'packages/shared': 2116 }
  );
});

await test('--update records comments moved into a scope and starts new scopes at their count', () => {
  assert.deepEqual(
    updatedBaselineScopes(
      { 'apps/x': 10, 'apps/y': 0 },
      counts({ 'apps/y': 4, 'apps/x': 6, 'apps/z': 2 })
    ),
    { 'apps/x': 7, 'apps/y': 4, 'apps/z': 2 }
  );
});

await test('scopes without comments keep a zero baseline', () => {
  assert.deepEqual(
    updatedBaselineScopes({ 'packages/cloud-api': 3 }, counts({ 'packages/cloud-api': 0 })),
    {
      'packages/cloud-api': 0,
    }
  );
});
