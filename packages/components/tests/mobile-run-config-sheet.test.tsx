// @vitest-environment jsdom
import { act, createElement, useState, type ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import {
  AGENT_ROLE_VERSION,
  ACP_CAPABILITY_CACHE_VERSION,
  type AcpConfigOptionSummary,
  getAgentConfigRoomId,
  type AgentConfigId,
  type AgentConfigMeta,
  type AgentRole,
  type AgentRoleId,
  type MachineId,
  getLodyMachinePresenceKey,
  type ClientToServer,
  type LodyPresenceInstanceId,
  type MachineAcpBinaryProgressMessage,
  type WorkspaceId,
} from '@lody/shared';

import { setLodyPresenceStatesAtom } from '../src/atoms/presence';
import { runtimeAtom, type WorkspaceRuntime } from '../src/atoms/runtime';
import { currentWorkspaceIdAtom } from '../src/atoms/workspace-context';

import { agentConfigMetaCacheAtom } from '../src/atoms/doc-meta';
import { MobileFastModeToggle } from '../src/components/mobile/mobile-fast-plan-toggles';
import { MobileRunConfigSheet } from '../src/components/mobile/mobile-run-config-sheet';
import type { ComposerAgentRoleItem } from '../src/lib/composer-agent-roles';
import { initI18n } from '../src/i18n';
import { MobileNewChatSheet } from '../src/components/mobile/mobile-new-chat-sheet';
import { MobileSessionRunConfig } from '../src/components/mobile/mobile-session-run-config';
import { buildAcpSelectorOptions } from '../src/components/shared/acp-selector-options';
import {
  useAcpSessionConfigSelectionState,
  useResolvedAcpSessionConfigSelection,
} from '../src/hooks/use-acp-session-config-selection';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
// The picker's virtualizer scrolls the active row into view; jsdom has no
// layout and therefore no `scrollIntoView`.
Element.prototype.scrollIntoView = () => undefined;
// jsdom has no pointer capture or drawer stylesheet/layout.
Element.prototype.setPointerCapture = () => undefined;
Element.prototype.releasePointerCapture = () => undefined;

const machineId = 'machine-1' as MachineId;
const agentConfig: AgentConfigMeta = {
  id: 'config-1' as AgentConfigId,
  machineId,
  name: 'Codex',
  description: undefined,
  cliType: 'builtin',
  agentType: 'codex',
  env: {},
};

const makeRole = (overrides: Partial<AgentRole> & Pick<AgentRole, 'id' | 'name'>): AgentRole => ({
  v: AGENT_ROLE_VERSION,
  ownerUserId: 'user-1',
  visibility: 'private',
  machineId,
  agentConfigId: agentConfig.id,
  runConfig: {},
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
});

const reviewer: ComposerAgentRoleItem = {
  role: makeRole({ id: 'role-1' as AgentRoleId, name: 'Code Reviewer', emoji: '🔍' }),
  availability: { kind: 'available' },
  agentConfig,
};
const retired: ComposerAgentRoleItem = {
  role: makeRole({ id: 'role-2' as AgentRoleId, name: 'Retired Reviewer' }),
  availability: { kind: 'unavailable', reason: 'agent_config_missing' },
};

type SheetProps = ComponentProps<typeof MobileRunConfigSheet>;

const baseProps: SheetProps = {
  open: true,
  onOpenChange: () => undefined,
  agentSelection: { agentId: agentConfig.id, machineId },
  allowedMachineIds: [machineId],
  onAgentConfigChange: () => undefined,
  modelOptions: [{ value: 'gpt-5.5', label: '5.5' }],
  selectedModelId: 'gpt-5.5',
  onModelChange: () => undefined,
  modeOptions: [],
  selectedModeId: null,
  onModeChange: () => undefined,
  configOptionSelectors: [],
  configOptionValues: {},
  onConfigOptionChange: () => undefined,
};

describe('MobileRunConfigSheet', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(async () => {
    await initI18n('en');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = undefined;
    }
    container?.remove();
    container = undefined;
  });

  const render = async (props: Partial<SheetProps> = {}): Promise<HTMLElement> => {
    const store = createStore();
    // Seeded so the Agent row resolves a real config, the way production reads it.
    store.set(agentConfigMetaCacheAtom, { [getAgentConfigRoomId(agentConfig.id)]: agentConfig });
    await act(async () => {
      root?.render(
        createElement(
          Provider,
          { store },
          createElement(MobileRunConfigSheet, { ...baseProps, ...props })
        )
      );
    });
    // The sheet is a Drawer, so its content is portalled out of the container.
    return document.body;
  };

  const openRolePicker = async (view: HTMLElement) => {
    const trigger = [...view.querySelectorAll('button')].find(
      (node) => node.getAttribute('aria-label') === 'Role'
    );
    await act(async () => {
      (trigger as HTMLElement).click();
    });
  };

  it('translates the generic Mode selector and activates Plan from its row label', async () => {
    await initI18n('zh_CN');
    let selection: { id: string; value: unknown } | undefined;
    const view = await render({
      configOptionSelectors: [
        {
          type: 'select',
          configId: 'mode',
          category: 'mode',
          label: 'Mode',
          currentValue: 'agent',
          options: [
            { value: 'agent', label: 'Agent' },
            { value: 'read-only', label: 'Read-only' },
          ],
        },
        {
          type: 'select',
          configId: 'collaboration_mode',
          category: 'collaboration_mode',
          label: 'Collaboration mode',
          currentValue: 'default',
          options: [
            { value: 'default', label: 'Default' },
            { value: 'plan', label: 'Plan' },
          ],
        },
      ],
      onConfigOptionChange: (id, value) => {
        selection = { id, value };
      },
    });
    expect(view.querySelector('button[aria-label="模式"]')?.textContent).toContain('Agent');
    const plan = view.querySelector('button[aria-label="计划"]')!;
    await act(async () => plan.closest('label')!.click());
    expect(selection).toEqual({ id: 'collaboration_mode', value: 'plan' });
  });

  it('keeps an unavailable Role listed, disabled, and says why', async () => {
    const onSelect = vi.fn();
    const view = await render({
      agentRoles: { items: [reviewer, retired], selectedRoleId: null, onSelect },
    });
    await openRolePicker(view);
    const option = [...view.querySelectorAll('[role="dialog"] button')].find((node) =>
      node.textContent?.includes('Retired Reviewer')
    );
    expect(option).toBeDefined();
    expect((option as HTMLButtonElement).disabled).toBe(true);
    expect(option?.textContent).toContain('its agent config no longer exists');
    await act(async () => {
      (option as HTMLElement).click();
    });
    expect(onSelect).not.toHaveBeenCalled();
  });

  describe('refreshing the selected Provider', () => {
    type RefreshMessage = Extract<ClientToServer, { type: 'machine/acp-capabilities-refresh' }>;

    const renderWithMachine = async (online: boolean) => {
      const sent: RefreshMessage[] = [];
      let reportProgress!: (index: number) => void;
      let finish!: () => void;
      const requestMachineAcpCapabilitiesRefresh = vi.fn(
        (
          message: RefreshMessage,
          options?: { onProgress?: (progress: MachineAcpBinaryProgressMessage) => void }
        ) =>
          new Promise((resolve) => {
            sent.push(message);
            reportProgress = (index) =>
              options?.onProgress?.({
                type: 'machine/acp-binary-progress',
                machineId,
                agentType: 'codex',
                status: 'reading-model-options',
                configId: message.configId,
                modelId: `model-${index}`,
                modelName: `Model ${index}`,
                modelIndex: index,
                modelCount: 3,
              });
            // Sign-in required is returned, not thrown, and skips the Flock resync.
            finish = () =>
              resolve({
                type: 'machine/acp-capabilities-refresh_response',
                machineId,
                configId: message.configId,
                cliType: 'builtin',
                agentType: 'codex',
                success: false,
                authRequired: true,
              });
          })
      );
      const store = createStore();
      store.set(agentConfigMetaCacheAtom, { [getAgentConfigRoomId(agentConfig.id)]: agentConfig });
      store.set(currentWorkspaceIdAtom, 'ws-test' as WorkspaceId);
      store.set(runtimeAtom, {
        workspaceId: 'ws-test' as WorkspaceId,
        requestMachineAcpCapabilitiesRefresh,
      } as unknown as WorkspaceRuntime);
      if (online) {
        const instanceId = 'daemon' as LodyPresenceInstanceId;
        store.set(setLodyPresenceStatesAtom, {
          [getLodyMachinePresenceKey(machineId, instanceId)]: {
            kind: 'machine',
            machineId,
            instanceId,
            updatedAt: Date.now(),
          },
        });
      }
      await act(async () => {
        root?.render(
          createElement(
            Provider,
            { store },
            createElement(MobileRunConfigSheet, { ...baseProps, offerAgentRefresh: true })
          )
        );
      });
      const view = document.body;
      const agentTrigger = () =>
        [...view.querySelectorAll('button')].find(
          (node) => node.getAttribute('aria-label') === 'Agent'
        ) as HTMLElement;
      await act(async () => agentTrigger().click());
      const refreshOption = () =>
        [...view.querySelectorAll('[role="dialog"] button')].find((node) =>
          node.textContent?.includes('Refresh Codex')
        ) as HTMLButtonElement | undefined;
      return {
        view,
        sent,
        agentTrigger,
        refreshOption,
        report: (i: number) => reportProgress(i),
        finish: () => finish(),
      };
    };

    it('reads every model of the selected Provider and shows the read on the Agent value', async () => {
      const { sent, agentTrigger, refreshOption, report, finish } = await renderWithMachine(true);
      const option = refreshOption();
      expect(option).toBeDefined();
      await act(async () => option?.click());

      expect(sent).toEqual([
        expect.objectContaining({
          type: 'machine/acp-capabilities-refresh',
          machineId,
          configId: agentConfig.id,
          force: true,
          readModelOptions: true,
        }),
      ]);
      await act(async () => report(2));
      const status = agentTrigger().querySelector('[role="status"]');
      expect(status?.getAttribute('aria-label')).toBe('Reading options for Model 2 (2/3)');
      expect(status?.textContent).toContain('2/3');
      // The Provider stays changeable during a long read.
      expect(agentTrigger().hasAttribute('disabled')).toBe(false);

      await act(async () => finish());
      expect(agentTrigger().querySelector('[role="status"]')).toBeNull();
    });

    it('offers no refresh while the Provider machine is offline', async () => {
      const { refreshOption, view } = await renderWithMachine(false);
      expect(view.querySelector('[role="dialog"]')?.textContent).toContain('Codex');
      expect(refreshOption()).toBeUndefined();
    });
  });

  const selectOption = (
    id: string,
    category: string,
    values: string[]
  ): AcpConfigOptionSummary => ({
    id,
    category,
    name: id === 'permission' ? 'Permission' : id,
    type: 'select',
    currentValue: values[0],
    options: values.map((value) => ({ value, name: value })),
  });

  // Synthetic schemas for builtins without a static catalog. Keep runtime IDs,
  // but never copy a user's catalog/model routes into the repository.
  const runtimeOptions: Record<string, AcpConfigOptionSummary[]> = {
    dimcode: [
      selectOption('mode', 'mode', ['agent', 'goal']),
      selectOption('model', 'model', ['model-a', 'model-b']),
      selectOption('permission', 'permission', ['workspace-write', 'read-only', 'full-access']),
      selectOption('thought_level', 'thought_level', ['low', 'high']),
    ],
    devin: [
      selectOption('mode', 'mode', ['accept-edits', 'ask', 'plan', 'bypass']),
      selectOption('model', 'model', ['model-a', 'model-b']),
    ],
    pi: [
      selectOption('model', 'model', ['model-a', 'model-b']),
      selectOption('thinking', 'thought_level', ['off', 'high']),
      selectOption('permission_mode', '_permission', ['ask', 'full-access']),
    ],
    'pi-legacy': [
      selectOption('model', 'model', ['model-a', 'model-b']),
      selectOption('thinking', 'thought_level', ['off', 'high']),
    ],
  };

  function NewChatHarness({ agentType }: { agentType: string }) {
    const controller = useAcpSessionConfigSelectionState({
      targetKey: agentType,
      preferenceRevision: agentType,
      preferences: {},
    });
    const configOptions = runtimeOptions[agentType];
    const options = buildAcpSelectorOptions({
      cliType: 'builtin',
      agentType,
      configId: agentConfig.id,
      selectedModeId: controller.candidates.modeId,
      selectedModelId: controller.candidates.modelId,
      configOptionValues: controller.candidates.configOptionValues,
      machine: configOptions
        ? {
            acpCapabilities: {
              [agentConfig.id]: {
                cliType: 'builtin',
                agentType,
                cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
                provenance: 'runtime',
                fetchedAt: 1,
                configOptions,
                modes: (configOptions.find((option) => option.id === 'mode')?.options ?? []).map(
                  (option) => ({ id: option.value, name: option.name })
                ),
                models: [],
              },
            },
          }
        : undefined,
    });
    const resolved = useResolvedAcpSessionConfigSelection(controller.selection, options);
    return (
      <>
        <output data-testid="selection">{JSON.stringify(resolved)}</output>
        <MobileNewChatSheet
          open
          onOpenChange={() => undefined}
          composer={
            <MobileSessionRunConfig
              agentSelection={null}
              {...options}
              {...resolved}
              onModelChange={controller.selectModel}
              onModeChange={controller.selectMode}
              onConfigOptionChange={controller.selectConfigOption}
            />
          }
        />
      </>
    );
  }

  const pressOption = async (trigger: HTMLButtonElement, target: HTMLButtonElement) => {
    document.querySelectorAll<HTMLElement>('[data-vaul-drawer]').forEach((drawer) => {
      drawer.style.transform = 'none';
    });
    await act(async () => {
      target.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    // Assert before release: exit animation can otherwise keep a closing option
    // clickable long enough for a click-only test to hide the regression.
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    await act(async () => {
      target.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
      target.click();
    });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  };

  it.each(['claude', 'codex', 'kimi', 'grok', 'deepseek', 'dimcode', 'devin', 'pi'])(
    'retains %s permission choices across pointer-down and reopening the new-chat picker',
    async (agentType) => {
      await act(async () =>
        root?.render(
          <Provider>
            <NewChatHarness agentType={agentType} />
          </Provider>
        )
      );
      await act(async () =>
        document.querySelector<HTMLButtonElement>('button[aria-label="Run configuration"]')!.click()
      );
      // The row is named after what it resolves to: a real _permission
      // selector keeps "Permission" (kimi/grok/pi), builtin modes land on "Mode",
      // and dimcode's own provider option carries the "Permission" label.
      const rowLabel =
        agentType === 'kimi' ||
        agentType === 'grok' ||
        agentType === 'dimcode' ||
        agentType === 'pi'
          ? 'Permission'
          : 'Mode';
      const trigger = document.querySelector<HTMLButtonElement>(
        `button[aria-label="${rowLabel}"]`
      )!;
      const before = document.querySelector('[data-testid="selection"]')!.textContent;
      await act(async () => trigger.click());
      const target = [...document.querySelectorAll('[role="option"]')]
        .find((node) => node.getAttribute('aria-selected') === 'false')!
        .querySelector<HTMLButtonElement>('button')!;
      const label = target.textContent!;
      await pressOption(trigger, target);
      expect(label).toContain(trigger.textContent!.trim());
      expect(document.querySelector('[data-testid="selection"]')!.textContent).not.toBe(before);
      if (agentType === 'dimcode') {
        const selection = JSON.parse(
          document.querySelector('[data-testid="selection"]')!.textContent!
        );
        expect(selection.selectedModeId).toBe('agent');
        expect(selection.configOptionValues.permission).toBe('read-only');
      }
      const selectedLabel = trigger.textContent;
      await act(async () => trigger.click());
      const selected = document.querySelector('[role="option"][aria-selected="true"]');
      expect(selected?.textContent).toContain(selectedLabel!.trim());
      expect(document.querySelectorAll('button[aria-expanded="true"]')).toHaveLength(1);
    }
  );

  it('does not invent a permission picker for older Pi runtimes without permission_mode', async () => {
    await act(async () =>
      root?.render(
        <Provider>
          <NewChatHarness agentType="pi-legacy" />
        </Provider>
      )
    );
    await act(async () =>
      document.querySelector<HTMLButtonElement>('button[aria-label="Run configuration"]')!.click()
    );
    expect(
      document.querySelector('button[aria-label="Permission"], button[aria-label="Mode"]')
    ).toBeNull();
    expect(document.querySelector('button[aria-label="Model"]')).not.toBeNull();
  });

  it('cycles MobileFastModeToggle through Standard -> Fast -> Ultrafast -> Standard for multi-tier Codex models', async () => {
    const selectors = buildAcpSelectorOptions({
      configId: agentConfig.id,
      cliType: 'builtin',
      agentType: 'codex',
      selectedModelId: 'gpt-6.2-sol',
      machine: {
        acpCapabilities: {
          [agentConfig.id]: {
            cliType: 'builtin',
            agentType: 'codex',
            cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
            provenance: 'runtime',
            fetchedAt: 1,
            modes: [],
            models: [],
            configOptions: [
              selectOption('model', 'model', ['gpt-6.2-sol']),
              {
                id: 'fast-mode',
                name: 'Speed',
                category: 'model_config',
                type: 'boolean',
                currentValue: false,
                options: [],
              },
            ],
            declaredModelControls: {
              'gpt-6.2-sol': { fastMode: true, speedTiers: ['fast', 'ultrafast'] },
            },
          },
        },
      },
    }).configOptionSelectors;

    function SpeedCycleHarness() {
      const [speed, setSpeed] = useState<string | boolean>('off');
      return (
        <>
          <output data-testid="speed">{String(speed)}</output>
          <MobileFastModeToggle
            configOptionSelectors={selectors}
            configOptionValues={{ 'fast-mode': speed }}
            onConfigOptionChange={(_, next) => setSpeed(next)}
          />
        </>
      );
    }

    await act(async () => {
      root?.render(<SpeedCycleHarness />);
    });

    const getToggle = () => container!.querySelector<HTMLButtonElement>('button')!;
    expect(container!.querySelector('[data-testid="speed"]')?.textContent).toBe('off');
    expect(getToggle().getAttribute('aria-pressed')).toBe('false');

    await act(async () => getToggle().click());
    expect(container!.querySelector('[data-testid="speed"]')?.textContent).toBe('fast');
    expect(getToggle().getAttribute('aria-pressed')).toBe('true');

    await act(async () => getToggle().click());
    expect(container!.querySelector('[data-testid="speed"]')?.textContent).toBe('ultrafast');
    expect(getToggle().getAttribute('aria-pressed')).toBe('true');

    await act(async () => getToggle().click());
    expect(container!.querySelector('[data-testid="speed"]')?.textContent).toBe('off');
    expect(getToggle().getAttribute('aria-pressed')).toBe('false');
  });

  it.each(['permission', 'agent', 'role', 'model', 'interaction', 'reasoning'])(
    'keeps provider config id %s independent of built-in controls',
    async (configId) => {
      function Harness() {
        const [value, setValue] = useState('first');
        return (
          <MobileRunConfigSheet
            {...baseProps}
            agentRoles={{ items: [reviewer], selectedRoleId: null, onSelect: () => undefined }}
            modelOptions={[{ value: 'model', label: 'Model' }]}
            selectedModelId="model"
            modeOptions={[{ value: 'read-only', label: 'Read-only' }]}
            selectedModeId="read-only"
            configOptionSelectors={[
              {
                configId,
                category: 'custom',
                type: 'select',
                label: 'Provider setting',
                currentValue: 'first',
                options: [
                  { value: 'first', label: 'First' },
                  { value: 'second', label: 'Second' },
                ],
              },
              {
                configId: 'interaction_mode',
                category: 'mode',
                type: 'select',
                label: 'Interaction',
                currentValue: 'agent',
                options: [{ value: 'agent', label: 'Agent' }],
              },
              {
                configId: 'thought_level',
                category: 'thought_level',
                type: 'select',
                label: 'Thinking',
                currentValue: 'low',
                options: [{ value: 'low', label: 'Low' }],
              },
            ]}
            configOptionValues={{ [configId]: value }}
            onConfigOptionChange={(_, next) => setValue(String(next))}
          />
        );
      }
      const store = createStore();
      store.set(agentConfigMetaCacheAtom, { [getAgentConfigRoomId(agentConfig.id)]: agentConfig });
      await act(async () =>
        root?.render(
          <Provider store={store}>
            <Harness />
          </Provider>
        )
      );
      const trigger = document.querySelector<HTMLButtonElement>(
        'button[aria-label="Provider setting"]'
      )!;
      await act(async () => trigger.click());
      expect(document.querySelectorAll('button[aria-expanded="true"]')).toHaveLength(1);
      const target = [
        ...document.querySelectorAll<HTMLButtonElement>('[role="option"] button'),
      ].find((node) => node.textContent === 'Second')!;
      await pressOption(trigger, target);
      expect(trigger.textContent).toBe('Second');
      // The fixture's modeOptions resolve to a mode control, named "Mode".
      expect(document.querySelector('button[aria-label="Mode"]')?.textContent).toContain(
        'Read-only'
      );
    }
  );
});
