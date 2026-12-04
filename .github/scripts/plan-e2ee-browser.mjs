#!/usr/bin/env node

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** Directories whose changes run the E2EE browser suites on a pull request. */
export const E2EE_BROWSER_PATHS = Object.freeze([
  'packages/e2ee-',
  'packages/client-e2ee/',
  'packages/loro-streams-rpc/',
  'packages/shared/',
]);

/**
 * Whether the advisory E2EE browser job runs for a CI scope (see
 * `select-ci-scope.mjs`). A full scope (main pushes, `ci-full`, forced or
 * unparseable diffs) runs it; an affected or skipped pull request runs it only
 * when a changed file is under `E2EE_BROWSER_PATHS`. A missing or invalid scope
 * fails open.
 */
export function planE2eeBrowser(scope) {
  if (!scope || typeof scope !== 'object' || scope.mode === 'full') return true;
  if (!Array.isArray(scope.changedFiles)) return true;
  return scope.changedFiles.some(
    (file) =>
      typeof file === 'string' && E2EE_BROWSER_PATHS.some((prefix) => file.startsWith(prefix))
  );
}

function loadScope(scopePath) {
  try {
    return JSON.parse(readFileSync(scopePath, 'utf8'));
  } catch {
    return null;
  }
}

/** Prints `run=true|false` for $GITHUB_OUTPUT. */
export function main(argv = process.argv, log = console.log) {
  const index = argv.indexOf('--scope');
  const scopePath = index >= 0 ? argv[index + 1] : undefined;
  log(`run=${planE2eeBrowser(scopePath ? loadScope(scopePath) : null)}`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) main();
