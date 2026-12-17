import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { FeishuApiClient } from './feishu-api';
import {
  buildFeishuCardJson2Payloads,
  extractFeishuReadableMessageText,
  hasFeishuMarkdownFormatting,
  splitFeishuMarkdownChunks,
  splitFeishuTextChunks,
} from './feishu-format';
import { FeishuWsClient, type FeishuWsSocketLike } from './feishu-ws';
import {
  createFeishuConnectorPlugin,
  parseFeishuCardActionEvent,
  parseFeishuInboundMessage,
} from './feishu';
import {
  decodePbbp2Frame,
  encodePbbp2Frame,
  FeishuFragmentCache,
  Pbbp2FrameType,
  Pbbp2HeaderKey,
  Pbbp2MessageType,
} from './feishu-proto';

class FakeWsSocket extends EventEmitter implements FeishuWsSocketLike {
  readyState = 0; // CONNECTING
  readonly sentFrames: Uint8Array[] = [];
  closed = false;
  terminated = false;

  send(data: Uint8Array, cb?: (err?: Error) => void): void {
    this.sentFrames.push(Uint8Array.from(data));
    cb?.();
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  terminate(): void {
    this.terminated = true;
    this.readyState = 3;
  }

  simulateOpen(): void {
    this.readyState = 1; // OPEN
    this.emit('open');
  }

  simulateMessage(bytes: Uint8Array): void {
    this.emit('message', bytes);
  }
}

describe('Feishu pbbp2 codec & fragment cache', () => {
  it('round-trips 64-bit SeqID/LogID, negative service int32, UTF-8 headers, and binary payload', () => {
    const encoder = new TextEncoder();
    const original = {
      seqId: 9_007_199_254_740_999n,
      logId: 1_234_567_890_123_456n,
      service: -42,
      method: Pbbp2FrameType.data,
      headers: [
        { key: Pbbp2HeaderKey.type, value: Pbbp2MessageType.event },
        { key: Pbbp2HeaderKey.message_id, value: 'om_msg_中文_1' },
        { key: Pbbp2HeaderKey.sum, value: '1' },
        { key: Pbbp2HeaderKey.seq, value: '0' },
      ],
      payloadEncoding: 'utf-8',
      payloadType: 'json',
      payload: encoder.encode(JSON.stringify({ hello: '飞书长连接' })),
      logIdNew: 'trace-abc-999',
    };

    const bytes = encodePbbp2Frame(original);
    const decoded = decodePbbp2Frame(bytes);

    expect(decoded.seqId).toBe(original.seqId);
    expect(decoded.logId).toBe(original.logId);
    expect(decoded.service).toBe(-42);
    expect(decoded.method).toBe(Pbbp2FrameType.data);
    expect(decoded.headers).toEqual(original.headers);
    expect(decoded.payloadEncoding).toBe('utf-8');
    expect(decoded.payloadType).toBe('json');
    expect(decoded.logIdNew).toBe('trace-abc-999');
    expect(new TextDecoder().decode(decoded.payload)).toBe(JSON.stringify({ hello: '飞书长连接' }));
  });

  it('reassembles out-of-order multi-fragment payloads and rejects malformed fragment metadata', () => {
    let now = 1_000;
    const cache = new FeishuFragmentCache({ now: () => now, ttlMs: 10_000 });
    const enc = new TextEncoder();

    expect(
      cache.merge({ messageId: 'm1', sum: 2, seq: 1, data: enc.encode('world"}') })
    ).toBeNull();
    const merged = cache.merge({
      messageId: 'm1',
      sum: 2,
      seq: 0,
      data: enc.encode('{"msg":"hello '),
    });
    expect(merged).not.toBeNull();
    expect(JSON.parse(new TextDecoder().decode(merged!))).toEqual({ msg: 'hello world' });

    expect(() =>
      cache.merge({ messageId: 'bad', sum: 0, seq: 0, data: new Uint8Array([1]) })
    ).toThrow(/Invalid Feishu event fragment metadata/);
    expect(() =>
      cache.merge({ messageId: 'bad2', sum: 2, seq: 2, data: new Uint8Array([1]) })
    ).toThrow(/Invalid Feishu event fragment metadata/);

    cache.merge({ messageId: 'mismatch', sum: 2, seq: 0, data: new Uint8Array([1]) });
    expect(() =>
      cache.merge({ messageId: 'mismatch', sum: 3, seq: 1, data: new Uint8Array([2]) })
    ).toThrow(/Conflicting Feishu event fragment count/);

    cache.destroy();
  });
});

describe('FeishuApiClient & text chunking', () => {
  it('caches tenant_access_token, retries once on expired token error, and splits long replies cleanly', async () => {
    let tokenCalls = 0;
    let botInfoCalls = 0;
    const sentBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
        tokenCalls += 1;
        return new Response(
          JSON.stringify({
            code: 0,
            msg: 'ok',
            tenant_access_token: `t-token-${tokenCalls}`,
            expire: 7200,
          }),
          { status: 200 }
        );
      }
      if (url.endsWith('/open-apis/bot/v3/info')) {
        botInfoCalls += 1;
        // Simulate expired token on first attempt; second attempt succeeds with refreshed token.
        if (botInfoCalls === 1) {
          return new Response(JSON.stringify({ code: 99991663, msg: 'token expired' }), {
            status: 200,
          });
        }
        return new Response(
          JSON.stringify({
            code: 0,
            bot: { app_name: 'Chief', open_id: 'ou_bot_chief_1' },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/reactions')) {
        sentBodies.push({
          url,
          body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        });
        return new Response(
          JSON.stringify({ code: 0, data: { reaction_id: `rx_${sentBodies.length}` } }),
          { status: 200 }
        );
      }
      if (url.includes('/open-apis/im/v1/messages')) {
        sentBodies.push({
          url,
          body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        });
        return new Response(
          JSON.stringify({ code: 0, data: { message_id: `om_out_${sentBodies.length}` } }),
          { status: 200 }
        );
      }
      return new Response('not found', { status: 404 });
    };

    const api = new FeishuApiClient({
      appId: 'cli_a1b2c3d4e5f60001',
      appSecret: 'secret-xyz',
      domain: 'feishu',
      fetchImpl,
      now: () => 1_700_000_000_000,
    });

    const info = await api.getBotInfo();
    expect(info).toEqual({ appName: 'Chief', openId: 'ou_bot_chief_1' });
    expect(tokenCalls).toBe(2);

    // Subsequent reply reuses the cached token without re-fetching.
    const replyRes = await api.replyMessage({
      messageId: 'om_in_1',
      text: '已收到，正在处理 PR #42。',
      idempotencyKey: 'out:conn-1:assistant:t1',
    });
    expect(replyRes.messageId).toBe('om_out_1');
    expect(tokenCalls).toBe(2);
    expect(sentBodies[0]?.url).toContain('/open-apis/im/v1/messages/om_in_1/reply');

    const reactRes = await api.addReaction({ messageId: 'om_in_1', emoji: 'OnIt' });
    expect(reactRes.reactionId).toBe('rx_2');
    expect(sentBodies[1]).toEqual({
      url: 'https://open.feishu.cn/open-apis/im/v1/messages/om_in_1/reactions',
      body: { reaction_type: { emoji_type: 'OnIt' } },
    });

    // Long text splits cleanly on newline boundaries.
    const longText = `${'line-a\n'.repeat(600)}${'line-b\n'.repeat(600)}`;
    const chunks = splitFeishuTextChunks(longText, 3500);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => c.length <= 3500)).toBe(true);
  });
});

describe('FeishuWsClient & im.message.receive_v1 parser', () => {
  it('negotiates /callback/ws/endpoint, dispatches pbbp2 events, and sends immediate code=200 ACK', async () => {
    const sockets: FakeWsSocket[] = [];
    const receivedEvents: Record<string, unknown>[] = [];
    const statuses: string[] = [];

    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url === 'https://open.feishu.cn/callback/ws/endpoint') {
        return new Response(
          JSON.stringify({
            code: 0,
            msg: 'ok',
            data: {
              URL: 'wss://msg-frontier.feishu.cn/ws/v2?device_id=dev1&service_id=33',
              ClientConfig: {
                PingInterval: 120,
                ReconnectCount: -1,
                ReconnectInterval: 15,
                ReconnectNonce: 5,
              },
            },
          }),
          { status: 200 }
        );
      }
      return new Response('not found', { status: 404 });
    };

    let resolveAckSent!: () => void;
    const ackSentReady = new Promise<void>((resolve) => {
      resolveAckSent = resolve;
    });

    const client = new FeishuWsClient({
      connectionId: 'conn_feishu_1',
      appId: 'cli_a1b2c3d4e5f60001',
      appSecret: 'secret-123',
      fetchImpl,
      createWebSocket: () => {
        const sock = new FakeWsSocket();
        const origSend = sock.send.bind(sock);
        sock.send = (data, cb) => {
          origSend(data, cb);
          resolveAckSent();
        };
        sockets.push(sock);
        queueMicrotask(() => sock.simulateOpen());
        return sock;
      },
      onEvent: async (evt) => {
        receivedEvents.push(evt);
      },
      onStatusChange: (status) => {
        statuses.push(status.state);
      },
    });

    await client.start();
    expect(client.getRuntimeStatus().state).toBe('connected');
    expect(statuses).toContain('connected');
    expect(sockets).toHaveLength(1);

    const sampleEvent = {
      schema: '2.0',
      header: {
        event_id: 'evt_1',
        event_type: 'im.message.receive_v1',
        tenant_key: 'tenant_1',
        create_time: '1700000001000',
      },
      event: {
        sender: {
          sender_type: 'user',
          sender_id: { open_id: 'ou_owner_1' },
        },
        message: {
          message_id: 'om_100',
          chat_id: 'oc_dm_1',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: '帮我查一下 PR #42' }),
        },
      },
    };

    const inboundFrame = encodePbbp2Frame({
      seqId: 7n,
      logId: 99n,
      service: 33,
      method: Pbbp2FrameType.data,
      headers: [
        { key: Pbbp2HeaderKey.type, value: Pbbp2MessageType.event },
        { key: Pbbp2HeaderKey.message_id, value: 'ws_msg_1' },
        { key: Pbbp2HeaderKey.sum, value: '1' },
        { key: Pbbp2HeaderKey.seq, value: '0' },
      ],
      payload: new TextEncoder().encode(JSON.stringify(sampleEvent)),
    });

    sockets[0]!.simulateMessage(inboundFrame);
    await ackSentReady;

    expect(receivedEvents).toHaveLength(1);
    expect(sockets[0]!.sentFrames).toHaveLength(1);
    const ackFrame = decodePbbp2Frame(sockets[0]!.sentFrames[0]!);
    expect(ackFrame.seqId).toBe(7n);
    expect(ackFrame.headers.some((h) => h.key === Pbbp2HeaderKey.biz_rt)).toBe(true);
    expect(JSON.parse(new TextDecoder().decode(ackFrame.payload))).toEqual({ code: 200 });

    const parsed = parseFeishuInboundMessage({
      connectionId: 'conn_feishu_1',
      config: {
        pluginId: 'feishu',
        settings: {
          domain: 'feishu',
          appId: 'cli_a1b2c3d4e5f60001',
        },
        channel: {
          enableDm: true,
          enableGroupAt: false,
          replyToMessage: true,
          accessPolicy: 'owner_only',
          allowedGroupIds: [],
        },
      },
      remoteBotOpenId: 'ou_bot_self',
      envelope: receivedEvents[0]!,
    });
    expect(parsed).toMatchObject({
      eventId: 'evt_1',
      messageType: 'text',
      text: '帮我查一下 PR #42',
      ref: {
        pluginId: 'feishu',
        connectionId: 'conn_feishu_1',
        conversationKey: 'p2p:tenant_1:ou_owner_1',
        chatId: 'oc_dm_1',
        chatType: 'p2p',
        senderId: 'ou_owner_1',
        messageId: 'om_100',
      },
    });

    // Self-echo from the bot's own open_id is strictly ignored.
    const selfEcho = parseFeishuInboundMessage({
      connectionId: 'conn_feishu_1',
      config: {
        pluginId: 'feishu',
        settings: {
          domain: 'feishu',
          appId: 'cli_a1b2c3d4e5f60001',
        },
        channel: {
          enableDm: true,
          enableGroupAt: false,
          replyToMessage: true,
          accessPolicy: 'owner_only',
          allowedGroupIds: [],
        },
      },
      remoteBotOpenId: 'ou_owner_1',
      envelope: receivedEvents[0]!,
    });
    expect(selfEcho).toBeNull();

    const closeDone = client.close();
    expect(client.getRuntimeStatus().state).toBe('disconnected');
    await closeDone;
  });

  it('skips redundant blocking bot/v3/info calls in startConnection when knownRemoteBot is provided', async () => {
    const requestedUrls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url === 'https://open.feishu.cn/callback/ws/endpoint') {
        return new Response(
          JSON.stringify({
            code: 0,
            msg: 'ok',
            data: { URL: 'wss://msg-frontier.feishu.cn/ws/v2?service_id=1' },
          }),
          { status: 200 }
        );
      }
      return new Response('unexpected', { status: 500 });
    };

    const plugin = createFeishuConnectorPlugin({
      createWebSocket: () => {
        const sock = new FakeWsSocket();
        queueMicrotask(() => sock.simulateOpen());
        return sock;
      },
    });
    const handle = await plugin.startConnection!({
      connectionId: 'conn_fast',
      config: {
        pluginId: 'feishu',
        settings: { domain: 'feishu', appId: 'cli_a1b2c3d4e5f60001' },
        channel: {
          enableDm: true,
          enableGroupAt: false,
          replyToMessage: true,
          accessPolicy: 'owner_only',
          allowedGroupIds: [],
        },
      },
      secrets: { appSecret: 'sec_fast' },
      knownRemoteBot: { name: 'Lody', id: 'ou_bot_lody' },
      ctx: {
        workspaceId: 'ws-1',
        machineId: 'm-1',
        userId: 'u-1',
        resolveCredential: async () => null,
        invalidateCredential: () => {},
        listWorkspaceHints: async () => ({ suggestedRepos: [] }),
        fetchImpl,
      },
      onInput: async () => {},
    });

    expect(handle.remoteBotName).toBe('Lody');
    expect(handle.remoteBotId).toBe('ou_bot_lody');
    expect(requestedUrls.some((u) => u.includes('/bot/v3/info'))).toBe(false);
    expect(requestedUrls.some((u) => u.includes('/tenant_access_token/'))).toBe(false);
    await handle.dispose();
  });

  it('maps every @mention in the same group to one shared group conversation key and separates distinct groups', () => {
    const groupConfig = {
      pluginId: 'feishu' as const,
      settings: { domain: 'feishu', appId: 'cli_a1b2c3d4e5f60001' },
      channel: {
        enableDm: true,
        enableGroupAt: true,
        replyToMessage: true,
        accessPolicy: 'owner_only' as const,
        allowedGroupIds: [],
      },
    };

    const baseEvent = (overrides: Record<string, unknown>) => ({
      schema: '2.0',
      header: {
        event_id: 'evt_grp_1',
        event_type: 'im.message.receive_v1',
        tenant_key: 'tenant_1',
        create_time: '1700000002000',
      },
      event: {
        sender: {
          sender_type: 'user',
          sender_id: { open_id: 'ou_admin_1' },
        },
        message: {
          message_id: 'om_grp_1',
          chat_id: 'oc_group_eng',
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text: '@_user_1 帮我查一下发布进度' }),
          mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_self' }, name: 'Lody' }],
          ...overrides,
        },
      },
    });

    // First @Bot in group maps to group:<tenant>:<chatId>.
    const firstMsg = parseFeishuInboundMessage({
      connectionId: 'conn_1',
      config: groupConfig,
      remoteBotOpenId: 'ou_bot_self',
      envelope: baseEvent({}),
    });
    expect(firstMsg).toMatchObject({
      text: '帮我查一下发布进度',
      mentionedBot: true,
      ref: {
        chatType: 'group',
        chatId: 'oc_group_eng',
        conversationKey: 'group:tenant_1:oc_group_eng',
      },
    });

    // Another standalone @Bot in the SAME group (without quoting) shares the exact same conversationKey!
    const secondMsg = parseFeishuInboundMessage({
      connectionId: 'conn_1',
      config: groupConfig,
      remoteBotOpenId: 'ou_bot_self',
      envelope: baseEvent({
        message_id: 'om_grp_2',
        content: JSON.stringify({ text: '@_user_1 再顺便查一下昨天的 PR' }),
      }),
    });
    expect(secondMsg?.ref.conversationKey).toBe('group:tenant_1:oc_group_eng');

    // Topic message in the same group shares the group conversationKey while preserving threadId & parentMessageId.
    const topicMsg = parseFeishuInboundMessage({
      connectionId: 'conn_1',
      config: groupConfig,
      remoteBotOpenId: 'ou_bot_self',
      envelope: baseEvent({
        message_id: 'om_grp_3',
        parent_id: 'om_quoted_orig',
        root_id: 'om_quoted_root',
        thread_id: 'omt_release_42',
      }),
    });
    expect(topicMsg?.ref.conversationKey).toBe('group:tenant_1:oc_group_eng');
    expect(topicMsg?.ref.threadId).toBe('omt_release_42');
    expect(topicMsg?.ref.parentMessageId).toBe('om_quoted_orig');
    expect(topicMsg?.ref.rootMessageId).toBe('om_quoted_root');

    // A different Feishu group gets its own distinct conversationKey.
    const otherGroupMsg = parseFeishuInboundMessage({
      connectionId: 'conn_1',
      config: groupConfig,
      remoteBotOpenId: 'ou_bot_self',
      envelope: baseEvent({
        message_id: 'om_other_1',
        chat_id: 'oc_group_product',
      }),
    });
    expect(otherGroupMsg?.ref.conversationKey).toBe('group:tenant_1:oc_group_product');

    // Mentioning another colleague or @all without mentioning the bot is ignored.
    expect(
      parseFeishuInboundMessage({
        connectionId: 'conn_1',
        config: groupConfig,
        remoteBotOpenId: 'ou_bot_self',
        envelope: baseEvent({
          mentions: [{ key: '@_user_1', id: { open_id: 'ou_someone_else' }, name: 'Bob' }],
        }),
      })
    ).toBeNull();
    expect(
      parseFeishuInboundMessage({
        connectionId: 'conn_1',
        config: groupConfig,
        envelope: baseEvent({
          mentions: [{ key: '@_all', name: '所有人' }],
        }),
      })
    ).toBeNull();

    // Group chat disabled -> ignored even when @Bot is present.
    expect(
      parseFeishuInboundMessage({
        connectionId: 'conn_1',
        config: {
          ...groupConfig,
          channel: { ...groupConfig.channel, enableGroupAt: false },
        },
        remoteBotOpenId: 'ou_bot_self',
        envelope: baseEvent({}),
      })
    ).toBeNull();
  });

  it('fetches and formats quoted Feishu messages across text, post, file, recalled, and missing-scope responses', async () => {
    let now = 1_700_000_000_000;
    const requestedUrls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
        return new Response(
          JSON.stringify({ code: 0, tenant_access_token: 'tok_quote', expire: 7200 }),
          { status: 200 }
        );
      }
      if (url.includes('/open-apis/im/v1/messages/om_quoted_text?user_id_type=open_id')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              items: [
                {
                  message_id: 'om_quoted_text',
                  msg_type: 'text',
                  create_time: '1700000000123',
                  deleted: false,
                  sender: { id: 'ou_alice', sender_type: 'user' },
                  body: { content: JSON.stringify({ text: '@_user_1 线上报 502 了' }) },
                  mentions: [{ key: '@_user_1', name: 'Bob' }],
                },
              ],
            },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/open-apis/im/v1/messages/om_quoted_post?user_id_type=open_id')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              items: [
                {
                  message_id: 'om_quoted_post',
                  msg_type: 'post',
                  sender: { id: 'ou_pm', sender_type: 'user' },
                  body: {
                    content: JSON.stringify({
                      zh_cn: {
                        title: '发布清单',
                        content: [
                          [
                            { tag: 'text', text: '文档见 ' },
                            { tag: 'a', text: 'Spec', href: 'https://example.com/spec' },
                          ],
                          [
                            { tag: 'at', user_name: 'Leon' },
                            { tag: 'text', text: ' 确认一下' },
                          ],
                        ],
                      },
                    }),
                  },
                },
              ],
            },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/open-apis/im/v1/messages/om_quoted_denied?user_id_type=open_id')) {
        return new Response(
          JSON.stringify({ code: 99991672, msg: 'Access denied: missing im:message:readonly' }),
          { status: 403 }
        );
      }
      if (url.endsWith('/open-apis/im/v1/chats?page_size=50')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              items: [
                { chat_id: 'oc_eng', name: '研发群' },
                { chat_id: 'oc_ops', name: '告警群' },
              ],
            },
          }),
          { status: 200 }
        );
      }
      return new Response('not found', { status: 404 });
    };

    const api = new FeishuApiClient({
      appId: 'cli_quote_test',
      appSecret: 'secret',
      fetchImpl,
      now: () => now,
    });

    const quotedText = await api.getMessage('om_quoted_text');
    expect(quotedText).toEqual({
      messageId: 'om_quoted_text',
      messageType: 'text',
      text: '@Bob 线上报 502 了',
      senderId: 'ou_alice',
      senderType: 'user',
      createdAt: 1700000000123,
    });
    // Cached hit within TTL does not fire a second HTTP request.
    const cachedText = await api.getMessage('om_quoted_text');
    expect(cachedText).toEqual(quotedText);
    expect(requestedUrls.filter((u) => u.includes('om_quoted_text'))).toHaveLength(1);

    const quotedPost = await api.getMessage('om_quoted_post');
    expect(quotedPost?.text).toBe(
      '发布清单\n文档见 Spec (https://example.com/spec)\n@Leon 确认一下'
    );

    // Missing scope degrades cleanly to undefined and is not cached as a hit.
    expect(await api.getMessage('om_quoted_denied')).toBeUndefined();
    expect(await api.getMessage('om_quoted_denied')).toBeUndefined();
    expect(requestedUrls.filter((u) => u.includes('om_quoted_denied'))).toHaveLength(2);

    // Joined group discovery via `listChats()` caches within TTL and warms chatNameCache.
    const chats = await api.listChats();
    expect(chats).toEqual([
      { chatId: 'oc_eng', title: '研发群' },
      { chatId: 'oc_ops', title: '告警群' },
    ]);
    expect(await api.listChats()).toEqual(chats);
    expect(requestedUrls.filter((u) => u.includes('/open-apis/im/v1/chats?'))).toHaveLength(1);
    expect(await api.getChatName('oc_eng')).toBe('研发群');

    // Additional message types format cleanly.
    expect(
      extractFeishuReadableMessageText({
        messageType: 'file',
        rawContent: JSON.stringify({ file_name: 'incident.log' }),
      })
    ).toBe('[文件: incident.log]');
    expect(
      extractFeishuReadableMessageText({
        messageType: 'text',
        rawContent: JSON.stringify({ text: 'secret' }),
        deleted: true,
      })
    ).toBe('[deleted message]');
    now += 10 * 60_000;
  });

  it('renders Markdown replies and rich cards as Feishu Card JSON 2.0 with safe fallback and quote round-trip', async () => {
    const sentRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
    let rejectNextInteractiveWithCode: number | null = null;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
        return new Response(
          JSON.stringify({ code: 0, tenant_access_token: 't-rich-card', expire: 7200 }),
          { status: 200 }
        );
      }
      if (url.includes('/open-apis/im/v1/messages')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        sentRequests.push({ url, body });
        if (body.msg_type === 'interactive' && rejectNextInteractiveWithCode !== null) {
          const code = rejectNextInteractiveWithCode;
          rejectNextInteractiveWithCode = null;
          return new Response(JSON.stringify({ code, msg: `simulated error ${code}` }), {
            status: 400,
          });
        }
        return new Response(
          JSON.stringify({ code: 0, data: { message_id: `om_card_${sentRequests.length}` } }),
          { status: 200 }
        );
      }
      return new Response('not found', { status: 404 });
    };

    const api = new FeishuApiClient({
      appId: 'cli_card_test',
      appSecret: 'secret-card',
      fetchImpl,
      now: () => 1_700_000_000_000,
    });

    // 1. Plain short text stays lightweight `msg_type: "text"`.
    expect(hasFeishuMarkdownFormatting('已收到，正在处理 PR #42。')).toBe(false);
    await api.replyMessage({
      messageId: 'om_in_plain',
      text: '已收到，正在处理 PR #42。',
      idempotencyKey: 'plain-1',
    });
    expect(sentRequests[0]?.body.msg_type).toBe('text');

    // 2. Markdown chat reply automatically renders as headerless Card JSON 2.0.
    const mdReply = [
      '## 排查结论',
      '- 根因：`Safari 18` 回调丢失 `state` 参数',
      '- 详情见 [PR #42](https://github.com/acme/app/pull/42)',
      '```ts',
      'export const ok = true;',
      '```',
    ].join('\n');
    expect(hasFeishuMarkdownFormatting(mdReply)).toBe(true);
    await api.replyMessage({
      messageId: 'om_in_md',
      text: mdReply,
      replyInThread: true,
      idempotencyKey: 'md-1',
    });
    expect(sentRequests[1]?.body.msg_type).toBe('interactive');
    expect(sentRequests[1]?.body.reply_in_thread).toBe(true);
    const mdCard = JSON.parse(String(sentRequests[1]?.body.content)) as Record<string, unknown>;
    expect(mdCard.schema).toBe('2.0');
    expect(mdCard.header).toBeUndefined();
    expect((mdCard.config as { summary?: { content?: string } }).summary?.content).toContain(
      '排查结论'
    );
    expect((mdCard.body as { elements: Array<Record<string, unknown>> }).elements).toEqual([
      { tag: 'markdown', content: mdReply },
    ]);

    // 3. Explicit rich card (e.g. GitHub Trigger notification) renders header, links (<=3 buttons + overflow), and footer.
    await api.sendMessage({
      chatId: 'oc_eng_alerts',
      text: 'fallback plain text',
      card: {
        title: 'GitHub · acme/app',
        subtitle: 'CI 构建失败',
        tone: 'danger',
        markdown: '**Workflow `test` failed** on `main`.',
        links: [
          { label: '查看 Run #1', url: 'https://github.com/acme/app/actions/runs/1' },
          { label: '查看 Run #2', url: 'https://github.com/acme/app/actions/runs/2' },
          { label: '查看 Run #3', url: 'https://github.com/acme/app/actions/runs/3' },
          { label: '查看 Run #4', url: 'https://github.com/acme/app/actions/runs/4' },
          { label: 'Bad JS URL', url: 'javascript:alert(1)' },
        ],
        footer: 'Lody Bot · GitHub · 4 条动态',
      },
      idempotencyKey: 'card-trigger-1',
    });
    expect(sentRequests[2]?.body.msg_type).toBe('interactive');
    const triggerCard = JSON.parse(String(sentRequests[2]?.body.content)) as Record<
      string,
      unknown
    >;
    expect(triggerCard.schema).toBe('2.0');
    expect(triggerCard.header).toEqual({
      title: { tag: 'plain_text', content: 'GitHub · acme/app' },
      subtitle: { tag: 'plain_text', content: 'CI 构建失败' },
      template: 'red',
    });
    const elements = (triggerCard.body as { elements: Array<Record<string, unknown>> }).elements;
    expect(elements[0]).toEqual({
      tag: 'markdown',
      content: '**Workflow `test` failed** on `main`.',
    });
    expect(elements[1]).toEqual({ tag: 'hr' });
    expect(elements.filter((el) => el.tag === 'button')).toHaveLength(3);
    expect(elements[2]).toMatchObject({
      tag: 'button',
      type: 'primary',
      behaviors: [{ type: 'open_url', default_url: 'https://github.com/acme/app/actions/runs/1' }],
    });
    expect(elements[5]).toEqual({
      tag: 'markdown',
      text_size: 'notation',
      content: '[查看 Run #4](https://github.com/acme/app/actions/runs/4)',
    });
    expect(elements[6]).toEqual({
      tag: 'markdown',
      text_size: 'notation',
      content: 'Lody Bot · GitHub · 4 条动态',
    });

    // 4. Quoting our own Card JSON 2.0 message back into Lody extracts header + subtitle + markdown cleanly.
    expect(
      extractFeishuReadableMessageText({
        messageType: 'interactive',
        rawContent: JSON.stringify(triggerCard),
      })
    ).toContain('GitHub · acme/app\nCI 构建失败\n**Workflow `test` failed** on `main`.');

    // 5. Recoverable card validation error (e.g. 230099) falls back automatically to plain text with fallback uuid.
    rejectNextInteractiveWithCode = 230099;
    const beforeFallbackCount = sentRequests.length;
    await api.sendMessage({
      chatId: 'oc_eng_alerts',
      text: '**Bold fallback text**',
      idempotencyKey: 'fallback-case',
    });
    expect(sentRequests.slice(beforeFallbackCount).map((r) => r.body.msg_type)).toEqual([
      'interactive',
      'text',
    ]);
    expect(sentRequests[beforeFallbackCount + 1]?.body.uuid).toBe('fallback-case:text');

    // 6. Non-recoverable errors (e.g. 230011 reply target withdrawn) propagate without retrying as text.
    rejectNextInteractiveWithCode = 230011;
    const beforeNonRecoverableCount = sentRequests.length;
    await expect(
      api.replyMessage({
        messageId: 'om_deleted',
        text: '**Should not retry on deleted message**',
        idempotencyKey: 'deleted-case',
      })
    ).rejects.toThrow(/code=230011/);
    expect(sentRequests.slice(beforeNonRecoverableCount)).toHaveLength(1);

    // 7. Code-fence-aware chunking keeps fenced code blocks closed and reopened cleanly across split cards.
    const fenced = `\`\`\`ts\n${'const line = 1234567890;\n'.repeat(20)}\`\`\``;
    const mdChunks = splitFeishuMarkdownChunks(fenced, 140, 400);
    expect(mdChunks.length).toBeGreaterThan(1);
    for (const chunk of mdChunks) {
      expect(chunk.startsWith('```ts\n')).toBe(true);
      expect(chunk.endsWith('\n```')).toBe(true);
    }
    expect(buildFeishuCardJson2Payloads({ markdown: '   ' })).toEqual([]);
  });

  it('renders interactive callback buttons in Card JSON 2.0 and ACKs pbbp2 card.action.trigger with base64 toast + updated card', async () => {
    const built = buildFeishuCardJson2Payloads({
      title: '卡片样式测试',
      tone: 'warning',
      markdown: '请选择下一步操作。',
      buttons: [
        { token: 'act_confirm_1', label: '立即执行', tone: 'primary' },
        { token: 'act_cancel_2', label: '驳回', tone: 'danger' },
        { token: 'act_done_3', label: '已禁用', tone: 'default', disabled: true },
      ],
    });
    expect(built).toHaveLength(1);
    const bodyElements = (built[0]!.payload.body as { elements: Array<Record<string, unknown>> })
      .elements;
    expect(bodyElements).toEqual([
      { tag: 'markdown', content: '请选择下一步操作。' },
      { tag: 'hr' },
      {
        tag: 'button',
        text: { tag: 'plain_text', content: '立即执行' },
        type: 'primary',
        size: 'small',
        width: 'default',
        behaviors: [{ type: 'callback', value: { lodyCardActionToken: 'act_confirm_1' } }],
      },
      {
        tag: 'button',
        text: { tag: 'plain_text', content: '驳回' },
        type: 'danger',
        size: 'small',
        width: 'default',
        behaviors: [{ type: 'callback', value: { lodyCardActionToken: 'act_cancel_2' } }],
      },
      {
        tag: 'button',
        text: { tag: 'plain_text', content: '已禁用' },
        type: 'default',
        size: 'small',
        width: 'default',
        disabled: true,
      },
    ]);

    // End-to-end Feishu plugin WebSocket handling for a `type: "card"` `card.action.trigger` frame.
    const sockets: FakeWsSocket[] = [];
    let resolveConnected!: () => void;
    const connectedReady = new Promise<void>((resolve) => {
      resolveConnected = resolve;
    });
    let resolveAckSent!: () => void;
    const ackSentReady = new Promise<void>((resolve) => {
      resolveAckSent = resolve;
    });
    const plugin = createFeishuConnectorPlugin({
      now: () => 1_700_000_000_000,
      createWebSocket: () => {
        const sock = new FakeWsSocket();
        const origSend = sock.send.bind(sock);
        sock.send = (data, cb) => {
          origSend(data, cb);
          resolveAckSent();
        };
        sockets.push(sock);
        queueMicrotask(() => sock.simulateOpen());
        return sock;
      },
    });
    const receivedInputs: unknown[] = [];
    const handle = await plugin.startConnection!({
      connectionId: 'conn_feishu_cb',
      config: {
        pluginId: 'feishu',
        settings: { appId: 'cli_cb_1', domain: 'feishu' },
        channel: {
          enableDm: true,
          enableGroupAt: true,
          replyToMessage: true,
          accessPolicy: 'owner_only',
          allowedGroupIds: [],
        },
      },
      secrets: { appSecret: 'sec_cb_1' },
      knownRemoteBot: { name: 'Chief', id: 'ou_bot_cb' },
      ctx: {
        workspaceId: 'ws-1',
        machineId: 'm-1',
        userId: 'u-1',
        resolveCredential: async () => null,
        invalidateCredential: () => {},
        listWorkspaceHints: async () => ({ suggestedRepos: [] }),
        fetchImpl: async (input) => {
          const url = String(input);
          if (url === 'https://open.feishu.cn/callback/ws/endpoint') {
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  URL: 'wss://msg-frontier.feishu.cn/ws/v2?device_id=d1&service_id=44',
                  ClientConfig: { PingInterval: 120, ReconnectCount: 1, ReconnectInterval: 15 },
                },
              }),
              { status: 200 }
            );
          }
          return new Response('not found', { status: 404 });
        },
      },
      onStatusChange: (status) => {
        if (status.state === 'connected') resolveConnected();
      },
      onInput: async (input) => {
        receivedInputs.push(input);
        if (input.kind === 'card_action') {
          return {
            toast: { type: 'success', content: '已选择：立即执行' },
            updatedCard: {
              title: '卡片样式测试',
              tone: 'warning',
              markdown: '请选择下一步操作。',
              footer: '✅ 已选择：立即执行',
            },
          };
        }
        return undefined;
      },
    });

    await connectedReady;
    const sock = sockets[0]!;
    const cardEventEnvelope = {
      schema: '2.0',
      header: {
        event_id: 'evt_card_1',
        event_type: 'card.action.trigger',
        create_time: '1700000000123000',
        tenant_key: 't_cb',
      },
      event: {
        operator: { open_id: 'ou_owner_cb', tenant_key: 't_cb' },
        action: { tag: 'button', value: { lodyCardActionToken: 'act_confirm_1' } },
        context: { open_message_id: 'om_card_msg_1', open_chat_id: 'oc_dm_1' },
      },
    };
    expect(
      parseFeishuCardActionEvent({
        connectionId: 'conn_feishu_cb',
        envelope: cardEventEnvelope,
      })
    ).toEqual({
      pluginId: 'feishu',
      connectionId: 'conn_feishu_cb',
      eventId: 'evt_card_1',
      tenantKey: 't_cb',
      operatorId: 'ou_owner_cb',
      messageId: 'om_card_msg_1',
      chatId: 'oc_dm_1',
      actionToken: 'act_confirm_1',
      occurredAt: 1700000000123,
    });

    sock.emit(
      'message',
      encodePbbp2Frame({
        seqId: 9n,
        logId: 99n,
        service: 44,
        method: Pbbp2FrameType.data,
        headers: [
          { key: Pbbp2HeaderKey.type, value: Pbbp2MessageType.card },
          { key: Pbbp2HeaderKey.message_id, value: 'mid_card_1' },
          { key: Pbbp2HeaderKey.sum, value: '1' },
          { key: Pbbp2HeaderKey.seq, value: '0' },
        ],
        payload: new TextEncoder().encode(JSON.stringify(cardEventEnvelope)),
      })
    );
    await ackSentReady;

    expect(receivedInputs).toHaveLength(1);
    expect(sock.sentFrames).toHaveLength(1);
    const ackFrame = decodePbbp2Frame(sock.sentFrames[0]!);
    const ackJson = JSON.parse(new TextDecoder().decode(ackFrame.payload)) as {
      code: number;
      data?: string;
    };
    expect(ackJson.code).toBe(200);
    expect(typeof ackJson.data).toBe('string');
    const decodedResp = JSON.parse(Buffer.from(ackJson.data!, 'base64').toString('utf8')) as {
      toast?: { type: string; content: string };
      card?: { type: string; data: { schema: string; body: { elements: unknown[] } } };
    };
    expect(decodedResp.toast).toEqual({ type: 'success', content: '已选择：立即执行' });
    expect(decodedResp.card?.type).toBe('raw');
    expect(decodedResp.card?.data.schema).toBe('2.0');
    expect(decodedResp.card?.data.body.elements).toContainEqual({
      tag: 'markdown',
      text_size: 'notation',
      content: '✅ 已选择：立即执行',
    });

    await handle.dispose();
  });

  it('aborts in-flight pullEndpoint and handshake on close without emitting post-close status or sending late ACKs across reconnect', async () => {
    vi.useFakeTimers();
    try {
      // 1. close() during pullEndpoint() aborts the fetch signal, resolves start(), and suppresses post-close status updates.
      let endpointSignal: AbortSignal | undefined;
      let resolveEndpointStarted!: () => void;
      const endpointStarted = new Promise<void>((resolve) => {
        resolveEndpointStarted = resolve;
      });
      const pullStatuses: string[] = [];
      const pullClient = new FeishuWsClient({
        connectionId: 'conn_abort_pull',
        appId: 'cli_abort_1',
        appSecret: 'sec_abort_1',
        fetchImpl: (_input, init) => {
          endpointSignal = init?.signal ?? undefined;
          resolveEndpointStarted();
          return new Promise<Response>(() => {});
        },
        onEvent: () => {},
        onStatusChange: (status) => {
          pullStatuses.push(status.state);
        },
      });
      const pullStart = pullClient.start();
      await endpointStarted;
      expect(endpointSignal?.aborted).toBe(false);
      const firstClose = pullClient.close();
      expect(pullClient.close()).toBe(firstClose);
      expect(pullClient.getRuntimeStatus().state).toBe('disconnected');
      await firstClose;
      await pullStart;
      expect(endpointSignal?.aborted).toBe(true);
      const pullStatusCountAfterClose = pullStatuses.length;
      await pullClient.start();
      expect(pullStatuses).toHaveLength(pullStatusCountAfterClose);

      // 2. close() during WS handshake terminates the pending socket and ignores stale socket events.
      const endpointResponse = () =>
        new Response(
          JSON.stringify({
            code: 0,
            msg: 'ok',
            data: {
              URL: 'wss://msg-frontier.feishu.cn/ws/v2?service_id=7',
              ClientConfig: {
                PingInterval: 120,
                ReconnectCount: 2,
                ReconnectInterval: 15,
                ReconnectNonce: 0,
              },
            },
          }),
          { status: 200 }
        );
      let pendingSocket: FakeWsSocket | undefined;
      let resolveSocketCreated!: () => void;
      const socketCreated = new Promise<void>((resolve) => {
        resolveSocketCreated = resolve;
      });
      const handshakeStatuses: string[] = [];
      const handshakeClient = new FeishuWsClient({
        connectionId: 'conn_abort_hs',
        appId: 'cli_abort_2',
        appSecret: 'sec_abort_2',
        fetchImpl: async () => endpointResponse(),
        createWebSocket: () => {
          pendingSocket = new FakeWsSocket();
          resolveSocketCreated();
          return pendingSocket;
        },
        onEvent: () => {},
        onStatusChange: (status) => {
          handshakeStatuses.push(status.state);
        },
      });
      const hsStart = handshakeClient.start();
      await socketCreated;
      await handshakeClient.close();
      await hsStart;
      expect(pendingSocket?.terminated).toBe(true);
      const hsStatusCountAfterClose = handshakeStatuses.length;
      pendingSocket?.emit('open');
      pendingSocket?.emit('error', new Error('late abort error'));
      pendingSocket?.emit('close', 1006, Buffer.alloc(0));
      expect(handshakeStatuses).toHaveLength(hsStatusCountAfterClose);

      // 3. A slow onEvent from socket 1 never sends a late ACK onto reconnected socket 2.
      const sockets: FakeWsSocket[] = [];
      let resolveSecondConnected!: () => void;
      const secondConnected = new Promise<void>((resolve) => {
        resolveSecondConnected = resolve;
      });
      let connectCount = 0;
      let resolveEventStarted!: () => void;
      const eventStarted = new Promise<void>((resolve) => {
        resolveEventStarted = resolve;
      });
      let releaseFirstEvent!: () => void;
      const firstEventGate = new Promise<void>((resolve) => {
        releaseFirstEvent = resolve;
      });
      const reconnectClient = new FeishuWsClient({
        connectionId: 'conn_late_ack',
        appId: 'cli_ack_1',
        appSecret: 'sec_ack_1',
        fetchImpl: async () => endpointResponse(),
        createWebSocket: () => {
          const sock = new FakeWsSocket();
          sockets.push(sock);
          queueMicrotask(() => sock.simulateOpen());
          return sock;
        },
        onStatusChange: (status) => {
          if (status.state === 'connected') {
            connectCount += 1;
            if (connectCount === 2) resolveSecondConnected();
          }
        },
        onEvent: async () => {
          resolveEventStarted();
          await firstEventGate;
        },
      });
      await reconnectClient.start();
      expect(sockets).toHaveLength(1);
      sockets[0]!.simulateMessage(
        encodePbbp2Frame({
          seqId: 42n,
          logId: 1n,
          service: 7,
          method: Pbbp2FrameType.data,
          headers: [
            { key: Pbbp2HeaderKey.type, value: Pbbp2MessageType.event },
            { key: Pbbp2HeaderKey.message_id, value: 'ws_late_ack_1' },
            { key: Pbbp2HeaderKey.sum, value: '1' },
            { key: Pbbp2HeaderKey.seq, value: '0' },
          ],
          payload: new TextEncoder().encode(JSON.stringify({ header: { event_id: 'evt_late' } })),
        })
      );
      await eventStarted;

      // Drop socket 1 while onEvent is still pending, then advance past the 1s reconnect delay.
      sockets[0]!.emit('close', 1006, Buffer.alloc(0));
      await vi.advanceTimersByTimeAsync(1_000);
      await secondConnected;
      expect(sockets).toHaveLength(2);
      expect(sockets[0]!.terminated).toBe(true);

      // Resolving socket 1's in-flight handler must not emit an ACK on either socket.
      releaseFirstEvent();
      await Promise.resolve();
      await Promise.resolve();
      expect(sockets[0]!.sentFrames).toHaveLength(0);
      expect(sockets[1]!.sentFrames).toHaveLength(0);

      await reconnectClient.close();
      expect(sockets[1]!.terminated).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
