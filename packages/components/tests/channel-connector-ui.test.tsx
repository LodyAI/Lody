// @vitest-environment jsdom
import {
  BotConnectionUpsertPayloadSchema,
  DISCORD_CONNECTOR_MANIFEST,
  FEISHU_CONNECTOR_MANIFEST,
  type BotConnectionDoc,
  type BotTriggerAction,
  type MachineId,
  type SessionBotTriggersResponse,
  type SessionId,
} from '@lody/shared';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SchemaDrivenChannelConnectForm } from '@/components/bot/channel-connector-ui';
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

async function click(element: HTMLElement): Promise<void> {
  await act(async () => {
    element.click();
  });
}

async function typeInput(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('SchemaDrivenChannelConnectForm', () => {
  it('enforces required fields, keeps secrets isolated from settings, and supports create + edit across manifests', async () => {
    const i18n = createTestI18n();
    const dispatched: BotTriggerAction[] = [];
    const connectedIds: string[] = [];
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
          onConnected={(id) => connectedIds.push(id)}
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
    expect(connectedIds).toEqual(['conn_dc_new']);

    await mounted.unmount();
    mounted = null;

    // 2. Edit mode: leaving secret blank omits `secrets` while preserving connectionId, title, and channel settings.
    const existingConnection: BotConnectionDoc = {
      id: 'conn_dc_1',
      pluginId: 'discord',
      title: 'Discord · Lody',
      enabled: true,
      machineId: 'm1' as MachineId,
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

    mounted = await mount(
      withTestI18n(
        <SchemaDrivenChannelConnectForm
          manifest={DISCORD_CONNECTOR_MANIFEST}
          botName="Zelda"
          existingConnection={existingConnection}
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
    expect(parsedEdit.config.channel).toEqual(existingConnection.config.channel);
    expect(parsedEdit.config.settings).toEqual(existingConnection.config.settings);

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
});
