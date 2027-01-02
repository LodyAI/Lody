// @vitest-environment jsdom
import { act, createElement, type ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, getDefaultStore, Provider } from 'jotai';
import { useSessionAgentSwitch } from '../src/hooks/use-session-agent-switch';
import { agentConfigMetaCacheAtom, machineMetaCacheAtom } from '../src/atoms/doc-meta';
import {
  AGENT_ROLE_VERSION,
  CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
  getAgentConfigRoomId,
  getMachineRoomId,
  getRateLimitEntryKey,
  type ACPSessionId,
  type AgentConfigId,
  type AgentConfigMeta,
  type AgentRole,
  type AgentRoleId,
  type MachineId,
  type SessionId,
} from '@lody/shared';

// Simulate missing/offline presence independently of the known Agent catalog.
vi.mock('../src/hooks/use-online-machines', () => ({ useOnlineMachines: () => [] }));
import {
  DesktopMachineMenu,
  DesktopPermissionModeButton,
  DesktopRunConfigMenu,
} from '../src/components/sessions/desktop-run-config-menu';
import { MobileRunConfigButton } from '../src/components/mobile/mobile-run-config-button';
import { MobileSessionRunConfig } from '../src/components/mobile/mobile-session-run-config';
import type { ComposerAgentRoleItem } from '../src/lib/composer-agent-roles';
import { initI18n } from '../src/i18n';
import { Tooltip } from '@lody/ui/tooltip';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const machineId = 'machine-1' as MachineId;
const agentConfig: AgentConfigMeta = {
  id: 'config-1' as AgentConfigId,
  machineId,
  name: 'Codex Primary',
  description: undefined,
  cliType: 'builtin',
  agentType: 'codex',
  env: {},
};

const role: AgentRole = {
  v: AGENT_ROLE_VERSION,
  id: 'role-1' as AgentRoleId,
  ownerUserId: 'user-1',
  visibility: 'private',
  name: 'Code Reviewer',
  emoji: '🔍',
  machineId,
  agentConfigId: agentConfig.id,
  runConfig: { modelId: 'gpt-5.5', modeId: 'read-only' },
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
};

const roleItem: ComposerAgentRoleItem = {
  role,
  availability: { kind: 'available' },
  agentConfig,
};

type MenuProps = ComponentProps<typeof DesktopRunConfigMenu>;

const baseProps: MenuProps = {
  agentSelection: { agentId: agentConfig.id, machineId },
  availableAgentConfigs: [agentConfig],
  showAgentNameInTrigger: true,
  modelOptions: [{ value: 'gpt-5.5', label: '5.5' }],
  selectedModelId: 'gpt-5.5',
  modeOptions: [
    { value: 'read-only', label: 'Read-only' },
    { value: 'agent', label: 'Agent' },
  ],
  selectedModeId: 'read-only',
  onAgentConfigChange: () => undefined,
  onModelChange: () => undefined,
  configOptionSelectors: [],
  configOptionValues: {},
  onConfigOptionChange: () => undefined,
};

describe('DesktopRunConfigMenu role face', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(async () => {
    await initI18n('en');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    getDefaultStore().set(agentConfigMetaCacheAtom, {});
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = undefined;
    }
    container?.remove();
    container = undefined;
  });

  const render = async (props: Partial<MenuProps> = {}): Promise<HTMLDivElement> => {
    await act(async () => {
      root?.render(
        createElement(
          Tooltip.Provider,
          { delayDuration: 0 },
          createElement(DesktopRunConfigMenu, { ...baseProps, ...props })
        )
      );
    });
    return container as HTMLDivElement;
  };

  it('keeps the selected ACP model face while sending locks the menu', async () => {
    const props: Partial<MenuProps> = {
      modelOptions: [],
      selectedModelId: 'provider-default',
      configOptionSelectors: [
        {
          configId: 'model',
          category: 'model',
          label: 'Model',
          type: 'select',
          currentValue: 'provider-default',
          options: [
            { value: 'provider-default', label: 'Default model' },
            { value: 'selected-model', label: 'Selected model' },
          ],
        },
      ],
      configOptionValues: { model: 'selected-model' },
    };
    const view = await render(props);
    const face = view.querySelector('[data-run-config-trigger]')?.textContent;
    expect(face).toContain('Selected model');
    await render({ ...props, disabledReason: 'Configuration is locked while sending' });
    const trigger = view.querySelector<HTMLButtonElement>('[data-run-config-trigger]');
    expect(trigger?.textContent).toBe(face);
    expect(trigger?.getAttribute('aria-disabled')).toBe('true');
    await act(async () => {
      trigger?.click();
    });
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it('shows speed tiers on the face as glyphs only and keeps their names in the menu', async () => {
    const speedSelector = {
      configId: 'fast-mode',
      category: 'other',
      label: 'Speed',
      type: 'select' as const,
      currentValue: 'off',
      options: [
        { value: 'off', label: 'Standard' },
        { value: 'fast', label: 'Fast' },
        { value: 'ultrafast', label: 'Ultrafast' },
      ],
    };
    const speedGlyph = async (value: string) => {
      const view = await render({
        configOptionSelectors: [speedSelector],
        configOptionValues: { 'fast-mode': value },
      });
      const trigger = view.querySelector<HTMLButtonElement>('[data-run-config-trigger]')!;
      return { trigger, glyph: trigger.querySelector('[role="img"]') };
    };

    const fast = await speedGlyph('fast');
    expect(fast.glyph?.getAttribute('aria-label')).toBe('Fast');
    expect(fast.trigger.textContent).not.toContain('Fast');
    const fastMarkup = fast.glyph?.outerHTML;

    const ultra = await speedGlyph('ultrafast');
    expect(ultra.glyph?.getAttribute('aria-label')).toBe('Ultrafast');
    expect(ultra.trigger.textContent).not.toContain('Ultrafast');
    expect(ultra.glyph?.outerHTML).not.toBe(fastMarkup);

    expect((await speedGlyph('off')).glyph).toBeNull();

    await speedGlyph('ultrafast');
    await act(async () => {
      ultra.trigger.click();
    });
    expect(document.querySelector('[role="menu"]')?.textContent).toContain('Ultrafast');
  });

  it('offers a quiet Set up Lody Agent action inside the Composer Agent menu when provided', async () => {
    const onSetupLodyAgent = vi.fn();
    const view = await render({ onSetupLodyAgent } as Partial<MenuProps>);
    const trigger = view.querySelector<HTMLButtonElement>('[data-run-config-trigger]')!;
    await act(async () => {
      trigger.click();
    });
    const agentSubTrigger = document.querySelector<HTMLElement>(
      '[data-testid="run-config-agent-trigger"]'
    );
    expect(agentSubTrigger).not.toBeNull();
    await act(async () => {
      agentSubTrigger?.click();
    });
    const setupItem = document.querySelector<HTMLElement>(
      '[data-testid="run-config-setup-lody-agent"]'
    );
    expect(setupItem?.textContent).toContain('Set up Lody Agent');
    await act(async () => {
      setupItem?.click();
    });
    expect(onSetupLodyAgent).toHaveBeenCalledOnce();
  });

  it('keeps Role identity and pinned values on the locked face', async () => {
    const props = {
      agentRoles: { items: [roleItem], selectedRoleId: role.id, onSelect: () => undefined },
    };
    const view = await render(props);
    const face = view.textContent;
    await render({ ...props, disabledReason: 'Configuration is locked while sending' });
    expect(view.textContent).toBe(face);
    expect(view.querySelector('[data-run-config-trigger]')?.textContent).toContain('Code Reviewer');
  });

  it('keeps the mobile model face visible while disabling its configuration sheet', async () => {
    await act(async () => {
      root?.render(
        createElement(MobileSessionRunConfig, {
          ...baseProps,
          onModeChange: () => undefined,
          disabled: true,
        })
      );
    });
    const trigger = container?.querySelector<HTMLButtonElement>(
      'button[aria-label="Run configuration"]'
    );
    expect(trigger?.textContent).toContain('5.5');
    expect(trigger?.disabled).toBe(true);
    await act(async () => {
      trigger?.click();
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('gives the button to the Role alone and leaves its values inert beside it', async () => {
    const view = await render({
      agentRoles: { items: [roleItem], selectedRoleId: role.id, onSelect: () => undefined },
    });
    const trigger = view.querySelector('button[aria-label="Run configuration"]');
    // The Role IS the whole run configuration, so it is the only thing to click.
    expect(trigger?.textContent).toContain('Code Reviewer');
    expect(trigger?.textContent).not.toContain('Codex Primary');
    expect(trigger?.textContent).not.toContain('5.5');

    // Its values are still stated — outside the button, and outside every other
    // control: changing one by hand is what stops the configuration being that
    // Role, so it must not be a knob sitting next to the Role's own name.
    expect(view.textContent).toContain('5.5');
    const valueFace = [...view.querySelectorAll('span')].find(
      (node) => node.textContent === '5.5' || node.textContent?.startsWith('5.5')
    );
    expect(valueFace?.closest('button')).toBeNull();
  });

  it('states the permission the Role pins, since it is part of what was picked', async () => {
    const view = await render({
      agentRoles: { items: [roleItem], selectedRoleId: role.id, onSelect: () => undefined },
    });
    const trigger = view.querySelector('button[aria-label="Run configuration"]');
    expect(trigger?.textContent).not.toContain('Read-only');
    // Beside the button, with the rest of the values the Role decided — the
    // composer drops its own permission button while a Role pins it.
    expect(view.textContent).toContain('Read-only');
  });

  it('leaves permission out of the face when the Role does not pin it', async () => {
    const view = await render({
      agentRoles: {
        items: [{ ...roleItem, role: { ...role, runConfig: { modelId: 'gpt-5.5' } } }],
        selectedRoleId: role.id,
        onSelect: () => undefined,
      },
    });
    expect(view.textContent).not.toContain('Read-only');
  });

  async function openAgentOptions(view: HTMLElement, count: number) {
    await act(async () => {
      view
        .querySelector('button[aria-label="Run configuration"]')
        ?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    });
    await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
    const agent = document.querySelector<HTMLElement>('[data-testid="run-config-agent-trigger"]');
    expect(agent).not.toBeNull();
    expect(agent!.getAttribute('aria-disabled')).not.toBe('true');
    await act(async () => {
      agent!.focus();
      agent!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', bubbles: true })
      );
    });
    await vi.waitFor(() =>
      expect(document.querySelectorAll('[data-testid="chat-agent-option"]')).toHaveLength(count)
    );
  }

  it('lets an existing session explicitly switch to the only replacement custom Agent', async () => {
    const store = createStore();
    const session = {
      id: 'old-session' as SessionId,
      machineId,
      agentConfigId: 'old-config' as AgentConfigId,
      cliType: 'custom' as const,
      agentType: 'custom-old',
      acpSessionId: 'old-acp' as ACPSessionId,
    };
    const replacement: AgentConfigMeta = {
      ...agentConfig,
      name: 'Replacement',
      cliType: 'custom',
      agentType: 'custom-new',
      customAcp: { command: 'fixture-agent' },
    };
    store.set(machineMetaCacheAtom, {
      [getMachineRoomId(machineId)]: {
        id: machineId,
        name: 'Machine',
        cliVersion: '1.0.0',
        os: 'linux',
        sessions: [session.id],
        protocolCapabilities: CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
      },
    });
    store.set(agentConfigMetaCacheAtom, { [getAgentConfigRoomId(replacement.id)]: replacement });

    let agent!: ReturnType<typeof useSessionAgentSwitch>;
    function SessionMenu() {
      agent = useSessionAgentSwitch({
        session,
        mq: [],
        hasPendingConfig: false,
        conversationConfig: { agentConfigId: session.agentConfigId, modeId: 'agent-full-access' },
        sessionRuntimeConfig: null,
        isEmptyConversation: false,
        allowEmptyAgentSelection: false,
        hasRuntime: true,
        onUpdateEmptyAgent: () => {
          throw new Error('unexpected empty session update');
        },
      });
      const { target, mode } = agent.resolveComposerAgent();
      return (
        <DesktopRunConfigMenu
          {...baseProps}
          availableAgentConfigs={undefined}
          allowedMachineIds={[machineId]}
          agentSelection={
            target.agentConfigId ? { agentId: target.agentConfigId, machineId } : null
          }
          agentLockMode={mode.kind}
          onAgentConfigChange={mode.kind === 'locked' ? undefined : mode.onSelectAgent}
        />
      );
    }
    await act(async () => {
      root!.render(
        <Provider store={store}>
          <Tooltip.Provider delayDuration={0}>
            <SessionMenu />
          </Tooltip.Provider>
        </Provider>
      );
    });

    await openAgentOptions(container!, 1);
    expect(agent.preferences.modeId).toBe('agent-full-access');
    expect(agent.prepareTurnSend().fields).toMatchObject({
      agentConfigId: session.agentConfigId,
      resume: session.acpSessionId,
    });
    const option = document.querySelector<HTMLElement>('[data-testid="chat-agent-option"]')!;
    expect(option.dataset.agentConfigId).toBe(replacement.id);
    await act(async () => option.click());
    expect(agent.prepareTurnSend().fields).toEqual({
      agentConfigId: replacement.id,
      cliType: 'custom',
      agentType: replacement.agentType,
    });
    expect(agent.preferences.modeId).toBeUndefined();
  });

  it('lets a blank tab switch Agents without online presence and keeps its machine scope', async () => {
    const second: AgentConfigMeta = {
      ...agentConfig,
      id: 'config-2' as AgentConfigId,
      name: 'Claude Secondary',
      agentType: 'claude',
    };
    const otherMachine: AgentConfigMeta = {
      ...agentConfig,
      id: 'config-other' as AgentConfigId,
      machineId: 'machine-other' as MachineId,
    };
    getDefaultStore().set(
      agentConfigMetaCacheAtom,
      Object.fromEntries([agentConfig, second, otherMachine].map((config) => [config.id, config]))
    );
    let chosen: MenuProps['agentSelection'] = baseProps.agentSelection;
    const view = await render({
      availableAgentConfigs: undefined,
      allowedMachineIds: [machineId],
      onAgentConfigChange: (selection) => {
        chosen = selection;
      },
    });
    await openAgentOptions(view, 2);
    const target = document.querySelector<HTMLElement>(
      `[data-agent-config-id="${second.id}"][data-testid="chat-agent-option"]`
    );
    await act(async () => target!.click());
    expect(chosen).toEqual({ agentId: second.id, machineId });
    await render({
      availableAgentConfigs: undefined,
      allowedMachineIds: [machineId],
      agentSelection: chosen,
    });
    expect(
      view.querySelector<HTMLElement>('[data-run-config-trigger]')?.dataset.agentConfigId
    ).toBe(second.id);
  });

  it.each([
    { allowedMachineIds: [] as MachineId[], agentLockMode: 'unlocked' as const },
    { allowedMachineIds: [machineId], agentLockMode: 'locked' as const },
  ])(
    'keeps Agent selection locked for scope/lock $agentLockMode $allowedMachineIds',
    async (props) => {
      getDefaultStore().set(agentConfigMetaCacheAtom, { [agentConfig.id]: agentConfig });
      const view = await render({ ...props, availableAgentConfigs: undefined });
      await act(async () => {
        view
          .querySelector('button[aria-label="Run configuration"]')
          ?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      });
      await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
      const agent = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (element) => element.textContent?.startsWith('Agent')
      );
      expect(agent?.getAttribute('aria-disabled')).toBe('true');
      expect(document.querySelector('[data-testid="chat-agent-option"]')).toBeNull();
    }
  );

  it('binds same-name Agent options to the IDs used by their selection action', async () => {
    const second: AgentConfigMeta = {
      ...agentConfig,
      id: 'config-2' as AgentConfigId,
      machineId: 'machine-2' as MachineId,
    };
    let chosen: { agentId: AgentConfigId; machineId: MachineId } | undefined;
    const view = await render({
      availableAgentConfigs: [agentConfig, second],
      onAgentConfigChange: (selection) => {
        chosen = selection;
      },
    });
    await openAgentOptions(view, 2);
    const options = [
      ...document.querySelectorAll<HTMLElement>('[data-testid="chat-agent-option"]'),
    ];
    expect(
      options.map((element) => [element.dataset.agentConfigId, element.dataset.machineId])
    ).toEqual([
      [agentConfig.id, agentConfig.machineId],
      [second.id, second.machineId],
    ]);
    const target = options.find((element) => element.dataset.agentConfigId === second.id)!;
    await act(async () => target.click());
    expect(chosen).toEqual({ agentId: second.id, machineId: second.machineId });
    await render({ availableAgentConfigs: [agentConfig, second], agentSelection: chosen });
    const actualSelection = view.querySelector<HTMLElement>('[data-run-config-trigger]');
    expect(actualSelection?.dataset.agentConfigId).toBe(second.id);
    expect(actualSelection?.dataset.machineId).toBe(second.machineId);
  });

  it('displays weekly used quota percentages and tones on desktop Harness agent rows', async () => {
    const claudeCfg: AgentConfigMeta = {
      id: 'cfg-claude' as AgentConfigId,
      machineId,
      name: 'Claude Code',
      cliType: 'builtin',
      agentType: 'claude',
      env: {},
    };
    const codexCfg: AgentConfigMeta = {
      id: 'cfg-codex' as AgentConfigId,
      machineId,
      name: 'Codex',
      cliType: 'builtin',
      agentType: 'codex',
      env: {},
    };
    const store = getDefaultStore();
    store.set(machineMetaCacheAtom, {
      [getMachineRoomId(machineId)]: {
        id: machineId,
        name: 'MacBook Pro',
        cliVersion: '1.0.0',
        os: 'darwin',
        sessions: [],
        acpCapabilities: {
          [claudeCfg.id]: { rateLimits: { version: 1, query: true } },
          [codexCfg.id]: { rateLimits: { version: 1, query: true } },
        },
        raceLimits: {
          [getRateLimitEntryKey('claude', 'claude', claudeCfg.id)]: {
            limitId: 'claude',
            scope: { providerId: 'claude' },
            planName: 'Claude Max',
            windows: [
              { usedPercent: 36, windowDurationSeconds: 5 * 60 * 60, resetsAtEpochSeconds: null },
              {
                usedPercent: 22,
                windowDurationSeconds: 7 * 24 * 60 * 60,
                resetsAtEpochSeconds: null,
              },
            ],
          },
          [getRateLimitEntryKey('codex', 'codex', codexCfg.id)]: {
            limitId: 'codex',
            scope: { providerId: 'codex' },
            planName: 'ChatGPT Pro',
            windows: [
              { usedPercent: 72, windowDurationSeconds: 5 * 60 * 60, resetsAtEpochSeconds: null },
              {
                usedPercent: 86,
                windowDurationSeconds: 7 * 24 * 60 * 60,
                resetsAtEpochSeconds: null,
              },
            ],
          },
        },
      } as unknown as Record<string, never>,
    });

    try {
      const view = await render({
        availableAgentConfigs: [claudeCfg, codexCfg],
        agentSelection: { agentId: claudeCfg.id, machineId },
      });
      await act(async () => {
        view
          .querySelector('button[aria-label="Run configuration"]')
          ?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      });
      await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
      const agent = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
        el.textContent?.startsWith('Agent')
      );
      expect(agent).toBeDefined();
      await act(async () => {
        agent!.focus();
        agent!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', bubbles: true })
        );
      });
      await vi.waitFor(() =>
        expect(document.querySelectorAll('[data-testid="chat-agent-option"]')).toHaveLength(2)
      );
      const options = [
        ...document.querySelectorAll<HTMLElement>('[data-testid="chat-agent-option"]'),
      ];
      const claudeRow = options.find((el) => el.dataset.agentConfigId === claudeCfg.id)!;
      const codexRow = options.find((el) => el.dataset.agentConfigId === codexCfg.id)!;

      expect(claudeRow.querySelector('[data-quota-tone]')?.textContent).toBe('22%');
      expect(claudeRow.querySelector('[data-quota-tone]')?.getAttribute('data-quota-tone')).toBe(
        'normal'
      );
      expect(codexRow.querySelector('[data-quota-tone]')?.textContent).toBe('86%');
      expect(codexRow.querySelector('[data-quota-tone]')?.getAttribute('data-quota-tone')).toBe(
        'warning'
      );
    } finally {
      store.set(machineMetaCacheAtom, {});
    }
  });
});

describe('DesktopMachineMenu offline selection', () => {
  const longName = 'ubuntu-gpu-workstation-shanghai-02';
  let view: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    await initI18n();
    view = document.createElement('div');
    document.body.append(view);
    root = createRoot(view);
  });

  afterEach(() => {
    act(() => root.unmount());
    view.remove();
  });

  const renderTrigger = (offline: boolean) => {
    act(() =>
      root.render(
        <DesktopMachineMenu
          value={machineId}
          selectedLabel={longName}
          offline={offline}
          options={[]}
          onChange={() => {}}
        />
      )
    );
    return view.querySelector<HTMLElement>('[data-testid="chat-machine-trigger"]');
  };

  it('keeps the offline mark outside the machine name that truncates', () => {
    const trigger = renderTrigger(true);
    const name = Array.from(trigger?.querySelectorAll('span') ?? []).find((element) =>
      element.textContent?.startsWith(longName)
    );

    expect(name?.textContent).toBe(longName);
    expect(trigger?.textContent).toContain('Offline');
  });

  it('shows no offline mark for an available machine', () => {
    expect(renderTrigger(false)?.textContent).not.toContain('Offline');
  });

  it('renders a joined cloud machine pill with clickable power/spec settings and no duplicate cloud icon', () => {
    let openedFor: MachineId | null = null;
    act(() =>
      root.render(
        <DesktopMachineMenu
          value={machineId}
          options={[
            {
              value: machineId,
              label: 'Lody Cloud Machine',
              cloud: { shape: 'b-16', region: 'us-east', displayState: 'awake' },
            },
          ]}
          onChange={() => {}}
          onOpenCloudMachineSettings={(id) => {
            openedFor = id;
          }}
        />
      )
    );

    const trigger = view.querySelector<HTMLElement>('[data-testid="chat-machine-trigger"]');
    const settingsBtn = view.querySelector<HTMLButtonElement>(
      '[data-testid="chat-cloud-machine-settings"]'
    );
    expect(trigger?.textContent).toContain('Lody Cloud Machine');
    expect(trigger?.textContent).not.toContain('16C · 32G');
    expect(settingsBtn?.textContent).toContain('16C · 32G');
    // Only the leading cloud icon should render inside the joined pill (no duplicate icon on the spec).
    expect(trigger?.querySelectorAll('svg').length).toBe(1);
    expect(settingsBtn?.querySelectorAll('svg').length).toBe(0);

    act(() => settingsBtn?.click());
    expect(openedFor).toBe(machineId);
  });

  it('renders inline cloud spec without settings button when onOpenCloudMachineSettings is omitted', () => {
    act(() =>
      root.render(
        <DesktopMachineMenu
          value={machineId}
          options={[
            {
              value: machineId,
              label: 'Lody Cloud Machine',
              cloud: { shape: 'm-8', region: 'us-east', displayState: 'awake' },
            },
          ]}
          onChange={() => {}}
        />
      )
    );

    const trigger = view.querySelector<HTMLElement>('[data-testid="chat-machine-trigger"]');
    expect(trigger?.textContent).toContain('Lody Cloud Machine');
    expect(trigger?.textContent).toContain('8C · 16G');
    expect(trigger?.querySelectorAll('svg').length).toBe(1);
    expect(view.querySelector('[data-testid="chat-cloud-machine-settings"]')).toBeNull();
  });
});

describe('permission mode id aliases', () => {
  let view: HTMLDivElement;
  let root: Root;

  const antigravityModes = [
    { value: 'default', label: 'Default' },
    { value: 'accept-edits', label: 'Accept edits' },
    { value: 'auto', label: 'Auto' },
    { value: 'plan', label: 'Plan' },
  ];
  const claudeModes = [
    { value: 'default', label: 'Default' },
    { value: 'acceptEdits', label: 'Accept Edits' },
  ];

  beforeEach(async () => {
    await initI18n('en');
    view = document.createElement('div');
    document.body.append(view);
    root = createRoot(view);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    view.remove();
  });

  const renderDesktopPermission = (
    selectedModeId: string,
    modeOptions = antigravityModes
  ): {
    button: HTMLButtonElement | null;
    ariaLabel: string | null;
    icon: SVGSVGElement | null;
  } => {
    act(() => {
      root.render(
        createElement(
          Tooltip.Provider,
          { delayDuration: 0 },
          createElement(DesktopPermissionModeButton, {
            modeOptions,
            selectedModeId,
            onModeChange: () => undefined,
          })
        )
      );
    });
    const button = view.querySelector<HTMLButtonElement>('button');
    return {
      button,
      ariaLabel: button?.getAttribute('aria-label') ?? null,
      icon: button?.querySelector<SVGSVGElement>('svg') ?? null,
    };
  };

  it('renders the edit icon for accept-edits exactly like acceptEdits on desktop', () => {
    const defaultButton = renderDesktopPermission('default');
    const kebabButton = renderDesktopPermission('accept-edits');
    const camelButton = renderDesktopPermission('acceptEdits', claudeModes);

    expect(defaultButton.button?.getAttribute('data-variant')).toBe('ghost');
    expect(defaultButton.button?.getAttribute('data-size')).toBe('small');
    expect(defaultButton.icon?.getAttribute('stroke-width')).toBe('1.5');
    expect(kebabButton.ariaLabel).toBe('Mode: Accept edits');
    expect(kebabButton.icon?.classList.contains('lucide-pen-line')).toBe(true);
    expect(camelButton.icon?.classList.contains('lucide-pen-line')).toBe(true);
    expect(kebabButton.icon?.innerHTML).toBe(camelButton.icon?.innerHTML);
    expect(defaultButton.icon?.classList.contains('lucide-shield-check')).toBe(true);
  });

  it('shows the edit indicator on the mobile composer for accept-edits instead of hiding it', () => {
    const renderMobile = (
      selectedModeId: string,
      modeOptions = antigravityModes
    ): SVGSVGElement | null => {
      act(() => {
        root.render(
          createElement(MobileRunConfigButton, {
            modelOptions: [{ value: 'gemini-3', label: 'Gemini 3' }],
            selectedModelId: 'gemini-3',
            modeOptions,
            selectedModeId,
            onOpen: () => undefined,
          })
        );
      });
      return view.querySelector<SVGSVGElement>('button svg');
    };

    expect(renderMobile('default')).toBeNull();
    const kebabIcon = renderMobile('accept-edits');
    const camelIcon = renderMobile('acceptEdits', claudeModes);
    expect(kebabIcon?.classList.contains('lucide-pen-line')).toBe(true);
    expect(kebabIcon?.innerHTML).toBe(camelIcon?.innerHTML);
  });
});
