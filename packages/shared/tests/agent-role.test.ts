import {
  applyAgentRoleProposal,
  AgentRoleProposalCommandSchema,
  type AgentRoleProposalMeta,
} from '../src/agent-role-proposal';
import { describe, expect, it } from 'vitest';

import {
  AGENT_ROLE_VERSION,
  bindAgentRoleTarget,
  canManageAgentRole,
  formatAgentRoleMentionValue,
  getAgentRoleTargets,
  reconcileAgentRoleRunConfig,
  resolveAgentRoleMentionValue,
  canReadAgentRole,
  isAgentRoleContentEqual,
  isSensitiveAgentRoleConfigOptionKey,
  getAgentRoleMentionSlug,
  listAccessibleAgentRoles,
  normalizeAgentRole,
  normalizeAgentRoleMentionSlug,
  normalizeAgentRoleRunConfig,
  resolveAgentRoleAvailability,
  selectAgentRoleCapability,
  type AgentRole,
  type AgentRoleAvailabilityContext,
} from '../src/agent-role';
import type { AcpCapabilityCacheEntry } from '../src/ai';
import type { AgentConfigId, AgentRoleId, MachineId } from '../src/ids';

const role = (overrides: Partial<AgentRole> = {}): AgentRole => ({
  v: AGENT_ROLE_VERSION,
  id: 'role-1' as AgentRoleId,
  ownerUserId: 'user-1',
  visibility: 'private',
  name: 'Reviewer',
  machineId: 'machine-1' as MachineId,
  agentConfigId: 'config-1' as AgentConfigId,
  runConfig: { modelId: 'gpt-5.6' },
  revision: 1,
  createdAt: 10,
  updatedAt: 10,
  ...overrides,
});

const context = (
  overrides: Partial<AgentRoleAvailabilityContext> = {}
): AgentRoleAvailabilityContext => ({
  authorizedMachineIds: new Set(['machine-1' as MachineId]),
  onlineMachineIds: new Set(['machine-1' as MachineId]),
  agentConfigMachineIds: new Map([['config-1' as AgentConfigId, 'machine-1' as MachineId]]),
  loadedAgentConfigMachineIds: new Set(['machine-1' as MachineId]),
  ...overrides,
});

describe('agent role description', () => {
  it('reads legacy roles as blank and bounds descriptions by Unicode code point', () => {
    expect(normalizeAgentRole(role())?.description ?? '').toBe('');
    for (const character of ['a', '中', '😀']) {
      const description = character.repeat(140);
      expect(normalizeAgentRole(role({ description }))?.description).toBe(description);
      expect(normalizeAgentRole(role({ description: description + character }))?.description).toBe(
        description
      );
    }
    expect(normalizeAgentRole({ ...role(), description: 42 })).toBeUndefined();
  });
});

describe('agent role mention slug', () => {
  it('keeps non-ASCII text but removes what an `@` token cannot carry', () => {
    expect(normalizeAgentRoleMentionSlug('  @Code Reviewer  ')).toBe('Code-Reviewer');
    expect(normalizeAgentRoleMentionSlug('代码 审阅')).toBe('代码-审阅');
    // A control character is invisible in the composer but still part of the
    // token, so a slug carrying one could never be typed back.
    expect(normalizeAgentRoleMentionSlug('a\u0007b')).toBe('ab');
    expect(normalizeAgentRoleMentionSlug('--x--')).toBe('x');
  });

  it('caps the slug by code point, not code unit', () => {
    const slug = normalizeAgentRoleMentionSlug('😀'.repeat(60));
    expect(Array.from(slug)).toHaveLength(40);
  });

  it('derives the mention token from the one authored name', () => {
    expect(getAgentRoleMentionSlug({ name: 'Code Reviewer' })).toBe('Code-Reviewer');
    // Renaming the Role renames its mention; the range still carries the id.
    expect(getAgentRoleMentionSlug({ name: 'Deep Reviewer' })).toBe('Deep-Reviewer');
  });
});

describe('agent role run config', () => {
  it('refuses secret-shaped option keys on write and on read', () => {
    expect(isSensitiveAgentRoleConfigOptionKey('api_key')).toBe(true);
    expect(isSensitiveAgentRoleConfigOptionKey('bearer')).toBe(true);
    expect(isSensitiveAgentRoleConfigOptionKey('thought_level')).toBe(false);

    expect(
      normalizeAgentRoleRunConfig({
        modelId: 'gpt-5.6',
        configOptionValues: {
          thought_level: 'high',
          fast: true,
          openai_api_key: 'sk-live-value',
          nested: { leaked: true },
        },
      })
    ).toEqual({
      modelId: 'gpt-5.6',
      configOptionValues: { thought_level: 'high', fast: true },
    });
  });

  it('reconciles away borrowed per-model options the target model does not support while keeping permission pins', () => {
    const capability: AcpCapabilityCacheEntry = {
      cliType: 'custom',
      agentType: 'antigravity',
      provenance: 'runtime',
      modes: [],
      models: [
        { modelId: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro' },
        { modelId: 'gemini-pro-orchestrator', name: 'Gemini Pro Orchestrator' },
      ],
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'gemini-3.1-pro',
          options: [
            { value: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro' },
            { value: 'gemini-pro-orchestrator', name: 'Gemini Pro Orchestrator' },
          ],
        },
        {
          id: 'mode',
          name: 'Permission',
          category: 'mode',
          type: 'select',
          currentValue: 'agent-auto-review',
          options: [
            { value: 'agent-auto-review', name: 'Agent (Auto Review)' },
            { value: 'yolo', name: 'YOLO' },
          ],
        },
        {
          id: 'thought_level',
          name: 'Thinking Level',
          category: 'thought_level',
          type: 'select',
          currentValue: 'medium',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
          ],
        },
      ],
      observedModelConfigOptions: {
        'gemini-pro-orchestrator': [
          {
            id: 'mode',
            name: 'Permission',
            category: 'mode',
            type: 'select',
            currentValue: 'agent-auto-review',
            options: [{ value: 'agent-auto-review', name: 'Agent (Auto Review)' }],
          },
        ],
      },
      fetchedAt: 1,
    };

    const reconciled = reconcileAgentRoleRunConfig(
      {
        modelId: 'gemini-pro-orchestrator',
        modeId: 'yolo',
        configOptionValues: {
          mode: 'yolo',
          thought_level: 'medium',
        },
      },
      capability
    );
    expect(reconciled).toEqual({
      modelId: 'gemini-pro-orchestrator',
      modeId: 'yolo',
      configOptionValues: {
        mode: 'yolo',
      },
    });
  });

  it('drops effort or fast option keys declared absent on the target model while preserving advertised values', () => {
    const capability: AcpCapabilityCacheEntry = {
      cliType: 'builtin',
      agentType: 'codex',
      provenance: 'runtime',
      modes: [],
      models: [],
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'gpt-6.2-sol',
          options: [
            { value: 'gpt-6.2-sol', name: '6.2 Sol' },
            { value: 'no-controls-model', name: 'No Controls' },
            { value: 'effort-only-model', name: 'Effort Only' },
          ],
        },
        {
          id: 'reasoning_effort',
          name: 'Effort',
          category: 'thought_level',
          type: 'select',
          currentValue: 'high',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'high', name: 'High' },
          ],
        },
        {
          id: 'fast-mode',
          name: 'Speed',
          category: 'model_config',
          type: 'select',
          currentValue: 'off',
          options: [
            { value: 'off', name: 'Standard' },
            { value: 'fast', name: 'Fast' },
          ],
        },
      ],
      declaredModelControls: {
        'no-controls-model': {
          effortValues: [],
          fastMode: false,
        },
        'effort-only-model': {
          effortValues: ['low'],
          fastMode: false,
        },
      },
      fetchedAt: 1,
    };

    expect(
      reconcileAgentRoleRunConfig(
        {
          modelId: 'no-controls-model',
          configOptionValues: {
            reasoning_effort: 'high',
            'fast-mode': 'fast',
          },
        },
        capability
      )
    ).toEqual({
      modelId: 'no-controls-model',
      configOptionValues: {},
    });

    expect(
      reconcileAgentRoleRunConfig(
        {
          modelId: 'effort-only-model',
          configOptionValues: {
            reasoning_effort: 'xhigh',
            'fast-mode': 'fast',
          },
        },
        capability
      )
    ).toEqual({
      modelId: 'effort-only-model',
      configOptionValues: {
        reasoning_effort: 'xhigh',
      },
    });
  });

  it('preserves custom-agent configOptionValues model and unknown effort while dropping provably unsupported effort', () => {
    const effortOnlyCapability: AcpCapabilityCacheEntry = {
      cliType: 'custom',
      agentType: 'antigravity',
      provenance: 'runtime',
      modes: [],
      models: [],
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
      fetchedAt: 1,
    };
    const customRunConfig = {
      configOptionValues: {
        model: 'B',
        thought_level: 'xhigh',
      },
    };
    expect(reconcileAgentRoleRunConfig(customRunConfig, effortOnlyCapability)).toBe(
      customRunConfig
    );

    const listedOnlyCapability: AcpCapabilityCacheEntry = {
      ...effortOnlyCapability,
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'A',
          options: [{ value: 'A', name: 'A' }],
        },
        ...effortOnlyCapability.configOptions!,
      ],
    };
    expect(reconcileAgentRoleRunConfig(customRunConfig, listedOnlyCapability)).toBe(
      customRunConfig
    );

    expect(
      reconcileAgentRoleRunConfig(customRunConfig, {
        ...listedOnlyCapability,
        declaredModelControls: { B: { effortValues: [] } },
      })
    ).toEqual({
      configOptionValues: { model: 'B' },
    });

    expect(
      reconcileAgentRoleRunConfig(customRunConfig, {
        ...listedOnlyCapability,
        sourceVersion: 'v1',
        observedModelConfigOptions: { B: [] },
        observedModelConfigOptionSourceVersions: { B: 'v1' },
      })
    ).toEqual({
      configOptionValues: { model: 'B' },
    });
  });

  describe('a model the runtime once reported without effort', () => {
    const answerWithoutEffort = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select' as const,
        currentValue: 'gpt-6.3-astra',
        options: [
          { value: 'gpt-6.2-sol', name: '6.2 Sol' },
          { value: 'gpt-6.3-astra', name: '6.3 Astra' },
        ],
      },
    ];
    const upgradedCodex = (
      overrides: Partial<AcpCapabilityCacheEntry> = {}
    ): AcpCapabilityCacheEntry => ({
      cliType: 'builtin',
      agentType: 'codex',
      provenance: 'runtime',
      sourceVersion: 'codex-new',
      modes: [],
      models: [],
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'gpt-6.2-sol',
          options: [
            { value: 'gpt-6.2-sol', name: '6.2 Sol' },
            { value: 'gpt-6.3-astra', name: '6.3 Astra' },
          ],
        },
        {
          id: 'reasoning_effort',
          name: 'Reasoning effort',
          category: 'thought_level',
          type: 'select',
          currentValue: 'medium',
          options: [
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
            { value: 'max', name: 'Max' },
          ],
        },
      ],
      observedModelConfigOptions: { 'gpt-6.3-astra': answerWithoutEffort },
      observedModelConfigOptionSourceVersions: { 'gpt-6.3-astra': 'codex-old' },
      fetchedAt: 1,
      ...overrides,
    });
    const astraMax = {
      modelId: 'gpt-6.3-astra',
      configOptionValues: { reasoning_effort: 'max' },
    };

    it('keeps the effort the current declaration supports', () => {
      const capability = upgradedCodex({
        declaredModelControls: {
          'gpt-6.3-astra': { effortValues: ['medium', 'high', 'max'] },
        },
        observedModelConfigOptionSourceVersions: { 'gpt-6.3-astra': 'codex-new' },
      });
      expect(reconcileAgentRoleRunConfig(astraMax, capability)).toBe(astraMax);
    });

    it('does not let an older runtime answer authorize removal', () => {
      expect(reconcileAgentRoleRunConfig(astraMax, upgradedCodex())).toBe(astraMax);
    });

    it('still removes the effort when the current runtime reports the model without it', () => {
      const capability = upgradedCodex({
        observedModelConfigOptionSourceVersions: { 'gpt-6.3-astra': 'codex-new' },
      });
      expect(reconcileAgentRoleRunConfig(astraMax, capability)).toEqual({
        modelId: 'gpt-6.3-astra',
        configOptionValues: {},
      });
    });
  });
});

describe('agent role visibility', () => {
  const mine = role({ id: 'mine' as AgentRoleId, ownerUserId: 'user-1' });
  const theirsPrivate = role({ id: 'theirs' as AgentRoleId, ownerUserId: 'user-2' });
  const theirsShared = role({
    id: 'shared' as AgentRoleId,
    ownerUserId: 'user-2',
    visibility: 'workspace',
  });

  it('hides another member private role and exposes a shared one', () => {
    expect(canReadAgentRole(mine, 'user-1')).toBe(true);
    expect(canReadAgentRole(theirsPrivate, 'user-1')).toBe(false);
    expect(canReadAgentRole(theirsShared, 'user-1')).toBe(true);
    expect(listAccessibleAgentRoles([mine, theirsPrivate, theirsShared], 'user-1')).toEqual([
      mine,
      theirsShared,
    ]);
  });

  it('lets only the owner manage a shared role', () => {
    expect(canManageAgentRole(theirsShared, 'user-1')).toBe(false);
    expect(canManageAgentRole(theirsShared, 'user-2')).toBe(true);
    expect(canManageAgentRole(mine, null)).toBe(false);
  });
});

describe('agent role availability', () => {
  it('reports the precise reason instead of falling back', () => {
    expect(resolveAgentRoleAvailability(role(), context())).toEqual({ kind: 'available' });
    expect(
      resolveAgentRoleAvailability(role(), context({ authorizedMachineIds: new Set() }))
    ).toEqual({ kind: 'unavailable', reason: 'machine_unknown' });
    expect(resolveAgentRoleAvailability(role(), context({ onlineMachineIds: new Set() }))).toEqual({
      kind: 'unavailable',
      reason: 'machine_offline',
    });
    expect(
      resolveAgentRoleAvailability(role(), context({ agentConfigMachineIds: new Map() }))
    ).toEqual({ kind: 'unavailable', reason: 'agent_config_missing' });
    expect(
      resolveAgentRoleAvailability(
        role(),
        context({
          agentConfigMachineIds: new Map([['config-1' as AgentConfigId, 'machine-2' as MachineId]]),
        })
      )
    ).toEqual({ kind: 'unavailable', reason: 'agent_config_machine_mismatch' });
  });

  it('stays unknown while that machine configs are unread', () => {
    expect(
      resolveAgentRoleAvailability(role(), context({ loadedAgentConfigMachineIds: new Set() }))
    ).toEqual({ kind: 'unknown' });
  });
});

it('preserves memory references, revises identity changes, and gates older machines', () => {
  const binding = { providerId: 'nowledge-mem', memoryId: 'reviewer' };
  const configured = role({ runConfig: { memory: binding } });
  expect(normalizeAgentRole(configured)?.runConfig.memory).toEqual(binding);
  expect(
    isAgentRoleContentEqual(
      configured,
      role({ runConfig: { memory: { ...binding, memoryId: 'designer' } } })
    )
  ).toBe(false);
  expect(resolveAgentRoleAvailability(configured, context())).toEqual({
    kind: 'unavailable',
    reason: 'memory_unsupported',
  });
  expect(
    resolveAgentRoleAvailability(
      configured,
      context({ memoryProviderMachineIds: new Set([configured.machineId]) })
    )
  ).toEqual({ kind: 'available' });
  expect(
    normalizeAgentRole({ ...configured, runConfig: { memory: { providerId: 'nowledge-mem' } } })
  ).toBeUndefined();
});

describe('agent role run config availability', () => {
  const capability = (overrides: Partial<AcpCapabilityCacheEntry> = {}) =>
    ({
      agentType: 'codex',
      cliType: 'builtin',
      provenance: 'runtime',
      models: [{ modelId: 'model-new', name: 'New' }],
      modes: [{ id: 'mode-new', name: 'New' }],
      fetchedAt: 1,
      ...overrides,
    }) as AcpCapabilityCacheEntry;
  const config = { agentType: 'codex', cliType: 'builtin' } as const;
  const judged = (entry: AcpCapabilityCacheEntry | undefined, runConfig: AgentRole['runConfig']) =>
    resolveAgentRoleAvailability(
      role({ runConfig }),
      context({ runConfigCapability: () => selectAgentRoleCapability(entry, config) })
    );

  it('keeps a Role available when its pinned model is absent from the capability probe', () => {
    expect(judged(capability(), { modelId: 'model-old' })).toEqual({ kind: 'available' });
    expect(judged(capability(), { modelId: 'model-new' })).toEqual({ kind: 'available' });
  });

  it('disables a Role whose pinned mode or permission is gone', () => {
    expect(judged(capability(), { modeId: 'mode-old' })).toEqual({
      kind: 'unavailable',
      reason: 'mode_unavailable',
    });
    expect(
      judged(
        capability({
          configOptions: [
            {
              id: 'permission_mode',
              category: '_permission',
              type: 'select',
              options: [{ value: 'ask', name: 'Ask' }],
            },
          ] as AcpCapabilityCacheEntry['configOptions'],
        }),
        { configOptionValues: { permission_mode: 'yolo' } }
      )
    ).toEqual({ kind: 'unavailable', reason: 'mode_unavailable' });
  });

  it('never judges a pin against capabilities that do not prove it is gone', () => {
    const pin = { modeId: 'mode-old' };
    expect(judged(undefined, pin)).toEqual({ kind: 'available' });
    expect(judged(capability({ provenance: undefined }), pin)).toEqual({ kind: 'available' });
    expect(judged(capability({ models: [], modes: [] }), pin)).toEqual({ kind: 'available' });
    expect(judged(capability({ modes: [] }), pin)).toEqual({ kind: 'available' });
    expect(judged(capability({ agentType: 'claude' }), pin)).toEqual({ kind: 'available' });
  });

  it('keeps the binding reason ahead of the run config one', () => {
    expect(
      resolveAgentRoleAvailability(
        role({ runConfig: { modeId: 'mode-old' } }),
        context({ onlineMachineIds: new Set(), runConfigCapability: () => capability() })
      )
    ).toEqual({ kind: 'unavailable', reason: 'machine_offline' });
  });
});

describe('agent role machine targets', () => {
  const second = {
    machineId: 'machine-2' as MachineId,
    agentConfigId: 'config-2' as AgentConfigId,
    runConfig: { modelId: 'gpt-5.6-luna' },
    alias: 'Reviewer-Linux',
  };
  const multi = role({ alias: 'Reviewer-Mac', additionalTargets: [second] });

  it('reads a v2 row and keeps one target per machine, first one wins', () => {
    const stored = {
      ...role(),
      v: 2,
      machineId: undefined,
      targets: [
        { machineId: 'machine-1', agentConfigId: 'config-1', runConfig: { modelId: 'gpt-5.6' } },
        second,
        { machineId: 'machine-2', agentConfigId: 'config-9', runConfig: {} },
      ],
    };
    const read = normalizeAgentRole(stored);
    expect(read && getAgentRoleTargets(read).map((target) => target.agentConfigId)).toEqual([
      'config-1',
      'config-2',
    ]);
    // A v2 row with no usable target is not a Role.
    expect(normalizeAgentRole({ ...stored, targets: [] })).toBeUndefined();
    expect(normalizeAgentRole({ ...stored, targets: [{ machineId: 'm' }] })).toBeUndefined();
  });

  it('drops an alias once the role runs on a single machine', () => {
    expect(normalizeAgentRole(role({ alias: 'Solo' }))?.alias).toBeUndefined();
    expect(normalizeAgentRole(multi)?.alias).toBe('Reviewer-Mac');
  });

  it('binds another machine inline and keeps every other target', () => {
    const bound = bindAgentRoleTarget(multi, 'machine-2' as MachineId);
    expect(bound).toMatchObject({
      machineId: 'machine-2',
      agentConfigId: 'config-2',
      runConfig: { modelId: 'gpt-5.6-luna' },
      alias: 'Reviewer-Linux',
    });
    expect(bound?.additionalTargets?.map((target) => target.machineId)).toEqual(['machine-1']);
    expect(bindAgentRoleTarget(multi, 'machine-3' as MachineId)).toBeUndefined();
  });

  it('resolves a mention to one machine and never guesses for a bare id', () => {
    const roles = [multi, role({ id: 'role-2' as AgentRoleId, name: 'Solo' })];
    expect(resolveAgentRoleMentionValue(roles, 'role-2')?.machineId).toBe('machine-1');
    expect(resolveAgentRoleMentionValue(roles, 'role-1')).toBeUndefined();
    expect(
      resolveAgentRoleMentionValue(
        roles,
        formatAgentRoleMentionValue('role-1' as AgentRoleId, 'machine-2' as MachineId)
      )?.agentConfigId
    ).toBe('config-2');
    expect(resolveAgentRoleMentionValue(roles, 'role-1@machine-3')).toBeUndefined();
  });
});

// Proposals share the same catalog rules as Settings while preserving unrelated fields.
describe('Agent Role proposals', () => {
  const proposal = (command: AgentRoleProposalMeta['command']): AgentRoleProposalMeta => ({
    command,
    roleId: 'role-1',
    requesterUserId: 'user-1',
  });
  it('creates a private role bound to the exact machine and Agent defaults', () => {
    const next = applyAgentRoleProposal(
      proposal({
        action: 'create',
        requestId: 'request',
        name: 'Reviewer',
        machineId: 'machine',
        agentConfigId: 'config',
        promptPrefix: 'Review carefully',
      }),
      [],
      'user-1',
      20
    );
    expect(next).toMatchObject({
      name: 'Reviewer',
      visibility: 'private',
      ownerUserId: 'user-1',
      machineId: 'machine',
      agentConfigId: 'config',
      runConfig: {},
      revision: 1,
      promptPrefix: 'Review carefully',
    });
    expect(next.createdAt).toBe(20);
  });
  it('patches the latest row, clears explicit empty fields and retains the execution snapshot', () => {
    const current = role({
      revision: 9,
      promptPrefix: 'Old',
      description: 'Keep this',
      emoji: '🐦',
      visibility: 'workspace',
    });
    const next = applyAgentRoleProposal(
      proposal({
        action: 'update',
        requestId: 'request',
        roleId: current.id,
        patch: { promptPrefix: '' },
      }),
      [current],
      'user-1',
      20
    );
    expect(next).toEqual({ ...current, promptPrefix: '', revision: 10, updatedAt: 20 });
    expect(current.promptPrefix).toBe('Old');
    expect(
      applyAgentRoleProposal(
        proposal({
          action: 'update',
          requestId: 'request',
          roleId: current.id,
          patch: { promptPrefix: '' },
        }),
        [next],
        'user-1',
        30
      )
    ).toBe(next);
  });
  it('normalizes instruction whitespace like Settings so file-based retries are no-ops', () => {
    const current = role({ promptPrefix: 'Review carefully' });
    const next = applyAgentRoleProposal(
      proposal({
        action: 'update',
        requestId: 'request',
        roleId: current.id,
        patch: { promptPrefix: '  Review carefully\n' },
      }),
      [current],
      'user-1',
      20
    );
    expect(next).toBe(current);
  });

  it('rejects deleted roles, unauthorized confirmation and duplicate mention names', () => {
    const update = proposal({
      action: 'update',
      requestId: 'request',
      roleId: 'role-1',
      patch: { name: 'New' },
    });
    expect(() => applyAgentRoleProposal(update, [], 'user-1', 20)).toThrow('no longer exists');
    expect(() => applyAgentRoleProposal(update, [role()], 'other', 20)).toThrow('requesting user');
    expect(() =>
      applyAgentRoleProposal(update, [role({ ownerUserId: 'other' })], 'user-1', 20)
    ).toThrow('not editable');
    expect(() =>
      applyAgentRoleProposal(
        update,
        [role(), role({ id: 'other' as AgentRoleId, name: 'New' })],
        'user-1',
        20
      )
    ).toThrow('already in use');
  });
  it('does not overwrite a previously created role when confirmation is retried', () => {
    const current = role({ name: 'Edited later' });
    expect(
      applyAgentRoleProposal(
        proposal({
          action: 'create',
          requestId: 'request',
          name: 'Original',
          machineId: 'machine',
          agentConfigId: 'config',
        }),
        [current],
        'user-1',
        20
      )
    ).toBe(current);
  });
  it('rejects unsupported fields, empty patches and oversized instructions', () => {
    const update = { action: 'update', requestId: 'request', roleId: 'role-1', patch: {} };
    expect(AgentRoleProposalCommandSchema.safeParse(update).success).toBe(false);
    expect(
      AgentRoleProposalCommandSchema.safeParse({ ...update, patch: { apiKey: 'synthetic' } })
        .success
    ).toBe(false);
    expect(
      AgentRoleProposalCommandSchema.safeParse({
        ...update,
        patch: { promptPrefix: 'x'.repeat(32769) },
      }).success
    ).toBe(false);
    expect(
      AgentRoleProposalCommandSchema.safeParse({
        ...update,
        patch: { description: '🐦'.repeat(140) },
      }).success
    ).toBe(true);
  });
});
