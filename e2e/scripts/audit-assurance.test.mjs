import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  buildAssuranceAudit,
  loadArchitectureModel,
  loadBaselinesFile,
  validateAssuranceModel,
} from './audit-assurance.mjs';
import { loadJourneyRegistry } from './journey-registry.mjs';

void describe('architecture-derived E2E assurance auditor', () => {
  void it('validates real architecture-model.json against registry, baselines, and repository files', () => {
    const model = loadArchitectureModel();
    const registry = loadJourneyRegistry();
    const baselinesFile = loadBaselinesFile();
    const errors = validateAssuranceModel({ model, registry, baselinesFile });
    assert.deepEqual(errors, []);
  });

  void it('rejects dangling stateOwner files, unknown journeyIds, and unknown baselines', () => {
    const registry = loadJourneyRegistry();
    const errors = validateAssuranceModel({
      model: {
        schemaVersion: 1,
        productScope: 'test',
        namespaces: [
          {
            id: 'broken-ns',
            title: 'Broken',
            disposition: 'covered-e2e',
            stateOwners: [{ store: 'bad', files: ['packages/does-not-exist.ts'] }],
            lifecycles: [],
            journeyIds: ['LODY-NOPE-999'],
            interactionIds: ['missing.interaction'],
          },
        ],
      },
      registry,
      baselinesFile: { schemaVersion: 1, baselines: [] },
    });
    assert.equal(errors.length, 3);
  });

  void it('aggregates interaction-perf.json artifacts and prioritizes missing architecture gaps', () => {
    const tmpArtifacts = mkdtempSync(join(tmpdir(), 'lody-assurance-audit-'));
    try {
      const scenarioDir = join(tmpArtifacts, 'lody-bot-002');
      mkdirSync(scenarioDir, { recursive: true });
      writeFileSync(
        join(scenarioDir, 'interaction-perf.json'),
        JSON.stringify({
          schemaVersion: 1,
          journeyId: 'LODY-BOT-002',
          recordedAt: '2027-01-02T00:00:00.000Z',
          samples: [
            {
              id: 'bot.deck.open-from-pill',
              journeyId: 'LODY-BOT-002',
              namespace: 'bot-inbox-deck',
              action: 'Open deck',
              observableResponse: 'Deck visible',
              totalMs: 240,
              immediateUiMs: 90,
              acpWireMs: 0,
              appAndSyncMs: 240,
              mcpCallCount: 0,
              longTaskDeltaCount: 0,
              longTaskDeltaMs: 0,
              baseline: {
                appSyncBudgetMs: 1200,
                totalBudgetMs: 1500,
                status: 'ok',
                attributionHint: 'within-budget',
              },
            },
          ],
        }),
        'utf8'
      );

      const audit = buildAssuranceAudit({
        model: loadArchitectureModel(),
        registry: loadJourneyRegistry(),
        baselinesFile: loadBaselinesFile(),
        artifactsDir: tmpArtifacts,
      });
      assert.ok(audit.namespaces.length >= 6);
      assert.equal(audit.perfSummary.observedSamples, 1);
      assert.equal(audit.perfSummary.regressions.length, 0);
      assert.ok(audit.missingJourneys.length >= 1);
    } finally {
      rmSync(tmpArtifacts, { recursive: true, force: true });
    }
  });
});
