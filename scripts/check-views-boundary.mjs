#!/usr/bin/env node

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const viewsRoot = path.join(repoRoot, 'packages', 'views');

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.mjs', '.js', '.jsx']);
const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
];

const FORBIDDEN_PACKAGE_PATTERNS = [
  /^loro-/u,
  /^@loro-dev\//u,
  /^convex$/u,
  /^@convex-dev\//u,
  /^better-auth/u,
  /^@better-auth\//u,
  /^jotai(?:\/|-|$)/u,
  /^@lody\/(?:components|shared|platform|cloud-api|plugin-sdk|loro-streams-rpc|e2ee-[^/]+)$/u,
  /^@tanstack\/react-router/u,
  /^@capacitor\//u,
  /^posthog-js$/u,
  /^@posthog\//u,
  /^@sqlite\.org\//u,
];

const FORBIDDEN_IMPORT_PATTERNS = [
  {
    pattern: /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"]@\//gu,
    message: 'imports the app via `@/*` alias',
  },
  {
    pattern:
      /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"](?:loro-[^'"]*|@loro-dev\/[^'"]*|convex(?:\/[^'"]*)?|@convex-dev\/[^'"]*|better-auth(?:[^'"]*)?|@better-auth\/[^'"]*|jotai(?:[^'"]*)?|@lody\/(?:components|shared|platform|cloud-api|plugin-sdk|loro-streams-rpc|e2ee-[^/'"]+)(?:\/[^'"]*)?|@tanstack\/react-router(?:\/[^'"]*)?|@capacitor\/[^'"]*|posthog-js|@posthog\/[^'"]*|@sqlite\.org\/[^'"]*)['"]/gu,
    message: 'imports a forbidden app/runtime dependency',
  },
  {
    pattern: /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"][^'"]*locales\/[^'"]*\.json['"]/gu,
    message: 'bundles locales JSON directly inside @lody/views',
  },
  {
    pattern: /\belectronAPI\b|\b__LODY_ELECTRON__\b/gu,
    message: 'references Electron host globals',
  },
  {
    pattern: /\bi18next\.init\s*\(/gu,
    message: 'initializes global i18next inside @lody/views',
  },
];

function listSourceFiles(dir) {
  if (!existsSync(dir)) return [];
  const files = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (SOURCE_EXTENSIONS.has(path.extname(entry.name))) files.push(full);
    }
  };
  walk(dir);
  return files;
}

export function findViewsBoundaryViolations(pkgRoot = viewsRoot) {
  const violations = [];
  const manifestPath = path.join(pkgRoot, 'package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

  if (manifest.exports && '.' in manifest.exports) {
    violations.push('package.json exports must use explicit subpaths, never a root "." barrel');
  }

  for (const field of DEPENDENCY_FIELDS) {
    for (const depName of Object.keys(manifest[field] ?? {})) {
      if (FORBIDDEN_PACKAGE_PATTERNS.some((pattern) => pattern.test(depName))) {
        violations.push(`package.json ${field}.${depName} is forbidden in @lody/views`);
      }
    }
  }

  for (const file of listSourceFiles(path.join(pkgRoot, 'src'))) {
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, index) => {
      for (const rule of FORBIDDEN_IMPORT_PATTERNS) {
        rule.pattern.lastIndex = 0;
        if (rule.pattern.test(line)) {
          violations.push(`${path.relative(pkgRoot, file)}:${index + 1} ${rule.message}`);
        }
      }
    });
  }

  return violations;
}

function main() {
  const violations = findViewsBoundaryViolations(viewsRoot);
  if (violations.length > 0) {
    console.error('@lody/views boundary check failed:');
    for (const violation of violations) {
      console.error(`  ${violation}`);
    }
    process.exitCode = 1;
    return;
  }
  console.log('@lody/views boundary passed.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
