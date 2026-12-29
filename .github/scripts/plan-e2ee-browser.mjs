#!/usr/bin/env node

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { listChangedFiles, loadWorkspace, selectCiScope } from './select-ci-scope.mjs';

/** Packages whose seeds or dependents run the E2EE browser suites. */
export const E2EE_BROWSER_PACKAGES = Object.freeze(['@lody/e2ee-core', '@lody/e2ee-client']);

/**
 * Files outside the E2EE dependency closure that the e2ee-client browser suites
 * bundle (components and ui tokens). Traced from the suites' esbuild metafiles;
 * when a suite starts bundling another such file, add it here.
 */
export const E2EE_BROWSER_COMPONENT_PATHS = Object.freeze([
  'packages/components/src/routes/workspace/e2ee/',
  'packages/components/src/components/pages/e2ee-',
  'packages/components/src/lib/e2ee-',
  'packages/components/src/providers/workspace-runtime-retirements.ts',
  'packages/components/tests/browser/',
  'packages/components/src/atoms/runtime.ts',
  'packages/components/src/atoms/workspace-context.ts',
  'packages/components/src/lib/app-location.ts',
  'packages/components/src/lib/auth-bootstrap.ts',
  'packages/components/src/lib/auth-client-singleton.ts',
  'packages/components/src/lib/auth-response.ts',
  'packages/components/src/lib/auth.ts',
  'packages/components/src/lib/avatar-cache.ts',
  'packages/components/src/lib/clear-local-cache.ts',
  'packages/components/src/lib/client-build-info.ts',
  'packages/components/src/lib/client-log.ts',
  'packages/components/src/lib/current-user.ts',
  'packages/components/src/lib/deferred-posthog.ts',
  'packages/components/src/lib/desktop-window.ts',
  'packages/components/src/lib/device-class.ts',
  'packages/components/src/lib/diff-blob-cache.ts',
  'packages/components/src/lib/eager-sync-high-water-cache.ts',
  'packages/components/src/lib/electron-ipc-client.ts',
  'packages/components/src/lib/electron.ts',
  'packages/components/src/lib/local-storage-cache.ts',
  'packages/components/src/lib/login-hint-cookie.ts',
  'packages/components/src/lib/native-app-info.ts',
  'packages/components/src/lib/native-platform.ts',
  'packages/components/src/lib/onesignal.ts',
  'packages/components/src/lib/organization-session-queries.ts',
  'packages/components/src/lib/posthog-analytics.ts',
  'packages/components/src/lib/posthog-privacy.ts',
  'packages/components/src/lib/push-notifications.ts',
  'packages/components/src/lib/roost-history-cache.ts',
  'packages/components/src/lib/roost-replica/db-names.ts',
  'packages/components/src/lib/session-input-storage.ts',
  'packages/components/src/lib/shortcut-token-attempt.ts',
  'packages/components/src/lib/usage-sharing.ts',
  'packages/components/src/lib/utils.ts',
  'packages/components/src/lib/window-preparation.ts',
  'packages/components/src/lib/workspace-sender-identity.ts',
  'packages/components/src/lib/workspace.ts',
  'packages/components/src/providers/cloud-e2ee-workspaces.ts',
  'packages/components/src/providers/eager-sync-admission.ts',
  'packages/components/src/providers/eager-sync-snapshot-cache.ts',
  'packages/components/src/style/theme-scale.stylex.ts',
  'packages/components/tests/fixtures/e2ee-workspaces.ts',
  'packages/ui/src/tokens/colors.stylex.ts',
  'packages/ui/src/tokens/scales.stylex.ts',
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

/**
 * Plans E2EE browser suites for a push commit range (`before..HEAD`).
 * Missing, zero, or unreadable ranges fail open so unrelated push errors never
 * silently drop coverage.
 */
export function planE2eeBrowserFromPush(
  before,
  { cwd = process.cwd(), listFiles = listChangedFiles, loadWs = loadWorkspace } = {}
) {
  if (!/^[0-9a-f]{40}$/.test(before) || /^0+$/.test(before)) return true;
  try {
    const workspace = loadWs(cwd);
    const files = listFiles({ baseSha: before, headSha: 'HEAD', cwd });
    const scope = selectCiScope({
      eventName: 'pull_request',
      files,
      workspace,
      baseSha: before,
    });
    return planE2eeBrowser(scope);
  } catch {
    return true;
  }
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
  const beforeIndex = argv.indexOf('--before');
  if (beforeIndex >= 0) {
    log(`run=${planE2eeBrowserFromPush(argv[beforeIndex + 1] ?? '')}`);
    return;
  }
  const index = argv.indexOf('--scope');
  const scopePath = index >= 0 ? argv[index + 1] : undefined;
  log(`run=${planE2eeBrowser(scopePath ? loadScope(scopePath) : null)}`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) main();
