import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import manifest from './shared-vectors.json';

const here = new URL('.', import.meta.url);
const lodyOnly = new Set([
  'pairing-vector.json',
  'execution-intent-v2-vector.json',
  'pq-boundary-vector.json',
  // Extends the shared ledger-v2-vector.json; moves to the manifest once loro-repo copies it.
  'ledger-rejections-v1-vector.json',
]);

describe('cross-implementation vectors stay byte-identical with loro-repo', () => {
  it('matches the pinned sha256 of every shared vector file', () => {
    for (const [name, sha] of Object.entries(manifest.files))
      expect(
        createHash('sha256')
          .update(readFileSync(new URL(name, here)))
          .digest('hex'),
        name
      ).toBe(sha);
  });

  it('classifies every vector file as shared or Lody-only', () => {
    const present = readdirSync(here).filter((name) => name.endsWith('-vector.json'));
    expect(present.filter((name) => !(name in manifest.files) && !lodyOnly.has(name))).toEqual([]);
  });
});
