import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadJourneyRegistry, scoreJourney } from './journey-registry.mjs';

const e2eRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(e2eRoot, '..');
const defaultModelPath = join(e2eRoot, 'journeys', 'architecture-model.json');
const defaultBaselinesPath = join(e2eRoot, 'journeys', 'interaction-baselines.json');
const defaultArtifactsDir = join(e2eRoot, 'artifacts', 'scenarios');

export function loadArchitectureModel(modelPath = defaultModelPath) {
  return JSON.parse(readFileSync(modelPath, 'utf8'));
}

export function loadBaselinesFile(baselinesPath = defaultBaselinesPath) {
  return JSON.parse(readFileSync(baselinesPath, 'utf8'));
}

export function validateAssuranceModel({ model, registry, baselinesFile, rootDir = repoRoot }) {
  const errors = [];
  if (model.schemaVersion !== 1) {
    errors.push(`architecture-model.json schemaVersion must be 1, got ${model.schemaVersion}`);
  }
  const journeyMap = new Map(registry.journeys.map((j) => [j.id, j]));
  const baselineMap = new Map((baselinesFile.baselines ?? []).map((b) => [b.id, b]));
  const seenNamespaces = new Set();

  for (const ns of model.namespaces ?? []) {
    if (!ns.id || seenNamespaces.has(ns.id)) {
      errors.push(`Duplicate or missing namespace id: ${ns.id}`);
    }
    seenNamespaces.add(ns.id);
    if (!['covered-e2e', 'layered-with-gap', 'vitest-only'].includes(ns.disposition)) {
      errors.push(`Namespace ${ns.id} has invalid disposition: ${ns.disposition}`);
    }
    for (const owner of ns.stateOwners ?? []) {
      for (const relPath of owner.files ?? []) {
        if (!existsSync(resolve(rootDir, relPath))) {
          errors.push(`Namespace ${ns.id} stateOwner file does not exist: ${relPath}`);
        }
      }
    }
    for (const journeyId of ns.journeyIds ?? []) {
      if (!journeyMap.has(journeyId)) {
        errors.push(`Namespace ${ns.id} references unknown journeyId: ${journeyId}`);
      }
    }
    for (const interactionId of ns.interactionIds ?? []) {
      if (!baselineMap.has(interactionId)) {
        errors.push(`Namespace ${ns.id} references unknown interaction baseline: ${interactionId}`);
      }
    }
  }

  for (const baseline of baselinesFile.baselines ?? []) {
    if (!seenNamespaces.has(baseline.namespace)) {
      errors.push(
        `interaction-baselines.json entry ${baseline.id} references unknown namespace: ${baseline.namespace}`
      );
    }
    if (
      typeof baseline.appSyncBudgetMs !== 'number' ||
      baseline.appSyncBudgetMs <= 0 ||
      typeof baseline.totalBudgetMs !== 'number' ||
      baseline.totalBudgetMs < baseline.appSyncBudgetMs
    ) {
      errors.push(`interaction-baselines.json entry ${baseline.id} has invalid latency budgets`);
    }
  }

  return errors;
}

export function buildAssuranceAudit({
  model,
  registry,
  baselinesFile,
  artifactsDir = defaultArtifactsDir,
}) {
  const journeyMap = new Map(registry.journeys.map((j) => [j.id, j]));

  const namespaces = (model.namespaces ?? []).map((ns) => {
    const linkedJourneys = (ns.journeyIds ?? []).map((id) => journeyMap.get(id)).filter(Boolean);
    const active = linkedJourneys.filter((j) => j.state === 'active').map((j) => j.id);
    const backlog = linkedJourneys
      .filter((j) => j.state === 'backlog')
      .map((j) => ({
        id: j.id,
        title: j.title,
        score: scoreJourney(j, registry.scoring).score,
        blockedReason: j.blockedReason,
      }));
    const transitions = (ns.lifecycles ?? []).flatMap((lc) => lc.transitions ?? []);
    const e2eTransitions = transitions.filter((t) =>
      (t.layers ?? []).includes('playwright-electron')
    ).length;
    const vitestTransitions = transitions.filter((t) => (t.layers ?? []).includes('vitest')).length;
    return {
      id: ns.id,
      title: ns.title,
      disposition: ns.disposition,
      activeJourneys: active,
      missingJourneys: backlog,
      transitionCounts: {
        total: transitions.length,
        playwrightElectron: e2eTransitions,
        vitest: vitestTransitions,
      },
      authoredInteractions: (ns.interactionIds ?? []).length,
    };
  });

  const missingJourneys = namespaces
    .flatMap((ns) => ns.missingJourneys.map((gap) => ({ namespace: ns.id, ...gap })))
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));

  const perfSamples = [];
  if (existsSync(artifactsDir)) {
    for (const entry of readdirSync(artifactsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const perfPath = join(artifactsDir, entry.name, 'interaction-perf.json');
      if (!existsSync(perfPath)) continue;
      try {
        const parsed = JSON.parse(readFileSync(perfPath, 'utf8'));
        for (const sample of parsed.samples ?? []) {
          perfSamples.push(sample);
        }
      } catch {
        // Ignore malformed local scratch artifact.
      }
    }
  }

  const perfSummary = {
    authoredBaselines: (baselinesFile.baselines ?? []).length,
    observedSamples: perfSamples.length,
    regressions: perfSamples.filter((s) => s.baseline?.status === 'regression'),
    warnings: perfSamples.filter((s) => s.baseline?.status === 'warning'),
  };

  return {
    productScope: model.productScope,
    namespaces,
    missingJourneys,
    perfSummary,
    perfSamples,
  };
}

function main() {
  const args = new Set(process.argv.slice(2));
  const checkOnly = args.has('--check');
  const jsonOutput = args.has('--json');

  const model = loadArchitectureModel();
  const registry = loadJourneyRegistry();
  const baselinesFile = loadBaselinesFile();

  const errors = validateAssuranceModel({ model, registry, baselinesFile });
  if (errors.length > 0) {
    console.error(`Assurance model validation failed with ${errors.length} issue(s):`);
    for (const err of errors) console.error(`- ${err}`);
    process.exitCode = 1;
    return;
  }

  const audit = buildAssuranceAudit({ model, registry, baselinesFile });
  if (checkOnly) {
    console.log(
      `Assurance model contract passed: ${audit.namespaces.length} namespaces, ${audit.perfSummary.authoredBaselines} authored interaction baselines, ${audit.missingJourneys.length} tracked architecture gap(s).`
    );
    return;
  }

  if (jsonOutput) {
    console.log(JSON.stringify(audit, null, 2));
    return;
  }

  console.log(`\n=== Architecture-Derived E2E Assurance Audit (${audit.productScope}) ===\n`);
  console.log('1. Namespace Disposition & Lifecycle Fusion:');
  for (const ns of audit.namespaces) {
    console.log(
      `  - ${ns.id} [${ns.disposition}] | active=${ns.activeJourneys.join(', ') || 'none'} | transitions=${ns.transitionCounts.total} (E2E=${ns.transitionCounts.playwrightElectron}, Vitest=${ns.transitionCounts.vitest}) | perf-boundaries=${ns.authoredInteractions}`
    );
  }
  console.log('\n2. Risk-Prioritized Missing Journeys:');
  if (audit.missingJourneys.length === 0) {
    console.log('  (none)');
  } else {
    for (const gap of audit.missingJourneys) {
      console.log(
        `  - ${gap.id} (score=${gap.score}, ns=${gap.namespace}): ${gap.title}${gap.blockedReason ? ` [blocked: ${gap.blockedReason}]` : ''}`
      );
    }
  }
  console.log(
    `\n3. Interaction Performance Observability (baselines=${audit.perfSummary.authoredBaselines}, observed=${audit.perfSummary.observedSamples}, warnings=${audit.perfSummary.warnings.length}, regressions=${audit.perfSummary.regressions.length}):`
  );
  for (const sample of audit.perfSamples) {
    const status = sample.baseline?.status ?? 'unbaselined';
    const hint = sample.baseline?.attributionHint ?? 'n/a';
    console.log(
      `  - [${status}] ${sample.id} (${sample.journeyId}): total=${sample.totalMs}ms (appSync=${sample.appAndSyncMs}ms, acpWire=${sample.acpWireMs}ms, immediate=${sample.immediateUiMs ?? '-'}ms, longTasks=${sample.longTaskDeltaCount}/${sample.longTaskDeltaMs}ms) -> ${hint}`
    );
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
