import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// This repository is public, and a pull request from a fork can restore any
// Actions cache saved on the base branch. The Rust workspace under apps/cli-rs
// builds private loro-dev git crates, so `~/.cargo/git`, a cargo `target`
// directory or a prebuilt binary cached from it would hand private source or
// build output to anyone who opens a fork PR.
//
// Only crates.io's registry index and downloaded `.crate` archives are public.

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const BANNED_ACTIONS = [/^swatinem\/rust-cache(@|$)/i, /^mozilla-actions\/sccache-action(@|$)/i];
const CACHE_ACTION = /^actions\/cache(\/(save|restore))?(@|$)/i;
const PRIVATE_CACHE_PATH = [
  [/\.cargo\/git\b/, 'cargo git checkouts'],
  [/(^|\/)\.cargo\/?$|\.cargo\/\*+$/, 'the whole cargo home'],
  [/(^|\/)target(\/|\*|$)/, 'a cargo target directory'],
  [/e2ee-xcheck/i, 'prebuilt e2ee_xcheck binaries'],
];

const stripComment = (line) => line.replace(/(^|\s)#.*$/, '');
const indentOf = (line) => line.length - line.trimStart().length;
const unquote = (value) => value.trim().replace(/^(['"])(.*)\1$/, '$2');

// Returns each step as `{ line, uses, values }` where `values` holds the scalar
// or block-scalar lines of its `path`, `key` and `restore-keys` entries. Enough YAML for this repository's
// workflows without adding a parser dependency to the contribution-policy job.
function readSteps(text) {
  const lines = text.split('\n').map(stripComment);
  const steps = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!/^\s*steps:\s*$/.test(lines[i])) continue;
    const stepsIndent = indentOf(lines[i]);
    let stepIndent = null;
    let current = null;
    for (let j = i + 1; j < lines.length; j += 1) {
      const line = lines[j];
      if (!line.trim()) continue;
      const indent = indentOf(line);
      if (indent <= stepsIndent) break;
      stepIndent ??= indent;
      if (indent === stepIndent && line.trimStart().startsWith('- ')) {
        current = { line: j + 1, entries: [] };
        steps.push(current);
      }
      current?.entries.push({ indent, text: line.replace(/^(\s*)- /, '$1  ') });
    }
  }
  return steps.map(({ line, entries }) => {
    const usesLine = entries.find((entry) => /^\s*uses:/.test(entry.text));
    const uses = usesLine ? unquote(usesLine.text.replace(/^\s*uses:/, '')) : null;
    const values = new Map();
    entries.forEach((entry, index) => {
      const match = /^\s*(path|key|restore-keys):\s*(.*)$/.exec(entry.text);
      if (!match) return;
      const value = match[2].trim();
      if (!/^[|>][+-]?$/.test(value)) {
        values.set(match[1], [unquote(value)]);
        return;
      }
      const block = [];
      for (const next of entries.slice(index + 1)) {
        if (next.text.trim() && next.indent <= entry.indent) break;
        if (next.text.trim()) block.push(unquote(next.text));
      }
      values.set(match[1], block);
    });
    return { line, uses, values };
  });
}

// `reason` explains each violation so a failure names what leaked and where.
export function findPrivateCacheRisks(file, text) {
  const risks = [];
  for (const { line, uses, values } of readSteps(text)) {
    if (!uses) continue;
    if (BANNED_ACTIONS.some((banned) => banned.test(uses)))
      risks.push(`${file}:${line} ${uses} caches cargo git checkouts and target directories`);
    if (!CACHE_ACTION.test(uses)) continue;
    const entries = [...(values.get('path') ?? []), ...(values.get('key') ?? [])];
    for (const entry of entries)
      for (const [pattern, reason] of PRIVATE_CACHE_PATH)
        if (pattern.test(entry)) risks.push(`${file}:${line} ${uses} caches ${reason}: ${entry}`);
  }
  return risks;
}

function workflowFiles() {
  const out = [];
  const visit = (dir, accept) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) visit(path, accept);
      else if (accept(entry.name)) out.push(path);
    }
  };
  visit(join(repoRoot, '.github/workflows'), (name) => /\.ya?ml$/.test(name));
  visit(join(repoRoot, '.github/actions'), (name) => /^action\.ya?ml$/.test(name));
  return out.sort();
}

void test('public repo CI caches never contain private loro-dev source or build output', () => {
  const files = workflowFiles();
  assert.ok(files.length > 20, 'workflow discovery found the repository workflows');
  const risks = files.flatMap((file) =>
    findPrivateCacheRisks(relative(repoRoot, file), readFileSync(file, 'utf8'))
  );
  assert.deepEqual(risks, []);
});

void test('cache scanner separates registry-only caches from private source and build output', () => {
  const workflow = (steps) => `jobs:\n  build:\n    steps:\n${steps}`;
  const allowed = workflow(`      - name: Cache registry
        uses: actions/cache@0057852bfaa89a56745cba8c7296529d2fc39830 # v4
        with:
          path: |
            ~/.cargo/registry/index
            ~/.cargo/registry/cache
          key: cargo-registry-\${{ hashFiles('**/Cargo.lock') }}
      - name: Cache pnpm store
        uses: actions/cache/restore@v4
        with:
          path: \${{ steps.key.outputs.store-path }}
          key: pnpm-store-v2
`);
  assert.deepEqual(findPrivateCacheRisks('allowed.yml', allowed), []);

  const rejected = {
    'rust-cache': `      - uses: Swatinem/rust-cache@v2\n`,
    sccache: `      - uses: mozilla-actions/sccache-action@v0.0.9\n`,
    'cargo git block': `      - uses: actions/cache@v4\n        with:\n          path: |\n            ~/.cargo/registry/cache\n            ~/.cargo/git/db\n          key: k\n`,
    'cargo git inline': `      - uses: actions/cache/save@v4\n        with:\n          path: ~/.cargo/git\n          key: k\n`,
    'whole cargo home': `      - uses: actions/cache@v4\n        with:\n          path: ~/.cargo\n          key: k\n`,
    'cargo target': `      - uses: actions/cache@v4\n        with:\n          path: apps/cli-rs/target\n          key: k\n`,
    'xcheck binaries': `      - uses: actions/cache/restore@v4\n        with:\n          path: \${{ runner.temp }}/e2ee-xcheck-bin\n          key: k\n`,
    'xcheck key': `      - uses: actions/cache/restore@v4\n        with:\n          path: \${{ runner.temp }}/bin\n          key: e2ee-xcheck-bin-v1\n`,
  };
  for (const [name, steps] of Object.entries(rejected))
    assert.notEqual(findPrivateCacheRisks('bad.yml', workflow(steps)).length, 0, name);
});
