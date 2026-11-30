// @vitest-environment jsdom
import { act, createElement, type ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { getDefaultStore } from 'jotai';
import { agentConfigMetaCacheAtom } from '../src/atoms/doc-meta';
import {
  AGENT_ROLE_VERSION,
  type AgentConfigId,
  type AgentConfigMeta,
  type AgentRole,
  type AgentRoleId,
  type MachineId,
} from '@lody/shared';

// Simulate missing/offline presence independently of the known Agent catalog.
vi.mock('../src/hooks/use-online-machines', () => ({ useOnlineMachines: () => [] }));
import {
  DesktopMachineMenu,
  DesktopPermissionModeButton,
  DesktopRunConfigMenu,
} from '../src/components/sessions/desktop-run-config-menu';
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

  const openMenu = async (view: HTMLElement) => {
    // Radix opens the menu on pointerdown, not click.
    await act(async () => {
      view
        .querySelector('button[aria-label="Run configuration"]')
        ?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    return document.querySelector('[role="menu"]') as HTMLElement;
  };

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
    await act(async () => {
      view
        .querySelector('button[aria-label="Run configuration"]')
        ?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    });
    await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
    const agent = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((element) =>
      element.textContent?.startsWith('Agent')
    );
    expect(agent?.getAttribute('aria-disabled')).not.toBe('true');
    await act(async () => {
      agent!.focus();
      agent!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowRight',
          code: 'ArrowRight',
          bubbles: true,
        })
      );
    });
    await vi.waitFor(() =>
      expect(document.querySelectorAll('[data-testid="chat-agent-option"]')).toHaveLength(2)
    );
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
    await act(async () => {
      view
        .querySelector('button[aria-label="Run configuration"]')
        ?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    });
    await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
    const agent = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((element) =>
      element.textContent?.startsWith('Agent')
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

  it('surfaces skip-permissions warning on Role-pinned non-Plan modes and clears it on Plan', async () => {
    const antigravityConfig: AgentConfigMeta = {
      id: 'config-agy' as AgentConfigId,
      machineId,
      name: 'Antigravity',
      cliType: 'builtin',
      agentType: 'antigravity',
      env: {},
      runtimeOverrides: { antigravitySkipPermissions: true },
    };
    const antigravityModes = [
      { value: 'default', label: 'Default' },
      { value: 'plan', label: 'Plan' },
    ];
    const agyRole: AgentRole = {
      ...role,
      id: 'role-agy' as AgentRoleId,
      agentConfigId: antigravityConfig.id,
      runConfig: { modelId: 'gemini', modeId: 'default' },
    };
    const agyRoleItem: ComposerAgentRoleItem = {
      role: agyRole,
      availability: { kind: 'available' },
      agentConfig: antigravityConfig,
    };

    const view = await render({
      agentSelection: { agentId: antigravityConfig.id, machineId },
      availableAgentConfigs: [antigravityConfig],
      modelOptions: [{ value: 'gemini', label: 'Gemini' }],
      selectedModelId: 'gemini',
      modeOptions: antigravityModes,
      selectedModeId: 'default',
      agentRoles: {
        items: [agyRoleItem],
        selectedRoleId: agyRole.id,
        onSelect: () => undefined,
      },
    });
    expect(view.querySelector('[data-permission-warning="true"]')).not.toBeNull();

    const planRole: AgentRole = {
      ...agyRole,
      runConfig: { modelId: 'gemini', modeId: 'plan' },
    };
    await render({
      agentSelection: { agentId: antigravityConfig.id, machineId },
      availableAgentConfigs: [antigravityConfig],
      modelOptions: [{ value: 'gemini', label: 'Gemini' }],
      selectedModelId: 'gemini',
      modeOptions: antigravityModes,
      selectedModeId: 'plan',
      agentRoles: {
        items: [{ ...agyRoleItem, role: planRole }],
        selectedRoleId: planRole.id,
        onSelect: () => undefined,
      },
    });
    expect(view.querySelector('[data-permission-warning="true"]')).toBeNull();

    const safeConfig: AgentConfigMeta = { ...antigravityConfig, runtimeOverrides: undefined };
    await render({
      agentSelection: { agentId: safeConfig.id, machineId },
      availableAgentConfigs: [safeConfig],
      modelOptions: [{ value: 'gemini', label: 'Gemini' }],
      selectedModelId: 'gemini',
      modeOptions: antigravityModes,
      selectedModeId: 'default',
      agentRoles: {
        items: [{ ...agyRoleItem, agentConfig: safeConfig }],
        selectedRoleId: agyRole.id,
        onSelect: () => undefined,
      },
    });
    expect(view.querySelector('[data-permission-warning="true"]')).toBeNull();
  });

  it('surfaces skip-permissions warning and menu notice on DesktopPermissionModeButton', async () => {
    const modeOptions = [
      { value: 'default', label: 'Default' },
      { value: 'auto', label: 'Auto' },
      { value: 'plan', label: 'Plan' },
    ];
    const renderButton = async (selectedModeId: string, skipPermissionsActive: boolean) => {
      await act(async () => {
        root?.render(
          createElement(
            Tooltip.Provider,
            { delayDuration: 0 },
            createElement(DesktopPermissionModeButton, {
              modeOptions,
              selectedModeId,
              skipPermissionsActive,
            })
          )
        );
      });
      return container as HTMLDivElement;
    };

    const view = await renderButton('default', true);
    const trigger = view.querySelector<HTMLButtonElement>('button');
    expect(trigger?.getAttribute('aria-label')).toBe('Mode: Default (Skip permission requests)');
    expect(trigger?.getAttribute('title')).toBe('Mode: Default (Skip permission requests)');
    expect(trigger?.querySelector('[data-permission-warning-icon="true"]')).not.toBeNull();

    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    });
    await vi.waitFor(() =>
      expect(document.querySelector('[data-testid="skip-permissions-notice"]')).not.toBeNull()
    );
    expect(document.querySelector('[data-testid="skip-permissions-notice"]')?.textContent).toContain(
      'Plan mode still restricts edits and commands.'
    );
    expect(document.querySelectorAll('[role="menuitem"]')).toHaveLength(3);

    await renderButton('plan', true);
    const planTrigger = view.querySelector<HTMLButtonElement>('button');
    expect(planTrigger?.getAttribute('aria-label')).toBe('Mode: Plan (Skip permission requests)');
    expect(planTrigger?.querySelector('[data-permission-warning-icon="true"]')).toBeNull();
    expect(document.querySelector('[data-testid="skip-permissions-notice"]')).not.toBeNull();

    await renderButton('default', false);
    const neutralTrigger = view.querySelector<HTMLButtonElement>('button');
    expect(neutralTrigger?.getAttribute('aria-label')).toBe('Mode: Default');
    expect(neutralTrigger?.querySelector('[data-permission-warning-icon="true"]')).toBeNull();
    expect(document.querySelector('[data-testid="skip-permissions-notice"]')).toBeNull();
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
