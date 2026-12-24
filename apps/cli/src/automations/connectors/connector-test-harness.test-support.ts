import { LoroRepo } from 'loro-repo';
import {
  WORKSPACE_BOT_VERSION,
  derivePrimaryBotId,
  getSessionRoomId,
  getWorkspaceFlockDocId,
  isBotBackgroundContextSession,
  readSessionBotContextKind,
  SessionStatusFactory,
  writeWorkspaceBotToFlock,
  type BotConnectionConfig,
  type BotId,
  type BotProactiveCardSpec,
  type ExternalConversationMessage,
  type ExternalMessageImageRef,
  type MachineId,
  type NormalizedTriggerEvent,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import { SessionDocument, type LoroDocumentManager } from '@/lib/loro/doc';
import type { Logger } from '@/utils/logger';
import { composeTestSessionDoc } from '../../../tests/session-doc-fixture';
import {
  createDefaultConnectorRegistry,
  type AnyConnectorPluginRuntime,
  type ConnectorPluginRegistry,
} from './registry';
import { InMemoryConnectorSecretStore } from './secret-store';
import { BotTriggerService, type BotTriggerTurnOutcomeInput } from './service';
import type {
  BotChannelImageStore,
  ConnectorConnectionTestResult,
  ConnectorCredentialProvider,
  ConnectorInput,
  ConnectorMessenger,
  ConnectorOutboundRichCard,
  ExternalCardActionEvent,
  ExternalCardActionResponse,
} from './types';

export const DEFAULT_HARNESS_NOW_MS = Date.parse('2026-11-26T02:00:00.000Z');

export const SAMPLE_GITHUB_TRIGGER_CONFIG = {
  pluginId: 'github' as const,
  repoFullNames: ['acme/app'],
  events: ['issue.opened' as const],
  excludeBots: true,
  pollIntervalSec: 60,
};

const trackedServices: BotTriggerService[] = [];

export function trackTriggerService(service: BotTriggerService): BotTriggerService {
  trackedServices.push(service);
  return service;
}

export async function disposeTrackedServices(): Promise<void> {
  const pending = trackedServices.splice(0);
  await Promise.all(pending.map((service) => service.dispose()));
}

export function createNoopLogger(): Logger {
  const noop = () => {};
  const logger: Logger = {
    debug: noop,
    trace: noop,
    info: noop,
    warn: noop,
    error: noop,
    success: noop,
    setLevel: noop,
    setDebug: noop,
    child: () => logger,
    close: async () => {},
  };
  return logger;
}

export function createDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

export function createQueuedGitHubPollPlugin() {
  const queued: NormalizedTriggerEvent[] = [];
  const plugin: AnyConnectorPluginRuntime = {
    pluginId: 'github',
    deliveryMode: 'poll',
    getPollIntervalMs: () => 60_000,
    checkAuth: async () => ({ status: 'connected' }),
    seedCursor: () => ({}),
    pollDelta: async (_ctx, _config, cursor) => ({
      events: queued.splice(0),
      nextCursor: cursor ?? {},
    }),
  };
  return {
    plugin,
    enqueue: (...events: NormalizedTriggerEvent[]) => {
      queued.push(...events);
    },
  };
}

export function parseChannelPrompt(text: string | null | undefined): {
  header: Record<string, unknown>;
  body: string;
  quotedMessage?: Record<string, unknown>;
} | null {
  if (!text) return null;
  const open = '<bot_channel_message>';
  const close = '</bot_channel_message>';
  const start = text.indexOf(open);
  if (start === -1) return null;
  const end = text.indexOf(close, start + open.length);
  if (end === -1) return null;
  const header = JSON.parse(text.slice(start + open.length, end)) as Record<string, unknown>;
  let body = text.slice(end + close.length).trim();
  let quotedMessage: Record<string, unknown> | undefined;
  const qOpen = '<quoted_message>';
  const qClose = '</quoted_message>';
  if (body.startsWith(qOpen)) {
    const qEnd = body.indexOf(qClose, qOpen.length);
    if (qEnd !== -1) {
      const inner = body.slice(qOpen.length, qEnd);
      const nl = inner.indexOf('\n');
      if (nl !== -1) {
        quotedMessage = {
          ...(JSON.parse(inner.slice(0, nl)) as Record<string, unknown>),
          text: inner.slice(nl + 1).trim(),
        };
        body = body.slice(qEnd + qClose.length).trim();
      }
    }
  }
  return { header, body, ...(quotedMessage ? { quotedMessage } : {}) };
}

export interface RecordedOutboundMessage {
  kind: 'reply' | 'send';
  target: string;
  text: string;
  replyInThread?: boolean;
  card?: ConnectorOutboundRichCard;
  idempotencyKey?: string;
}

export interface RecordedOutboundImage {
  kind: 'reply' | 'send';
  target: string;
  bytes: Buffer;
  mimeType: string;
  fileName: string;
  replyInThread?: boolean;
  idempotencyKey?: string;
}

export interface FakeFeishuPluginOptions {
  validSecret?: string;
  remoteBotName?: string | ((config: BotConnectionConfig) => string);
  remoteBotId?: string;
  useKnownRemoteBot?: boolean;
  ackReactionEmoji?: string;
  emitConnectedStatus?: boolean;
  testConnection?: (
    config: BotConnectionConfig,
    secrets: Readonly<Record<string, string>>,
    callIndex: number
  ) => Promise<ConnectorConnectionTestResult>;
  getChatTitle?: ConnectorMessenger['getChatTitle'];
  getMessage?: ConnectorMessenger['getMessage'];
  listChats?: ConnectorMessenger['listChats'];
  downloadMessageImage?: ConnectorMessenger['downloadMessageImage'];
  sendImage?: ConnectorMessenger['sendImage'];
  replyImage?: ConnectorMessenger['replyImage'];
}

export interface FakeFeishuHarness {
  readonly plugin: AnyConnectorPluginRuntime;
  readonly sent: RecordedOutboundMessage[];
  readonly sentImages: RecordedOutboundImage[];
  readonly addedReactions: Array<{ messageId: string; emoji: string }>;
  readonly seenKnownRemoteBots: Array<{ name?: string; id?: string } | undefined>;
  testCallCount: number;
  startCallCount: number;
  disposedCount: number;
  emit: (input: ConnectorInput) => Promise<ExternalCardActionResponse | void>;
}

export function createFakeFeishuPlugin(
  now: () => number,
  options: FakeFeishuPluginOptions = {}
): FakeFeishuHarness {
  const sent: RecordedOutboundMessage[] = [];
  const sentImages: RecordedOutboundImage[] = [];
  const addedReactions: Array<{ messageId: string; emoji: string }> = [];
  const seenKnownRemoteBots: Array<{ name?: string; id?: string } | undefined> = [];
  let onInput: ((input: ConnectorInput) => Promise<ExternalCardActionResponse | void>) | null =
    null;

  const resolveBotName = (config: BotConnectionConfig): string =>
    typeof options.remoteBotName === 'function'
      ? options.remoteBotName(config)
      : (options.remoteBotName ?? 'Chief');
  const defaultBotId = options.remoteBotId ?? 'ou_bot_chief';

  const harness: FakeFeishuHarness = {
    sent,
    sentImages,
    addedReactions,
    seenKnownRemoteBots,
    testCallCount: 0,
    startCallCount: 0,
    disposedCount: 0,
    async emit(input) {
      if (!onInput) throw new Error('Fake Feishu connection has not started yet');
      return await onInput(input);
    },
    plugin: {
      pluginId: 'feishu',
      displayName: 'Feishu',
      deliveryMode: 'push',
      capabilities: ['channel'],
      requiredSecretKeys: ['appSecret'],
      ...(options.ackReactionEmoji ? { ackReactionEmoji: options.ackReactionEmoji } : {}),
      formatConnectionSummary(config) {
        return typeof config.settings?.appId === 'string' ? config.settings.appId : undefined;
      },
      getConnectionAccountKey(config) {
        const domain =
          typeof config.settings?.domain === 'string' ? config.settings.domain : 'feishu';
        const appId = typeof config.settings?.appId === 'string' ? config.settings.appId : '';
        return appId ? `${domain}:${appId}` : undefined;
      },
      async checkAuth() {
        return { status: 'needs_auth' };
      },
      seedCursor() {
        return {};
      },
      async testConnection(_ctx, config, secrets) {
        harness.testCallCount += 1;
        if (options.testConnection) {
          return await options.testConnection(config, secrets, harness.testCallCount);
        }
        if (options.validSecret !== undefined && secrets.appSecret !== options.validSecret) {
          return { ok: false, error: 'Feishu auth failed: invalid App Secret' };
        }
        return { ok: true, remoteBotName: resolveBotName(config), remoteBotId: defaultBotId };
      },
      async startConnection(args) {
        harness.startCallCount += 1;
        onInput = args.onInput;
        seenKnownRemoteBots.push(args.knownRemoteBot);
        if (options.emitConnectedStatus !== false) {
          args.onStatusChange?.({
            connectionId: args.connectionId,
            state: 'connected',
            lastConnectedAt: now(),
          });
        }
        const remoteBotName = options.useKnownRemoteBot
          ? args.knownRemoteBot?.name
          : resolveBotName(args.config);
        const remoteBotId = options.useKnownRemoteBot ? args.knownRemoteBot?.id : defaultBotId;
        const messenger: ConnectorMessenger = {
          async replyMessage(msg) {
            sent.push({
              kind: 'reply',
              target: msg.messageId,
              text: msg.text,
              ...(msg.replyInThread ? { replyInThread: true } : {}),
              ...(msg.card ? { card: msg.card } : {}),
              ...(msg.idempotencyKey ? { idempotencyKey: msg.idempotencyKey } : {}),
            });
            return { messageId: `om_reply_${sent.length}` };
          },
          async sendMessage(msg) {
            sent.push({
              kind: 'send',
              target: msg.chatId,
              text: msg.text,
              ...(msg.card ? { card: msg.card } : {}),
              ...(msg.idempotencyKey ? { idempotencyKey: msg.idempotencyKey } : {}),
            });
            return { messageId: `om_send_${sent.length}` };
          },
          ...(options.getChatTitle ? { getChatTitle: options.getChatTitle } : {}),
          ...(options.getMessage ? { getMessage: options.getMessage } : {}),
          ...(options.listChats ? { listChats: options.listChats } : {}),
          ...(options.downloadMessageImage
            ? { downloadMessageImage: options.downloadMessageImage }
            : {}),
          sendImage:
            options.sendImage ??
            (async (img) => {
              sentImages.push({
                kind: 'send',
                target: img.chatId,
                bytes: img.bytes,
                mimeType: img.mimeType,
                fileName: img.fileName,
                ...(img.idempotencyKey ? { idempotencyKey: img.idempotencyKey } : {}),
              });
              return { messageId: `om_img_send_${sentImages.length}` };
            }),
          replyImage:
            options.replyImage ??
            (async (img) => {
              sentImages.push({
                kind: 'reply',
                target: img.messageId,
                bytes: img.bytes,
                mimeType: img.mimeType,
                fileName: img.fileName,
                ...(img.replyInThread ? { replyInThread: true } : {}),
                ...(img.idempotencyKey ? { idempotencyKey: img.idempotencyKey } : {}),
              });
              return { messageId: `om_img_reply_${sentImages.length}` };
            }),
          ...(options.ackReactionEmoji
            ? {
                async addReaction(reaction) {
                  addedReactions.push(reaction);
                  return { reactionId: `rx_${addedReactions.length}` };
                },
              }
            : {}),
        };
        return {
          remoteBotName,
          remoteBotId,
          getRuntimeStatus: () => ({
            connectionId: args.connectionId,
            state: 'connected',
            lastConnectedAt: now(),
          }),
          messenger,
          dispose: () => {
            harness.disposedCount += 1;
          },
        };
      },
    },
  };
  return harness;
}

export type TriggerFlock = Awaited<ReturnType<LoroRepo['openFlockDoc']>>['flock'];

export interface FakeTriggerRepo {
  openFlockDoc?: (docId: string) => Promise<{ flock: TriggerFlock }>;
  getMeta: () => { scan: () => Promise<Array<{ key: [string, string] }>> };
  listDoc: () => Promise<Array<{ docId: string; meta: SessionMeta }>>;
  getDocMeta: (room: string) => Promise<{ meta: SessionMeta } | undefined>;
  upsertDocMeta: (room: string, patch: Partial<SessionMeta>) => Promise<void>;
  flush: () => Promise<void>;
}

export interface ExtraBotSpec {
  id: BotId;
  sessionId: SessionId;
  name: string;
  kind?: 'primary' | 'specialist';
}

export interface CreateTriggerHarnessOptions {
  workspaceId?: WorkspaceId;
  machineId?: MachineId;
  userId?: string;
  coordinatorId?: SessionId;
  botName?: string;
  botVisibility?: 'workspace' | 'private';
  agentType?: string;
  project?: SessionMeta['project'];
  withFlock?: boolean;
  trackFlockWrites?: boolean;
  initialNowMs?: number;
  extraBots?: readonly ExtraBotSpec[];
  withFeishu?: boolean | FakeFeishuPluginOptions;
  withGitHubFeed?: boolean;
  registry?: ConnectorPluginRegistry;
  fetchImpl?: typeof fetch;
  credentialProviders?: readonly ConnectorCredentialProvider[];
  secretStore?: InMemoryConnectorSecretStore;
  imageStore?: BotChannelImageStore;
  start?: boolean;
  maxConcurrentContextsPerTrigger?: number;
  triggerContextMaxTurns?: number;
  triggerContextMaxAgeMs?: number;
  triggerWorkItemRetentionLimit?: number;
}

export async function appendTurn(
  doc: SessionDocument,
  turn: Record<string, unknown>
): Promise<void> {
  await doc.sessionData.commands.appendTurn(turn as never);
}

export interface SettleTurnOptions {
  sessionId: SessionId;
  turnId: string;
  body?: string;
  messageId?: string;
  card?: BotProactiveCardSpec;
  items?: readonly Record<string, unknown>[];
  timestampMs?: number;
  advanceBeforeOutcomeMs?: number;
  originTurnIds?: readonly string[];
  outcomeKind?: BotTriggerTurnOutcomeInput['outcomeKind'];
}

export async function createTriggerHarness(options: CreateTriggerHarnessOptions = {}) {
  const coordinatorId = options.coordinatorId ?? ('coord-1' as SessionId);
  const machineId = options.machineId ?? ('machine-1' as MachineId);
  const workspaceId = options.workspaceId ?? ('workspace-1' as WorkspaceId);
  const userId = options.userId ?? 'user-owner';
  const botName = options.botName ?? 'Chief';
  const botVisibility = options.botVisibility ?? 'workspace';
  const withFlock = options.withFlock ?? true;
  const botId = derivePrimaryBotId(workspaceId, userId);
  let now = options.initialNowMs ?? DEFAULT_HARNESS_NOW_MS;
  let primaryRevision = 1;
  let activePrimarySessionId = coordinatorId;
  let flockWriteCount = 0;

  const logger = createNoopLogger();
  const loroRepo = withFlock ? await LoroRepo.create({}) : null;
  const flockHandle = loroRepo
    ? await loroRepo.openFlockDoc(getWorkspaceFlockDocId(workspaceId))
    : null;

  const writePrimaryBot = (sessionId: SessionId, revision: number, updatedAt: number) => {
    if (!flockHandle) return;
    writeWorkspaceBotToFlock(flockHandle.flock, {
      v: WORKSPACE_BOT_VERSION,
      id: botId,
      kind: 'primary',
      ownerUserId: userId,
      visibility: botVisibility,
      name: botName,
      machineId,
      activeSessionId: sessionId,
      createdAt: options.initialNowMs ?? DEFAULT_HARNESS_NOW_MS,
      updatedAt,
      revision,
    });
  };
  writePrimaryBot(coordinatorId, primaryRevision, now);

  const makePrimaryMeta = (id: SessionId, targetBotId?: BotId): SessionMeta =>
    ({
      id,
      machineId,
      userId,
      bot: targetBotId ? { version: 1, botId: targetBotId } : { version: 1 },
      cliType: 'builtin',
      agentType: options.agentType ?? 'claude',
      ...(options.project ? { project: options.project } : {}),
      status: SessionStatusFactory.idle(),
      isArchived: false,
    }) as SessionMeta;

  const metaMap = new Map<SessionId, SessionMeta>([
    [coordinatorId, makePrimaryMeta(coordinatorId, withFlock ? botId : undefined)],
  ]);

  for (const extra of options.extraBots ?? []) {
    if (flockHandle) {
      writeWorkspaceBotToFlock(flockHandle.flock, {
        v: WORKSPACE_BOT_VERSION,
        id: extra.id,
        kind: extra.kind ?? 'specialist',
        ownerUserId: userId,
        visibility: botVisibility,
        name: extra.name,
        machineId,
        activeSessionId: extra.sessionId,
        createdAt: now,
        updatedAt: now,
        revision: 1,
      });
    }
    metaMap.set(extra.sessionId, makePrimaryMeta(extra.sessionId, extra.id));
  }

  const docs = new Map<SessionId, SessionDocument>();
  const findMetaByRoom = (room: string): SessionMeta | undefined =>
    [...metaMap.values()].find((meta) => getSessionRoomId(meta.id) === room);

  const repo: FakeTriggerRepo = {
    ...(loroRepo
      ? {
          openFlockDoc: async (docId: string) => {
            const handle = await loroRepo.openFlockDoc(docId);
            if (!options.trackFlockWrites) return handle;
            const origPut = handle.flock.put.bind(handle.flock);
            return {
              flock: new Proxy(handle.flock, {
                get(target, prop, receiver) {
                  if (prop === 'put') {
                    return (...args: Parameters<typeof origPut>) => {
                      flockWriteCount += 1;
                      return origPut(...args);
                    };
                  }
                  return Reflect.get(target, prop, receiver);
                },
              }),
            };
          },
        }
      : {}),
    getMeta: () => ({
      scan: async () =>
        [...metaMap.values()].map((meta) => ({
          key: ['e', getSessionRoomId(meta.id)] as [string, string],
        })),
    }),
    listDoc: async () =>
      [...metaMap.values()].map((meta) => ({
        docId: getSessionRoomId(meta.id),
        meta,
      })),
    getDocMeta: async (room: string) => {
      const found = findMetaByRoom(room);
      return found ? { meta: found } : undefined;
    },
    upsertDocMeta: async (room: string, patch: Partial<SessionMeta>) => {
      const found = findMetaByRoom(room);
      if (found) metaMap.set(found.id, { ...found, ...patch });
      else if (patch.id) metaMap.set(patch.id, patch as SessionMeta);
    },
    flush: async () => {},
  };

  const getOrCreateSessionDoc = async (id: SessionId): Promise<SessionDocument> => {
    let doc = docs.get(id);
    if (!doc) {
      doc = new SessionDocument(repo as never, id, async () => {}, logger);
      composeTestSessionDoc(doc);
      docs.set(id, doc);
    }
    return doc;
  };

  const manager = {
    repo,
    isEncryptedWorkspace: () => false,
    signMachineInput: async () => undefined,
    getOrCreateSessionDoc,
  } as unknown as LoroDocumentManager;

  const responses = new Map<string, (req: Request) => Response>();
  const fetchImpl: typeof fetch =
    options.fetchImpl ??
    (async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const handler = responses.get(new URL(req.url).pathname);
      return handler ? handler(req) : new Response(JSON.stringify([]), { status: 200 });
    });

  const feishu = options.withFeishu
    ? createFakeFeishuPlugin(() => now, options.withFeishu === true ? {} : options.withFeishu)
    : undefined;
  const githubFeed = options.withGitHubFeed ? createQueuedGitHubPollPlugin() : undefined;
  const extraPlugins: AnyConnectorPluginRuntime[] = [];
  if (feishu) extraPlugins.push(feishu.plugin);
  if (githubFeed) extraPlugins.push(githubFeed.plugin);
  const registry =
    options.registry ??
    (extraPlugins.length > 0 ? createDefaultConnectorRegistry(extraPlugins) : undefined);

  const secretStore =
    options.secretStore ?? (feishu ? new InMemoryConnectorSecretStore() : undefined);
  const enqueuedSessions: SessionId[] = [];
  const storedImageBytes = new Map<string, { bytes: Buffer; mimeType: string; fileName: string }>();
  let storedImageSeq = 0;
  const imageStore: BotChannelImageStore = options.imageStore ?? {
    async storeInboundImage(args) {
      storedImageSeq += 1;
      const imageId = `00000000-0000-4000-8000-${String(storedImageSeq).padStart(12, '0')}`;
      storedImageBytes.set(`image:${imageId}`, {
        bytes: args.bytes,
        mimeType: args.mimeType,
        fileName: args.fileName,
      });
      return {
        imageId,
        localImageId: imageId,
        transport: 'local',
        machineId,
        storageSessionId: args.sessionId,
        mimeType: args.mimeType,
        fileName: args.fileName,
        sizeBytes: args.bytes.length,
        ...(args.width !== undefined ? { width: args.width } : {}),
        ...(args.height !== undefined ? { height: args.height } : {}),
      };
    },
    async readOutboundImage(args) {
      const key =
        args.image.kind === 'image'
          ? `image:${args.image.payload.imageId}`
          : `file:${args.image.payload.fileId}`;
      const found = storedImageBytes.get(key);
      if (!found) throw new Error(`Missing test image blob: ${key}`);
      return found;
    },
  };

  const service = trackTriggerService(
    new BotTriggerService({
      workspaceId,
      machineId,
      userId,
      manager,
      logger,
      location: { kind: 'memory' },
      nowMs: () => now,
      fetchImpl,
      registry,
      ...(secretStore ? { secretStore } : {}),
      imageStore,
      enqueueSessionCheck: (sid) => enqueuedSessions.push(sid),
      ...(options.maxConcurrentContextsPerTrigger !== undefined
        ? { maxConcurrentContextsPerTrigger: options.maxConcurrentContextsPerTrigger }
        : {}),
      ...(options.triggerContextMaxTurns !== undefined
        ? { triggerContextMaxTurns: options.triggerContextMaxTurns }
        : {}),
      ...(options.triggerContextMaxAgeMs !== undefined
        ? { triggerContextMaxAgeMs: options.triggerContextMaxAgeMs }
        : {}),
      ...(options.triggerWorkItemRetentionLimit !== undefined
        ? { triggerWorkItemRetentionLimit: options.triggerWorkItemRetentionLimit }
        : {}),
      credentialProviders: options.credentialProviders ?? [
        {
          authKind: 'github',
          resolve: async () => ({ source: 'managed', token: 'ghs_test_token' }),
          invalidate: () => {},
        },
      ],
    })
  );

  if (options.start) service.start();

  const harness = {
    coordinatorId,
    botId,
    machineId,
    workspaceId,
    userId,
    metaMap,
    repo,
    manager,
    service,
    responses,
    enqueuedSessions,
    secretStore,
    imageStore,
    seedOutboundImage(
      id: string,
      entry: { bytes: Buffer; mimeType: string; fileName: string },
      kind: 'image' | 'file' = 'image'
    ) {
      storedImageBytes.set(`${kind}:${id}`, entry);
    },
    feishu,
    githubFeed,
    get flock(): TriggerFlock {
      if (!flockHandle) throw new Error('Trigger harness was created with withFlock: false');
      return flockHandle.flock;
    },
    getFlockWriteCount: () => flockWriteCount,
    getDoc: getOrCreateSessionDoc,
    async getQueue(sessionId: SessionId) {
      const state = await (await getOrCreateSessionDoc(sessionId)).getDocState();
      if (!state) throw new Error(`Missing doc state for session ${sessionId}`);
      return state.mq ?? [];
    },
    async getHistory(sessionId: SessionId) {
      return await (await getOrCreateSessionDoc(sessionId)).sessionData.history.readAll();
    },
    async settleTurn(args: SettleTurnOptions) {
      const doc = await getOrCreateSessionDoc(args.sessionId);
      const ts = args.timestampMs ?? now;
      const assistantTurnId = `assistant:${args.turnId}`;
      const items = args.items ?? [
        {
          type: 'bot_message',
          id: args.messageId ?? `bm-${args.turnId}`,
          body: args.body ?? '',
          ...(args.card ? { card: args.card } : {}),
          createdAt: ts,
        },
      ];
      await appendTurn(doc, {
        id: assistantTurnId,
        role: 'assistant',
        userTurnId: args.turnId,
        timestamp: new Date(ts).toISOString(),
        finished: true,
        items,
      });
      if (args.advanceBeforeOutcomeMs) now += args.advanceBeforeOutcomeMs;
      return await service.handleTurnOutcome({
        sessionId: args.sessionId,
        turnId: args.turnId,
        assistantTurnId,
        ...(args.originTurnIds ? { originTurnIds: args.originTurnIds } : {}),
        outcomeKind: args.outcomeKind ?? 'succeeded',
      });
    },
    resetPrimarySession(newSessionId: SessionId, updatedAt = now) {
      const prev = metaMap.get(activePrimarySessionId);
      if (prev) metaMap.set(activePrimarySessionId, { ...prev, isArchived: true });
      metaMap.set(newSessionId, makePrimaryMeta(newSessionId, withFlock ? botId : undefined));
      activePrimarySessionId = newSessionId;
      primaryRevision += 1;
      writePrimaryBot(newSessionId, primaryRevision, updatedAt);
    },
    findTriggerContextSession(triggerId: string, subjectKey?: string): SessionMeta | undefined {
      const expectedKey = subjectKey
        ? `trigger:${triggerId}:${subjectKey}`
        : `trigger:${triggerId}`;
      return [...metaMap.values()].find((m) => {
        if (!isBotBackgroundContextSession(m)) return false;
        const key = m.bot?.contextKey;
        if (!key) return false;
        return subjectKey
          ? key === expectedKey
          : key === expectedKey || key.startsWith(`${expectedKey}:`);
      });
    },
    findTriggerContextSessions(triggerId: string, prefixOnly = false): SessionMeta[] {
      const prefix = `trigger:${triggerId}`;
      return [...metaMap.values()].filter((m) => {
        if (!isBotBackgroundContextSession(m)) return false;
        const key = m.bot?.contextKey;
        return prefixOnly
          ? Boolean(key?.startsWith(`${prefix}:`))
          : key === prefix || Boolean(key?.startsWith(`${prefix}:`));
      });
    },
    findChannelContextSession(
      connectionId: string,
      conversationKey: string
    ): SessionMeta | undefined {
      const expected = `channel:${connectionId}:${conversationKey}`;
      return [...metaMap.values()].find(
        (m) => readSessionBotContextKind(m) === 'channel' && m.bot?.contextKey === expected
      );
    },
    advanceBy(ms: number) {
      now += ms;
    },
    setNow(ms: number) {
      now = ms;
    },
    now: () => now,
  };

  return harness;
}

export type TriggerHarness = Awaited<ReturnType<typeof createTriggerHarness>>;

export interface FeishuConnectOptions {
  connectionId?: string;
  title?: string;
  appId?: string;
  domain?: 'feishu' | 'lark';
  appSecret?: string;
  enableDm?: boolean;
  enableGroupAt?: boolean;
  replyToMessage?: boolean;
  accessPolicy?: 'owner_only';
  allowedGroupIds?: string[];
  sessionId?: SessionId;
}

export function makeFeishuConnectionPayload(options: FeishuConnectOptions = {}) {
  return {
    ...(options.connectionId ? { connectionId: options.connectionId } : {}),
    ...(options.title ? { title: options.title } : {}),
    enabled: true,
    config: {
      pluginId: 'feishu' as const,
      settings: {
        domain: options.domain ?? 'feishu',
        appId: options.appId ?? 'cli_test_001',
      },
      channel: {
        enableDm: options.enableDm ?? true,
        enableGroupAt: options.enableGroupAt ?? false,
        replyToMessage: options.replyToMessage ?? true,
        accessPolicy: options.accessPolicy ?? ('owner_only' as const),
        allowedGroupIds: options.allowedGroupIds ?? [],
      },
    },
    ...(options.appSecret !== undefined ? { secrets: { appSecret: options.appSecret } } : {}),
  };
}

export function makeFeishuMessageInput(args: {
  connectionId: string;
  messageId: string;
  text: string;
  occurredAt: number;
  messageType?: string;
  images?: readonly ExternalMessageImageRef[];
  chatType?: 'p2p' | 'group';
  chatId?: string;
  senderId?: string;
  tenantKey?: string;
  conversationKey?: string;
  threadId?: string;
  parentMessageId?: string;
  eventId?: string;
  mentionedBot?: boolean;
}): ConnectorInput {
  const tenantKey = args.tenantKey ?? 't1';
  const chatType = args.chatType ?? 'p2p';
  const senderId = args.senderId ?? 'ou_owner';
  const chatId = args.chatId ?? (chatType === 'p2p' ? 'oc_dm_owner' : 'oc_group_1');
  const conversationKey =
    args.conversationKey ??
    (chatType === 'p2p' ? `p2p:${tenantKey}:${senderId}` : `group:${tenantKey}:${chatId}`);
  const message: ExternalConversationMessage = {
    ref: {
      pluginId: 'feishu',
      connectionId: args.connectionId,
      conversationKey,
      tenantKey,
      chatId,
      chatType,
      senderId,
      messageId: args.messageId,
      ...(args.threadId ? { threadId: args.threadId } : {}),
      ...(args.parentMessageId ? { parentMessageId: args.parentMessageId } : {}),
    },
    ...(args.eventId ? { eventId: args.eventId } : {}),
    occurredAt: args.occurredAt,
    text: args.text,
    messageType: args.messageType ?? 'text',
    ...(args.mentionedBot !== undefined ? { mentionedBot: args.mentionedBot } : {}),
    ...(args.images?.length ? { images: args.images } : {}),
  };
  return { kind: 'conversation', message };
}

export function makeFeishuCardActionInput(
  args: Omit<ExternalCardActionEvent, 'pluginId' | 'tenantKey'> & { tenantKey?: string }
): ConnectorInput {
  return {
    kind: 'card_action',
    action: {
      pluginId: 'feishu',
      tenantKey: args.tenantKey ?? 't1',
      ...args,
    },
  };
}

export async function connectFeishu(h: TriggerHarness, options: FeishuConnectOptions = {}) {
  const connectionId = options.connectionId ?? 'conn_feishu_1';
  const res = await h.service.handleAction(options.sessionId ?? h.coordinatorId, {
    kind: 'connection_upsert',
    payload: makeFeishuConnectionPayload({
      appSecret: 'sec_test_feishu',
      ...options,
      connectionId,
    }),
  });
  if (!res.ok) {
    throw new Error(`connectFeishu failed: ${res.error ?? 'unknown error'}`);
  }
  return { connectionId, res };
}

export async function pairFeishuDm(
  h: TriggerHarness,
  options: {
    connectionId: string;
    senderId?: string;
    chatId?: string;
    messageId?: string;
    occurredAt?: number;
    displayName?: string;
    clearSent?: boolean;
  }
) {
  const feishu = h.feishu;
  if (!feishu) throw new Error('pairFeishuDm requires withFeishu');
  const startIndex = feishu.sent.length;
  await feishu.emit(
    makeFeishuMessageInput({
      connectionId: options.connectionId,
      messageId: options.messageId ?? 'om_pair_dm',
      text: 'pair',
      occurredAt: options.occurredAt ?? h.now(),
      senderId: options.senderId ?? 'ou_owner',
      chatId: options.chatId ?? 'oc_dm_owner',
    })
  );
  await h.service.awaitPendingWork();
  const pairingReply = feishu.sent.slice(startIndex).find((m) => /配对码：\d{6}/.test(m.text));
  const pairingCode = pairingReply?.text.match(/配对码：(\d{6})/)?.[1];
  if (!pairingCode) {
    throw new Error(`pairFeishuDm did not receive a pairing code reply`);
  }
  const confirmRes = await h.service.handleAction(h.coordinatorId, {
    kind: 'connection_pair_confirm',
    connectionId: options.connectionId,
    code: pairingCode,
    ...(options.displayName ? { displayName: options.displayName } : {}),
  });
  if (!confirmRes.ok) {
    throw new Error(`pairFeishuDm confirm failed: ${confirmRes.error ?? 'unknown error'}`);
  }
  if (options.clearSent !== false) feishu.sent.length = 0;
  return { pairingCode, confirmRes };
}

export async function connectAndPairFeishu(
  h: TriggerHarness,
  options: FeishuConnectOptions & {
    senderId?: string;
    chatId?: string;
    pairMessageId?: string;
    displayName?: string;
    clearSent?: boolean;
  } = {}
) {
  const { connectionId, res } = await connectFeishu(h, options);
  const { pairingCode, confirmRes } = await pairFeishuDm(h, {
    connectionId,
    senderId: options.senderId,
    chatId: options.chatId,
    messageId: options.pairMessageId,
    displayName: options.displayName,
    clearSent: options.clearSent,
  });
  return { connectionId, res, pairingCode, confirmRes };
}
