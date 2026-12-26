import { colors as uiColors } from '@lody/ui/tokens/colors.stylex';
import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import { Provider, createStore } from 'jotai';
import { useMemo, useState } from 'react';
import { fn, userEvent, within } from 'storybook/test';
import { createLocalPlatformProvider, createStaticStore } from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import {
  type AgentConfigId,
  type AgentConfigMeta,
  type LodyPresenceInstanceId,
  type MachineAcpBinaryProgressMessage,
  type MachineId,
  type WorkspaceId,
  getAgentConfigRoomId,
  getLodyMachinePresenceKey,
} from '@lody/shared';

import { agentConfigMetaCacheAtom } from '@/atoms/doc-meta';
import { setLodyPresenceStatesAtom } from '@/atoms/presence';
import { runtimeAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import { currentWorkspaceIdAtom } from '@/atoms/workspace-context';
import {
  DesktopMachineMenu,
  DesktopPermissionModeButton,
  DesktopRunConfigMenu,
} from '@/components/sessions/desktop-run-config-menu';
import type {
  AcpConfigOptionSelector,
  AcpConfigOptionValue,
} from '@/components/shared/acp-selector-options';
import type { AcpSessionSelectOption } from '@/components/shared/acp-session-select';

const offlineScope = stylex.create({
  frame: {
    display: 'flex',
    minHeight: '100dvh',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 'calc(var(--spacing) * 3)',
    backgroundColor: 'hsl(var(--background) / 1)',
    padding: 'calc(var(--spacing) * 8)',
  },
  row: { display: 'flex', alignItems: 'center', gap: 'calc(var(--spacing) * 2)' },
  context: {
    display: 'flex',
    height: 'calc(var(--spacing) * 6)',
    alignItems: 'center',
    borderRadius: 'var(--radius-md)',
    backgroundColor: 'color-mix(in oklab, hsl(var(--foreground) / 1) 6%, transparent)',
    paddingInline: 'calc(var(--spacing) * 2)',
    fontSize: 'var(--text-xs)',
    lineHeight: 'var(--text-xs--line-height)',
    fontWeight: 'var(--font-weight-normal)',
    color: 'color-mix(in oklab, hsl(var(--foreground) / 1) 80%, transparent)',
  },
});

const sceneStyles = stylex.create({
  footer: {
    containerType: 'inline-size',
    containerName: 'composer-face',
    display: 'flex',
    minWidth: 0,
    flex: '1 1 0%',
    flexWrap: 'nowrap',
    alignItems: 'center',
    columnGap: 'calc(var(--spacing) * 1.5)',
    overflow: 'hidden',
  },
});

const storyLayoutStyles = stylex.create({
  row: {
    display: 'flex',
    height: 'calc(var(--spacing) * 6)',
    'align-items': 'center',
    'border-radius': 'var(--radius-md)',
    'background-color': 'color-mix(in oklab, hsl(var(--foreground) / 1) 6%, transparent)',
    'padding-inline': 'calc(var(--spacing) * 2)',
    'font-size': 'var(--text-xs)',
    'line-height': 'var(--text-xs--line-height)',
    'font-weight': 'var(--font-weight-normal)',
    color: 'color-mix(in oklab, hsl(var(--foreground) / 1) 80%, transparent)',
  },
});

const storyLayout = stylex.create({
  row: {
    display: 'flex',
    'min-height': '100dvh',
    'align-items': 'flex-end',
    'background-color': 'hsl(var(--background) / 1)',
    padding: 'calc(var(--spacing) * 8)',
  },
  row2: {
    'margin-bottom': 'calc(var(--spacing) * 6)',
    display: 'flex',
    width: '100%',
    'max-width': '48rem',
    'align-items': 'center',
    gap: 'calc(var(--spacing) * 1.5)',
    'border-radius': 'var(--radius-xl)',
    'background-color': 'color-mix(in oklab, hsl(var(--input) / 1) 90%, transparent)',
    'padding-inline': 'calc(var(--spacing) * 4)',
    'padding-block': 'calc(var(--spacing) * 3)',
  },
  row3: {
    display: 'flex',
    'min-height': '100dvh',
    'align-items': 'center',
    'justify-content': 'center',
    'background-color': 'hsl(var(--background) / 1)',
    padding: 'calc(var(--spacing) * 8)',
  },
  row4: {
    display: 'flex',
    'align-items': 'center',
    gap: 'calc(var(--spacing) * 2)',
  },
  stack: {
    display: 'flex',
    'min-height': '100dvh',
    'flex-direction': 'column',
    'align-items': 'flex-start',
    'justify-content': 'flex-end',
    gap: 'calc(var(--spacing) * 4)',
    'background-color': 'hsl(var(--background) / 1)',
    padding: 'calc(var(--spacing) * 8)',
  },
  row5: {
    display: 'flex',
    'align-items': 'center',
    gap: 'calc(var(--spacing) * 1.5)',
    'border-radius': 'var(--radius-xl)',
    'background-color': 'color-mix(in oklab, hsl(var(--input) / 1) 90%, transparent)',
    'padding-inline': 'calc(var(--spacing) * 2)',
    'padding-block': 'calc(var(--spacing) * 1.5)',
  },
  frame: {
    width: 'calc(var(--spacing) * 7)',
    height: 'calc(var(--spacing) * 7)',
    'flex-shrink': '0',
    'border-radius': 'calc(infinity * 1px)',
    'background-color': 'color-mix(in oklab, hsl(var(--foreground) / 1) 80%, transparent)',
  },
});

/**
 * The desktop composer's two consolidated footer buttons: the run-config
 * dropdown (agent / model / reasoning submenus + Plan / Fast toggles) and the
 * standalone permission-mode button — both on the standard DropdownMenu
 * surface (distinct background + layered float shadow). The full in-context
 * page is `SessionConversationPage.stories` (`DesktopIdle`).
 */
const machineId = 'machine-storybook' as MachineId;
const codexId = 'agent-codex' as AgentConfigId;
const grokId = 'agent-grok' as AgentConfigId;
const deepseekId = 'agent-deepseek' as AgentConfigId;

const storyPlatform = createLocalPlatformProvider({
  session: createStaticStore({
    status: 'authenticated',
    user: { id: 'user-storybook-run-config', name: 'Storybook user' },
  }),
  workspaces: createStaticStore({
    status: 'ready',
    workspaces: [
      { id: 'workspace-storybook', name: 'Storybook Workspace', slug: null, role: 'owner' },
    ],
    activeWorkspaceId: 'workspace-storybook',
  }),
});

const agents: AgentConfigMeta[] = [
  {
    id: codexId,
    machineId,
    name: 'Codex Primary',
    description: 'Codex on zx-macbook',
    cliType: 'builtin',
    agentType: 'codex',
    env: {},
  },
  {
    id: 'agent-claude' as AgentConfigId,
    machineId,
    name: 'Claude (Opus)',
    description: 'Claude Code',
    cliType: 'builtin',
    agentType: 'claude',
    env: {},
  },
  {
    id: grokId,
    machineId,
    name: 'Grok',
    description: 'Official Grok runtime through the Lody compatibility adapter',
    cliType: 'builtin',
    agentType: 'grok',
    env: {},
  },
  {
    id: deepseekId,
    machineId,
    name: 'DeepSeek Harness',
    description: 'Built-in DeepSeek Harness runtime',
    cliType: 'builtin',
    agentType: 'deepseek',
    env: {},
  },
];

const modelOptions: AcpSessionSelectOption[] = [
  { value: 'gpt-5.5', label: '5.5', description: 'Latest frontier Codex model' },
  { value: 'gpt-5.4', label: '5.4', description: 'Frontier Codex model' },
  { value: 'gpt-5.4-mini', label: '5.4-mini', description: 'Smaller, faster Codex model' },
];

const modeOptions: AcpSessionSelectOption[] = [
  {
    value: 'read-only',
    label: 'Read-only',
    description: 'Requires approval to edit files and run commands.',
  },
  { value: 'agent', label: 'Agent', description: 'Read and edit files, and run commands.' },
  {
    value: 'agent-auto-review',
    label: 'Auto review',
    description: 'Codex reviews approval requests automatically.',
  },
  {
    value: 'agent-full-access',
    label: 'Full access',
    description:
      'Codex can edit files outside this workspace and run commands with network access.',
  },
];

const selectors: AcpConfigOptionSelector[] = [
  {
    type: 'select',
    configId: 'reasoning_effort',
    category: 'thought_level',
    label: 'Reasoning effort',
    currentValue: 'medium',
    options: [
      { value: 'low', label: 'Low' },
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' },
      { value: 'xhigh', label: 'XHigh' },
      { value: 'max', label: 'Max' },
      { value: 'ultra', label: 'Ultra' },
    ],
  },
  {
    type: 'boolean',
    configId: 'plan_mode',
    label: 'Plan',
    currentValue: false,
    options: [],
  },
  {
    type: 'select',
    configId: 'fast-mode',
    category: 'fast-mode',
    label: 'Fast mode',
    currentValue: 'on',
    options: [
      { value: 'off', label: 'Off' },
      { value: 'on', label: 'On' },
    ],
  },
];

const grokSelectors: AcpConfigOptionSelector[] = [
  {
    type: 'select',
    configId: 'interaction_mode',
    category: 'mode',
    label: 'Interaction Mode',
    currentValue: 'agent',
    options: [
      { value: 'agent', label: 'Agent' },
      { value: 'plan', label: 'Plan' },
      { value: 'ask', label: 'Ask' },
    ],
  },
  {
    type: 'select',
    configId: 'permission_mode',
    category: '_permission',
    label: 'Permission Mode',
    currentValue: 'ask',
    options: [
      { value: 'ask', label: 'Ask Every Time' },
      { value: 'always-approve', label: 'Always Approve' },
    ],
  },
  {
    type: 'select',
    configId: 'model',
    category: 'model',
    label: 'Model',
    currentValue: 'grok-build',
    options: [{ value: 'grok-build', label: 'Grok Build' }],
  },
  {
    type: 'select',
    configId: 'reasoning_effort',
    category: 'thought_level',
    label: 'Reasoning Effort',
    currentValue: 'medium',
    options: [
      { value: 'low', label: 'Low' },
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' },
    ],
  },
];

function StoryShell({
  isEmptyConversation,
  machineSelected = true,
  configuredSelectors = selectors,
  withPermissionDefault = false,
  offerAgentRefresh = false,
}: {
  isEmptyConversation: boolean;
  machineSelected?: boolean;
  configuredSelectors?: AcpConfigOptionSelector[];
  /** Offers "Use for new conversations" in the permission menu. */
  withPermissionDefault?: boolean;
  /** New-chat "Refresh <Provider>" against an online machine that keeps reading. */
  offerAgentRefresh?: boolean;
}) {
  const store = useMemo(() => {
    const s = createStore();
    s.set(
      agentConfigMetaCacheAtom,
      Object.fromEntries(agents.map((a) => [getAgentConfigRoomId(a.id), a]))
    );
    if (offerAgentRefresh) {
      const instanceId = 'storybook-daemon' as LodyPresenceInstanceId;
      s.set(setLodyPresenceStatesAtom, {
        [getLodyMachinePresenceKey(machineId, instanceId)]: {
          kind: 'machine',
          machineId,
          instanceId,
          updatedAt: Date.now(),
        },
      });
      s.set(currentWorkspaceIdAtom, 'workspace-storybook' as WorkspaceId);
      // Reads model 1..40 and never finishes, so the busy row stays on screen.
      s.set(runtimeAtom, {
        workspaceId: 'workspace-storybook' as WorkspaceId,
        requestMachineAcpCapabilitiesRefresh: (
          message: { configId: AgentConfigId },
          options?: { onProgress?: (progress: MachineAcpBinaryProgressMessage) => void }
        ) =>
          new Promise(() => {
            let index = 0;
            const tick = () => {
              index = Math.min(40, index + 1);
              options?.onProgress?.({
                type: 'machine/acp-binary-progress',
                machineId,
                agentType: 'codex',
                status: 'reading-model-options',
                configId: message.configId,
                modelId: `model-${index}`,
                modelName: `GPT-5.${index}`,
                modelIndex: index,
                modelCount: 40,
              });
              if (index < 40) setTimeout(tick, 700);
            };
            setTimeout(tick, 300);
          }),
      } as unknown as WorkspaceRuntime);
    }
    return s;
  }, [offerAgentRefresh]);

  const [model, setModel] = useState<string | null>(modelOptions[0]?.value ?? null);
  const [mode, setMode] = useState<string | null>(modeOptions[0]?.value ?? null);
  const [values, setValues] = useState<Record<string, AcpConfigOptionValue>>(() =>
    Object.fromEntries(configuredSelectors.map((sel) => [sel.configId, sel.currentValue]))
  );
  const [permissionDefault, setPermissionDefault] = useState<string | null>(null);

  return (
    <Provider store={store}>
      <div {...stylex.props(storyLayout.row)}>
        {/* Mimic the composer footer row the buttons live in. */}
        <div {...stylex.props(storyLayout.row2)}>
          <DesktopRunConfigMenu
            agentSelection={machineSelected ? { agentId: codexId, machineId } : null}
            allowedMachineIds={machineSelected ? [machineId] : []}
            availableAgentConfigs={agents}
            disabledReason={machineSelected ? undefined : 'Select a machine first'}
            agentLockMode={isEmptyConversation ? 'unlocked' : 'locked'}
            offerAgentRefresh={offerAgentRefresh}
            onAgentConfigChange={fn()}
            modelOptions={modelOptions}
            selectedModelId={model}
            onModelChange={setModel}
            configOptionSelectors={configuredSelectors}
            configOptionValues={values}
            onConfigOptionChange={(id, v) => setValues((p) => ({ ...p, [id]: v }))}
          />
          <DesktopPermissionModeButton
            modeOptions={modeOptions}
            selectedModeId={mode}
            onModeChange={setMode}
            configOptionSelectors={configuredSelectors}
            configOptionValues={values}
            onConfigOptionChange={(id, v) => setValues((p) => ({ ...p, [id]: v }))}
            permissionDefault={
              withPermissionDefault
                ? { value: () => permissionDefault, onChange: (_, v) => setPermissionDefault(v) }
                : undefined
            }
          />
        </div>
      </div>
    </Provider>
  );
}

function MachineScopeShell() {
  const secondMachineId = 'machine-remote' as MachineId;
  const [selectedMachineId, setSelectedMachineId] = useState(machineId);

  return (
    <div {...stylex.props(storyLayout.row)}>
      <div {...stylex.props(storyLayout.row4)}>
        <DesktopMachineMenu
          value={selectedMachineId}
          options={[
            { value: machineId, label: 'zx-macbook' },
            { value: secondMachineId, label: 'build-machine' },
          ]}
          onChange={setSelectedMachineId}
          onAddMachine={fn()}
        />
        <div {...stylex.props(storyLayoutStyles.row)}>lody</div>
      </div>
    </div>
  );
}

function MachineScopeResourcesShell() {
  const buildMachineId = 'machine-build' as MachineId;
  const gpuMachineId = 'machine-gpu' as MachineId;
  const legacyMachineId = 'machine-legacy' as MachineId;
  const [selectedMachineId, setSelectedMachineId] = useState(machineId);

  return (
    <div {...stylex.props(storyLayout.row)}>
      <div {...stylex.props(storyLayout.row4)}>
        <DesktopMachineMenu
          value={selectedMachineId}
          visibleLocalMachineId={machineId}
          options={[
            {
              value: machineId,
              label: 'zx-macbook',
              resources: {
                cp: 340,
                cc: 14,
                mu: 184,
                mt: 360,
                df: 4120,
                dt: 10240,
              },
            },
            {
              value: buildMachineId,
              label: 'build-runner-shanghai',
              resources: {
                cp: 2816,
                cc: 32,
                mu: 560,
                mt: 640,
                df: 2400,
                dt: 20480,
              },
            },
            {
              value: gpuMachineId,
              label: 'ubuntu-gpu-workstation-02',
              isPrivate: true,
              resources: {
                cp: 6200,
                cc: 64,
                mu: 2480,
                mt: 2560,
                df: 42,
                dt: 5120,
              },
            },
            {
              value: legacyMachineId,
              label: 'raspi-edge-node',
            },
          ]}
          onChange={setSelectedMachineId}
          onAddMachine={fn()}
        />
        <div {...stylex.props(storyLayoutStyles.row)}>lody</div>
      </div>
    </div>
  );
}

function OfflineMachineScopeShell() {
  return (
    <div {...stylex.props(offlineScope.frame)}>
      {['build-machine', 'ubuntu-gpu-workstation-shanghai-02'].map((name) => (
        <div key={name} {...stylex.props(offlineScope.row)}>
          <DesktopMachineMenu
            value={'machine-remote' as MachineId}
            selectedLabel={name}
            offline
            options={[{ value: machineId, label: 'zx-macbook' }]}
            onChange={fn()}
            onAddMachine={fn()}
          />
          <div {...stylex.props(offlineScope.context)}>lody</div>
        </div>
      ))}
    </div>
  );
}

function GrokConfigShell() {
  const store = useMemo(() => {
    const next = createStore();
    next.set(
      agentConfigMetaCacheAtom,
      Object.fromEntries(agents.map((agent) => [getAgentConfigRoomId(agent.id), agent]))
    );
    return next;
  }, []);
  const [values, setValues] = useState<Record<string, AcpConfigOptionValue>>(() =>
    Object.fromEntries(grokSelectors.map((selector) => [selector.configId, selector.currentValue]))
  );
  const updateConfig = (id: string, value: AcpConfigOptionValue) =>
    setValues((previous) => ({ ...previous, [id]: value }));

  return (
    <Provider store={store}>
      <div {...stylex.props(storyLayout.row)}>
        <div {...stylex.props(storyLayout.row2)}>
          <DesktopRunConfigMenu
            agentSelection={{ agentId: grokId, machineId }}
            allowedMachineIds={[machineId]}
            agentLockMode="locked"
            modelOptions={[]}
            selectedModelId={null}
            configOptionSelectors={grokSelectors}
            configOptionValues={values}
            onConfigOptionChange={updateConfig}
          />
          <DesktopPermissionModeButton
            modeOptions={[]}
            selectedModeId={null}
            configOptionSelectors={grokSelectors}
            configOptionValues={values}
            onConfigOptionChange={updateConfig}
          />
        </div>
      </div>
    </Provider>
  );
}

function DeepSeekConfigShell() {
  const store = useMemo(() => {
    const next = createStore();
    next.set(
      agentConfigMetaCacheAtom,
      Object.fromEntries(agents.map((agent) => [getAgentConfigRoomId(agent.id), agent]))
    );
    return next;
  }, []);
  const [model, setModel] = useState<string | null>('deepseek-v4-flash');

  return (
    <Provider store={store}>
      <div {...stylex.props(storyLayout.row)}>
        <div {...stylex.props(storyLayout.row2)}>
          <DesktopRunConfigMenu
            agentSelection={{ agentId: deepseekId, machineId }}
            availableAgentConfigs={agents}
            agentLockMode="locked"
            modelOptions={[
              {
                value: 'deepseek-v4-flash',
                label: 'DeepSeek-V4-Flash',
                description: 'Faster DeepSeek Harness coding model.',
              },
              {
                value: 'deepseek-v4-pro',
                label: 'DeepSeek-V4-Pro',
                description: 'More capable DeepSeek Harness coding model.',
              },
            ]}
            selectedModelId={model}
            onModelChange={setModel}
          />
        </div>
      </div>
    </Provider>
  );
}

/** A provider-prefixed id longer than the old 10rem face cap. */
const longModelOptions: AcpSessionSelectOption[] = [
  {
    value: 'openrouter/anthropic/claude-sonnet-5-5-thinking',
    label: 'openrouter/anthropic/claude-sonnet-5-5-thinking',
  },
];

/**
 * The model label at several composer widths, inside the same
 * `@container/composer-face` slot the composer footer gives it: in full while
 * there is room, then losing its prefix, then the compact square.
 */
function LongModelNameShell() {
  const store = useMemo(() => {
    const next = createStore();
    next.set(
      agentConfigMetaCacheAtom,
      Object.fromEntries(agents.map((agent) => [getAgentConfigRoomId(agent.id), agent]))
    );
    return next;
  }, []);
  const [values, setValues] = useState<Record<string, AcpConfigOptionValue>>(() =>
    Object.fromEntries(selectors.map((sel) => [sel.configId, sel.currentValue]))
  );
  const updateConfig = (id: string, value: AcpConfigOptionValue) =>
    setValues((previous) => ({ ...previous, [id]: value }));

  return (
    <Provider store={store}>
      <div {...stylex.props(storyLayout.stack)}>
        {[720, 480, 360, 260].map((width) => (
          <div
            key={width}
            data-long-model-row={width}
            style={{ width }}
            {...stylex.props(storyLayout.row5)}
          >
            <div {...stylex.props(sceneStyles.footer)}>
              <DesktopRunConfigMenu
                agentSelection={{ agentId: codexId, machineId }}
                allowedMachineIds={[machineId]}
                availableAgentConfigs={agents}
                agentLockMode="locked"
                modelOptions={longModelOptions}
                selectedModelId={longModelOptions[0]!.value}
                configOptionSelectors={selectors}
                configOptionValues={values}
                onConfigOptionChange={updateConfig}
              />
              <DesktopPermissionModeButton
                modeOptions={modeOptions}
                selectedModeId={modeOptions[0]?.value ?? null}
                configOptionSelectors={selectors}
                configOptionValues={values}
                onConfigOptionChange={updateConfig}
              />
            </div>
            <div {...stylex.props(storyLayout.frame)} />
          </div>
        ))}
      </div>
    </Provider>
  );
}

const speedTierSelectors: AcpConfigOptionSelector[] = [
  selectors[0]!,
  {
    type: 'select',
    configId: 'fast-mode',
    category: 'fast-mode',
    label: 'Speed',
    currentValue: 'off',
    options: [
      { value: 'off', label: 'Standard' },
      { value: 'fast', label: 'Fast' },
      { value: 'ultrafast', label: 'Ultrafast' },
    ],
  },
];

/** The face for each speed tier: no glyph, the Fast bolt, and the stacked Ultrafast bolts. */
function SpeedTierShell() {
  const store = useMemo(() => {
    const next = createStore();
    next.set(
      agentConfigMetaCacheAtom,
      Object.fromEntries(agents.map((agent) => [getAgentConfigRoomId(agent.id), agent]))
    );
    return next;
  }, []);
  return (
    <Provider store={store}>
      <div {...stylex.props(themeStyles.column)}>
        {['off', 'fast', 'ultrafast'].map((tier) => (
          <div
            key={tier}
            data-speed-tier-row={tier}
            style={{ width: 420 }}
            {...stylex.props(runConfigSceneStyles.composer)}
          >
            <DesktopRunConfigMenu
              agentSelection={{ agentId: codexId, machineId }}
              allowedMachineIds={[machineId]}
              availableAgentConfigs={agents}
              showAgentNameInTrigger
              agentLockMode="locked"
              modelOptions={modelOptions}
              selectedModelId={modelOptions[0]!.value}
              configOptionSelectors={speedTierSelectors}
              configOptionValues={{ reasoning_effort: 'medium', 'fast-mode': tier }}
              onConfigOptionChange={fn()}
            />
          </div>
        ))}
      </div>
    </Provider>
  );
}

function EmptyMachineScopeShell() {
  return (
    <div {...stylex.props(storyLayout.row3)}>
      <DesktopMachineMenu value={null} options={[]} onChange={fn()} onAddMachine={fn()} />
    </div>
  );
}

const meta = {
  title: 'Sessions/DesktopRunConfigMenu',
  component: StoryShell,
  parameters: { layout: 'fullscreen' },
  decorators: [
    (Story) => (
      <PlatformContext.Provider value={storyPlatform}>
        <Story />
      </PlatformContext.Provider>
    ),
  ],
  tags: ['autodocs'],
} satisfies Meta<typeof StoryShell>;

export default meta;
type Story = StoryObj<typeof meta>;

export const LockedAgent: Story = { args: { isEmptyConversation: false } };
/** New chat: the Agent list ends with "Refresh <Provider>" for the selected one. */
export const NewChatAgentRefresh: Story = {
  args: { isEmptyConversation: true, offerAgentRefresh: true },
};
export const EmptyConversationAgentPickable: Story = { args: { isEmptyConversation: true } };
/** The permission menu's last row makes the current permission the default. */
export const PermissionDefault: Story = {
  args: { isEmptyConversation: true, withPermissionDefault: true },
};
export const MachineRequired: Story = {
  args: { isEmptyConversation: true, machineSelected: false },
};
export const GrokInteractionAndPermission: Story = {
  args: { isEmptyConversation: false },
  render: () => <GrokConfigShell />,
};
export const DeepSeekModels: Story = {
  args: { isEmptyConversation: false },
  render: () => <DeepSeekConfigShell />,
};
export const MachineScope: Story = {
  args: { isEmptyConversation: true },
  render: () => <MachineScopeShell />,
};
export const MachineScopeWithResources: Story = {
  args: { isEmptyConversation: true },
  globals: { theme: 'dark' },
  render: () => <MachineScopeResourcesShell />,
  play: async ({ canvasElement }) => {
    const trigger = canvasElement.querySelector<HTMLButtonElement>(
      '[data-testid="chat-machine-trigger"]'
    );
    if (!trigger) throw new Error('Machine trigger is missing');
    await userEvent.click(trigger);
  },
};
export const MachineScopeWithResourcesLight: Story = {
  ...MachineScopeWithResources,
  globals: { theme: 'light' },
};
export const MachineScopeOffline: Story = {
  args: { isEmptyConversation: true },
  render: () => <OfflineMachineScopeShell />,
};
export const MachineScopeOfflineLight: Story = {
  ...MachineScopeOffline,
  globals: { theme: 'light' },
};
export const MachineScopeEmpty: Story = {
  args: { isEmptyConversation: true },
  render: () => <EmptyMachineScopeShell />,
};
export const LongModelName: Story = {
  args: { isEmptyConversation: false },
  render: () => <LongModelNameShell />,
};

export const GenericSelect: Story = {
  args: {
    isEmptyConversation: true,
    configuredSelectors: [
      ...selectors,
      {
        type: 'select',
        configId: 'workspace-format',
        label: 'Workspace format',
        currentValue: 'compact',
        options: [
          { value: 'compact', label: 'Compact' },
          {
            value: 'expanded',
            label: 'Expanded workspace format with an intentionally long label',
          },
        ],
      },
    ],
  },
  play: async ({ canvasElement }) => {
    const trigger = canvasElement.querySelector<HTMLButtonElement>('[data-run-config-trigger]');
    if (!trigger) throw new Error('Run configuration trigger is missing');
    await userEvent.click(trigger);
    await userEvent.hover(
      await within(document.body).findByRole('menuitem', { name: /Workspace format/ })
    );
  },
};

export const SpeedTiers: Story = {
  args: { isEmptyConversation: false },
  render: () => <SpeedTierShell />,
};

const themeStyles = stylex.create({
  column: {
    display: 'flex',
    minHeight: '100dvh',
    flexDirection: 'column',
    alignItems: 'flex-start',
    justifyContent: 'flex-end',
    gap: 'calc(var(--spacing) * 4)',
    backgroundColor: uiColors.background,
    padding: 'calc(var(--spacing) * 8)',
  },
});

const runConfigSceneStyles = stylex.create({
  composer: {
    containerType: 'inline-size',
    containerName: 'composer-face',
    display: 'flex',
    alignItems: 'center',
    borderRadius: '14px',
    backgroundColor: uiColors.elevatedBackground,
    paddingInline: 'calc(var(--spacing) * 2)',
    paddingBlock: 'calc(var(--spacing) * 1.5)',
  },
});
