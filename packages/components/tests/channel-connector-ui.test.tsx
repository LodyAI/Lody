// @vitest-environment jsdom
import {
  BotConnectionUpsertPayloadSchema,
  DISCORD_CONNECTOR_MANIFEST,
  FEISHU_CONNECTOR_MANIFEST,
  type BotConnectionDoc,
  type BotTriggerAction,
  type GenuiConnectorSetupRequest,
  type LocalSessionControlRequest,
  type MachineId,
  type SessionBotTriggersResponse,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import { Provider as JotaiProvider, createStore } from 'jotai';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runtimeAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import { createGenuiCapabilities } from '@/components/ai-gui/genui/genui-capabilities';
import { GenuiCapabilitiesContext } from '@/components/ai-gui/genui/genui-capabilities-context';
import { GenuiSurface } from '@/components/ai-gui/genui/genui-surface';
import { SchemaDrivenChannelConnectForm } from '@/components/bot/channel-connector-ui';
import {
  ConnectorSetupDialog,
  type ConnectorSetupCompletedEvent,
} from '@/components/bot/connector-setup-dialog';
import { setElectronIpcBridgeOverride } from '@/lib/electron-ipc-client';
import { createWorkspaceMachineRpcFacade } from '@/providers/workspace-machine-rpc-facade';
import en from '../../../locales/en.json';
import zh from '../../../locales/zh_CN.json';
import { createTestI18n, withTestI18n } from './test-i18n';

interface Mounted {
  container: HTMLElement;
  root: Root;
  unmount: () => Promise<void>;
}

let mounted: Mounted | null = null;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
});

afterEach(async () => {
  vi.useRealTimers();
  setElectronIpcBridgeOverride(null);
  if (mounted) {
    await mounted.unmount();
    mounted = null;
  }
});

async function mount(ui: ReactNode): Promise<Mounted> {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(ui);
  });
  return {
    container,
    root,
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

function createLocalFacadeStore(workspaceId = 'ws-1' as WorkspaceId) {
  const facade = createWorkspaceMachineRpcFacade({
    workspaceId,
    targetRouter: {
      getPlaneForMachine: () => 'local',
      resolvePlaneForMachine: async () => 'local',
    },
    getMachineProtocolCapabilities: async () => ({}),
    getMachineRpcClient: async () => {
      throw new Error('Local test must not open remote RPC client');
    },
  });
  const store = createStore();
  store.set(runtimeAtom, {
    workspaceId,
    requestMachineBotTriggers: facade.requestMachineBotTriggers,
  } as WorkspaceRuntime);
  return store;
}

async function mountWithLocalRuntime(ui: ReactNode, i18n: ReturnType<typeof createTestI18n>) {
  return await mount(<JotaiProvider store={createLocalFacadeStore()}>{withTestI18n(ui, i18n)}</JotaiProvider>);
}

async function click(element: HTMLElement): Promise<void> {
  await act(async () => {
    element.click();
  });
}

async function typeInput(input: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function installBotTriggerIpc(
  handler: (
    action: BotTriggerAction
  ) => Promise<
    | { ok: true; responses: SessionBotTriggersResponse[] }
    | { ok: false; error: string }
    | SessionBotTriggersResponse
  >
): BotTriggerAction[] {
  const actions: BotTriggerAction[] = [];
  setElectronIpcBridgeOverride({
    invoke: async (channel, payload) => {
      if (channel !== 'sessionControl.send') {
        throw new Error(`Unexpected IPC channel: ${channel}`);
      }
      const message = (payload as { message?: LocalSessionControlRequest }).message;
      if (!message || message.type !== 'session/bot-triggers') {
        throw new Error(`Unexpected control message: ${String(message?.type)}`);
      }
      actions.push(message.action);
      const result = await handler(message.action);
      if ('type' in result) {
        return { ok: true, responses: [result] };
      }
      return result;
    },
  });
  return actions;
}

const SAMPLE_DISCORD_CONNECTION: BotConnectionDoc = {
  id: 'conn_dc_1',
  pluginId: 'discord',
  title: 'Discord · Lody',
  enabled: true,
  machineId: 'm1' as MachineId,
  remoteBotId: '112233445566778899',
  remoteBotName: 'Lody Discord',
  config: {
    pluginId: 'discord',
    settings: { applicationId: '112233445566778899', enableMessageContentIntent: true },
    channel: {
      enableDm: true,
      enableGroupAt: true,
      replyToMessage: false,
      accessPolicy: 'owner_only',
      groupSessionScope: 'per_user',
      allowedGroupIds: ['ch_eng'],
    },
  },
  boundIdentities: [],
  createdAt: 1_000,
  updatedAt: 1_000,
};

describe('SchemaDrivenChannelConnectForm', () => {
  it('enforces required fields, keeps secrets isolated from settings, and supports create + edit across manifests', async () => {
    const i18n = createTestI18n();
    const dispatched: BotTriggerAction[] = [];
    const connected: Array<{ id: string; remoteBotName?: string }> = [];
    const onDispatchAction = async (
      action: BotTriggerAction
    ): Promise<SessionBotTriggersResponse> => {
      dispatched.push(action);
      return {
        type: 'session/bot-triggers_response',
        sessionId: 'bot-1' as SessionId,
        ok: true,
        connectionId: 'conn_dc_new',
        remoteBotName: 'Lody Discord',
      };
    };

    // 1. Discord manifest: blank required secret blocks dispatch; valid submit produces strict schema-valid payload.
    mounted = await mount(
      withTestI18n(
        <SchemaDrivenChannelConnectForm
          manifest={DISCORD_CONNECTOR_MANIFEST}
          botName="Zelda"
          saving={false}
          onSavingChange={() => {}}
          onDispatchAction={onDispatchAction}
          onConnected={(id, info) => connected.push({ id, remoteBotName: info?.remoteBotName })}
          onCancel={() => {}}
        />,
        i18n
      )
    );

    const submitBtn = () =>
      mounted!.container.querySelector(
        '[data-testid="channel-connect-submit"]'
      ) as HTMLButtonElement;

    await click(submitBtn());
    expect(dispatched).toHaveLength(0);

    const tokenInput = mounted.container.querySelector(
      '[data-testid="discord-field-botToken"]'
    ) as HTMLInputElement;
    await typeInput(tokenInput, 'discord_secret_token_123');
    await click(submitBtn());

    expect(dispatched).toHaveLength(1);
    const discordAction = dispatched[0]!;
    expect(discordAction.kind).toBe('connection_upsert');
    if (discordAction.kind !== 'connection_upsert') throw new Error('expected connection_upsert');
    const parsedDiscord = BotConnectionUpsertPayloadSchema.parse(discordAction.payload);
    expect(parsedDiscord).toEqual({
      enabled: true,
      config: {
        pluginId: 'discord',
        settings: {
          enableMessageContentIntent: false,
        },
        channel: {
          enableDm: true,
          enableGroupAt: true,
          replyToMessage: true,
          accessPolicy: 'owner_only',
          groupSessionScope: 'per_thread',
          allowedGroupIds: [],
        },
      },
      secrets: { botToken: 'discord_secret_token_123' },
    });
    expect(connected).toEqual([{ id: 'conn_dc_new', remoteBotName: 'Lody Discord' }]);

    await mounted.unmount();
    mounted = null;

    // 2. Edit mode: leaving secret blank omits `secrets` while preserving connectionId, title, and channel settings.
    mounted = await mount(
      withTestI18n(
        <SchemaDrivenChannelConnectForm
          manifest={DISCORD_CONNECTOR_MANIFEST}
          botName="Zelda"
          existingConnection={SAMPLE_DISCORD_CONNECTION}
          saving={false}
          onSavingChange={() => {}}
          onDispatchAction={onDispatchAction}
          onConnected={() => {}}
          onCancel={() => {}}
        />,
        i18n
      )
    );
    await click(submitBtn());

    expect(dispatched).toHaveLength(2);
    const editAction = dispatched[1]!;
    expect(editAction.kind).toBe('connection_upsert');
    if (editAction.kind !== 'connection_upsert') throw new Error('expected connection_upsert');
    const parsedEdit = BotConnectionUpsertPayloadSchema.parse(editAction.payload);
    expect(parsedEdit.connectionId).toBe('conn_dc_1');
    expect(parsedEdit.title).toBe('Discord · Lody');
    expect(parsedEdit.secrets).toBeUndefined();
    expect(parsedEdit.config.channel).toEqual(SAMPLE_DISCORD_CONNECTION.config.channel);
    expect(parsedEdit.config.settings).toEqual(SAMPLE_DISCORD_CONNECTION.config.settings);

    await mounted.unmount();
    mounted = null;

    // 3. Feishu manifest renders through the exact same generic form component.
    mounted = await mount(
      withTestI18n(
        <SchemaDrivenChannelConnectForm
          manifest={FEISHU_CONNECTOR_MANIFEST}
          botName="Zelda"
          saving={false}
          onSavingChange={() => {}}
          onDispatchAction={onDispatchAction}
          onConnected={() => {}}
          onCancel={() => {}}
        />,
        i18n
      )
    );
    const appIdInput = mounted.container.querySelector(
      '[data-testid="feishu-field-appId"]'
    ) as HTMLInputElement;
    const appSecretInput = mounted.container.querySelector(
      '[data-testid="feishu-field-appSecret"]'
    ) as HTMLInputElement;
    await typeInput(appIdInput, 'cli_feishu_test');
    await typeInput(appSecretInput, 'sec_feishu_test');
    await click(submitBtn());

    expect(dispatched).toHaveLength(3);
    const feishuAction = dispatched[2]!;
    expect(feishuAction.kind).toBe('connection_upsert');
    if (feishuAction.kind !== 'connection_upsert') throw new Error('expected connection_upsert');
    const parsedFeishu = BotConnectionUpsertPayloadSchema.parse(feishuAction.payload);
    expect(parsedFeishu).toMatchObject({
      config: {
        pluginId: 'feishu',
        settings: { domain: 'feishu', appId: 'cli_feishu_test' },
        channel: { groupSessionScope: 'per_chat' },
      },
      secrets: { appSecret: 'sec_feishu_test' },
    });
  });

  it('localizes all preset cards in place across connected and unconnected contexts', async () => {
    const pluginTemplates = import.meta.glob<string>(
      '../../../apps/cli/src/automations/connectors/plugins/*/setup/cards/*.genui',
      { query: '?raw', import: 'default', eager: true }
    );
    const sharedTemplates = import.meta.glob<string>(
      '../../../apps/cli/src/automations/connectors/plugins/shared/*.genui',
      { query: '?raw', import: 'default', eager: true }
    );
    const entries = [...Object.entries(pluginTemplates), ...Object.entries(sharedTemplates)].sort(
      ([a], [b]) => a.localeCompare(b)
    );
    expect(entries.length).toBeGreaterThanOrEqual(7);

    const setupRequests: GenuiConnectorSetupRequest[] = [];
    const caps = createGenuiCapabilities({
      sendPrompt: () => {},
      copyText: () => {},
      openConnectorSetup: (req) => setupRequests.push(req),
    });

    const contextsByVariant: Record<string, ReadonlyArray<Record<string, unknown>>> = {
      discord: [
        {
          pluginKind: 'channel',
          pluginId: 'discord',
          displayName: 'Discord',
          supportsThreads: true,
          defaultGroupSessionScope: 'per_thread',
          setupStepCodes: [],
          connected: false,
          connectionId: null,
          remoteBotId: null,
          remoteBotName: null,
          state: 'not_configured',
          lastError: null,
          settings: {},
          channel: {
            enableDm: true,
            enableGroupAt: true,
            replyToMessage: true,
            accessPolicy: 'owner_only',
            groupSessionScope: 'per_thread',
            allowedGroupIds: [],
          },
          boundIdentityCount: 0,
          pendingPairingsCount: 0,
          knownGroups: [],
        },
        {
          pluginKind: 'channel',
          pluginId: 'discord',
          displayName: 'Discord',
          targetBotId: 'bot:specialist:u1:discord',
          targetBotName: 'Discord Ops',
          supportsThreads: true,
          defaultGroupSessionScope: 'per_thread',
          setupStepCodes: [],
          connected: true,
          connectionId: 'conn_dc_1',
          remoteBotId: '123456789012345678',
          remoteBotName: 'LodyBot',
          state: 'connected',
          lastError: null,
          settings: { applicationId: '123456789012345678', enableMessageContentIntent: false },
          channel: {
            enableDm: true,
            enableGroupAt: true,
            replyToMessage: true,
            accessPolicy: 'owner_only',
            groupSessionScope: 'per_thread',
            allowedGroupIds: ['ch_eng'],
          },
          boundIdentityCount: 1,
          pendingPairingsCount: 1,
          knownGroups: [{ chatId: 'ch_eng', title: 'Guild · #engineering', allowed: true }],
        },
      ],
      feishu: [
        {
          pluginKind: 'channel',
          pluginId: 'feishu',
          displayName: 'Feishu',
          supportsThreads: true,
          defaultGroupSessionScope: 'per_chat',
          setupStepCodes: ['im:message', 'im:message:send_as_bot'],
          connected: false,
          connectionId: null,
          remoteBotId: null,
          remoteBotName: null,
          state: 'not_configured',
          lastError: null,
          settings: {},
          channel: {
            enableDm: true,
            enableGroupAt: true,
            replyToMessage: true,
            accessPolicy: 'owner_only',
            groupSessionScope: 'per_chat',
            allowedGroupIds: [],
          },
          boundIdentityCount: 0,
          pendingPairingsCount: 0,
          knownGroups: [],
        },
        {
          pluginKind: 'channel',
          pluginId: 'feishu',
          displayName: 'Feishu',
          supportsThreads: true,
          defaultGroupSessionScope: 'per_chat',
          setupStepCodes: ['im:message', 'im:message:send_as_bot'],
          connected: true,
          connectionId: 'conn_fs_1',
          remoteBotId: 'ou_bot_1',
          remoteBotName: 'FeishuBot',
          state: 'connected',
          lastError: null,
          settings: { domain: 'feishu', appId: 'cli_test' },
          channel: {
            enableDm: true,
            enableGroupAt: true,
            replyToMessage: true,
            accessPolicy: 'owner_only',
            groupSessionScope: 'per_chat',
            allowedGroupIds: ['oc_grp_1'],
          },
          boundIdentityCount: 0,
          pendingPairingsCount: 1,
          knownGroups: [{ chatId: 'oc_grp_1', title: 'Engineering', allowed: true }],
        },
      ],
      github: [
        {
          pluginKind: 'trigger',
          pluginId: 'github',
          displayName: 'GitHub',
          connected: false,
          authStatus: 'needs_auth',
          authSource: null,
          suggestedRepos: [],
          existingTriggers: [],
        },
        {
          pluginKind: 'trigger',
          pluginId: 'github',
          displayName: 'GitHub',
          connected: true,
          authStatus: 'local_cli',
          authSource: 'gh',
          suggestedRepos: ['LodyAI/Lody'],
          existingTriggers: [
            { id: 'trg_1', title: 'PR Watch', enabled: true, summary: 'LodyAI/Lody' },
          ],
        },
      ],
    };

    for (const [filePath, source] of entries) {
      const targetVariants = filePath.includes('/plugins/shared/')
        ? [...contextsByVariant.discord!, ...contextsByVariant.feishu!]
        : filePath.includes('/plugins/discord/')
          ? contextsByVariant.discord!
          : filePath.includes('/plugins/github/')
            ? contextsByVariant.github!
            : contextsByVariant.feishu!;

      for (const ctx of targetVariants) {
        const fullSource = `const CTX = ${JSON.stringify(ctx)};\n${source}`;
        const i18n = createTestI18n();
        i18n.addResourceBundle('en', 'translation', en);
        i18n.addResourceBundle('zh_CN', 'translation', zh);
        mounted = await mount(
          withTestI18n(
            <GenuiCapabilitiesContext.Provider value={caps}>
              <GenuiSurface
                code={fullSource}
                surfaceId={`test:${filePath}:${String(ctx.connected)}`}
              />
            </GenuiCapabilitiesContext.Provider>,
            i18n
          )
        );
        expect(
          mounted.container.querySelector('[data-genui-error]'),
          `GenUI diagnostics in ${filePath} (connected=${String(ctx.connected)}): ${mounted.container.textContent}`
        ).toBeNull();

        if (filePath.endsWith('plugins/shared/channel-policy.genui')) {
          const applyBtn = Array.from(mounted.container.querySelectorAll('button')).find((b) =>
            b.textContent?.includes('Apply Channel Policy')
          ) as HTMLButtonElement | undefined;
          expect(applyBtn).toBeDefined();
          expect(applyBtn!.disabled).toBe(!ctx.connectionId);
        }

        expect(mounted.container.textContent).toMatch(/Step [123] ·/);
        const isDiscordPortal = filePath.endsWith('plugins/discord/setup/cards/01-portal.genui');
        if (isDiscordPortal)
          await click(mounted.container.querySelector<HTMLElement>('[role="checkbox"]')!);
        const isTrigger = filePath.endsWith('plugins/github/setup/cards/02-trigger.genui');
        if (isTrigger && ctx.connected) {
          await typeInput(mounted.container.querySelector('textarea')!, 'My custom instruction');
        }
        await act(async () => {
          await i18n.changeLanguage('zh_CN');
        });
        if (isTrigger) {
          expect(mounted.container.querySelector('textarea')?.value).toBe(
            ctx.connected ? 'My custom instruction' : zh['bot.triggers.github.defaultInstruction']
          );
        }
        expect(mounted.container.textContent, filePath).toMatch(/第 [123] 步 ·/);
        expect(mounted.container.querySelector('[data-genui-error]')).toBeNull();
        if (isDiscordPortal && ctx.connected) {
          expect(
            mounted.container.querySelector('[role="checkbox"]')?.getAttribute('aria-checked')
          ).toBe('true');
          expect(mounted.container.textContent).toContain('New Application');
          expect(mounted.container.textContent).toContain('Reset Token');
          const primaryBtn = Array.from(mounted.container.querySelectorAll('button')).find((b) =>
            b.textContent?.includes('输入 Bot Token 并连接')
          );
          expect(primaryBtn).toBeDefined();
          await click(primaryBtn!);
          expect(setupRequests).toEqual([
            {
              pluginId: 'discord',
              mode: 'credentials',
              connectionId: 'conn_dc_1',
              botId: 'bot:specialist:u1:discord',
            },
          ]);
        }

        await mounted.unmount();
        mounted = null;
      }
    }
  });
});

describe('ConnectorSetupDialog (real IPC boundary)', () => {
  it('submits credentials only over IPC and renders exactly one close button firing onClose once', async () => {
    const i18n = createTestI18n();
    const actions = installBotTriggerIpc(async (action) => {
      if (action.kind === 'status') {
        return {
          type: 'session/bot-triggers_response',
          sessionId: 'bot-1' as SessionId,
          ok: true,
          pluginManifests: [DISCORD_CONNECTOR_MANIFEST, FEISHU_CONNECTOR_MANIFEST],
          connections: [],
        };
      }
      return {
        type: 'session/bot-triggers_response',
        sessionId: 'bot-1' as SessionId,
        ok: true,
        connectionId: 'conn_dc_new',
        remoteBotName: 'Lody Discord',
      };
    });

    const completed: ConnectorSetupCompletedEvent[] = [];
    let closeCalls = 0;
    mounted = await mountWithLocalRuntime(
      <ConnectorSetupDialog
        request={{ pluginId: 'discord', mode: 'credentials' }}
        coordinatorSessionId={'bot-1' as SessionId}
        machineId={'m1' as MachineId}
        workspaceId={'ws-1' as WorkspaceId}
        botName="Zelda"
        machineName="MacBook"
        onClose={() => {
          closeCalls += 1;
        }}
        onSetupCompleted={(ev) => completed.push(ev)}
      />,
      i18n
    );

    // Exactly one Close button (Dialog.Content closeButton={false} avoids duplicate overlapping X).
    const closeButtons = document.body.querySelectorAll('button[aria-label="Close"]');
    expect(closeButtons).toHaveLength(1);

    const tokenInput = document.body.querySelector(
      '[data-testid="discord-field-botToken"]'
    ) as HTMLInputElement;
    expect(tokenInput).not.toBeNull();
    expect(tokenInput.type).toBe('password');
    await typeInput(tokenInput, 'secret_discord_token_xyz');
    await click(
      document.body.querySelector('[data-testid="channel-connect-submit"]') as HTMLButtonElement
    );

    const upsert = actions.find((a) => a.kind === 'connection_upsert');
    expect(upsert).toBeDefined();
    if (upsert?.kind === 'connection_upsert') {
      expect(upsert.payload.secrets).toEqual({ botToken: 'secret_discord_token_xyz' });
      expect(upsert.payload.config.settings).not.toHaveProperty('botToken');
    }
    expect(closeCalls).toBe(1);
    expect(completed).toEqual([
      {
        kind: 'connected',
        pluginId: 'discord',
        connectionId: 'conn_dc_new',
        remoteBotName: 'Lody Discord',
      },
    ]);
    expect(JSON.stringify(completed)).not.toContain('secret_discord_token_xyz');

    await mounted.unmount();
    mounted = null;

    // Clicking the single Close button invokes onClose exactly once.
    closeCalls = 0;
    mounted = await mountWithLocalRuntime(
      <ConnectorSetupDialog
        request={{ pluginId: 'discord', mode: 'credentials' }}
        coordinatorSessionId={'bot-1' as SessionId}
        machineId={'m1' as MachineId}
        workspaceId={'ws-1' as WorkspaceId}
        botName="Zelda"
        machineName="MacBook"
        onClose={() => {
          closeCalls += 1;
        }}
      />,
      i18n
    );
    await click(document.body.querySelector('button[aria-label="Close"]') as HTMLButtonElement);
    expect(closeCalls).toBe(1);
  });

  it('shows loading state before status resolves, handles pairing failure/retry/success, and lets Edit Credentials cancel back to detail view', async () => {
    const i18n = createTestI18n();
    let resolveInitialStatus!: (reply: SessionBotTriggersResponse) => void;
    const initialStatusPromise = new Promise<SessionBotTriggersResponse>((resolve) => {
      resolveInitialStatus = resolve;
    });

    let pairAttempt = 0;
    installBotTriggerIpc(async (action) => {
      if (action.kind === 'status') {
        if (pairAttempt === 0) return await initialStatusPromise;
        return {
          type: 'session/bot-triggers_response',
          sessionId: 'bot-1' as SessionId,
          ok: true,
          pluginManifests: [DISCORD_CONNECTOR_MANIFEST],
          connections: [SAMPLE_DISCORD_CONNECTION],
        };
      }
      if (action.kind === 'connection_pair_confirm') {
        pairAttempt += 1;
        if (pairAttempt === 1) {
          return {
            type: 'session/bot-triggers_response',
            sessionId: 'bot-1' as SessionId,
            ok: false,
            error: 'Invalid pairing code',
          };
        }
        return {
          type: 'session/bot-triggers_response',
          sessionId: 'bot-1' as SessionId,
          ok: true,
          connectionId: SAMPLE_DISCORD_CONNECTION.id,
          remoteBotName: 'Lody Discord',
        };
      }
      throw new Error(`Unexpected action: ${action.kind}`);
    });

    const completed: ConnectorSetupCompletedEvent[] = [];
    let closeCalls = 0;
    mounted = await mountWithLocalRuntime(
      <ConnectorSetupDialog
        request={{
          pluginId: 'discord',
          mode: 'pairing',
          connectionId: SAMPLE_DISCORD_CONNECTION.id,
        }}
        coordinatorSessionId={'bot-1' as SessionId}
        machineId={'m1' as MachineId}
        workspaceId={'ws-1' as WorkspaceId}
        botName="Zelda"
        machineName="MacBook"
        onClose={() => {
          closeCalls += 1;
        }}
        onSetupCompleted={(ev) => completed.push(ev)}
      />,
      i18n
    );

    // While initial status is pending, loading state renders and credentials form does NOT flash.
    expect(document.body.querySelector('[data-testid="connector-setup-loading"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="discord-field-botToken"]')).toBeNull();

    await act(async () => {
      resolveInitialStatus({
        type: 'session/bot-triggers_response',
        sessionId: 'bot-1' as SessionId,
        ok: true,
        pluginManifests: [DISCORD_CONNECTOR_MANIFEST],
        connections: [SAMPLE_DISCORD_CONNECTION],
      });
    });

    expect(document.body.querySelector('[data-testid="channel-connection-detail"]')).not.toBeNull();

    // Edit Credentials -> Cancel returns cleanly to detail view without closing the dialog.
    const editBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Edit Credentials')
    ) as HTMLButtonElement;
    expect(editBtn).toBeDefined();
    await click(editBtn);
    expect(document.body.querySelector('[data-testid="discord-field-botToken"]')).not.toBeNull();
    const cancelBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Cancel')
    ) as HTMLButtonElement;
    await click(cancelBtn);
    expect(closeCalls).toBe(0);
    expect(document.body.querySelector('[data-testid="channel-connection-detail"]')).not.toBeNull();

    // Failed pairing attempt keeps dialog open and retryable; spaced 6-digit code is accepted.
    const codeInput = document.body.querySelector(
      '[data-testid="channel-pairing-code-input"]'
    ) as HTMLInputElement;
    const pairBtn = document.body.querySelector(
      '[data-testid="channel-pairing-confirm-btn"]'
    ) as HTMLButtonElement;
    await typeInput(codeInput, '123 456');
    expect(pairBtn.disabled).toBe(false);
    await click(pairBtn);
    expect(closeCalls).toBe(0);
    expect(completed).toEqual([]);

    // Retry succeeds -> closes once and notifies onSetupCompleted with remoteBotName.
    await click(pairBtn);
    expect(closeCalls).toBe(1);
    expect(completed).toEqual([
      {
        kind: 'paired',
        pluginId: 'discord',
        connectionId: SAMPLE_DISCORD_CONNECTION.id,
        remoteBotName: 'Lody Discord',
      },
    ]);
  });

  it('tolerates transient 4s status poll failures silently and renders unsupported message for non-channel plugins', async () => {
    vi.useFakeTimers();
    const i18n = createTestI18n();
    let statusCalls = 0;
    installBotTriggerIpc(async () => {
      statusCalls += 1;
      if (statusCalls === 1) {
        return {
          type: 'session/bot-triggers_response',
          sessionId: 'bot-1' as SessionId,
          ok: true,
          pluginManifests: [DISCORD_CONNECTOR_MANIFEST],
          connections: [SAMPLE_DISCORD_CONNECTION],
        };
      }
      return { ok: false, error: 'temporary_disconnect' };
    });

    let closeCalls = 0;
    mounted = await mountWithLocalRuntime(
      <ConnectorSetupDialog
        request={{ pluginId: 'discord', mode: 'manage', connectionId: SAMPLE_DISCORD_CONNECTION.id }}
        coordinatorSessionId={'bot-1' as SessionId}
        machineId={'m1' as MachineId}
        workspaceId={'ws-1' as WorkspaceId}
        botName="Zelda"
        machineName="MacBook"
        onClose={() => {
          closeCalls += 1;
        }}
      />,
      i18n
    );

    expect(document.body.querySelector('[data-testid="channel-connection-detail"]')).not.toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_100);
    });
    expect(statusCalls).toBeGreaterThanOrEqual(2);
    expect(closeCalls).toBe(0);
    expect(document.body.querySelector('[data-testid="channel-connection-detail"]')).not.toBeNull();

    await mounted.unmount();
    mounted = null;

    // Non-channel plugin (github) renders unsupported state cleanly.
    mounted = await mountWithLocalRuntime(
      <ConnectorSetupDialog
        request={{ pluginId: 'github', mode: 'credentials' }}
        coordinatorSessionId={'bot-1' as SessionId}
        machineId={'m1' as MachineId}
        workspaceId={'ws-1' as WorkspaceId}
        botName="Zelda"
        machineName="MacBook"
        onClose={() => {
          closeCalls += 1;
        }}
      />,
      i18n
    );
    expect(document.body.textContent).toContain('github');
    expect(document.body.querySelector('[data-testid="channel-connect-submit"]')).toBeNull();
  });

  it('routes remote Bot connector reads and credential updates through real WorkspaceMachineRpcFacade without touching local IPC', async () => {
    const i18n = createTestI18n();
    const workspaceId = 'ws-1' as WorkspaceId;
    const remoteMachineId = 'machine-remote-ubuntu' as MachineId;
    const remoteCalls: Array<{ machineId: string; sessionId: string; kind: string }> = [];

    // Fail the test if local Electron IPC is ever invoked for a remote Bot.
    setElectronIpcBridgeOverride({
      invoke: async (channel) => {
        throw new Error(`Local IPC must not be called for remote Bot: ${channel}`);
      },
    });

    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      protectedContent: true,
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineProtocolCapabilities: async () => ({
        botTriggersControl: 1,
        e2eeRemoteControl: 1,
      }),
      requestEncryptedFeature: async (req) => {
        if (req.method !== 'machine/bot-triggers') {
          throw new Error(`Unexpected method: ${req.method}`);
        }
        remoteCalls.push({
          machineId: req.machineId,
          sessionId: req.params.sessionId,
          kind: req.params.action.kind,
        });
        return {
          ok: true,
          result:
            req.params.action.kind === 'status'
              ? {
                  type: 'session/bot-triggers_response',
                  sessionId: req.params.sessionId,
                  ok: true,
                  pluginManifests: [DISCORD_CONNECTOR_MANIFEST],
                  connections: [SAMPLE_DISCORD_CONNECTION],
                }
              : {
                  type: 'session/bot-triggers_response',
                  sessionId: req.params.sessionId,
                  ok: true,
                  connectionId: SAMPLE_DISCORD_CONNECTION.id,
                },
        };
      },
      getMachineRpcClient: async () => {
        throw new Error('Encrypted workspace must not fall back to plaintext Streams RPC');
      },
    });

    const store = createStore();
    store.set(runtimeAtom, {
      workspaceId,
      requestMachineBotTriggers: facade.requestMachineBotTriggers,
    } as WorkspaceRuntime);

    mounted = await mount(
      <JotaiProvider store={store}>
        {withTestI18n(
          <ConnectorSetupDialog
            request={{
              pluginId: 'discord',
              mode: 'manage',
              connectionId: SAMPLE_DISCORD_CONNECTION.id,
            }}
            coordinatorSessionId={'bot-remote-1' as SessionId}
            machineId={remoteMachineId}
            workspaceId={workspaceId}
            botName="RemoteBot"
            machineName="Ubuntu Host"
            onClose={() => {}}
          />,
          i18n
        )}
      </JotaiProvider>
    );

    expect(document.body.querySelector('[data-testid="channel-connection-detail"]')).not.toBeNull();
    const editBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Edit Credentials')
    ) as HTMLButtonElement | undefined;
    expect(editBtn).toBeDefined();
    await click(editBtn!);
    await typeInput(
      document.body.querySelector<HTMLInputElement>('[data-testid="discord-field-botToken"]')!,
      'remote-discord-bot-token'
    );
    await click(
      document.body.querySelector<HTMLButtonElement>('[data-testid="channel-connect-submit"]')!
    );

    expect(remoteCalls).toEqual([
      { machineId: remoteMachineId, sessionId: 'bot-remote-1', kind: 'status' },
      { machineId: remoteMachineId, sessionId: 'bot-remote-1', kind: 'connection_upsert' },
    ]);
  });
});
