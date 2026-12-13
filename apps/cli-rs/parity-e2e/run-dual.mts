/**
 * Explicit runner for the dual-daemon interop check (`dual-cloud-interop.dual.mts`).
 *
 * The dual check starts a real TS daemon and a real connected Rust daemon, each with its own
 * HOME and LODY_DATA_DIR, against one loopback fake cloud. It is deliberately not a
 * `*.test.mts` file, so `run.mts` never picks it up, and it refuses to run without both
 * executables instead of skipping.
 *
 *   node apps/cli-rs/parity-e2e/run-dual.mts \
 *     --ts-cli=/abs/path/to/apps/cli/dist-dev/index.js \
 *     --rust-bin=/abs/path/to/target/debug/lody
 *
 * `LODY_DUAL_TS_CLI` / `LODY_DUAL_RUST_BIN` are accepted instead of the flags. The TS entry
 * must be a cloud composition (`LODY_PLATFORM=cloud` at build time; `dist-dev` bakes the
 * platform in), and the Rust binary must be built with `--features connected`.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');
const ELECTRON_DIR = path.join(REPO_ROOT, 'apps/electron');

const args = process.argv.slice(2);
const flag = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const tsCli = flag('ts-cli') ?? process.env.LODY_DUAL_TS_CLI;
const rustBin = flag('rust-bin') ?? process.env.LODY_DUAL_RUST_BIN;

const missing: string[] = [];
if (!tsCli || !fs.existsSync(tsCli)) {
  missing.push(`TS CLI entry (--ts-cli / LODY_DUAL_TS_CLI): ${tsCli ?? '<unset>'}`);
}
if (!rustBin || !fs.existsSync(rustBin)) {
  missing.push(`Rust lody binary (--rust-bin / LODY_DUAL_RUST_BIN): ${rustBin ?? '<unset>'}`);
}
if (missing.length > 0) {
  console.error(`Dual-daemon interop check cannot run; missing:\n  ${missing.join('\n  ')}`);
  process.exit(2);
}

const filter = args.find((a) => a.startsWith('--name='))?.slice('--name='.length);

console.log(`\n=== Dual-daemon interop (TS ${tsCli} <-> Rust ${rustBin}) ===\n`);
const result = spawnSync(
  process.execPath,
  [
    '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON',
    '--experimental-strip-types',
    '--import',
    './scripts/node-test-ts-resolve.mjs',
    '--test',
    '--test-force-exit',
    '--test-reporter=spec',
    '--test-concurrency=1',
    ...(filter ? ['--test-name-pattern', filter] : []),
    path.join(__dirname, 'dual-cloud-interop.dual.mts'),
  ],
  {
    cwd: ELECTRON_DIR,
    env: {
      ...process.env,
      LODY_DUAL_TS_CLI: path.resolve(tsCli!),
      LODY_DUAL_RUST_BIN: path.resolve(rustBin!),
    },
    stdio: 'inherit',
  }
);
process.exit(result.status ?? 1);
