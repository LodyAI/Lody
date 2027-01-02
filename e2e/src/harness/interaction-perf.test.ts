import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computeAcpWireAttribution,
  evaluateInteractionBaseline,
  mergeTimeIntervals,
  type InteractionBaselineEntry,
} from './interaction-perf.js';
import type { AcpEvent } from './scripted-acp-server.js';

void describe('interaction-perf attribution and regression evaluation', () => {
  void it('merges overlapping ACP prompt intervals without double-counting', () => {
    assert.equal(
      mergeTimeIntervals([
        [100, 300],
        [200, 450],
        [500, 600],
      ]),
      450
    );

    const events: AcpEvent[] = [
      {
        at: '2027-01-01T00:00:01.000Z',
        pid: 1,
        variant: 'v',
        event: 'prompt-start',
        purpose: 'turn',
        sessionId: 's1',
      },
      {
        at: '2027-01-01T00:00:01.200Z',
        pid: 1,
        variant: 'v',
        event: 'mcp-call',
        sessionId: 's1',
        name: 'lody_bot_inbox',
      },
      {
        at: '2027-01-01T00:00:01.500Z',
        pid: 1,
        variant: 'v',
        event: 'prompt-end',
        purpose: 'turn',
        sessionId: 's1',
      },
      // Title prompt must be excluded from turn wire attribution.
      {
        at: '2027-01-01T00:00:01.600Z',
        pid: 1,
        variant: 'v',
        event: 'prompt-start',
        purpose: 'title',
        sessionId: 's2',
      },
      {
        at: '2027-01-01T00:00:01.900Z',
        pid: 1,
        variant: 'v',
        event: 'prompt-end',
        purpose: 'title',
        sessionId: 's2',
      },
    ];

    const startMs = Date.parse('2027-01-01T00:00:00.800Z');
    const endMs = Date.parse('2027-01-01T00:00:02.000Z');
    const attr = computeAcpWireAttribution(events, startMs, endMs);
    assert.equal(attr.acpWireMs, 500);
    assert.equal(attr.mcpCallCount, 1);
  });

  void it('classifies ok, warning, regression and pinpoints latency cause', () => {
    const baseline: InteractionBaselineEntry = {
      id: 'bot.deck.settle-card',
      namespace: 'bot-inbox-deck',
      action: 'Click primary action in BotNeedsYouDeck',
      observableResponse: 'Card settles in :bi Flock and deck advances or collapses',
      immediateFeedbackBudgetMs: 300,
      appSyncBudgetMs: 2500,
      totalBudgetMs: 4000,
      regressionMultiplier: 1.5,
    };

    const ok = evaluateInteractionBaseline(
      { totalMs: 900, immediateUiMs: 80, acpWireMs: 200, appAndSyncMs: 700, longTaskDeltaMs: 0 },
      baseline
    );
    assert.equal(ok?.status, 'ok');
    assert.equal(ok?.attributionHint, 'within-budget');

    const immediateStall = evaluateInteractionBaseline(
      {
        totalMs: 1200,
        immediateUiMs: 520,
        acpWireMs: 100,
        appAndSyncMs: 1100,
        longTaskDeltaMs: 200,
      },
      baseline
    );
    assert.equal(immediateStall?.status, 'regression');
    assert.equal(immediateStall?.attributionHint, 'immediate-ui-stall');

    const longTaskRegression = evaluateInteractionBaseline(
      {
        totalMs: 4500,
        immediateUiMs: 90,
        acpWireMs: 200,
        appAndSyncMs: 4300,
        longTaskDeltaMs: 2100,
      },
      baseline
    );
    assert.equal(longTaskRegression?.status, 'regression');
    assert.equal(longTaskRegression?.attributionHint, 'renderer-long-task');

    const syncWarning = evaluateInteractionBaseline(
      { totalMs: 3200, immediateUiMs: 60, acpWireMs: 300, appAndSyncMs: 2900, longTaskDeltaMs: 40 },
      baseline
    );
    assert.equal(syncWarning?.status, 'warning');
    assert.equal(syncWarning?.attributionHint, 'app-ipc-or-flock-sync');
  });
});
