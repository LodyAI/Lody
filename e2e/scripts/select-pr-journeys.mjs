#!/usr/bin/env node
import { appendFileSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const FEATURE_NAME = /^[a-z0-9][a-z0-9-]*$/u;

export function parseRequestedFeatures(body) {
  const names = [];
  for (const line of String(body ?? '').split(/\r?\n/u)) {
    const match = /^\s*E2E\s*:\s*(.+)$/iu.exec(line);
    if (!match) continue;
    for (const raw of match[1].split(/[\s,]+/u)) {
      const name = raw
        .replace(/^`|`$/gu, '')
        .replace(/\.(?:feature|spec\.ts)$/u, '')
        .trim();
      if (name) names.push(name);
    }
  }
  return [...new Set(names)];
}

export function planJourneys({ mode, requested = [], features }) {
  if (!['smoke', 'targeted', 'full'].includes(mode)) throw new Error(`Unknown E2E mode: ${mode}`);
  const known = new Map(features.map((feature) => [feature.name, feature]));
  const unknown = requested.filter((name) => !FEATURE_NAME.test(name) || !known.has(name));
  if (unknown.length > 0) {
    throw new Error(
      `Unknown E2E feature(s): ${unknown.join(', ')}. Available: ${[...known.keys()].join(', ')}`
    );
  }
  const p0 = features.filter((feature) => feature.p0).map((feature) => feature.name);
  const selected =
    mode === 'full'
      ? features.map((feature) => feature.name)
      : mode === 'targeted'
        ? [...new Set([...requested, ...p0])]
        : p0;
  const paths = [...selected].sort().map((name) => known.get(name).path);
  return { paths, script: mode === 'smoke' ? 'smoke' : 'full' };
}

export function readFeatures(specDir) {
  return readdirSync(specDir)
    .filter((file) => file.endsWith('.spec.ts'))
    .map((file) => ({
      name: file.replace(/\.spec\.ts$/u, ''),
      path: `src/specs/${file}`,
      p0: /['"`]@P0['"`]/u.test(readFileSync(join(specDir, file), 'utf8')),
    }));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const env = process.env;
  const specDir = fileURLToPath(new URL('../src/specs', import.meta.url));
  const plan = planJourneys({
    mode: env.E2E_MODE,
    requested: parseRequestedFeatures(env.PR_BODY),
    features: readFeatures(specDir),
  });
  console.log(`Desktop E2E ${env.E2E_MODE} journeys:`);
  for (const path of plan.paths) console.log(`  - ${path}`);
  if (env.GITHUB_OUTPUT) {
    appendFileSync(
      env.GITHUB_OUTPUT,
      `paths=${plan.paths.join(',')}\nscript=${plan.script}\n`,
      'utf8'
    );
  }
}
