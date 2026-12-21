import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  coverageMatchesRegistry,
  journeyTargets,
  loadJourneyRegistry,
} from './journey-registry.mjs';

const e2eRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const specDir = join(e2eRoot, 'src', 'specs');
const pageDir = join(e2eRoot, 'src', 'support', 'pages');
const specReadmePath = join(specDir, 'README.md');
const supportReadmePath = join(e2eRoot, 'src', 'support', 'README.md');
const coveragePath = join(e2eRoot, 'COVERAGE.md');

const failures = [];

function fail(message) {
  failures.push(message);
}

function filesIn(directory, suffix) {
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(suffix))
    .map((entry) => entry.name)
    .sort();
}

function assertIndexed(readmePath, filenames, label) {
  const readme = readFileSync(readmePath, 'utf8');
  for (const filename of filenames) {
    if (!readme.includes(`\`${filename}\``)) {
      fail(`${relative(e2eRoot, readmePath)} does not index ${label} ${filename}`);
    }
  }
}

function lineNumberAt(source, offset) {
  let line = 1;
  for (let index = 0; index < offset; index += 1) {
    if (source.charCodeAt(index) === 10) line += 1;
  }
  return line;
}

function parseSpecScenarios(source, uri) {
  const scenarios = [];
  const pattern =
    /\btest(?:\.(only|skip|fixme|fail|slow))?\s*\(\s*(['"`])((?:\\.|(?!\2)[\s\S])*?)\2\s*,\s*\{([\s\S]*?)\}\s*,/gu;
  for (const match of source.matchAll(pattern)) {
    const modifier = match[1];
    const line = lineNumberAt(source, match.index ?? 0);
    const name = match[3];
    if (modifier && modifier !== 'slow') {
      errors.push(
        `${uri}:${line}: forbidden test.${modifier}() modifier on active journey "${name}"`
      );
    }
    const optionsBlock = match[4] ?? '';
    const tagMatch = /\btag\s*:\s*(?:\[([^\]]*)\]|(['"`])([^'"`]+)\2)/u.exec(optionsBlock);
    const tags = [];
    if (tagMatch?.[1] !== undefined) {
      for (const literal of tagMatch[1].matchAll(/(['"`])([^'"`]+)\1/gu)) {
        tags.push(literal[2]);
      }
    } else if (tagMatch?.[3]) {
      tags.push(tagMatch[3]);
    }
    scenarios.push({ uri, line, name, tags });
  }
  return scenarios;
}

const specFiles = filesIn(specDir, '.spec.ts');
const scenarios = [];
for (const filename of specFiles) {
  const uri = `src/specs/${filename}`;
  const source = readFileSync(join(specDir, filename), 'utf8');
  const parsed = parseSpecScenarios(source, uri);
  if (parsed.length === 0) {
    fail(`${uri} defines no Playwright test(..., { tag: [...] }, ...) scenarios`);
  }
  scenarios.push(...parsed);
}

const stableIds = new Map();
const scenarioContracts = new Map();
let p0Count = 0;
let p1Count = 0;
for (const scenario of scenarios) {
  const { tags } = scenario;
  const location = `${scenario.uri}:${scenario.line}`;
  if (!tags.includes('@lody')) fail(`${location} ${scenario.name} is missing @lody`);
  if (!tags.includes('@essence')) fail(`${location} ${scenario.name} is missing @essence`);
  if (tags.includes('@wip')) fail(`${location} ${scenario.name} must not use @wip`);

  const priorities = tags.filter((tag) => tag === '@P0' || tag === '@P1');
  if (priorities.length !== 1) {
    fail(`${location} ${scenario.name} must have exactly one of @P0 or @P1`);
  }
  if (priorities[0] === '@P0') p0Count += 1;
  if (priorities[0] === '@P1') p1Count += 1;

  const runtimes = tags.filter((tag) =>
    ['@runtime-none', '@runtime-simulator', '@runtime-codex'].includes(tag)
  );
  if (runtimes.length !== 1) {
    fail(`${location} ${scenario.name} must have exactly one supported @runtime-* owner`);
  }

  const ids = tags.filter((tag) => /^@LODY-[A-Z0-9-]+-\d{3}$/u.test(tag));
  if (ids.length !== 1) {
    fail(`${location} ${scenario.name} must have exactly one stable @LODY-AREA-NNN id`);
    continue;
  }
  const id = ids[0];
  const previous = stableIds.get(id);
  if (previous) fail(`${location} duplicates ${id} already used by ${previous}`);
  stableIds.set(id, `${location} ${scenario.name}`);
  scenarioContracts.set(id.slice(1), {
    targets: tags
      .filter((tag) => tag.startsWith('@target-'))
      .map((tag) => tag.slice('@target-'.length))
      .sort(),
    feature: scenario.uri,
    priority: priorities[0]?.slice(1),
    runtime: runtimes[0]?.replace('@runtime-', ''),
  });
}

assertIndexed(specReadmePath, specFiles, 'spec');
assertIndexed(
  supportReadmePath,
  filesIn(pageDir, '.ts').map((name) => `pages/${name}`),
  'Page Object'
);

const expectedCount = `The active suite contains ${scenarios.length} scenario${scenarios.length === 1 ? '' : 's'}: ${p0Count} \`@P0\` smoke journey${p0Count === 1 ? '' : 's'} and ${p1Count} \`@P1\` deeper journey${p1Count === 1 ? '' : 's'}.`;
if (!readFileSync(specReadmePath, 'utf8').includes(expectedCount)) {
  fail(`src/specs/README.md must contain the current count sentence: ${expectedCount}`);
}

const registry = loadJourneyRegistry();
const repositoryRoot = resolve(e2eRoot, '..');
for (const journey of registry.journeys) {
  for (const ownerPath of journey.ownerPaths) {
    if (!existsSync(resolve(repositoryRoot, ownerPath))) {
      fail(`journeys/registry.json ${journey.id} owner path does not exist: ${ownerPath}`);
    }
  }
  for (const evidencePath of journey.evidence ?? []) {
    if (!existsSync(resolve(repositoryRoot, evidencePath))) {
      fail(`journeys/registry.json ${journey.id} evidence does not exist: ${evidencePath}`);
    }
  }
}
const activeJourneys = registry.journeys.filter((journey) => journey.state === 'active');
const activeIds = new Set(activeJourneys.map((journey) => journey.id));
for (const journey of activeJourneys) {
  const contract = scenarioContracts.get(journey.id);
  if (!contract) {
    fail(`journeys/registry.json marks ${journey.id} active but no scenario implements it`);
    continue;
  }
  if (contract.priority !== journey.priority) {
    fail(`${journey.id} uses @${contract.priority} but registry priority is ${journey.priority}`);
  }
  if (contract.runtime !== journey.runtime) {
    fail(
      `${journey.id} uses @runtime-${contract.runtime} but registry runtime is ${journey.runtime}`
    );
  }
  const registryTargets = [...journeyTargets(journey)].sort();
  const scenarioTargets = contract.targets.length > 0 ? contract.targets : ['oss-local'];
  if (scenarioTargets.join(',') !== registryTargets.join(',')) {
    fail(
      `${journey.id} uses targets ${scenarioTargets.join(', ')} but registry targets are ${registryTargets.join(', ')}`
    );
  }
  if (contract.feature !== journey.feature) {
    fail(`${journey.id} is in ${contract.feature} but registry feature is ${journey.feature}`);
  }
}
for (const stableId of scenarioContracts.keys()) {
  if (!activeIds.has(stableId)) {
    fail(`${stableId} has an executable scenario but is not active in journeys/registry.json`);
  }
}

const coverage = readFileSync(coveragePath, 'utf8');
if (!coverageMatchesRegistry(coverage, registry)) {
  fail('COVERAGE.md is stale; run `pnpm --filter @lody/e2e journey:coverage`');
}

for (const markdownPath of [coveragePath, specReadmePath, supportReadmePath]) {
  const markdown = readFileSync(markdownPath, 'utf8');
  for (const match of markdown.matchAll(/\[[^\]]+\]\(([^)]+)\)/gu)) {
    const target = match[1].split('#')[0];
    if (!target || /^https?:/u.test(target)) continue;
    if (!existsSync(resolve(dirname(markdownPath), target))) {
      fail(`${relative(e2eRoot, markdownPath)} links to missing path ${target}`);
    }
  }
}

if (failures.length > 0) {
  console.error(`E2E suite contract failed with ${failures.length} issue(s):`);
  for (const failure of failures) console.error(`- ${failure}`);
  process.exitCode = 1;
} else {
  console.log(
    `E2E suite contract passed: ${scenarios.length} scenarios (${p0Count} P0, ${p1Count} P1), ${stableIds.size} unique IDs.`
  );
}
