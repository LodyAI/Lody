import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ACP_CAPABILITY_CACHE_VERSION,
  LODY_PLAN_MODE_CONFIG_ID,
  bindAgentRoleTarget,
  getAcpCapabilityCacheKey,
  getServerNow,
  resolveSessionDefaultConfigOptionValues,
  type AgentConfigMeta,
  type AgentRole,
  type MachineViewMeta,
} from '@lody/shared';
import { resolvePendingAgentRoleSelection } from '../src/lib/composer-agent-roles';
import { agentDefaultsCache } from '../src/lib/local-storage-cache';
import { writeChatLandingDefaults } from '../src/lib/chat-landing-defaults';
import {
  applyScheduleAgentEdit,
  buildScheduleAgentRunRefFromRole,
  pickScheduleAgent,
  reconcileScheduleAgentRunRef,
  seedScheduleAgentRunRef,
} from '../src/components/schedules/schedule-agent-defaults';

const agent = (id: string, machineId: string) =>
  ({ id, machineId, name: id, cliType: 'custom', agentType: 'acp' }) as unknown as AgentConfigMeta;

const machine = (id: string, capabilities: Record<string, unknown> = {}) =>
  ({
    id,
    name: id,
    ownerUserId: 'owner',
    acpCapabilities: capabilities,
  }) as unknown as MachineViewMeta;

beforeEach(() => {
  vi.stubGlobal('window', { localStorage });
  localStorage.clear();
});

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe('a new schedule starts from the chat landing’s choices', () => {
  it('reuses the landing’s remembered Agent when it runs on one of the person’s machines', () => {
    writeChatLandingDefaults('ws', { agentId: 'writer', machineId: 'studio' });
    const machines = new Map([
      ['macbook', machine('macbook')],
      ['studio', machine('studio')],
    ]);
    const agents = [agent('reviewer', 'macbook'), agent('writer', 'studio')];
    expect(
      pickScheduleAgent({
        landing: { agentId: 'writer', machineId: 'studio' },
        agents,
        machines,
      })?.id
    ).toBe('writer');
    // A remembered Agent on someone else's machine is not offered.
    expect(
      pickScheduleAgent({
        landing: { agentId: 'writer', machineId: 'studio' },
        agents,
        machines: new Map([['macbook', machines.get('macbook')!]]),
      })?.id
    ).toBe('reviewer');
    // When an AgentRole pinned `agentId` on the composer while `ordinaryAgentId` recorded
    // Lody Agent as the workspace's ordinary default, new un-roled schedules use `ordinaryAgentId`.
    expect(
      pickScheduleAgent({
        landing: {
          agentId: 'reviewer',
          machineId: 'macbook',
          ordinaryAgentId: 'writer',
          ordinaryMachineId: 'studio',
        },
        agents,
        machines,
      })?.id
    ).toBe('writer');
  });

  it('fills the remembered model and permission, and drops credentials', () => {
    const config = agent('reviewer', 'macbook');
    const host = machine('macbook', {
      [getAcpCapabilityCacheKey('reviewer')]: {
        modes: [
          { id: 'ask', name: 'Ask' },
          { id: 'auto', name: 'Auto' },
        ],
        models: [],
        configOptions: [],
        cliType: 'custom',
        agentType: 'acp',
        cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
        provenance: 'runtime',
        updatedAt: getServerNow(),
      },
    });
    // A probed custom agent publishes its permission as the `mode` option.
    agentDefaultsCache.set('reviewer', {
      modeId: null,
      modelId: 'sonnet',
      configOptionValues: {
        mode: 'auto',
        verbose: true,
        plan_mode: false,
        select_flag: 'false',
        api_key: 'secret',
      },
    });
    expect(seedScheduleAgentRunRef(config, host)).toEqual({
      agentConfigId: 'reviewer',
      modelId: 'sonnet',
      configOptionValues: { mode: 'auto', verbose: true, plan_mode: false, select_flag: 'false' },
    });
  });

  it('lets the Provider’s session defaults win over what was merely used last', () => {
    const config = {
      ...agent('reviewer', 'macbook'),
      sessionDefaults: { configOptionValues: { mode: 'auto', model: 'deep' } },
    } as AgentConfigMeta;
    agentDefaultsCache.set('reviewer', {
      modeId: null,
      modelId: null,
      configOptionValues: { mode: 'ask', model: 'fast', verbose: true },
    });
    expect(seedScheduleAgentRunRef(config, machine('macbook')).configOptionValues).toEqual({
      mode: 'auto',
      model: 'deep',
      verbose: true,
    });
  });

  it('shows the Agent’s default permission when nothing was remembered', () => {
    const config = agent('reviewer', 'macbook');
    const host = machine('macbook', {
      [getAcpCapabilityCacheKey('reviewer')]: {
        modes: [],
        models: [],
        // Probed agents advertise their permission as a `mode` config option.
        configOptions: [
          {
            id: 'mode',
            name: 'Mode',
            category: 'mode',
            type: 'select',
            currentValue: 'ask',
            options: [
              { value: 'ask', name: 'Ask' },
              { value: 'auto', name: 'Auto' },
            ],
          },
        ],
        cliType: 'custom',
        agentType: 'acp',
        cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
        provenance: 'runtime',
        updatedAt: getServerNow(),
      },
    });
    const seeded = seedScheduleAgentRunRef(config, host);
    expect(seeded.configOptionValues).toEqual({ mode: 'ask' });
  });
  it('seeds Pi without inventing a permission', () => {
    const config = { ...agent('pi', 'macbook'), cliType: 'builtin' as const, agentType: 'pi' };
    const host = machine('macbook', {
      [getAcpCapabilityCacheKey('pi')]: {
        modes: [],
        models: [],
        configOptions: [
          {
            id: 'thinking',
            name: 'Thinking',
            category: 'thought_level',
            type: 'select',
            currentValue: 'off',
            options: [{ value: 'off', name: 'Off' }],
          },
        ],
        cliType: 'builtin',
        agentType: 'pi',
        cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
        provenance: 'runtime',
        updatedAt: getServerNow(),
      },
    });
    const seeded = seedScheduleAgentRunRef(config, host);
    expect(seeded).toEqual({ agentConfigId: 'pi' });
  });

  it('reconciles Pi model-level options on switch and save, and drops unsupported hidden controls', () => {
    const piConfig = {
      ...agent('pi', 'macbook'),
      cliType: 'builtin' as const,
      agentType: 'pi',
    } as AgentConfigMeta;
    const piCapability = (thinkingCurrentValue: string) => ({
      [getAcpCapabilityCacheKey('pi')]: {
        modes: [],
        models: [
          { modelId: 'anthropic/claude-opus-4-6', name: 'Claude Opus 4.6' },
          { modelId: 'openai/o3-mini', name: 'o3-mini' },
          { modelId: 'openai/gpt-4.1-nano', name: 'gpt-4.1-nano' },
        ],
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'anthropic/claude-opus-4-6',
            options: [
              { value: 'anthropic/claude-opus-4-6', name: 'Claude Opus 4.6' },
              { value: 'openai/o3-mini', name: 'o3-mini' },
              { value: 'openai/gpt-4.1-nano', name: 'gpt-4.1-nano' },
            ],
          },
          {
            id: 'thinking',
            name: 'Thinking',
            category: 'thought_level',
            type: 'select',
            currentValue: thinkingCurrentValue,
            options: [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High' },
              { value: 'max', name: 'Max' },
            ],
          },
        ],
        declaredModelControls: {
          'anthropic/claude-opus-4-6': { effortValues: ['low', 'high', 'max'] },
          'openai/o3-mini': { effortValues: ['off', 'high'] },
          'openai/gpt-4.1-nano': { effortValues: [] },
        },
        cliType: 'builtin',
        agentType: 'pi',
        cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
        provenance: 'runtime',
        updatedAt: getServerNow(),
      },
    });

    expect(
      reconcileScheduleAgentRunRef(
        {
          agentConfigId: 'pi' as never,
          modelId: 'openai/o3-mini',
          configOptionValues: { thinking: 'max' },
        },
        piConfig,
        machine('macbook', piCapability('high'))
      )
    ).toEqual({
      agentConfigId: 'pi',
      modelId: 'openai/o3-mini',
      configOptionValues: { thinking: 'high' },
    });

    expect(
      reconcileScheduleAgentRunRef(
        {
          agentConfigId: 'pi' as never,
          modelId: 'openai/o3-mini',
          configOptionValues: { thinking: 'max' },
        },
        piConfig,
        machine('macbook', piCapability('max'))
      )
    ).toEqual({
      agentConfigId: 'pi',
      modelId: 'openai/o3-mini',
      configOptionValues: { thinking: 'off' },
    });

    expect(
      reconcileScheduleAgentRunRef(
        {
          agentConfigId: 'pi' as never,
          modelId: 'openai/gpt-4.1-nano',
          configOptionValues: { thinking: 'max' },
        },
        piConfig,
        machine('macbook', piCapability('high'))
      )
    ).toEqual({
      agentConfigId: 'pi',
      modelId: 'openai/gpt-4.1-nano',
    });

    expect(
      resolveSessionDefaultConfigOptionValues(
        {
          modelId: 'anthropic/claude-opus-4-6',
          configOptionValues: { thinking: 'max', verbose: true },
        },
        'openai/o3-mini'
      )
    ).toEqual({ verbose: true });

    agentDefaultsCache.set('pi', {
      modeId: null,
      modelId: 'openai/o3-mini',
      configOptionValues: { thinking: 'max' },
    });
    expect(seedScheduleAgentRunRef(piConfig, machine('macbook', piCapability('high')))).toEqual({
      agentConfigId: 'pi',
      modelId: 'openai/o3-mini',
      configOptionValues: { thinking: 'high' },
    });

    const piWithRawPins = {
      ...piConfig,
      sessionDefaults: {
        configOptionValues: { model: 'openai/o3-mini', mode: 'auto', thinking: 'max' },
      },
    } as AgentConfigMeta;
    localStorage.clear();
    expect(
      seedScheduleAgentRunRef(piWithRawPins, machine('macbook', piCapability('high')))
    ).toEqual({
      agentConfigId: 'pi',
      configOptionValues: { model: 'openai/o3-mini', mode: 'auto', thinking: 'high' },
    });
    expect(
      reconcileScheduleAgentRunRef(
        {
          agentConfigId: 'pi' as never,
          configOptionValues: { model: 'openai/o3-mini', mode: 'auto', thinking: 'max' },
        },
        piConfig,
        machine('macbook', piCapability('high'))
      )
    ).toEqual({
      agentConfigId: 'pi',
      configOptionValues: { model: 'openai/o3-mini', mode: 'auto', thinking: 'high' },
    });
  });

  it('reconciles observed custom ACP models, preserves borrowed/offline values, and never rewrites permissions', () => {
    const customConfig = agent('custom-acp', 'macbook');
    const host = machine('macbook', {
      [getAcpCapabilityCacheKey('custom-acp')]: {
        modes: [],
        models: [],
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'model-max',
            options: [
              { value: 'model-max', name: 'Model Max' },
              { value: 'model-high', name: 'Model High' },
              { value: 'model-unobserved', name: 'Model Unobserved' },
            ],
          },
          {
            id: 'mode',
            name: 'Permission',
            category: 'mode',
            type: 'select',
            currentValue: 'ask',
            options: [{ value: 'ask', name: 'Ask' }],
          },
          {
            id: 'thinking',
            name: 'Thinking',
            category: 'thought_level',
            type: 'select',
            currentValue: 'max',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High' },
              { value: 'max', name: 'Max' },
            ],
          },
          {
            id: 'extra_depth',
            name: 'Extra depth',
            type: 'select',
            currentValue: 'deep',
            options: [{ value: 'deep', name: 'Deep' }],
          },
        ],
        observedModelConfigOptions: {
          'model-high': [
            {
              id: 'mode',
              name: 'Permission',
              category: 'mode',
              type: 'select',
              currentValue: 'ask',
              options: [{ value: 'ask', name: 'Ask' }],
            },
            {
              id: 'thinking',
              name: 'Thinking',
              category: 'thought_level',
              type: 'select',
              currentValue: 'high',
              options: [
                { value: 'off', name: 'Off' },
                { value: 'high', name: 'High' },
              ],
            },
          ],
        },
        cliType: 'custom',
        agentType: 'acp',
        cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
        provenance: 'runtime',
        updatedAt: getServerNow(),
      },
    });

    expect(
      reconcileScheduleAgentRunRef(
        {
          agentConfigId: 'custom-acp' as never,
          configOptionValues: {
            model: 'model-high',
            mode: 'retired-permission',
            thinking: 'max',
            extra_depth: 'deep',
          },
        },
        customConfig,
        host
      )
    ).toEqual({
      agentConfigId: 'custom-acp',
      configOptionValues: {
        model: 'model-high',
        mode: 'retired-permission',
        thinking: 'high',
      },
    });

    const borrowed = {
      agentConfigId: 'custom-acp' as never,
      configOptionValues: {
        model: 'model-unobserved',
        thinking: 'max',
        extra_depth: 'deep',
      },
    };
    expect(reconcileScheduleAgentRunRef(borrowed, customConfig, host)).toBe(borrowed);

    const offline = {
      agentConfigId: 'custom-acp' as never,
      configOptionValues: {
        model: 'model-high',
        thinking: 'max',
      },
    };
    expect(reconcileScheduleAgentRunRef(offline, customConfig, undefined)).toBe(offline);
    expect(reconcileScheduleAgentRunRef(offline, customConfig, machine('macbook'))).toBe(offline);
  });

  it('freezes Role settings into AgentRunRef, detaches only on pinned drift, and waits for edited revision', () => {
    const config = {
      id: 'claude-1',
      machineId: 'macbook',
      name: 'Claude',
      cliType: 'builtin',
      agentType: 'claude',
    } as unknown as AgentConfigMeta;
    const role = bindAgentRoleTarget(
      {
        v: 1,
        id: 'role-reviewer',
        ownerUserId: 'owner',
        visibility: 'workspace',
        name: 'Reviewer',
        emoji: '🔍',
        machineId: 'macbook',
        agentConfigId: 'claude-1',
        runConfig: {
          modelId: 'sonnet',
          configOptionValues: {
            [LODY_PLAN_MODE_CONFIG_ID]: false,
          },
          memory: { providerId: 'mem0', memoryId: 'team' },
        },
        promptPrefix: 'Always review diffs thoroughly.',
        revision: 4,
        createdAt: 1,
        updatedAt: 2,
      } as unknown as AgentRole,
      'macbook' as never
    )!;

    const withSecret = buildScheduleAgentRunRefFromRole(
      {
        ...role,
        runConfig: {
          ...role.runConfig,
          configOptionValues: {
            ...role.runConfig.configOptionValues,
            api_token: 'secret-must-not-persist',
          },
        },
      },
      config,
      machine('macbook')
    );
    expect(withSecret.configOptionValues?.api_token).toBeUndefined();

    const frozen = buildScheduleAgentRunRefFromRole(role, config, machine('macbook'));
    expect(frozen).toMatchObject({
      agentConfigId: 'claude-1',
      modelId: 'sonnet',
      memory: { providerId: 'mem0', memoryId: 'team' },
      agentRole: {
        id: 'role-reviewer',
        revision: 4,
        snapshot: { id: 'role-reviewer', revision: 4, name: 'Reviewer', emoji: '🔍' },
        promptPrefix: 'Always review diffs thoroughly.',
      },
    });

    // Toggling independent Plan mode or editing an unpinned permission keeps the Role attached.
    const planToggled = applyScheduleAgentEdit(
      {
        ...frozen,
        modeId: 'acceptEdits',
        configOptionValues: { ...frozen.configOptionValues, [LODY_PLAN_MODE_CONFIG_ID]: true },
      },
      role,
      'macbook' as never
    );
    expect(planToggled.agentRole?.id).toBe('role-reviewer');

    // Changing a Role-pinned model detaches the Role while keeping the user's model edit.
    const modelChanged = applyScheduleAgentEdit(
      { ...frozen, modelId: 'opus' },
      role,
      'macbook' as never
    );
    expect(modelChanged.modelId).toBe('opus');
    expect(modelChanged.agentRole).toBeUndefined();

    // Editing a schedule whose original Role was deleted detaches stale Role metadata.
    const deletedRoleEdit = applyScheduleAgentEdit(
      { ...frozen, modeId: 'plan' },
      null,
      'macbook' as never
    );
    expect(deletedRoleEdit.agentRole).toBeUndefined();

    // In-place Role edit waits until the catalog snapshot reaches the saved revision.
    expect(
      resolvePendingAgentRoleSelection({
        roleId: role.id,
        minRevision: 5,
        items: [{ role, availability: { kind: 'available' }, agentConfig: config }],
        isInCatalog: true,
      })
    ).toBe('wait');
    expect(
      resolvePendingAgentRoleSelection({
        roleId: role.id,
        minRevision: 5,
        items: [
          {
            role: { ...role, revision: 5 },
            availability: { kind: 'available' },
            agentConfig: config,
          },
        ],
        isInCatalog: true,
      })
    ).toBe('select');
  });
});
