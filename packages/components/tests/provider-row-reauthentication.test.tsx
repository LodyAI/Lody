// @vitest-environment jsdom
import { getRateLimitEntryKey } from '@lody/shared';

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AcpCapabilityCacheEntry,
  AgentConfigId,
  AgentConfigMeta,
  ClientToServer,
  MachineAcpBinaryProgressMessage,
  MachineId,
  MachineViewMeta,
  WorkspaceId,
} from '@lody/shared';

import { runtimeAtom, type WorkspaceRuntime } from '../src/atoms/runtime';
import { currentWorkspaceIdAtom } from '../src/atoms/workspace-context';
import { ProviderRow } from '../src/components/settings/provider-row';
import {
  useRefreshMachineAcpCapabilities,
  type AcpModelOptionsRefreshProgress,
} from '../src/hooks/use-refresh-machine-acp-capabilities';
import { initI18n } from '../src/i18n';
import { Toast } from '@lody/ui';
import { toastManager } from '../src/lib/toast';

const machineId = 'machine-test' as MachineId;
const machine: MachineViewMeta = {
  id: machineId,
  name: 'Workstation',
  cliVersion: '0.76.0',
  os: 'macOS',
  sessions: [],
  raceLimits: {},
};

const makeConfig = (
  overrides: Pick<AgentConfigMeta, 'cliType' | 'agentType'>
): AgentConfigMeta => ({
  id: `config-${overrides.agentType}` as AgentConfigId,
  machineId,
  name: overrides.agentType,
  env: {},
  ...overrides,
});

describe('ProviderRow reauthentication', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await initI18n('en');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  const renderConfig = async (config: AgentConfigMeta) => {
    await act(async () => {
      root.render(
        <ProviderRow config={config} machine={machine} onEdit={vi.fn()} onRefresh={vi.fn()} />
      );
    });
  };

  it.each([
    ['custom-api', 'Custom API'],
    ['isolated', 'Isolated account'],
    ['isolated-shared', 'Isolated account · Shared host assets'],
    ['gateway', undefined],
    [undefined, 'Machine default'],
  ] as const)('names the account of a published Agent (%s)', async (accountKind, label) => {
    await renderConfig({ ...makeConfig({ cliType: 'builtin', agentType: 'codex' }), accountKind });
    if (label) expect(container.textContent).toContain(label);
    else expect(container.textContent).not.toContain('Machine default');
  });

  it('shows quota only for a Provider that declares the capability, including custom ACP', async () => {
    const config = makeConfig({ cliType: 'custom', agentType: 'example' });
    const quotaMachine: MachineViewMeta = { ...machine };
    // Use the same public key encoder as the daemon's Flock projection.
    quotaMachine.raceLimits = {
      [getRateLimitEntryKey('example', 'example', config.id)]: {
        limitId: 'example',
        scope: { providerId: 'example' },
        windows: [{ usedPercent: 30, windowDurationSeconds: 18000, resetsAtEpochSeconds: null }],
      },
    };
    const render = async () =>
      act(async () => {
        root.render(
          <ProviderRow
            config={config}
            machine={{ ...quotaMachine }}
            onEdit={() => {}}
            onRefresh={async () => ({ success: true })}
          />
        );
      });
    await render();
    expect(container.textContent).not.toContain('70%');
    quotaMachine.acpCapabilities = {
      [config.id]: {
        cliType: 'custom',
        agentType: 'example',
        modes: [],
        models: [],
        fetchedAt: 1,
        rateLimits: { version: 1 },
      },
    };
    await render();
    expect(container.textContent).toContain('70%');
  });

  it.each([
    ['codex', 'OPENAI_API_KEY'],
    ['claude', 'ANTHROPIC_BASE_URL'],
    ['grok', 'XAI_API_KEY'],
  ])(
    'shows only the owning %s quota with tool env, and hides account overrides',
    async (agentType, accountKey) => {
      const config = {
        ...makeConfig({ cliType: 'builtin', agentType }),
        env: { OP_TOKEN: 'synthetic' },
      };
      const quotaMachine: MachineViewMeta = {
        ...machine,
        acpCapabilities: {
          [config.id]: {
            cliType: 'builtin',
            agentType,
            modes: [],
            models: [],
            fetchedAt: 1,
            rateLimits: { version: 1 },
          },
        },
        raceLimits: Object.fromEntries(
          [
            [config.id, 30],
            ['another-provider', 90],
          ].map(([id, usedPercent]) => [
            getRateLimitEntryKey(agentType, agentType, id as AgentConfigId),
            {
              limitId: agentType,
              scope: { providerId: agentType },
              windows: [{ usedPercent, windowDurationSeconds: 18000, resetsAtEpochSeconds: null }],
            },
          ])
        ),
      };
      const render = async (env: Record<string, string>) =>
        act(async () => {
          root.render(
            <ProviderRow config={{ ...config, env }} machine={quotaMachine} onEdit={() => {}} />
          );
        });
      await render(config.env);
      expect(container.textContent).toContain('70%');
      expect(container.textContent).not.toContain('10%');
      await render({ ...config.env, [accountKey]: 'synthetic' });
      expect(container.textContent).not.toContain('70%');
      await render(config.env);
      expect(container.textContent).toContain('70%');
    }
  );

  it('does not render a quota details action for Codex providers', async () => {
    await renderConfig(makeConfig({ cliType: 'builtin', agentType: 'codex' }));
    expect(container.textContent).not.toContain('Quota details');
  });
});

describe('ProviderRow model option refresh', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await initI18n('en');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  async function refreshModels() {
    const button = container.querySelector<HTMLButtonElement>(
      '[data-testid="agent-provider-refresh"]'
    );
    expect(button).not.toBeNull();
    await act(async () => button?.click());
  }

  it.each([
    ['builtin', 'sign-in', 'select'],
    ['builtin', 'empty', 'select'],
    ['builtin', 'timeout', 'select'],
    ['custom', 'timeout', 'select'],
    ['custom', 'builtin-only', 'select'],
    ['builtin', 'builtin-only', 'select'],
    ['registry', 'timeout', 'models'],
    ['builtin', 'timeout', 'empty select'],
    ['builtin', 'timeout', 'none'],
  ] as const)(
    'explains a %s refresh failure (%s) and dates only a usable previous catalog (%s)',
    async (cliType, failure, catalog) => {
      vi.setSystemTime(new Date('2026-09-01T16:00:00Z'));
      const agentType = cliType === 'builtin' ? 'codex' : 'example';
      const config = makeConfig({ cliType, agentType });
      const cached: AcpCapabilityCacheEntry = {
        cliType,
        agentType,
        modes: [],
        models: catalog === 'select' ? [] : [{ modelId: 'prior', name: 'Prior' }],
        configOptions:
          catalog === 'models'
            ? undefined
            : [
                {
                  id: 'model',
                  name: 'Model',
                  type: 'select',
                  category: 'model',
                  currentValue: 'prior',
                  options: catalog === 'empty select' ? [] : [{ value: 'prior', name: 'Prior' }],
                },
              ],
        fetchedAt: Date.now() - 8 * 60_000,
      };
      await act(async () => {
        root.render(
          <>
            <ProviderRow
              config={config}
              machine={
                catalog === 'none'
                  ? machine
                  : { ...machine, acpCapabilities: { [config.id]: cached } }
              }
              onEdit={vi.fn()}
              onRefresh={async () => {
                if (failure === 'builtin-only') {
                  throw new Error(
                    'request_failed: Could not run the built-in provider. Check the saved configuration, runtime and sign-in method.'
                  );
                }
                if (failure === 'timeout') throw new Error('Refresh timed out, please try again');
                if (failure === 'sign-in') return { success: false, authRequired: true };
                return {
                  success: true,
                  capability: {
                    ...cached,
                    configOptions: cached.configOptions?.map((option) => ({
                      ...option,
                      options: [],
                    })),
                  },
                };
              }}
            />
            <Toast.Provider manager={toastManager} timeout={0} />
          </>
        );
      });
      await refreshModels();
      const message = document.body.textContent;
      expect(message).not.toContain(`Refreshed ${agentType}`);
      expect(message).toContain(`Failed to refresh ${agentType}`);
      expect(message).toContain(
        {
          'builtin-only': cliType === 'custom' ? 'TypeScript CLI' : 'Check the saved configuration',
          'sign-in': 'Sign in to this provider on the selected machine',
          empty: 'no usable models',
          timeout: 'Refresh timed out, please try again',
        }[failure]
      );
      if (catalog === 'none' || catalog === 'empty select') {
        expect(message).not.toContain('Previous model list');
      } else {
        expect(message).toContain('Previous model list cached 8m ago.');
      }
    }
  );

  it('names each model while the refresh reads its options, then clears', async () => {
    let reportProgress!: (progress: {
      modelId: string;
      modelName: string;
      index: number;
      total: number;
    }) => void;
    let finish!: () => void;
    const onRefresh = vi.fn(
      (_config: AgentConfigMeta, options?: { onModelOptionsProgress?: typeof reportProgress }) =>
        new Promise<{ success: boolean }>((resolve) => {
          reportProgress = (progress) => options?.onModelOptionsProgress?.(progress);
          finish = () => resolve({ success: true });
        })
    );
    await act(async () => {
      root.render(
        <>
          <ProviderRow
            config={makeConfig({ cliType: 'builtin', agentType: 'dimcode' })}
            machine={machine}
            onEdit={vi.fn()}
            onRefresh={onRefresh}
          />
          <Toast.Provider manager={toastManager} timeout={0} />
        </>
      );
    });
    await refreshModels();

    await act(async () =>
      reportProgress({
        modelId: 'deepseek-flash',
        modelName: 'DeepSeek Flash',
        index: 2,
        total: 40,
      })
    );
    const statusText = () =>
      [...container.querySelectorAll('[role="status"]')].map((node) => node.textContent).join('');
    expect(statusText()).toContain('Reading options for DeepSeek Flash (2/40)');

    await act(async () => finish());
    expect(statusText()).not.toContain('Reading options');
    expect(document.body.textContent).toContain('Refreshed dimcode');
  });

  it('omits readModelOptions by default and opts in only when explicitly requested', async () => {
    type RefreshMessage = Extract<ClientToServer, { type: 'machine/acp-capabilities-refresh' }>;
    const sent: RefreshMessage[] = [];
    const requestMachineAcpCapabilitiesRefresh = vi.fn(
      async (
        message: RefreshMessage,
        options?: { onProgress?: (progress: MachineAcpBinaryProgressMessage) => void }
      ) => {
        sent.push(message);
        options?.onProgress?.({
          type: 'machine/acp-binary-progress',
          machineId,
          agentType: 'devin',
          status: 'reading-model-options',
          configId: message.configId,
          modelId: 'fusion-1',
          modelName: 'Fusion 1',
          modelIndex: 1,
          modelCount: 169,
        });
        return {
          type: 'machine/acp-capabilities-refresh_response' as const,
          machineId,
          configId: message.configId,
          cliType: 'builtin' as const,
          agentType: 'devin',
          success: false,
          authRequired: true,
        };
      }
    );

    const store = createStore();
    store.set(currentWorkspaceIdAtom, 'ws-test' as WorkspaceId);
    store.set(runtimeAtom, {
      workspaceId: 'ws-test' as WorkspaceId,
      requestMachineAcpCapabilitiesRefresh,
    } as unknown as WorkspaceRuntime);

    let refresh!: ReturnType<typeof useRefreshMachineAcpCapabilities>;
    function Harness() {
      refresh = useRefreshMachineAcpCapabilities();
      return null;
    }

    await act(async () => {
      root.render(
        <Provider store={store}>
          <Harness />
        </Provider>
      );
    });

    const configId = 'config-devin' as AgentConfigId;
    await act(async () => {
      await refresh({ machineId, configId });
    });
    expect(sent[0]).toMatchObject({
      type: 'machine/acp-capabilities-refresh',
      machineId,
      configId,
      force: true,
    });
    expect(sent[0]?.readModelOptions).toBeUndefined();

    const observedProgress: AcpModelOptionsRefreshProgress[] = [];
    await act(async () => {
      await refresh({
        machineId,
        configId,
        readModelOptions: true,
        onModelOptionsProgress: (progress) => observedProgress.push(progress),
      });
    });
    expect(sent[1]?.readModelOptions).toBe(true);
    expect(observedProgress).toEqual([
      { modelId: 'fusion-1', modelName: 'Fusion 1', index: 1, total: 169 },
    ]);
  });

  it('shows cold npx runtime download then probing progress on ProviderRow and forwards onBinaryProgress', async () => {
    let reportBinaryProgress!: (progress: MachineAcpBinaryProgressMessage) => void;
    let finish!: () => void;
    const onRefresh = vi.fn(
      (
        _config: AgentConfigMeta,
        options?: { onBinaryProgress?: (progress: MachineAcpBinaryProgressMessage) => void }
      ) =>
        new Promise<{ success: boolean }>((resolve) => {
          reportBinaryProgress = (progress) => options?.onBinaryProgress?.(progress);
          finish = () => resolve({ success: true });
        })
    );
    await act(async () => {
      root.render(
        <>
          <ProviderRow
            config={makeConfig({
              cliType: 'builtin',
              agentType: 'deepseek',
              name: 'DeepSeek Harness',
            })}
            machine={machine}
            onEdit={vi.fn()}
            onRefresh={onRefresh}
          />
          <Toast.Provider manager={toastManager} timeout={0} />
        </>
      );
    });
    await refreshModels();

    const statusText = () =>
      [...container.querySelectorAll('[role="status"]')].map((node) => node.textContent).join('');
    await act(async () =>
      reportBinaryProgress({
        type: 'machine/acp-binary-progress',
        machineId,
        agentType: 'deepseek',
        configId: 'cfg-1' as AgentConfigId,
        status: 'downloading',
        version: '0.3.0-rc.4',
      })
    );
    expect(statusText()).toContain('Downloading');

    await act(async () =>
      reportBinaryProgress({
        type: 'machine/acp-binary-progress',
        machineId,
        agentType: 'deepseek',
        configId: 'cfg-1' as AgentConfigId,
        status: 'installed',
        version: '0.3.0-rc.4',
      })
    );
    expect(statusText()).toContain('Probing');

    await act(async () => finish());
    expect(statusText()).toBe('');
  });

  it('does not render duplicate download status or Download required on a managed ProviderRow during refresh', async () => {
    let reportBinaryProgress!: (progress: MachineAcpBinaryProgressMessage) => void;
    let finish!: () => void;
    const onRefresh = vi.fn(
      (
        _config: AgentConfigMeta,
        options?: { onBinaryProgress?: (progress: MachineAcpBinaryProgressMessage) => void }
      ) =>
        new Promise<{ success: boolean }>((resolve) => {
          reportBinaryProgress = (progress) => options?.onBinaryProgress?.(progress);
          finish = () => resolve({ success: true });
        })
    );
    await act(async () => {
      root.render(
        <>
          <ProviderRow
            config={makeConfig({
              cliType: 'builtin',
              agentType: 'claude',
              name: 'Claude',
              usesManagedRuntime: true,
            })}
            machine={machine}
            onEdit={vi.fn()}
            onRefresh={onRefresh}
            onCheckBinaryStatus={vi.fn(async () => ({
              type: 'machine/acp-binary-status_response' as const,
              machineId,
              agentType: 'claude',
              success: true,
              status: 'not-installed' as const,
              runtimeUpdate: { targetVersion: '2.0.0', phase: 'downloading' as const, percent: 42 },
            }))}
          />
          <Toast.Provider manager={toastManager} timeout={0} />
        </>
      );
    });
    await refreshModels();

    for (const status of [
      'not-installed',
      'downloading',
      'unsupported-platform',
      'incompatible-host',
      'installed',
    ] as const) {
      await act(async () =>
        reportBinaryProgress({
          type: 'machine/acp-binary-progress',
          machineId,
          agentType: 'claude',
          status,
          ...(status === 'downloading' ? { percent: 42 } : {}),
        })
      );
      const statusTexts = [...container.querySelectorAll('[role="status"]')]
        .map((node) => node.textContent?.trim() ?? '')
        .filter(Boolean);
      const joined = statusTexts.join(' | ');
      expect(statusTexts.filter((text) => text.includes('Downloading'))).toEqual([
        '2.0.0 · Downloading 42%',
      ]);
      expect(joined).not.toContain('Download required');
      expect(joined).not.toContain('Checking');
      expect(joined).not.toContain('Probing');
    }

    await act(async () => finish());
  });

  it('ignores non-transfer runtime statuses in unmanaged ProviderRow refresh progress', async () => {
    let reportBinaryProgress!: (progress: MachineAcpBinaryProgressMessage) => void;
    let finish!: () => void;
    const onRefresh = vi.fn(
      (
        _config: AgentConfigMeta,
        options?: { onBinaryProgress?: (progress: MachineAcpBinaryProgressMessage) => void }
      ) =>
        new Promise<{ success: boolean }>((resolve) => {
          reportBinaryProgress = (progress) => options?.onBinaryProgress?.(progress);
          finish = () => resolve({ success: true });
        })
    );
    await act(async () => {
      root.render(
        <>
          <ProviderRow
            config={makeConfig({
              cliType: 'builtin',
              agentType: 'deepseek',
              name: 'DeepSeek Harness',
            })}
            machine={machine}
            onEdit={vi.fn()}
            onRefresh={onRefresh}
          />
          <Toast.Provider manager={toastManager} timeout={0} />
        </>
      );
    });
    await refreshModels();

    for (const status of [
      'not-installed',
      'unsupported-platform',
      'incompatible-host',
      'error',
      'checking',
    ] as const) {
      await act(async () =>
        reportBinaryProgress({
          type: 'machine/acp-binary-progress',
          machineId,
          agentType: 'deepseek',
          configId: 'cfg-1' as AgentConfigId,
          status,
        })
      );
      expect(container.querySelectorAll('[role="status"]')).toHaveLength(0);
    }

    await act(async () => finish());
  });
});
