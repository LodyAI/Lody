import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { BotConnectionConfig } from '@lody/shared';
import { FeishuApiClient } from './feishu-api';
import {
  buildFeishuCardJson2Payloads,
  extractFeishuMessageImages,
  extractFeishuReadableMessageText,
  hasFeishuMarkdownFormatting,
  sniffAllowedSessionImage,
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
import { ConnectorMediaError, type ConnectorHostContext } from './types';

const DEFAULT_NOW = 1_700_000_000_000;
const DEFAULT_APP_ID = 'cli_a1b2c3d4e5f60001';
const WS_ENDPOINT_URL = 'https://open.feishu.cn/callback/ws/endpoint';

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

function createDeferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeFeishuConfig(
  overrides: {
    appId?: string;
    domain?: 'feishu' | 'lark';
    channel?: Partial<NonNullable<BotConnectionConfig['channel']>>;
  } = {}
): BotConnectionConfig {
  return {
    pluginId: 'feishu',
    settings: {
      domain: overrides.domain ?? 'feishu',
      appId: overrides.appId ?? DEFAULT_APP_ID,
    },
    channel: {
      enableDm: true,
      enableGroupAt: false,
      replyToMessage: true,
      accessPolicy: 'owner_only',
      allowedGroupIds: [],
      ...overrides.channel,
    },
  };
}

function makePluginCtx(fetchImpl: typeof fetch): ConnectorHostContext {
  return {
    workspaceId: 'ws-1',
    machineId: 'm-1',
    userId: 'u-1',
    resolveCredential: async () => null,
    invalidateCredential: () => {},
    listWorkspaceHints: async () => ({ suggestedRepos: [] }),
    fetchImpl,
  };
}

interface RecordedApiRequest {
  url: string;
  body: Record<string, unknown>;
}

function makeApiFetch(
  options: {
    wsEndpoint?: { url: string; clientConfig?: Record<string, number> };
    tokenPrefix?: string;
    staticToken?: string;
    onMessage?: (body: Record<string, unknown>, url: string) => Response | undefined;
    handle?: (url: string, init?: RequestInit) => Response | undefined;
    fallbackStatus?: number;
  } = {}
) {
  let tokenCalls = 0;
  const requestedUrls: string[] = [];
  const sentRequests: RecordedApiRequest[] = [];

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    requestedUrls.push(url);

    if (options.wsEndpoint && url === WS_ENDPOINT_URL) {
      return jsonResponse({
        code: 0,
        msg: 'ok',
        data: {
          URL: options.wsEndpoint.url,
          ...(options.wsEndpoint.clientConfig
            ? { ClientConfig: options.wsEndpoint.clientConfig }
            : {}),
        },
      });
    }

    if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
      tokenCalls += 1;
      const token = options.staticToken ?? `${options.tokenPrefix ?? 't-token'}-${tokenCalls}`;
      return jsonResponse({ code: 0, msg: 'ok', tenant_access_token: token, expire: 7200 });
    }

    const custom = options.handle?.(url, init);
    if (custom) return custom;

    if (url.includes('/reactions')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      sentRequests.push({ url, body });
      return jsonResponse({ code: 0, data: { reaction_id: `rx_${sentRequests.length}` } });
    }

    if (url.includes('/open-apis/im/v1/messages')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      sentRequests.push({ url, body });
      const override = options.onMessage?.(body, url);
      if (override) return override;
      return jsonResponse({ code: 0, data: { message_id: `om_out_${sentRequests.length}` } });
    }

    return new Response(options.fallbackStatus === 500 ? 'unexpected' : 'not found', {
      status: options.fallbackStatus ?? 404,
    });
  };

  return {
    fetchImpl,
    requestedUrls,
    sentRequests,
    getTokenCalls: () => tokenCalls,
  };
}

function makeApiClient(
  fetchImpl: typeof fetch,
  overrides: { appId?: string; appSecret?: string; domain?: 'feishu' | 'lark' } = {}
) {
  return new FeishuApiClient({
    appId: overrides.appId ?? DEFAULT_APP_ID,
    appSecret: overrides.appSecret ?? 'secret-xyz',
    ...(overrides.domain ? { domain: overrides.domain } : {}),
    fetchImpl,
    now: () => DEFAULT_NOW,
  });
}

function encodeDataFrame(args: {
  seqId: bigint;
  logId: bigint;
  service: number;
  type: string;
  messageId: string;
  payload: unknown;
}) {
  return encodePbbp2Frame({
    seqId: args.seqId,
    logId: args.logId,
    service: args.service,
    method: Pbbp2FrameType.data,
    headers: [
      { key: Pbbp2HeaderKey.type, value: args.type },
      { key: Pbbp2HeaderKey.message_id, value: args.messageId },
      { key: Pbbp2HeaderKey.sum, value: '1' },
      { key: Pbbp2HeaderKey.seq, value: '0' },
    ],
    payload: new TextEncoder().encode(JSON.stringify(args.payload)),
  });
}

class FakeWsSocket extends EventEmitter implements FeishuWsSocketLike {
  readyState = 0;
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
    this.readyState = 1;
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

    const decoded = decodePbbp2Frame(encodePbbp2Frame(original));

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
    const cache = new FeishuFragmentCache({ now: () => 1_000, ttlMs: 10_000 });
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
    let botInfoCalls = 0;
    const mock = makeApiFetch({
      handle(url) {
        if (!url.endsWith('/open-apis/bot/v3/info')) return undefined;
        botInfoCalls += 1;
        if (botInfoCalls === 1) return jsonResponse({ code: 99991663, msg: 'token expired' });
        return jsonResponse({ code: 0, bot: { app_name: 'Chief', open_id: 'ou_bot_chief_1' } });
      },
    });
    const api = makeApiClient(mock.fetchImpl, { domain: 'feishu' });

    expect(await api.getBotInfo()).toEqual({ appName: 'Chief', openId: 'ou_bot_chief_1' });
    expect(mock.getTokenCalls()).toBe(2);

    const replyRes = await api.replyMessage({
      messageId: 'om_in_1',
      text: '已收到，正在处理 PR #42。',
      idempotencyKey: 'out:conn-1:assistant:t1',
    });
    expect(replyRes.messageId).toBe('om_out_1');
    expect(mock.getTokenCalls()).toBe(2);
    expect(mock.sentRequests[0]?.url).toContain('/open-apis/im/v1/messages/om_in_1/reply');

    const reactRes = await api.addReaction({ messageId: 'om_in_1', emoji: 'OnIt' });
    expect(reactRes.reactionId).toBe('rx_2');
    expect(mock.sentRequests[1]).toEqual({
      url: 'https://open.feishu.cn/open-apis/im/v1/messages/om_in_1/reactions',
      body: { reaction_type: { emoji_type: 'OnIt' } },
    });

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
    const ackSentReady = createDeferred<void>();
    const { fetchImpl } = makeApiFetch({
      wsEndpoint: {
        url: 'wss://msg-frontier.feishu.cn/ws/v2?device_id=dev1&service_id=33',
        clientConfig: {
          PingInterval: 120,
          ReconnectCount: -1,
          ReconnectInterval: 15,
          ReconnectNonce: 5,
        },
      },
    });

    const client = new FeishuWsClient({
      connectionId: 'conn_feishu_1',
      appId: DEFAULT_APP_ID,
      appSecret: 'secret-123',
      fetchImpl,
      createWebSocket: () => {
        const sock = new FakeWsSocket();
        const origSend = sock.send.bind(sock);
        sock.send = (data, cb) => {
          origSend(data, cb);
          ackSentReady.resolve();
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
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_1' } },
        message: {
          message_id: 'om_100',
          chat_id: 'oc_dm_1',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: '帮我查一下 PR #42' }),
        },
      },
    };

    sockets[0]!.simulateMessage(
      encodeDataFrame({
        seqId: 7n,
        logId: 99n,
        service: 33,
        type: Pbbp2MessageType.event,
        messageId: 'ws_msg_1',
        payload: sampleEvent,
      })
    );
    await ackSentReady.promise;

    expect(receivedEvents).toHaveLength(1);
    expect(sockets[0]!.sentFrames).toHaveLength(1);
    const ackFrame = decodePbbp2Frame(sockets[0]!.sentFrames[0]!);
    expect(ackFrame.seqId).toBe(7n);
    expect(ackFrame.headers.some((h) => h.key === Pbbp2HeaderKey.biz_rt)).toBe(true);
    expect(JSON.parse(new TextDecoder().decode(ackFrame.payload))).toEqual({ code: 200 });

    const config = makeFeishuConfig();
    expect(
      parseFeishuInboundMessage({
        connectionId: 'conn_feishu_1',
        config,
        remoteBotOpenId: 'ou_bot_self',
        envelope: receivedEvents[0]!,
      })
    ).toMatchObject({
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

    expect(
      parseFeishuInboundMessage({
        connectionId: 'conn_feishu_1',
        config,
        remoteBotOpenId: 'ou_owner_1',
        envelope: receivedEvents[0]!,
      })
    ).toBeNull();

    const closeDone = client.close();
    expect(client.getRuntimeStatus().state).toBe('disconnected');
    await closeDone;
  });

  it('skips redundant blocking bot/v3/info calls in startConnection when knownRemoteBot is provided', async () => {
    const mock = makeApiFetch({
      wsEndpoint: { url: 'wss://msg-frontier.feishu.cn/ws/v2?service_id=1' },
      fallbackStatus: 500,
    });

    const plugin = createFeishuConnectorPlugin({
      createWebSocket: () => {
        const sock = new FakeWsSocket();
        queueMicrotask(() => sock.simulateOpen());
        return sock;
      },
    });
    const handle = await plugin.startConnection!({
      connectionId: 'conn_fast',
      config: makeFeishuConfig(),
      secrets: { appSecret: 'sec_fast' },
      knownRemoteBot: { name: 'Lody', id: 'ou_bot_lody' },
      ctx: makePluginCtx(mock.fetchImpl),
      onInput: async () => {},
    });

    expect(handle.remoteBotName).toBe('Lody');
    expect(handle.remoteBotId).toBe('ou_bot_lody');
    expect(mock.requestedUrls.some((u) => u.includes('/bot/v3/info'))).toBe(false);
    expect(mock.requestedUrls.some((u) => u.includes('/tenant_access_token/'))).toBe(false);
    await handle.dispose();
  });

  it('maps every @mention in the same group to one shared group conversation key and separates distinct groups', () => {
    const groupConfig = makeFeishuConfig({ channel: { enableGroupAt: true } });

    const baseEvent = (overrides: Record<string, unknown>) => ({
      schema: '2.0',
      header: {
        event_id: 'evt_grp_1',
        event_type: 'im.message.receive_v1',
        tenant_key: 'tenant_1',
        create_time: '1700000002000',
      },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_admin_1' } },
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

    expect(
      parseFeishuInboundMessage({
        connectionId: 'conn_1',
        config: groupConfig,
        remoteBotOpenId: 'ou_bot_self',
        envelope: baseEvent({}),
      })
    ).toMatchObject({
      text: '帮我查一下发布进度',
      mentionedBot: true,
      ref: {
        chatType: 'group',
        chatId: 'oc_group_eng',
        conversationKey: 'group:tenant_1:oc_group_eng',
      },
    });

    expect(
      parseFeishuInboundMessage({
        connectionId: 'conn_1',
        config: groupConfig,
        remoteBotOpenId: 'ou_bot_self',
        envelope: baseEvent({
          message_id: 'om_grp_2',
          content: JSON.stringify({ text: '@_user_1 再顺便查一下昨天的 PR' }),
        }),
      })?.ref.conversationKey
    ).toBe('group:tenant_1:oc_group_eng');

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

    expect(
      parseFeishuInboundMessage({
        connectionId: 'conn_1',
        config: groupConfig,
        remoteBotOpenId: 'ou_bot_self',
        envelope: baseEvent({ message_id: 'om_other_1', chat_id: 'oc_group_product' }),
      })?.ref.conversationKey
    ).toBe('group:tenant_1:oc_group_product');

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
        envelope: baseEvent({ mentions: [{ key: '@_all', name: '所有人' }] }),
      })
    ).toBeNull();

    expect(
      parseFeishuInboundMessage({
        connectionId: 'conn_1',
        config: makeFeishuConfig({ channel: { enableGroupAt: false } }),
        remoteBotOpenId: 'ou_bot_self',
        envelope: baseEvent({}),
      })
    ).toBeNull();
  });

  it('fetches and formats quoted Feishu messages across text, post, file, recalled, and missing-scope responses', async () => {
    const mock = makeApiFetch({
      staticToken: 'tok_quote',
      handle(url) {
        if (url.includes('/open-apis/im/v1/messages/om_quoted_text?user_id_type=open_id')) {
          return jsonResponse({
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
          });
        }
        if (url.includes('/open-apis/im/v1/messages/om_quoted_post?user_id_type=open_id')) {
          return jsonResponse({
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
                            { tag: 'at', user_name: 'Owner' },
                            { tag: 'text', text: ' 确认一下' },
                          ],
                        ],
                      },
                    }),
                  },
                },
              ],
            },
          });
        }
        if (url.includes('/open-apis/im/v1/messages/om_quoted_denied?user_id_type=open_id')) {
          return jsonResponse(
            { code: 99991672, msg: 'Access denied: missing im:message:readonly' },
            403
          );
        }
        if (url.endsWith('/open-apis/im/v1/chats?page_size=50')) {
          return jsonResponse({
            code: 0,
            data: {
              items: [
                { chat_id: 'oc_eng', name: '研发群' },
                { chat_id: 'oc_ops', name: '告警群' },
              ],
            },
          });
        }
        return undefined;
      },
    });
    const api = makeApiClient(mock.fetchImpl, { appId: 'cli_quote_test', appSecret: 'secret' });

    const quotedText = await api.getMessage('om_quoted_text');
    expect(quotedText).toEqual({
      messageId: 'om_quoted_text',
      messageType: 'text',
      text: '@Bob 线上报 502 了',
      senderId: 'ou_alice',
      senderType: 'user',
      createdAt: 1700000000123,
    });
    expect(await api.getMessage('om_quoted_text')).toEqual(quotedText);
    expect(mock.requestedUrls.filter((u) => u.includes('om_quoted_text'))).toHaveLength(1);

    expect((await api.getMessage('om_quoted_post'))?.text).toBe(
      '发布清单\n文档见 Spec (https://example.com/spec)\n@Owner 确认一下'
    );

    expect(await api.getMessage('om_quoted_denied')).toBeUndefined();
    expect(await api.getMessage('om_quoted_denied')).toBeUndefined();
    expect(mock.requestedUrls.filter((u) => u.includes('om_quoted_denied'))).toHaveLength(2);

    const chats = await api.listChats();
    expect(chats).toEqual([
      { chatId: 'oc_eng', title: '研发群' },
      { chatId: 'oc_ops', title: '告警群' },
    ]);
    expect(await api.listChats()).toEqual(chats);
    expect(mock.requestedUrls.filter((u) => u.includes('/open-apis/im/v1/chats?'))).toHaveLength(1);
    expect(await api.getChatName('oc_eng')).toBe('研发群');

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
  });

  it('renders Markdown replies and rich cards as Feishu Card JSON 2.0 with safe fallback and quote round-trip', async () => {
    let rejectNextInteractiveWithCode: number | null = null;
    const mock = makeApiFetch({
      staticToken: 't-rich-card',
      onMessage(body) {
        if (body.msg_type === 'interactive' && rejectNextInteractiveWithCode !== null) {
          const code = rejectNextInteractiveWithCode;
          rejectNextInteractiveWithCode = null;
          return jsonResponse({ code, msg: `simulated error ${code}` }, 400);
        }
        return undefined;
      },
    });
    const api = makeApiClient(mock.fetchImpl, { appId: 'cli_card_test', appSecret: 'secret-card' });

    expect(hasFeishuMarkdownFormatting('已收到，正在处理 PR #42。')).toBe(false);
    await api.replyMessage({
      messageId: 'om_in_plain',
      text: '已收到，正在处理 PR #42。',
      idempotencyKey: 'plain-1',
    });
    expect(mock.sentRequests[0]?.body.msg_type).toBe('text');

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
    expect(mock.sentRequests[1]?.body.msg_type).toBe('interactive');
    expect(mock.sentRequests[1]?.body.reply_in_thread).toBe(true);
    const mdCard = JSON.parse(String(mock.sentRequests[1]?.body.content)) as Record<
      string,
      unknown
    >;
    expect(mdCard.schema).toBe('2.0');
    expect(mdCard.header).toBeUndefined();
    expect((mdCard.config as { summary?: { content?: string } }).summary?.content).toContain(
      '排查结论'
    );
    expect((mdCard.body as { elements: Array<Record<string, unknown>> }).elements).toEqual([
      { tag: 'markdown', content: mdReply },
    ]);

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
    expect(mock.sentRequests[2]?.body.msg_type).toBe('interactive');
    const triggerCard = JSON.parse(String(mock.sentRequests[2]?.body.content)) as Record<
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

    expect(
      extractFeishuReadableMessageText({
        messageType: 'interactive',
        rawContent: JSON.stringify(triggerCard),
      })
    ).toContain('GitHub · acme/app\nCI 构建失败\n**Workflow `test` failed** on `main`.');

    rejectNextInteractiveWithCode = 230099;
    const beforeFallbackCount = mock.sentRequests.length;
    await api.sendMessage({
      chatId: 'oc_eng_alerts',
      text: '**Bold fallback text**',
      idempotencyKey: 'fallback-case',
    });
    expect(mock.sentRequests.slice(beforeFallbackCount).map((r) => r.body.msg_type)).toEqual([
      'interactive',
      'text',
    ]);
    expect(mock.sentRequests[beforeFallbackCount + 1]?.body.uuid).toBe('fallback-case:text');

    rejectNextInteractiveWithCode = 230011;
    const beforeNonRecoverableCount = mock.sentRequests.length;
    await expect(
      api.replyMessage({
        messageId: 'om_deleted',
        text: '**Should not retry on deleted message**',
        idempotencyKey: 'deleted-case',
      })
    ).rejects.toThrow(/code=230011/);
    expect(mock.sentRequests.slice(beforeNonRecoverableCount)).toHaveLength(1);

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
    expect(
      (built[0]!.payload.body as { elements: Array<Record<string, unknown>> }).elements
    ).toEqual([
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

    const sockets: FakeWsSocket[] = [];
    const connectedReady = createDeferred<void>();
    const ackSentReady = createDeferred<void>();
    const { fetchImpl } = makeApiFetch({
      wsEndpoint: {
        url: 'wss://msg-frontier.feishu.cn/ws/v2?device_id=d1&service_id=44',
        clientConfig: { PingInterval: 120, ReconnectCount: 1, ReconnectInterval: 15 },
      },
    });
    const plugin = createFeishuConnectorPlugin({
      now: () => DEFAULT_NOW,
      createWebSocket: () => {
        const sock = new FakeWsSocket();
        const origSend = sock.send.bind(sock);
        sock.send = (data, cb) => {
          origSend(data, cb);
          ackSentReady.resolve();
        };
        sockets.push(sock);
        queueMicrotask(() => sock.simulateOpen());
        return sock;
      },
    });
    const receivedInputs: unknown[] = [];
    const handle = await plugin.startConnection!({
      connectionId: 'conn_feishu_cb',
      config: makeFeishuConfig({ appId: 'cli_cb_1', channel: { enableGroupAt: true } }),
      secrets: { appSecret: 'sec_cb_1' },
      knownRemoteBot: { name: 'Chief', id: 'ou_bot_cb' },
      ctx: makePluginCtx(fetchImpl),
      onStatusChange: (status) => {
        if (status.state === 'connected') connectedReady.resolve();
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

    await connectedReady.promise;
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
      parseFeishuCardActionEvent({ connectionId: 'conn_feishu_cb', envelope: cardEventEnvelope })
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

    sock.simulateMessage(
      encodeDataFrame({
        seqId: 9n,
        logId: 99n,
        service: 44,
        type: Pbbp2MessageType.card,
        messageId: 'mid_card_1',
        payload: cardEventEnvelope,
      })
    );
    await ackSentReady.promise;

    expect(receivedInputs).toHaveLength(1);
    expect(sock.sentFrames).toHaveLength(1);
    const ackJson = JSON.parse(
      new TextDecoder().decode(decodePbbp2Frame(sock.sentFrames[0]!).payload)
    ) as { code: number; data?: string };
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
      let endpointSignal: AbortSignal | undefined;
      const endpointStarted = createDeferred<void>();
      const pullStatuses: string[] = [];
      const pullClient = new FeishuWsClient({
        connectionId: 'conn_abort_pull',
        appId: 'cli_abort_1',
        appSecret: 'sec_abort_1',
        fetchImpl: (_input, init) => {
          endpointSignal = init?.signal ?? undefined;
          endpointStarted.resolve();
          return new Promise<Response>(() => {});
        },
        onEvent: () => {},
        onStatusChange: (status) => {
          pullStatuses.push(status.state);
        },
      });
      const pullStart = pullClient.start();
      await endpointStarted.promise;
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

      const { fetchImpl: wsEndpointFetch } = makeApiFetch({
        wsEndpoint: {
          url: 'wss://msg-frontier.feishu.cn/ws/v2?service_id=7',
          clientConfig: {
            PingInterval: 120,
            ReconnectCount: 2,
            ReconnectInterval: 15,
            ReconnectNonce: 0,
          },
        },
      });
      let pendingSocket: FakeWsSocket | undefined;
      const socketCreated = createDeferred<void>();
      const handshakeStatuses: string[] = [];
      const handshakeClient = new FeishuWsClient({
        connectionId: 'conn_abort_hs',
        appId: 'cli_abort_2',
        appSecret: 'sec_abort_2',
        fetchImpl: wsEndpointFetch,
        createWebSocket: () => {
          pendingSocket = new FakeWsSocket();
          socketCreated.resolve();
          return pendingSocket;
        },
        onEvent: () => {},
        onStatusChange: (status) => {
          handshakeStatuses.push(status.state);
        },
      });
      const hsStart = handshakeClient.start();
      await socketCreated.promise;
      await handshakeClient.close();
      await hsStart;
      expect(pendingSocket?.terminated).toBe(true);
      const hsStatusCountAfterClose = handshakeStatuses.length;
      pendingSocket?.emit('open');
      pendingSocket?.emit('error', new Error('late abort error'));
      pendingSocket?.emit('close', 1006, Buffer.alloc(0));
      expect(handshakeStatuses).toHaveLength(hsStatusCountAfterClose);

      const sockets: FakeWsSocket[] = [];
      const secondConnected = createDeferred<void>();
      let connectCount = 0;
      const eventStarted = createDeferred<void>();
      const firstEventGate = createDeferred<void>();
      const reconnectClient = new FeishuWsClient({
        connectionId: 'conn_late_ack',
        appId: 'cli_ack_1',
        appSecret: 'sec_ack_1',
        fetchImpl: wsEndpointFetch,
        createWebSocket: () => {
          const sock = new FakeWsSocket();
          sockets.push(sock);
          queueMicrotask(() => sock.simulateOpen());
          return sock;
        },
        onStatusChange: (status) => {
          if (status.state === 'connected') {
            connectCount += 1;
            if (connectCount === 2) secondConnected.resolve();
          }
        },
        onEvent: async () => {
          eventStarted.resolve();
          await firstEventGate.promise;
        },
      });
      await reconnectClient.start();
      expect(sockets).toHaveLength(1);
      sockets[0]!.simulateMessage(
        encodeDataFrame({
          seqId: 42n,
          logId: 1n,
          service: 7,
          type: Pbbp2MessageType.event,
          messageId: 'ws_late_ack_1',
          payload: { header: { event_id: 'evt_late' } },
        })
      );
      await eventStarted.promise;

      sockets[0]!.emit('close', 1006, Buffer.alloc(0));
      await vi.advanceTimersByTimeAsync(1_000);
      await secondConnected.promise;
      expect(sockets).toHaveLength(2);
      expect(sockets[0]!.terminated).toBe(true);

      firstEventGate.resolve();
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

  it('parses inbound pure image and rich-text post messages with images and strips bot mentions', () => {
    const dmConfig = makeFeishuConfig({ channel: { enableDm: true, enableGroupAt: true } });

    const pureImage = parseFeishuInboundMessage({
      connectionId: 'conn_img',
      config: dmConfig,
      remoteBotOpenId: 'ou_bot',
      envelope: {
        header: { event_id: 'evt_img_1', event_type: 'im.message.receive_v1', tenant_key: 't1' },
        event: {
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_user_1' } },
          message: {
            message_id: 'om_img_1',
            chat_id: 'oc_dm_1',
            chat_type: 'p2p',
            message_type: 'image',
            content: JSON.stringify({ image_key: 'img_v3_pure_1' }),
          },
        },
      },
      now: () => DEFAULT_NOW,
    });
    expect(pureImage).toMatchObject({
      messageType: 'image',
      text: '',
      images: [{ imageKey: 'img_v3_pure_1', messageId: 'om_img_1' }],
    });

    const groupPost = parseFeishuInboundMessage({
      connectionId: 'conn_img',
      config: dmConfig,
      remoteBotOpenId: 'ou_bot',
      envelope: {
        header: { event_id: 'evt_post_1', event_type: 'im.message.receive_v1', tenant_key: 't1' },
        event: {
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_user_1' } },
          message: {
            message_id: 'om_post_1',
            chat_id: 'oc_group_1',
            chat_type: 'group',
            message_type: 'post',
            mentions: [
              { key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Lody' },
              { key: '@_user_2', id: { open_id: 'ou_alice' }, name: 'Alice' },
            ],
            content: JSON.stringify({
              title: '报错截图',
              content: [
                [
                  { tag: 'at', user_id: 'ou_bot', user_name: 'Lody' },
                  { tag: 'text', text: ' 看看 ' },
                  { tag: 'at', user_id: 'ou_alice', user_name: 'Alice' },
                  { tag: 'text', text: ' 发的这两张图' },
                ],
                [
                  { tag: 'img', image_key: 'img_v3_a' },
                  { tag: 'img', image_key: 'img_v3_b' },
                  { tag: 'img', image_key: 'img_v3_a' },
                ],
              ],
            }),
          },
        },
      },
      now: () => DEFAULT_NOW,
    });
    expect(groupPost).toMatchObject({
      messageType: 'post',
      mentionedBot: true,
      text: '报错截图\n看看 @Alice 发的这两张图',
      images: [
        { imageKey: 'img_v3_a', messageId: 'om_post_1' },
        { imageKey: 'img_v3_b', messageId: 'om_post_1' },
      ],
    });

    // Locale-wrapped post payload (as returned by Feishu getMessage API)
    const localeImages = extractFeishuMessageImages({
      messageId: 'om_quoted_post',
      messageType: 'post',
      rawContent: JSON.stringify({
        zh_cn: {
          title: '发布检查',
          content: [[{ tag: 'img', image_key: 'img_v3_locale' }]],
        },
      }),
    });
    expect(localeImages).toEqual([{ imageKey: 'img_v3_locale', messageId: 'om_quoted_post' }]);
  });

  it('sniffs PNG/JPEG/WebP/GIF magic bytes and rejects unsupported binary payloads', () => {
    const png = Buffer.from(
      '89504e470d0a1a0a0000000d4948445200000010000000080806000000000000',
      'hex'
    );
    expect(sniffAllowedSessionImage(png)).toEqual({
      mimeType: 'image/png',
      width: 16,
      height: 8,
    });

    const gif = Buffer.from([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x20, 0x00, 0x10, 0x00, 0x00, 0x00,
    ]);
    expect(sniffAllowedSessionImage(gif)).toEqual({
      mimeType: 'image/gif',
      width: 32,
      height: 16,
    });

    const jpeg = Buffer.from([
      0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x30, 0x00, 0x40, 0x03,
    ]);
    expect(sniffAllowedSessionImage(jpeg)).toEqual({
      mimeType: 'image/jpeg',
      width: 64,
      height: 48,
    });

    const bmp = Buffer.from([0x42, 0x4d, 0x00, 0x00, 0x00, 0x00]);
    expect(sniffAllowedSessionImage(bmp)).toBeNull();
  });

  it('downloads message images with token refresh, size cap, format check, and permission classification', async () => {
    const png = Buffer.from(
      '89504e470d0a1a0a0000000d4948445200000004000000020806000000000000',
      'hex'
    );
    let resourceAttempt = 0;
    const { fetchImpl } = makeApiFetch({
      handle: (url) => {
        if (url.includes('/resources/img_ok?type=image')) {
          resourceAttempt += 1;
          if (resourceAttempt === 1) {
            return new Response(JSON.stringify({ code: 99991663, msg: 'token expired' }), {
              status: 401,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(png, {
            status: 200,
            headers: {
              'content-type': 'application/octet-stream',
              'content-disposition': 'attachment; filename="shot.png"',
            },
          });
        }
        if (url.includes('/resources/img_denied?type=image')) {
          return new Response(
            JSON.stringify({ code: 99991672, msg: 'no permission im:resource' }),
            {
              status: 403,
              headers: { 'content-type': 'application/json' },
            }
          );
        }
        if (url.includes('/resources/img_big?type=image')) {
          return new Response(Buffer.alloc(1024), {
            status: 200,
            headers: { 'content-type': 'image/png', 'content-length': '1024' },
          });
        }
        if (url.includes('/resources/img_bad?type=image')) {
          return new Response(Buffer.from('not-an-image'), {
            status: 200,
            headers: { 'content-type': 'application/octet-stream' },
          });
        }
        if (url.includes('/open-apis/im/v1/messages/om_quoted_img?user_id_type=open_id')) {
          return jsonResponse({
            code: 0,
            data: {
              items: [
                {
                  message_id: 'om_quoted_img',
                  msg_type: 'image',
                  body: { content: JSON.stringify({ image_key: 'img_from_quote' }) },
                  sender: { id: 'ou_colleague', sender_type: 'user' },
                },
              ],
            },
          });
        }
        return undefined;
      },
    });

    const api = new FeishuApiClient({
      appId: DEFAULT_APP_ID,
      appSecret: 'sec_img',
      fetchImpl,
      now: () => DEFAULT_NOW,
    });

    const downloaded = await api.downloadMessageImage({
      messageId: 'om_1',
      imageKey: 'img_ok',
    });
    expect(resourceAttempt).toBe(2);
    expect(downloaded).toEqual({
      bytes: png,
      mimeType: 'image/png',
      fileName: 'shot.png',
      width: 4,
      height: 2,
    });

    await expect(
      api.downloadMessageImage({ messageId: 'om_1', imageKey: 'img_denied' })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof ConnectorMediaError && err.code === 'permission_denied'
    );

    await expect(
      api.downloadMessageImage({ messageId: 'om_1', imageKey: 'img_big', maxBytes: 128 })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof ConnectorMediaError && err.code === 'too_large'
    );

    await expect(
      api.downloadMessageImage({ messageId: 'om_1', imageKey: 'img_bad' })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof ConnectorMediaError && err.code === 'unsupported_format'
    );

    const quoted = await api.getMessage('om_quoted_img');
    expect(quoted).toMatchObject({
      messageId: 'om_quoted_img',
      messageType: 'image',
      text: '[图片]',
      images: [{ imageKey: 'img_from_quote', messageId: 'om_quoted_img' }],
    });
  });

  it('uploads outbound images via multipart FormData with SHA-256 caching and sends msg_type=image', async () => {
    const png = Buffer.from(
      '89504e470d0a1a0a0000000d4948445200000004000000020806000000000000',
      'hex'
    );
    let uploadCalls = 0;
    let lastImageType: FormDataEntryValue | null = null;
    const { fetchImpl, sentRequests } = makeApiFetch({
      handle: (url, init) => {
        if (url.endsWith('/open-apis/im/v1/images')) {
          uploadCalls += 1;
          const form = init?.body as FormData;
          lastImageType = form.get('image_type');
          return jsonResponse({
            code: 0,
            msg: 'ok',
            data: { image_key: `img_uploaded_${uploadCalls}` },
          });
        }
        return undefined;
      },
    });

    const api = new FeishuApiClient({
      appId: DEFAULT_APP_ID,
      appSecret: 'sec_out',
      fetchImpl,
      now: () => DEFAULT_NOW,
    });

    const replyRes = await api.replyImage({
      messageId: 'om_in_1',
      bytes: png,
      mimeType: 'image/png',
      fileName: 'chart.png',
      replyInThread: true,
      idempotencyKey: 'out:img:1',
    });
    expect(replyRes.messageId).toBeDefined();
    expect(uploadCalls).toBe(1);
    expect(lastImageType).toBe('message');

    // Identical bytes reuse cached image_key instead of uploading a second time.
    await api.sendImage({
      chatId: 'oc_chat_1',
      bytes: png,
      mimeType: 'image/png',
      fileName: 'chart.png',
      idempotencyKey: 'out:img:2',
    });
    expect(uploadCalls).toBe(1);

    expect(sentRequests).toHaveLength(2);
    expect(sentRequests[0]!.url).toContain('/open-apis/im/v1/messages/om_in_1/reply');
    expect(sentRequests[0]!.body).toMatchObject({
      msg_type: 'image',
      content: JSON.stringify({ image_key: 'img_uploaded_1' }),
      reply_in_thread: true,
    });
    expect(sentRequests[1]!.url).toContain('/open-apis/im/v1/messages?receive_id_type=chat_id');
    expect(sentRequests[1]!.body).toMatchObject({
      receive_id: 'oc_chat_1',
      msg_type: 'image',
      content: JSON.stringify({ image_key: 'img_uploaded_1' }),
    });
  });
});
