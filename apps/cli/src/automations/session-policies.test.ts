import { describe, expect, it } from 'vitest';
import type { AutomationEvent, AutomationRule } from '@lody/shared/automations';
import { internalPolicy } from './policies/session';
import { projectCompactIdleInputConfig } from './compact-idle-boundary';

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
      idleBoundary: {
        version: 1,
        assistantTurnId: 'assistant-1',
        inputConfig: {},
        runtime: { cliType: 'builtin', agentType: 'codex', agentConfigId: 'agent-1' },
        inputPointers: {
          latestUserMsgId: 'turn-1',
          lastHandledUserMsgId: 'turn-1',
        },
      },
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
  it('does not create a new compact receipt without a versioned source boundary', () => {
    expect(internalPolicy(compactIdleDelivery({ idleBoundary: undefined }))).toEqual([]);
  });

  it('creates a compact receipt for an inbox turn with an older user pointer boundary', () => {
    const [continuation] = internalPolicy(
      compactIdleDelivery({
        turnId: 'inbox:completion:1',
        idleBoundary: {
          version: 1,
          assistantTurnId: 'assistant-1',
          inputConfig: {},
          runtime: { cliType: 'builtin', agentType: 'codex', agentConfigId: 'agent-1' },
          inputPointers: {
            latestUserMsgId: 'user-turn-1',
            lastHandledUserMsgId: 'user-turn-1',
          },
        },
      })
    );
    expect(continuation?.action).toMatchObject({
      kind: 'session.compact',
      parameters: {
        idleTurnId: 'inbox:completion:1',
        idleBoundary: {
          assistantTurnId: 'assistant-1',
          inputPointers: {
            latestUserMsgId: 'user-turn-1',
            lastHandledUserMsgId: 'user-turn-1',
          },
        },
      },
    });
  });

  it('rejects invalid allowed fields while excluding prompt and provenance fields', () => {
    expect(projectCompactIdleInputConfig({ mcpServerIds: [123] } as never)).toBeUndefined();
    expect(
      projectCompactIdleInputConfig({
        prompt: 'private',
        inputBlocks: [{ type: 'text', text: 'private' }],
        resume: 'native' as never,
        chainDepth: 9,
        _lodyStandaloneCreate: true,
        modelId: 'model-1',
      })
    ).toEqual({ modelId: 'model-1' });
  });

  it('drops a role snapshot that does not match the frozen role identity', () => {
    expect(
      projectCompactIdleInputConfig({
        agentRoleId: 'role-1' as never,
        agentRoleRevision: 2,
        agentRoleSnapshot: { id: 'role-2', revision: 2, name: 'Other', emoji: '' },
      })
    ).toEqual({ agentRoleId: 'role-1', agentRoleRevision: 2 });
  });

  it('normalizes legal selections without accepting malformed allowed fields', () => {
    expect(
      projectCompactIdleInputConfig({
        modelId: ' model ',
        modeId: ' mode ',
        agentRoleId: '   ' as never,
        mcpServerIds: [' server ', 'server', ''] as never,
        configOptionValues: { $cid: 'container', fast: false },
      })
    ).toEqual({
      modelId: 'model',
      modeId: 'mode',
      agentRoleId: undefined,
      mcpServerIds: ['server'],
      configOptionValues: { fast: false },
    });
    expect(
      projectCompactIdleInputConfig({ configOptionValues: { fast: 7 } } as never)
    ).toBeUndefined();
    expect(projectCompactIdleInputConfig({ agentRoleId: null, mcpServerIds: [] })).toEqual({
      agentRoleId: null,
      mcpServerIds: [],
    });
  });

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
