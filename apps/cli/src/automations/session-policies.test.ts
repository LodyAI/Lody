import { describe, expect, it } from 'vitest';
import type { AutomationEvent, AutomationRule } from '@lody/shared/automations';
import { internalPolicy } from './policies/session';

function compactIdleDelivery(data: Record<string, unknown>) {
  const rule = {
    id: 'rule-compact',
    selector: { types: ['session.turn.finalized'] },
    handler: {
      kind: 'policy',
      policy: 'compact-idle',
      options: { contextTokens: 300_000, cacheTtlMs: 600_000, leadTimeMs: 60_000 },
    },
    grants: {},
    enabled: true,
    budget: { maxActionsPerEvent: 1, maxInvocationsPerCorrelation: 10 },
    scope: { workspaceId: 'workspace', sessionId: 'session-a' },
    revision: 1,
    ownerUserId: 'user',
    ownerMachineId: 'machine',
    activationSequence: 0,
    createdAt: 1_000,
    updatedAt: 1_000,
  } as unknown as AutomationRule;
  const event = {
    id: 'event-1',
    source: 'session/session-a',
    type: 'session.turn.finalized',
    version: 1,
    subject: 'turn-1',
    observedAt: 1_000_000,
    scope: { workspaceId: 'workspace', sessionId: 'session-a' },
    data: {
      turnId: 'turn-1',
      outcome: 'completed',
      released: true,
      finalized: true,
      context: { size: 1_000_000, used: 400_000 },
      ...data,
    },
    provenance: 'callback',
    completeness: 'observed',
    depth: 0,
  } as unknown as AutomationEvent;
  return {
    id: 'delivery-1',
    rule,
    event,
    state: 'accepted' as const,
    updatedAt: 1_000_000,
  };
}

describe('compact-idle policy cache deadline', () => {
  it('schedules compaction from the configured TTL estimate without agent cache facts', () => {
    const [continuation] = internalPolicy(compactIdleDelivery({}));
    expect(continuation).toBeDefined();
    expect(continuation!.notBefore).toBe(1_000_000 + 600_000 - 60_000);
    const action = continuation!.action as {
      kind: 'session.compact';
      parameters: { expiresAt: number };
    };
    expect(action.parameters.expiresAt).toBe(1_000_000 + 600_000);
  });

  it('prefers the agent-reported cache expiry over the TTL estimate', () => {
    const [continuation] = internalPolicy(
      compactIdleDelivery({
        promptCache: {
          retention: 'short',
          ttlMs: 300_000,
          warm: true,
          lastSettledAtUnixMs: 1_050_000,
          expiresAtUnixMs: 1_350_000,
          compactedSince: false,
        },
      })
    );
    expect(continuation).toBeDefined();
    expect(continuation!.notBefore).toBe(1_350_000 - 60_000);
    const action = continuation!.action as {
      kind: 'session.compact';
      parameters: { expiresAt: number };
    };
    expect(action.parameters.expiresAt).toBe(1_350_000);
  });

  it('ignores malformed cache facts and falls back to the estimate', () => {
    for (const promptCache of [
      { warm: true, compactedSince: false },
      { expiresAtUnixMs: Number.NaN, warm: true, compactedSince: false },
      'not-an-object',
    ]) {
      const [continuation] = internalPolicy(compactIdleDelivery({ promptCache }));
      expect(continuation).toBeDefined();
      const action = continuation!.action as {
        kind: 'session.compact';
        parameters: { expiresAt: number };
      };
      expect(action.parameters.expiresAt).toBe(1_000_000 + 600_000);
    }
  });
});
