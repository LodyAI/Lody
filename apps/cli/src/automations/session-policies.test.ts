import { describe, expect, it } from 'vitest';
import type { AgentConfigId, SessionMeta } from '@lody/shared';
import type { AutomationEvent, AutomationRule } from '@lody/shared/automations';
import {
  configureSessionPolicies,
  ensureBotCompactWhenIdleDefault,
  internalPolicy,
  isEligibleForDefaultBotCompact,
  sessionPolicySettings,
} from './policies/session';
import { projectCompactIdleInputConfig } from './compact-idle-boundary';
import { AutomationLedger } from './storage/ledger';
import { observeSessionTurnLegacy } from './sources/sessions-legacy';
import { recheckAdmission } from './actions/authorization';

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

function makeBotMeta(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 'bot-session-1' as SessionMeta['id'],
    machineId: 'machine' as SessionMeta['machineId'],
    createdAt: '2027-01-01T00:00:00.000Z',
    userId: 'owner-1',
    status: { type: 'idle' } as SessionMeta['status'],
    isArchived: false,
    title: 'Bot Chat',
    cliType: 'builtin',
    agentType: 'sorbet',
    bot: { version: 1 },
    ...overrides,
  };
}

describe('Bot default compactWhenIdle policy', () => {
  it('enables compactWhenIdle only for active non-collab Bot sessions', () => {
    expect(isEligibleForDefaultBotCompact(makeBotMeta())).toBe(true);
    expect(
      isEligibleForDefaultBotCompact(makeBotMeta({ bot: { version: 1, contextKind: 'channel' } }))
    ).toBe(true);
    expect(
      isEligibleForDefaultBotCompact(makeBotMeta({ bot: { version: 1, contextKind: 'trigger' } }))
    ).toBe(true);

    expect(isEligibleForDefaultBotCompact(makeBotMeta({ bot: undefined }))).toBe(false);
    expect(isEligibleForDefaultBotCompact(makeBotMeta({ isArchived: true }))).toBe(false);
    expect(isEligibleForDefaultBotCompact(makeBotMeta({ settledAt: 1_700_000_000_000 }))).toBe(
      false
    );
    expect(
      isEligibleForDefaultBotCompact(
        makeBotMeta({ bot: { version: 1, contextKind: 'collab_request' } })
      )
    ).toBe(false);
  });

  it('seeds matched defaults once and preserves an explicit user opt-out', () => {
    const ledger = new AutomationLedger({ kind: 'memory' }, 'workspace', 'machine');
    try {
      const meta = makeBotMeta();
      const seeded = ensureBotCompactWhenIdleDefault(ledger, meta, 10_000, {
        context: { used: 120_000, size: 200_000 },
        promptCache: {
          retention: 'short',
          ttlMs: 300_000,
          warm: true,
          compactedSince: false,
        },
      });
      expect(seeded).toBe(true);
      expect(sessionPolicySettings(ledger, meta.id)).toMatchObject({
        compactWhenIdle: {
          contextTokens: 160_000,
          cacheTtlMs: 300_000,
          leadTimeMs: 60_000,
        },
      });

      // Second call is a no-op even with different detection facts.
      expect(
        ensureBotCompactWhenIdleDefault(ledger, meta, 20_000, {
          context: { used: 120_000, size: 1_000_000 },
        })
      ).toBe(false);
      expect(sessionPolicySettings(ledger, meta.id)).toMatchObject({
        compactWhenIdle: { contextTokens: 160_000, cacheTtlMs: 300_000, leadTimeMs: 60_000 },
      });

      // Explicit opt-out persists across subsequent default checks.
      configureSessionPolicies(
        ledger,
        meta.id,
        meta.userId!,
        { compactWhenIdle: false },
        30_000,
        meta
      );
      expect(ensureBotCompactWhenIdleDefault(ledger, meta, 40_000)).toBe(false);
      expect(sessionPolicySettings(ledger, meta.id).compactWhenIdle).toBe(false);
    } finally {
      ledger.close();
    }
  });

  it('seeds compactWhenIdle on observeSessionTurnLegacy before publishing the finalized turn', async () => {
    const ledger = new AutomationLedger({ kind: 'memory' }, 'workspace', 'machine');
    try {
      const meta = makeBotMeta();
      const manager = {
        repo: {
          getDocMeta: async () => ({ meta }),
        },
      } as unknown as Parameters<typeof observeSessionTurnLegacy>[1];
      await observeSessionTurnLegacy(ledger, manager, {
        sessionId: meta.id,
        userId: meta.userId!,
        turnId: 'turn-1',
        assistantTurnId: 'assistant-1',
        outcome: 'completed',
        released: true,
        finalized: true,
        observedAt: 1_000_000,
        inputConfig: {},
        compactRuntime: {
          cliType: 'builtin',
          agentType: 'sorbet',
          agentConfigId: 'agent-1' as AgentConfigId,
        },
        inputPointers: { latestUserMsgId: 'turn-1', lastHandledUserMsgId: 'turn-1' },
        context: { used: 350_000, size: 1_000_000 },
        promptCache: {
          retention: 'short',
          ttlMs: 300_000,
          warm: true,
          expiresAtUnixMs: 1_300_000,
          compactedSince: false,
        },
      });
      expect(sessionPolicySettings(ledger, meta.id).compactWhenIdle).toEqual({
        contextTokens: 300_000,
        cacheTtlMs: 300_000,
        leadTimeMs: 60_000,
      });
      // Confirm the event matched the newly seeded rule in the same turn.
      const event = ledger.latestFinalizedTurn(meta.id);
      expect(event?.data.turnId).toBe('turn-1');
      const deliveries = ledger.deliveries();
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]?.rule.handler).toMatchObject({ kind: 'policy', policy: 'compact-idle' });
      expect(deliveries[0]?.event.data.turnId).toBe('turn-1');
    } finally {
      ledger.close();
    }
  });

  it('supersedes compact receipts once a Bot session is settled', async () => {
    const ledger = new AutomationLedger({ kind: 'memory' }, 'workspace', 'machine');
    try {
      const meta = makeBotMeta({ settledAt: 1_700_000_000_000 });
      configureSessionPolicies(
        ledger,
        meta.id,
        meta.userId!,
        { compactWhenIdle: { contextTokens: 300_000, cacheTtlMs: 300_000, leadTimeMs: 60_000 } },
        1_000_000,
        meta
      );
      const [rule] = ledger.rules();
      const verdict = await recheckAdmission(
        {
          ledger,
          lody: {} as never,
          manager: { repo: { getDocMeta: async () => ({ meta }) } } as never,
          authority: { canEdit: async () => 'yes' } as never,
          machineId: 'machine' as never,
          userId: meta.userId!,
          workspaceId: 'workspace',
          logger: { debug() {}, warn() {} } as never,
        },
        {
          id: 'receipt-1',
          rule,
          event: compactIdleDelivery({}).event,
          sessionId: meta.id,
          turnId: 'compact-turn-1',
          intent: {
            key: 'compact-1',
            action: {
              kind: 'session.compact',
              parameters: {
                sessionId: meta.id,
                idleTurnId: 'turn-1',
                expiresAt: Date.now() + 60_000,
              },
            },
          },
          state: 'pending',
          attempts: 0,
          createdAt: 1_000_000,
          updatedAt: 1_000_000,
        } as unknown as Parameters<typeof recheckAdmission>[1]
      );
      expect(verdict).toEqual({
        value: 'no',
        reason: 'guard:maintenance_session_settled',
        terminalState: 'superseded',
      });
    } finally {
      ledger.close();
    }
  });
});
