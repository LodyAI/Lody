#!/usr/bin/env node

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** Packages whose seeds or dependents run the E2EE browser suites. */
export const E2EE_BROWSER_PACKAGES = Object.freeze(['@lody/e2ee-core', '@lody/e2ee-client']);

/**
 * Components the e2ee-client browser suite bundles directly although they are not
 * dependencies of `@lody/e2ee-client`.
 */
export const E2EE_BROWSER_COMPONENT_PATHS = Object.freeze([
  'packages/components/src/routes/workspace/e2ee/',
  'packages/components/src/components/pages/e2ee-',
  'packages/components/src/lib/e2ee-',
  'packages/components/src/providers/workspace-runtime-retirements.ts',
  'packages/components/tests/browser/',
]);

/**
 * Whether the advisory E2EE browser job runs for a CI scope (see
 * `select-ci-scope.mjs`). A full scope (main pushes, `ci-full`, forced or
 * unparseable diffs) runs it and a docs-only scope skips it. An affected pull
 * request runs it when its seeds or their dependents include an E2EE browser
 * package, which covers every upstream workspace dependency, or when it changes a
 * component the suites bundle. A missing or malformed scope fails open.
 */
export function planE2eeBrowser(scope) {
  if (!scope || typeof scope !== 'object' || scope.mode === 'full') return true;
  if (scope.mode === 'skip-tests') return false;
  const { seedPackages, fanoutPackages, changedFiles } = scope;
  if (
    !Array.isArray(seedPackages) ||
    !Array.isArray(fanoutPackages) ||
    !Array.isArray(changedFiles)
  )
    return true;
  if ([...seedPackages, ...fanoutPackages].some((name) => E2EE_BROWSER_PACKAGES.includes(name)))
    return true;
  return changedFiles.some(
    (file) =>
      typeof file === 'string' &&
      E2EE_BROWSER_COMPONENT_PATHS.some((prefix) => file.startsWith(prefix))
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
