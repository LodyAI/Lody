#!/usr/bin/env node
/**
 * Keeps the native loro-repo-rs engine out of every browser bundle (desktop
 * renderer, Web, mobile WebView). The engine runs only in Node processes (the
 * daemon and Electron main, behind the native engine switch); browser code
 * reaches it through main's IPC. Type-only references are erased at build time
 * and allowed.
 */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Source trees bundled for a browser. `packages/shared/src/node/` is Node-only. */
export const BROWSER_ROOTS = [
  'packages/components/src/',
  'packages/ui/src/',
  'apps/electron/src/renderer/',
  'apps/mobile-capacitor/src/',
  'packages/shared/src/',
];
const NODE_ONLY = ['packages/shared/src/node/'];

const FORBIDDEN = [
  /^@loro-dev\/loro-repo-engine(?:\/|$)/,
  /^@loro-dev\/loro-repo-client(?:\/|$)/,
  /^@lody\/shared\/node(?:\/|$)/,
];

const isSource = (file) =>
  /\.(?:[cm]?[jt]sx?)$/.test(file) && !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file);
export const isBrowserSource = (file) =>
  isSource(file) &&
  !/(?:^|\/)tests?\//.test(file) &&
  BROWSER_ROOTS.some((root) => file.startsWith(root)) &&
  !NODE_ONLY.some((root) => file.startsWith(root));

/** Module specifiers `content` loads at runtime: type-only imports and exports are skipped. */
export function runtimeSpecifiers(content) {
  const found = [];
  const statement =
    /(?:^|[;\n])\s*(import|export)\s+(type\s+)?([^'"`;]*?)\s*from\s*['"]([^'"]+)['"]/g;
  for (const match of content.matchAll(statement)) if (!match[2]) found.push(match[4]);
  for (const match of content.matchAll(/(?:^|[;\n])\s*import\s*['"]([^'"]+)['"]/g))
    found.push(match[1]);
  for (const match of content.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) found.push(match[1]);
  return found;
}

/** The violations in one browser source file. */
export function findViolations(file, content) {
  return runtimeSpecifiers(content).flatMap((specifier) => {
    const resolved = specifier.startsWith('.')
      ? path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier))
      : undefined;
    const forbidden = resolved
      ? NODE_ONLY.some((root) => `${resolved}/`.startsWith(root))
      : FORBIDDEN.some((rule) => rule.test(specifier));
    return forbidden ? [{ file, specifier }] : [];
  });
}

async function main() {
  const { stdout } = await execFileAsync('git', ['ls-files', '--cached', '-z'], {
    cwd: repoRoot,
    maxBuffer: 64 * 1024 * 1024,
  });
  const files = stdout.split('\0').filter(isBrowserSource);
  const violations = [];
  for (const file of files) {
    let content;
    try {
      content = await readFile(path.join(repoRoot, file), 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      throw error;
    }
    violations.push(...findViolations(file, content));
  }
  if (violations.length) {
    console.error('Native engine code must not reach a browser bundle (use main IPC instead):');
    for (const { file, specifier } of violations) console.error(`  ${file}: ${specifier}`);
    process.exit(1);
  }
  console.log(`Native engine boundary passed (${files.length} browser source files scanned).`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await main();
