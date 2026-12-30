import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createSpecialistBotId,
  type BotConnectionConfig,
  type MachineId,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import {
  createDeferred,
  createTriggerHarness,
  disposeTrackedServices,
  parseChannelPrompt,
} from './connector-test-harness.test-support';
import { createDefaultConnectorRegistry } from './registry';
import { InMemoryConnectorSecretStore } from './secret-store';
import { createDiscordConnectorPlugin, parseDiscordInboundMessage } from './plugins/discord';
import { DiscordApiClient, DiscordApiError } from './plugins/discord/api';
import {
  buildDiscordCardPayload,
  deriveDiscordNonce,
  detectAndStripDiscordBotMention,
  splitDiscordMessageChunks,
} from './plugins/discord/format';
import {
  DISCORD_DEFAULT_INTENTS,
  DISCORD_GATEWAY_OP,
  DISCORD_INTENTS,
  DiscordGatewayClient,
  type DiscordWsSocketLike,
} from './plugins/discord/ws';
import { ConnectorMediaError } from './types';

const DEFAULT_NOW = 1_760_000_000_000;
const BOT_ID = '112233445566778899';
const GUILD_ID = '223344556677889900';
const CHANNEL_ID = '334455667788990011';
const THREAD_ID = '445566778899001122';

const jsonResponse = (body: unknown, status = 200, headers?: Record<string, string>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });

// Minimal 1x1 valid PNG bytes for magic-byte verification tests.
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8ffff3f0005fe02fea7d66b6d0000000049454e44ae426082',
  'hex'
);

class FakeDiscordSocket extends EventEmitter implements DiscordWsSocketLike {
  readyState = 0; // CONNECTING
  readonly sentFrames: Array<Record<string, unknown>> = [];
  terminated = false;

  emitOpen(): void {
    this.readyState = 1; // OPEN
    this.emit('open');
  }

  emitFrame(frame: Record<string, unknown>): void {
    this.emit('message', Buffer.from(JSON.stringify(frame), 'utf8'));
  }

  emitClose(code: number, reason = ''): void {
    this.readyState = 3; // CLOSED
    this.emit('close', code, Buffer.from(reason));
  }

  send(data: string, cb?: (err?: Error) => void): void {
    this.sentFrames.push(JSON.parse(data) as Record<string, unknown>);
    cb?.();
  }

  close(code = 1000): void {
    this.emitClose(code);
  }

  terminate(): void {
    this.terminated = true;
    this.readyState = 3;
  }
}

function makeDiscordConfig(
  overrides: {
    applicationId?: string;
    enableMessageContentIntent?: boolean;
    channel?: Partial<BotConnectionConfig['channel']>;
  } = {}
): BotConnectionConfig {
  return {
    pluginId: 'discord',
    settings: {
      ...(overrides.applicationId ? { applicationId: overrides.applicationId } : {}),
      ...(overrides.enableMessageContentIntent !== undefined
        ? { enableMessageContentIntent: overrides.enableMessageContentIntent }
        : {}),
    },
    channel: {
      enableDm: true,
      enableGroupAt: true,
      replyToMessage: true,
      accessPolicy: 'owner_only',
      groupSessionScope: 'per_thread',
      allowedGroupIds: [],
      ...overrides.channel,
    },
  };
}

afterEach(disposeTrackedServices);

describe('Discord connector format & parsing', () => {
  it('splits long text under Discord 2000-char limit with balanced code fences and strips non-http card links', () => {
    const body = [
      'Intro paragraph.',
      '',
      '```ts',
      ...Array.from({ length: 120 }, (_, i) => `const line_${i} = ${i};`),
      '```',
    ].join('\n');
    const chunks = splitDiscordMessageChunks(body, 400);
    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(400);
      const fenceCount = (chunk.match(/```/g) ?? []).length;
      expect(fenceCount % 2).toBe(0);
    }
    expect(chunks[1]).toMatch(/^```ts\n/);

    const card = buildDiscordCardPayload({
      markdown: 'Ready',
      links: [
        { label: 'View PR', url: 'https://github.com/LodyAI/Lody/pull/42' },
        { label: 'Bad JS Link', url: 'javascript:alert(1)' },
      ],
    });
    expect(card.components[0]?.components).toEqual([
      { type: 2, style: 5, label: 'View PR', url: 'https://github.com/LodyAI/Lody/pull/42' },
    ]);
  });

  it('enforces strict structural mention-gating and drops bot/webhook echoes', () => {
    const config = makeDiscordConfig();

    // Plain-text name or @everyone without bot in structured mentions must NOT trigger.
    expect(
      detectAndStripDiscordBotMention({
        content: '@everyone please check <@999999999999999999>',
        mentions: [{ id: '999999999999999999' }],
        remoteBotId: BOT_ID,
      })
    ).toEqual({
      mentionedBot: false,
      text: '@everyone please check <@999999999999999999>',
    });

    // Exact mention strips both <@id> and <@!id>.
    expect(
      detectAndStripDiscordBotMention({
        content: `<@!${BOT_ID}> summarize PR #12`,
        mentions: [{ id: BOT_ID, username: 'LodyBot' }],
        remoteBotId: BOT_ID,
      })
    ).toEqual({
      mentionedBot: true,
      text: 'summarize PR #12',
    });

    // Bot author or webhook echo is dropped.
    expect(
      parseDiscordInboundMessage({
        connectionId: 'conn_1',
        config,
        remoteBotId: BOT_ID,
        payload: {
          id: 'm1',
          channel_id: CHANNEL_ID,
          guild_id: GUILD_ID,
          content: `<@${BOT_ID}> loop`,
          author: { id: 'other_bot', bot: true },
          mentions: [{ id: BOT_ID }],
        },
      }).message
    ).toBeNull();

    expect(
      parseDiscordInboundMessage({
        connectionId: 'conn_1',
        config,
        remoteBotId: BOT_ID,
        payload: {
          id: 'm2',
          channel_id: CHANNEL_ID,
          guild_id: GUILD_ID,
          webhook_id: 'wh_999',
          content: `<@${BOT_ID}> webhook echo`,
          author: { id: 'wh_author' },
          mentions: [{ id: BOT_ID }],
        },
      }).message
    ).toBeNull();
  });
});

describe('DiscordApiClient', () => {
  it('handles nonce idempotency, 429 backoff, no 401/403 retry, media upload/download, and openDm', async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    const sleeps: number[] = [];
    let sendAttempts = 0;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const parsedBody =
        typeof init?.body === 'string'
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;
      calls.push({ url, method, body: parsedBody });

      if (url.endsWith(`/channels/${CHANNEL_ID}/messages`) && method === 'POST') {
        sendAttempts += 1;
        if (sendAttempts === 1) {
          return jsonResponse({ retry_after: 0.25, global: false }, 429, { 'retry-after': '0.25' });
        }
        return jsonResponse({ id: 'msg_sent_1' }, 200, {
          'x-ratelimit-bucket': 'b1',
          'x-ratelimit-remaining': '4',
          'x-ratelimit-reset-after': '1.0',
        });
      }
      if (url.endsWith('/users/@me') && method === 'GET') {
        return jsonResponse({ message: '401: Unauthorized' }, 401);
      }
      if (url.endsWith(`/channels/forbidden_ch/messages`) && method === 'POST') {
        return jsonResponse({ code: 50013, message: 'Missing Permissions' }, 403);
      }
      if (url.endsWith('/users/@me/channels') && method === 'POST') {
        return jsonResponse({ id: 'dm_channel_99' }, 200);
      }
      if (url.endsWith(`/channels/${CHANNEL_ID}/messages/m_att_1`) && method === 'GET') {
        return jsonResponse({
          id: 'm_att_1',
          attachments: [
            {
              id: 'att_1',
              filename: 'screen.png',
              content_type: 'image/png',
              url: 'https://cdn.discordapp.com/attachments/1/2/screen.png',
            },
          ],
        });
      }
      if (url === 'https://cdn.discordapp.com/attachments/1/2/screen.png') {
        return new Response(TINY_PNG, { status: 200, headers: { 'Content-Type': 'image/png' } });
      }
      return jsonResponse({ message: 'Not found' }, 404);
    };

    const api = new DiscordApiClient({
      botToken: 'bot_tok_test',
      fetchImpl,
      now: () => DEFAULT_NOW,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
    });

    const sent = await api.send({
      target: { kind: 'reply', chatId: CHANNEL_ID, messageId: 'm_parent_1' },
      text: 'Hello Discord',
      idempotencyKey: 'idem-key-1',
    });
    expect(sent.messageId).toBe('msg_sent_1');
    expect(sleeps).toEqual([250]);
    const postReq = calls.find((c) => c.method === 'POST' && c.url.includes(CHANNEL_ID));
    expect(postReq?.body).toMatchObject({
      content: 'Hello Discord',
      enforce_nonce: true,
      nonce: deriveDiscordNonce('idem-key-1:chunk:0'),
      message_reference: {
        message_id: 'm_parent_1',
        channel_id: CHANNEL_ID,
        fail_if_not_exists: false,
      },
      allowed_mentions: { parse: [], replied_user: false },
    });

    // 401 must never retry (prevents Cloudflare 10k/10min invalid-request bans).
    const before401 = calls.length;
    await expect(api.getCurrentUser()).rejects.toBeInstanceOf(DiscordApiError);
    expect(calls.length - before401).toBe(1);

    // 403 must never retry and must surface ConnectorMediaError('permission_denied') on sendMedia.
    const before403 = calls.length;
    await expect(
      api.sendMedia({
        target: { kind: 'chat', chatId: 'forbidden_ch' },
        bytes: TINY_PNG,
        mimeType: 'image/png',
        fileName: 'shot.png',
      })
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ConnectorMediaError &&
        err.code === 'permission_denied' &&
        Boolean(err.userHint?.includes('ATTACH_FILES'))
    );
    expect(calls.length - before403).toBe(1);

    // Expired/uncached attachment URL refreshes via GET /channels/{id}/messages/{id}.
    const downloaded = await api.downloadMedia({
      chatId: CHANNEL_ID,
      ref: { kind: 'image', resourceKey: 'att_1', messageId: 'm_att_1', fileName: 'screen.png' },
    });
    expect(downloaded.kind).toBe('image');
    expect(downloaded.mimeType).toBe('image/png');

    // openDm caches per user.
    expect(await api.openDm('user_7')).toBe('dm_channel_99');
    expect(await api.openDm('user_7')).toBe('dm_channel_99');
    expect(calls.filter((c) => c.url.endsWith('/users/@me/channels'))).toHaveLength(1);

    api.dispose();
  });
});

describe('DiscordGatewayClient (Effect v4)', () => {
  it('completes Identify -> READY, resumes over resume_gateway_url on OP 7 Reconnect, and stops cleanly on fatal 4014', async () => {
    const sockets: FakeDiscordSocket[] = [];
    const openedUrls: string[] = [];
    const statuses: string[] = [];
    const dispatches: Array<{ type: string; data: Record<string, unknown> }> = [];
    const secondSocketConnected = createDeferred<void>();
    const fatalErrorSeen = createDeferred<void>();

    const api = new DiscordApiClient({
      botToken: 'tok_ws',
      fetchImpl: async (input) => {
        if (String(input).endsWith('/gateway/bot')) {
          return jsonResponse({
            url: 'wss://gateway.discord.gg',
            shards: 1,
            session_start_limit: { remaining: 999, reset_after: 60_000 },
          });
        }
        return jsonResponse({}, 404);
      },
    });

    const client = new DiscordGatewayClient({
      connectionId: 'conn_dc_ws',
      botToken: 'tok_ws',
      intents: DISCORD_DEFAULT_INTENTS | DISCORD_INTENTS.MESSAGE_CONTENT,
      api,
      reconnectBaseMs: 1,
      createWebSocket: (url) => {
        openedUrls.push(url);
        const sock = new FakeDiscordSocket();
        sockets.push(sock);
        queueMicrotask(() => {
          sock.emitOpen();
          sock.emitFrame({ op: DISCORD_GATEWAY_OP.HELLO, d: { heartbeat_interval: 60_000 } });
          if (sockets.length === 1) {
            sock.emitFrame({
              op: DISCORD_GATEWAY_OP.DISPATCH,
              s: 42,
              t: 'READY',
              d: {
                session_id: 'sess_abc',
                resume_gateway_url: 'wss://resume.discord.gg',
                user: { id: BOT_ID, username: 'LodyDiscord' },
              },
            });
          } else if (sockets.length === 2) {
            sock.emitFrame({
              op: DISCORD_GATEWAY_OP.DISPATCH,
              s: 43,
              t: 'RESUMED',
              d: {},
            });
          }
        });
        return sock;
      },
      onDispatch: (type, data) => {
        dispatches.push({ type, data });
      },
      onStatusChange: (status) => {
        statuses.push(status.state);
        if (status.state === 'connected' && sockets.length === 2) {
          secondSocketConnected.resolve();
        }
        if (status.state === 'error') {
          fatalErrorSeen.resolve();
        }
      },
    });

    await client.start();
    expect(client.getRuntimeStatus().state).toBe('connected');
    expect(openedUrls[0]).toBe('wss://gateway.discord.gg/?v=10&encoding=json');
    expect(sockets[0]!.sentFrames.some((f) => f.op === DISCORD_GATEWAY_OP.IDENTIFY)).toBe(true);

    // Server sends OP 7 Reconnect -> client must reconnect to resume_gateway_url with OP 6 Resume.
    sockets[0]!.emitFrame({ op: DISCORD_GATEWAY_OP.RECONNECT });
    await secondSocketConnected.promise;
    expect(sockets.length).toBe(2);
    expect(openedUrls[1]).toBe('wss://resume.discord.gg/?v=10&encoding=json');
    expect(sockets[1]!.sentFrames).toContainEqual({
      op: DISCORD_GATEWAY_OP.RESUME,
      d: { token: 'tok_ws', session_id: 'sess_abc', seq: 42 },
    });

    // Fatal 4014 DisallowedIntents must transition to terminal error and NOT spawn a 3rd socket.
    sockets[1]!.emitClose(4014);
    await fatalErrorSeen.promise;
    expect(client.getRuntimeStatus().state).toBe('error');
    expect(client.getRuntimeStatus().lastError).toContain('4014');
    expect(sockets).toHaveLength(2);
    expect(dispatches.some((d) => d.type === 'READY')).toBe(true);

    await client.close();
    api.dispose();
  });
});

describe('BotTriggerService Discord end-to-end integration', () => {
  it('supports DM pairing, thread isolation with parent-channel allowlist inheritance, per-user scope, button 3s ACK, and proactive owner DM', async () => {
    const sockets: FakeDiscordSocket[] = [];
    const sentApiCalls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    const interactionCallbacks: Array<{ url: string; body: Record<string, unknown> }> = [];
    const firstCallbackSeen = createDeferred<void>();
    const secondCallbackSeen = createDeferred<void>();
    const gatewayReady = createDeferred<void>();
    const perUserGatewayReady = createDeferred<void>();
    const secretStore = new InMemoryConnectorSecretStore();

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body =
        typeof init?.body === 'string'
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;

      if (url.includes('/interactions/') && url.endsWith('/callback')) {
        interactionCallbacks.push({ url, body: body ?? {} });
        if (interactionCallbacks.length === 1) firstCallbackSeen.resolve();
        if (interactionCallbacks.length === 2) secondCallbackSeen.resolve();
        return new Response(null, { status: 204 });
      }
      if (method !== 'GET') {
        sentApiCalls.push({ url, method, ...(body ? { body } : {}) });
      }

      if (url.endsWith('/users/@me')) {
        const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
        if (auth !== 'Bot valid_discord_token') {
          return jsonResponse({ message: '401: Unauthorized' }, 401);
        }
        return jsonResponse({ id: BOT_ID, username: 'LodyChief', global_name: 'Lody Chief' });
      }
      if (url.endsWith('/gateway/bot')) {
        return jsonResponse({
          url: 'wss://gateway.discord.gg',
          shards: 1,
          session_start_limit: { remaining: 1000 },
        });
      }
      if (url.endsWith('/users/@me/guilds?limit=50')) {
        return jsonResponse([{ id: GUILD_ID, name: 'Acme' }]);
      }
      if (url.endsWith(`/guilds/${GUILD_ID}/channels`)) {
        return jsonResponse([{ id: CHANNEL_ID, type: 0, name: 'dev' }]);
      }
      if (url.endsWith(`/channels/${THREAD_ID}`)) {
        return jsonResponse({
          id: THREAD_ID,
          type: 11,
          guild_id: GUILD_ID,
          parent_id: CHANNEL_ID,
          name: 'thread-ci',
        });
      }
      if (url.endsWith(`/channels/${CHANNEL_ID}`)) {
        return jsonResponse({ id: CHANNEL_ID, type: 0, guild_id: GUILD_ID, name: 'dev' });
      }
      if (url.endsWith('/users/@me/channels') && method === 'POST') {
        return jsonResponse({ id: 'dm_owner_ch' });
      }
      if (url.includes('/reactions/') && method === 'PUT') {
        return new Response(null, { status: 204 });
      }
      if (url.includes('/messages') && method === 'POST') {
        return jsonResponse({ id: `dc_out_${sentApiCalls.length}` });
      }
      return jsonResponse({}, 404);
    };

    const discordPlugin = createDiscordConnectorPlugin({
      createWebSocket: () => {
        const sock = new FakeDiscordSocket();
        sockets.push(sock);
        queueMicrotask(() => {
          sock.emitOpen();
          sock.emitFrame({ op: DISCORD_GATEWAY_OP.HELLO, d: { heartbeat_interval: 60_000 } });
          sock.emitFrame({
            op: DISCORD_GATEWAY_OP.DISPATCH,
            s: 1,
            t: 'READY',
            d: {
              session_id: 'dc_sess_1',
              resume_gateway_url: 'wss://resume.discord.gg',
              user: { id: BOT_ID, username: 'LodyChief', global_name: 'Lody Chief' },
            },
          });
          sock.emitFrame({
            op: DISCORD_GATEWAY_OP.DISPATCH,
            s: 2,
            t: 'GUILD_CREATE',
            d: {
              id: GUILD_ID,
              name: 'Acme',
              channels: [{ id: CHANNEL_ID, type: 0, name: 'dev' }],
              threads: [{ id: THREAD_ID, type: 11, parent_id: CHANNEL_ID, name: 'thread-ci' }],
            },
          });
          if (sockets.length === 1) gatewayReady.resolve();
          if (sockets.length === 2) perUserGatewayReady.resolve();
        });
        return sock;
      },
      now: () => DEFAULT_NOW,
    });

    const registry = createDefaultConnectorRegistry([discordPlugin]);
    const h = await createTriggerHarness({
      workspaceId: 'ws-discord' as WorkspaceId,
      machineId: 'machine-dc' as MachineId,
      userId: 'user-owner-dc',
      coordinatorId: 'bot-dc-1' as SessionId,
      extraBots: [
        {
          id: createSpecialistBotId('user-owner-dc', 'dc'),
          sessionId: 'bot-dc-spec' as SessionId,
          name: 'Spec Bot',
        },
      ],
      agentType: 'sorbet',
      initialNowMs: DEFAULT_NOW,
      registry,
      secretStore,
      fetchImpl,
      start: true,
    });

    // 1. Status publishes daemon pluginManifests including Discord and Feishu.
    const initialStatus = await h.service.handleAction(h.coordinatorId, { kind: 'status' });
    expect(initialStatus.ok).toBe(true);
    const manifestIds = (initialStatus.pluginManifests ?? []).map((m) => m.id);
    expect(manifestIds).toContain('discord');
    expect(manifestIds).toContain('feishu');

    // 2. Connect Discord with blank applicationId (auto-detected remoteBotId) & check secret isolation.
    const connectRes = await h.service.handleAction(h.coordinatorId, {
      kind: 'connection_upsert',
      payload: {
        connectionId: 'conn_dc_1',
        enabled: true,
        config: makeDiscordConfig({ channel: { allowedGroupIds: [CHANNEL_ID] } }),
        secrets: { botToken: 'valid_discord_token' },
      },
    });
    expect(connectRes.ok).toBe(true);
    expect(connectRes.remoteBotId).toBe(BOT_ID);
    expect(connectRes.remoteBotName).toBe('Lody Chief');
    expect(await secretStore.get('conn_dc_1')).toEqual({ botToken: 'valid_discord_token' });
    expect(h.service.listConnectedChannels(h.botId)).toEqual(['Discord']);

    // Cross-Bot duplicate token conflict (even with blank applicationId, keyed by remoteBotId).
    const conflict = await h.service.handleAction('bot-dc-spec' as SessionId, {
      kind: 'connection_upsert',
      payload: {
        enabled: true,
        config: makeDiscordConfig(),
        secrets: { botToken: 'valid_discord_token' },
      },
    });
    expect(conflict.ok).toBe(false);
    expect(conflict.error).toContain('already connected');

    // Wait for deterministic fake WS READY + GUILD_CREATE signal.
    await gatewayReady.promise;
    const sock = sockets[0]!;
    expect(sock).toBeDefined();

    // 3. Owner DMs the bot -> receives 6-digit pairing code -> confirms pairing.
    sock.emitFrame({
      op: DISCORD_GATEWAY_OP.DISPATCH,
      s: 3,
      t: 'MESSAGE_CREATE',
      d: {
        id: 'dc_dm_pair_1',
        type: 0,
        channel_id: 'dm_owner_ch',
        content: 'hello',
        author: { id: 'dc_user_owner', username: 'leon' },
      },
    });
    await h.service.awaitPendingWork();
    const pairCall = sentApiCalls.find(
      (c) => c.url.includes('/channels/dm_owner_ch/messages') && typeof c.body?.content === 'string'
    );
    const pairingCode = String(pairCall?.body?.content ?? '').match(/配对码：(\d{6})/)?.[1];
    expect(pairingCode).toBeDefined();

    const pairRes = await h.service.handleAction(h.coordinatorId, {
      kind: 'connection_pair_confirm',
      connectionId: 'conn_dc_1',
      code: pairingCode!,
      displayName: 'Leon',
    });
    expect(pairRes.ok).toBe(true);

    // 4. Non-owner teammate @mentions bot inside a child Thread of allowlisted parent channel #dev!
    sock.emitFrame({
      op: DISCORD_GATEWAY_OP.DISPATCH,
      s: 4,
      t: 'MESSAGE_CREATE',
      d: {
        id: 'dc_thread_msg_1',
        type: 0,
        channel_id: THREAD_ID,
        guild_id: GUILD_ID,
        content: `<@${BOT_ID}> check build failure`,
        author: { id: 'dc_user_teammate', username: 'bob' },
        mentions: [{ id: BOT_ID }],
      },
    });
    await h.service.awaitPendingWork();

    const threadSession = h.findChannelContextSession(
      'conn_dc_1',
      `thread:${GUILD_ID}:${THREAD_ID}`
    );
    expect(threadSession).toBeDefined();
    expect(threadSession!.title).toContain('Discord Thread');
    const threadQueue = await h.getQueue(threadSession!.id);
    expect(threadQueue).toHaveLength(1);
    const parsedPrompt = parseChannelPrompt(threadQueue[0]?.acpSessionConfig.prompt);
    expect(parsedPrompt?.body).toBe('check build failure');
    expect(parsedPrompt?.header.verifiedOwner).toBe(false);

    // 5. Bot settles turn with an interactive card -> delivered into the Thread with Embed + Button!
    await h.settleTurn({
      sessionId: threadSession!.id,
      turnId: threadQueue[0]!.userTurnId!,
      body: 'Build failed on lint.',
      card: {
        kind: 'decision',
        title: 'Retry CI?',
        summary: 'Single lint failure.',
        actions: [
          {
            id: 'retry_ci',
            label: 'Retry now',
            tone: 'primary',
            intent: { kind: 'bot_prompt', prompt: 'Re-run lint check' },
          },
        ],
      },
    });

    const cardMsgCall = sentApiCalls.find(
      (c) => c.url.includes(`/channels/${THREAD_ID}/messages`) && Array.isArray(c.body?.embeds)
    );
    expect(cardMsgCall).toBeDefined();
    const components = cardMsgCall?.body?.components as Array<{
      components: Array<{ custom_id?: string }>;
    }>;
    const customId = components?.[0]?.components?.[0]?.custom_id;
    expect(customId).toMatch(/^lody_act:act_/);

    // 6. Teammate clicks card button inside the Thread (authorized via parent channel group_scope_id!) -> 3s UPDATE_MESSAGE callback!
    sock.emitFrame({
      op: DISCORD_GATEWAY_OP.DISPATCH,
      s: 5,
      t: 'INTERACTION_CREATE',
      d: {
        id: 'dc_int_1',
        token: 'dc_int_tok_1',
        type: 3,
        guild_id: GUILD_ID,
        channel_id: THREAD_ID,
        member: { user: { id: 'dc_user_teammate' } },
        message: { id: 'dc_card_msg_1' },
        data: { component_type: 2, custom_id: customId },
      },
    });
    await firstCallbackSeen.promise;
    await h.service.awaitPendingWork();
    expect(interactionCallbacks).toHaveLength(1);
    expect(interactionCallbacks[0]?.body.type).toBe(7); // UPDATE_MESSAGE

    // Duplicate click returns ephemeral already-resolved toast (type 4, flags 64).
    sock.emitFrame({
      op: DISCORD_GATEWAY_OP.DISPATCH,
      s: 6,
      t: 'INTERACTION_CREATE',
      d: {
        id: 'dc_int_2',
        token: 'dc_int_tok_2',
        type: 3,
        guild_id: GUILD_ID,
        channel_id: THREAD_ID,
        member: { user: { id: 'dc_user_teammate' } },
        message: { id: 'dc_card_msg_1' },
        data: { component_type: 2, custom_id: customId },
      },
    });
    await secondCallbackSeen.promise;
    expect(interactionCallbacks).toHaveLength(2);
    expect(interactionCallbacks[1]?.body).toMatchObject({
      type: 4,
      data: { flags: 64 },
    });

    // 7. Proactive trigger delivery to Discord Owner DM succeeds.
    const proactive = await h.service.getConnectionRuntime().deliverProactiveMessage({
      botSessionId: h.coordinatorId,
      botId: h.botId,
      target: { kind: 'connection_owner_dm', connectionId: 'conn_dc_1' },
      text: 'Nightly build summary: all green.',
      idempotencyKey: 'proactive-dc-1',
    });
    expect(proactive.ok).toBe(true);

    // 8. Switching groupSessionScope to `per_user` isolates distinct members in the same channel.
    const scopeRes = await h.service.handleAction(h.coordinatorId, {
      kind: 'connection_upsert',
      payload: {
        connectionId: 'conn_dc_1',
        enabled: true,
        config: makeDiscordConfig({
          channel: { groupSessionScope: 'per_user', allowedGroupIds: [CHANNEL_ID] },
        }),
      },
    });
    expect(scopeRes.ok).toBe(true);
    await perUserGatewayReady.promise;
    const perUserSock = sockets[1]!;
    perUserSock.emitFrame({
      op: DISCORD_GATEWAY_OP.DISPATCH,
      s: 3,
      t: 'MESSAGE_CREATE',
      d: {
        id: 'm_u1',
        type: 0,
        channel_id: CHANNEL_ID,
        guild_id: GUILD_ID,
        content: `<@${BOT_ID}> task from alice`,
        author: { id: 'alice_id', username: 'alice' },
        mentions: [{ id: BOT_ID }],
      },
    });
    perUserSock.emitFrame({
      op: DISCORD_GATEWAY_OP.DISPATCH,
      s: 4,
      t: 'MESSAGE_CREATE',
      d: {
        id: 'm_u2',
        type: 0,
        channel_id: CHANNEL_ID,
        guild_id: GUILD_ID,
        content: `<@${BOT_ID}> task from bob`,
        author: { id: 'bob_id', username: 'bob' },
        mentions: [{ id: BOT_ID }],
      },
    });
    await h.service.awaitPendingWork();
    const aliceSession = h.findChannelContextSession(
      'conn_dc_1',
      `group:${GUILD_ID}:${CHANNEL_ID}:user:alice_id`
    );
    const bobSession = h.findChannelContextSession(
      'conn_dc_1',
      `group:${GUILD_ID}:${CHANNEL_ID}:user:bob_id`
    );
    expect(aliceSession).toBeDefined();
    expect(bobSession).toBeDefined();
    expect(aliceSession!.id).not.toBe(bobSession!.id);

    // 9. Clean disconnect disposes Gateway client & removes stored botToken.
    const delRes = await h.service.handleAction(h.coordinatorId, {
      kind: 'connection_delete',
      connectionId: 'conn_dc_1',
    });
    expect(delRes.ok).toBe(true);
    expect(await secretStore.get('conn_dc_1')).toBeNull();
    expect(perUserSock.terminated).toBe(true);
  });
});
