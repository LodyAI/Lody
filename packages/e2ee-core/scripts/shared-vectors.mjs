#!/usr/bin/env node
/**
 * Cross-implementation vector drift. `test/shared-vectors.json` pins the sha256 of every vector
 * file that is a byte-identical copy of loro-dev/loro-repo
 * `rust/crates/loro-e2ee-core/tests/vectors/`. The unit test `test/shared-vectors.test.ts`
 * checks the local files against that manifest offline on every run.
 *
 *   node scripts/shared-vectors.mjs --write           rewrite hashes from the local files
 *   node scripts/shared-vectors.mjs --remote [ref]    compare the local files with loro-repo
 *                                                     (needs `gh` access; default ref: main)
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const manifestPath = new URL('../test/shared-vectors.json', import.meta.url);
const remoteDir = 'rust/crates/loro-e2ee-core/tests/vectors';
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const local = (name) => readFileSync(new URL(`../test/${name}`, import.meta.url));
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const [mode, ref = 'main'] = process.argv.slice(2);

if (mode === '--write') {
  for (const name of Object.keys(manifest.files)) manifest.files[name] = sha256(local(name));
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
} else if (mode === '--remote') {
  let drift = 0;
  for (const name of Object.keys(manifest.files)) {
    let remote;
    try {
      remote = execFileSync(
        'gh',
        [
          'api',
          '-H',
          'Accept: application/vnd.github.raw',
          `repos/loro-dev/loro-repo/contents/${remoteDir}/${name}?ref=${ref}`,
        ],
        { maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }
      );
    } catch {
      drift += 1;
      console.error(`drift: ${name} is missing from loro-repo@${ref}`);
      continue;
    }
    if (sha256(remote) !== sha256(local(name))) {
      drift += 1;
      console.error(`drift: ${name} differs from loro-repo@${ref}`);
    }
  }
  if (drift) process.exit(1);
  console.log(`all ${Object.keys(manifest.files).length} shared vectors match loro-repo@${ref}`);
} else {
  console.error('usage: shared-vectors.mjs --write | --remote [ref]');
  process.exit(2);
}
