import {
  CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
  type ACPSessionId,
  type AgentConfigId,
  type SessionHistory,
} from '@lody/shared';
import { describe, expect, it } from 'vitest';
import {
  isLatestAssistantForkBlockedByAgentSwitch,
  resolveInFlightTurnAgentConfigId,
  type ConversationView,
  type TurnIndexRow,
} from '../src/lib/conversation-view';
import {
  resolveRunConfigAgentLock,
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
  it('derives the effective base agentConfigId in causal order: pendingSend > mq > inFlightHistory > session', () => {
    const metaId = 'cfg-meta' as AgentConfigId;
    const queuedId = 'cfg-queued' as AgentConfigId;
    const pausedId = 'cfg-paused' as AgentConfigId;
    const inFlightId = 'cfg-inflight' as AgentConfigId;
    const pendingSendId = 'cfg-pending-send' as AgentConfigId;

    expect(
      resolveSessionSwitchBaseAgentConfigId({
        pendingSendAgentConfigId: pendingSendId,
        mq: [{ acpSessionConfig: { agentConfigId: queuedId } }],
        inFlightHistoryAgentConfigId: inFlightId,
        sessionAgentConfigId: metaId,
      })
    ).toBe(pendingSendId);
    expect(
      resolveSessionSwitchBaseAgentConfigId({
        mq: [
          { acpSessionConfig: { agentConfigId: '   ' } },
          { acpSessionConfig: { agentConfigId: queuedId } },
          { paused: true, acpSessionConfig: { agentConfigId: pausedId } },
          { acpSessionConfig: {} },
        ],
        inFlightHistoryAgentConfigId: inFlightId,
        sessionAgentConfigId: metaId,
      })
    ).toBe(queuedId);
    expect(
      resolveSessionSwitchBaseAgentConfigId({
        mq: [{ paused: true, acpSessionConfig: { agentConfigId: pausedId } }],
        inFlightHistoryAgentConfigId: inFlightId,
        sessionAgentConfigId: metaId,
      })
    ).toBe(inFlightId);
    expect(
      resolveSessionSwitchBaseAgentConfigId({
        mq: [],
        sessionAgentConfigId: metaId,
      })
    ).toBe(metaId);
  });

  it('resolves agentLocked and presetLocked consistently across lock modes and option counts', () => {
    expect(
      resolveRunConfigAgentLock({
        agentLockMode: 'unlocked',
        hasChangeHandler: true,
        optionCount: 2,
      })
    ).toEqual({ agentLocked: false, presetLocked: false });
    expect(
      resolveRunConfigAgentLock({
        agentLockMode: 'switch-only',
        hasChangeHandler: true,
        optionCount: 0,
      })
    ).toEqual({ agentLocked: true, presetLocked: true });
    expect(
      resolveRunConfigAgentLock({
        agentLockMode: 'switch-only',
        hasChangeHandler: true,
        optionCount: 2,
      })
    ).toEqual({ agentLocked: false, presetLocked: true });
    expect(
      resolveRunConfigAgentLock({
        agentLockMode: 'locked',
        hasChangeHandler: true,
        optionCount: 2,
      })
    ).toEqual({ agentLocked: true, presetLocked: true });
  });

  it('resolves in-flight switch agentConfigId only while the latest user turn awaits dispatch or execution', () => {
    const switchTargetId = 'cfg-claude' as AgentConfigId;
    const baseRow: TurnIndexRow = {
      id: 'u-2',
      role: 'user',
      timestamp: '2026-10-01T00:00:03Z',
      status: 'processing',
      inputConfig: { agentConfigId: switchTargetId, cliType: 'builtin', agentType: 'claude' },
    };

    expect(resolveInFlightTurnAgentConfigId(makeIndexView([baseRow]))).toBe(switchTargetId);
    expect(
      resolveInFlightTurnAgentConfigId(makeIndexView([{ ...baseRow, status: 'handled' }]))
    ).toBeUndefined();
    expect(
      resolveInFlightTurnAgentConfigId(makeIndexView([{ ...baseRow, status: 'pending' }]), {
        lastMissingHistoryUserMsgId: 'u-2',
      })
    ).toBeUndefined();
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

    expect(
      resolveTurnInputAgentSwitchFields({
        session,
        isSwitchingAgent: false,
        effectiveAgentConfigId: codexId,
        effectiveCliType: 'builtin',
        effectiveAgentType: 'codex',
        machine: { protocolCapabilities: {} },
      })
    ).toEqual({
      fields: { cliType: 'builtin', agentType: 'codex', resume: 'acp-codex-1' },
      switchesCommittedAgent: false,
    });

    expect(
      resolveTurnInputAgentSwitchFields({
        session,
        isSwitchingAgent: true,
        effectiveAgentConfigId: claudeId,
        effectiveCliType: 'builtin',
        effectiveAgentType: 'claude',
        machine: { protocolCapabilities: CURRENT_MACHINE_PROTOCOL_CAPABILITIES },
      })
    ).toEqual({
      fields: { agentConfigId: claudeId, cliType: 'builtin', agentType: 'claude' },
      switchesCommittedAgent: true,
    });

    expect(
      resolveTurnInputAgentSwitchFields({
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
      })
    ).toEqual({
      fields: {
        agentConfigId: codexId,
        cliType: 'builtin',
        agentType: 'codex',
        resume: 'acp-codex-1',
      },
      switchesCommittedAgent: false,
    });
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
