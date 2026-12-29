#!/usr/bin/env node

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { listRepositoryFiles as listCheckedFiles } from './repository-files.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dependencyFields = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
];
const forbiddenPathPrefixes = [
  'backend/',
  'apps/web/',
  'context/',
  'docs/',
  'plans/',
  'site/',
  'tasks/',
];
const sourceExtensions = new Set(['.cjs', '.cts', '.js', '.jsx', '.mjs', '.mts', '.ts', '.tsx']);
const documentationExtensions = new Set(['.md', '.mdx']);
const privateRecordPathPrefixes = ['context/', 'docs/', 'plans/', 'tasks/'];
const publishableTextExtensions = new Set([
  ...sourceExtensions,
  ...documentationExtensions,
  '.json',
  '.jsonc',
  '.toml',
  '.txt',
  '.yaml',
  '.yml',
]);
const documentationBoundaryAllowlist = new Set(['AGENTS.md']);
const internalPathPattern = /\/Users\/(?:leon|zxch3n)|\/home\/zxch3n|github---loro-dev---lody/u;
const hostedPresetPattern =
  /lody-server\.zx-073\.workers\.dev|main\.lody\.pages\.dev|impressive-guineapig-165|gateway\.lody\.uk|api\.streams-api-x\.loro\.dev|streams-api-proxy\.loro\.dev|convex\.lody\.ai|m\.lody\.ai|npmmirror\.com/u;
const publicRuntimeArtifactHostPattern = /api\.lody\.ai/u;
const publicRuntimeArtifactHostAllowlist = new Set([
  'README.md',
  // Native mobile clients use this host for public cloud APIs, not runtime downloads.
  'apps/mobile/android/AGENTS.md',
  'apps/mobile/backend-config.mjs',
  'apps/mobile/ios/apps/ios/verification/kit/attachments/README.md',
  'apps/mobile/ios/packages/cloud-runtime/src/runtime/sharing/runtime.ts',
  'apps/mobile/android/runtime/vendor/cloud-runtime/src/runtime/sharing/runtime.ts',
  'apps/mobile/ios/packages/cloud-runtime/src/runtime/server-clock.ts',
  'apps/mobile/android/runtime/vendor/cloud-runtime/src/runtime/server-clock.ts',
  'apps/mobile/ios/packages/cloud-runtime/vendor/upstream-e2ee/packages/platform/src/runtime-artifacts.ts',
  'apps/cli/src/ios-simulator/baguette-manifest.json',
  'packages/platform/src/runtime-artifacts.ts',
]);
// The official installer URLs are the public install path. Documentation and the public
// site may show them; every other use of the host keeps an allowlisted owner.
const publicInstallerUrlPattern = /https:\/\/api\.lody\.ai\/install\.(?:sh|ps1)(?![\w.-])/gu;
const isPublicInstallDocumentation = (file) =>
  documentationExtensions.has(path.extname(file)) || file.startsWith('site-docs/');
const hostedScriptNamePattern = /(?:^|:)(?:cloud|prod|production|staging)(?:$|:)/u;

function listRepositoryFiles() {
  return listCheckedFiles(repoRoot)
    .filter((file) => existsSync(path.join(repoRoot, file)))
    .sort();
}

async function main() {
  const files = listRepositoryFiles();
  const violations = [];

  for (const file of files) {
    if (forbiddenPathPrefixes.some((prefix) => file.startsWith(prefix))) {
      violations.push(`${file}: closed product path is not allowed`);
    }
  }

  const manifests = files.filter((file) => path.posix.basename(file) === 'package.json');
  if (existsSync(path.join(repoRoot, '.gitmodules'))) {
    const gitmodules = await readFile(path.join(repoRoot, '.gitmodules'), 'utf8');
    for (const match of gitmodules.matchAll(/^\s*path\s*=\s*(.+?)\s*$/gmu)) {
      const manifest = `${match[1]}/package.json`;
      if (existsSync(path.join(repoRoot, manifest))) manifests.push(manifest);
    }
  }
  const workspaceNames = new Set();
  const parsedManifests = [];
  for (const file of manifests) {
    const manifest = JSON.parse(await readFile(path.join(repoRoot, file), 'utf8'));
    parsedManifests.push({ file, manifest });
    if (typeof manifest.name === 'string') workspaceNames.add(manifest.name);
  }

  for (const { file, manifest } of parsedManifests) {
    for (const field of dependencyFields) {
      for (const [name, version] of Object.entries(manifest[field] ?? {})) {
        if (name === '@lody/convex') {
          violations.push(`${file}: ${field}.${name} is a private workspace dependency`);
        }
        if (
          typeof version === 'string' &&
          version.startsWith('workspace:') &&
          !workspaceNames.has(name)
        ) {
          violations.push(
            `${file}: ${field}.${name}=${version} does not resolve in this repository`
          );
        }
      }
    }
    for (const scriptName of Object.keys(manifest.scripts ?? {})) {
      const clientBuild =
        (file === 'apps/mobile-capacitor/package.json' &&
          ['staging:ios', 'staging:android'].includes(scriptName)) ||
        (file === 'apps/electron/package.json' && scriptName === 'build:mac:staging');
      if (hostedScriptNamePattern.test(scriptName) && !clientBuild) {
        violations.push(`${file}: hosted deployment script ${scriptName} is not public`);
      }
    }
  }

  for (const file of files) {
    if (!sourceExtensions.has(path.extname(file))) continue;
    if (file === 'scripts/check-public-boundary.mjs') continue;
    const content = await readFile(path.join(repoRoot, file), 'utf8');
    if (/['"]@lody\/convex['"]/u.test(content)) {
      violations.push(`${file}: source imports private @lody/convex`);
    }
    if (/from\s+['"][^'"]*backend\//u.test(content)) {
      violations.push(`${file}: source imports a closed backend path`);
    }
  }

  for (const file of files) {
    if (!publishableTextExtensions.has(path.extname(file))) continue;
    if (file === 'scripts/check-public-boundary.mjs') continue;
    if (path.posix.basename(file) === 'CLAUDE.md') continue;
    const content = await readFile(path.join(repoRoot, file), 'utf8');
    if (internalPathPattern.test(content)) {
      violations.push(`${file}: publishable text contains an internal absolute path`);
    }
    // Native clients retain their public API default in one composition owner.
    // Do not exempt any other hosted preset, even within that file.
    const presetContent =
      file === 'apps/mobile/backend-config.mjs'
        ? content.replaceAll('https://convex.lody.ai', '')
        : content;
    if (hostedPresetPattern.test(presetContent)) {
      violations.push(`${file}: publishable text contains a hosted deployment preset`);
    }
    const artifactHostContent = isPublicInstallDocumentation(file)
      ? content.replaceAll(publicInstallerUrlPattern, '')
      : content;
    if (
      publicRuntimeArtifactHostPattern.test(artifactHostContent) &&
      !publicRuntimeArtifactHostAllowlist.has(file)
    ) {
      violations.push(`${file}: public runtime artifact host is outside its allowlisted owners`);
    }
  }

  for (const file of files) {
    if (!documentationExtensions.has(path.extname(file))) continue;
    if (path.posix.basename(file) === 'CLAUDE.md') continue;
    if (documentationBoundaryAllowlist.has(file)) continue;
    const content = await readFile(path.join(repoRoot, file), 'utf8');
    if (/@lody\/convex|backend\/(?:convex|server|do)|apps\/web|site\/docs/u.test(content)) {
      violations.push(`${file}: documentation references a closed implementation path`);
    }
    for (const match of content.matchAll(/\]\(([^)\s#?]+)(?:[?#][^)]*)?\)/gu)) {
      const target = match[1];
      if (/^(?:[a-z]+:|\/)/iu.test(target)) continue;
      const resolvedTarget = path.posix.normalize(
        path.posix.join(path.posix.dirname(file), target)
      );
      if (privateRecordPathPrefixes.some((prefix) => resolvedTarget.startsWith(prefix))) {
        violations.push(`${file}: link targets private record ${resolvedTarget}`);
      }
    }
  }

  const capturedFixtures = files.filter(
    (file) =>
      file.endsWith('.jsonl') &&
      (file.includes('/stories/fixtures/') || file.includes('/tests/fixtures/'))
  );
  for (const file of capturedFixtures) {
    violations.push(`${file}: captured transcript fixtures are not publishable`);
  }

  if (violations.length > 0) {
    console.error('Public repository boundary check failed:');
    for (const violation of violations) console.error(`  ${violation}`);
    process.exitCode = 1;
    return;
  }

  console.log(
    `Public repository boundary passed (${files.length} files, ${manifests.length} manifests).`
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
