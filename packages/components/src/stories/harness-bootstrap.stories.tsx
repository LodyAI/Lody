import type { Meta, StoryObj } from '@storybook/react';
import { useEffect, useState } from 'react';
import { Provider, createStore } from 'jotai';
import * as stylex from '@stylexjs/stylex';
import {
  CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
  getMachineRoomId,
  serializeMachineFlockKey,
  type AcpCapabilityCacheEntry,
  type MachineId,
  type WorkspaceId,
  type AgentConfigId,
  type ProviderSetupTask,
  type MachineMeta,
} from '@lody/shared';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom, userAtom } from '@/atoms';
import { workspaceContentModeAtom } from '@/atoms/workspace-content-mode';
import { harness } from '@/components/harness/store';
import { SettingsPaneHeaderProvider } from '@/components/settings/settings-page-header';
import { settingsSurface } from '@/components/settings/surface';
import { Harness } from '@/components/harness';
import { machineMetaCacheAtom } from '@/atoms/doc-meta';
import { lodyPresenceNowMsAtom, lodyPresenceStatesAtom } from '@/atoms/presence';
import { localProbeResultAtom } from '@/atoms/local-probe';
import { machineFlockRowsByWorkspaceAtom } from '@/atoms/machine-flock';
import { runtimeAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import { SettingsStoryProviders, RoutedStory } from './settings-story-shell';

const authenticationMethods = [
  {
    id: 'sorbet:anthropic:oauth',
    providerId: 'anthropic',
    providerName: 'Anthropic',
    type: 'oauth' as const,
    name: 'Claude subscription',
    isCustom: false,
  },
  {
    id: 'sorbet:openai:oauth',
    providerId: 'openai',
    providerName: 'OpenAI',
    type: 'oauth' as const,
    name: 'ChatGPT Plus / Pro',
    isCustom: false,
  },
  ...[
    ['deepseek', 'DeepSeek'],
    ['zai', 'Z.AI'],
    ['xiaomi', 'Xiaomi MiMo'],
  ].map(([providerId, providerName]) => ({
    id: `sorbet:${providerId}:api_key`,
    providerId,
    providerName,
    type: 'api_key' as const,
    name: 'API key',
    isCustom: false,
  })),
];

const machineId = 'bootstrap-preview-machine' as MachineId;
const secondMachineId = 'studio-linux-machine' as MachineId;
const workspaceId = 'bootstrap-preview-workspace' as WorkspaceId;
const agentConfigId = 'bootstrap-preview-agent' as AgentConfigId;

const styles = stylex.create({
  frame: {
    maxWidth: 880,
    margin: '0 auto',
    padding: '28px 32px 48px',
  },
});

type Phase =
  | 'no-config'
  | 'awaiting-auth'
  | 'preparing-runtime'
  | 'failed'
  | 'review'
  | 'custom-endpoint'
  | 'configured'
  | 'first-connected'
  | 'plugins'
  | 'remote-loading'
  | 'remote-error';

function HeaderHarness({
  initialPage,
  backToFirstStep = false,
}: {
  initialPage?: 'providers' | 'plugins';
  backToFirstStep?: boolean;
}) {
  const [actions, setActions] = useState<HTMLDivElement | null>(null);
  // The wizard stays open once it has started, also after going back.
  useEffect(() => {
    if (backToFirstStep) harness.step(0);
  }, [backToFirstStep]);
  return (
    <>
      <header
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          marginBottom: 20,
        }}
      >
        <h1 {...stylex.props(settingsSurface.pageTitle)}>Lody Agent</h1>
        <div ref={setActions} />
      </header>
      <SettingsPaneHeaderProvider value={{ actions, lead: null, pane: null }}>
        <Harness initialPage={initialPage} />
      </SettingsPaneHeaderProvider>
    </>
  );
}

function Preview({ phase }: { phase: Phase }) {
  const [store] = useState(() => {
    harness.reset();
    if (phase === 'review') harness.step(4);
    if (phase === 'first-connected') harness.step(1);
    const hasConnection = phase === 'configured' || phase === 'first-connected';
    const isSettingsPhase =
      phase === 'configured' ||
      phase === 'plugins' ||
      phase === 'remote-loading' ||
      phase === 'remote-error';
    if (isSettingsPhase) harness.finish();
    const store = createStore();
    store.set(currentWorkspaceIdAtom, workspaceId);
    store.set(currentWorkspaceSlugAtom, 'bootstrap-preview');
    store.set(userAtom, {
      id: 'settings-story-user',
      name: 'Preview',
      email: 'preview@example.com',
    });
    store.set(workspaceContentModeAtom, {
      accountId: 'settings-story-user',
      workspaceId,
      workspaceSlug: 'bootstrap-preview',
      descriptor: { workspaceId, contentMode: 'plaintext', contentModeVersion: 1 },
    });
    const primaryMachine = {
      id: machineId,
      name: 'MyMac',
      ownerUserId: 'settings-story-user',
      os: 'darwin',
      cliVersion: '0.113.1',
      sessions: [],
      raceLimits: {},
      protocolCapabilities: {
        ...CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
        sorbetCredentials: 2,
        sorbetProviders: 5,
        sorbetLocalProviders: 1,
        sorbetHostSettings: 4,
        sorbetPlugins: 2,
      },
      acpCapabilities: {
        [agentConfigId]: {
          cacheVersion: 12,
          cliType: 'builtin',
          agentType: 'sorbet',
          sourceVersion: 'preview',
          modes: [],
          models: [],
          authMethods: [
            {
              id: 'sorbet:anthropic:oauth',
              type: 'agent',
              name: 'Anthropic',
              description: 'Sign in with a Claude subscription',
            },
            {
              id: 'sorbet:openai:oauth',
              type: 'agent',
              name: 'ChatGPT',
              description: 'Use a ChatGPT plan',
            },
          ],
        },
      },
    } as MachineMeta;

    const secondaryMachine = {
      id: secondMachineId,
      name: 'Studio Server',
      ownerUserId: 'settings-story-user',
      os: 'linux',
      cliVersion: '0.113.1',
      sessions: [],
      raceLimits: {},
      protocolCapabilities: {
        ...CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
        sorbetCredentials: 2,
        sorbetProviders: 5,
        sorbetLocalProviders: 1,
        sorbetHostSettings: 4,
        sorbetPlugins: 2,
      },
    } as MachineMeta;

    store.set(machineMetaCacheAtom, {
      [getMachineRoomId(machineId)]: primaryMachine,
      ...(isSettingsPhase ? { [getMachineRoomId(secondMachineId)]: secondaryMachine } : {}),
    });
    store.set(localProbeResultAtom, { ok: true, machineId });
    if (phase === 'first-connected') {
      store.set(lodyPresenceNowMsAtom, 1);
      store.set(lodyPresenceStatesAtom, {
        preview: { kind: 'machine', machineId, updatedAt: 1 },
      } as never);
    }

    const agentConfig = {
      id: agentConfigId,
      machineId,
      name: 'Lody Agent',
      description: undefined,
      cliType: 'builtin' as const,
      agentType: 'sorbet' as const,
      env: {},
      sessionDefaults: {
        configOptionValues: {
          model: 'anthropic/claude-opus-4-6',
          permission_mode: 'auto',
        },
        modelConfigOptionValues: {
          'anthropic/claude-opus-4-6': { thought_level: 'high' },
        },
      },
    };

    const setup: ProviderSetupTask = {
      v: 1,
      id: agentConfigId,
      machineId,
      config: agentConfig,
      status:
        phase === 'custom-endpoint'
          ? 'awaiting-auth'
          : phase === 'no-config' ||
              phase === 'review' ||
              phase === 'first-connected' ||
              isSettingsPhase
            ? 'queued'
            : phase,
      attempt: 1,
      createdAt: 1,
      updatedAt: 1,
      ...(phase === 'failed' ? { failureCode: 'verification-failed' as const } : {}),
    };
    const custom = {
      id: 'first-gateway',
      name: 'Team AI Gateway',
      protocol: 'openai-responses' as const,
      baseUrl: 'https://ai-gateway.internal.acme.dev/v1',
      models: [],
    };
    const magpieGateway = {
      id: 'local-magpie-1',
      name: 'Magpie',
      protocol: 'openai-responses' as const,
      baseUrl: 'http://127.0.0.1:3425/v1',
      authMode: 'optional' as const,
      kind: 'local' as const,
      presetId: 'magpie',
      modelSelection: 'selected' as const,
      models: [
        { id: 'claude-opus-5-6', name: 'Claude Opus 5.6', ownedBy: 'anthropic' },
        { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', ownedBy: 'openai' },
        { id: 'gemini-4-neon', name: 'Gemini 4 Neon', ownedBy: 'google' },
        { id: 'deepseek-v4.1-flash', ownedBy: 'deepseek' },
      ],
      discoveredModels: [
        { id: 'claude-opus-5-6', name: 'Claude Opus 5.6', ownedBy: 'anthropic' },
        { id: 'claude-opus-5.5', name: 'Claude Opus 5.5', ownedBy: 'anthropic' },
        { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', ownedBy: 'openai' },
        { id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', ownedBy: 'openai' },
        { id: 'gemini-4-neon', name: 'Gemini 4 Neon', ownedBy: 'google' },
        { id: 'deepseek-v4.1-flash', ownedBy: 'deepseek' },
        { id: 'glm-5.4', ownedBy: 'zhipu' },
        { id: 'minimax-m4', ownedBy: 'minimax' },
        { id: 'hy4-flash' },
        { id: 'muse-ember-1.1' },
      ],
    };
    const customMethod = {
      id: 'gateway-key-method',
      providerId: custom.id,
      providerName: custom.name,
      type: 'api_key' as const,
      name: 'API key',
      isCustom: true,
    };

    const neverSettles = () => new Promise<never>(() => {});

    store.set(runtimeAtom, {
      workspaceId,
      workspaceSlug: 'bootstrap-preview',
      requestLocalSorbetCredentials: async () => {
        if (phase === 'remote-loading') return neverSettles();
        if (phase === 'remote-error') throw new Error('Remote machine stream timed out');
        return {
          type: 'sorbet/credentials-list',
          credentials: hasConnection
            ? [
                { providerId: 'anthropic', type: 'oauth' },
                { providerId: custom.id, type: 'api-key' },
              ]
            : [],
          authenticationMethods:
            phase === 'custom-endpoint'
              ? [customMethod]
              : hasConnection
                ? [...authenticationMethods, customMethod]
                : authenticationMethods,
        };
      },
      requestLocalSorbetProviders: async (_machineId: string, request: { method: string }) => {
        if (phase === 'remote-loading') return neverSettles();
        if (phase === 'remote-error') throw new Error('Remote machine stream timed out');
        return request.method === 'sorbet/providers-list'
          ? {
              type: request.method,
              providers:
                phase === 'custom-endpoint'
                  ? [custom]
                  : hasConnection
                    ? [magpieGateway, custom]
                    : [],
            }
          : request.method === 'sorbet/local-providers-probe'
            ? {
                type: 'sorbet/local-providers-probe',
                results: [],
              }
            : {
                type: 'sorbet/models-list',
                models: hasConnection
                  ? [
                      {
                        selector: 'anthropic/claude-opus-4-6',
                        providerId: 'anthropic',
                        modelId: 'claude-opus-4-6',
                        displayName: 'Claude Opus 4.6',
                      },
                      {
                        selector: 'anthropic/claude-sonnet-4-6',
                        providerId: 'anthropic',
                        modelId: 'claude-sonnet-4-6',
                        displayName: 'Claude Sonnet 4.6',
                      },
                      {
                        selector: 'local-magpie-1/claude-opus-5-6',
                        providerId: magpieGateway.id,
                        modelId: 'claude-opus-5-6',
                        displayName: 'Claude Opus 5.6',
                      },
                      {
                        selector: 'local-magpie-1/gpt-6.3-astra',
                        providerId: magpieGateway.id,
                        modelId: 'gpt-6.3-astra',
                        displayName: 'GPT-6.3 Astra',
                      },
                      {
                        selector: 'local-magpie-1/gemini-4-neon',
                        providerId: magpieGateway.id,
                        modelId: 'gemini-4-neon',
                        displayName: 'Gemini 4 Neon',
                      },
                      {
                        selector: 'local-magpie-1/deepseek-v4.1-flash',
                        providerId: magpieGateway.id,
                        modelId: 'deepseek-v4.1-flash',
                        displayName: 'deepseek-v4.1-flash',
                      },
                      {
                        selector: 'first-gateway/qwen-3-coder',
                        providerId: custom.id,
                        modelId: 'qwen-3-coder',
                        displayName: 'Qwen 3 Coder Plus',
                      },
                      {
                        selector: 'first-gateway/deepseek-r1',
                        providerId: custom.id,
                        modelId: 'deepseek-r1',
                        displayName: 'DeepSeek R1 671B',
                      },
                    ]
                  : [],
              };
      },
      requestLocalSorbetHostSettings: async () => {
        if (phase === 'remote-loading') return neverSettles();
        if (phase === 'remote-error') throw new Error('Remote machine stream timed out');
        return {
          type: 'sorbet/host-settings-get',
          settings: {
            sandboxMode: 'workspace-write',
            network: { mode: 'allowlist', allowLocalBinding: true },
            harnessFeedback: { enabled: true },
          },
        };
      },
      requestLocalSorbetPlugins: async (_id: MachineId, req: { method: string }) => {
        if (req.method === 'sorbet/plugins-scan') {
          return {
            type: 'sorbet/plugins-scan',
            scan: {
              dataDirectory: '/Users/demo/.lody/sorbet',
              config: { discovery: { piUser: true, piWorkspace: true } },
              sources: [
                {
                  id: 'primary',
                  kind: 'primary',
                  ecosystem: 'sorbet',
                  entryPrefix: 'sorbet:',
                  path: '/Users/demo/.lody/sorbet/plugins',
                  canonicalPath: '/Users/demo/.lody/sorbet/plugins',
                  enabled: true,
                  exists: true,
                },
                {
                  id: 'pi-user',
                  kind: 'pi-user',
                  ecosystem: 'pi',
                  entryPrefix: 'pi:user:',
                  path: '/Users/demo/.pi/agent/extensions',
                  canonicalPath: '/Users/demo/.pi/agent/extensions',
                  enabled: true,
                  exists: true,
                },
              ],
              entries: [
                {
                  entryId: 'sorbet:repo-checks',
                  sourceId: 'primary',
                  ecosystem: 'sorbet',
                  format: 'sorbet-directory',
                  name: 'repo-checks',
                  version: '1.1.0',
                  description: 'Runs repository lint and typecheck hooks after edits.',
                  path: '/Users/demo/.lody/sorbet/plugins/repo-checks',
                  entrypoints: ['index.js'],
                  skillDirectories: [],
                  hasLocalNodeModules: false,
                  effectiveEnabled: true,
                  status: 'ready',
                  diagnostics: [],
                },
                {
                  entryId: 'pi:user:tui-dashboard',
                  sourceId: 'pi-user',
                  ecosystem: 'pi',
                  format: 'pi-package',
                  name: 'tui-dashboard',
                  version: '2.3.1',
                  description: 'Adds live terminal widgets and custom slash panels.',
                  path: '/Users/demo/.pi/agent/extensions/tui-dashboard',
                  entrypoints: ['index.ts'],
                  skillDirectories: [],
                  hasLocalNodeModules: true,
                  effectiveEnabled: true,
                  status: 'degraded',
                  compatibility: {
                    source: 'static',
                    degradedSurfaces: [
                      {
                        namespace: 'ctx.ui',
                        member: 'setWidget',
                        surface: 'ctx.ui.setWidget',
                        code: 'pi_degraded_ui',
                        message: 'Custom terminal widgets are ignored outside the Pi TUI.',
                        filePath: '/Users/demo/.pi/agent/extensions/tui-dashboard/src/widget.ts',
                      },
                      {
                        namespace: 'ctx.ui',
                        member: 'setFooter',
                        surface: 'ctx.ui.setFooter',
                        code: 'pi_degraded_ui',
                        message: 'Footer status bars are omitted in headless agent sessions.',
                        filePath: '/Users/demo/.pi/agent/extensions/tui-dashboard/src/footer.ts',
                      },
                    ],
                    unverifiedReasons: [
                      'Computed property access on ctx.ui could not be resolved statically.',
                    ],
                  },
                  diagnostics: [
                    {
                      severity: 'warning',
                      code: 'pi_degraded_ui',
                      message: 'Custom terminal widgets are ignored outside the Pi TUI.',
                      sourceId: 'pi-user',
                      entryId: 'pi:user:tui-dashboard',
                    },
                  ],
                },
                {
                  entryId: 'pi:user:session-notifier',
                  sourceId: 'pi-user',
                  ecosystem: 'pi',
                  format: 'pi-single-file',
                  name: 'session-notifier',
                  version: '0.8.0',
                  description: 'Sends desktop notifications when long tool loops finish.',
                  path: '/Users/demo/.pi/agent/extensions/session-notifier.ts',
                  entrypoints: ['session-notifier.ts'],
                  skillDirectories: [],
                  hasLocalNodeModules: false,
                  effectiveEnabled: true,
                  status: 'degraded',
                  compatibility: {
                    source: 'observed',
                    degradedSurfaces: [
                      {
                        namespace: 'ctx.ui',
                        member: 'notify',
                        surface: 'ctx.ui.notify',
                        code: 'pi_degraded_notify',
                        message: 'Host client does not advertise session UI notifications.',
                      },
                    ],
                    unverifiedReasons: [],
                  },
                  diagnostics: [],
                },
                {
                  entryId: 'pi:user:legacy-shell',
                  sourceId: 'pi-user',
                  ecosystem: 'pi',
                  format: 'pi-bare-directory',
                  name: 'legacy-shell',
                  version: '0.2.0',
                  description: 'Spawns unmanaged shell sub-processes directly.',
                  path: '/Users/demo/.pi/agent/extensions/legacy-shell',
                  entrypoints: ['index.ts'],
                  skillDirectories: [],
                  hasLocalNodeModules: false,
                  effectiveEnabled: false,
                  status: 'invalid',
                  diagnostics: [
                    {
                      severity: 'error',
                      code: 'unsupported_import',
                      message: 'Imports disallowed module node:cluster outside the plugin sandbox.',
                      sourceId: 'pi-user',
                      entryId: 'pi:user:legacy-shell',
                    },
                  ],
                },
              ],
              diagnostics: [],
            },
          };
        }
        return { type: 'sorbet/plugins-config-get', config: {} };
      },
      getMachineAcpBinaryProgress: () => null,
      subscribeMachineAcpBinaryProgress: () => () => {},
      subscribeMachineAcpAuthenticationProgress: () => () => {},
      sendControl: () => {},
      waitForMachineAcpAuthenticateResponse: () => new Promise(() => {}),
      repo: {
        openFlockDoc: async () => {
          throw new Error('Preview has no machine transport');
        },
      },
    } as unknown as WorkspaceRuntime);

    if (isSettingsPhase || phase === 'first-connected') {
      const capabilityEntry: AcpCapabilityCacheEntry = {
        cliType: 'builtin',
        agentType: 'sorbet',
        modes: [],
        models: [],
        fetchedAt: Date.now(),
        configOptions: [
          {
            id: 'thought_level',
            name: 'Reasoning effort',
            category: 'thought_level',
            type: 'select',
            currentValue: 'high',
            options: [
              { value: 'low', name: '低' },
              { value: 'medium', name: '中' },
              { value: 'high', name: '高' },
              { value: 'xhigh', name: '极高' },
            ],
          },
          {
            id: 'permission_mode',
            name: 'Permissions',
            type: 'select',
            currentValue: 'auto',
            options: [
              { value: 'ask', name: 'Ask first' },
              { value: 'auto', name: 'Automatic review' },
              { value: 'full-access', name: 'Full access' },
            ],
          },
        ],
      };
      store.set(machineFlockRowsByWorkspaceAtom, {
        [workspaceId]: {
          [machineId]: {
            [serializeMachineFlockKey(['agentConfig', agentConfig.id])]: {
              key: ['agentConfig', agentConfig.id],
              value: agentConfig,
            },
            [serializeMachineFlockKey(['acpCapability', agentConfig.id])]: {
              key: ['acpCapability', agentConfig.id],
              value: capabilityEntry,
            },
          },
        },
      });
    } else if (phase !== 'no-config' && phase !== 'review') {
      store.set(machineFlockRowsByWorkspaceAtom, {
        [workspaceId]: {
          [machineId]: {
            [serializeMachineFlockKey(['providerSetup', setup.id])]: {
              key: ['providerSetup', setup.id],
              value: setup,
            },
          },
        },
      });
    }
    return store;
  });
  return (
    <Provider store={store}>
      <SettingsStoryProviders>
        <RoutedStory>
          <div {...stylex.props(styles.frame)}>
            <HeaderHarness
              initialPage={phase === 'plugins' ? 'plugins' : 'providers'}
              backToFirstStep={phase === 'first-connected'}
            />
          </div>
        </RoutedStory>
      </SettingsStoryProviders>
    </Provider>
  );
}

const meta = {
  title: 'Settings/Harness Onboarding',
  component: Preview,
  parameters: { layout: 'fullscreen' },
  args: { phase: 'no-config' },
} satisfies Meta<typeof Preview>;
export default meta;
type Story = StoryObj<typeof meta>;
export const NoConfig: Story = {};
export const AwaitingAuthentication: Story = { args: { phase: 'awaiting-auth' } };
export const PreparingRuntime: Story = { args: { phase: 'preparing-runtime' } };
export const Failed: Story = { args: { phase: 'failed' } };
export const Review: Story = { args: { phase: 'review' } };
export const CustomEndpoint: Story = { args: { phase: 'custom-endpoint' } };
/** The first sign-in is done: a chat is one press away, the other steps are optional. */
export const FirstConnected: Story = { args: { phase: 'first-connected' } };
export const ConfiguredSettings: Story = { args: { phase: 'configured' } };
export const ExternalPlugins: Story = { args: { phase: 'plugins' } };
export const RemoteLoading: Story = { args: { phase: 'remote-loading' } };
export const RemoteError: Story = { args: { phase: 'remote-error' } };
