import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import { useState, type ReactNode } from 'react';
import { createStore, Provider } from 'jotai';
import { localProbeResultAtom } from '@/atoms/local-probe';
import {
  ACP_CAPABILITY_CACHE_VERSION,
  getAcpCapabilityCacheKey,
  type AgentConfigId,
  type AgentConfigMeta,
  type MachineId,
  type MachineViewMeta,
} from '@lody/shared';
import {
  AgentConfigDialog,
  type AgentConfigDialogProps,
  GLM_CLAUDE_PRESET_ID,
  GLM_ZAI_CREDENTIAL_MODE_ID,
  MIMO_CLAUDE_PRESET_ID,
  MIMO_TOKEN_PLAN_CREDENTIAL_MODE_ID,
  MINIMAX_CLAUDE_PRESET_ID,
} from '@/components/settings/agent-config-dialog';
import type { MachineAgentEdit } from '@/lib/machine-agent-control';
import { Dialog } from '@/ui/dialog';
const storyLayoutStyles = stylex.create({
  frame: {
    width: 'calc(var(--spacing) * 56)',
    'border-right-style': 'solid',
    'border-right-width': '1px',
    'border-color': 'hsl(var(--border) / 1)',
    'background-color': 'hsl(var(--background) / 1)',
    padding: 'calc(var(--spacing) * 4)',
  },
  canvas: {
    'border-radius': 'var(--radius-lg)',
    'background-color': 'hsl(var(--secondary) / 1)',
    'padding-inline': 'calc(var(--spacing) * 3)',
    'padding-block': 'calc(var(--spacing) * 2)',
    'font-size': 'var(--text-sm)',
    'line-height': 'var(--text-sm--line-height)',
    'font-weight': 'var(--font-weight-medium)',
  },
  caption: {
    'font-size': 'var(--text-xl)',
    'line-height': 'var(--text-xl--line-height)',
    'font-weight': 'var(--font-weight-semibold)',
  },
  frame2: {
    'margin-top': 'calc(var(--spacing) * 4)',
    height: 'calc(var(--spacing) * 24)',
    'border-radius': 'var(--radius-lg)',
    'border-style': 'solid',
    'border-width': '1px',
    'border-color': 'hsl(var(--border) / 1)',
    'background-color': 'hsl(var(--card) / 1)',
  },
  canvas2: {
    'margin-top': 'calc(var(--spacing) * 6)',
    'border-radius': 'var(--radius-md)',
    'background-color': 'hsl(var(--primary))',
    'padding-inline': 'calc(var(--spacing) * 3)',
    'padding-block': 'calc(var(--spacing) * 1.5)',
    'font-size': 'var(--text-sm)',
    'line-height': 'var(--text-sm--line-height)',
    color: 'hsl(var(--primary-foreground))',
  },
});

const storyLayout = stylex.create({
  nestedDialog: { height: 'min(90vh, 950px)', maxWidth: '1100px', overflow: 'hidden', padding: 0 },
  hiddenLabel: {
    position: 'absolute',
    width: '1px',
    height: '1px',
    padding: 0,
    margin: '-1px',
    overflow: 'hidden',
    clip: 'rect(0, 0, 0, 0)',
    whiteSpace: 'nowrap',
    borderWidth: 0,
  },
  row: {
    display: 'flex',
    height: '100%',
  },
  canvas: {
    flex: '1',
    'background-color': 'hsl(var(--background) / 1)',
    padding: 'calc(var(--spacing) * 8)',
  },
});

const machineId = 'machine-story' as MachineId;
const existingConfigId = 'cfg-claude' as AgentConfigId;

const makeMachineWithClaudeCaps = (): MachineViewMeta => ({
  id: machineId,
  name: 'Workstation',
  cliVersion: '0.44.0',
  os: 'macOS',
  sessions: [],
  raceLimits: {},
  protocolCapabilities: { machineAgentConfig: 1 },
  acpCapabilities: {
    [getAcpCapabilityCacheKey(existingConfigId)]: {
      cliType: 'builtin',
      agentType: 'claude',
      cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
      sourceVersion: 'claude-code@1.0.0',
      modes: [],
      models: [],
      configOptions: [],
      availableCommands: [],
      fetchedAt: Date.now(),
    },
  },
});

/** Plain built-in Claude Code: signs in through Claude, so the detail offers it. */
const existingConfig: AgentConfigMeta = {
  id: existingConfigId,
  machineId,
  name: 'Claude Code',
  description: undefined,
  cliType: 'builtin',
  agentType: 'claude',
  env: {},
};

/** DeepSeek preset: runs as built-in Claude Code but authenticates through env
 *  vars, so the detail must not offer a provider sign-in. */
const envCredentialConfig: AgentConfigMeta = {
  id: existingConfigId,
  machineId,
  name: 'DeepSeek over Claude Code',
  description: undefined,
  cliType: 'builtin',
  agentType: 'claude',
  brandId: 'deepseek',
  env: {
    ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
    ANTHROPIC_AUTH_TOKEN: 'sk-storybook-demo-token',
  },
};

const refreshCapabilities: AgentConfigDialogProps['onRefreshCapabilities'] = async (args) => ({
  type: 'machine/acp-capabilities-refresh_response',
  machineId: args.machineId,
  configId: args.configId,
  cliType: 'builtin',
  agentType: 'claude',
  success: true,
  modes: [],
  models: [],
});

function CreateWrapper() {
  const [open, setOpen] = useState(true);
  return (
    <AgentConfigDialog
      open={open}
      onOpenChange={setOpen}
      mode={{ kind: 'create' }}
      machine={makeMachineWithClaudeCaps()}
      onSubmit={async () => {}}
      onRefreshCapabilities={refreshCapabilities}
    />
  );
}

function NestedCreateWrapper() {
  const [settingsOpen, setSettingsOpen] = useState(true);
  const [providerOpen, setProviderOpen] = useState(false);

  return (
    <Dialog.Root open={settingsOpen} onOpenChange={setSettingsOpen}>
      <Dialog.Content noAnimation width="84vw" xstyle={storyLayout.nestedDialog}>
        <Dialog.Title xstyle={storyLayout.hiddenLabel}>Settings</Dialog.Title>
        <Dialog.Description xstyle={storyLayout.hiddenLabel}>
          Nested provider dialog preview
        </Dialog.Description>
        <div {...stylex.props(storyLayout.row)}>
          <aside {...stylex.props(storyLayoutStyles.frame)}>
            <div {...stylex.props(storyLayoutStyles.canvas)}>Agents</div>
          </aside>
          <main {...stylex.props(storyLayout.canvas)}>
            <h2 {...stylex.props(storyLayoutStyles.caption)}>Agent Provider</h2>
            <div {...stylex.props(storyLayoutStyles.frame2)} />
            <button
              type="button"
              {...stylex.props(storyLayoutStyles.canvas2)}
              onClick={() => setProviderOpen(true)}
            >
              New provider
            </button>
          </main>
        </div>
        <AgentConfigDialog
          open={providerOpen}
          onOpenChange={setProviderOpen}
          mode={{ kind: 'create' }}
          machine={makeMachineWithClaudeCaps()}
          onSubmit={async () => {}}
          onRefreshCapabilities={refreshCapabilities}
        />
      </Dialog.Content>
    </Dialog.Root>
  );
}

function StoryMachineStoreProvider({ children }: { children: ReactNode }) {
  const [store] = useState(() => {
    const store = createStore();
    store.set(localProbeResultAtom, { ok: true, machineId });
    return store;
  });
  return <Provider store={store}>{children}</Provider>;
}

function EditWrapper({
  config = existingConfig,
  edit,
}: {
  config?: AgentConfigMeta;
  edit?: MachineAgentEdit;
}) {
  const [open, setOpen] = useState(true);
  return (
    <StoryMachineStoreProvider>
      <AgentConfigDialog
        open={open}
        onOpenChange={setOpen}
        mode={{ kind: 'edit', config, edit }}
        machine={makeMachineWithClaudeCaps()}
        onSubmit={async () => {}}
        onRefreshCapabilities={refreshCapabilities}
      />
    </StoryMachineStoreProvider>
  );
}

const kimiConfigId = 'cfg-kimi' as AgentConfigId;

/**
 * A builtin Kimi config on a machine whose runtime-probed capabilities publish
 * a catalog the size of a real provider's — over a hundred models — so the
 * title-generation selectors show their searchable, scrollable form.
 */
const makeMachineWithKimiCaps = (): MachineViewMeta => ({
  id: machineId,
  name: 'Workstation',
  cliVersion: '0.44.0',
  os: 'macOS',
  sessions: [],
  raceLimits: {},
  acpCapabilities: {
    [getAcpCapabilityCacheKey(kimiConfigId)]: {
      cliType: 'builtin',
      agentType: 'kimi',
      cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
      sourceVersion: 'kimi-code@1.0.0',
      provenance: 'runtime',
      modes: [],
      models: [],
      configOptions: [
        {
          id: 'session_mode',
          name: 'Session Mode',
          category: 'mode',
          type: 'select',
          currentValue: 'code',
          options: [
            { value: 'code', name: 'Code' },
            { value: 'plan', name: 'Plan' },
          ],
        },
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'swe-2',
          options: [
            { value: 'adaptive', name: 'Adaptive' },
            { value: 'swe-2', name: 'SWE-2' },
            { value: 'swe-1.7-lightning', name: 'SWE-1.7 Lightning' },
            { value: 'claude-fable-5.1', name: 'Claude Fable 5.1' },
            { value: 'claude-opus-5.5', name: 'Claude Opus 5.5' },
            { value: 'gpt-6-astra', name: 'GPT-6 Astra' },
            { value: 'gpt-6-sol', name: 'GPT-6 Sol' },
            { value: 'gpt-6-luna', name: 'GPT-6 Luna' },
            { value: 'kimi-k3', name: 'Kimi K3' },
            { value: 'glm-5.2-high', name: 'GLM-5.2 High' },
            { value: 'glm-5.2-high-1m', name: 'GLM-5.2 High 1M' },
            ...Array.from({ length: 96 }, (_, i) => ({
              value: `catalog-model-${i + 1}`,
              name: `Catalog Model ${i + 1}`,
            })),
          ],
        },
        {
          id: 'reasoning_effort',
          name: 'Thinking',
          category: 'thought_level',
          type: 'select',
          currentValue: 'max',
          options: [
            { value: 'low', name: 'low' },
            { value: 'medium', name: 'medium' },
            { value: 'high', name: 'high' },
            { value: 'max', name: 'max' },
          ],
        },
      ],
      availableCommands: [],
      fetchedAt: Date.now(),
    },
  },
});

function EditLongOptionListsWrapper() {
  const [open, setOpen] = useState(true);
  return (
    <AgentConfigDialog
      open={open}
      onOpenChange={setOpen}
      mode={{
        kind: 'edit',
        config: {
          id: kimiConfigId,
          machineId,
          name: 'Kimi',
          description: undefined,
          cliType: 'builtin',
          agentType: 'kimi',
          env: {},
        },
      }}
      machine={makeMachineWithKimiCaps()}
      onSubmit={async () => {}}
      onRefreshCapabilities={async (args) => ({
        type: 'machine/acp-capabilities-refresh_response',
        machineId: args.machineId,
        configId: args.configId,
        cliType: 'builtin',
        agentType: 'kimi',
        success: true,
      })}
    />
  );
}

function DeepSeekHarnessWrapper({
  initialForm,
  config,
  edit,
}: {
  initialForm?: {
    name: string;
    cliType: 'builtin';
    agentType: 'deepseek';
    env?: Record<string, string>;
    deepseekEndpointMode?: 'official' | 'custom';
    deepseekCustomBaseUrl?: string;
  };
  config?: AgentConfigMeta;
  edit?: MachineAgentEdit;
} = {}) {
  const [open, setOpen] = useState(true);
  return (
    <StoryMachineStoreProvider>
      <AgentConfigDialog
        open={open}
        onOpenChange={setOpen}
        mode={
          config
            ? { kind: 'edit', config, edit }
            : {
                kind: 'create',
                initialForm: initialForm ?? {
                  name: 'DeepSeek Harness',
                  cliType: 'builtin',
                  agentType: 'deepseek',
                  env: {
                    DEEPSEEK_API_KEY: 'sk-storybook-demo-token',
                  },
                },
              }
        }
        machine={makeMachineWithClaudeCaps()}
        onSubmit={async () => {}}
        onRefreshCapabilities={refreshCapabilities}
      />
    </StoryMachineStoreProvider>
  );
}

const deepseekHarnessEditOfficial: AgentConfigMeta = {
  id: existingConfigId,
  machineId,
  name: 'DeepSeek Harness',
  description: undefined,
  cliType: 'builtin',
  agentType: 'deepseek',
  env: {
    DEEPSEEK_API_KEY: 'sk-storybook-demo-token',
    DEEPSEEK_BASE_URL: 'https://api.deepseek.com/anthropic',
  },
};

const deepseekHarnessEditCustom: AgentConfigMeta = {
  id: existingConfigId,
  machineId,
  name: 'DeepSeek Harness',
  description: undefined,
  cliType: 'builtin',
  agentType: 'deepseek',
  env: {
    DEEPSEEK_API_KEY: 'sk-storybook-demo-token',
    DEEPSEEK_BASE_URL: 'https://llm.example.com/open',
  },
};

function MiMoPresetWrapper() {
  const [open, setOpen] = useState(true);
  return (
    <AgentConfigDialog
      open={open}
      onOpenChange={setOpen}
      mode={{
        kind: 'create',
        initialForm: {
          name: 'MiMo over Claude Code',
          presetId: MIMO_CLAUDE_PRESET_ID,
          presetToken: 'sk-storybook-demo-token',
        },
      }}
      machine={makeMachineWithClaudeCaps()}
      onSubmit={async () => {}}
      onRefreshCapabilities={refreshCapabilities}
    />
  );
}

function MiMoTokenPlanPresetWrapper() {
  const [open, setOpen] = useState(true);
  return (
    <AgentConfigDialog
      open={open}
      onOpenChange={setOpen}
      mode={{
        kind: 'create',
        initialForm: {
          name: 'MiMo over Claude Code',
          presetId: MIMO_CLAUDE_PRESET_ID,
          presetCredentialModeId: MIMO_TOKEN_PLAN_CREDENTIAL_MODE_ID,
          presetBaseUrlOptionId: 'sgp',
          presetToken: 'tp-storybook-demo-token',
        },
      }}
      machine={makeMachineWithClaudeCaps()}
      onSubmit={async () => {}}
      onRefreshCapabilities={refreshCapabilities}
    />
  );
}

function MiniMaxPresetWrapper() {
  const [open, setOpen] = useState(true);
  return (
    <AgentConfigDialog
      open={open}
      onOpenChange={setOpen}
      mode={{
        kind: 'create',
        initialForm: {
          name: 'MiniMax over Claude Code',
          presetId: MINIMAX_CLAUDE_PRESET_ID,
          presetToken: 'minimax-storybook-demo-token',
        },
      }}
      machine={makeMachineWithClaudeCaps()}
      onSubmit={async () => {}}
      onRefreshCapabilities={refreshCapabilities}
    />
  );
}

function GlmPresetWrapper({ credentialModeId }: { credentialModeId?: string } = {}) {
  const [open, setOpen] = useState(true);
  return (
    <AgentConfigDialog
      open={open}
      onOpenChange={setOpen}
      mode={{
        kind: 'create',
        initialForm: {
          name: 'GLM over Claude Code',
          presetId: GLM_CLAUDE_PRESET_ID,
          ...(credentialModeId ? { presetCredentialModeId: credentialModeId } : {}),
          presetToken: 'glm-storybook-demo-token',
        },
      }}
      machine={makeMachineWithClaudeCaps()}
      onSubmit={async () => {}}
      onRefreshCapabilities={refreshCapabilities}
    />
  );
}

function PiExtensionsWrapper({
  supported = true,
  scanError = false,
}: {
  supported?: boolean;
  scanError?: boolean;
}) {
  const [open, setOpen] = useState(true);
  return (
    <AgentConfigDialog
      open={open}
      onOpenChange={setOpen}
      mode={{
        kind: 'edit',
        config: {
          ...existingConfig,
          name: 'Pi',
          agentType: 'pi',
          runtimeOverrides: { piExtensions: ['/fixture/custom/provider.ts'] },
        },
      }}
      machine={{
        ...makeMachineWithClaudeCaps(),
        protocolCapabilities: supported ? { piExtensions: 1 } : {},
      }}
      onSubmit={async () => {}}
      onRefreshCapabilities={async (args) => ({
        ...(await refreshCapabilities(args)),
        agentType: 'pi',
      })}
      onScanPiExtensions={async () =>
        scanError
          ? { success: false, error: 'Synthetic scan failure' }
          : {
              success: true,
              discovery: {
                version: 1,
                agentDir: '/fixture/pi/agent',
                warnings: [],
                extensions: [
                  {
                    path: '/fixture/pi/agent/extensions/provider.ts',
                    name: 'Provider extension',
                    source: 'directory',
                  },
                  {
                    path: '/fixture/pi/agent/npm/node_modules/example-tools/index.js',
                    name: 'Example tools',
                    source: 'package',
                  },
                ],
              },
            }
      }
    />
  );
}

function AntigravitySkipPermissionsWrapper({
  supported = true,
  enabled = false,
}: {
  supported?: boolean;
  enabled?: boolean;
}) {
  const [open, setOpen] = useState(true);
  return (
    <AgentConfigDialog
      open={open}
      onOpenChange={setOpen}
      mode={{
        kind: 'edit',
        config: {
          ...existingConfig,
          name: 'Antigravity',
          agentType: 'antigravity',
          ...(enabled ? { runtimeOverrides: { antigravitySkipPermissions: true } } : {}),
        },
      }}
      machine={{
        ...makeMachineWithClaudeCaps(),
        protocolCapabilities: supported ? { antigravitySkipPermissions: 1 } : {},
      }}
      onSubmit={async () => {}}
      onRefreshCapabilities={async (args) => ({
        ...(await refreshCapabilities(args)),
        agentType: 'antigravity',
      })}
    />
  );
}

const meta = {
  title: 'Settings/AgentConfigDialog',
  parameters: { layout: 'fullscreen' },
  tags: ['autodocs'],
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const PiExtensions: Story = { render: () => <PiExtensionsWrapper /> };
export const PiExtensionsUnsupported: Story = {
  render: () => <PiExtensionsWrapper supported={false} />,
};
export const PiExtensionsScanError: Story = { render: () => <PiExtensionsWrapper scanError /> };

export const AntigravitySkipPermissions: Story = {
  render: () => <AntigravitySkipPermissionsWrapper enabled />,
};
export const AntigravitySkipPermissionsUnsupported: Story = {
  render: () => <AntigravitySkipPermissionsWrapper supported={false} />,
};

export const Create: Story = {
  render: () => <CreateWrapper />,
};

export const NestedInSettings: Story = {
  render: () => <NestedCreateWrapper />,
};

export const Edit: Story = {
  render: () => <EditWrapper />,
};

function RuntimeUpdate({ phase }: { phase: 'available' | 'downloading' | 'failed' }) {
  const [store] = useState(() => {
    const store = createStore();
    store.set(localProbeResultAtom, { ok: true, machineId });
    return store;
  });
  const [installed, setInstalled] = useState(false);
  return (
    <Provider store={store}>
      <AgentConfigDialog
        open
        onOpenChange={() => {}}
        mode={{ kind: 'edit', config: existingConfig }}
        machine={{
          ...makeMachineWithClaudeCaps(),
          protocolCapabilities: { machineAgentConfig: 1, managedRuntimeUpdates: 1 },
        }}
        onCheckBinaryStatus={async () => ({
          status: 'installed',
          version: installed ? '2.1.1' : '2.1.0',
          runtimeUpdate: installed
            ? undefined
            : { targetVersion: '2.1.1', phase, percent: phase === 'downloading' ? 42 : undefined },
        })}
        onInstallBinary={async () => setInstalled(true)}
        onSubmit={async () => {}}
        onRefreshCapabilities={refreshCapabilities}
      />
    </Provider>
  );
}

export const UpdateAvailable: Story = { render: () => <RuntimeUpdate phase="available" /> };
export const BackgroundDownload: Story = { render: () => <RuntimeUpdate phase="downloading" /> };
export const UpdateFailed: Story = { render: () => <RuntimeUpdate phase="failed" /> };

/**
 * Title-generation selectors against a provider-scale catalog (~108 models):
 * the option list is taller than the dialog, so the popup must stay anchored
 * below its trigger and offer search rather than flipping up over the form.
 */
export const EditLongOptionLists: Story = {
  render: () => <EditLongOptionListsWrapper />,
};

/** Signing in again lives here, not on the provider list row. */
export const EditEnvCredentialProvider: Story = {
  render: () => <EditWrapper config={envCredentialConfig} />,
};

/** Values stored on the machine are listed by name, never shown, and can be removed. */
export const EditStoredValues: Story = {
  render: () => (
    <EditWrapper
      config={{ ...envCredentialConfig, env: {} }}
      edit={{
        revision: 2,
        keepEnv: [
          'ANTHROPIC_AUTH_TOKEN',
          'CLAUDE_ACP_MODEL_DISCOVERY',
          'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
          'ANTHROPIC_BASE_URL',
        ],
      }}
    />
  ),
};

export const DeepSeekHarness: Story = {
  render: () => <DeepSeekHarnessWrapper />,
};

export const DeepSeekHarnessCustomEndpoint: Story = {
  render: () => (
    <DeepSeekHarnessWrapper
      initialForm={{
        name: 'DeepSeek Harness',
        cliType: 'builtin',
        agentType: 'deepseek',
        deepseekEndpointMode: 'custom',
        deepseekCustomBaseUrl: 'https://llm.example.com/open',
        env: {
          DEEPSEEK_API_KEY: 'sk-storybook-demo-token',
        },
      }}
    />
  ),
};

export const DeepSeekHarnessEditOfficial: Story = {
  render: () => <DeepSeekHarnessWrapper config={deepseekHarnessEditOfficial} />,
};

export const DeepSeekHarnessEditCustom: Story = {
  render: () => <DeepSeekHarnessWrapper config={deepseekHarnessEditCustom} />,
};

export const DeepSeekHarnessEditStored: Story = {
  render: () => (
    <DeepSeekHarnessWrapper
      config={{ ...deepseekHarnessEditOfficial, env: {} }}
      edit={{ revision: 2, keepEnv: ['DEEPSEEK_API_KEY', 'DEEPSEEK_BASE_URL'] }}
    />
  ),
};

export const MiMoPreset: Story = {
  render: () => <MiMoPresetWrapper />,
};

export const MiMoTokenPlanPreset: Story = {
  render: () => <MiMoTokenPlanPresetWrapper />,
};

export const MiniMaxPreset: Story = {
  render: () => <MiniMaxPresetWrapper />,
};

export const GlmPreset: Story = {
  render: () => <GlmPresetWrapper />,
};

export const GlmZaiPreset: Story = {
  render: () => <GlmPresetWrapper credentialModeId={GLM_ZAI_CREDENTIAL_MODE_ID} />,
};

/**
 * Mobile / narrow viewport: dialog fills the screen and runs a 2-step flow —
 * first picker, then form (with a back button). Toggle the Storybook viewport
 * to "mobile1" to see it, or just resize the window below 768px.
 */
export const Mobile: Story = {
  render: () => <CreateWrapper />,
  parameters: {
    viewport: { defaultViewport: 'mobile1' },
  },
};

export const MobileEdit: Story = {
  render: () => <EditWrapper />,
  parameters: {
    viewport: { defaultViewport: 'mobile1' },
  },
};

export const MobileEditEnvCredentialProvider: Story = {
  render: () => <EditWrapper config={envCredentialConfig} />,
  parameters: {
    viewport: { defaultViewport: 'mobile1' },
  },
};

export const MobileDeepSeekHarness: Story = {
  render: () => <DeepSeekHarnessWrapper />,
  parameters: {
    viewport: { defaultViewport: 'mobile1' },
  },
};

export const MobileMiMoPreset: Story = {
  render: () => <MiMoPresetWrapper />,
  parameters: {
    viewport: { defaultViewport: 'mobile1' },
  },
};

export const MobileMiniMaxPreset: Story = {
  render: () => <MiniMaxPresetWrapper />,
  parameters: {
    viewport: { defaultViewport: 'mobile1' },
  },
};

export const MobileGlmPreset: Story = {
  render: () => <GlmPresetWrapper />,
  parameters: {
    viewport: { defaultViewport: 'mobile1' },
  },
};
