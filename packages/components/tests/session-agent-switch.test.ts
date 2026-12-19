/** @vitest-environment jsdom */

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import {
  CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
  getAgentConfigRoomId,
  getMachineRoomId,
  machineFlockKeys,
  projectMachineAgentRow,
  serializeMachineFlockKey,
  type ACPSessionId,
  type AgentConfigId,
  type AgentConfigMeta,
  type MachineFlockRowMap,
  type MachineId,
  type MachineMeta,
  type SessionHistory,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { agentConfigMetaCacheAtom, machineMetaCacheAtom } from '../src/atoms/doc-meta';
import { setMachineFlockRowsForMachineAtom } from '../src/atoms/machine-flock';
import { runtimeAtom } from '../src/atoms/runtime';
import { currentWorkspaceIdAtom } from '../src/atoms/workspace-context';
import { buildAcpSelectorOptions } from '../src/components/shared/acp-selector-options';
import { useSessionAgentSwitch } from '../src/hooks/use-session-agent-switch';
import {
  EMPTY_ACP_SESSION_USER_CONFIG_EDITS,
  resolveAcpSessionConfigSelection,
} from '../src/lib/acp-session-config-selection';
import { agentDefaultsCache } from '../src/lib/local-storage-cache';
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
    expect(isLatestAssistantForkBlockedByAgentSwitch(makeIndexView(unhydratedSwitchRows))).toBe(
      true
    );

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

describe('useSessionAgentSwitch hook', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    localStorage.clear();
  });

  it('compares AgentConfigMeta.id against baseAgentConfigId on re-selection, external commit, and legacy sessions', async () => {
    const machineId = 'machine-1' as MachineId;
    const codexId = 'cfg-codex' as AgentConfigId;
    const claudeId = 'cfg-claude' as AgentConfigId;
    const codexConfig: AgentConfigMeta = {
      id: codexId,
      name: 'Codex',
      machineId,
      cliType: 'builtin',
      agentType: 'codex',
      createdAt: '2026-10-01T00:00:00Z',
    };
    const claudeConfig: AgentConfigMeta = {
      id: claudeId,
      name: 'Claude',
      machineId,
      cliType: 'builtin',
      agentType: 'claude',
      createdAt: '2026-10-01T00:00:00Z',
    };
    const machineMeta: MachineMeta = {
      id: machineId,
      name: 'Dev Mac',
      cliVersion: '0.113.1',
      os: 'darwin',
      sessions: [],
      protocolCapabilities: CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
    };

    const store = createStore();
    store.set(machineMetaCacheAtom, { [getMachineRoomId(machineId)]: machineMeta });
    store.set(agentConfigMetaCacheAtom, {
      [getAgentConfigRoomId(codexId)]: codexConfig,
      [getAgentConfigRoomId(claudeId)]: claudeConfig,
    });

    type HookResult = ReturnType<typeof useSessionAgentSwitch>;
    let latest!: HookResult;
    let currentSession: Pick<
      SessionMeta,
      'id' | 'machineId' | 'agentConfigId' | 'cliType' | 'agentType' | 'acpSessionId' | 'isArchived'
    > = {
      id: 'sess-hook-1' as SessionId,
      machineId,
      agentConfigId: codexId,
      cliType: 'builtin',
      agentType: 'codex',
      acpSessionId: 'acp-codex-1' as ACPSessionId,
    };

    const runtimeConfig = {
      cliType: 'builtin' as const,
      agentType: 'codex',
      modelId: 'gpt-5',
      updatedAt: '2026-10-01T00:00:00Z',
    };
    const commands = [{ name: 'plan', description: 'Plan mode' }];

    function Consumer() {
      latest = useSessionAgentSwitch({
        session: currentSession,
        mq: [],
        hasPendingConfig: false,
        conversationConfig: {
          agentConfigId: codexId,
          cliType: 'builtin',
          agentType: 'codex',
          modelId: 'gpt-5',
        },
        sessionRuntimeConfig: runtimeConfig,
        sessionRuntimeAvailableCommands: commands,
        isEmptyConversation: false,
        isChildSession: false,
        hasRuntime: true,
        onUpdateEmptyChildAgent: () => {},
      });
      return null;
    }

    const renderConsumer = async () => {
      await act(async () => {
        root.render(createElement(Provider, { store }, createElement(Consumer)));
      });
    };

    await renderConsumer();

    // Re-selecting the active agent must not stage a bogus switch or drop resume.
    const initialMode = latest.resolveComposerAgent().mode;
    expect(initialMode.kind).toBe('switch-only');
    if (initialMode.kind !== 'switch-only') throw new Error('expected switch-only mode');

    await act(async () => {
      initialMode.onSelectAgent({
        agentId: codexId,
        cliType: 'builtin',
        agentType: 'codex',
      });
    });

    expect(latest.isSwitchingAgent).toBe(false);
    expect(latest.switchesCommittedAgent).toBe(false);
    expect(latest.preferences.modelId).toBe('gpt-5');
    expect(latest.runtimePreferences).toBe(runtimeConfig);
    expect(latest.sessionCommands).toBe(commands);
    expect(latest.prepareTurnSend().fields.resume).toBe('acp-codex-1');

    // Selecting a different agent stages the switch; re-selecting the active agent clears it.
    await act(async () => {
      initialMode.onSelectAgent({
        agentId: claudeId,
        cliType: 'builtin',
        agentType: 'claude',
      });
    });
    expect(latest.isSwitchingAgent).toBe(true);
    expect(latest.switchesCommittedAgent).toBe(true);
    expect(latest.preferences.modelId).toBeUndefined();
    expect(latest.runtimePreferences).toBeNull();
    expect(latest.sessionCommands).toBeUndefined();
    expect(latest.prepareTurnSend().fields).toEqual({
      agentConfigId: claudeId,
      cliType: 'builtin',
      agentType: 'claude',
    });

    const stagedMode = latest.resolveComposerAgent().mode;
    expect(stagedMode.kind).toBe('switch-only');
    if (stagedMode.kind !== 'switch-only') throw new Error('expected switch-only mode');
    expect(stagedMode.pendingSwitch?.toName).toBe('Claude');

    await act(async () => {
      stagedMode.onSelectAgent({
        agentId: codexId,
        cliType: 'builtin',
        agentType: 'codex',
      });
    });
    expect(latest.isSwitchingAgent).toBe(false);
    expect(latest.switchesCommittedAgent).toBe(false);
    expect(latest.prepareTurnSend().fields.resume).toBe('acp-codex-1');

    // When another client commits the staged target agent, pendingTargetConfig reconciles to null.
    await act(async () => {
      stagedMode.onSelectAgent({
        agentId: claudeId,
        cliType: 'builtin',
        agentType: 'claude',
      });
    });
    expect(latest.isSwitchingAgent).toBe(true);

    currentSession = {
      ...currentSession,
      agentConfigId: claudeId,
      cliType: 'builtin',
      agentType: 'claude',
      acpSessionId: 'acp-claude-2' as ACPSessionId,
    };
    await renderConsumer();
    expect(latest.isSwitchingAgent).toBe(false);
    expect(latest.switchesCommittedAgent).toBe(false);
    expect(latest.prepareTurnSend().fields.resume).toBe('acp-claude-2');

    // Legacy session without agentConfigId: selecting a concrete AgentConfigMeta with matching
    // cliType/agentType must still stage the config switch.
    currentSession = {
      id: 'sess-legacy-1' as SessionId,
      machineId,
      agentConfigId: undefined,
      cliType: 'builtin',
      agentType: 'codex',
      acpSessionId: 'acp-legacy-1' as ACPSessionId,
    };
    await renderConsumer();

    const legacyMode = latest.resolveComposerAgent().mode;
    expect(legacyMode.kind).toBe('switch-only');
    if (legacyMode.kind !== 'switch-only') throw new Error('expected switch-only mode');

    await act(async () => {
      legacyMode.onSelectAgent({
        agentId: codexId,
        cliType: 'builtin',
        agentType: 'codex',
      });
    });
    expect(latest.isSwitchingAgent).toBe(true);
    expect(latest.switchesCommittedAgent).toBe(true);
    expect(latest.prepareTurnSend().fields).toEqual({
      agentConfigId: codexId,
      cliType: 'builtin',
      agentType: 'codex',
    });
  });

  it('applies the target agent saved permission defaults on mid-session switch instead of falling back to Auto review, without carrying over source permissions', async () => {
    const machineId = 'machine-switch-defaults' as MachineId;
    const agyId = 'cfg-agy' as AgentConfigId;
    const codexId = 'cfg-codex' as AgentConfigId;
    const claudeId = 'cfg-claude' as AgentConfigId;
    const sorbetId = 'cfg-sorbet' as AgentConfigId;

    const agyConfig: AgentConfigMeta = {
      id: agyId,
      name: 'Antigravity',
      machineId,
      cliType: 'builtin',
      agentType: 'antigravity',
      createdAt: '2026-12-19T00:00:00Z',
    };
    const codexConfig: AgentConfigMeta = {
      id: codexId,
      name: 'Codex',
      machineId,
      cliType: 'builtin',
      agentType: 'codex',
      createdAt: '2026-12-19T00:00:00Z',
      sessionDefaults: {
        modeId: 'agent-full-access',
      },
    };
    const claudeConfig: AgentConfigMeta = {
      id: claudeId,
      name: 'Claude',
      machineId,
      cliType: 'builtin',
      agentType: 'claude',
      createdAt: '2026-12-19T00:00:00Z',
    };
    const sorbetConfig: AgentConfigMeta = {
      id: sorbetId,
      name: 'Lody Agent',
      machineId,
      cliType: 'builtin',
      agentType: 'sorbet',
      createdAt: '2026-12-19T00:00:00Z',
      sessionDefaults: {
        configOptionValues: {
          permission_mode: 'agent-full-access',
        },
      },
    };
    const machineMeta: MachineMeta = {
      id: machineId,
      name: 'Win Box',
      cliVersion: '0.122.0',
      os: 'win32',
      sessions: [],
      protocolCapabilities: CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
    };

    // Device cache holds a lower mode for Codex; synced Provider sessionDefaults must win.
    agentDefaultsCache.set(codexId, {
      modeId: 'read-only',
      modelId: 'gpt-5.4',
    });

    const workspaceId = 'ws-switch-defaults' as WorkspaceId;
    const rows: MachineFlockRowMap = {};
    for (const config of [agyConfig, codexConfig, claudeConfig, sorbetConfig]) {
      const key = machineFlockKeys.agentConfig(config.id);
      rows[serializeMachineFlockKey(key)] = projectMachineAgentRow({ key, value: config });
    }

    const store = createStore();
    store.set(runtimeAtom, { workspaceId } as never);
    store.set(currentWorkspaceIdAtom, workspaceId);
    store.set(machineMetaCacheAtom, { [getMachineRoomId(machineId)]: machineMeta });
    store.set(setMachineFlockRowsForMachineAtom, { workspaceId, machineId, rows });

    type HookResult = ReturnType<typeof useSessionAgentSwitch>;
    let latest!: HookResult;
    const currentSession: Pick<
      SessionMeta,
      'id' | 'machineId' | 'agentConfigId' | 'cliType' | 'agentType' | 'acpSessionId' | 'isArchived'
    > = {
      id: 'sess-agy-to-codex' as SessionId,
      machineId,
      agentConfigId: agyId,
      cliType: 'builtin',
      agentType: 'antigravity',
      acpSessionId: 'acp-agy-1' as ACPSessionId,
    };
    const agyRuntimeConfig = {
      cliType: 'builtin' as const,
      agentType: 'antigravity',
      modeId: 'auto',
      modelId: 'gemini-3-pro',
      updatedAt: '2026-12-19T00:00:00Z',
    };

    function Consumer() {
      latest = useSessionAgentSwitch({
        session: currentSession,
        mq: [],
        hasPendingConfig: false,
        conversationConfig: {
          agentConfigId: agyId,
          cliType: 'builtin',
          agentType: 'antigravity',
          modeId: 'auto',
          modelId: 'gemini-3-pro',
        },
        sessionRuntimeConfig: agyRuntimeConfig,
        isEmptyConversation: false,
        isChildSession: false,
        hasRuntime: true,
        onUpdateEmptyChildAgent: () => {},
      });
      return null;
    }

    await act(async () => {
      root.render(createElement(Provider, { store }, createElement(Consumer)));
    });

    const initialMode = latest.resolveComposerAgent().mode;
    if (initialMode.kind !== 'switch-only') throw new Error('expected switch-only mode');

    // Switching agy -> Codex resolves Codex's saved Full access default (not Auto review)
    // while merging its remembered model from device cache and dropping agy's runtime config.
    await act(async () => {
      initialMode.onSelectAgent({
        agentId: codexId,
        cliType: 'builtin',
        agentType: 'codex',
      });
    });

    expect(latest.isSwitchingAgent).toBe(true);
    expect(latest.runtimePreferences).toBeNull();
    expect(latest.preferences).toMatchObject({
      modeId: 'agent-full-access',
      modelId: 'gpt-5.4',
    });

    const codexSelectorOptions = buildAcpSelectorOptions({
      configId: codexId,
      cliType: 'builtin',
      agentType: 'codex',
      selectedModeId: latest.preferences.modeId,
      selectedModelId: latest.preferences.modelId,
      configOptionValues: latest.preferences.configOptionValues,
      machine: machineMeta,
    });
    const resolvedCodex = resolveAcpSessionConfigSelection(
      {
        edits: EMPTY_ACP_SESSION_USER_CONFIG_EDITS,
        preferences: latest.preferences,
        runtimePreferences: latest.runtimePreferences,
      },
      codexSelectorOptions,
      { cliType: 'builtin', agentType: 'codex' }
    );
    expect(resolvedCodex.selectedModeId).toBe('agent-full-access');
    expect(resolvedCodex.selectedModelId).toBe('gpt-5.4');

    // Switching to an agent with configOptionValues-based permission defaults preserves them.
    const stagedForSorbet = latest.resolveComposerAgent().mode;
    if (stagedForSorbet.kind !== 'switch-only') throw new Error('expected switch-only mode');
    await act(async () => {
      stagedForSorbet.onSelectAgent({
        agentId: sorbetId,
        cliType: 'builtin',
        agentType: 'sorbet',
      });
    });
    expect(latest.preferences.configOptionValues).toEqual({
      permission_mode: 'agent-full-access',
    });

    // Switching to an agent with no saved defaults does not carry over agy's permissions or model.
    const stagedForClaude = latest.resolveComposerAgent().mode;
    if (stagedForClaude.kind !== 'switch-only') throw new Error('expected switch-only mode');
    await act(async () => {
      stagedForClaude.onSelectAgent({
        agentId: claudeId,
        cliType: 'builtin',
        agentType: 'claude',
      });
    });
    expect(latest.preferences.modeId).toBeUndefined();
    expect(latest.preferences.modelId).toBeUndefined();

    // Reverting back to agy restores the original conversation preferences and runtime baseline.
    const stagedRevert = latest.resolveComposerAgent().mode;
    if (stagedRevert.kind !== 'switch-only') throw new Error('expected switch-only mode');
    await act(async () => {
      stagedRevert.pendingSwitch?.onRevert();
    });
    expect(latest.isSwitchingAgent).toBe(false);
    expect(latest.preferences).toEqual({
      modeId: 'auto',
      modelId: 'gemini-3-pro',
      configOptionValues: undefined,
    });
    expect(latest.runtimePreferences).toBe(agyRuntimeConfig);
  });

  it('uses target saved defaults for an empty child session that has no turn config yet', async () => {
    const machineId = 'machine-empty-child' as MachineId;
    const codexId = 'cfg-codex-empty' as AgentConfigId;
    const codexConfig: AgentConfigMeta = {
      id: codexId,
      name: 'Codex',
      machineId,
      cliType: 'builtin',
      agentType: 'codex',
      createdAt: '2026-12-19T00:00:00Z',
      sessionDefaults: {
        modeId: 'agent-full-access',
      },
    };
    const machineMeta: MachineMeta = {
      id: machineId,
      name: 'Win Box',
      cliVersion: '0.122.0',
      os: 'win32',
      sessions: [],
      protocolCapabilities: CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
    };

    const workspaceId = 'ws-empty-child' as WorkspaceId;
    const key = machineFlockKeys.agentConfig(codexConfig.id);
    const rows: MachineFlockRowMap = {
      [serializeMachineFlockKey(key)]: projectMachineAgentRow({ key, value: codexConfig }),
    };

    const store = createStore();
    store.set(runtimeAtom, { workspaceId } as never);
    store.set(currentWorkspaceIdAtom, workspaceId);
    store.set(machineMetaCacheAtom, { [getMachineRoomId(machineId)]: machineMeta });
    store.set(setMachineFlockRowsForMachineAtom, { workspaceId, machineId, rows });

    let latest!: ReturnType<typeof useSessionAgentSwitch>;
    function Consumer() {
      latest = useSessionAgentSwitch({
        session: {
          id: 'sess-empty-child' as SessionId,
          machineId,
          agentConfigId: codexId,
          cliType: 'builtin',
          agentType: 'codex',
        },
        mq: [],
        hasPendingConfig: false,
        conversationConfig: {},
        sessionRuntimeConfig: null,
        isEmptyConversation: true,
        isChildSession: true,
        hasRuntime: true,
        onUpdateEmptyChildAgent: () => {},
      });
      return null;
    }

    await act(async () => {
      root.render(createElement(Provider, { store }, createElement(Consumer)));
    });

    expect(latest.isSwitchingAgent).toBe(false);
    expect(latest.preferences.modeId).toBe('agent-full-access');
  });
});
