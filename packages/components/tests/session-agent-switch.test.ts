import {
  CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
  type ACPSessionId,
  type AgentConfigId,
  type SessionHistory,
  type SessionId,
} from '@lody/shared';
import { describe, expect, it } from 'vitest';
import {
  isLatestAssistantForkBlockedByAgentSwitch,
  resolveInFlightTurnAgentConfigId,
  type ConversationView,
  type TurnIndexRow,
} from '../src/lib/conversation-view';
import {
  doConversationPreferencesMatchAgent,
  reconcilePendingAgentSwitchOnSendSettled,
  resolveSessionSwitchBaseAgentConfigId,
  resolveTurnInputAgentSwitchFields,
} from '../src/lib/session-agent-switch';

function makeIndexView(
  rows: TurnIndexRow[],
  hydratedTurns: Partial<Record<string, SessionHistory>> = {}
): Pick<ConversationView, 'turnCount' | 'index' | 'turn' | 'indexOf' | 'loadedFrom'> {
  return {
    loadedFrom: 0,
    turnCount: rows.length,
    index: (i) => rows[i],
    turn: (i) => {
      const row = rows[i];
      return row ? hydratedTurns[row.id] : undefined;
    },
    indexOf: (id) => rows.findIndex((row) => row.id === id),
  };
}

describe('session-agent-switch frontend logic', () => {
  it('derives the effective base agentConfigId across active queue items, in-flight turns, and session meta', () => {
    const metaId = 'cfg-meta' as AgentConfigId;
    const queuedId = 'cfg-queued' as AgentConfigId;
    const pausedId = 'cfg-paused' as AgentConfigId;
    const inFlightId = 'cfg-inflight' as AgentConfigId;

    expect(
      resolveSessionSwitchBaseAgentConfigId(
        [
          { acpSessionConfig: { agentConfigId: '   ' } },
          { acpSessionConfig: { agentConfigId: queuedId } },
          { paused: true, acpSessionConfig: { agentConfigId: pausedId } },
          { acpSessionConfig: {} },
        ],
        metaId,
        inFlightId
      )
    ).toBe(queuedId);
    expect(
      resolveSessionSwitchBaseAgentConfigId(
        [{ paused: true, acpSessionConfig: { agentConfigId: pausedId } }],
        metaId,
        inFlightId
      )
    ).toBe(inFlightId);
    expect(resolveSessionSwitchBaseAgentConfigId([], metaId, inFlightId)).toBe(inFlightId);
    expect(resolveSessionSwitchBaseAgentConfigId([], metaId)).toBe(metaId);
  });

  it('resolves in-flight switch agentConfigId only while the latest user turn awaits dispatch or execution', () => {
    const switchTargetId = 'cfg-claude' as AgentConfigId;

    expect(
      resolveInFlightTurnAgentConfigId(
        makeIndexView([
          {
            id: 'u-2',
            role: 'user',
            timestamp: '2026-10-01T00:00:03Z',
            status: 'processing',
            inputConfig: { agentConfigId: switchTargetId, cliType: 'builtin', agentType: 'claude' },
          },
        ])
      )
    ).toBe(switchTargetId);

    expect(
      resolveInFlightTurnAgentConfigId(
        makeIndexView([
          {
            id: 'u-2',
            role: 'user',
            timestamp: '2026-10-01T00:00:03Z',
            status: 'handled',
            inputConfig: { agentConfigId: switchTargetId, cliType: 'builtin', agentType: 'claude' },
          },
        ])
      )
    ).toBeUndefined();

    expect(
      resolveInFlightTurnAgentConfigId(
        makeIndexView([
          {
            id: 'u-2',
            role: 'user',
            timestamp: '2026-10-01T00:00:03Z',
            status: 'pending',
            inputConfig: { agentConfigId: switchTargetId, cliType: 'builtin', agentType: 'claude' },
          },
        ]),
        { lastMissingHistoryUserMsgId: 'u-2' }
      )
    ).toBeUndefined();
  });

  it('prevents cross-agent preference reuse while switching or when identity mismatches', () => {
    const codexId = 'cfg-codex' as AgentConfigId;
    const claudeId = 'cfg-claude' as AgentConfigId;

    expect(
      doConversationPreferencesMatchAgent({
        isSwitchingAgent: true,
        conversationConfig: {
          agentConfigId: claudeId,
          cliType: 'builtin',
          agentType: 'claude',
        },
        effectiveAgentConfigId: claudeId,
        effectiveCliType: 'builtin',
        effectiveAgentType: 'claude',
      })
    ).toBe(false);

    expect(
      doConversationPreferencesMatchAgent({
        isSwitchingAgent: false,
        conversationConfig: {
          agentConfigId: codexId,
          cliType: 'builtin',
          agentType: 'codex',
        },
        effectiveAgentConfigId: claudeId,
        effectiveCliType: 'builtin',
        effectiveAgentType: 'claude',
      })
    ).toBe(false);

    expect(
      doConversationPreferencesMatchAgent({
        isSwitchingAgent: false,
        conversationConfig: {
          agentConfigId: claudeId,
          cliType: 'builtin',
          agentType: 'claude',
        },
        effectiveAgentConfigId: claudeId,
        effectiveCliType: 'builtin',
        effectiveAgentType: 'claude',
      })
    ).toBe(true);
  });

  it('gates per-turn agentConfigId on machine capability and clears resume on switch', () => {
    const codexId = 'cfg-codex' as AgentConfigId;
    const claudeId = 'cfg-claude' as AgentConfigId;
    const session = {
      agentConfigId: codexId,
      cliType: 'builtin' as const,
      agentType: 'codex',
      acpSessionId: 'acp-codex-1' as ACPSessionId,
    };

    const legacyFields = resolveTurnInputAgentSwitchFields({
      session,
      isSwitchingAgent: false,
      effectiveAgentConfigId: codexId,
      effectiveCliType: 'builtin',
      effectiveAgentType: 'codex',
      machine: { protocolCapabilities: {} },
    });
    expect(legacyFields).toEqual({
      cliType: 'builtin',
      agentType: 'codex',
      resume: 'acp-codex-1',
      isTurnSwitchingMeta: false,
      includeAgentConfigId: false,
    });

    const switchFields = resolveTurnInputAgentSwitchFields({
      session,
      isSwitchingAgent: true,
      effectiveAgentConfigId: claudeId,
      effectiveCliType: 'builtin',
      effectiveAgentType: 'claude',
      machine: { protocolCapabilities: CURRENT_MACHINE_PROTOCOL_CAPABILITIES },
    });
    expect(switchFields).toEqual({
      agentConfigId: claudeId,
      cliType: 'builtin',
      agentType: 'claude',
      isTurnSwitchingMeta: true,
      includeAgentConfigId: true,
    });

    const pinnedRetrySupported = resolveTurnInputAgentSwitchFields({
      session,
      isSwitchingAgent: true,
      effectiveAgentConfigId: claudeId,
      effectiveCliType: 'builtin',
      effectiveAgentType: 'claude',
      machine: { protocolCapabilities: CURRENT_MACHINE_PROTOCOL_CAPABILITIES },
      agentConfigOverride: {
        agentConfigId: codexId,
        cliType: 'builtin',
        agentType: 'codex',
        resume: 'acp-codex-1' as ACPSessionId,
      },
    });
    expect(pinnedRetrySupported).toEqual({
      agentConfigId: codexId,
      cliType: 'builtin',
      agentType: 'codex',
      resume: 'acp-codex-1',
      isTurnSwitchingMeta: false,
      includeAgentConfigId: true,
    });

    const pinnedRetryLegacy = resolveTurnInputAgentSwitchFields({
      session,
      isSwitchingAgent: false,
      effectiveAgentConfigId: codexId,
      effectiveCliType: 'builtin',
      effectiveAgentType: 'codex',
      machine: { protocolCapabilities: {} },
      agentConfigOverride: {
        agentConfigId: codexId,
        cliType: 'builtin',
        agentType: 'codex',
        resume: 'acp-codex-1' as ACPSessionId,
      },
    });
    expect(pinnedRetryLegacy).toEqual({
      cliType: 'builtin',
      agentType: 'codex',
      resume: 'acp-codex-1',
      isTurnSwitchingMeta: false,
      includeAgentConfigId: false,
    });
  });

  it('clears pending switch state only for the settled session and revision', () => {
    const sessionA = 'session-a' as SessionId;
    const sessionB = 'session-b' as SessionId;
    const claudeId = 'cfg-claude' as AgentConfigId;
    const staged = {
      sessionId: sessionA,
      targetAgentConfigId: claudeId,
      revision: 3,
    };

    expect(reconcilePendingAgentSwitchOnSendSettled(staged, sessionA, null)).toBe(staged);
    expect(reconcilePendingAgentSwitchOnSendSettled(staged, sessionA, 2)).toBe(staged);
    expect(reconcilePendingAgentSwitchOnSendSettled(staged, sessionB, 3)).toBe(staged);
    expect(reconcilePendingAgentSwitchOnSendSettled(staged, sessionA, 3)).toBeNull();
  });

  it('blocks latest assistant fork across both hydrated and unhydrated agent-switched rows', () => {
    const baseRows: TurnIndexRow[] = [
      { id: 'u-1', role: 'user', timestamp: '2026-10-01T00:00:00Z' },
      {
        id: 'a-1',
        role: 'assistant',
        timestamp: '2026-10-01T00:00:01Z',
        finished: true,
        itemCount: 1,
      },
    ];

    expect(isLatestAssistantForkBlockedByAgentSwitch(makeIndexView(baseRows))).toBe(false);

    const unhydratedSwitchRows: TurnIndexRow[] = [
      ...baseRows,
      { id: 'agent-switched:u-2', role: 'system', timestamp: '2026-10-01T00:00:02Z' },
      { id: 'u-2', role: 'user', timestamp: '2026-10-01T00:00:03Z' },
    ];
    expect(isLatestAssistantForkBlockedByAgentSwitch(makeIndexView(unhydratedSwitchRows))).toBe(true);

    const hydratedNoticeView = makeIndexView(
      [
        ...baseRows,
        { id: 'legacy-notice-1', role: 'system', timestamp: '2026-10-01T00:00:02Z' },
        { id: 'u-2', role: 'user', timestamp: '2026-10-01T00:00:03Z' },
      ],
      {
        'legacy-notice-1': {
          id: 'legacy-notice-1',
          role: 'system',
          timestamp: '2026-10-01T00:00:02Z',
          fileDiff: [],
          items: [
            {
              type: 'system_notice',
              name: 'agent_switched',
              meta: { toCliType: 'builtin', toAgentType: 'claude' },
            },
          ],
        },
      }
    );
    expect(isLatestAssistantForkBlockedByAgentSwitch(hydratedNoticeView)).toBe(true);

    const postSwitchCompletedRows: TurnIndexRow[] = [
      ...unhydratedSwitchRows,
      {
        id: 'a-2',
        role: 'assistant',
        timestamp: '2026-10-01T00:00:04Z',
        finished: true,
        itemCount: 1,
      },
    ];
    expect(isLatestAssistantForkBlockedByAgentSwitch(makeIndexView(postSwitchCompletedRows))).toBe(
      false
    );
  });
});
