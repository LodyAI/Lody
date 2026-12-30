// Run the same synthetic conversation in native Rust and an offline Chromium page.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const { chromium } = createRequire(new URL('../../../e2e/package.json', import.meta.url))(
  '@playwright/test'
);
const cwd = resolve(import.meta.dirname, '..');
const quick = process.argv.includes('--quick');
const quickTargetDir = join(cwd, 'target', 'next-quick');
const env = quick
  ? {
      ...process.env,
      CARGO_TARGET_DIR: quickTargetDir,
      CARGO_BUILD_BUILD_DIR: quickTargetDir,
    }
  : process.env;
const cargoConfig = quick
  ? [
      '--config',
      'profile.dev.package."*".opt-level=0',
      '--config',
      'profile.dev.debug="line-tables-only"',
      '--config',
      'profile.test.debug="line-tables-only"',
    ]
  : [];
const example = ['--locked', '-p', 'lody-app-service', '--example', 'next_trace'];
const target = 'wasm32-unknown-unknown';
const run = (tool, args, stdio = ['ignore', 'pipe', 'inherit']) =>
  execFileSync(tool, args, { cwd, env, stdio, encoding: 'utf8' });

async function browserTrace(dir) {
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  });
  let timeout;
  try {
    const page = await browser.newPage({ offline: true });
    const script = readFileSync(join(dir, 'next_trace.js'), 'utf8');
    const bytes = readFileSync(join(dir, 'next_trace_bg.wasm'), 'base64');
    const result = page.evaluate(
      async ({ script, bytes }) => {
        const url = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
        try {
          const { initSync, trace } = await import(url);
          initSync({ module: Uint8Array.fromBase64(bytes) });
          return trace();
        } finally {
          URL.revokeObjectURL(url);
        }
      },
      { script, bytes }
    );
    // A spinning Wasm instance must not hold the rest of CI.
    return await Promise.race([
      result,
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Wasm trace timed out')), 30_000);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
    await browser.close();
  }
}

if (quick) {
  run(
    'cargo',
    [
      ...cargoConfig,
      'test',
      '--locked',
      '-p',
      'lody-app-protocol',
      '-p',
      'lody-client-sdk',
      '-p',
      'lody-app-service',
    ],
    ['ignore', 'inherit', 'inherit']
  );
}
const native = JSON.parse(run('cargo', [...cargoConfig, 'run', ...example]));
if (!Array.isArray(native) || !native.length) throw new Error('Missing native trace steps');
run('cargo', [...cargoConfig, 'build', ...example, '--target', target]);
const { target_directory } = JSON.parse(
  run('cargo', ['metadata', '--locked', '--no-deps', '--format-version', '1'])
);
const wasm = join(target_directory, target, 'debug', 'examples', 'next_trace.wasm');
const dir = mkdtempSync(join(tmpdir(), 'lody-next-'));
try {
  run('wasm-bindgen', ['--target', 'web', '--out-dir', dir, wasm]);
  const web = JSON.parse(await browserTrace(dir));
  if (!Array.isArray(web) || web.length !== native.length) {
    throw new Error('Different native and Chromium trace lengths');
  }
  const mismatch = native.findIndex((step, i) => !isDeepStrictEqual(step, web[i]));
  if (mismatch >= 0) throw new Error(`Native and Chromium differ at step ${mismatch + 1}`);
  console.log(`Lody Next native and Chromium traces match (${native.length} steps).`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
