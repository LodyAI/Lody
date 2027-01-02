import { ConvexHttpClient } from 'convex/browser';
import { getFunctionName } from 'convex/server';
import { loadEnv } from '@/utils/const';
import { createHistoryWriter } from '@lody/shared/history-writer';
import {
  runWithDaemonWorkspace,
  runWithEncryptedCommandAccess,
} from '../lib/session-command-environment';
import { Console } from 'node:console';
import { Writable } from 'node:stream';
import * as commandRuntime from '@/lib/command-runtime';
import * as workspaceAccess from '@/lib/workspace';
import * as telemetry from '@/instrument';
import { getLogger } from '@/utils/logger';
import { makeWorkspaceCommandManagers } from '@/lib/workspace-command-manager';
import { runSessionCommand } from './session';
import { z } from 'zod';
import { getSessionCancelProtocolFields } from './session';
import { CURRENT_MACHINE_PROTOCOL_CAPABILITIES } from '@lody/shared';
import { LoroDoc } from 'loro-crdt';
import { createLoroSessionData } from '@lody/shared/session-data';
import { appendUserPromptHistory } from './session';
import { prepareSessionInput } from './session';
import path from 'node:path';
import os from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LoroRepo } from 'loro-repo';
import { FlockSyncTimeoutError } from '@/lib/loro/timeout-utils';

import {
  buildStatusViewLayout,
  getMachineFlockDocId,
  isPinOrderKey,
  machineFlockKeys,
  getWorkspaceFlockDocId,
  getProjectMcpKey,
  statusViewSessionsFromMetas,
  writeWorkspaceMcpServerToFlock,
  workspaceFlockKeys,
  ACP_CAPABILITY_CACHE_VERSION,
  getBuiltinRuntimeOverrideSourceVersionSuffix,
  getMachineRoomId,
  getSessionRoomId,
  writeAgentConfigToFlock,
  isLoroRepoDocDeleted,
  type AcpCapabilityCacheEntry,
  type AgentConfigMeta,
  type LocalProjectGitState,
  type MachineId,
  type MachineMeta,
  type SessionHistoryInput,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import { createLocalProjectBranchSelector } from '@lody/shared/node/local-project';

import { ensureCloudMachineAwakeForCliToken, type MachineAccessCheckResult } from '@/lib/workspace';
import * as workspaceApi from '@/lib/workspace';
import {
  type MachineAccessReaders,
  MachineFlockReadUnavailableError,
  readAgentAcpCapability,
  runSessionOperationWithSyncedMetadata,
  assertSessionManagementAccess,
  assertSupportedParentDepth,
  confirmDispatchSyncedBestEffort,
  filterAuthorizedMachineMetas,
  filterAuthorizedLocalProjectCandidates,
  filterCompatibleTurnConfigOptionValues,
  filterSessionMetas,
  renderAssistantTurnCompletion,
  deriveSessionLiveStatus,
  resolveChatDeliveryMode,
  resolveEffectiveSessionCreateDispatchConfig,
  resolveCreateCurrentSessionId,
  resolveOpenedBySessionRelation,
  resolveSessionCreateOwnerUserId,
  selectDefaultAgentConfigForCreate,
  readDelegatedMachineAccess,
  readSessionMachineAccess,
  resolveSessionRequester,
  sendSessionChatResult,
  ensureTargetMachineNotOffline,
  cancelSessionTurn,
  type CloudMachineWakeMemo,
  MachineOfflineError,
  readSessionLiveStatusesMany,
  parseCreateProjectSelection,
  type CreateOptions,
  validateSessionCreateOptions,
  resolveSessionCommandRequesterUserId,
  resolveTurnDispatchConfigFromInputConfig,
  resolveTurnDispatchDefaultsFromHistory,
  resolveEffectiveSessionChatDispatchConfig,
  resolveLocalProjectBranchForCreate,
  resolveLocalProjectCreateGitContext,
  resolveLocalProjectRefOrThrow,
  selectTargetMachineForCreate,
  shouldWaitForSessionCompletion,
  sortSessionMetas,
  toSessionTranscriptEntries,
  updateSessionActivityTimestamps,
  updateSessionActivityTimestampsBestEffort,
  withBuiltinDefaultTurnMode,
} from './session';

const createSessionMeta = (overrides: Partial<SessionMeta> = {}): SessionMeta => ({
  id: 'session-id',
  machineId: 'machine-id',
  createdAt: '2026-03-10T00:00:00.000Z',
  userId: 'user-id',
  cliType: 'builtin',
  agentType: 'codex',
  ...overrides,
});

const createHistoryEntry = (overrides: Partial<SessionHistoryInput> = {}): SessionHistoryInput => ({
  id: 'history-id',
  role: 'assistant',
  timestamp: '2026-03-12T00:00:00.000Z',
  items: [],
  fileDiff: [],
  ...overrides,
});

const createLocalProjectGitState = (
  overrides: Partial<Extract<LocalProjectGitState, { git: true }>> = {}
): LocalProjectGitState => ({
  git: true,
  currentBranch: 'main',
  defaultBranch: 'main',
  branches: ['main'],
  githubRepoFullName: 'loro-dev/lody',
  workingTree: {
    clean: true,
    staged: false,
    unstaged: false,
    untracked: false,
    conflicted: false,
  },
  ...overrides,
});

const createMachineMeta = (overrides: Partial<MachineMeta> = {}): MachineMeta => ({
  id: 'machine-id' as MachineId,
  name: 'Machine',
  type: 'local',
  lastSeen: 0,
  ...overrides,
});

const createAcpCapability = (): AcpCapabilityCacheEntry => ({
  cliType: 'builtin',
  agentType: 'codex',
  modes: [{ id: 'default', name: 'Default' }],
  models: [{ modelId: 'model-a', name: 'Model A' }],
  configOptions: [
    {
      id: 'approval_policy',
      name: 'Approval policy',
      type: 'select',
      currentValue: 'on-request',
      options: [
        { value: 'on-request', name: 'On request' },
        { value: 'never', name: 'Never' },
      ],
    },
    {
      id: 'web_search',
      name: 'Web search',
      type: 'boolean',
      currentValue: false,
      options: [],
    },
  ],
  fetchedAt: 1,
});

describe('session command helpers', () => {
  it('records both the root Session and exact child Tab that opened a Session', () => {
    expect(
      resolveOpenedBySessionRelation(
        createSessionMeta({
          id: 'child-tab' as SessionId,
          parentSessionId: 'root-session' as SessionId,
        })
      )
    ).toEqual({
      openedBySessionId: 'child-tab',
      openedByRootSessionId: 'root-session',
    });
    expect(
      resolveOpenedBySessionRelation(createSessionMeta({ id: 'root-session' as SessionId }))
    ).toEqual({ openedBySessionId: 'root-session' });
  });

  it('materializes automatic approval defaults for builtin agent turns', () => {
    expect(withBuiltinDefaultTurnMode({}, createSessionMeta())).toEqual({
      modeId: 'agent-auto-review',
    });
    expect(withBuiltinDefaultTurnMode({}, createSessionMeta({ agentType: 'claude' }))).toEqual({
      modeId: 'auto',
    });
    expect(withBuiltinDefaultTurnMode({}, createSessionMeta({ agentType: 'kimi' }))).toEqual({
      modeId: 'auto',
    });
  });

  it('does not replace explicit or non-builtin turn modes', () => {
    expect(withBuiltinDefaultTurnMode({ modeId: 'plan' }, createSessionMeta())).toEqual({
      modeId: 'plan',
    });
    expect(
      withBuiltinDefaultTurnMode(
        { configOptionValues: { mode: 'plan' } },
        createSessionMeta({ agentType: 'kimi' })
      )
    ).toEqual({ configOptionValues: { mode: 'plan' } });
    expect(withBuiltinDefaultTurnMode({}, createSessionMeta({ cliType: 'registry' }))).toEqual({});
  });

  it('skips a builtin default mode the adapter does not offer', () => {
    const grok = createSessionMeta({ agentType: 'grok' });
    expect(withBuiltinDefaultTurnMode({}, grok)).toEqual({ modeId: 'default' });
    expect(
      withBuiltinDefaultTurnMode({}, grok, {
        ...createAcpCapability(),
        agentType: 'grok',
        modes: [],
        configOptions: [
          {
            id: 'permission_mode',
            name: 'Permission Mode',
            category: '_permission',
            type: 'select',
            currentValue: 'ask',
            options: [
              { value: 'ask', name: 'Ask' },
              { value: 'always-approve', name: 'Always Approve' },
            ],
          },
        ],
      })
    ).toEqual({});
    expect(
      withBuiltinDefaultTurnMode({}, grok, {
        ...createAcpCapability(),
        agentType: 'grok',
        modes: [
          { id: 'default', name: 'Agent' },
          { id: 'plan', name: 'Plan' },
        ],
      })
    ).toEqual({ modeId: 'default' });
  });

  it('throws when workspace selection is ambiguous', () => {
    expect(() =>
      commandRuntime.selectWorkspaceSummary([
        { id: 'ws-1', slug: 'alpha', name: 'Alpha', role: 'member' },
        { id: 'ws-2', slug: 'beta', name: 'Beta', role: 'member' },
      ])
    ).toThrow(/Multiple workspaces/);
  });

  it('filters and sorts sessions using archive state and activity time', () => {
    const sessions = [
      createSessionMeta({
        id: 'old-active',
        createdAt: '2026-03-08T00:00:00.000Z',
      }),
      createSessionMeta({
        id: 'new-archived',
        createdAt: '2026-03-09T00:00:00.000Z',
        isArchived: true,
      }),
      createSessionMeta({
        id: 'recent-active',
        createdAt: '2026-03-07T00:00:00.000Z',
        lastMessageAt: Date.parse('2026-03-10T12:00:00.000Z'),
        openedBySessionId: 'parent-session' as SessionId,
      }),
    ];

    expect(filterSessionMetas(sessions, {}).map((session) => session.id)).toEqual([
      'old-active',
      'recent-active',
    ]);
    expect(
      filterSessionMetas(sessions, { archivedOnly: true }).map((session) => session.id)
    ).toEqual(['new-archived']);
    expect(
      filterSessionMetas(sessions, {
        openedBySessionId: 'parent-session' as SessionId,
      }).map((session) => session.id)
    ).toEqual(['recent-active']);
    expect(sortSessionMetas(sessions).map((session) => session.id)).toEqual([
      'recent-active',
      'new-archived',
      'old-active',
    ]);
    const targeted = {
      ...sessions[0],
      title: 'Review parser',
      machineId: 'target-machine',
      agentConfigId: 'target-agent',
      agentRoleId: 'target-role',
    } as SessionMeta;
    const other = { ...targeted, id: 'other', agentRoleId: 'other-role' } as SessionMeta;
    expect(
      filterSessionMetas([targeted, other], {
        query: 'PARSER',
        machineId: 'target-machine',
        agentConfigId: 'target-agent',
        agentRoleId: 'target-role',
      })
    ).toEqual([targeted]);
    expect(filterSessionMetas([targeted], { machineId: 'wrong' })).toEqual([]);
    expect(filterSessionMetas([targeted], { agentConfigId: 'wrong' })).toEqual([]);
  });

  it('filters machine selectors to authorized machine ids before selection', () => {
    const authorizedMachine = createMachineMeta({
      id: 'authorized-machine' as MachineId,
      name: 'shared-name',
    });
    const unauthorizedMachine = createMachineMeta({
      id: 'unauthorized-machine' as MachineId,
      name: 'shared-name',
    });

    expect(
      filterAuthorizedMachineMetas(
        [authorizedMachine, unauthorizedMachine],
        new Set<MachineId>(['authorized-machine' as MachineId])
      )
    ).toEqual([authorizedMachine]);
  });

  it('defaults create target machine to the supplied current-session machine', () => {
    const authMachine = createMachineMeta({ id: 'auth-machine' as MachineId });
    const currentSessionMachine = createMachineMeta({ id: 'current-session-machine' as MachineId });

    expect(
      selectTargetMachineForCreate({
        authorizedMachines: [authMachine, currentSessionMachine],
        authMachineId: authMachine.id,
        defaultMachineId: currentSessionMachine.id,
      })
    ).toEqual(currentSessionMachine);

    expect(
      selectTargetMachineForCreate({
        authorizedMachines: [authMachine, currentSessionMachine],
        authMachineId: authMachine.id,
        defaultMachineId: currentSessionMachine.id,
        machineSelector: authMachine.id,
      })
    ).toEqual(authMachine);
  });

  it('binds session command requester identity to CLI auth', () => {
    expect(() =>
      resolveSessionCommandRequesterUserId({ userId: 'machine-owner' }, 'current-session-user')
    ).toThrow('Requester identity must match the authenticated CLI user.');
    expect(resolveSessionCommandRequesterUserId({ userId: 'machine-owner' }, 'machine-owner')).toBe(
      'machine-owner'
    );
    expect(resolveSessionCommandRequesterUserId({ userId: 'machine-owner' }, '   ')).toBe(
      'machine-owner'
    );
  });

  it('keeps delegated requester identity separate from the authenticated executor', () => {
    const delegatedRequester = { userId: 'collaborator-b' };
    expect(
      resolveSessionRequester({ userId: 'machine-owner-a' }, undefined, delegatedRequester)
    ).toEqual({ userId: 'collaborator-b', isDelegated: true });
    expect(
      resolveSessionRequester({ userId: 'machine-owner-c' }, undefined, delegatedRequester)
    ).toEqual({ userId: 'collaborator-b', isDelegated: true });
    expect(() =>
      resolveSessionRequester({ userId: 'machine-owner-a' }, 'someone-else', delegatedRequester)
    ).toThrow('Requester identity must match the delegated Session requester.');
  });

  it('keeps Session ownership separate from the authenticated requester', () => {
    expect(resolveSessionCreateOwnerUserId('machine-owner', 'session-owner')).toBe('session-owner');
    expect(resolveSessionCreateOwnerUserId('machine-owner', '   ')).toBe('machine-owner');
  });

  it('does not report idle live status when live session presence is unavailable', () => {
    expect(deriveSessionLiveStatus({ online: true })).toEqual({
      state: 'unavailable',
      source: 'none',
      reason: 'Session live status is unavailable.',
    });
  });

  it('reports target-machine live status without consulting durable session metadata', () => {
    expect(deriveSessionLiveStatus({ online: true, state: 'waiting' })).toEqual({
      state: 'waiting',
      source: 'machine',
    });
  });

  it('uses the same default agent config rules for create and create_options', () => {
    const configs = [
      {
        id: 'other-kind',
        machineId: 'machine-id',
        name: 'Claude',
        cliType: 'builtin',
        agentType: 'claude',
        env: {},
      },
      {
        id: 'same-kind',
        machineId: 'machine-id',
        name: 'Codex',
        cliType: 'builtin',
        agentType: 'codex',
        env: {},
      },
    ] satisfies AgentConfigMeta[];
    const currentSession = createSessionMeta({ agentConfigId: 'deleted-config' });

    expect(
      selectDefaultAgentConfigForCreate(configs, 'machine-id' as MachineId, currentSession)?.id
    ).toBe('same-kind');
    expect(
      selectDefaultAgentConfigForCreate(
        [...configs, { ...configs[1]!, id: 'same-kind-2' }],
        'machine-id' as MachineId,
        currentSession
      )
    ).toBeUndefined();
  });

  it('inherits chat follow-up run config from the last target turn that recorded a model', () => {
    const agent = { cliType: 'builtin' as const, agentType: 'codex' };
    const history = [
      createHistoryEntry({
        id: 'turn-1',
        role: 'user',
        inputConfig: {
          prompt: 'first',
          cliType: 'builtin',
          agentType: 'codex',
          modeId: 'plan',
          modelId: 'model-a',
          configOptionValues: { approval_policy: 'never' },
        },
      }),
      createHistoryEntry({ id: 'assistant-1', role: 'assistant' }),
      createHistoryEntry({
        id: 'turn-2',
        role: 'user',
        inputConfig: {
          prompt: 'follow-up without a model',
          cliType: 'builtin',
          agentType: 'codex',
          modeId: 'agent-auto-review',
        },
      }),
    ];

    expect(resolveTurnDispatchDefaultsFromHistory(history, agent)).toEqual({
      modeId: 'plan',
      modelId: 'model-a',
      configOptionValues: { approval_policy: 'never' },
    });
    expect(
      resolveTurnDispatchDefaultsFromHistory(
        [
          ...history,
          createHistoryEntry({
            id: 'turn-3',
            role: 'user',
            inputConfig: {
              prompt: 'later selected model',
              cliType: 'builtin',
              agentType: 'codex',
              modeId: 'default',
              modelId: 'model-a',
              configOptionValues: { approval_policy: 'on-request' },
            },
          }),
        ],
        agent
      )
    ).toEqual({
      modeId: 'default',
      modelId: 'model-a',
      configOptionValues: { approval_policy: 'on-request' },
    });
    expect(
      resolveTurnDispatchDefaultsFromHistory(
        [
          createHistoryEntry({
            id: 'turn-claude',
            role: 'user',
            inputConfig: {
              prompt: 'other agent',
              cliType: 'builtin',
              agentType: 'claude',
              modelId: 'ignored',
            },
          }),
          ...history,
        ],
        agent
      )
    ).toEqual({
      modeId: 'plan',
      modelId: 'model-a',
      configOptionValues: { approval_policy: 'never' },
    });
    expect(
      resolveTurnDispatchDefaultsFromHistory(
        [
          createHistoryEntry({
            id: 'mode-only',
            role: 'user',
            inputConfig: {
              prompt: 'mode only',
              cliType: 'builtin',
              agentType: 'codex',
              modeId: 'plan',
            },
          }),
        ],
        agent
      )
    ).toEqual({ modeId: 'plan' });
    expect(resolveTurnDispatchDefaultsFromHistory([], agent)).toBeUndefined();
  });

  it("validates effort against the target model's declaration, keeping Claude's default", () => {
    // The probe ran on model-a, which has no effort option at all.
    const capability: AcpCapabilityCacheEntry = {
      cliType: 'builtin',
      agentType: 'claude',
      modes: [{ id: 'default', name: 'Default' }],
      models: [
        { modelId: 'model-a', name: 'Model A' },
        { modelId: 'model-b', name: 'Model B' },
      ],
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'model-a',
          options: [
            { value: 'model-a', name: 'Model A' },
            { value: 'model-b', name: 'Model B' },
          ],
        },
      ],
      declaredModelControls: {
        'model-a': { fastMode: false },
        'model-b': { effortValues: ['low', 'high'], fastMode: true },
      },
      fetchedAt: 1,
    };
    const target = createSessionMeta({ agentType: 'claude' });
    const dispatch = (configOptionValues: Record<string, string | boolean>) => () =>
      resolveEffectiveSessionChatDispatchConfig({
        dispatchConfig: { modelId: 'model-b', configOptionValues },
        target,
        capability,
      });

    // `default` clears the effort pin and follows the provider: always offered.
    expect(dispatch({ effort: 'default' })).not.toThrow();
    expect(dispatch({ effort: 'high', fast: true })).not.toThrow();
    expect(dispatch({ effort: 'max' })).toThrow(/Allowed values: default, low, high/);
  });

  it('keeps Fast values away from a model declared without Fast', () => {
    // The probe ran on haiku, which has no Fast option; the declaration agrees.
    const capability: AcpCapabilityCacheEntry = {
      cliType: 'builtin',
      agentType: 'claude',
      modes: [{ id: 'default', name: 'Default' }],
      models: [{ modelId: 'haiku', name: 'Haiku' }],
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'haiku',
          options: [{ value: 'haiku', name: 'Haiku' }],
        },
      ],
      declaredModelControls: { haiku: { fastMode: false } },
      fetchedAt: 1,
    };
    const target = createSessionMeta({ agentType: 'claude' });
    const dispatch = (configOptionValues: Record<string, string | boolean>) => () =>
      resolveEffectiveSessionChatDispatchConfig({
        dispatchConfig: { modelId: 'haiku', configOptionValues },
        target,
        capability,
      });

    expect(dispatch({ fast: true })).toThrow(/does not offer fast mode/);
    expect(dispatch({ fast: false })).not.toThrow();
    // An inherited Fast value is dropped rather than sent to a model without it.
    expect(
      filterCompatibleTurnConfigOptionValues({ fast: true, effort: 'default' }, capability, 'haiku')
    ).toBeUndefined();
  });

  it('validates and filters Codex ultrafast speed tiers per target model', () => {
    const capability: AcpCapabilityCacheEntry = {
      cliType: 'builtin',
      agentType: 'codex',
      modes: [{ id: 'agent', name: 'Agent' }],
      models: [
        { modelId: 'gpt-6.2-sol', name: '6.2 Sol' },
        { modelId: 'gpt-6.2-astra', name: '6.2 Astra' },
      ],
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'gpt-6.2-astra',
          options: [
            { value: 'gpt-6.2-sol', name: '6.2 Sol' },
            { value: 'gpt-6.2-astra', name: '6.2 Astra' },
          ],
        },
        {
          id: 'fast-mode',
          name: 'Fast mode',
          category: 'model_config',
          type: 'boolean',
          currentValue: false,
          options: [],
        },
      ],
      declaredModelControls: {
        'gpt-6.2-sol': { fastMode: true, speedTiers: ['fast', 'ultrafast'] },
        'gpt-6.2-astra': { fastMode: true },
      },
      fetchedAt: 1,
    };
    const target = createSessionMeta({ agentType: 'codex' });
    expect(() =>
      resolveEffectiveSessionChatDispatchConfig({
        dispatchConfig: {
          modelId: 'gpt-6.2-sol',
          configOptionValues: { 'fast-mode': 'ultrafast' },
        },
        target,
        capability,
      })
    ).not.toThrow();
    expect(() =>
      resolveEffectiveSessionChatDispatchConfig({
        dispatchConfig: {
          modelId: 'gpt-6.2-astra',
          configOptionValues: { 'fast-mode': 'ultrafast' },
        },
        target,
        capability,
      })
    ).toThrow(/Invalid speed tier for model gpt-6.2-astra: ultrafast/);
    expect(
      filterCompatibleTurnConfigOptionValues(
        { 'fast-mode': 'ultrafast' },
        capability,
        'gpt-6.2-sol'
      )
    ).toEqual({ 'fast-mode': 'ultrafast' });
    expect(
      filterCompatibleTurnConfigOptionValues(
        { 'fast-mode': 'ultrafast' },
        capability,
        'gpt-6.2-astra'
      )
    ).toBeUndefined();
  });

  it('fills omitted chat follow-up selectors from the target turn and keeps explicit overrides', () => {
    const target = createSessionMeta();
    const capability: AcpCapabilityCacheEntry = {
      ...createAcpCapability(),
      modes: [
        { id: 'default', name: 'Default' },
        { id: 'plan', name: 'Plan' },
        { id: 'agent-auto-review', name: 'Auto' },
      ],
    };
    const inherited = {
      modeId: 'plan',
      modelId: 'model-a',
      configOptionValues: { approval_policy: 'never' },
    };

    expect(
      resolveEffectiveSessionChatDispatchConfig({
        dispatchConfig: {},
        inheritedDispatchConfig: inherited,
        target,
        capability,
      })
    ).toMatchObject(inherited);

    expect(
      resolveEffectiveSessionChatDispatchConfig({
        dispatchConfig: { modelId: 'model-a' },
        inheritedDispatchConfig: inherited,
        target,
        capability,
      })
    ).toMatchObject(inherited);

    expect(
      resolveEffectiveSessionChatDispatchConfig({
        dispatchConfig: { modeId: 'default' },
        inheritedDispatchConfig: inherited,
        target,
        capability,
      })
    ).toMatchObject({
      modeId: 'default',
      modelId: 'model-a',
      configOptionValues: { approval_policy: 'never' },
    });

    expect(
      resolveEffectiveSessionChatDispatchConfig({
        dispatchConfig: {},
        inheritedDispatchConfig: {
          modeId: 'plan',
          modelId: 'retired-model',
          configOptionValues: { approval_policy: 'never' },
        },
        target,
        capability: createAcpCapability(),
      })
    ).toMatchObject({
      configOptionValues: { approval_policy: 'never' },
    });

    expect(
      resolveEffectiveSessionChatDispatchConfig({
        dispatchConfig: {},
        target,
      })
    ).toMatchObject({ modeId: 'agent-auto-review' });
  });

  it('keeps the inherited permission option across model switches and partial overrides', () => {
    // Grok carries permission in a `_permission` config option, not in modeId.
    const capability: AcpCapabilityCacheEntry = {
      cliType: 'builtin',
      agentType: 'grok',
      modes: [],
      models: [
        { modelId: 'grok-a', name: 'A' },
        { modelId: 'grok-b', name: 'B' },
      ],
      configOptions: [
        {
          id: 'permission_mode',
          name: 'Permission Mode',
          category: '_permission',
          type: 'select',
          currentValue: 'ask',
          options: [
            { value: 'ask', name: 'Ask Every Time' },
            { value: 'always-approve', name: 'Always Approve' },
          ],
        },
        {
          id: 'web_search',
          name: 'Web search',
          type: 'boolean',
          currentValue: false,
          options: [],
        },
      ],
      fetchedAt: 1,
    };
    const target = createSessionMeta({ agentType: 'grok' });
    const inheritedDispatchConfig = {
      modelId: 'grok-a',
      configOptionValues: { permission_mode: 'always-approve', web_search: true },
    };
    const resolve = (
      dispatchConfig: Parameters<
        typeof resolveEffectiveSessionChatDispatchConfig
      >[0]['dispatchConfig']
    ) =>
      resolveEffectiveSessionChatDispatchConfig({
        dispatchConfig,
        inheritedDispatchConfig,
        target,
        capability,
      });

    expect(resolve({ modelId: 'grok-b' })).toMatchObject({
      modelId: 'grok-b',
      configOptionValues: { permission_mode: 'always-approve' },
    });
    expect(resolve({ modelId: 'grok-b' }).configOptionValues).not.toHaveProperty('web_search');
    expect(resolve({ configOptionValues: { web_search: false } }).configOptionValues).toEqual({
      permission_mode: 'always-approve',
      web_search: false,
    });
    expect(resolve({ configOptionValues: { permission_mode: 'ask' } }).configOptionValues).toEqual({
      permission_mode: 'ask',
    });
  });

  it.each(['xhigh', 'medium'])(
    'checks inherited effort %s against the inherited model',
    (effort) => {
      const capability: AcpCapabilityCacheEntry = {
        ...createAcpCapability(),
        models: [{ modelId: 'model-b', name: 'B' }],
        modelReasoningEfforts: { 'model-b': ['xhigh'] },
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'model-a',
            options: [
              { value: 'model-a', name: 'A' },
              { value: 'model-b', name: 'B' },
            ],
          },
          {
            id: 'reasoning_effort',
            name: 'Effort',
            category: 'thought_level',
            type: 'select',
            currentValue: 'medium',
            options: [{ value: 'medium', name: 'Medium' }],
          },
        ],
      };
      const resolve = (cache: AcpCapabilityCacheEntry) =>
        resolveEffectiveSessionChatDispatchConfig({
          dispatchConfig: {},
          target: createSessionMeta(),
          capability: cache,
          inheritedDispatchConfig: {
            modelId: 'model-b',
            configOptionValues: { reasoning_effort: effort, fast: true, unknown: 'value' },
          },
        });
      expect(resolve(capability).configOptionValues).toEqual(
        effort === 'xhigh' ? { reasoning_effort: 'xhigh', fast: true } : { fast: true }
      );
      expect(
        resolve({ ...capability, modelReasoningEfforts: undefined }).configOptionValues
      ).toEqual({ reasoning_effort: effort, fast: true });
      expect(resolve({ ...capability, configOptions: [] }).configOptionValues).toEqual(
        effort === 'xhigh' ? { reasoning_effort: 'xhigh', fast: true } : { fast: true }
      );
    }
  );

  it('validates explicit options against the inherited or explicitly selected model', () => {
    const capability: AcpCapabilityCacheEntry = {
      ...createAcpCapability(),
      modelReasoningEfforts: { 'model-a': ['medium'], 'model-b': ['xhigh'] },
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'model-a',
          options: [
            { value: 'model-a', name: 'A' },
            { value: 'model-b', name: 'B' },
          ],
        },
        {
          id: 'reasoning_effort',
          name: 'Effort',
          category: 'thought_level',
          type: 'select',
          currentValue: 'medium',
          options: [{ value: 'medium', name: 'Medium' }],
        },
      ],
    };
    const resolve = (configOptionValues: Record<string, string>) =>
      resolveEffectiveSessionChatDispatchConfig({
        dispatchConfig: { configOptionValues },
        inheritedDispatchConfig: { modelId: 'model-b' },
        target: createSessionMeta(),
        capability,
      });

    expect(resolve({ reasoning_effort: 'xhigh' })).toMatchObject({
      modelId: 'model-b',
      configOptionValues: { reasoning_effort: 'xhigh' },
    });
    expect(() => resolve({ reasoning_effort: 'medium' })).toThrow(
      'Invalid reasoning effort for model model-b'
    );
    expect(resolve({ model: 'model-b', reasoning_effort: 'xhigh' })).toMatchObject({
      modelId: undefined,
      configOptionValues: { model: 'model-b', reasoning_effort: 'xhigh' },
    });
  });

  it('validates options against the target model’s own observed list (LodyAI/Lody#1215)', () => {
    const thoughtLevel = (values: string[]) => ({
      id: 'thought_level',
      name: 'Thinking',
      category: 'thought_level',
      type: 'select' as const,
      currentValue: values[0] ?? '',
      options: values.map((value) => ({ value, name: value })),
    });
    // Probed on swe-2-high, whose ladder lacks `low`.
    const capability: AcpCapabilityCacheEntry = {
      ...createAcpCapability(),
      agentType: 'devin',
      models: [],
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'swe-2-high',
          options: [
            { value: 'swe-2-high', name: 'SWE 2' },
            { value: 'fusion', name: 'Fusion' },
          ],
        },
        thoughtLevel(['medium', 'high', 'max']),
      ],
    };
    const resolve = (cache: AcpCapabilityCacheEntry, effort: string) =>
      resolveEffectiveSessionChatDispatchConfig({
        dispatchConfig: { modelId: 'fusion', configOptionValues: { thought_level: effort } },
        target: createSessionMeta(),
        capability: cache,
      });

    // Unknown target model: dispatched for the agent to decide, as before.
    expect(resolve(capability, 'low').configOptionValues).toEqual({ thought_level: 'low' });
    const observed = {
      ...capability,
      observedModelConfigOptions: { fusion: [thoughtLevel(['low', 'medium', 'xhigh', 'max'])] },
    };
    expect(resolve(observed, 'low').configOptionValues).toEqual({ thought_level: 'low' });
    // Once the agent has answered for the target model, its list decides.
    expect(() => resolve(observed, 'high')).toThrow('Invalid reasoning effort for model fusion');
  });

  it('lets explicit selector config options replace inherited top-level selectors', () => {
    const capability: AcpCapabilityCacheEntry = {
      ...createAcpCapability(),
      modes: [
        { id: 'default', name: 'Default' },
        { id: 'plan', name: 'Plan' },
      ],
      models: [
        { modelId: 'model-a', name: 'A' },
        { modelId: 'model-b', name: 'B' },
      ],
      configOptions: [
        {
          id: 'mode',
          name: 'Mode',
          category: 'mode',
          type: 'select',
          currentValue: 'default',
          options: [
            { value: 'default', name: 'Default' },
            { value: 'plan', name: 'Plan' },
          ],
        },
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'model-a',
          options: [
            { value: 'model-a', name: 'A' },
            { value: 'model-b', name: 'B' },
          ],
        },
      ],
    };
    expect(
      resolveEffectiveSessionChatDispatchConfig({
        dispatchConfig: { configOptionValues: { mode: 'plan', model: 'model-b' } },
        inheritedDispatchConfig: { modeId: 'default', modelId: 'model-a' },
        target: createSessionMeta(),
        capability,
      })
    ).toEqual({
      modeId: undefined,
      modelId: undefined,
      configOptionValues: { mode: 'plan', model: 'model-b' },
    });
  });

  it('drops old-model options on a model switch while preserving explicit options', () => {
    const capability: AcpCapabilityCacheEntry = {
      ...createAcpCapability(),
      models: [
        { modelId: 'model-a', name: 'A' },
        { modelId: 'model-b', name: 'B' },
      ],
      configOptions: [{ id: 'fast', name: 'Fast', type: 'boolean', currentValue: true }],
    };
    const inheritedDispatchConfig = {
      modelId: 'model-a',
      modeId: 'default',
      configOptionValues: { fast: true },
    };
    const resolve = (
      dispatchConfig: Parameters<
        typeof resolveEffectiveSessionChatDispatchConfig
      >[0]['dispatchConfig']
    ) =>
      resolveEffectiveSessionChatDispatchConfig({
        dispatchConfig,
        inheritedDispatchConfig,
        target: createSessionMeta(),
        capability,
      });
    expect(resolve({ modelId: 'model-b' })).toEqual({
      modelId: 'model-b',
      modeId: 'default',
      configOptionValues: undefined,
    });
    expect(resolve({ modelId: 'model-a' }).configOptionValues).toEqual({ fast: true });
    expect(resolve({}).configOptionValues).toEqual({ fast: true });
    expect(
      resolve({ modelId: 'model-b', configOptionValues: { fast: false } }).configOptionValues
    ).toEqual({ fast: false });
  });

  it('filters frozen inherited config against the resolved target agent kind', () => {
    const frozenInput = {
      cliType: 'builtin' as const,
      agentType: 'codex',
      modeId: 'plan',
      modelId: 'gpt-5',
      configOptionValues: { fast: true },
    };
    expect(
      resolveTurnDispatchConfigFromInputConfig(frozenInput, {
        id: 'claude',
        machineId: 'machine-id',
        name: 'Claude',
        cliType: 'builtin',
        agentType: 'claude',
        env: {},
      })
    ).toBeUndefined();
    expect(
      resolveTurnDispatchConfigFromInputConfig(frozenInput, {
        id: 'codex',
        machineId: 'machine-id',
        name: 'Codex',
        cliType: 'builtin',
        agentType: 'codex',
        env: {},
      })
    ).toMatchObject({
      modeId: 'plan',
      modelId: 'gpt-5',
      configOptionValues: { fast: true },
    });
  });

  it('resolves create current session id from explicit options before legacy env', () => {
    expect(
      resolveCreateCurrentSessionId({ currentSessionId: 'mcp-current-session' as SessionId }, {})
    ).toBe('mcp-current-session');
    expect(
      resolveCreateCurrentSessionId(
        { currentSessionId: 'mcp-current-session' as SessionId },
        { LODY_SESSION_ID: 'legacy-session' }
      )
    ).toBe('mcp-current-session');
    expect(resolveCreateCurrentSessionId({}, { LODY_SESSION_ID: 'legacy-session' })).toBe(
      'legacy-session'
    );
    expect(resolveCreateCurrentSessionId({}, {})).toBeUndefined();
  });

  it('rejects nested child sessions but accepts a root parent', () => {
    expect(() => assertSupportedParentDepth(undefined)).not.toThrow();
    expect(() => assertSupportedParentDepth({ parentSessionId: undefined })).not.toThrow();
    expect(() =>
      assertSupportedParentDepth({ parentSessionId: 'root-session' as SessionId })
    ).toThrow(/Nested child sessions are not supported.*root-session/);
  });

  it.each(['unconfirmed', 'interrupted'])(
    'keeps a dispatch pending when history sync is %s',
    async (outcome) => {
      const waitUntilMetaSynced = vi.fn(async () => true);
      const synced = await confirmDispatchSyncedBestEffort({
        backend: {
          waitUntilSynced: async () => {
            if (outcome === 'interrupted') throw new Error('transport down');
            return false;
          },
        },
        manager: { waitUntilMetaSynced },
        reason: 'session.chat',
      });
      expect(synced).toBe(false);
      expect(waitUntilMetaSynced).not.toHaveBeenCalled();
    }
  );

  it('keeps confirmed history eligible for dispatch when metadata lags', async () => {
    const synced = await confirmDispatchSyncedBestEffort({
      backend: { waitUntilSynced: async () => true },
      manager: { waitUntilMetaSynced: async () => false },
      reason: 'session.create',
    });
    expect(synced).toBe(true);
  });

  it.each(['archive', 'restore', 'delete'] as const)(
    'requires editing authority before CLI %s writes or cleanup',
    async (operation) => {
      const repo = await LoroRepo.create({});
      const id = 'read-only-target' as SessionId;
      const meta = createSessionMeta({
        id,
        isArchived: operation !== 'archive',
        title: 'Original',
      });
      await repo.upsertDocMeta(getSessionRoomId(id), meta);
      const manager = {
        repo,
        syncMetaOrThrow: async () => {},
        waitUntilMetaSynced: async () => true,
        cleanSessionDoc: async () => {},
      } as unknown as Parameters<typeof runSessionOperationWithSyncedMetadata>[0];
      const auth = { token: 'synthetic', userId: 'reader', machineId: 'caller' } as Parameters<
        typeof assertSessionManagementAccess
      >[0]['auth'];
      const workspace = { id: 'workspace' } as Parameters<
        typeof assertSessionManagementAccess
      >[0]['workspace'];
      let canEdit = false;
      const run = () =>
        runWithEncryptedCommandAccess(
          async () => (canEdit ? { allowed: true } : { allowed: false, reason: 'not_visible' }),
          () =>
            runSessionOperationWithSyncedMetadata(manager, id, operation, (targetId) =>
              assertSessionManagementAccess({ auth, workspace, manager, sessionId: targetId })
            )
        );
      try {
        await expect(run()).rejects.toMatchObject({
          code: 'SESSION_MANAGEMENT_DENIED',
          retryable: false,
        });
        expect((await repo.getDocMeta(getSessionRoomId(id)))?.meta).toEqual(meta);
        canEdit = true;
        await run();
        const entry = await repo.getDocMeta(getSessionRoomId(id));
        if (operation === 'delete') expect(isLoroRepoDocDeleted(entry)).toBe(true);
        else expect(entry?.meta.isArchived).toBe(operation === 'archive');
      } finally {
        await repo.destroy();
      }
    }
  );

  it.each(['archive', 'restore', 'delete'] as const)(
    'synchronizes the %s snapshot and changes only the selected containment tree',
    async (operation) => {
      const root = createSessionMeta({
        id: 'sync-root' as SessionId,
        isArchived: operation !== 'archive',
      });
      const child = createSessionMeta({
        id: 'sync-child' as SessionId,
        parentSessionId: root.id,
        isArchived: root.isArchived,
      });
      const opened = createSessionMeta({
        id: 'sync-opened' as SessionId,
        openedBySessionId: child.id,
        openedByRootSessionId: root.id,
        isArchived: root.isArchived,
      });
      const openedChild = createSessionMeta({
        id: 'sync-opened-child' as SessionId,
        parentSessionId: opened.id,
        isArchived: root.isArchived,
      });
      const directlyOpened = createSessionMeta({
        id: 'sync-directly-opened' as SessionId,
        openedBySessionId: root.id,
        isArchived: root.isArchived,
      });
      const independentSessions = [opened, openedChild, directlyOpened];
      const repo = await LoroRepo.create({});
      try {
        await repo.upsertDocMeta(getSessionRoomId(root.id), root);
        const started = Promise.withResolvers<void>();
        const sync = Promise.withResolvers<void>();
        let failSync = true;
        const cleaned: SessionId[] = [];
        const manager = {
          repo,
          syncMetaOrThrow: async () => {
            started.resolve();
            await sync.promise;
            if (failSync) throw new Error('metadata unavailable');
            for (const session of [child, ...independentSessions])
              await repo.upsertDocMeta(getSessionRoomId(session.id), session);
          },
          waitUntilMetaSynced: async () => true,
          cleanSessionDoc: async (id: SessionId) => {
            cleaned.push(id);
          },
        } as unknown as Parameters<typeof runSessionOperationWithSyncedMetadata>[0];
        const result = runSessionOperationWithSyncedMetadata(
          manager,
          root.id,
          operation,
          async () => {}
        );
        const rejected = expect(result).rejects.toThrow('metadata unavailable');
        await started.promise;
        expect((await repo.getDocMeta(getSessionRoomId(root.id)))?.meta).toEqual(root);
        sync.resolve();
        await rejected;
        expect((await repo.getDocMeta(getSessionRoomId(root.id)))?.meta).toEqual(root);
        expect(cleaned).toEqual([]);
        failSync = false;
        await expect(
          runSessionOperationWithSyncedMetadata(manager, root.id, operation, async () => {})
        ).resolves.toEqual([child.id]);
        for (const session of [root, child]) {
          const entry = await repo.getDocMeta(getSessionRoomId(session.id));
          if (operation === 'delete') {
            expect(isLoroRepoDocDeleted(entry)).toBe(true);
          } else {
            expect(isLoroRepoDocDeleted(entry)).toBe(false);
            expect(entry?.meta.isArchived).toBe(operation === 'archive');
            if (operation === 'archive') expect(entry?.meta.status).toEqual({ type: 'idle' });
          }
        }
        for (const session of independentSessions) {
          const entry = await repo.getDocMeta(getSessionRoomId(session.id));
          expect(isLoroRepoDocDeleted(entry)).toBe(false);
          expect(entry?.meta).toEqual(session);
        }
        expect(cleaned).toEqual(operation === 'delete' ? [child.id, root.id] : []);
      } finally {
        await repo.destroy();
      }
    }
  );

  it.each(['archive', 'restore', 'delete'] as const)(
    '%s rejects query failures and tombstoned roots before mutation',
    async (operation) => {
      const root = createSessionMeta({ isArchived: true });
      const repo = await LoroRepo.create({});
      try {
        await repo.upsertDocMeta(getSessionRoomId(root.id), root);
        const manager = {
          repo,
          syncMetaOrThrow: async () => {},
          waitUntilMetaSynced: async () => true,
          cleanSessionDoc: async () => {},
        } as unknown as Parameters<typeof runSessionOperationWithSyncedMetadata>[0];
        const getMeta = vi.spyOn(repo, 'getMeta').mockImplementationOnce(() => {
          throw new Error('flock query failed');
        });
        await expect(
          runSessionOperationWithSyncedMetadata(manager, root.id, operation, async () => {})
        ).rejects.toThrow('flock query failed');
        expect((await repo.getDocMeta(getSessionRoomId(root.id)))?.meta).toEqual(root);

        getMeta.mockReturnValueOnce(null as never);
        const listDoc = vi.spyOn(repo, 'listDoc').mockRejectedValueOnce(new Error('query failed'));
        await expect(
          runSessionOperationWithSyncedMetadata(manager, root.id, operation, async () => {})
        ).rejects.toThrow('query failed');
        expect((await repo.getDocMeta(getSessionRoomId(root.id)))?.meta).toEqual(root);
        getMeta.mockRestore();
        listDoc.mockRestore();
        await repo.deleteDoc(getSessionRoomId(root.id));
        await expect(
          runSessionOperationWithSyncedMetadata(manager, root.id, operation, async () => {})
        ).rejects.toThrow('Session metadata missing');
        expect(isLoroRepoDocDeleted(await repo.getDocMeta(getSessionRoomId(root.id)))).toBe(true);
      } finally {
        await repo.destroy();
      }
    }
  );

  it('retains the archived root when a child deletion fails and retries safely', async () => {
    const root = createSessionMeta({ isArchived: true });
    const child = createSessionMeta({
      id: 'child' as SessionId,
      parentSessionId: root.id,
      isArchived: true,
    });
    const repo = await LoroRepo.create({});
    try {
      for (const session of [root, child])
        await repo.upsertDocMeta(getSessionRoomId(session.id), session);
      const manager = {
        repo,
        syncMetaOrThrow: async () => {},
        waitUntilMetaSynced: async () => true,
        cleanSessionDoc: async () => {},
      } as unknown as Parameters<typeof runSessionOperationWithSyncedMetadata>[0];
      const deleteDoc = vi.spyOn(repo, 'deleteDoc').mockRejectedValueOnce(new Error('disk full'));
      await expect(
        runSessionOperationWithSyncedMetadata(manager, root.id, 'delete', async () => {})
      ).rejects.toThrow('disk full');
      for (const session of [root, child])
        expect((await repo.getDocMeta(getSessionRoomId(session.id)))?.meta).toEqual(session);
      deleteDoc.mockRestore();
      await runSessionOperationWithSyncedMetadata(manager, root.id, 'delete', async () => {});
      for (const session of [root, child])
        expect(isLoroRepoDocDeleted(await repo.getDocMeta(getSessionRoomId(session.id)))).toBe(
          true
        );
    } finally {
      await repo.destroy();
    }
  });

  it('refuses permanent deletion inside an agent session and enforces owner/admin permissions in CLI delete', async () => {
    const { assertCliSessionDeleteAllowed } = await import('./session');
    const root = createSessionMeta({ isArchived: true, userId: 'owner-user' });
    const unowned = createSessionMeta({
      id: 'unowned-root' as SessionId,
      isArchived: true,
      userId: undefined,
    });
    const child = createSessionMeta({
      id: 'child-tab' as SessionId,
      parentSessionId: root.id,
      userId: 'other-member',
      isArchived: true,
    });

    // Refused inside an agent session even for workspace owner.
    expect(() =>
      assertCliSessionDeleteAllowed({
        session: root,
        parentSession: undefined,
        currentUserId: 'owner-user',
        workspaceRole: 'owner',
        env: { LODY_SESSION_ID: 'agent-session-1' },
      })
    ).toThrow(/archive/i);

    // Conversation owner allowed (including child tab/side chat of their root).
    expect(() =>
      assertCliSessionDeleteAllowed({
        session: root,
        parentSession: undefined,
        currentUserId: 'owner-user',
        workspaceRole: 'member',
        env: {},
      })
    ).not.toThrow();
    expect(() =>
      assertCliSessionDeleteAllowed({
        session: child,
        parentSession: root,
        currentUserId: 'owner-user',
        workspaceRole: 'member',
        env: {},
      })
    ).not.toThrow();

    // Workspace owner & admin allowed for any session including unowned.
    for (const role of ['owner', 'admin'] as const) {
      expect(() =>
        assertCliSessionDeleteAllowed({
          session: unowned,
          parentSession: undefined,
          currentUserId: 'other-member',
          workspaceRole: role,
          env: {},
        })
      ).not.toThrow();
    }

    // Member denied on colleague's session, colleague's child (even if member created child), and unowned session.
    expect(() =>
      assertCliSessionDeleteAllowed({
        session: root,
        parentSession: undefined,
        currentUserId: 'other-member',
        workspaceRole: 'member',
        env: {},
      })
    ).toThrow(/owner|admin/i);
    expect(() =>
      assertCliSessionDeleteAllowed({
        session: child,
        parentSession: root,
        currentUserId: 'other-member',
        workspaceRole: 'member',
        env: {},
      })
    ).toThrow(/owner|admin/i);
    expect(() =>
      assertCliSessionDeleteAllowed({
        session: unowned,
        parentSession: undefined,
        currentUserId: 'other-member',
        workspaceRole: 'member',
        env: {},
      })
    ).toThrow(/owner|admin/i);
  });

  it('skips machine editing access check for verified workspace owner/admin in CLI delete while requiring it for plain members and unknown roles', async () => {
    const { assertCliSessionDeleteTargetAccess } = await import('./session');
    const root = createSessionMeta({ isArchived: true, userId: 'owner-user' });
    const repo = await LoroRepo.create({});
    try {
      await repo.upsertDocMeta(getSessionRoomId(root.id), root);
      const manager = { repo } as unknown as Parameters<
        typeof assertCliSessionDeleteTargetAccess
      >[0]['manager'];
      const assertManagement = vi.fn(async () => {
        throw new Error('machine_access_denied');
      });

      // Workspace admin skips machine access check and succeeds.
      await expect(
        assertCliSessionDeleteTargetAccess({
          manager,
          targetId: root.id,
          currentUserId: 'admin-user',
          workspaceRole: 'admin',
          env: {},
          assertManagementAccess: assertManagement,
        })
      ).resolves.toBeUndefined();
      expect(assertManagement).not.toHaveBeenCalled();

      // Plain member (even conversation owner) STILL runs machine access check and is refused without access.
      await expect(
        assertCliSessionDeleteTargetAccess({
          manager,
          targetId: root.id,
          currentUserId: 'owner-user',
          workspaceRole: 'member',
          env: {},
          assertManagementAccess: assertManagement,
        })
      ).rejects.toThrow('machine_access_denied');
      expect(assertManagement).toHaveBeenCalledTimes(1);

      // Unknown / empty role is NOT admin and still requires machine access.
      await expect(
        assertCliSessionDeleteTargetAccess({
          manager,
          targetId: root.id,
          currentUserId: 'admin-user',
          workspaceRole: '',
          env: {},
          assertManagementAccess: assertManagement,
        })
      ).rejects.toThrow('machine_access_denied');
      expect(assertManagement).toHaveBeenCalledTimes(2);

      // Admin still cannot delete inside an agent session.
      await expect(
        assertCliSessionDeleteTargetAccess({
          manager,
          targetId: root.id,
          currentUserId: 'admin-user',
          workspaceRole: 'admin',
          env: { LODY_SESSION_ID: 'agent-1' },
          assertManagementAccess: assertManagement,
        })
      ).rejects.toThrow(/archive/i);
    } finally {
      await repo.destroy();
    }
  });

  it('uses verified encrypted ledger role (never server workspace.role) for E2EE CLI delete and re-reads role per check', async () => {
    const { assertCliSessionDeleteTargetAccess } = await import('./session');
    const root = createSessionMeta({ isArchived: true, userId: 'owner-user' });
    const repo = await LoroRepo.create({});
    try {
      await repo.upsertDocMeta(getSessionRoomId(root.id), root);
      let verifiedRole: 'owner' | 'admin' | 'member' | 'guest' | null = null;
      const manager = {
        repo,
        isEncryptedWorkspace: () => true,
        getVerifiedEncryptedMemberRole: async () => verifiedRole,
      } as unknown as Parameters<typeof assertCliSessionDeleteTargetAccess>[0]['manager'];
      const assertManagement = vi.fn(async () => {
        throw new Error('machine_access_denied');
      });

      // Unverified server workspace.role says 'admin', but verified ledger role is null -> must require machine access.
      await expect(
        assertCliSessionDeleteTargetAccess({
          manager,
          targetId: root.id,
          currentUserId: 'admin-user',
          workspaceRole: 'admin',
          env: {},
          assertManagementAccess: assertManagement,
        })
      ).rejects.toThrow('machine_access_denied');
      expect(assertManagement).toHaveBeenCalledTimes(1);

      // Once verified ledger role is 'admin', machine access check is skipped.
      verifiedRole = 'admin';
      await expect(
        assertCliSessionDeleteTargetAccess({
          manager,
          targetId: root.id,
          currentUserId: 'admin-user',
          workspaceRole: 'member',
          env: {},
          assertManagementAccess: assertManagement,
        })
      ).resolves.toBeUndefined();
      expect(assertManagement).toHaveBeenCalledTimes(1);

      // Demoted in ledger before write -> next call refuses.
      verifiedRole = 'member';
      await expect(
        assertCliSessionDeleteTargetAccess({
          manager,
          targetId: root.id,
          currentUserId: 'admin-user',
          workspaceRole: 'admin',
          env: {},
          assertManagementAccess: assertManagement,
        })
      ).rejects.toThrow('machine_access_denied');
      expect(assertManagement).toHaveBeenCalledTimes(2);
    } finally {
      await repo.destroy();
    }
  });

  it('returns null from resolveVerifiedEncryptedMemberRole when upgrade is required, workspace is locked/missing key, refresh fails, or member was demoted/removed remotely', async () => {
    const { resolveVerifiedEncryptedMemberRole } = await import('@/lib/e2ee/workspace-legacy');

    // 1. Upgrade required -> null (never trusts stale role).
    await expect(
      resolveVerifiedEncryptedMemberRole({
        isClosed: () => false,
        refreshAndConfirm: async () => true,
        readStatus: async () => ({
          upgradeRequired: 42,
          hasCurrentKey: true,
          membershipId: 'm-1',
        }),
        readLedgerRole: async () => 'admin',
      })
    ).resolves.toBeNull();

    // 2. No current key (locked / waiting for key) -> null.
    await expect(
      resolveVerifiedEncryptedMemberRole({
        isClosed: () => false,
        refreshAndConfirm: async () => true,
        readStatus: async () => ({
          upgradeRequired: null,
          hasCurrentKey: false,
          membershipId: 'm-1',
        }),
        readLedgerRole: async () => 'owner',
      })
    ).resolves.toBeNull();

    // 3. Fresh ledger refresh fails / cannot be confirmed -> null.
    await expect(
      resolveVerifiedEncryptedMemberRole({
        isClosed: () => false,
        refreshAndConfirm: async () => false,
        readStatus: async () => ({
          upgradeRequired: null,
          hasCurrentKey: true,
          membershipId: 'm-1',
        }),
        readLedgerRole: async () => 'admin',
      })
    ).resolves.toBeNull();

    // 4. Demoted or removed remotely since workspace was opened -> fresh catch-up sees member/null.
    let remoteRole: 'owner' | 'admin' | 'member' | 'guest' | null = 'admin';
    const readFresh = () =>
      resolveVerifiedEncryptedMemberRole({
        isClosed: () => false,
        refreshAndConfirm: async () => true,
        readStatus: async () => ({
          upgradeRequired: null,
          hasCurrentKey: true,
          membershipId: 'm-1',
        }),
        readLedgerRole: async () => remoteRole,
      });
    await expect(readFresh()).resolves.toBe('admin');
    remoteRole = 'member';
    await expect(readFresh()).resolves.toBe('member');
    remoteRole = null;
    await expect(readFresh()).resolves.toBeNull();
  });

  it('accepts only a ledger confirmation that started after readVerifiedMemberRole was called', async () => {
    const { isAuthorityConfirmedSince, resolveVerifiedEncryptedMemberRole } =
      await import('@/lib/e2ee/workspace-legacy');
    const earlierStart = { wall: 1000, monotonic: 100n };
    const requestedAt = { wall: 1001, monotonic: 200n };
    const freshStart = { wall: 1002, monotonic: 300n };

    // An earlier background refresh finishing after our call must NOT count as confirmed if our round failed.
    expect(isAuthorityConfirmedSince(earlierStart, requestedAt)).toBe(false);
    expect(isAuthorityConfirmedSince(undefined, requestedAt)).toBe(false);
    expect(isAuthorityConfirmedSince(freshStart, requestedAt)).toBe(true);

    await expect(
      resolveVerifiedEncryptedMemberRole({
        isClosed: () => false,
        refreshAndConfirm: async () => isAuthorityConfirmedSince(earlierStart, requestedAt),
        readStatus: async () => ({
          upgradeRequired: null,
          hasCurrentKey: true,
          membershipId: 'm-1',
        }),
        readLedgerRole: async () => 'admin',
      })
    ).resolves.toBeNull();
  });

  it('fetches plain workspace role once before preflight and once before the first write across a multi-child delete', async () => {
    const { assertCliSessionDeleteTargetAccess } = await import('./session');
    const repo = await LoroRepo.create({});
    const rootId = 'plain-root' as SessionId;
    const childIds = ['plain-c1', 'plain-c2', 'plain-c3', 'plain-c4'] as SessionId[];
    await repo.upsertDocMeta(getSessionRoomId(rootId), {
      id: rootId,
      title: 'Root',
      userId: 'other-user',
      machineId: 'm1',
      isArchived: true,
      createdAt: '2026-12-01T00:00:00.000Z',
    });
    for (const cid of childIds) {
      await repo.upsertDocMeta(getSessionRoomId(cid), {
        id: cid,
        parentSessionId: rootId,
        title: cid,
        userId: 'other-user',
        machineId: 'm1',
        isArchived: true,
        createdAt: '2026-12-01T00:01:00.000Z',
      });
    }
    const manager = {
      repo,
      sync: async () => {},
      syncMetaOrThrow: async () => {},
      waitUntilMetaSynced: async () => true,
      flush: async () => {},
      cleanSessionDoc: async () => {},
    } as unknown as LoroDocumentManager;

    try {
      let fetchCalls = 0;
      let cachedRole: string | null = null;
      await runSessionOperationWithSyncedMetadata(
        manager,
        rootId,
        'delete',
        async (targetId) => {
          await assertCliSessionDeleteTargetAccess({
            manager,
            targetId,
            currentUserId: 'admin-user',
            workspaceRole: cachedRole,
            env: {},
            assertManagementAccess: async () => {
              throw new Error('no machine access');
            },
          });
        },
        {
          onBeforePhase: async () => {
            fetchCalls += 1;
            cachedRole = 'admin';
          },
        }
      );
      expect(fetchCalls).toBe(2);
      expect(isLoroRepoDocDeleted(await repo.getDocMeta(getSessionRoomId(rootId)))).toBe(true);
      for (const cid of childIds) {
        expect(isLoroRepoDocDeleted(await repo.getDocMeta(getSessionRoomId(cid)))).toBe(true);
      }
    } finally {
      await repo.destroy();
    }
  });

  it('filters local project candidates to authorized project ids before selection', () => {
    const authorizedProject = {
      id: 'authorized-project',
      name: 'shared',
      rootPath: '/workspace/shared',
    };
    const unauthorizedProject = {
      id: 'unauthorized-project',
      name: 'private',
      rootPath: '/workspace/private',
    };

    expect(
      filterAuthorizedLocalProjectCandidates(
        [authorizedProject, unauthorizedProject],
        new Set(['authorized-project'])
      )
    ).toEqual([authorizedProject]);
  });

  it('marks local project refs for worktree session creation', async () => {
    const rootPath = mkdtempSync(path.join(os.tmpdir(), 'lody-session-git-project-'));
    try {
      execFileSync('git', ['init'], { cwd: rootPath, stdio: 'ignore' });
      execFileSync(
        'git',
        [
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.com',
          'commit',
          '--allow-empty',
          '-m',
          'init',
        ],
        { cwd: rootPath, stdio: 'ignore' }
      );
      const syncFlockDocOrThrow = vi.fn(async () => undefined);
      const manager = {
        syncFlockDocOrThrow,
        repo: {
          getDocMeta: vi.fn(async () => ({
            meta: {
              localProjects: {
                'local-project-1': {
                  id: 'local-project-1',
                  name: 'lody',
                  rootPath,
                  createdAtMs: 1,
                },
              },
            },
          })),
          openFlockDoc: vi.fn(async () => ({
            flock: {
              scan: () => [],
            },
          })),
        },
      } as unknown as Parameters<typeof resolveLocalProjectRefOrThrow>[0];

      await expect(
        resolveLocalProjectRefOrThrow(
          manager,
          'workspace-1' as WorkspaceId,
          'machine-id' as MachineId,
          'lody',
          undefined,
          true
        )
      ).resolves.toMatchObject({
        kind: 'local',
        localProjectId: 'local-project-1',
        useWorktree: true,
      });
      expect(syncFlockDocOrThrow).toHaveBeenCalledWith(
        getMachineFlockDocId('workspace-1' as WorkspaceId, 'machine-id' as MachineId),
        expect.objectContaining({ reason: 'session.local-projects:machine-id' })
      );

      await expect(
        resolveLocalProjectRefOrThrow(
          manager,
          'workspace-1' as WorkspaceId,
          'machine-id' as MachineId,
          'lody'
        )
      ).resolves.toEqual({
        kind: 'local',
        localProjectId: 'local-project-1',
      });
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it('resolves a local project from the replica when Flock freshness sync fails', async () => {
    const syncFlockDocOrThrow = vi.fn(async () => {
      throw new Error('Streams sync failed: network_error');
    });
    const manager = {
      syncFlockDocOrThrow,
      repo: {
        getDocMeta: vi.fn(async () => ({
          meta: {
            localProjects: {
              'local-project-1': {
                id: 'local-project-1',
                name: 'lody',
                rootPath: '/workspace/lody',
                createdAtMs: 1,
              },
            },
          },
        })),
        openFlockDoc: vi.fn(async () => ({
          flock: {
            scan: () => [],
          },
        })),
      },
    } as unknown as Parameters<typeof resolveLocalProjectRefOrThrow>[0];

    await expect(
      resolveLocalProjectRefOrThrow(
        manager,
        'workspace-1' as WorkspaceId,
        'machine-id' as MachineId,
        'lody'
      )
    ).resolves.toEqual({
      kind: 'local',
      localProjectId: 'local-project-1',
    });
    expect(syncFlockDocOrThrow).toHaveBeenCalled();
  });

  it('does not synthesize a branch for non-git local projects', async () => {
    const rootPath = mkdtempSync(path.join(os.tmpdir(), 'lody-session-non-git-'));
    try {
      expect(await resolveLocalProjectBranchForCreate({ rootPath })).toBeUndefined();
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it('does not capture the current branch for a direct local project session', async () => {
    const rootPath = mkdtempSync(path.join(os.tmpdir(), 'lody-session-direct-local-'));
    try {
      execFileSync('git', ['init', '-b', 'main'], { cwd: rootPath, stdio: 'ignore' });
      execFileSync(
        'git',
        [
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.com',
          'commit',
          '--allow-empty',
          '-m',
          'init',
        ],
        { cwd: rootPath, stdio: 'ignore' }
      );

      await expect(resolveLocalProjectBranchForCreate({ rootPath })).resolves.toBeUndefined();
      await expect(
        resolveLocalProjectBranchForCreate({ rootPath }, undefined, { requireGit: true })
      ).resolves.toBe('main');
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it('rejects worktrees for non-git local projects', async () => {
    const rootPath = mkdtempSync(path.join(os.tmpdir(), 'lody-session-non-git-'));
    try {
      await expect(
        resolveLocalProjectBranchForCreate({ rootPath }, undefined, { requireGit: true })
      ).rejects.toThrow(/--worktree/);
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it('rejects explicit branches for non-git local projects', async () => {
    const rootPath = mkdtempSync(path.join(os.tmpdir(), 'lody-session-non-git-'));
    try {
      await expect(
        resolveLocalProjectBranchForCreate({ rootPath }, 'feature/test')
      ).rejects.toThrow(/not a git repository/);
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it('does not synthesize a branch for an empty git repository', async () => {
    const rootPath = mkdtempSync(path.join(os.tmpdir(), 'lody-session-empty-git-'));
    try {
      execFileSync('git', ['init', '-b', 'main'], { cwd: rootPath, stdio: 'ignore' });

      await expect(resolveLocalProjectBranchForCreate({ rootPath })).resolves.toBeUndefined();
      await expect(
        resolveLocalProjectBranchForCreate({ rootPath }, undefined, { requireGit: true })
      ).rejects.toThrow(/does not have a branch to use as a worktree base/);
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it('rejects an explicit missing branch before session creation', async () => {
    const rootPath = mkdtempSync(path.join(os.tmpdir(), 'lody-session-git-'));
    try {
      execFileSync('git', ['init', '-b', 'main'], { cwd: rootPath, stdio: 'ignore' });
      execFileSync(
        'git',
        [
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.com',
          'commit',
          '--allow-empty',
          '-m',
          'init',
        ],
        { cwd: rootPath, stdio: 'ignore' }
      );

      await expect(
        resolveLocalProjectBranchForCreate({ rootPath }, 'feature/missing')
      ).rejects.toThrow('Local project branch not found: feature/missing');
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it('binds a local origin without product-cloud repository registration', () => {
    expect(
      resolveLocalProjectCreateGitContext({
        gitState: createLocalProjectGitState(),
        useWorktree: true,
      })
    ).toEqual({ branch: 'main', githubRepoFullName: 'loro-dev/lody' });
  });

  it('binds the GitHub repository of a direct local session without capturing its branch', () => {
    expect(
      resolveLocalProjectCreateGitContext({
        gitState: createLocalProjectGitState(),
      })
    ).toEqual({ githubRepoFullName: 'loro-dev/lody' });
  });

  it('keeps a non-GitHub local origin without a GitHub identity', () => {
    expect(
      resolveLocalProjectCreateGitContext({
        gitState: createLocalProjectGitState({ githubRepoFullName: null }),
        useWorktree: true,
      })
    ).toEqual({ branch: 'main' });
  });

  it('resolves a requested branch selector alongside the repository identity', () => {
    const remoteSelector = createLocalProjectBranchSelector({
      kind: 'remote',
      remoteName: 'origin',
      branchName: 'feature/session',
    });
    expect(
      resolveLocalProjectCreateGitContext({
        gitState: createLocalProjectGitState({
          branches: ['main', remoteSelector],
          currentBranch: 'main',
        }),
        requestedBranch: 'feature/session',
      })
    ).toEqual({ branch: remoteSelector, githubRepoFullName: 'loro-dev/lody' });
    expect(() =>
      resolveLocalProjectCreateGitContext({
        gitState: createLocalProjectGitState(),
        requestedBranch: 'feature/missing',
      })
    ).toThrow('Local project branch not found: feature/missing');
  });

  it('preflights local --branch existence and --new-branch collisions without blocking remote twins', () => {
    expect(() =>
      resolveLocalProjectCreateGitContext({
        gitState: createLocalProjectGitState({ branches: ['lody:branch:local:main'] }),
        requestedBranch: 'feat/unpushed',
        useWorktree: true,
      })
    ).toThrow(/BRANCH_NOT_FOUND: Local project branch not found: feat\/unpushed/);

    for (const colliding of ['main', 'main/sub']) {
      expect(() =>
        resolveLocalProjectCreateGitContext({
          gitState: createLocalProjectGitState({ branches: ['lody:branch:local:main'] }),
          newBranch: colliding,
          useWorktree: true,
        })
      ).toThrow(/BRANCH_ALREADY_EXISTS:/);
    }

    // Remote twin `origin/main` paired with `lody:branch:local:main` must not falsely
    // trigger a local ref-namespace prefix collision against `--new-branch origin`.
    expect(
      resolveLocalProjectCreateGitContext({
        gitState: createLocalProjectGitState({
          branches: ['lody:branch:local:main', 'origin/main'],
          currentBranch: 'lody:branch:local:main',
          defaultBranch: 'lody:branch:local:main',
          githubRepoFullName: null,
        }),
        newBranch: 'origin',
        useWorktree: true,
      })
    ).toEqual({
      branch: 'lody:branch:local:main',
      newBranch: 'origin',
    });

    expect(() =>
      resolveLocalProjectCreateGitContext({
        gitState: { git: false },
        newBranch: 'feat/x',
      })
    ).toThrow(/Cannot use --new-branch with a local project that is not a git repository/);
  });

  it('downgrades session activity timestamp write failures to warnings', async () => {
    const warn = vi.fn();

    await expect(
      updateSessionActivityTimestampsBestEffort(
        {
          repo: {
            getDocMeta: vi.fn(async () => undefined),
            upsertDocMeta: vi.fn(async () => {
              throw new Error('write failed');
            }),
          },
        },
        'session-1',
        { warn }
      )
    ).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Failed to update session activity timestamps for session-1')
    );
  });

  it('rolls CLI child activity, not read receipts or unread, up to the parent session', async () => {
    const parentId = 'parent-session' as SessionId;
    const childId = 'child-session' as SessionId;
    const parentRoomId = getSessionRoomId(parentId);
    const childRoomId = getSessionRoomId(childId);
    // The parent tab has its own unread output at 100 that nobody has read yet.
    const metaByRoom = new Map<string, Partial<SessionMeta>>([
      [childRoomId, { parentSessionId: parentId }],
      [parentRoomId, { lastMessageAt: 100, unreadMessageAt: 100, lastReadAt: 90 }],
    ]);

    await updateSessionActivityTimestamps(
      {
        repo: {
          getDocMeta: vi.fn(async (roomId: string) => ({ meta: metaByRoom.get(roomId) })),
          upsertDocMeta: vi.fn(async (roomId: string, patch: Partial<SessionMeta>) => {
            metaByRoom.set(roomId, { ...metaByRoom.get(roomId), ...patch });
          }),
        },
      },
      childId
    );

    const nowMs = metaByRoom.get(childRoomId)?.lastMessageAt;
    expect(typeof nowMs).toBe('number');
    expect(metaByRoom.get(childRoomId)).toMatchObject({ lastMessageAt: nowMs, lastReadAt: nowMs });
    expect(metaByRoom.get(parentRoomId)).toEqual({
      lastMessageAt: nowMs,
      unreadMessageAt: 100,
      lastReadAt: 90,
    });
  });

  it('does not move CLI parent activity timestamps backwards', async () => {
    const parentId = 'parent-session' as SessionId;
    const childId = 'child-session' as SessionId;
    const parentRoomId = getSessionRoomId(parentId);
    const childRoomId = getSessionRoomId(childId);
    const upsertDocMeta = vi.fn(async () => undefined);

    await updateSessionActivityTimestamps(
      {
        repo: {
          getDocMeta: vi.fn(async (roomId: string) => {
            if (roomId === childRoomId) {
              return { meta: { parentSessionId: parentId } };
            }
            if (roomId === parentRoomId) {
              return {
                meta: {
                  lastMessageAt: Number.MAX_SAFE_INTEGER,
                  lastReadAt: Number.MAX_SAFE_INTEGER,
                },
              };
            }
            return undefined;
          }),
          upsertDocMeta,
        },
      },
      childId
    );

    expect(upsertDocMeta).toHaveBeenCalledWith(
      childRoomId,
      expect.objectContaining({
        lastMessageAt: expect.any(Number),
        lastReadAt: expect.any(Number),
      })
    );
    expect(upsertDocMeta).not.toHaveBeenCalledWith(parentRoomId, expect.anything());
  });

  it('preserves prior human unread state and read receipts on delegated quiet activity updates', async () => {
    const parentId = 'parent-session' as SessionId;
    const childId = 'child-session' as SessionId;
    const parentRoomId = getSessionRoomId(parentId);
    const childRoomId = getSessionRoomId(childId);
    const metaByRoom = new Map<string, Partial<SessionMeta>>([
      [childRoomId, { parentSessionId: parentId, lastMessageAt: 1_000, lastReadAt: 500 }],
      [parentRoomId, { lastMessageAt: 1_000, lastReadAt: 500 }],
    ]);

    await updateSessionActivityTimestamps(
      {
        repo: {
          getDocMeta: vi.fn(async (roomId: string) => ({ meta: metaByRoom.get(roomId) })),
          upsertDocMeta: vi.fn(async (roomId: string, patch: Partial<SessionMeta>) => {
            metaByRoom.set(roomId, { ...metaByRoom.get(roomId), ...patch });
          }),
        },
      },
      childId,
      { skipReadReceipt: true, alertUser: false }
    );

    expect(metaByRoom.get(childRoomId)).toMatchObject({
      unreadMessageAt: 1_000,
      lastReadAt: 500,
    });
    expect(metaByRoom.get(childRoomId)?.lastMessageAt).toBeGreaterThan(1_000);
    expect(metaByRoom.get(parentRoomId)).toMatchObject({
      unreadMessageAt: 1_000,
      lastReadAt: 500,
    });
    expect(metaByRoom.get(parentRoomId)?.lastMessageAt).toBeGreaterThan(1_000);
  });

  it('builds transcript entries from visible user and assistant content only', () => {
    expect(
      toSessionTranscriptEntries([
        createHistoryEntry({
          id: 'system-entry',
          role: 'system',
          items: [{ type: 'text', text: 'ignore system turn' }],
        }),
        createHistoryEntry({
          id: 'user-entry',
          role: 'user',
          items: [
            {
              type: 'image',
              imageId: 'image-1',
              mimeType: 'image/png',
              fileName: 'diagram.png',
              sizeBytes: 1,
            },
            { type: 'text', text: 'Explain this output' },
          ],
        }),
        createHistoryEntry({
          id: 'assistant-entry',
          role: 'assistant',
          items: [
            { type: 'thought', text: 'internal reasoning' },
            { type: 'tool_call', toolCallId: 'tool-1', status: 'completed' },
            { type: 'text', text: 'Final answer' },
            { type: 'text', text: 'Second paragraph' },
            { type: 'tool_call', toolCallId: 'tool-2', status: 'completed' },
          ],
        }),
      ])
    ).toEqual([
      {
        index: 1,
        id: 'user-entry',
        role: 'user',
        timestamp: '2026-03-12T00:00:00.000Z',
        text: '[image: diagram.png]\n\nExplain this output',
      },
      {
        index: 2,
        id: 'assistant-entry',
        role: 'assistant',
        timestamp: '2026-03-12T00:00:00.000Z',
        text: 'Second paragraph',
      },
    ]);
  });

  it('renders the visible assistant completion for human --wait output', () => {
    expect(
      renderAssistantTurnCompletion([
        { type: 'thought', text: 'internal' },
        { type: 'text', text: 'First draft' },
        { type: 'tool_call', toolCallId: 'tool-1', status: 'completed' },
        { type: 'text', text: 'Final answer' },
      ])
    ).toBe('Final answer');
    expect(renderAssistantTurnCompletion([{ type: 'tool_call', toolCallId: 'tool-1' }])).toBe(
      'No visible assistant reply found.'
    );
  });

  it('waits only when --wait is explicit, independently of JSON output', () => {
    expect(shouldWaitForSessionCompletion({})).toBe(false);
    expect(shouldWaitForSessionCompletion({ json: true })).toBe(false);
    expect(shouldWaitForSessionCompletion({ jsonl: true })).toBe(false);
    expect(shouldWaitForSessionCompletion({ wait: true, json: true })).toBe(true);
  });

  it('validates session chat delivery mode options, conflicts, and steer+wait rejections', () => {
    expect(resolveChatDeliveryMode({})).toBe('queue');
    expect(resolveChatDeliveryMode({ deliveryMode: 'queue' })).toBe('queue');
    expect(resolveChatDeliveryMode({ deliveryMode: 'steer' })).toBe('steer');
    expect(resolveChatDeliveryMode({ steer: true })).toBe('steer');
    expect(resolveChatDeliveryMode({ steer: true, deliveryMode: 'steer' })).toBe('steer');
    expect(resolveChatDeliveryMode({ deliveryMode: 'queue', wait: true })).toBe('queue');

    expect(resolveChatDeliveryMode({ deliveryMode: 'interrupt' })).toBe('interrupt');
    expect(resolveChatDeliveryMode({ deliveryMode: 'interrupt', wait: true })).toBe('interrupt');
    expect(() => resolveChatDeliveryMode({ deliveryMode: 'interrupt', steer: true })).toThrow(
      'Cannot combine --steer with --delivery-mode interrupt.'
    );
    expect(() => resolveChatDeliveryMode({ deliveryMode: '   ' })).toThrow(
      'Invalid --delivery-mode value:'
    );
    expect(() => resolveChatDeliveryMode({ steer: true, deliveryMode: 'queue' })).toThrow(
      'Cannot combine --steer with --delivery-mode queue.'
    );
    expect(() => resolveChatDeliveryMode({ steer: true, wait: true })).toThrow(
      'Cannot combine --wait with steer delivery'
    );
    expect(() => resolveChatDeliveryMode({ deliveryMode: 'steer', wait: true })).toThrow(
      'Cannot combine --wait with steer delivery'
    );
  });
});

describe('delegated machine access', () => {
  // A synthetic model of the hosted rules. `reach` is one user's own access:
  // owned, or shared (and, with a project, the project shared too).
  const machines: Record<string, { owner: string; shared: boolean; sharedProjects?: string[] }> = {
    'owner-private': { owner: 'owner', shared: false },
    'owner-shared': { owner: 'owner', shared: true },
    'peer-shared': { owner: 'peer', shared: true, sharedProjects: ['public-project'] },
    'peer-private': { owner: 'peer', shared: false },
  };
  const tokenUser = 'owner';
  const reach = (
    userId: string,
    machineId: string,
    localProjectId?: string
  ): MachineAccessCheckResult => {
    const machine = machines[machineId];
    if (!machine) return { allowed: false, reason: 'machine_not_registered' };
    if (machine.owner === userId) return { allowed: true };
    if (!machine.shared) return { allowed: false, reason: 'not_visible' };
    if (localProjectId && !machine.sharedProjects?.includes(localProjectId))
      return { allowed: false, reason: 'project_not_shared' };
    return { allowed: true };
  };
  const legacyReaders: MachineAccessReaders = {
    delegated: async () => null,
    asTokenUser: async (input) => reach(tokenUser, input.machineId, input.localProjectId),
    asServedRequester: async (input) =>
      machines[input.machineId]?.owner === tokenUser
        ? reach(input.requesterUserId, input.machineId, input.localProjectId)
        : { allowed: false, reason: 'not_visible' },
  };
  const hostedReaders: MachineAccessReaders = {
    ...legacyReaders,
    delegated: async (input) => {
      const owner = reach(tokenUser, input.machineId, input.localProjectId);
      return owner.allowed
        ? reach(input.requesterUserId, input.machineId, input.localProjectId)
        : owner;
    },
  };
  const read =
    (readers: MachineAccessReaders) =>
    (requesterUserId: string, machineId: string, localProjectId?: string) =>
      readDelegatedMachineAccess(
        {
          token: 'synthetic-token',
          tokenUserId: tokenUser,
          workspaceId: 'workspace',
          machineId,
          requesterUserId,
          ...(localProjectId ? { localProjectId } : {}),
        },
        readers
      );

  it.each([
    ['hosted', hostedReaders],
    ['legacy', legacyReaders],
  ] as const)(
    'reaches every machine and project the executing owner may use (%s backend)',
    async (_backend, readers) => {
      const check = read(readers);
      expect(await check('owner', 'owner-private')).toEqual({ allowed: true });
      expect(await check('owner', 'peer-shared')).toEqual({ allowed: true });
      expect(await check('owner', 'peer-shared', 'public-project')).toEqual({ allowed: true });
      expect(await check('owner', 'peer-shared', 'private-project')).toEqual({
        allowed: false,
        reason: 'project_not_shared',
      });
      expect(await check('owner', 'peer-private')).toEqual({
        allowed: false,
        reason: 'not_visible',
      });
    }
  );

  it.each([
    ['hosted', hostedReaders],
    ['legacy', legacyReaders],
  ] as const)(
    'never widens a teammate driving the owner machine beyond their own reach (%s backend)',
    async (_backend, readers) => {
      const check = read(readers);
      expect(await check('teammate', 'owner-shared')).toEqual({ allowed: true });
      expect(await check('teammate', 'owner-private')).toEqual({
        allowed: false,
        reason: 'not_visible',
      });
      expect(await check('teammate', 'peer-private')).toEqual({
        allowed: false,
        reason: 'not_visible',
      });
    }
  );

  it("lets a teammate reach a third person's shared machine once the backend checks both users", async () => {
    expect(await read(hostedReaders)('teammate', 'peer-shared', 'public-project')).toEqual({
      allowed: true,
    });
    // The fallback cannot check the teammate on a machine the owner does not own.
    expect(await read(legacyReaders)('teammate', 'peer-shared', 'public-project')).toEqual({
      allowed: false,
      reason: 'not_visible',
    });
  });
});

describe('MCP selection at turn authoring', () => {
  it('freezes project defaults and honors explicit opt-out through subsequent resolution', async () => {
    const repo = await LoroRepo.create({});
    try {
      const workspaceId = 'workspace-mcp' as WorkspaceId;
      const project = { kind: 'github' as const, repoFullName: 'Example/Repo', branch: 'main' };
      const key = getProjectMcpKey(project);
      if (!key) throw new Error('Expected a project identity');
      const handle = await repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
      for (const id of ['global', 'project']) {
        writeWorkspaceMcpServerToFlock(handle.flock, {
          id: id as import('@lody/shared').McpServerId,
          name: id,
          transport: 'stdio',
          connection: { transport: 'stdio', command: 'synthetic' },
          enabledByDefault: id === 'global',
          createdAt: 1,
          updatedAt: 1,
        });
      }
      handle.flock.set(workspaceFlockKeys.projectMcpDefault(key), {
        ids: ['project' as import('@lody/shared').McpServerId],
      });
      handle.flock.commit();
      const manager = {
        repo,
        syncFlockDocOrThrow: async () => {
          await repo.flush();
        },
      } as unknown as import('../lib/loro/doc').LoroDocumentManager;
      const args = {
        manager,
        workspaceId,
        project,
        agentConfig: {
          id: 'agent',
          name: 'Synthetic',
          machineId: 'machine',
          cliType: 'custom',
          agentType: 'claude',
        } as AgentConfigMeta,
        dispatchConfig: {},
      };
      const frozen = await resolveEffectiveSessionCreateDispatchConfig(args);
      expect(frozen.mcpServerIds).toEqual(['project']);
      handle.flock.set(workspaceFlockKeys.projectMcpDefault(key), { ids: [] });
      handle.flock.commit();
      expect(
        (await resolveEffectiveSessionCreateDispatchConfig({ ...args, dispatchConfig: frozen }))
          .mcpServerIds
      ).toEqual(['project']);
      expect((await resolveEffectiveSessionCreateDispatchConfig(args)).mcpServerIds).toEqual([]);
      expect(
        (await resolveEffectiveSessionCreateDispatchConfig({ ...args, project: undefined }))
          .mcpServerIds
      ).toEqual(['global']);
      expect(
        (
          await resolveEffectiveSessionCreateDispatchConfig({
            ...args,
            project: undefined,
            dispatchConfig: { mcpServerIds: [] },
          })
        ).mcpServerIds
      ).toEqual([]);
      const unavailable = {
        repo,
        syncFlockDocOrThrow: async () => {
          throw new Error('catalog unavailable');
        },
      } as unknown as import('../lib/loro/doc').LoroDocumentManager;
      await expect(
        resolveEffectiveSessionCreateDispatchConfig({ ...args, manager: unavailable })
      ).rejects.toThrow('catalog unavailable');
      expect(
        (
          await resolveEffectiveSessionCreateDispatchConfig({
            ...args,
            manager: unavailable,
            dispatchConfig: { mcpServerIds: [] },
          })
        ).mcpServerIds
      ).toEqual([]);
    } finally {
      await repo.destroy();
    }
  });

  it('isolates per-machine MCP defaults across Mac and Windows and keeps project defaults ahead of machine defaults', async () => {
    const repo = await LoroRepo.create({});
    try {
      const workspaceId = 'workspace-mcp-machines' as WorkspaceId;
      const project = { kind: 'github' as const, repoFullName: 'Example/Repo', branch: 'main' };
      const projectKey = getProjectMcpKey(project);
      if (!projectKey) throw new Error('Expected a project identity');
      const workspaceHandle = await repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
      for (const id of ['mac', 'win', 'shared', 'project']) {
        writeWorkspaceMcpServerToFlock(workspaceHandle.flock, {
          id: id as import('@lody/shared').McpServerId,
          name: id,
          transport: 'stdio',
          connection: { transport: 'stdio', command: `mcp-${id}` },
          enabledByDefault: id === 'shared',
          createdAt: 1,
          updatedAt: 1,
        });
      }
      const setMachineDefault = async (machineId: string, ids: string[]) => {
        const handle = await repo.openFlockDoc(
          getMachineFlockDocId(workspaceId, machineId as MachineId)
        );
        handle.flock.set(machineFlockKeys.mcpDefault(), { ids });
        handle.flock.commit();
      };
      await setMachineDefault('mac-machine', ['mac']);
      await setMachineDefault('win-machine', ['win']);

      const manager = {
        repo,
        syncFlockDocOrThrow: async () => {
          await repo.flush();
        },
      } as unknown as import('../lib/loro/doc').LoroDocumentManager;
      const resolveFor = async (machineId: string) =>
        (
          await resolveEffectiveSessionCreateDispatchConfig({
            manager,
            workspaceId,
            project,
            agentConfig: {
              id: `agent-${machineId}`,
              name: 'Synthetic',
              machineId,
              cliType: 'custom',
              agentType: 'claude',
            } as AgentConfigMeta,
            dispatchConfig: {},
          })
        ).mcpServerIds;

      expect(await resolveFor('mac-machine')).toEqual(['mac']);
      expect(await resolveFor('win-machine')).toEqual(['win']);
      expect(await resolveFor('fresh-machine')).toEqual(['shared']);

      // Explicit empty list on a machine disables all defaults on that machine only.
      await setMachineDefault('win-machine', []);
      expect(await resolveFor('win-machine')).toEqual([]);

      // Project defaults still win over machine defaults when customized.
      workspaceHandle.flock.set(workspaceFlockKeys.projectMcpDefault(projectKey), {
        ids: ['project' as import('@lody/shared').McpServerId],
      });
      workspaceHandle.flock.commit();
      expect(await resolveFor('mac-machine')).toEqual(['project']);
    } finally {
      await repo.destroy();
    }
  });
});

describe('target Machine availability from presence', () => {
  const target = {
    auth: {
      machineId: 'caller-machine' as MachineId,
      userId: 'user-1',
      token: '',
      userName: 'User',
      userEmail: 'user@example.test',
      machineName: 'Caller',
    },
    workspaceId: 'workspace-1' as WorkspaceId,
    machineId: 'target-machine' as MachineId,
  };
  // `null` is a presence room that is not joined and holds no fresh heartbeat.
  const presence = (online: MachineId[] | null, synced = online !== null) => ({
    getMachinePresenceView: async () => ({ online: new Set(online ?? []), synced }),
  });
  // A Streams path slow enough that every one-shot Machine RPC times out.
  const rpcTimesOut = () =>
    vi
      .spyOn(commandRuntime, 'withMachineRpcClient')
      .mockRejectedValue(new Error('timeout: Machine status request timed out'));
  const sessionId = 'session-1' as SessionId;
  const sessions = [{ id: sessionId, machineId: target.machineId }];

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('admits online or unknown presence even while Machine RPC times out', async () => {
    rpcTimesOut();
    await expect(
      ensureTargetMachineNotOffline({ ...target, manager: presence([target.machineId]) })
    ).resolves.toBe('online');
    await expect(
      ensureTargetMachineNotOffline({ ...target, manager: presence(null) })
    ).resolves.toBe('unknown');
  });

  it('rejects only definite presence offline, as retryable MACHINE_OFFLINE', async () => {
    const error = await ensureTargetMachineNotOffline({ ...target, manager: presence([]) }).catch(
      (caught: unknown) => caught
    );
    expect(error).toBeInstanceOf(MachineOfflineError);
    expect((error as MachineOfflineError).toLodyError()).toEqual({
      code: 'MACHINE_OFFLINE',
      message: 'Target Machine is offline: target-machine',
      retryable: true,
    });
  });

  it('admits a fresh heartbeat as online while the presence room is not joined', async () => {
    rpcTimesOut();
    await expect(
      ensureTargetMachineNotOffline({
        ...target,
        manager: presence([target.machineId], false),
      })
    ).resolves.toBe('online');
  });

  it('keeps presence three-state when live status RPC times out', async () => {
    rpcTimesOut();
    const online = await readSessionLiveStatusesMany({
      ...target,
      sessions,
      manager: presence([target.machineId]),
    });
    expect(online.get(sessionId)).toEqual({
      sessionId,
      machinePresence: 'online',
      fresh: false,
      reason: 'timeout: Machine status request timed out',
    });

    // An unanswered RPC is no evidence of absence: unknown presence stays unknown.
    const unknown = await readSessionLiveStatusesMany({
      ...target,
      sessions,
      manager: presence(null),
    });
    expect(unknown.get(sessionId)?.machinePresence).toBe('unknown');

    const offline = await readSessionLiveStatusesMany({
      ...target,
      sessions,
      manager: presence([]),
    });
    expect(offline.get(sessionId)).toEqual({
      sessionId,
      machinePresence: 'offline',
      fresh: false,
      reason: 'Target Machine is offline: target-machine',
    });
  });

  it('asks only daemons advertising sessionLiveActivity for activity', async () => {
    const requests: Array<Record<string, unknown>> = [];
    vi.spyOn(commandRuntime, 'withMachineRpcClient').mockImplementation(async (_args, run) =>
      run({
        requestSessionLiveStatus: async (options: Record<string, unknown>) => {
          requests.push(options);
          return {
            type: 'session/live-status_response',
            machineId: target.machineId,
            sessionId,
            success: true,
            state: 'running',
            observedAtMs: 1,
            ...(options.includeActivity
              ? { activity: { currentAction: 'shell: flock heavy.lock', queuedInputs: 2 } }
              : {}),
          };
        },
      } as never)
    );
    const read = (capabilities: Record<string, number> | undefined) =>
      readSessionLiveStatusesMany({
        ...target,
        sessions,
        manager: {
          ...presence([target.machineId]),
          repo: {
            getDocMeta: async () =>
              capabilities ? { meta: { protocolCapabilities: capabilities } } : undefined,
          } as never,
        },
      });

    // An older daemon rejects the unknown request field, so it is never sent.
    expect((await read(undefined)).get(sessionId)).not.toHaveProperty('activity');
    expect(requests[0]).not.toHaveProperty('includeActivity');

    expect((await read({ sessionLiveActivity: 1 })).get(sessionId)).toMatchObject({
      activity: { currentAction: 'shell: flock heavy.lock', queuedInputs: 2 },
    });
    expect(requests[1]).toMatchObject({ includeActivity: true });
  });
});

describe('cancelSessionTurn live activeTurnId resolution', () => {
  const auth = {
    machineId: 'caller-machine' as MachineId,
    userId: 'user-1',
    token: 'cli-token',
    userName: 'User',
    userEmail: 'user@example.test',
    machineName: 'Caller',
  };
  const workspaceId = 'workspace-1' as WorkspaceId;
  const targetMachineId = 'target-machine' as MachineId;
  const sessionId = 'session-cancel-1' as SessionId;
  const caps = { sessionLiveActiveTurn: 1 };
  const liveOk = (
    state: 'running' | 'unknown',
    activeTurnId?: string,
    machineId: MachineId = targetMachineId
  ) => ({
    type: 'session/live-status_response' as const,
    machineId,
    sessionId,
    success: true as const,
    state,
    observedAtMs: 1,
    ...(activeTurnId ? { activeTurnId } : {}),
  });
  const unfinished = (id: string) => [
    {
      id,
      role: 'assistant' as const,
      finished: false,
      timestamp: '2027-01-02T00:00:00.000Z',
      items: [] as [],
      fileDiff: [] as [],
    },
  ];
  const createManager = (options: {
    machineId?: MachineId;
    capabilities?: Record<string, number>;
    online?: boolean;
    presenceSynced?: boolean;
    docSyncThrows?: boolean;
    cachedHistory?: ReturnType<typeof unfinished>;
  }) => {
    const machineId = options.machineId ?? targetMachineId;
    const history = options.cachedHistory ?? [];
    let docSyncCalls = 0;
    const manager = {
      workspaceId,
      isEncryptedWorkspace: () => false,
      repo: {
        getDocMeta: vi.fn(async (roomId: string) => {
          if (roomId === getSessionRoomId(sessionId))
            return { roomId, meta: { id: sessionId, machineId, userId: 'user-1', title: 'Large' } };
          if (roomId === getMachineRoomId(machineId))
            return {
              roomId,
              meta: {
                id: machineId,
                ...(options.capabilities ? { protocolCapabilities: options.capabilities } : {}),
              },
            };
          return undefined;
        }),
      },
      getMachinePresenceView: vi.fn(async () => ({
        online: new Set(options.online === false ? [] : [machineId]),
        synced: options.presenceSynced ?? true,
      })),
      syncMetaOrThrow: vi.fn(async () => undefined),
      syncDocOrThrow: vi.fn(async (roomId: string) => {
        if (roomId !== getSessionRoomId(sessionId)) return;
        docSyncCalls += 1;
        if (options.docSyncThrows !== false)
          throw new Error(`Timeout waiting for document sync (${roomId})`);
      }),
      getOrCreateSessionDoc: vi.fn(async () => ({
        sessionId,
        getMetaState: async () => ({
          id: sessionId,
          machineId,
          userId: 'user-1',
          historyBackend: 'loro' as const,
        }),
        sessionData: {
          history: {
            readAll: async () => history,
            readDirectory: async () =>
              history.map((turn, index) => ({
                turnId: turn.id,
                index,
                scalars: { id: turn.id, role: turn.role, finished: turn.finished },
              })),
            readTurn: async (turnId: string) => {
              const turn = history.find((entry) => entry.id === turnId);
              return turn ? { state: 'ready' as const, turn } : { state: 'missing' as const };
            },
            count: async () => history.length,
          },
        },
        getHistory: () => history,
      })),
    } as unknown as Parameters<typeof cancelSessionTurn>[0]['manager'];
    return { manager, getDocSyncCalls: () => docSyncCalls };
  };

  const cancel = (manager: Parameters<typeof cancelSessionTurn>[0]['manager'], turnId?: string) => {
    vi.spyOn(workspaceAccess, 'canRequestMachineForCliToken').mockResolvedValue({ allowed: true });
    return cancelSessionTurn({
      auth,
      workspaceId,
      manager,
      sessionId,
      ...(turnId ? { turnId } : {}),
    });
  };
  const stoppedRes = { ok: true, sessionId, alreadyStopped: true };
  const okRes = { ok: true, sessionId, response: { success: true } };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('cancels a remote active turn via one Machine RPC client and guards expectedTurnId without doc sync', async () => {
    let reply = liveOk('running', 'assistant-live-42');
    const requestSessionLiveStatus = vi.fn(async () => reply);
    const requestSessionCancel = vi.fn(async () => ({
      type: 'session/cancel_response' as const,
      sessionId,
      success: true,
    }));
    const rpcSpy = vi
      .spyOn(commandRuntime, 'withMachineRpcClient')
      .mockImplementation(async (_args, run) =>
        run({ requestSessionLiveStatus, requestSessionCancel } as never)
      );
    const { manager, getDocSyncCalls } = createManager({ capabilities: caps });

    await expect(cancel(manager)).resolves.toMatchObject(okRes);
    expect(getDocSyncCalls()).toBe(0);
    expect(rpcSpy).toHaveBeenCalledTimes(1);
    expect(requestSessionLiveStatus).toHaveBeenCalledWith({
      sessionId,
      timeoutMs: 10_000,
      includeActiveTurnId: true,
    });
    expect(requestSessionCancel).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId, turnId: 'assistant-live-42' })
    );

    reply = liveOk('running', 'assistant-newer');
    requestSessionCancel.mockClear();
    await expect(cancel(manager, 'assistant-stale')).resolves.toEqual({
      ...stoppedRes,
      expectedTurnId: 'assistant-stale',
      activeTurnId: 'assistant-newer',
    });
    expect(getDocSyncCalls()).toBe(0);
    expect(requestSessionCancel).not.toHaveBeenCalled();
  });

  it('cancels a dead assistant turn on unknown live-status via reported activeTurnId or synced history', async () => {
    let reply = liveOk('unknown', 'assistant-dead-from-daemon');
    const requestSessionCancel = vi.fn(async () => ({
      type: 'session/cancel_response' as const,
      sessionId,
      success: true,
    }));
    vi.spyOn(commandRuntime, 'withMachineRpcClient').mockImplementation(async (_args, run) =>
      run({ requestSessionLiveStatus: vi.fn(async () => reply), requestSessionCancel } as never)
    );

    const directDead = createManager({ capabilities: caps });
    await expect(cancel(directDead.manager)).resolves.toMatchObject(okRes);
    expect(directDead.getDocSyncCalls()).toBe(0);
    expect(requestSessionCancel).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionId, turnId: 'assistant-dead-from-daemon' })
    );

    reply = liveOk('unknown');
    const syncedDead = createManager({
      capabilities: caps,
      docSyncThrows: false,
      cachedHistory: unfinished('assistant-dead-synced'),
    });
    await expect(cancel(syncedDead.manager)).resolves.toMatchObject(okRes);
    expect(syncedDead.getDocSyncCalls()).toBe(1);
    expect(requestSessionCancel).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionId, turnId: 'assistant-dead-synced' })
    );

    const stopped = createManager({ capabilities: caps, docSyncThrows: false, cachedHistory: [] });
    await expect(cancel(stopped.manager)).resolves.toEqual(stoppedRes);
    expect(stopped.getDocSyncCalls()).toBe(1);
  });

  it('queries localMachineRpc on same-machine standalone CLI and falls back on legacy daemons', async () => {
    const rpcSpy = vi.spyOn(commandRuntime, 'withMachineRpcClient');
    const localRpcSpy = vi
      .spyOn(commandRuntime, 'localMachineRpc')
      .mockResolvedValue(liveOk('running', 'local-ipc-turn', auth.machineId));
    const localControlSpy = vi
      .spyOn(commandRuntime, 'dispatchLocalControl')
      .mockImplementation(async (message) =>
        message.type === 'machine/status'
          ? [{ type: 'machine/status_response', machineId: auth.machineId, success: true }]
          : [{ type: 'session/cancel_response', sessionId, success: true }]
      );
    const local = createManager({ machineId: auth.machineId, capabilities: caps });

    await expect(cancel(local.manager)).resolves.toMatchObject(okRes);
    expect(local.getDocSyncCalls()).toBe(0);
    expect(rpcSpy).not.toHaveBeenCalled();
    expect(localRpcSpy).toHaveBeenCalledWith(
      {
        machineId: auth.machineId,
        workspaceId,
        method: 'session/live-status',
        params: { sessionId, includeActiveTurnId: true },
      },
      { timeoutMs: 10_000 }
    );
    expect(localControlSpy).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'session/cancel', sessionId, turnId: 'local-ipc-turn' })
    );

    const legacy = createManager({ capabilities: undefined });
    await expect(cancel(legacy.manager)).rejects.toThrow('Timeout waiting for document sync');
    expect(legacy.getDocSyncCalls()).toBe(1);
  });

  it('keeps remote and same-machine offline cancellation idempotent only with synced stopped or mismatched history', async () => {
    const remote = (docSyncThrows: boolean, cachedHistory: ReturnType<typeof unfinished> = []) =>
      createManager({ online: false, docSyncThrows, cachedHistory }).manager;
    await expect(cancel(remote(false))).resolves.toEqual(stoppedRes);
    await expect(cancel(remote(true))).rejects.toThrow(MachineOfflineError);
    await expect(cancel(remote(false, unfinished('assistant-running')))).rejects.toThrow(
      MachineOfflineError
    );

    const notRunning = new commandRuntime.LocalDaemonAvailabilityError({
      code: 'DAEMON_NOT_RUNNING',
      message: 'Local CLI daemon is not running.',
      retryable: false,
    });
    vi.spyOn(commandRuntime, 'dispatchLocalControl').mockRejectedValue(notRunning);
    const local = (docSyncThrows: boolean, cachedHistory: ReturnType<typeof unfinished> = []) =>
      createManager({ machineId: auth.machineId, docSyncThrows, cachedHistory }).manager;
    await expect(cancel(local(false))).resolves.toEqual(stoppedRes);
    await expect(cancel(local(false, unfinished('assistant-running')), 'stale')).resolves.toEqual({
      ...stoppedRes,
      expectedTurnId: 'stale',
      activeTurnId: 'assistant-running',
    });
    await expect(cancel(local(false, unfinished('assistant-running')))).rejects.toBe(notRunning);
    await expect(cancel(local(true))).rejects.toBe(notRunning);
  });

  it('confirms stopped or stale turns from synced history when standalone CLI presence is unsynced and live-status times out', async () => {
    let liveReply: Record<string, unknown> | null = null;
    const requestSessionCancel = vi.fn();
    vi.spyOn(commandRuntime, 'withMachineRpcClient').mockImplementation(async (_args, run) =>
      run({ requestSessionLiveStatus: vi.fn(async () => liveReply), requestSessionCancel } as never)
    );
    const unsynced = (docSyncThrows: boolean, cachedHistory: ReturnType<typeof unfinished> = []) =>
      createManager({
        capabilities: caps,
        online: false,
        presenceSynced: false,
        docSyncThrows,
        cachedHistory,
      });

    await expect(cancel(unsynced(false).manager)).resolves.toEqual(stoppedRes);
    await expect(
      cancel(unsynced(false, unfinished('assistant-running')).manager, 'stale')
    ).resolves.toEqual({
      ...stoppedRes,
      expectedTurnId: 'stale',
      activeTurnId: 'assistant-running',
    });
    await expect(cancel(unsynced(false, unfinished('assistant-running')).manager)).rejects.toThrow(
      'did not answer the live-status request'
    );
    await expect(cancel(unsynced(true).manager)).rejects.toThrow(
      'did not answer the live-status request'
    );

    liveReply = {
      type: 'session/live-status_response',
      machineId: targetMachineId,
      sessionId,
      success: false,
      state: 'unknown',
      error: 'e2ee_query_failed: Encrypted machine request timed out.',
    };
    await expect(cancel(unsynced(false).manager)).resolves.toEqual(stoppedRes);

    liveReply = {
      ...liveReply,
      error:
        'machine_rpc_unavailable: Machine RPC request stream is missing; the CLI is not accepting RPC requests.',
    };
    await expect(cancel(unsynced(false).manager)).resolves.toEqual(stoppedRes);
    await expect(
      cancel(unsynced(false, unfinished('assistant-running')).manager, 'stale')
    ).resolves.toEqual({
      ...stoppedRes,
      expectedTurnId: 'stale',
      activeTurnId: 'assistant-running',
    });
    await expect(cancel(unsynced(false, unfinished('assistant-running')).manager)).rejects.toThrow(
      'machine_rpc_unavailable'
    );

    liveReply = { ...liveReply, error: 'permission_denied: access refused' };
    const denied = unsynced(false);
    await expect(cancel(denied.manager)).rejects.toThrow('permission_denied: access refused');
    expect(denied.getDocSyncCalls()).toBe(0);
    expect(requestSessionCancel).not.toHaveBeenCalled();
  });

  it('uses local daemon activeTurnId without doc sync and still closes dead turns when empty', async () => {
    const { manager, getDocSyncCalls } = createManager({ machineId: auth.machineId });
    const cancelSpy = vi
      .spyOn(commandRuntime, 'dispatchLocalControl')
      .mockResolvedValue([{ type: 'session/cancel_response', sessionId, success: true }]);
    const runHosted = (
      mgr: Parameters<typeof cancelSessionTurn>[0]['manager'],
      host: Record<string, unknown>,
      turnId?: string
    ) =>
      runWithDaemonWorkspace(
        {
          workspaceId,
          userId: auth.userId,
          machineId: auth.machineId,
          manager: mgr,
          host,
        } as never,
        () => cancel(mgr, turnId)
      );

    await expect(
      runHosted(manager, { readActiveTurnId: () => 'local-running-turn' }, 'stale-turn')
    ).resolves.toEqual({
      ...stoppedRes,
      expectedTurnId: 'stale-turn',
      activeTurnId: 'local-running-turn',
    });
    expect(getDocSyncCalls()).toBe(0);
    expect(cancelSpy).not.toHaveBeenCalled();

    await expect(
      runHosted(manager, {
        readActiveTurnId: () => undefined,
        readLiveStatus: async () => liveOk('unknown', 'local-dead-turn', auth.machineId),
      })
    ).resolves.toMatchObject(okRes);
    expect(getDocSyncCalls()).toBe(0);
    expect(cancelSpy).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'session/cancel', sessionId, turnId: 'local-dead-turn' })
    );

    const syncedFallback = createManager({
      machineId: auth.machineId,
      docSyncThrows: false,
      cachedHistory: unfinished('local-dead-synced'),
    });
    await expect(
      runHosted(syncedFallback.manager, { readActiveTurnId: () => undefined })
    ).resolves.toMatchObject(okRes);
    expect(syncedFallback.getDocSyncCalls()).toBe(1);
    expect(cancelSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'session/cancel', sessionId, turnId: 'local-dead-synced' })
    );
  });
});

describe('Cloud Machine automatic wake RPC and liveness admission', () => {
  const originalAuthUrl = process.env.LODY_AUTH_URL;
  const originalAgentSessionId = process.env.LODY_AGENT_SESSION_ID;
  const auth = {
    machineId: 'caller-machine' as MachineId,
    userId: 'user-1',
    token: 'cli-token',
    userName: 'User',
    userEmail: 'user@example.test',
    machineName: 'Caller',
  };
  const workspaceId = 'workspace-1' as WorkspaceId;
  const machineId = 'target-cloud-machine' as MachineId;

  const setAuthUrl = (url: string | undefined) => {
    if (url === undefined) delete process.env.LODY_AUTH_URL;
    else process.env.LODY_AUTH_URL = url;
    loadEnv();
  };

  const makeManager = (
    online: MachineId[] | null,
    machineMeta?: Partial<MachineMeta>,
    synced = online !== null
  ) => ({
    getMachinePresenceView: async () => ({ online: new Set(online ?? []), synced }),
    repo: {
      getDocMeta: async (roomId: string) =>
        roomId === getMachineRoomId(machineId) && machineMeta
          ? { meta: { id: machineId, name: 'Target', ...machineMeta } }
          : undefined,
    } as never,
  });

  afterEach(() => {
    setAuthUrl(originalAuthUrl);
    if (originalAgentSessionId === undefined) delete process.env.LODY_AGENT_SESSION_ID;
    else process.env.LODY_AGENT_SESSION_ID = originalAgentSessionId;
    vi.restoreAllMocks();
  });

  it('calls cloudMachines:ensureAwakeForCli with frozen wire contract and falls back on missing function', async () => {
    setAuthUrl('https://convex.example.test');
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const mutationSpy = vi
      .spyOn(ConvexHttpClient.prototype, 'mutation')
      .mockImplementation(async (ref, args) => {
        calls.push({ name: getFunctionName(ref), args: args as Record<string, unknown> });
        return {
          kind: 'cloud_machine',
          wakeable: true,
          wakeScheduled: true,
          lifecycleState: 'ready',
          powerState: 'waking',
        };
      });

    await expect(
      ensureCloudMachineAwakeForCliToken({
        cliToken: 'lody_svc_123',
        workspaceId,
        lodyMachineId: machineId,
        callerObservedOffline: true,
      })
    ).resolves.toEqual({
      kind: 'cloud_machine',
      wakeable: true,
      wakeScheduled: true,
      lifecycleState: 'ready',
      powerState: 'waking',
    });
    expect(calls[0]).toEqual({
      name: 'cloudMachines:ensureAwakeForCli',
      args: {
        cliToken: 'lody_svc_123',
        workspaceId,
        lodyMachineId: machineId,
        callerObservedOffline: true,
      },
    });
    expect(Object.keys(calls[0]!.args)).not.toContain('requesterUserId');
    expect(Object.keys(calls[0]!.args)).not.toContain('localProjectId');

    mutationSpy.mockImplementationOnce(async (ref, args) => {
      calls.push({ name: getFunctionName(ref), args: args as Record<string, unknown> });
      return { kind: 'not_cloud_machine', wakeScheduled: false };
    });
    await expect(
      ensureCloudMachineAwakeForCliToken({
        cliToken: 'cli-token',
        workspaceId,
        lodyMachineId: machineId,
        requesterUserId: 'req-1',
        localProjectId: 'proj-1',
        callerObservedOffline: false,
      })
    ).resolves.toEqual({ kind: 'not_cloud_machine', wakeScheduled: false });
    expect(calls[1]?.args).toEqual({
      cliToken: 'cli-token',
      workspaceId,
      lodyMachineId: machineId,
      requesterUserId: 'req-1',
      localProjectId: 'proj-1',
      callerObservedOffline: false,
    });

    mutationSpy.mockRejectedValueOnce(
      new Error("Could not find public function for 'cloudMachines:ensureAwakeForCli'.")
    );
    await expect(
      ensureCloudMachineAwakeForCliToken({
        cliToken: 'cli-token',
        workspaceId,
        lodyMachineId: machineId,
      })
    ).resolves.toBeNull();
  });

  it('wakes sleeping Cloud Machines, probes undefined hostType, and leaves personal offline machines blocked', async () => {
    setAuthUrl('https://convex.example.test');
    const wakeSpy = vi.spyOn(workspaceApi, 'ensureCloudMachineAwakeForCliToken').mockResolvedValue({
      kind: 'cloud_machine',
      wakeable: true,
      wakeScheduled: true,
      lifecycleState: 'ready',
      powerState: 'asleep',
    });

    await expect(
      ensureTargetMachineNotOffline({
        auth,
        workspaceId,
        machineId,
        manager: makeManager([], { hostType: 'cloud' }),
        wakeCloudMachine: { requesterUserId: 'req-1', localProjectId: 'proj-1' },
      })
    ).resolves.toBe('unknown');
    expect(wakeSpy).toHaveBeenCalledWith({
      cliToken: 'cli-token',
      workspaceId,
      lodyMachineId: machineId,
      requesterUserId: 'req-1',
      localProjectId: 'proj-1',
      callerObservedOffline: true,
    });

    wakeSpy.mockClear();
    await expect(
      ensureTargetMachineNotOffline({
        auth,
        workspaceId,
        machineId,
        manager: makeManager([], {}),
        wakeCloudMachine: { requesterUserId: 'req-1' },
      })
    ).resolves.toBe('unknown');
    expect(wakeSpy).toHaveBeenCalledTimes(1);

    for (const fallback of [
      { kind: 'not_cloud_machine', wakeScheduled: false } as const,
      {
        kind: 'cloud_machine',
        wakeable: false,
        wakeScheduled: false,
        lifecycleState: 'error',
        powerState: 'asleep',
      } as const,
      null,
    ]) {
      wakeSpy.mockResolvedValueOnce(fallback);
      await expect(
        ensureTargetMachineNotOffline({
          auth,
          workspaceId,
          machineId,
          manager: makeManager([], {}),
          wakeCloudMachine: { requesterUserId: 'req-1' },
        })
      ).rejects.toBeInstanceOf(MachineOfflineError);
    }

    wakeSpy.mockClear();
    await expect(
      ensureTargetMachineNotOffline({
        auth,
        workspaceId,
        machineId,
        manager: makeManager([], { hostType: 'user' }),
        wakeCloudMachine: { requesterUserId: 'req-1' },
      })
    ).rejects.toBeInstanceOf(MachineOfflineError);
    expect(wakeSpy).not.toHaveBeenCalled();

    await expect(
      readSessionLiveStatusesMany({
        auth,
        workspaceId,
        sessions: [{ id: 'sess-1' as SessionId, machineId }],
        manager: makeManager([], { hostType: 'cloud' }),
      })
    ).resolves.toBeInstanceOf(Map);
    expect(wakeSpy).not.toHaveBeenCalled();
  });

  it('guards 90s stale presence for online/unknown Cloud Machines and propagates wake error boundaries', async () => {
    setAuthUrl('https://convex.example.test');
    const wakeSpy = vi.spyOn(workspaceApi, 'ensureCloudMachineAwakeForCliToken').mockResolvedValue({
      kind: 'cloud_machine',
      wakeable: true,
      wakeScheduled: false,
      lifecycleState: 'ready',
      powerState: 'awake',
    });

    await expect(
      ensureTargetMachineNotOffline({
        auth,
        workspaceId,
        machineId,
        manager: makeManager([machineId], { hostType: 'cloud' }),
        wakeCloudMachine: { requesterUserId: 'req-1' },
      })
    ).resolves.toBe('online');
    expect(wakeSpy).toHaveBeenLastCalledWith({
      cliToken: 'cli-token',
      workspaceId,
      lodyMachineId: machineId,
      requesterUserId: 'req-1',
      callerObservedOffline: false,
    });

    wakeSpy.mockRejectedValueOnce(new Error('transient convex timeout'));
    await expect(
      ensureTargetMachineNotOffline({
        auth,
        workspaceId,
        machineId,
        manager: makeManager(null, { hostType: 'cloud' }),
        wakeCloudMachine: { requesterUserId: 'req-1' },
      })
    ).resolves.toBe('unknown');

    wakeSpy.mockRejectedValueOnce(new Error('Convex timeout'));
    const transientErr = await ensureTargetMachineNotOffline({
      auth,
      workspaceId,
      machineId,
      manager: makeManager([], { hostType: 'cloud' }),
      wakeCloudMachine: { requesterUserId: 'req-1' },
    }).catch((err: unknown) => err);
    expect(transientErr).toBeInstanceOf(MachineOfflineError);
    expect((transientErr as MachineOfflineError).toLodyError()).toEqual({
      code: 'MACHINE_OFFLINE',
      message: `Target Machine is offline: ${machineId} (Cloud Machine wake failed: Convex timeout)`,
      retryable: true,
    });

    wakeSpy.mockRejectedValueOnce(new Error('not_authorized: member lacks machine access'));
    await expect(
      ensureTargetMachineNotOffline({
        auth,
        workspaceId,
        machineId,
        manager: makeManager([], { hostType: 'cloud' }),
        wakeCloudMachine: { requesterUserId: 'req-1' },
      })
    ).rejects.toThrow('not_authorized');

    wakeSpy.mockClear();
    wakeSpy.mockResolvedValue({
      kind: 'cloud_machine',
      wakeable: true,
      wakeScheduled: true,
      lifecycleState: 'ready',
      powerState: 'waking',
    });
    const memo: CloudMachineWakeMemo = new Map();
    await Promise.all([
      ensureTargetMachineNotOffline({
        auth,
        workspaceId,
        machineId,
        manager: makeManager([], { hostType: 'cloud' }),
        wakeCloudMachine: { requesterUserId: 'req-1', memo },
      }),
      ensureTargetMachineNotOffline({
        auth,
        workspaceId,
        machineId,
        manager: makeManager([], { hostType: 'cloud' }),
        wakeCloudMachine: { requesterUserId: 'req-1', memo },
      }),
    ]);
    expect(wakeSpy).toHaveBeenCalledTimes(1);

    wakeSpy.mockClear();
    const isolatedMemo: CloudMachineWakeMemo = new Map();
    wakeSpy.mockImplementation(async (input) => {
      if (input.localProjectId === 'proj-denied') {
        throw new Error('not_authorized: project not shared');
      }
      return {
        kind: 'cloud_machine',
        wakeable: true,
        wakeScheduled: true,
        lifecycleState: 'ready',
        powerState: 'waking',
      };
    });
    const [deniedOutcome, allowedOutcome] = await Promise.allSettled([
      ensureTargetMachineNotOffline({
        auth,
        workspaceId,
        machineId,
        manager: makeManager([], { hostType: 'cloud' }),
        wakeCloudMachine: {
          requesterUserId: 'req-1',
          localProjectId: 'proj-denied',
          memo: isolatedMemo,
        },
      }),
      ensureTargetMachineNotOffline({
        auth,
        workspaceId,
        machineId,
        manager: makeManager([], { hostType: 'cloud' }),
        wakeCloudMachine: {
          requesterUserId: 'req-1',
          localProjectId: 'proj-allowed',
          memo: isolatedMemo,
        },
      }),
    ]);
    expect(deniedOutcome.status).toBe('rejected');
    expect((deniedOutcome as PromiseRejectedResult).reason).toMatchObject({
      message: expect.stringContaining('not_authorized'),
    });
    expect(allowedOutcome).toEqual({ status: 'fulfilled', value: 'unknown' });
    expect(wakeSpy).toHaveBeenCalledTimes(2);

    wakeSpy.mockResolvedValueOnce({
      kind: 'cloud_machine',
      wakeable: true,
      wakeScheduled: true,
      lifecycleState: 'ready',
      powerState: 'waking',
    });
    await expect(
      ensureTargetMachineNotOffline({
        auth,
        workspaceId,
        machineId,
        manager: makeManager([], { hostType: 'cloud' }),
        wakeCloudMachine: {
          requesterUserId: 'req-1',
          localProjectId: 'proj-denied',
          memo: isolatedMemo,
        },
      })
    ).resolves.toBe('unknown');
    expect(wakeSpy).toHaveBeenCalledTimes(3);
  });

  it('skips duplicate availability wake during validateSessionCreateOptions when cloudMachineWakeSatisfied is set', async () => {
    setAuthUrl('https://convex.example.test');
    delete process.env.LODY_AGENT_SESSION_ID;
    const wakeSpy = vi.spyOn(workspaceApi, 'ensureCloudMachineAwakeForCliToken').mockResolvedValue({
      kind: 'cloud_machine',
      wakeable: true,
      wakeScheduled: true,
      lifecycleState: 'ready',
      powerState: 'asleep',
    });
    const repo = await LoroRepo.create({});
    try {
      const workspace = { id: workspaceId, name: 'Workspace', slug: 'ws', role: 'owner' };
      const manager = {
        repo,
        isEncryptedWorkspace: () => false,
        getMachinePresenceView: async () => ({ online: new Set<MachineId>(), synced: true }),
        syncFlockDocOrThrow: async () => {},
        syncMetaOrThrow: async () => {},
        hasWorkspaceCatalogReader: () => false,
        hasPersistedCatalogRemoteState: () => true,
      } as never;
      await repo.upsertDocMeta(getMachineRoomId(machineId), {
        id: machineId,
        name: 'Cloud',
        ownerUserId: auth.userId,
        hostType: 'cloud',
      });
      const machineFlock = await repo.openFlockDoc(getMachineFlockDocId(workspaceId, machineId));
      expect(
        writeAgentConfigToFlock(machineFlock.flock, {
          id: 'agent-1' as AgentConfigMeta['id'],
          machineId,
          name: 'Agent',
          cliType: 'custom',
          agentType: 'claude',
          env: {},
        })
      ).toBe(true);
      vi.spyOn(ConvexHttpClient.prototype, 'query').mockResolvedValue({
        allowed: true,
        requesterUserId: auth.userId,
      });

      await validateSessionCreateOptions({
        auth,
        workspace,
        manager,
        options: {
          machine: machineId,
          agentConfig: 'agent-1',
          mcpServerIds: '',
          cloudMachineWakeSatisfied: true,
        },
        dispatchConfig: { inheritSessionDefaults: false, mcpServerIds: [] },
      });
      expect(wakeSpy).not.toHaveBeenCalled();

      await validateSessionCreateOptions({
        auth,
        workspace,
        manager,
        options: {
          machine: machineId,
          agentConfig: 'agent-1',
          mcpServerIds: '',
        },
        dispatchConfig: { inheritSessionDefaults: false, mcpServerIds: [] },
      });
      expect(wakeSpy).toHaveBeenCalledTimes(1);
    } finally {
      await repo.destroy();
    }
  });
});

describe('prepared command attachment inputs', () => {
  const auth = {
    machineId: 'machine-1' as MachineId,
    userId: 'user-1',
    token: '',
    userName: 'User',
    userEmail: 'user@example.test',
    machineName: 'Local',
  };
  const workspace = { id: 'workspace-1', name: 'Workspace', slug: 'workspace', role: 'owner' };
  const ownerTarget = {
    targetMachine: { id: auth.machineId, ownerUserId: auth.userId } as MachineMeta,
    agentConfig: {
      id: 'agent-1',
      machineId: auth.machineId,
      cliType: 'registry',
      agentType: 'fixture',
      prompt: 'System instructions',
    } as AgentConfigMeta,
  };
  const file = {
    type: 'file' as const,
    fileId: 'file-1',
    fileName: 'data.csv',
    mimeType: 'text/csv',
    sizeBytes: 3,
    sha256: 'a'.repeat(64),
    textPreview: true,
    transport: 'r2' as const,
    uploadedAt: 1,
  };
  const options = {
    workspaceMetaPrewriteSatisfied: true,
    bypassSessionQuota: true,
    historyBackend: 'loro' as const,
  };

  it('rejects delegated create and chat without source identity before any publication', async () => {
    const manager = new Proxy(
      {},
      {
        get: () => {
          throw new Error('Unexpected side effect');
        },
      }
    );
    const delegatedRequester = { userId: auth.userId };
    await expect(
      prepareSessionInput(
        auth,
        workspace,
        manager as never,
        'Delegated work',
        { ...options, delegatedRequester },
        { inheritSessionDefaults: false, mcpServerIds: [] },
        ownerTarget
      )
    ).rejects.toThrow('missing Agent source identity');
    await expect(
      sendSessionChatResult(
        auth,
        workspace,
        manager as never,
        'target' as SessionId,
        'Delegated work',
        {},
        undefined,
        undefined,
        undefined,
        delegatedRequester
      )
    ).rejects.toThrow('missing Agent source identity');
  });

  const readOnlyManager = () => ({
    repo: new Proxy(
      {
        metadataMode: 'legacy' as const,
        getMeta: () => undefined,
      },
      {
        get: (target, prop, receiver) => {
          if (prop in target) return Reflect.get(target, prop, receiver);
          throw new Error(`Unexpected side effect during preparation: repo.${String(prop)}`);
        },
      }
    ),
  });

  it('keeps raw input in history and preserves attachments beside composed execution text', async () => {
    // Preparation must not write metadata/history or start execution.
    const manager = readOnlyManager();
    const prepared = await prepareSessionInput(
      auth,
      workspace,
      manager as never,
      'Analyze',
      {
        ...options,
        inputAttachments: [file],
      },
      { inheritSessionDefaults: false, mcpServerIds: [] },
      ownerTarget
    );
    expect(prepared.userTurn.items).toEqual([{ type: 'text', text: 'Analyze' }, file]);
    expect(prepared.userTurn.inputConfig?.prompt).toBe('System instructions\n\nAnalyze');
    expect(prepared.userTurn.inputConfig?.inputBlocks).toEqual([
      { type: 'text', text: 'Analyze' },
      file,
    ]);
    expect(prepared.userTurn.status).toBe('prepared');
    expect(prepared.meta.latestUserMsgId).toBeUndefined();
  });

  it('appends attachment-only continuations once and rejects a changed attachment on retry', async () => {
    const doc = new LoroDoc();
    const sessionId = 'session-attachments' as SessionId;
    const data = createLoroSessionData({ doc, sessionId });
    const writer = createHistoryWriter(doc);
    const sessionDoc = {
      sessionId,
      sessionData: data,
      getMetaState: async () => ({ historyBackend: 'loro' }),
      appendUserTurn: async (entry: SessionHistoryInput) => {
        writer.append(entry as never);
      },
    };
    const args = {
      sessionDoc: sessionDoc as never,
      prompt: '',
      inputBlocks: [file],
      userId: 'user-1',
      preallocatedId: 'fixed-turn',
      inputConfig: {
        prompt: '',
        inputBlocks: [file],
        cliType: 'registry' as const,
        agentType: 'fixture',
      },
    };
    const first = await appendUserPromptHistory(args);
    expect(await appendUserPromptHistory(args)).toMatchObject({ id: first.id });
    expect(writer.readStored()).toHaveLength(1);
    expect(writer.readStored()[0]?.items).toEqual([file]);
    await expect(
      appendUserPromptHistory({ ...args, inputBlocks: [{ ...file, fileId: 'other-file' }] })
    ).rejects.toThrow('already used');
    expect(writer.readStored()).toHaveLength(1);
    doc
      .getList('history')
      .push({ ...first, items: [{ type: 'text', text: 'later duplicate' }] } as never);
    doc.commit();
    expect(await appendUserPromptHistory(args)).toEqual({ ...first, existingStatus: 'pending' });
    expect(writer.readStored()[0]?.items).toEqual([file]);
    expect(writer.readStored()[1]?.items).toEqual([{ type: 'text', text: 'later duplicate' }]);
    expect(writer.readStored()).toHaveLength(2);
  });

  it('prepares an attachment-only first turn and rejects an empty message before publication', async () => {
    const manager = readOnlyManager();
    const prepared = await prepareSessionInput(
      auth,
      workspace,
      manager as never,
      '',
      {
        ...options,
        inputAttachments: [file],
      },
      { inheritSessionDefaults: false, mcpServerIds: [] },
      ownerTarget
    );
    expect(prepared.userTurn.items).toEqual([file]);
    await expect(
      prepareSessionInput(
        auth,
        workspace,
        manager as never,
        '',
        {
          ...options,
          inputAttachments: [],
        },
        { inheritSessionDefaults: false, mcpServerIds: [] },
        ownerTarget
      )
    ).rejects.toThrow('text');
  });
});

describe('Machine Flock freshness fallback validation', () => {
  const workspaceId = 'workspace-id' as WorkspaceId;
  const agentConfig: AgentConfigMeta = {
    id: 'config-id' as AgentConfigMeta['id'],
    machineId: 'machine-id' as MachineId,
    name: 'Synthetic provider',
    cliType: 'builtin',
    agentType: 'codex',
  };
  const deadline = () => new FlockSyncTimeoutError('Synthetic Flock freshness deadline');
  const readFixture = (capability: AcpCapabilityCacheEntry | undefined, syncError?: Error) => {
    const rows = capability ? [{ key: ['acpCapability', agentConfig.id], value: capability }] : [];
    const syncFlockDocOrThrow = vi.fn(async () => {
      if (syncError) throw syncError;
    });
    const manager = {
      syncFlockDocOrThrow,
      repo: {
        getDocMeta: async () => ({ meta: {} }),
        openFlockDoc: async () => ({
          flock: {
            scan: (options?: { prefix?: readonly unknown[] }) =>
              rows.filter(
                (row) =>
                  !options?.prefix || options.prefix.every((part, index) => row.key[index] === part)
              ),
          },
        }),
      },
    } as unknown as Parameters<typeof readAgentAcpCapability>[0]['manager'];
    return { manager, syncFlockDocOrThrow };
  };
  const resolve = (
    manager: Parameters<typeof readAgentAcpCapability>[0]['manager'],
    dispatchConfig: Parameters<
      typeof resolveEffectiveSessionCreateDispatchConfig
    >[0]['dispatchConfig'],
    overrides: Partial<Parameters<typeof resolveEffectiveSessionCreateDispatchConfig>[0]> = {}
  ) =>
    resolveEffectiveSessionCreateDispatchConfig({
      manager,
      workspaceId,
      agentConfig,
      dispatchConfig: { mcpServerIds: [], ...dispatchConfig },
      ...overrides,
    });

  it.each([undefined, 1, ACP_CAPABILITY_CACHE_VERSION, ACP_CAPABILITY_CACHE_VERSION + 1])(
    'validates usable cached ACP values after failed freshness regardless of cacheVersion %s',
    async (cacheVersion) => {
      const capability = { ...createAcpCapability(), cacheVersion };
      const { manager } = readFixture(capability, deadline());
      await expect(
        readAgentAcpCapability({
          manager,
          workspaceId,
          machineId: agentConfig.machineId,
          agentConfigId: agentConfig.id,
        })
      ).resolves.toEqual(capability);
      await expect(
        resolve(manager, { modeId: 'default', runConfig: { modelId: 'model-a' } })
      ).resolves.toMatchObject({
        modeId: 'default',
        modelId: 'model-a',
        inheritSessionDefaults: false,
      });
    }
  );

  it.each([
    { capability: undefined, dispatchConfig: { modelId: 'model-a' } },
    { capability: createAcpCapability(), dispatchConfig: { modelId: 'new-model' } },
    { capability: createAcpCapability(), dispatchConfig: { runConfig: { fastMode: true } } },
    {
      capability: createAcpCapability(),
      dispatchConfig: { configOptionValues: { approval_policy: 'new-value' } },
    },
  ])(
    'reports insufficient or stale cached selection as unavailable: %j',
    async ({ capability, dispatchConfig }) => {
      const { manager } = readFixture(capability, deadline());
      await expect(resolve(manager, dispatchConfig)).rejects.toBeInstanceOf(
        MachineFlockReadUnavailableError
      );
    }
  );

  it('keeps confirmed unsupported selection and malformed option types as input errors', async () => {
    const confirmed = readFixture(createAcpCapability()).manager;
    await expect(resolve(confirmed, { modelId: 'unknown' })).rejects.toThrow(
      'Unsupported ACP model'
    );
    try {
      await resolve(confirmed, { modelId: 'unknown' });
    } catch (error) {
      expect(error).not.toBeInstanceOf(MachineFlockReadUnavailableError);
    }
    const fallback = readFixture(createAcpCapability(), deadline()).manager;
    await expect(resolve(fallback, { configOptionValues: { web_search: 'true' } })).rejects.toThrow(
      'expects a boolean'
    );
    try {
      await resolve(fallback, { configOptionValues: { web_search: 'true' } });
    } catch (error) {
      expect(error).not.toBeInstanceOf(MachineFlockReadUnavailableError);
    }
  });

  it('allows Agent Role creation with an unlisted modelId or generic model option', async () => {
    const confirmed = readFixture(createAcpCapability()).manager;
    const roleResult = await resolve(
      confirmed,
      { modelId: 'unlisted-role-model' },
      { agentRoleId: 'role-1' }
    );
    expect(roleResult.modelId).toBe('unlisted-role-model');

    const effortOnlyCapability: AcpCapabilityCacheEntry = {
      ...createAcpCapability(),
      provenance: 'runtime',
      configOptions: [
        {
          id: 'thought_level',
          name: 'Thinking Level',
          category: 'thought_level',
          type: 'select',
          currentValue: 'medium',
          options: [{ value: 'medium', name: 'Medium' }],
        },
      ],
    };
    const customNoSelectorResult = await resolve(
      readFixture(effortOnlyCapability).manager,
      { configOptionValues: { model: 'unlisted-custom', thought_level: 'xhigh' } },
      { agentRoleId: 'role-1' }
    );
    expect(customNoSelectorResult.configOptionValues).toEqual({
      model: 'unlisted-custom',
      thought_level: 'xhigh',
    });

    const genericCapability: AcpCapabilityCacheEntry = {
      ...createAcpCapability(),
      provenance: 'runtime',
      configOptions: [
        ...(createAcpCapability().configOptions ?? []),
        {
          id: 'agent_model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'model-a',
          options: [{ value: 'model-a', name: 'Model A' }],
        },
        {
          id: 'thought_level',
          name: 'Thinking Level',
          category: 'thought_level',
          type: 'select',
          currentValue: 'medium',
          options: [{ value: 'medium', name: 'Medium' }],
        },
      ],
    };
    const genericConfirmed = readFixture(genericCapability).manager;
    const genericRoleResult = await resolve(
      genericConfirmed,
      { configOptionValues: { agent_model: 'unlisted-generic-model', thought_level: 'xhigh' } },
      { agentRoleId: 'role-1' }
    );
    expect(genericRoleResult.configOptionValues).toEqual({
      agent_model: 'unlisted-generic-model',
      thought_level: 'xhigh',
    });
    await expect(
      resolve(
        confirmed,
        { modeId: 'unknown-mode', modelId: 'unlisted-role-model' },
        { agentRoleId: 'role-1' }
      )
    ).rejects.toThrow('Unsupported ACP mode');
  });

  it('does not classify explicit Plan/permission conflicts as stale capability data', async () => {
    const capability = {
      ...createAcpCapability(),
      modes: [
        { id: 'plan', name: 'Plan' },
        { id: 'default', name: 'Default' },
      ],
    };
    const { manager } = readFixture(capability, deadline());
    await expect(
      resolve(manager, { modeId: 'default', runConfig: { planMode: true } })
    ).rejects.toThrow('conflicts with explicit mode');
  });

  it('does not apply a readable capability entry from a different runtime override', async () => {
    const runtimeOverrides = { codexPath: '/synthetic/selected-codex' };
    const capability = {
      ...createAcpCapability(),
      sourceVersion:
        'synthetic' +
        getBuiltinRuntimeOverrideSourceVersionSuffix({ codexPath: '/synthetic/other-codex' }),
    };
    const { manager } = readFixture(capability, deadline());
    await expect(
      resolve(
        manager,
        { modelId: 'model-a' },
        { agentConfig: { ...agentConfig, runtimeOverrides } }
      )
    ).rejects.toBeInstanceOf(MachineFlockReadUnavailableError);
  });

  it('retains the explicit localOnly path without requesting freshness', async () => {
    const { manager, syncFlockDocOrThrow } = readFixture(createAcpCapability(), deadline());
    await expect(
      resolve(manager, { modeId: 'default', modelId: 'model-a' }, { localOnly: true })
    ).resolves.toMatchObject({ modelId: 'model-a' });
    expect(syncFlockDocOrThrow).not.toHaveBeenCalled();
  });

  it('reports absent cached projects as unavailable without misclassifying malformed selectors', async () => {
    const { manager } = readFixture(undefined, deadline());
    await expect(
      resolveLocalProjectRefOrThrow(manager, workspaceId, agentConfig.machineId, 'missing-project')
    ).rejects.toBeInstanceOf(MachineFlockReadUnavailableError);
    await expect(
      resolveLocalProjectRefOrThrow(manager, workspaceId, agentConfig.machineId, '   ')
    ).rejects.toThrow('Missing local project selector');
  });

  it('retains readable Pi override caches when a reader has no launch-source context', async () => {
    const capability = {
      ...createAcpCapability(),
      agentType: 'pi',
      sourceVersion: 'synthetic+override:fixture',
    };
    const { manager } = readFixture(capability, deadline());
    await expect(
      readAgentAcpCapability({
        manager,
        workspaceId,
        machineId: agentConfig.machineId,
        agentConfigId: agentConfig.id,
      })
    ).resolves.toMatchObject(capability);
  });

  it('bounds public selection context and never exposes private diagnostics or option values', () => {
    const failure = new MachineFlockReadUnavailableError({
      message: 'private diagnostic containing credentials',
      cause: new Error('private transport token'),
      selection: { kind: 'ACP option', id: 'option-' + 'x'.repeat(300) },
    }).toLodyError();
    expect(failure.message).toContain('ACP option');
    expect(failure.message).toContain(('option-' + 'x'.repeat(300)).slice(0, 120));
    expect(failure.message).not.toContain('x'.repeat(121));
    expect(failure.message).not.toContain('private');
    expect(failure.message).not.toContain('credentials');
  });

  it('reconciles borrowed Role thought_level when target model lacks effort while rejecting invalid explicit values', async () => {
    const capability = {
      ...createAcpCapability(),
      provenance: 'runtime' as const,
      models: [
        { modelId: 'model-a', name: 'Model A' },
        { modelId: 'gemini-pro-orchestrator', name: 'Gemini Pro Orchestrator' },
      ],
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select' as const,
          currentValue: 'model-a',
          options: [
            { value: 'model-a', name: 'Model A' },
            { value: 'gemini-pro-orchestrator', name: 'Gemini Pro Orchestrator' },
          ],
        },
        {
          id: 'thought_level',
          name: 'Thinking Level',
          category: 'thought_level',
          type: 'select' as const,
          currentValue: 'medium',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
          ],
        },
      ],
      observedModelConfigOptions: {
        'gemini-pro-orchestrator': [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select' as const,
            currentValue: 'gemini-pro-orchestrator',
            options: [
              { value: 'model-a', name: 'Model A' },
              { value: 'gemini-pro-orchestrator', name: 'Gemini Pro Orchestrator' },
            ],
          },
        ],
      },
    };
    const { manager } = readFixture(capability);
    await expect(
      resolve(
        manager,
        {
          modelId: 'gemini-pro-orchestrator',
          configOptionValues: { thought_level: 'medium' },
        },
        { agentRoleId: 'carbon-role' }
      )
    ).resolves.toMatchObject({
      modelId: 'gemini-pro-orchestrator',
    });
    const reconciled = await resolve(
      manager,
      {
        modelId: 'gemini-pro-orchestrator',
        configOptionValues: { thought_level: 'medium' },
      },
      { agentRoleId: 'carbon-role' }
    );
    expect(reconciled.configOptionValues).toBeUndefined();

    await expect(
      resolve(manager, {
        modelId: 'gemini-pro-orchestrator',
        configOptionValues: { thought_level: 'medium' },
      })
    ).rejects.toThrow('Model gemini-pro-orchestrator does not offer a reasoning effort option.');
  });
});

describe('Stop protocol negotiation', () => {
  it('keeps released strict cancel payloads valid and opts modern peers into durable pause', () => {
    const legacy = z
      .object({ sessionId: z.string(), turnId: z.string(), timeoutMs: z.number() })
      .strict();
    const common = { sessionId: 'session', turnId: 'turn', timeoutMs: 10000 };
    for (const machine of [undefined, {}, { protocolCapabilities: { operationInbox: 1 } }]) {
      expect(
        legacy.parse({ ...common, ...getSessionCancelProtocolFields(machine, 'cancel-id', true) })
      ).toEqual(common);
    }
    expect(
      getSessionCancelProtocolFields(
        { protocolCapabilities: CURRENT_MACHINE_PROTOCOL_CAPABILITIES },
        'cancel-id',
        true
      )
    ).toEqual({ cancelId: 'cancel-id', pauseInbox: true });
    expect(
      getSessionCancelProtocolFields(
        { protocolCapabilities: CURRENT_MACHINE_PROTOCOL_CAPABILITIES },
        'cancel-id',
        false
      )
    ).toEqual({ cancelId: 'cancel-id', pauseInbox: false });
  });
});

describe('session command output boundary', () => {
  it.each([
    { mode: 'json', fail: false },
    { mode: 'jsonl', fail: false },
    { mode: 'human', fail: false },
    { mode: 'json', fail: true },
    { mode: 'jsonl', fail: true },
  ])('preserves $mode output and restores logging (failure=$fail)', async ({ mode, fail }) => {
    const out: string[] = [];
    const err: string[] = [];
    const capture = (chunks: string[]) =>
      new Writable({
        write(chunk, _encoding, done) {
          chunks.push(String(chunk));
          done();
        },
      });
    vi.stubGlobal('console', new Console({ stdout: capture(out), stderr: capture(err) }));
    const logger = getLogger('output-regression');
    const exitCode = process.exitCode;
    const setup = vi.spyOn(commandRuntime, 'syncCommandTime').mockImplementation(async () => {
      logger.info('setup diagnostic');
    });
    const flush = vi.spyOn(telemetry, 'flushTelemetry').mockImplementation(async () => {
      logger.info('exit diagnostic');
    });
    const withManager = makeWorkspaceCommandManagers();
    try {
      await runSessionCommand(mode === 'human' ? {} : { [mode]: true }, async () => {
        await withManager(
          'synthetic-workspace',
          {
            userId: 'synthetic-user',
            token: 'synthetic-token',
            machineId: 'synthetic-machine',
            authBaseUrl: 'https://example.invalid',
          },
          async () => ({
            cleanUp: async () => {
              logger.info('transport detached');
            },
          }),
          async () => {
            if (fail) throw new Error('synthetic failure');
            commandRuntime.printJson({ ok: true, alreadyStopped: true });
          },
          (error) => {
            throw error;
          }
        );
      });
      expect(process.exitCode).toBe(fail ? 1 : 0);
      if (mode === 'human') {
        expect(out.join('')).toContain('transport detached');
        expect(err.join('')).toBe('');
      } else {
        expect(JSON.parse(out.join(''))).toEqual(
          fail
            ? mode === 'json'
              ? { ok: false, error: 'synthetic failure' }
              : { type: 'error', error: 'synthetic failure' }
            : { ok: true, alreadyStopped: true }
        );
        for (const diagnostic of ['setup diagnostic', 'transport detached', 'exit diagnostic']) {
          expect(err.join('')).toContain(diagnostic);
        }
      }
      logger.info('after command');
      expect(out.join('')).toContain('after command');
    } finally {
      process.exitCode = exitCode;
      setup.mockRestore();
      flush.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});

describe('encrypted one-shot machine access', () => {
  it('answers from the command replica', async () => {
    const asked: unknown[] = [];
    const result = await runWithEncryptedCommandAccess(
      async (target) => {
        asked.push(target);
        return { allowed: false, reason: 'not_visible' };
      },
      () =>
        readSessionMachineAccess({
          // A service call with this token would reject before any answer.
          auth: { token: '', userId: 'machine-account', machineId: 'machine' } as never,
          workspaceId: 'workspace' as never,
          machineId: 'other-machine' as never,
        })
    );
    expect(result).toEqual({ allowed: false, reason: 'not_visible' });
    expect(asked).toEqual([{ machineId: 'other-machine', requesterUserId: 'machine-account' }]);
  });
});

describe('encrypted daemon machine access', () => {
  const access = (delegated: boolean) => {
    const asked: unknown[] = [];
    const daemon = {
      workspaceId: 'workspace',
      userId: 'machine-account',
      machineId: 'machine',
      manager: {},
      readInvocation: () => ({ active: false }),
      checkEncryptedMachineAccess: async (target: unknown) => {
        asked.push(target);
        return { allowed: true as const };
      },
    } as never;
    const result = runWithDaemonWorkspace(daemon, () =>
      readSessionMachineAccess({
        // A service call with this token would reject before any answer.
        auth: { token: '', userId: 'machine-account', machineId: 'machine' } as never,
        workspaceId: 'workspace' as never,
        machineId: 'other-machine' as never,
        ...(delegated
          ? {
              delegatedRequester: {
                userId: 'e2ee-member:verified',
                author: { sessionId: 'session', turnId: 'turn' },
              } as never,
            }
          : {}),
        localProjectId: 'project' as never,
      })
    );
    return { asked, result };
  };

  it.each([
    ['a command', false, 'machine-account'],
    ['a delegated command', true, 'e2ee-member:verified'],
  ] as const)('answers %s from the daemon', async (_name, delegated, requesterUserId) => {
    const { asked, result } = access(delegated);
    await expect(result).resolves.toEqual({ allowed: true });
    expect(asked).toEqual([
      { machineId: 'other-machine', requesterUserId, localProjectId: 'project' },
    ]);
  });
});

describe('paired machine billing entitlement while offline', () => {
  it('waits once, fails open without asking again for 30 seconds, then retries and caches', async () => {
    const { createCloudE2eeMachinePort } = await import('@/lib/cloud-cli-port');
    const { getWorkspaceBillingEntitlementBestEffort } = await import('./session');
    const { evaluateSessionCreateQuota } = await import('@lody/shared');
    type Client = NonNullable<Parameters<typeof createCloudE2eeMachinePort>[0]['client']>;
    vi.stubEnv('LODY_PLATFORM', 'cloud');
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    let online = false;
    let subscriptions = 0;
    const client: Client = {
      onUpdate: ((_ref: unknown, _args: unknown, listener: (value: unknown) => void) => {
        subscriptions += 1;
        // Offline: the subscription never answers. Online: it answers at once.
        if (online) listener({ valid: true, effectivePlanTier: 'free', checkoutPending: false });
        return () => {};
      }) as unknown as Client['onUpdate'],
      query: (() => new Promise(() => {})) as Client['query'],
      close: async () => {},
    };
    const workspaceId = 'offline-billing-workspace';
    const port = createCloudE2eeMachinePort({
      accountId: 'synthetic-machine-owner',
      workspaceId,
      genesisHash: 'ab'.repeat(32),
      machineId: 'machine',
      credential: 'a4'.repeat(32),
      authBaseUrl: 'https://synthetic.convex.cloud',
      serverBaseUrl: 'https://relay.synthetic.test',
      logger: getLogger('session'),
      client,
    });
    const manager = { cloudBilling: port.billing } as unknown as Parameters<
      typeof getWorkspaceBillingEntitlementBestEffort
    >[0];
    const workspace = { id: workspaceId, name: 'Offline', slug: null, role: 'member' };
    const read = () => getWorkspaceBillingEntitlementBestEffort(manager, workspace);
    try {
      // The first command waits for the read deadline, then fails open.
      const first = read();
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(first).resolves.toBeNull();
      expect(subscriptions).toBe(1);
      // Within 30 seconds the next command fails open at once, with no new read.
      await vi.advanceTimersByTimeAsync(29_000);
      await expect(read()).resolves.toBeNull();
      expect(subscriptions).toBe(1);
      // After 30 seconds the plan is read again; the connection is back.
      online = true;
      await vi.advanceTimersByTimeAsync(1_000);
      const free = await read();
      expect(subscriptions).toBe(2);
      expect(free).toEqual({ effectivePlanTier: 'free', checkoutPending: false });
      if (!free) throw new Error('expected a Free plan');
      expect(evaluateSessionCreateQuota({ ...free, sessionCount: 199 }).allowed).toBe(true);
      expect(evaluateSessionCreateQuota({ ...free, sessionCount: 200 }).allowed).toBe(false);
      // A successful read is cached normally again.
      await expect(read()).resolves.toEqual(free);
      expect(subscriptions).toBe(2);
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  it('allows free workspaces with 30 and >30 existing user turns to keep sending while still blocking checkoutPending', async () => {
    const { checkSessionTurnQuotaAndReadHistory } = await import('./session');
    const { SessionDocument } = await import('../lib/loro/doc');
    const { composeTestSessionDoc } = await import('../../tests/session-doc-fixture');
    const { LoroMap } = await import('loro-crdt');
    const loro = new LoroDoc();
    for (let index = 0; index < 31; index += 1) {
      const map = loro.getList('history').insertContainer(index, new LoroMap());
      map.set('id', `user-turn-${index + 1}`);
      map.set('role', 'user');
      map.set('timestamp', '2026-12-24T00:00:00.000Z');
      map.set('items', [{ type: 'text', text: `Turn ${index + 1}` }]);
    }
    loro.commit();
    const sessionDoc = new SessionDocument(
      { getDocMeta: async () => ({ meta: {} }) } as never,
      'session-over-30' as SessionId,
      async () => {},
      getLogger('session')
    );
    composeTestSessionDoc(sessionDoc, { doc: loro });

    try {
      let currentEntitlement = { effectivePlanTier: 'free' as const, checkoutPending: false };
      const makeManager = () =>
        ({
          cloudBilling: {
            getWorkspaceEntitlement: async () => currentEntitlement,
          },
        }) as unknown as Parameters<typeof checkSessionTurnQuotaAndReadHistory>[0]['manager'];

      // Free workspace at 31 existing user turns must be allowed without throwing.
      await expect(
        checkSessionTurnQuotaAndReadHistory({
          manager: makeManager(),
          workspace: { id: 'ws-free-over-30', name: 'Free', slug: 'free', role: 'owner' },
          sessionDoc,
          userTurnId: 'user-turn-32',
        })
      ).resolves.toBeUndefined();

      // Pending checkout must still block sending a new turn on the same 31-turn session.
      currentEntitlement = { effectivePlanTier: 'free', checkoutPending: true };
      await expect(
        checkSessionTurnQuotaAndReadHistory({
          manager: makeManager(),
          workspace: {
            id: 'ws-free-checkout-pending',
            name: 'Pending',
            slug: 'pending',
            role: 'owner',
          },
          sessionDoc,
          userTurnId: 'user-turn-32',
        })
      ).rejects.toThrow('Complete checkout before sending messages in this workspace.');

      // Idempotent retry of an already-persisted userTurnId still passes even while checkoutPending.
      await expect(
        checkSessionTurnQuotaAndReadHistory({
          manager: makeManager(),
          workspace: {
            id: 'ws-free-checkout-pending-idempotent',
            name: 'Pending',
            slug: 'pending',
            role: 'owner',
          },
          sessionDoc,
          userTurnId: 'user-turn-31',
        })
      ).resolves.toHaveLength(31);
    } finally {
      sessionDoc.mirror?.dispose();
    }
  });
});

describe('Focus orderKey placement during CLI session creation', () => {
  const originalAuthUrl = process.env.LODY_AUTH_URL;
  const workspaceId = 'workspace-focus-order' as WorkspaceId;
  const workspace = { id: workspaceId, name: 'Workspace', slug: 'workspace', role: 'owner' };
  const auth = {
    machineId: 'machine-1' as MachineId,
    userId: 'user-1',
    token: '',
    userName: 'User',
    userEmail: 'user@example.test',
    machineName: 'Local',
  };
  const baseMachine: MachineMeta = {
    id: auth.machineId,
    ownerUserId: auth.userId,
    name: 'Local',
    platform: 'darwin',
    arch: 'arm64',
    lastSeen: 1_800_000_000_000,
    isOnline: true,
    protocolCapabilities: {},
  } as unknown as MachineMeta;
  const baseAgent: AgentConfigMeta = {
    id: 'agent-1' as AgentConfigMeta['id'],
    machineId: auth.machineId,
    cliType: 'custom',
    agentType: 'claude',
    name: 'Claude',
    env: {},
  } as unknown as AgentConfigMeta;

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (originalAuthUrl === undefined) delete process.env.LODY_AUTH_URL;
    else process.env.LODY_AUTH_URL = originalAuthUrl;
    loadEnv();
  });

  async function createFocusOrderFixture(existingSessions: SessionMeta[]) {
    vi.stubEnv('LODY_SESSION_ID', '');
    process.env.LODY_AUTH_URL = 'https://convex.example.test';
    loadEnv();
    vi.spyOn(ConvexHttpClient.prototype, 'query').mockResolvedValue({
      allowed: true,
      requesterUserId: auth.userId,
    });
    const repo = await LoroRepo.create({});
    await repo.upsertDocMeta(getMachineRoomId(auth.machineId), baseMachine);
    const flockDoc = await repo.openFlockDoc(
      getMachineFlockDocId(workspaceId, auth.machineId),
      true
    );
    expect(writeAgentConfigToFlock(flockDoc.flock, baseAgent)).toBe(true);
    flockDoc.flock.commit();
    for (const session of existingSessions) {
      await repo.upsertDocMeta(getSessionRoomId(session.id), session);
    }
    const manager = {
      repo,
      syncMetaOrThrow: async () => {},
      syncFlockDocOrThrow: async () => {},
      isEncryptedWorkspace: () => false,
      getMachinePresenceView: async () => ({
        online: new Set<MachineId>([auth.machineId]),
        synced: true,
      }),
    } as unknown as Parameters<typeof prepareSessionInput>[2];
    return { repo, manager };
  }

  const makeSessionMeta = (id: string, overrides: Partial<SessionMeta> = {}): SessionMeta =>
    ({
      id: id as SessionId,
      machineId: auth.machineId,
      userId: auth.userId,
      createdAt: '2026-12-21T00:00:00.000Z',
      lastMessageAt: 1_800_000_000_000,
      status: { type: 'idle' },
      isArchived: false,
      cliType: 'claude',
      agentType: 'claude',
      historyBackend: 'loro',
      agentConfigId: baseAgent.id,
      ...overrides,
    }) as SessionMeta;

  it('places standalone CLI and standalone MCP sessions at the top of Status Focus', async () => {
    const keyedTop = makeSessionMeta('22222222-0000-4000-8000-000000000001', {
      orderKey: '7F0001',
    });
    const keyedSecond = makeSessionMeta('33333333-0000-4000-8000-000000000002', {
      orderKey: '800001',
    });
    const unkeyedLowUuid = makeSessionMeta('00000000-0000-4000-8000-000000000000');
    const archivedLower = makeSessionMeta('11111111-0000-4000-8000-000000000003', {
      isArchived: true,
      orderKey: '400001',
    });
    const existing = [keyedTop, keyedSecond, unkeyedLowUuid, archivedLower];
    const { repo, manager } = await createFocusOrderFixture(existing);

    // 1. External CLI standalone create (high UUID would sink without an orderKey).
    const cliSessionId = 'ffffffff-0000-4000-8000-000000000001' as SessionId;
    const cliPrepared = await prepareSessionInput(
      auth,
      workspace,
      manager,
      'Standalone CLI work',
      {
        sessionId: cliSessionId,
        workspaceMetaPrewriteSatisfied: true,
        bypassSessionQuota: true,
        historyBackend: 'loro',
      },
      { inheritSessionDefaults: false, mcpServerIds: [] },
      { targetMachine: baseMachine, agentConfig: baseAgent }
    );

    expect(isPinOrderKey(cliPrepared.meta.orderKey)).toBe(true);
    const layoutAfterCli = buildStatusViewLayout({
      sessions: statusViewSessionsFromMetas([...existing, cliPrepared.meta]),
      sections: [],
      sectionsLoaded: true,
      canManageSections: true,
      nowMs: 1_800_000_001_000,
    });
    expect(layoutAfterCli.focus.map((row) => row.id)).toEqual([
      cliSessionId,
      keyedTop.id,
      keyedSecond.id,
      unkeyedLowUuid.id,
    ]);

    // Persist the CLI session so a subsequent MCP standalone session stacks above it.
    await repo.upsertDocMeta(getSessionRoomId(cliSessionId), cliPrepared.meta);

    // 2. MCP standalone=true create from inside another session (keeps openedBySessionId,
    // sets parentConversationId: null) also lands at the top of Focus.
    const mcpStandaloneId = 'ffffffff-0000-4000-8000-000000000002' as SessionId;
    const mcpStandalone = await prepareSessionInput(
      auth,
      workspace,
      manager,
      'Standalone MCP work',
      {
        sessionId: mcpStandaloneId,
        currentSessionId: keyedSecond.id,
        conversationPlacement: { kind: 'standalone' },
        workspaceMetaPrewriteSatisfied: true,
        cloudMachineWakeSatisfied: true,
        bypassSessionQuota: true,
        historyBackend: 'loro',
      },
      { inheritSessionDefaults: false, mcpServerIds: [] }
    );

    expect(mcpStandalone.meta.openedBySessionId).toBe(keyedSecond.id);
    expect(mcpStandalone.meta.parentConversationId).toBeNull();
    expect(isPinOrderKey(mcpStandalone.meta.orderKey)).toBe(true);
    const layoutAfterMcp = buildStatusViewLayout({
      sessions: statusViewSessionsFromMetas([...existing, cliPrepared.meta, mcpStandalone.meta]),
      sections: [],
      sectionsLoaded: true,
      canManageSections: true,
      nowMs: 1_800_000_002_000,
    });
    expect(layoutAfterMcp.focus.map((row) => row.id)).toEqual([
      mcpStandaloneId,
      cliSessionId,
      keyedTop.id,
      keyedSecond.id,
      unkeyedLowUuid.id,
    ]);
  });

  it('leaves the placement of a sub-conversation to its opener, whatever section that is in', async () => {
    const opener = makeSessionMeta('33333333-0000-4000-8000-000000000002', {
      isPinned: true,
      pinSectionId: 'work',
    });
    const { manager } = await createFocusOrderFixture([opener]);
    const child = await prepareSessionInput(
      auth,
      workspace,
      manager,
      'Child',
      {
        sessionId: 'child-section' as SessionId,
        currentSessionId: opener.id,
        workspaceMetaPrewriteSatisfied: true,
        cloudMachineWakeSatisfied: true,
        bypassSessionQuota: true,
        historyBackend: 'loro',
      },
      { inheritSessionDefaults: false, mcpServerIds: [] }
    );
    expect(child.meta).not.toHaveProperty('isPinned');
    expect(child.meta).not.toHaveProperty('pinSectionId');
    expect(child.meta.orderKey).toBeUndefined();
  });

  it('creates a top-level conversation from inside a session with --standalone', async () => {
    const opener = makeSessionMeta('33333333-0000-4000-8000-000000000002', { orderKey: '800001' });
    const { manager } = await createFocusOrderFixture([opener]);
    const create = (options: Partial<CreateOptions>) =>
      prepareSessionInput(
        auth,
        workspace,
        manager,
        'Independent work',
        {
          standalone: true,
          currentSessionId: opener.id,
          workspaceMetaPrewriteSatisfied: true,
          cloudMachineWakeSatisfied: true,
          bypassSessionQuota: true,
          historyBackend: 'loro',
          ...options,
        },
        { inheritSessionDefaults: false, mcpServerIds: [] }
      );

    const { meta } = await create({});
    expect(meta.parentConversationId).toBeNull();
    expect(meta.openedBySessionId).toBe(opener.id);
    const { focus } = buildStatusViewLayout({
      sessions: statusViewSessionsFromMetas([opener, meta]),
      sections: [],
      sectionsLoaded: true,
      canManageSections: true,
      nowMs: 1_800_000_002_000,
    });
    expect(focus.map((row) => [row.id, row.children.length])).toEqual([
      [meta.id, 0],
      [opener.id, 0],
    ]);

    await expect(create({ parent: opener.id })).rejects.toThrow('--standalone');
    await expect(create({ useCurrentSessionAsParent: true })).rejects.toThrow('--standalone');
  });

  it('omits orderKey for opened-by sub-conversations, explicit parentConversationId children, and child Tabs', async () => {
    const parentTop = makeSessionMeta('22222222-0000-4000-8000-000000000001', {
      orderKey: '7F0001',
    });
    const parentSecond = makeSessionMeta('33333333-0000-4000-8000-000000000002', {
      orderKey: '800001',
    });
    const existing = [parentTop, parentSecond];
    const { manager } = await createFocusOrderFixture(existing);

    const openedByChild = await prepareSessionInput(
      auth,
      workspace,
      manager,
      'Nested child',
      {
        sessionId: 'child-opened-by' as SessionId,
        currentSessionId: parentSecond.id,
        workspaceMetaPrewriteSatisfied: true,
        cloudMachineWakeSatisfied: true,
        bypassSessionQuota: true,
        historyBackend: 'loro',
      },
      { inheritSessionDefaults: false, mcpServerIds: [] }
    );
    expect(openedByChild.meta.openedBySessionId).toBe(parentSecond.id);
    expect(openedByChild.meta.orderKey).toBeUndefined();

    const explicitSubconv = await prepareSessionInput(
      auth,
      workspace,
      manager,
      'Explicit parent child',
      {
        sessionId: 'child-explicit-parent' as SessionId,
        conversationPlacement: { kind: 'subconversation', parentConversationId: parentSecond.id },
        workspaceMetaPrewriteSatisfied: true,
        cloudMachineWakeSatisfied: true,
        bypassSessionQuota: true,
        historyBackend: 'loro',
      },
      { inheritSessionDefaults: false, mcpServerIds: [] }
    );
    expect(explicitSubconv.meta.parentConversationId).toBe(parentSecond.id);
    expect(explicitSubconv.meta.orderKey).toBeUndefined();

    const childTab = await prepareSessionInput(
      auth,
      workspace,
      manager,
      'Child tab',
      {
        sessionId: 'child-tab' as SessionId,
        parent: parentSecond.id,
        workspaceMetaPrewriteSatisfied: true,
        cloudMachineWakeSatisfied: true,
        bypassSessionQuota: true,
        historyBackend: 'loro',
      },
      { inheritSessionDefaults: false, mcpServerIds: [] }
    );
    expect(childTab.meta.parentSessionId).toBe(parentSecond.id);
    expect(childTab.meta.orderKey).toBeUndefined();

    // Parent ordering stays untouched and nested children render indented under parentSecond.
    const layout = buildStatusViewLayout({
      sessions: statusViewSessionsFromMetas([
        ...existing,
        openedByChild.meta,
        explicitSubconv.meta,
        childTab.meta,
      ]),
      sections: [],
      sectionsLoaded: true,
      canManageSections: true,
      nowMs: 1_800_000_003_000,
    });
    expect(layout.focus.map((row) => row.id)).toEqual([parentTop.id, parentSecond.id]);
    expect(layout.focus[1]?.children.map((row) => row.id)).toEqual([
      'child-explicit-parent',
      'child-opened-by',
    ]);
  });

  it('preserves existing orderKey state across retries for already-materialized sessions', async () => {
    const existingKeyed = makeSessionMeta('existing-keyed', { orderKey: '7E0001' });
    const existingLegacy = makeSessionMeta('existing-legacy');
    const otherTop = makeSessionMeta('other-top', { orderKey: '7F0001' });
    const { manager } = await createFocusOrderFixture([existingKeyed, existingLegacy, otherTop]);

    const replayedKeyed = await prepareSessionInput(
      auth,
      workspace,
      manager,
      'Replay keyed',
      {
        sessionId: existingKeyed.id,
        workspaceMetaPrewriteSatisfied: true,
        bypassSessionQuota: true,
        historyBackend: 'loro',
      },
      { inheritSessionDefaults: false, mcpServerIds: [] },
      { targetMachine: baseMachine, agentConfig: baseAgent }
    );
    expect(replayedKeyed.meta.orderKey).toBe('7E0001');

    const replayedLegacy = await prepareSessionInput(
      auth,
      workspace,
      manager,
      'Replay legacy',
      {
        sessionId: existingLegacy.id,
        workspaceMetaPrewriteSatisfied: true,
        bypassSessionQuota: true,
        historyBackend: 'loro',
      },
      { inheritSessionDefaults: false, mcpServerIds: [] },
      { targetMachine: baseMachine, agentConfig: baseAgent }
    );
    expect(replayedLegacy.meta.orderKey).toBeUndefined();
  });
});

describe('GitLab worktree session creation', () => {
  const originalAuthUrl = process.env.LODY_AUTH_URL;
  const setAuthUrl = (url: string | undefined) => {
    if (url === undefined) delete process.env.LODY_AUTH_URL;
    else process.env.LODY_AUTH_URL = url;
    loadEnv();
  };

  afterEach(() => {
    setAuthUrl(originalAuthUrl);
    vi.restoreAllMocks();
  });

  it('parses and normalizes GitLab flags purely and rejects invalid flag combinations', () => {
    expect(
      parseCreateProjectSelection(
        { gitlabRepo: '/team/sub/service.git', branch: 'release/2.0' },
        { hasParent: false }
      )
    ).toEqual({
      kind: 'gitlab',
      remoteRepo: {
        provider: 'gitlab',
        baseUrl: 'https://gitlab.com',
        repoPath: 'team/sub/service',
      },
      branch: 'release/2.0',
    });

    expect(() =>
      parseCreateProjectSelection({ gitlabRepo: 'invalid-single-segment' }, { hasParent: false })
    ).toThrow(/Invalid GitLab repository reference/);
    expect(() =>
      parseCreateProjectSelection(
        { gitlabBaseUrl: 'https://git.corp.internal' },
        { hasParent: false }
      )
    ).toThrow(/--gitlab-base-url together with --gitlab-repo/);
    expect(() =>
      parseCreateProjectSelection(
        { repo: 'org/repo', gitlabRepo: 'group/repo' },
        { hasParent: false }
      )
    ).toThrow(/at most one/);
    expect(
      parseCreateProjectSelection(
        { repo: 'LodyAI/Lody', newBranch: 'fix/blur-commit' },
        { hasParent: false }
      )
    ).toEqual({
      kind: 'github',
      repoFullName: 'LodyAI/Lody',
      newBranch: 'fix/blur-commit',
    });
    expect(() =>
      parseCreateProjectSelection({ newBranch: 'feat/orphan' }, { hasParent: false })
    ).toThrow(/--new-branch together with/);
    for (const invalid of ['-bad', 'HEAD', 'feat..bar', 'bad branch', 'foo.lock']) {
      expect(() =>
        parseCreateProjectSelection({ repo: 'org/repo', newBranch: invalid }, { hasParent: false })
      ).toThrow(/Invalid --new-branch name/);
    }
    expect(() =>
      parseCreateProjectSelection({ gitlabRepo: 'group/repo' }, { hasParent: true })
    ).toThrow(/--parent cannot be used/);
  });

  it('gates GitLab creation on gitHostControl capability and omits repoFullName on SessionMeta', async () => {
    const workspaceId = 'ws-gitlab-create' as WorkspaceId;
    const callerMachineId = 'machine-caller' as MachineId;
    const machineId = 'machine-gitlab-1' as MachineId;
    const legacyMachineId = 'machine-gitlab-old' as MachineId;
    const auth = {
      machineId: callerMachineId,
      userId: 'user-1',
      token: '',
      userName: 'User',
      userEmail: 'user@example.test',
      machineName: 'Caller Host',
    };
    const workspace = { id: workspaceId, name: 'Workspace', slug: 'ws', role: 'owner' };
    const repo = await LoroRepo.create({});
    try {
      const manager = {
        repo,
        isEncryptedWorkspace: () => false,
        getMachinePresenceView: async () => ({
          online: new Set<MachineId>([machineId, legacyMachineId]),
          synced: true,
        }),
        syncFlockDocOrThrow: async () => {},
        syncMetaOrThrow: async () => {},
        hasWorkspaceCatalogReader: () => false,
        hasPersistedCatalogRemoteState: () => true,
        persistPendingChanges: async () => {},
      } as never;
      await repo.upsertDocMeta(getMachineRoomId(machineId), {
        id: machineId,
        name: 'GitLab Host',
        ownerUserId: auth.userId,
        protocolCapabilities: { gitHostControl: 2 },
      });
      await repo.upsertDocMeta(getMachineRoomId(legacyMachineId), {
        id: legacyMachineId,
        name: 'Legacy Host',
        ownerUserId: auth.userId,
        protocolCapabilities: { gitHostControl: 1 },
      });
      for (const targetId of [machineId, legacyMachineId]) {
        const flock = await repo.openFlockDoc(getMachineFlockDocId(workspaceId, targetId));
        writeAgentConfigToFlock(flock.flock, {
          id: `agent-${targetId}` as AgentConfigMeta['id'],
          machineId: targetId,
          name: 'Agent',
          cliType: 'custom',
          agentType: 'claude',
          env: {},
        });
      }
      setAuthUrl('https://convex.example.test');
      vi.spyOn(ConvexHttpClient.prototype, 'query').mockResolvedValue({
        allowed: true,
        requesterUserId: auth.userId,
      });

      await expect(
        validateSessionCreateOptions({
          auth,
          workspace,
          manager,
          options: {
            machine: legacyMachineId,
            agentConfig: `agent-${legacyMachineId}`,
            gitlabRepo: 'team/sub/service',
            gitlabBaseUrl: 'https://git.corp.internal/gitlab',
          },
          dispatchConfig: { inheritSessionDefaults: false, mcpServerIds: [] },
        })
      ).rejects.toThrow(/does not support managed GitLab worktrees/);

      const prepared = await prepareSessionInput(
        auth,
        workspace,
        manager,
        'Run GitLab worktree task',
        {
          machine: machineId,
          agentConfig: `agent-${machineId}`,
          gitlabRepo: '/team/sub/service.git',
          gitlabBaseUrl: 'https://git.corp.internal/gitlab/',
          branch: 'release/2.0',
          workspaceMetaPrewriteSatisfied: true,
          bypassSessionQuota: true,
          historyBackend: 'loro',
        },
        { inheritSessionDefaults: false, mcpServerIds: [] }
      );
      expect(prepared.meta.project).toEqual({
        kind: 'gitlab',
        remoteRepo: {
          provider: 'gitlab',
          baseUrl: 'https://git.corp.internal/gitlab',
          repoPath: 'team/sub/service',
        },
        branch: 'release/2.0',
      });
      expect(prepared.meta.baseBranch).toBe('release/2.0');
      expect(prepared.meta.repoFullName).toBeUndefined();
    } finally {
      await repo.destroy();
    }
  });
});
