import { randomUUID } from 'node:crypto';
import {
  SESSION_FILE_MAX_COUNT,
  SESSION_FILE_MAX_SIZE_BYTES,
  SESSION_IMAGE_MAX_COUNT,
  SESSION_IMAGE_MAX_SIZE_BYTES,
  formatBotActiveThreadWorkHint,
  formatBotChannelMessagePrompt,
  getWorkspaceFlockDocId,
  maskExternalId,
  verifyWorkspaceBot,
  type BotChannelSettings,
  type BotChannelSettingsPatch,
  type BotConnectionConfig,
  type BotConnectionRuntimeStatus,
  type BotId,
  type BotProactiveCardSpec,
  type BotTriggerDeliveryTarget,
  type ConnectorPluginId,
  type ExternalConversationMessage,
  type ExternalMessageAttachmentRef,
  type MachineId,
  type SessionBotTriggersResponse,
  type SessionId,
  type SessionMeta,
  type VerifiedWorkspaceBot,
  type WorkspaceId,
} from '@lody/shared';
import {
  readBotWorkItemsFromRepo,
  readWorkspaceBotByIdFromRepo,
  resolveBotHostStatus,
  watchFlockKeyPrefix,
  type FlockPrefixWatcher,
} from '@/bot/bot-catalog';
import { enqueueBotSessionTurn } from '@/bot/bot-turn-enqueue';
import { listAliveSessionMetas } from '@/lib/command-runtime';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import { reportIfWasmFault } from '@/lib/loro/wasm-runtime-health';
import type { SessionInputAttachment } from '@/lib/session-input-content';
import type { OrchestrationConnection } from '@/orchestration/platform/database';
import { formatErrorMessage } from '@/utils/format-error';
import type { Logger } from '@/utils/logger';
import { handleChannelCardAction } from './card-actions';
import {
  deliverChannelBotMessage as deliverChannelBotMessageImpl,
  deliverChannelTurnOutcome,
  deliverProactiveChannelMessage,
  sendDirectChannelReply,
} from './delivery';
import {
  LifecycleController,
  archiveSessionBestEffort,
  createConnectorHostContext,
  createHiddenBotContextSession,
  formatPrimarySessionUnavailableReason,
  readAliveSessionMeta,
  resolveActivePrimaryBotSession,
  resolveBotIdForSession,
  rowBelongsToBot,
  summarizeSingleLine,
  upsertBotWorkItemBestEffort,
  withKeyedLock,
  type BotTurnOutcomeInput,
} from './dispatch';
import {
  authorizeChannelActor,
  claimInboundEventDedup,
  confirmConnectionPairing,
  formatPairingFailureMessage,
  getConnectionRow,
  issueOrReusePairingCode,
  listConnectionRowsForBot,
  parseConnectionConfig,
  pluginDisplayName,
  pruneKnownGroups,
  readConnectionStatusSnapshot,
  recordKnownGroup,
  releaseInboundEventDedup,
  stageChannelInboundTurn,
  updateBoundIdentityDmChat,
  type ChannelRuntimeContext,
  type ConnectionStatusSnapshot,
} from './pairing';
import { getChannelPlugin, resolvePluginManifest, type ConnectorPluginRegistry } from './registry';
import {
  deleteConnectionRecords,
  initBotConnectorSchema,
  type StoredChannelContextRow,
  type StoredConnectionRow,
  type StoredIdentityRow,
} from './schema';
import type { ConnectorSecretStore } from './secret-store';
import {
  ConnectorMediaError,
  type BotChannelMediaStore,
  type ChannelAttachment,
  type ConnectorAuthKind,
  type ConnectorConnectionHandle,
  type ConnectorCredentialProvider,
  type ConnectorInput,
  type ConnectorMediaErrorCode,
  type ConnectorOutboundRichCard,
  type ExternalCardActionResponse,
} from './types';

const SUPPORTED_INBOUND_MESSAGE_TYPES = new Set([
  'text',
  'image',
  'post',
  'file',
  'media',
  'audio',
  'merge_forward',
  'share_chat',
  'share_user',
]);

type InboundMediaBucketKind = 'image' | 'file';

const INBOUND_MEDIA_POLICIES: Record<
  InboundMediaBucketKind,
  {
    readonly maxCount: number;
    readonly maxBytes: number;
    readonly concurrency: number;
    readonly enNoun: string;
    readonly zhNoun: string;
    readonly limitLabel: string;
    readonly omittedNoun: string;
  }
> = {
  image: {
    maxCount: SESSION_IMAGE_MAX_COUNT,
    maxBytes: SESSION_IMAGE_MAX_SIZE_BYTES,
    concurrency: 3,
    enNoun: 'image',
    zhNoun: '图片',
    limitLabel: '5 MB',
    omittedNoun: 'image(s)',
  },
  file: {
    maxCount: SESSION_FILE_MAX_COUNT,
    maxBytes: SESSION_FILE_MAX_SIZE_BYTES,
    concurrency: 2,
    enNoun: 'file',
    zhNoun: '文件或媒体',
    limitLabel: '100 MB',
    omittedNoun: 'file(s)',
  },
};

function formatInboundMediaFailureReply(
  bucket: InboundMediaBucketKind,
  providerLabel: string,
  code: ConnectorMediaErrorCode | undefined,
  permissionHint?: string
): string {
  const policy = INBOUND_MEDIA_POLICIES[bucket];
  switch (code) {
    case 'permission_denied':
      return (
        permissionHint ??
        `无法下载${providerLabel}${policy.zhNoun}，请检查 ${providerLabel} 应用的媒体读取权限后重试。`
      );
    case 'too_large':
      return bucket === 'image'
        ? `图片大小超过 ${policy.limitLabel} 限制，请压缩后再发送。`
        : `文件大小超过 ${policy.limitLabel} 限制，请压缩或拆分后再发送。`;
    case 'unsupported_format':
      return '暂仅支持 PNG、JPG、WebP、GIF 格式图片，请转换格式后再发送。';
    default:
      return `下载${policy.zhNoun}失败，请稍后重试。`;
  }
}

function formatInboundMediaWarning(
  bucket: InboundMediaBucketKind,
  source: 'message' | 'quoted',
  code: ConnectorMediaErrorCode | undefined
): string {
  const policy = INBOUND_MEDIA_POLICIES[bucket];
  const prefix =
    source === 'quoted'
      ? `Quoted ${policy.enNoun}`
      : `${policy.enNoun[0]?.toUpperCase() ?? ''}${policy.enNoun.slice(1)}`;
  switch (code) {
    case 'permission_denied':
      return `${prefix} could not be downloaded: missing provider media permission`;
    case 'too_large':
      return `${prefix} skipped: exceeds ${policy.limitLabel} limit`;
    case 'unsupported_format':
      return `${prefix} skipped: unsupported image format (only PNG, JPG, WebP, GIF)`;
    default:
      return `${prefix} could not be downloaded`;
  }
}

interface InboundMediaBucketOutcome {
  readonly items: SessionInputAttachment[];
  readonly attachedMessageCount: number;
  readonly attachedQuotedCount: number;
  readonly warnings: string[];
  readonly firstDirectFailureCode?: ConnectorMediaErrorCode;
  readonly firstDirectPermissionHint?: string;
  readonly firstQuotedFailureCode?: ConnectorMediaErrorCode;
  readonly firstQuotedPermissionHint?: string;
}

const PLACEHOLDER_ONLY_QUOTED_TEXT = /^\[(?:图片|文件(?:[:：].*)?|视频(?:[:：/].*)?|语音消息)\]$/;

function resolveInboundMediaFailure(args: {
  readonly hasUserText: boolean;
  readonly directAttachments: readonly ExternalMessageAttachmentRef[];
  readonly quotedText: string;
  readonly quotedAttachments: readonly ExternalMessageAttachmentRef[];
  readonly images: InboundMediaBucketOutcome;
  readonly files: InboundMediaBucketOutcome;
}): {
  readonly bucket: InboundMediaBucketKind;
  readonly code?: ConnectorMediaErrorCode;
  readonly permissionHint?: string;
  readonly suffix: string;
} | null {
  if (args.hasUserText) return null;
  const hasDirectImages = args.directAttachments.some((a) => a.kind === 'image');
  const hasDirectFiles = args.directAttachments.some((a) => a.kind !== 'image');
  const attachedDirectTotal = args.images.attachedMessageCount + args.files.attachedMessageCount;
  if (args.directAttachments.length > 0 && attachedDirectTotal === 0) {
    if (hasDirectImages) {
      return {
        bucket: 'image',
        code: args.images.firstDirectFailureCode,
        ...(args.images.firstDirectPermissionHint
          ? { permissionHint: args.images.firstDirectPermissionHint }
          : {}),
        suffix: `image-failed:${args.images.firstDirectFailureCode ?? 'error'}`,
      };
    }
    if (hasDirectFiles) {
      return {
        bucket: 'file',
        code: args.files.firstDirectFailureCode,
        ...(args.files.firstDirectPermissionHint
          ? { permissionHint: args.files.firstDirectPermissionHint }
          : {}),
        suffix: `file-failed:${args.files.firstDirectFailureCode ?? 'error'}`,
      };
    }
  }

  const trimmedQuote = args.quotedText.trim();
  const isMediaOnlyQuote = !trimmedQuote || PLACEHOLDER_ONLY_QUOTED_TEXT.test(trimmedQuote);
  const attachedQuotedTotal = args.images.attachedQuotedCount + args.files.attachedQuotedCount;
  if (
    args.directAttachments.length === 0 &&
    args.quotedAttachments.length > 0 &&
    attachedQuotedTotal === 0 &&
    isMediaOnlyQuote
  ) {
    const bucket: InboundMediaBucketKind = args.quotedAttachments.some((a) => a.kind === 'image')
      ? 'image'
      : 'file';
    const code =
      bucket === 'image' ? args.images.firstQuotedFailureCode : args.files.firstQuotedFailureCode;
    const permissionHint =
      bucket === 'image'
        ? args.images.firstQuotedPermissionHint
        : args.files.firstQuotedPermissionHint;
    return {
      bucket,
      code,
      ...(permissionHint ? { permissionHint } : {}),
      suffix: `quoted-${bucket}-failed:${code ?? 'error'}`,
    };
  }
  return null;
}

export type { BotTurnOutcomeInput as ChannelTurnOutcomeInput };

function mergeConnectionSecrets(
  stored: Readonly<Record<string, string>> | null,
  incoming: Readonly<Record<string, string>> | undefined
): { secrets: Record<string, string>; changed: boolean } {
  const secrets: Record<string, string> = { ...(stored ?? {}) };
  let changed = false;
  if (incoming) {
    for (const [key, value] of Object.entries(incoming)) {
      const trimmed = value.trim();
      if (trimmed) {
        if (secrets[key] !== trimmed) changed = true;
        secrets[key] = trimmed;
      }
    }
  }
  return { secrets, changed };
}

export interface BotConnectionRuntimeDeps {
  readonly workspaceId: WorkspaceId;
  readonly machineId: MachineId;
  readonly userId: string;
  readonly manager: LoroDocumentManager;
  readonly logger: Logger;
  readonly connection: OrchestrationConnection;
  readonly registry: ConnectorPluginRegistry;
  readonly secretStore: ConnectorSecretStore;
  readonly now: () => number;
  readonly credentialProviders?: ReadonlyMap<ConnectorAuthKind, ConnectorCredentialProvider>;
  readonly fetchImpl?: typeof fetch;
  readonly enqueueSessionCheck?: (sessionId: SessionId) => void;
  readonly mediaStore?: BotChannelMediaStore;
  readonly onBotCatalogChanged?: () => void;
}

/**
 * Manages first-class persistent Connector Connections (bidirectional IM channels and
 * shared external transports), owner identity pairing, deduplicated inbound routing into
 * dedicated `contextKind: 'channel'` Bot sessions, WorkItem projection, and idempotent
 * outbound delivery back to the origin IM channel on every settled turn (including
 * asynchronous Worker completion turns).
 */
export class BotConnectionRuntime {
  private readonly activeHandles = new Map<string, ConnectorConnectionHandle>();
  private readonly connectionStartGen = new Map<string, number>();
  private readonly liveStatuses = new Map<string, BotConnectionRuntimeStatus>();
  private readonly upsertQueues = new Map<string, Promise<void>>();
  private readonly connectionLocks = new Map<string, Promise<void>>();
  private readonly conversationLocks = new Map<string, Promise<void>>();
  private readonly lifecycle = new LifecycleController();
  private readonly runtimeCtx: ChannelRuntimeContext;
  private botFlockWatcher: FlockPrefixWatcher | null = null;

  constructor(private readonly deps: BotConnectionRuntimeDeps) {
    initBotConnectorSchema(deps.connection);
    this.runtimeCtx = {
      workspaceId: deps.workspaceId,
      machineId: deps.machineId,
      userId: deps.userId,
      manager: deps.manager,
      logger: deps.logger,
      connection: deps.connection,
      registry: deps.registry,
      now: deps.now,
      ...(deps.enqueueSessionCheck ? { enqueueSessionCheck: deps.enqueueSessionCheck } : {}),
      ...(deps.mediaStore ? { mediaStore: deps.mediaStore } : {}),
      getHandle: (connectionId) => this.activeHandles.get(connectionId),
      getLiveStatus: (connectionId) => this.liveStatuses.get(connectionId),
      trackInflight: (promise) => this.lifecycle.track(promise),
      onBotMoved: (connectionId) => {
        const stored = this.getRow(connectionId);
        if (stored && this.lifecycle.isRunning) {
          this.lifecycle.track(this.syncConnectionHandle(stored));
        }
      },
    };
  }

  private assertNotDisposed(): void {
    if (this.lifecycle.isDisposingOrDisposed) {
      throw new Error('Connection runtime is disposed');
    }
  }

  private hostContext(anchorSessionId?: SessionId) {
    return createConnectorHostContext({
      workspaceId: this.deps.workspaceId,
      machineId: this.deps.machineId,
      userId: this.deps.userId,
      manager: this.deps.manager,
      credentialProviders: this.deps.credentialProviders,
      fetchImpl: this.deps.fetchImpl,
      anchorSessionId,
    });
  }

  private snapshotResponse(
    botSessionId: SessionId,
    botId: BotId | null,
    extra?: { connectionId?: string; remoteBotName?: string; remoteBotId?: string }
  ): SessionBotTriggersResponse {
    const snapshot = this.readStatusSnapshot(botSessionId, botId);
    return {
      type: 'session/bot-triggers_response',
      sessionId: botSessionId,
      ok: true,
      ...extra,
      connections: snapshot.connections,
      connectionRuntimeById: snapshot.connectionRuntimeById,
      pendingPairings: snapshot.pendingPairings,
      channelContexts: snapshot.channelContexts,
      knownGroups: snapshot.knownGroups,
    };
  }

  private disposeHandleSafely(
    connectionId: string,
    handle: ConnectorConnectionHandle
  ): Promise<void> {
    try {
      return Promise.resolve(handle.dispose()).catch((error) => {
        this.deps.logger.debug(
          `[bot-connections] Failed to stop connection ${connectionId}: ${formatErrorMessage(error)}`
        );
      });
    } catch (error) {
      this.deps.logger.debug(
        `[bot-connections] Failed to stop connection ${connectionId}: ${formatErrorMessage(error)}`
      );
      return Promise.resolve();
    }
  }

  private drainActiveHandles(): Array<Promise<unknown>> {
    const disposals: Array<Promise<unknown>> = [];
    for (const [id, handle] of this.activeHandles) {
      this.activeHandles.delete(id);
      disposals.push(this.disposeHandleSafely(id, handle));
    }
    return disposals;
  }

  start(): void {
    if (!this.lifecycle.tryStart()) return;
    this.lifecycle.track(
      this.startEnabledConnections().catch((error) => {
        this.deps.logger.debug(
          `[bot-connections] Failed to start connections: ${formatErrorMessage(error)}`
        );
      })
    );
    this.lifecycle.track(
      this.attachBotHostingWatcher().catch((error) => {
        reportIfWasmFault(error);
        this.deps.logger.debug(
          `[bot-connections] Failed attaching Bot host watcher: ${formatErrorMessage(error)}`
        );
      })
    );
  }

  private async attachBotHostingWatcher(): Promise<void> {
    const watcher = await watchFlockKeyPrefix({
      repo: this.deps.manager.repo,
      docId: getWorkspaceFlockDocId(this.deps.workspaceId),
      keyPrefix: 'bot',
      isDisposed: () => !this.lifecycle.isRunning,
      onChange: () => {
        this.lifecycle.track(
          this.reconcileBotHosting().catch((error) => {
            reportIfWasmFault(error);
            this.deps.logger.debug(
              `[bot-connections] Bot host reconcile failed: ${formatErrorMessage(error)}`
            );
          })
        );
        this.deps.onBotCatalogChanged?.();
      },
    });
    if (!this.lifecycle.isRunning) {
      watcher.dispose();
      return;
    }
    this.botFlockWatcher?.dispose();
    this.botFlockWatcher = watcher;
    await this.reconcileBotHosting();
  }

  /** Lists display titles of enabled channel connections owned by `botId` directly from SQLite. */
  listConnectedChannels(botId: BotId): string[] {
    if (this.lifecycle.isDisposingOrDisposed) return [];
    const rows = this.deps.connection.raw
      .prepare(`SELECT plugin_id FROM bot_connections WHERE bot_id = ? AND enabled = 1`)
      .all(botId) as Array<{ plugin_id: string }>;
    const titles = new Set<string>();
    for (const row of rows) {
      const pluginId = row.plugin_id as ConnectorPluginId;
      const manifest = resolvePluginManifest(this.deps.registry, pluginId);
      if (manifest && !manifest.capabilities.includes('channel')) continue;
      titles.add(manifest?.defaultTitle || pluginDisplayName(this.deps.registry, pluginId));
    }
    return [...titles];
  }

  awaitPendingWork(): Promise<void> {
    return this.lifecycle.drainInflight();
  }

  dispose(): Promise<void> {
    return this.lifecycle.dispose(async () => {
      this.botFlockWatcher?.dispose();
      this.botFlockWatcher = null;
      const handleDisposals = this.drainActiveHandles();
      this.liveStatuses.clear();
      await Promise.allSettled(handleDisposals);
      await this.lifecycle.drainInflight();
      if (this.activeHandles.size > 0) {
        await Promise.allSettled(this.drainActiveHandles());
      }
      this.liveStatuses.clear();
    });
  }

  private getRow(connectionId: string): StoredConnectionRow | undefined {
    return getConnectionRow(this.deps.connection, connectionId);
  }

  private requireOwnedConnection(
    connectionId: string,
    botSessionId: string,
    botId: BotId | null
  ): StoredConnectionRow {
    const existing = this.getRow(connectionId);
    if (!existing || !rowBelongsToBot(existing, botSessionId, botId)) {
      throw new Error('Connection not found');
    }
    return existing;
  }

  private computeAccountKey(
    pluginId: ConnectorPluginId,
    config: BotConnectionConfig,
    remoteBotId?: string
  ): string | undefined {
    const plugin = getChannelPlugin(this.deps.registry, pluginId);
    const cleanBotId = remoteBotId?.trim() || undefined;
    const explicit = plugin?.getConnectionAccountKey(config, cleanBotId);
    if (explicit) return explicit;
    return cleanBotId ? `${pluginId}:bot:${cleanBotId}` : undefined;
  }

  private resolveRowAccountKey(row: StoredConnectionRow): string | undefined {
    const config = parseConnectionConfig(row.config_json, row.id, this.deps.logger);
    if (!config) return undefined;
    return this.computeAccountKey(config.pluginId, config, row.remote_bot_id ?? undefined);
  }

  private assertNoAccountConflict(args: {
    botSessionId: string;
    botId: BotId | null;
    connectionId: string;
    pluginId: ConnectorPluginId;
    config: BotConnectionConfig;
    remoteBotId?: string;
  }): void {
    const plugin = getChannelPlugin(this.deps.registry, args.pluginId);
    const accountKey = this.computeAccountKey(args.pluginId, args.config, args.remoteBotId);
    if (!accountKey) return;
    const otherEnabled = this.deps.connection.raw
      .prepare(`SELECT * FROM bot_connections WHERE plugin_id = ? AND enabled = 1 AND id != ?`)
      .all(args.pluginId, args.connectionId) as StoredConnectionRow[];
    const conflict = otherEnabled.find((row) => this.resolveRowAccountKey(row) === accountKey);
    if (!conflict) return;
    const providerLabel = pluginDisplayName(this.deps.registry, args.pluginId);
    const summary = plugin?.formatConnectionSummary(args.config) || args.remoteBotId || accountKey;
    if (rowBelongsToBot(conflict, args.botSessionId, args.botId)) {
      throw new Error(
        `This ${providerLabel} app (${summary}) is already connected on this Bot (${conflict.title}). Edit or remove the existing connection instead.`
      );
    }
    throw new Error(
      `This ${providerLabel} app (${summary}) is already connected to another Bot on this machine. Disconnect it there first, or use a separate app.`
    );
  }

  private nextConnectionGen(connectionId: string): number {
    const next = (this.connectionStartGen.get(connectionId) ?? 0) + 1;
    this.connectionStartGen.set(connectionId, next);
    return next;
  }

  private async stopConnectionHandle(connectionId: string): Promise<void> {
    this.nextConnectionGen(connectionId);
    const handle = this.activeHandles.get(connectionId);
    if (handle) {
      this.activeHandles.delete(connectionId);
      await this.disposeHandleSafely(connectionId, handle);
    }
  }

  private async syncConnectionHandle(row: StoredConnectionRow | undefined): Promise<void> {
    if (!row) return;
    await withKeyedLock(this.connectionLocks, row.id, () => this.syncConnectionHandleUnlocked(row));
  }

  private async syncConnectionHandleUnlocked(row: StoredConnectionRow | undefined): Promise<void> {
    if (!row) return;
    if (!row.enabled || !this.lifecycle.isRunning) {
      await this.stopConnectionHandle(row.id);
      if (!this.lifecycle.isDisposingOrDisposed) {
        this.liveStatuses.set(row.id, {
          connectionId: row.id,
          state: row.enabled ? 'disconnected' : 'paused',
          ...(row.last_connected_at !== null ? { lastConnectedAt: row.last_connected_at } : {}),
          ...(row.last_error ? { lastError: row.last_error } : {}),
        });
      }
      return;
    }

    const config = parseConnectionConfig(row.config_json, row.id, this.deps.logger);
    if (!config) return;
    const plugin = getChannelPlugin(this.deps.registry, config.pluginId);
    if (!plugin) return;

    if (row.bot_id) {
      const hosting = await resolveBotHostStatus(
        this.deps.manager.repo,
        this.deps.workspaceId,
        this.deps.machineId,
        row.bot_id as BotId
      );
      if (hosting.kind !== 'hosted') {
        await this.stopConnectionHandle(row.id);
        this.markPausedStatus(row);
        return;
      }
    }

    await this.stopConnectionHandle(row.id);
    if (!this.lifecycle.isRunning) return;
    const beforeStart = this.getRow(row.id);
    if (!beforeStart || !beforeStart.enabled) return;

    try {
      const secrets = await this.deps.secretStore.get(row.id);
      if (!this.lifecycle.isRunning) return;
      if (!secrets) {
        const errMsg = 'Credentials missing from local vault — reconnect to restore';
        this.liveStatuses.set(row.id, { connectionId: row.id, state: 'error', lastError: errMsg });
        this.recordConnectionError(row.id, errMsg);
        return;
      }

      const startGen = this.nextConnectionGen(row.id);
      const handle = await plugin.startConnection({
        connectionId: row.id,
        config,
        secrets,
        ctx: this.hostContext(row.bot_session_id as SessionId),
        ...(row.remote_bot_name || row.remote_bot_id
          ? {
              knownRemoteBot: {
                ...(row.remote_bot_name ? { name: row.remote_bot_name } : {}),
                ...(row.remote_bot_id ? { id: row.remote_bot_id } : {}),
              },
            }
          : {}),
        onInput: async (input) => await this.handleIncomingInput(row.id, input),
        onStatusChange: (status) => {
          if (!this.lifecycle.isRunning || this.connectionStartGen.get(row.id) !== startGen) {
            return;
          }
          this.liveStatuses.set(row.id, status);
          this.handleRuntimeStatusChange(row.id, status);
        },
      });
      const latestRow = this.lifecycle.isRunning ? this.getRow(row.id) : undefined;
      if (
        !this.lifecycle.isRunning ||
        !latestRow ||
        !latestRow.enabled ||
        this.connectionStartGen.get(row.id) !== startGen
      ) {
        await this.disposeHandleSafely(row.id, handle);
        return;
      }
      if (latestRow.bot_id) {
        const postStartHosting = await resolveBotHostStatus(
          this.deps.manager.repo,
          this.deps.workspaceId,
          this.deps.machineId,
          latestRow.bot_id as BotId
        );
        if (postStartHosting.kind !== 'hosted') {
          await this.disposeHandleSafely(row.id, handle);
          this.markPausedStatus(latestRow);
          return;
        }
      }
      const unexpectedOld = this.activeHandles.get(row.id);
      if (unexpectedOld && unexpectedOld !== handle) {
        this.activeHandles.delete(row.id);
        await this.disposeHandleSafely(row.id, unexpectedOld);
      }
      this.activeHandles.set(row.id, handle);
      const status = handle.getRuntimeStatus();
      this.liveStatuses.set(row.id, status);
      if (
        (handle.remoteBotName && handle.remoteBotName !== latestRow.remote_bot_name) ||
        (handle.remoteBotId && handle.remoteBotId !== latestRow.remote_bot_id)
      ) {
        const now = this.deps.now();
        this.deps.connection.withImmediate(() => {
          this.deps.connection.raw
            .prepare(
              `UPDATE bot_connections
               SET remote_bot_name = COALESCE(?, remote_bot_name),
                   remote_bot_id = COALESCE(?, remote_bot_id),
                   updated_at = ?
               WHERE id = ?`
            )
            .run(handle.remoteBotName ?? null, handle.remoteBotId ?? null, now, row.id);
        });
      }
      this.handleRuntimeStatusChange(row.id, status);
    } catch (error) {
      if (!this.lifecycle.isRunning) return;
      const errMsg = formatErrorMessage(error).slice(0, 500);
      this.liveStatuses.set(row.id, { connectionId: row.id, state: 'error', lastError: errMsg });
      this.recordConnectionError(row.id, errMsg);
    }
  }

  private markPausedStatus(row: StoredConnectionRow): void {
    if (this.lifecycle.isDisposingOrDisposed) return;
    this.liveStatuses.set(row.id, {
      connectionId: row.id,
      state: 'paused',
      ...(row.last_connected_at !== null ? { lastConnectedAt: row.last_connected_at } : {}),
    });
  }

  private recordConnectionError(connectionId: string, errMsg: string): void {
    if (this.lifecycle.isDisposingOrDisposed) return;
    const existing = this.getRow(connectionId);
    if (!existing || existing.last_error === errMsg) return;
    const now = this.deps.now();
    this.deps.connection.withImmediate(() => {
      this.deps.connection.raw
        .prepare(`UPDATE bot_connections SET last_error = ?, updated_at = ? WHERE id = ?`)
        .run(errMsg, now, connectionId);
    });
  }

  private handleRuntimeStatusChange(
    connectionId: string,
    status: BotConnectionRuntimeStatus
  ): void {
    if (!this.lifecycle.isRunning) return;
    const existing = this.getRow(connectionId);
    if (!existing || !existing.enabled) return;
    const now = this.deps.now();
    if (status.state === 'connected') {
      const shouldBumpUpdatedAt =
        existing.last_connected_at === null || Boolean(existing.last_error);
      this.deps.connection.withImmediate(() => {
        this.deps.connection.raw
          .prepare(
            `UPDATE bot_connections
             SET last_connected_at = ?, last_error = NULL, updated_at = ?
             WHERE id = ?`
          )
          .run(
            status.lastConnectedAt ?? now,
            shouldBumpUpdatedAt ? now : existing.updated_at,
            connectionId
          );
      });
    } else if (status.state === 'error' && status.lastError) {
      this.recordConnectionError(connectionId, status.lastError.slice(0, 500));
    }
  }

  private async startEnabledConnections(): Promise<void> {
    if (!this.lifecycle.isRunning) return;
    const rows = this.deps.connection.raw
      .prepare(`SELECT * FROM bot_connections WHERE enabled = 1`)
      .all() as StoredConnectionRow[];
    for (const row of rows) {
      if (!this.lifecycle.isRunning) return;
      await this.syncConnectionHandle(row);
    }
  }

  /**
   * Reconciles live channel handles against Workspace Flock `WorkspaceBot.machineId` / `isArchived`:
   * stops any active connection whose Bot moved to another machine or was archived, and starts
   * enabled connections whose Bot returned to this host.
   */
  async reconcileBotHosting(): Promise<void> {
    if (!this.lifecycle.isRunning) return;
    const rows = this.deps.connection.raw
      .prepare(`SELECT * FROM bot_connections WHERE enabled = 1`)
      .all() as StoredConnectionRow[];
    const rowsById = new Map<string, StoredConnectionRow>(rows.map((row) => [row.id, row]));
    for (const activeId of this.activeHandles.keys()) {
      if (!rowsById.has(activeId)) {
        const stored = this.getRow(activeId);
        if (stored) rowsById.set(activeId, stored);
      }
    }
    for (const row of rowsById.values()) {
      if (!this.lifecycle.isRunning) return;
      if (!row.bot_id) continue;
      const hosting = await resolveBotHostStatus(
        this.deps.manager.repo,
        this.deps.workspaceId,
        this.deps.machineId,
        row.bot_id as BotId
      );
      const shouldRun = hosting.kind === 'hosted' && Boolean(row.enabled);
      const isRunningHandle = this.activeHandles.has(row.id);
      const liveState = this.liveStatuses.get(row.id)?.state;
      if (!shouldRun && (isRunningHandle || (liveState !== undefined && liveState !== 'paused'))) {
        await this.syncConnectionHandle(row);
      } else if (shouldRun && !isRunningHandle) {
        await this.syncConnectionHandle(row);
      }
    }
  }

  readStatusSnapshot(botSessionId: string, botId: BotId | null): ConnectionStatusSnapshot {
    return readConnectionStatusSnapshot(this.runtimeCtx, botSessionId, botId);
  }

  async handleTestConnection(
    botSessionId: SessionId,
    botId: BotId | null,
    args: {
      connectionId?: string;
      config: BotConnectionConfig;
      secrets?: Readonly<Record<string, string>>;
    }
  ): Promise<SessionBotTriggersResponse> {
    this.assertNotDisposed();
    return await this.lifecycle.track(
      (async () => {
        const plugin = getChannelPlugin(this.deps.registry, args.config.pluginId);
        if (!plugin) {
          throw new Error(
            `Connector plugin "${args.config.pluginId}" does not support connections`
          );
        }
        plugin.validateConnectionConfig(args.config);

        let storedSecrets: Record<string, string> | null = null;
        if (args.connectionId) {
          const existing = this.getRow(args.connectionId);
          if (existing && !rowBelongsToBot(existing, botSessionId, botId)) {
            throw new Error('Connection belongs to another Bot');
          }
          storedSecrets = await this.deps.secretStore.get(args.connectionId);
        }
        const { secrets: effectiveSecrets } = mergeConnectionSecrets(storedSecrets, args.secrets);

        const result = await plugin.testConnection(
          this.hostContext(botSessionId),
          args.config,
          effectiveSecrets
        );
        if (!result.ok) {
          return {
            type: 'session/bot-triggers_response',
            sessionId: botSessionId,
            ok: false,
            ...(args.connectionId ? { connectionId: args.connectionId } : {}),
            error: result.error || 'Connection test failed',
          };
        }
        return {
          type: 'session/bot-triggers_response',
          sessionId: botSessionId,
          ok: true,
          ...(args.connectionId ? { connectionId: args.connectionId } : {}),
          ...(result.remoteBotName ? { remoteBotName: result.remoteBotName } : {}),
          ...(result.remoteBotId ? { remoteBotId: result.remoteBotId } : {}),
        };
      })()
    );
  }

  async handleUpsertConnection(
    botSessionId: SessionId,
    botId: BotId | null,
    payload: {
      connectionId?: string;
      title?: string;
      enabled: boolean;
      config: BotConnectionConfig;
      secrets?: Readonly<Record<string, string>>;
    }
  ): Promise<SessionBotTriggersResponse> {
    this.assertNotDisposed();
    return await this.lifecycle.track(
      withKeyedLock(this.upsertQueues, payload.config.pluginId, () =>
        this.handleUpsertConnectionSerialized(botSessionId, botId, payload)
      )
    );
  }

  private async handleUpsertConnectionSerialized(
    botSessionId: SessionId,
    botId: BotId | null,
    payload: {
      connectionId?: string;
      title?: string;
      enabled: boolean;
      config: BotConnectionConfig;
      secrets?: Readonly<Record<string, string>>;
    }
  ): Promise<SessionBotTriggersResponse> {
    const plugin = getChannelPlugin(this.deps.registry, payload.config.pluginId);
    if (!plugin) {
      throw new Error(`Connector plugin "${payload.config.pluginId}" does not support connections`);
    }
    plugin.validateConnectionConfig(payload.config);

    const now = this.deps.now();
    const accountKey = plugin.getConnectionAccountKey(payload.config);
    const serializedConfig = JSON.stringify(payload.config);

    let connectionId = payload.connectionId;
    if (!connectionId) {
      const botRows = listConnectionRowsForBot(this.deps.connection, botSessionId, botId).filter(
        (r) => r.plugin_id === payload.config.pluginId
      );
      const matchedExisting = accountKey
        ? botRows.find((r) => this.resolveRowAccountKey(r) === accountKey)
        : botRows.find((r) => r.config_json === serializedConfig);
      connectionId = matchedExisting?.id ?? `conn_${randomUUID().slice(0, 12)}`;
    }

    this.assertNotDisposed();
    const resolvedConnectionId = connectionId;
    return await withKeyedLock(this.connectionLocks, resolvedConnectionId, async () => {
      this.assertNotDisposed();
      const existing = this.getRow(resolvedConnectionId);
      if (existing && !rowBelongsToBot(existing, botSessionId, botId)) {
        throw new Error('Connection belongs to another Bot');
      }

      if (payload.enabled) {
        this.assertNoAccountConflict({
          botSessionId,
          botId,
          connectionId: resolvedConnectionId,
          pluginId: payload.config.pluginId,
          config: payload.config,
        });
      }

      const storedSecrets = existing ? await this.deps.secretStore.get(resolvedConnectionId) : null;
      const { secrets: effectiveSecrets, changed: secretChanged } = mergeConnectionSecrets(
        storedSecrets,
        payload.secrets
      );
      for (const requiredKey of plugin.requiredSecretKeys ?? []) {
        if (!effectiveSecrets[requiredKey]) {
          throw new Error(`Missing required credential field: ${requiredKey}`);
        }
      }

      let remoteBotName = existing?.remote_bot_name ?? null;
      let remoteBotId = existing?.remote_bot_id ?? null;

      const existingConfig = existing
        ? parseConnectionConfig(existing.config_json, resolvedConnectionId, this.deps.logger)
        : null;
      const settingsChanged =
        !existingConfig ||
        JSON.stringify(existingConfig.settings) !== JSON.stringify(payload.config.settings);
      if ((!existing || secretChanged || settingsChanged) && plugin.testConnection) {
        const test = await plugin.testConnection(
          this.hostContext(botSessionId),
          payload.config,
          effectiveSecrets
        );
        if (!test.ok) {
          throw new Error(test.error || 'Failed to verify connector credentials');
        }
        if (test.remoteBotName) remoteBotName = test.remoteBotName;
        if (test.remoteBotId) remoteBotId = test.remoteBotId;
      }
      this.assertNotDisposed();

      if (payload.enabled && remoteBotId) {
        this.assertNoAccountConflict({
          botSessionId,
          botId,
          connectionId: resolvedConnectionId,
          pluginId: payload.config.pluginId,
          config: payload.config,
          remoteBotId,
        });
      }

      if ((secretChanged || !existing) && Object.keys(effectiveSecrets).length > 0) {
        await this.deps.secretStore.set(resolvedConnectionId, effectiveSecrets);
      }
      this.assertNotDisposed();

      const providerLabel = pluginDisplayName(this.deps.registry, payload.config.pluginId);
      const resolvedTitle =
        payload.title?.trim() ||
        existing?.title ||
        (remoteBotName ? `${providerLabel} · ${remoteBotName}` : providerLabel);

      const row: StoredConnectionRow = {
        id: resolvedConnectionId,
        bot_id: botId ?? existing?.bot_id ?? null,
        bot_session_id: botSessionId,
        owner_user_id: this.deps.userId,
        plugin_id: payload.config.pluginId,
        title: resolvedTitle,
        enabled: payload.enabled ? 1 : 0,
        config_json: serializedConfig,
        remote_bot_name: remoteBotName,
        remote_bot_id: remoteBotId,
        last_connected_at: existing?.last_connected_at ?? null,
        last_error: null,
        created_at: existing?.created_at ?? now,
        updated_at: now,
      };

      this.deps.connection.withImmediate(() => {
        if (payload.enabled) {
          this.assertNoAccountConflict({
            botSessionId,
            botId,
            connectionId: resolvedConnectionId,
            pluginId: payload.config.pluginId,
            config: payload.config,
            ...(remoteBotId ? { remoteBotId } : {}),
          });
        }
        this.deps.connection.raw
          .prepare(
            `INSERT INTO bot_connections (
              id, bot_id, bot_session_id, owner_user_id, plugin_id, title,
              enabled, config_json, remote_bot_name, remote_bot_id,
              last_connected_at, last_error, created_at, updated_at
            ) VALUES (
              @id, @bot_id, @bot_session_id, @owner_user_id, @plugin_id, @title,
              @enabled, @config_json, @remote_bot_name, @remote_bot_id,
              @last_connected_at, @last_error, @created_at, @updated_at
            )
            ON CONFLICT(id) DO UPDATE SET
              bot_id = COALESCE(excluded.bot_id, bot_connections.bot_id),
              bot_session_id = excluded.bot_session_id,
              title = excluded.title,
              enabled = excluded.enabled,
              config_json = excluded.config_json,
              remote_bot_name = COALESCE(excluded.remote_bot_name, bot_connections.remote_bot_name),
              remote_bot_id = COALESCE(excluded.remote_bot_id, bot_connections.remote_bot_id),
              last_error = NULL,
              updated_at = excluded.updated_at`
          )
          .run(row);
      });

      const saved = this.getRow(resolvedConnectionId)!;
      const activeHandle = this.activeHandles.get(resolvedConnectionId);
      const activeState = activeHandle?.getRuntimeStatus().state;
      const transportConfigUnchanged =
        Boolean(existing) &&
        !secretChanged &&
        !settingsChanged &&
        Boolean(existingConfig) &&
        existingConfig!.channel.enableDm === payload.config.channel.enableDm &&
        existingConfig!.channel.enableGroupAt === payload.config.channel.enableGroupAt &&
        (existingConfig!.channel.groupSessionScope ?? 'per_chat') ===
          (payload.config.channel.groupSessionScope ?? 'per_chat') &&
        Boolean(existing!.enabled) === payload.enabled;
      const canReuseLiveHandle =
        transportConfigUnchanged &&
        payload.enabled &&
        Boolean(activeHandle) &&
        (activeState === 'connected' || activeState === 'connecting');
      if (!canReuseLiveHandle) {
        await this.syncConnectionHandleUnlocked(saved);
      }

      return this.snapshotResponse(botSessionId, botId, {
        connectionId: resolvedConnectionId,
        ...(remoteBotName ? { remoteBotName } : {}),
        ...(remoteBotId ? { remoteBotId } : {}),
      });
    });
  }

  /**
   * Atomically patches non-secret channel routing settings under `connectionLocks`,
   * preserving `title`, `enabled`, `config.settings`, secrets, and `last_error`.
   */
  async handleUpdateChannelPolicy(
    botSessionId: SessionId,
    botId: BotId | null,
    args: {
      readonly connectionId?: string;
      readonly pluginId?: ConnectorPluginId;
      readonly patch: BotChannelSettingsPatch;
    }
  ): Promise<{
    readonly connectionId: string;
    readonly pluginId: ConnectorPluginId;
    readonly channel: BotChannelSettings;
  }> {
    this.assertNotDisposed();
    let targetConnectionId: string;
    if (args.connectionId) {
      const candidate = this.requireOwnedConnection(args.connectionId, botSessionId, botId);
      if (args.pluginId && candidate.plugin_id !== args.pluginId) {
        throw new Error(
          `Connection "${args.connectionId}" belongs to plugin "${candidate.plugin_id}", not "${args.pluginId}"`
        );
      }
      targetConnectionId = candidate.id;
    } else if (args.pluginId) {
      const matching = listConnectionRowsForBot(this.deps.connection, botSessionId, botId).filter(
        (row) => row.plugin_id === args.pluginId
      );
      if (matching.length === 0) {
        throw new Error(`No ${args.pluginId} connection found for this Bot`);
      }
      if (matching.length > 1) {
        throw new Error(
          `Multiple ${args.pluginId} connections found (${matching.map((row) => row.id).join(', ')}); pass connectionId explicitly`
        );
      }
      targetConnectionId = matching[0]!.id;
    } else {
      throw new Error('Provide connectionId or pluginId when updating channel policy');
    }

    return await this.lifecycle.track(
      withKeyedLock(this.connectionLocks, targetConnectionId, async () => {
        this.assertNotDisposed();
        const existing = this.requireOwnedConnection(targetConnectionId, botSessionId, botId);
        if (args.pluginId && existing.plugin_id !== args.pluginId) {
          throw new Error(
            `Connection "${targetConnectionId}" belongs to plugin "${existing.plugin_id}", not "${args.pluginId}"`
          );
        }
        const plugin = getChannelPlugin(this.deps.registry, existing.plugin_id);
        if (!plugin) {
          throw new Error(`Unsupported channel connector plugin: ${existing.plugin_id}`);
        }
        const existingConfig = parseConnectionConfig(
          existing.config_json,
          targetConnectionId,
          this.deps.logger
        );
        if (!existingConfig) {
          throw new Error(`Malformed connection config for "${targetConnectionId}"`);
        }
        const mergedChannel: BotChannelSettings = {
          ...existingConfig.channel,
          ...args.patch,
          allowedGroupIds: [
            ...new Set(args.patch.allowedGroupIds ?? existingConfig.channel.allowedGroupIds),
          ],
        };
        if (
          mergedChannel.groupSessionScope === 'per_thread' &&
          plugin.manifest?.channelUi?.supportsThreads === false
        ) {
          throw new Error(
            `Connector plugin "${existing.plugin_id}" does not support per_thread groupSessionScope`
          );
        }
        const nextConfig: BotConnectionConfig = {
          pluginId: existingConfig.pluginId,
          settings: { ...existingConfig.settings },
          channel: mergedChannel,
        };
        plugin.validateConnectionConfig(nextConfig);
        const now = this.deps.now();
        this.deps.connection.withImmediate(() => {
          this.deps.connection.raw
            .prepare(`UPDATE bot_connections SET config_json = ?, updated_at = ? WHERE id = ?`)
            .run(JSON.stringify(nextConfig), now, targetConnectionId);
        });

        const transportChanged =
          existingConfig.channel.enableDm !== mergedChannel.enableDm ||
          existingConfig.channel.enableGroupAt !== mergedChannel.enableGroupAt ||
          (existingConfig.channel.groupSessionScope ?? 'per_chat') !==
            (mergedChannel.groupSessionScope ?? 'per_chat');
        if (existing.enabled && transportChanged) {
          const updatedRow = this.getRow(targetConnectionId);
          if (updatedRow) {
            await this.syncConnectionHandleUnlocked(updatedRow);
          }
        }

        return {
          connectionId: targetConnectionId,
          pluginId: existing.plugin_id,
          channel: mergedChannel,
        };
      })
    );
  }

  async handleToggleConnection(
    botSessionId: SessionId,
    botId: BotId | null,
    connectionId: string,
    enabled: boolean
  ): Promise<SessionBotTriggersResponse> {
    this.assertNotDisposed();
    const run = () =>
      withKeyedLock(this.connectionLocks, connectionId, async () => {
        this.assertNotDisposed();
        const existing = this.requireOwnedConnection(connectionId, botSessionId, botId);
        const now = this.deps.now();
        this.deps.connection.withImmediate(() => {
          if (enabled) {
            const config = parseConnectionConfig(
              existing.config_json,
              connectionId,
              this.deps.logger
            );
            if (config) {
              this.assertNoAccountConflict({
                botSessionId,
                botId,
                connectionId,
                pluginId: config.pluginId,
                config,
                ...(existing.remote_bot_id ? { remoteBotId: existing.remote_bot_id } : {}),
              });
            }
          }
          this.deps.connection.raw
            .prepare(
              `UPDATE bot_connections
               SET bot_id = COALESCE(?, bot_id), enabled = ?, last_error = NULL, updated_at = ?
               WHERE id = ?`
            )
            .run(botId, enabled ? 1 : 0, now, connectionId);
        });
        const updated = this.getRow(connectionId)!;
        await this.syncConnectionHandleUnlocked(updated);
        return this.snapshotResponse(botSessionId, botId, { connectionId });
      });
    const pluginId = enabled ? this.getRow(connectionId)?.plugin_id : undefined;
    return await this.lifecycle.track(
      pluginId ? withKeyedLock(this.upsertQueues, pluginId, run) : run()
    );
  }

  async handleDeleteConnection(
    botSessionId: SessionId,
    botId: BotId | null,
    connectionId: string
  ): Promise<SessionBotTriggersResponse> {
    this.assertNotDisposed();
    return await this.lifecycle.track(
      withKeyedLock(this.connectionLocks, connectionId, async () => {
        this.assertNotDisposed();
        const existing = this.getRow(connectionId);
        if (existing && !rowBelongsToBot(existing, botSessionId, botId)) {
          throw new Error('Connection belongs to another Bot');
        }
        await this.stopConnectionHandle(connectionId);
        this.liveStatuses.delete(connectionId);
        await this.deps.secretStore.delete(connectionId);
        this.assertNotDisposed();

        const deletedContextSessionIds = deleteConnectionRecords(
          this.deps.connection,
          connectionId
        );

        for (const contextSessionId of deletedContextSessionIds) {
          await archiveSessionBestEffort(
            this.deps.manager,
            contextSessionId as SessionId,
            this.deps.logger,
            'bot-connections'
          );
        }
        return this.snapshotResponse(botSessionId, botId, { connectionId });
      })
    );
  }

  async handleConfirmPairing(
    botSessionId: SessionId,
    botId: BotId | null,
    connectionId: string,
    code: string,
    displayName?: string
  ): Promise<SessionBotTriggersResponse> {
    this.assertNotDisposed();
    return await this.lifecycle.track(
      withKeyedLock(this.connectionLocks, connectionId, async () => {
        this.assertNotDisposed();
        const existing = this.requireOwnedConnection(connectionId, botSessionId, botId);
        const outcome = confirmConnectionPairing(this.deps.connection, {
          connectionId,
          code,
          displayName,
          userId: this.deps.userId,
          now: this.deps.now(),
        });
        if (outcome.kind !== 'matched') {
          throw new Error(
            formatPairingFailureMessage(
              outcome,
              pluginDisplayName(this.deps.registry, existing.plugin_id)
            )
          );
        }

        const matched = outcome.candidate;

        const handle = this.activeHandles.get(connectionId);
        if (handle && matched.chat_id) {
          await handle.messenger
            .send({
              target: { kind: 'chat', chatId: matched.chat_id },
              text: '✅ 已完成 Lody 身份绑定！现在可以直接在这里向我发消息了。',
              idempotencyKey: `pair-ok:${matched.pairing_id}`,
            })
            .catch(() => {});
        }
        return this.snapshotResponse(botSessionId, botId, { connectionId });
      })
    );
  }

  async handleUnbindIdentity(
    botSessionId: SessionId,
    botId: BotId | null,
    connectionId: string,
    externalUserId: string
  ): Promise<SessionBotTriggersResponse> {
    this.assertNotDisposed();
    return await this.lifecycle.track(
      (async () => {
        this.requireOwnedConnection(connectionId, botSessionId, botId);
        const now = this.deps.now();
        this.deps.connection.withImmediate(() => {
          this.deps.connection.raw
            .prepare(
              `DELETE FROM bot_connector_identities WHERE connection_id = ? AND external_user_id = ?`
            )
            .run(connectionId, externalUserId);
          this.deps.connection.raw
            .prepare(`UPDATE bot_connections SET updated_at = ? WHERE id = ?`)
            .run(now, connectionId);
        });
        return this.snapshotResponse(botSessionId, botId, { connectionId });
      })()
    );
  }

  async handleResetChannelContext(
    botSessionId: SessionId,
    botId: BotId | null,
    connectionId: string,
    conversationKey: string
  ): Promise<SessionBotTriggersResponse> {
    this.assertNotDisposed();
    return await this.lifecycle.track(
      (async () => {
        this.requireOwnedConnection(connectionId, botSessionId, botId);
        const ctxRow = this.deps.connection.raw
          .prepare(
            `SELECT * FROM bot_channel_contexts WHERE connection_id = ? AND conversation_key = ?`
          )
          .get(connectionId, conversationKey) as StoredChannelContextRow | undefined;
        if (ctxRow) {
          this.deps.connection.withImmediate(() => {
            this.deps.connection.raw
              .prepare(`DELETE FROM bot_channel_inbound_turns WHERE context_session_id = ?`)
              .run(ctxRow.context_session_id);
            this.deps.connection.raw
              .prepare(
                `DELETE FROM bot_channel_contexts WHERE connection_id = ? AND conversation_key = ?`
              )
              .run(connectionId, conversationKey);
          });
          await archiveSessionBestEffort(
            this.deps.manager,
            ctxRow.context_session_id as SessionId,
            this.deps.logger,
            'bot-connections'
          );
        }
        return this.snapshotResponse(botSessionId, botId, { connectionId });
      })()
    );
  }

  private async handleIncomingInput(
    connectionId: string,
    input: ConnectorInput
  ): Promise<ExternalCardActionResponse | void> {
    if (!this.lifecycle.isRunning) return;
    if (input.kind === 'card_action') {
      return handleChannelCardAction(this.runtimeCtx, connectionId, input.action);
    }
    await this.handleConversationMessage(connectionId, input.message);
    return undefined;
  }

  /**
   * Inbound bidirectional IM conversation intake.
   *
   * Synchronously verifies the active connection and claims SQLite event dedup so the
   * transport (e.g. Feishu's 3-second WebSocket ACK deadline) acknowledges immediately,
   * then runs async lookup, pairing/auth gating, context creation, and turn enqueue as
   * lifecycle-tracked work that drains before `dispose()` closes SQLite.
   */
  async handleConversationMessage(
    connectionId: string,
    message: ExternalConversationMessage
  ): Promise<void> {
    if (!this.lifecycle.isRunning) return;
    const row = this.getRow(connectionId);
    if (!row || !row.enabled) return;

    const config = parseConnectionConfig(row.config_json, connectionId, this.deps.logger);
    if (!config) return;

    const { ref } = message;
    const dedupKeys = [
      `msg:${ref.messageId}`,
      ...(message.eventId ? [`evt:${message.eventId}`] : []),
    ];
    const now = this.deps.now();
    if (!claimInboundEventDedup(this.deps.connection, connectionId, dedupKeys, now)) {
      return;
    }

    this.lifecycle.track(
      this.processConversationMessage({
        connectionId,
        row,
        config,
        message,
        dedupKeys,
        now,
      }).catch((error) => {
        this.deps.logger.debug(
          `[bot-connections] Failed to process inbound message ${ref.messageId} on ${connectionId}: ${formatErrorMessage(error)}`
        );
      })
    );
  }

  private async processConversationMessage(args: {
    readonly connectionId: string;
    readonly row: StoredConnectionRow;
    readonly config: BotConnectionConfig;
    readonly message: ExternalConversationMessage;
    readonly dedupKeys: readonly string[];
    readonly now: number;
  }): Promise<void> {
    const { connectionId, row, config, message, dedupKeys, now } = args;
    const { ref } = message;
    let stagedTurn: { contextSessionId: SessionId; userTurnId: string } | null = null;
    let enqueued = false;
    try {
      const handle = this.activeHandles.get(connectionId);
      const providerLabel = pluginDisplayName(this.deps.registry, ref.pluginId);
      const preferQuoteReply =
        (config.channel.replyToMessage || ref.chatType === 'group') && Boolean(ref.messageId);
      const inboundThreadId = ref.chatType === 'group' ? ref.threadId : undefined;
      const sendDirectReply = (text: string, idempotencySuffix: string) =>
        sendDirectChannelReply(this.runtimeCtx, handle?.messenger, {
          connectionId,
          chatId: ref.chatId,
          messageId: ref.messageId,
          threadId: inboundThreadId,
          preferQuoteReply,
          text,
          idempotencySuffix,
        });

      // Fence on authoritative Workspace Flock host ownership BEFORE pairing/group side effects.
      const botId = (row.bot_id as BotId | null) ?? null;
      const hostStatus = await resolveBotHostStatus(
        this.deps.manager.repo,
        this.deps.workspaceId,
        this.deps.machineId,
        botId
      );
      if (hostStatus.kind !== 'hosted') {
        if (hostStatus.kind === 'moved') {
          this.lifecycle.track(this.syncConnectionHandle(row));
        } else if (!hostStatus.transient) {
          this.lifecycle.track(this.syncConnectionHandle(row));
          await sendDirectReply('当前 Bot 已归档或不可用，请在 Lody 中检查状态。', 'archived');
        }
        return;
      }
      const resolvedVerifiedBot: VerifiedWorkspaceBot | null = hostStatus.bot;
      const primarySessionId =
        resolvedVerifiedBot?.activeSessionId ?? (row.bot_session_id as SessionId);
      const ownerUserId = resolvedVerifiedBot?.ownerUserId ?? row.owner_user_id;
      const botName = resolvedVerifiedBot?.name || row.remote_bot_name || 'Bot';

      let recordedGroupTitle: string | undefined;
      const groupScopeId =
        ref.chatType === 'group' ? ref.groupScopeId?.trim() || ref.chatId : ref.chatId;
      if (ref.chatType === 'group') {
        recordedGroupTitle = await recordKnownGroup(this.deps.connection, handle, {
          connectionId,
          chatId: groupScopeId,
          tenantKey: ref.tenantKey,
          ...(ref.groupScopeTitle ? { knownTitle: ref.groupScopeTitle } : {}),
          now,
        });
      }

      const authScopes =
        ref.chatType === 'group' && ref.authScopeIds && ref.authScopeIds.length > 0
          ? ref.authScopeIds
          : [ref.chatId];
      const connOwnerUserId = ownerUserId || this.deps.userId;
      const auth = authorizeChannelActor(this.deps.connection, {
        connectionId,
        ownerUserId: connOwnerUserId,
        externalUserId: ref.senderId,
        tenantKey: ref.tenantKey,
        chatType: ref.chatType,
        scopeIds: authScopes,
        allowedGroupIds: config.channel.allowedGroupIds,
      });
      const { identity, hasBoundOwner, isAuthorizedGroup } = auth;
      if (identity && ref.chatType === 'p2p') {
        updateBoundIdentityDmChat(this.deps.connection, identity, ref.chatId);
      }

      if (!identity && !isAuthorizedGroup) {
        if (ref.chatType === 'group') {
          await sendDirectReply(
            hasBoundOwner
              ? `当前群聊尚未向群成员开放使用权限，请 Bot 管理员在 Lody → 连接器 → ${providerLabel} 中开启该群授权。`
              : `请先在 ${providerLabel} 私聊中向我发送任意消息完成管理员身份绑定，绑定后即可在群聊中 @我 使用。`,
            hasBoundOwner ? 'group-unauthorized' : 'group-pair-dm-only'
          );
          return;
        }

        const pairing = issueOrReusePairingCode(this.deps.connection, {
          connectionId,
          pluginId: ref.pluginId,
          tenantKey: ref.tenantKey,
          externalUserId: ref.senderId,
          chatId: ref.chatId,
          now,
        });
        await sendDirectReply(
          [
            '请先在 Lody 中完成身份绑定才能使用此 Bot。',
            `配对码：${pairing.code}（10 分钟内有效）`,
            `路径：打开 Lody → 当前 Bot → 右侧「连接器」→ ${providerLabel} → 输入配对码确认。`,
          ].join('\n'),
          'pair'
        );
        return;
      }

      const isOwner = Boolean(
        identity &&
        identity.lody_user_id === ownerUserId &&
        identity.lody_user_id === this.deps.userId
      );
      if (config.channel.accessPolicy === 'owner_only' && !isOwner && !isAuthorizedGroup) {
        await sendDirectReply(
          ref.chatType === 'group'
            ? `当前群聊尚未向群成员开放使用权限，请 Bot 管理员在 Lody → 连接器 → ${providerLabel} 中开启该群授权。`
            : `当前 ${providerLabel} 连接仅限 Bot 主人使用，未向其他成员开放执行权限。`,
          'denied'
        );
        return;
      }

      if (!SUPPORTED_INBOUND_MESSAGE_TYPES.has(message.messageType)) {
        await sendDirectReply(
          '当前渠道暂不支持该类型消息，请发送文字、图片、文件、视频、语音或合并转发消息。',
          'unsupported'
        );
        return;
      }
      const quoteMessageId =
        ref.parentMessageId && ref.parentMessageId !== ref.messageId
          ? ref.parentMessageId
          : ref.rootMessageId && ref.rootMessageId !== ref.messageId
            ? ref.rootMessageId
            : undefined;
      const isMergeForward = message.messageType === 'merge_forward';
      let hasUserText = Boolean(message.text.trim());
      const directAttachments = message.attachments ?? [];
      const hasDirectAttachments = directAttachments.length > 0;
      const emptyTextPrompt =
        ref.chatType === 'group'
          ? '请在 @我 时附带具体文字、图片或文件等内容。'
          : '当前渠道暂不支持空消息，请发送文字、图片、文件、视频、语音或合并转发消息。';
      if (
        !hasUserText &&
        !hasDirectAttachments &&
        !isMergeForward &&
        !message.quotedMessage &&
        !quoteMessageId
      ) {
        await sendDirectReply(emptyTextPrompt, 'empty-text');
        return;
      }

      const primary = await resolveActivePrimaryBotSession(this.deps.manager, primarySessionId);
      if (!primary.ok) {
        const unavailable = formatPrimarySessionUnavailableReason(primary.reason);
        await sendDirectReply(unavailable.text, unavailable.suffix);
        return;
      }

      const fireAckReaction = () => {
        const ackEmoji = getChannelPlugin(this.deps.registry, ref.pluginId)?.ackReactionEmoji;
        if (!ackEmoji || !handle?.messenger.addReaction || !ref.messageId) return;
        void handle.messenger
          .addReaction({ chatId: ref.chatId, messageId: ref.messageId, emoji: ackEmoji })
          .catch((error) => {
            this.deps.logger.debug(
              `[bot-connections] Failed to add inbound reaction on ${connectionId}: ${formatErrorMessage(error)}`
            );
          });
      };

      const ackFiredInitially = Boolean(
        hasUserText || hasDirectAttachments || message.quotedMessage
      );
      if (ackFiredInitially) {
        fireAckReaction();
      }

      let effectiveMessage = message;
      if (isMergeForward && !hasUserText && handle?.messenger?.getMessage) {
        const expanded = await handle.messenger
          .getMessage({ chatId: ref.chatId, messageId: ref.messageId })
          .catch((error) => {
            this.deps.logger.debug(
              `[bot-connections] Failed to expand merge_forward message ${ref.messageId} on ${connectionId}: ${formatErrorMessage(error)}`
            );
            return undefined;
          });
        const expandedText = expanded?.text?.trim() || '[合并转发消息]';
        effectiveMessage = { ...effectiveMessage, text: expandedText };
        hasUserText = Boolean(expandedText);
      } else if (isMergeForward && !hasUserText) {
        effectiveMessage = { ...effectiveMessage, text: '[合并转发消息]' };
        hasUserText = true;
      }

      if (!effectiveMessage.quotedMessage && quoteMessageId && handle?.messenger?.getMessage) {
        const quoted = await handle.messenger
          .getMessage({ chatId: ref.chatId, messageId: quoteMessageId })
          .catch((error) => {
            this.deps.logger.debug(
              `[bot-connections] Failed to fetch quoted message ${quoteMessageId} on ${connectionId}: ${formatErrorMessage(error)}`
            );
            return undefined;
          });
        if (quoted) {
          effectiveMessage = { ...effectiveMessage, quotedMessage: quoted };
        }
      }

      // Abort before enqueueing or sending terminal error replies if disposal interrupted async I/O,
      // so the outer catch rolls back claimed dedup keys cleanly for next restart.
      if (!this.lifecycle.isRunning) {
        throw new Error('Connection runtime disposing');
      }

      if (!hasUserText && !hasDirectAttachments && !effectiveMessage.quotedMessage) {
        await sendDirectReply(emptyTextPrompt, 'empty-text');
        return;
      }
      if (!ackFiredInitially) {
        fireAckReaction();
      }

      const latestRow = this.getRow(connectionId);
      if (!latestRow || !latestRow.enabled) return;

      const effectiveBotId =
        botId ??
        (await resolveBotIdForSession(this.deps.manager, this.deps.workspaceId, primarySessionId));
      const verifiedBot =
        resolvedVerifiedBot ??
        (effectiveBotId
          ? verifyWorkspaceBot(
              await readWorkspaceBotByIdFromRepo(
                this.deps.manager.repo,
                this.deps.workspaceId,
                effectiveBotId
              ),
              this.deps.workspaceId
            )
          : null);
      const botMemory = verifiedBot && !verifiedBot.isArchived ? verifiedBot.memory : undefined;
      const { ctxRow, contextMeta } = await this.ensureChannelContextSession({
        connectionRow: latestRow,
        primaryMeta: primary.meta,
        botId: effectiveBotId,
        botName,
        identity,
        resolvedGroupTitle: recordedGroupTitle,
        message: effectiveMessage,
      });

      const contextSessionId = ctxRow.context_session_id as SessionId;
      const quotedAttachments = effectiveMessage.quotedMessage?.attachments ?? [];
      const ingested = await this.ingestInboundAttachments({
        connectionId,
        chatId: ref.chatId,
        contextSessionId,
        messenger: handle?.messenger,
        messageAttachments: effectiveMessage.attachments ?? [],
        quotedAttachments,
      });

      if (!this.lifecycle.isRunning) {
        throw new Error('Connection runtime disposing');
      }

      const terminalMediaFailure = resolveInboundMediaFailure({
        hasUserText,
        directAttachments,
        quotedText: effectiveMessage.quotedMessage?.text ?? '',
        quotedAttachments,
        images: ingested.images,
        files: ingested.files,
      });
      if (terminalMediaFailure) {
        const pluginPermissionHint =
          terminalMediaFailure.code === 'permission_denied'
            ? (terminalMediaFailure.permissionHint ??
              getChannelPlugin(this.deps.registry, ref.pluginId)?.formatMediaPermissionHint({
                direction: 'inbound',
                bucket: terminalMediaFailure.bucket,
              }))
            : undefined;
        await sendDirectReply(
          formatInboundMediaFailureReply(
            terminalMediaFailure.bucket,
            providerLabel,
            terminalMediaFailure.code,
            pluginPermissionHint
          ),
          terminalMediaFailure.suffix
        );
        return;
      }

      const rawPrompt = formatBotChannelMessagePrompt({
        message: effectiveMessage,
        verifiedOwner: isOwner,
        images: {
          messageCount: ingested.images.attachedMessageCount,
          quotedCount: ingested.images.attachedQuotedCount,
          warnings: ingested.images.warnings,
        },
        files: {
          messageCount: ingested.files.attachedMessageCount,
          quotedCount: ingested.files.attachedQuotedCount,
          warnings: ingested.files.warnings,
        },
      });
      const turnNow = this.deps.now();
      const userTurnId = randomUUID();
      const workItemId =
        ctxRow.work_item_id || `ch_${connectionId.slice(0, 16)}_${contextSessionId.slice(0, 8)}`;

      const activeThreadWorkHint = effectiveBotId
        ? await Promise.race<string | null>([
            (async () => {
              try {
                const [items, aliveSessions] = await Promise.all([
                  readBotWorkItemsFromRepo(
                    this.deps.manager.repo,
                    this.deps.workspaceId,
                    effectiveBotId
                  ),
                  listAliveSessionMetas(this.deps.manager),
                ]);
                const activeChild = aliveSessions
                  .map((row) => row.meta)
                  .find(
                    (meta) =>
                      !meta.isArchived &&
                      (meta.openedBySessionId === contextSessionId ||
                        meta.workItemId === workItemId)
                  );
                if (!activeChild) return null;
                const matchedItem =
                  items[activeChild.workItemId ?? activeChild.id] ?? items[workItemId];
                if (matchedItem?.stage === 'done') return null;
                return formatBotActiveThreadWorkHint({
                  childSessionId: activeChild.id,
                  title: activeChild.title ?? matchedItem?.title,
                  stage: matchedItem?.stage,
                  status: activeChild.status?.type,
                });
              } catch {
                return null;
              }
            })(),
            new Promise<null>((resolve) => {
              const timer = setTimeout(() => resolve(null), 1500);
              timer.unref?.();
            }),
          ])
        : null;
      const prompt = activeThreadWorkHint ? `${activeThreadWorkHint}\n${rawPrompt}` : rawPrompt;

      if (effectiveBotId) {
        const firstAttachment = ingested.attachments[0];
        const attachmentSummaryLabel = firstAttachment
          ? firstAttachment.type === 'image'
            ? '[图片]'
            : `[文件: ${firstAttachment.fileName}]`
          : '';
        await upsertBotWorkItemBestEffort({
          manager: this.deps.manager,
          workspaceId: this.deps.workspaceId,
          botId: effectiveBotId,
          workItemId,
          logger: this.deps.logger,
          tag: 'bot-connections',
          updater: (existing) => ({
            id: workItemId,
            title: ctxRow.title,
            stage: 'working',
            origin: 'channel',
            pluginId: ref.pluginId,
            contextSessionId,
            summary: summarizeSingleLine(
              effectiveMessage.text.trim() ||
                attachmentSummaryLabel ||
                effectiveMessage.quotedMessage?.text ||
                '',
              240
            ),
            progressNote: `Processing ${providerLabel} message…`,
            mode: existing?.mode ?? 'delegated',
            createdAt: existing?.createdAt ?? turnNow,
            updatedAt: turnNow,
          }),
        });
      }

      stageChannelInboundTurn(this.deps.connection, {
        connectionId,
        conversationKey: ref.conversationKey,
        contextSessionId,
        primarySessionId,
        messageId: ref.messageId,
        threadId: inboundThreadId ?? null,
        updateContextThreadId: true,
        userTurnId,
        workItemId,
        now: turnNow,
      });
      stagedTurn = { contextSessionId, userTurnId };

      await enqueueBotSessionTurn({
        manager: this.deps.manager,
        workspaceId: this.deps.workspaceId,
        bot: verifiedBot,
        sessionId: contextSessionId,
        machineId: this.deps.machineId,
        meta: { ...contextMeta, cliType: primary.cliType, agentType: primary.agentType },
        userId: ownerUserId,
        prompt,
        ...(ingested.attachments.length > 0 ? { attachments: ingested.attachments } : {}),
        operationId: `channel:${connectionId}:${ref.messageId}`,
        userTurnId,
        now: turnNow,
        historySource: { sessionId: primarySessionId, meta: primary.meta },
        overrides: { memory: botMemory },
        onEnqueued: () => {
          enqueued = true;
        },
        enqueueSessionCheck: this.deps.enqueueSessionCheck,
      });
    } catch (error) {
      if (!enqueued) {
        releaseInboundEventDedup(this.deps.connection, connectionId, dedupKeys, this.deps.logger);
        if (stagedTurn && this.deps.connection.raw.open) {
          const turnToDelete = stagedTurn;
          try {
            this.deps.connection.withImmediate(() => {
              this.deps.connection.raw
                .prepare(
                  `DELETE FROM bot_channel_inbound_turns
                   WHERE context_session_id = ? AND user_turn_id = ?`
                )
                .run(turnToDelete.contextSessionId, turnToDelete.userTurnId);
            });
          } catch (cleanupError) {
            this.deps.logger.debug(
              `[bot-connections] Failed to clean up staged inbound turn ${turnToDelete.userTurnId}: ${formatErrorMessage(cleanupError)}`
            );
          }
        }
      }
      throw error;
    }
  }

  private async ingestInboundMediaBucket(args: {
    readonly bucket: InboundMediaBucketKind;
    readonly connectionId: string;
    readonly chatId: string;
    readonly contextSessionId: SessionId;
    readonly messenger: ConnectorConnectionHandle['messenger'] | undefined;
    readonly directRefs: readonly ExternalMessageAttachmentRef[];
    readonly quotedRefs: readonly ExternalMessageAttachmentRef[];
  }): Promise<InboundMediaBucketOutcome> {
    const policy = INBOUND_MEDIA_POLICIES[args.bucket];
    const deduped: Array<{ ref: ExternalMessageAttachmentRef; source: 'message' | 'quoted' }> = [];
    const seen = new Set<string>();
    const addRefs = (
      refs: readonly ExternalMessageAttachmentRef[],
      source: 'message' | 'quoted'
    ) => {
      for (const ref of refs) {
        const key = `${ref.messageId}:${ref.resourceKey}`;
        if (seen.has(key)) continue;
        seen.add(key);
        deduped.push({ ref, source });
      }
    };
    addRefs(args.directRefs, 'message');
    addRefs(args.quotedRefs, 'quoted');

    if (deduped.length === 0) {
      return { items: [], attachedMessageCount: 0, attachedQuotedCount: 0, warnings: [] };
    }

    const candidates = deduped.slice(0, policy.maxCount);
    const omittedCount = deduped.length - candidates.length;
    const warnings: string[] = [];
    if (omittedCount > 0) {
      warnings.push(
        `${omittedCount} additional ${policy.omittedNoun} omitted (max ${policy.maxCount} per message)`
      );
    }

    const downloadMedia = args.messenger?.downloadMedia;
    const mediaStore = this.deps.mediaStore;
    if (!downloadMedia || !mediaStore) {
      const hasDirect = candidates.some((c) => c.source === 'message');
      const hasQuoted = candidates.some((c) => c.source === 'quoted');
      return {
        items: [],
        attachedMessageCount: 0,
        attachedQuotedCount: 0,
        warnings: [...warnings, `Channel ${policy.enNoun} storage is unavailable on this host`],
        ...(hasDirect ? { firstDirectFailureCode: 'download_failed' as const } : {}),
        ...(hasQuoted ? { firstQuotedFailureCode: 'download_failed' as const } : {}),
      };
    }

    type SlotOutcome =
      | { ok: true; source: 'message' | 'quoted'; block: SessionInputAttachment }
      | {
          ok: false;
          source: 'message' | 'quoted';
          code?: ConnectorMediaErrorCode;
          permissionHint?: string;
        };

    const outcomes: Array<SlotOutcome | undefined> = new Array(candidates.length);
    let cursor = 0;
    const workerCount = Math.min(policy.concurrency, candidates.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < candidates.length) {
          const index = cursor;
          cursor += 1;
          const entry = candidates[index]!;
          try {
            const downloaded = await downloadMedia({
              chatId: args.chatId,
              ref: entry.ref,
              maxBytes: policy.maxBytes,
            });
            const media =
              downloaded.kind === 'image' && entry.ref.fileName
                ? { ...downloaded, fileName: entry.ref.fileName }
                : downloaded;
            const stored = await mediaStore.storeInbound({
              sessionId: args.contextSessionId,
              media,
            });
            const block: SessionInputAttachment =
              stored.kind === 'image' ? { type: 'image', ...stored.payload } : stored.payload;
            outcomes[index] = { ok: true, source: entry.source, block };
          } catch (error) {
            const code = error instanceof ConnectorMediaError ? error.code : 'download_failed';
            const permissionHint =
              error instanceof ConnectorMediaError && error.code === 'permission_denied'
                ? error.userHint
                : undefined;
            this.deps.logger.warn(
              `[bot-connections] Failed to ingest inbound ${policy.enNoun} ${entry.ref.resourceKey} on ${args.connectionId}: ${formatErrorMessage(error)}`
            );
            outcomes[index] = {
              ok: false,
              source: entry.source,
              code,
              ...(permissionHint ? { permissionHint } : {}),
            };
          }
        }
      })
    );

    const items: SessionInputAttachment[] = [];
    let attachedMessageCount = 0;
    let attachedQuotedCount = 0;
    let firstDirectFailureCode: ConnectorMediaErrorCode | undefined;
    let firstDirectPermissionHint: string | undefined;
    let firstQuotedFailureCode: ConnectorMediaErrorCode | undefined;
    let firstQuotedPermissionHint: string | undefined;
    const warningSet = new Set(warnings);

    for (const outcome of outcomes) {
      if (!outcome) continue;
      if (outcome.ok) {
        items.push(outcome.block);
        if (outcome.source === 'message') attachedMessageCount += 1;
        else attachedQuotedCount += 1;
      } else {
        if (outcome.source === 'message' && !firstDirectFailureCode) {
          firstDirectFailureCode = outcome.code;
          firstDirectPermissionHint = outcome.permissionHint;
        }
        if (outcome.source === 'quoted' && !firstQuotedFailureCode) {
          firstQuotedFailureCode = outcome.code;
          firstQuotedPermissionHint = outcome.permissionHint;
        }
        const warning = formatInboundMediaWarning(args.bucket, outcome.source, outcome.code);
        if (!warningSet.has(warning)) {
          warningSet.add(warning);
          warnings.push(warning);
        }
      }
    }

    return {
      items,
      attachedMessageCount,
      attachedQuotedCount,
      warnings,
      ...(firstDirectFailureCode ? { firstDirectFailureCode } : {}),
      ...(firstDirectPermissionHint ? { firstDirectPermissionHint } : {}),
      ...(firstQuotedFailureCode ? { firstQuotedFailureCode } : {}),
      ...(firstQuotedPermissionHint ? { firstQuotedPermissionHint } : {}),
    };
  }

  private async ingestInboundAttachments(args: {
    readonly connectionId: string;
    readonly chatId: string;
    readonly contextSessionId: SessionId;
    readonly messenger: ConnectorConnectionHandle['messenger'] | undefined;
    readonly messageAttachments: readonly ExternalMessageAttachmentRef[];
    readonly quotedAttachments: readonly ExternalMessageAttachmentRef[];
  }): Promise<{
    readonly attachments: SessionInputAttachment[];
    readonly images: InboundMediaBucketOutcome;
    readonly files: InboundMediaBucketOutcome;
  }> {
    const [images, files] = await Promise.all([
      this.ingestInboundMediaBucket({
        bucket: 'image',
        connectionId: args.connectionId,
        chatId: args.chatId,
        contextSessionId: args.contextSessionId,
        messenger: args.messenger,
        directRefs: args.messageAttachments.filter((a) => a.kind === 'image'),
        quotedRefs: args.quotedAttachments.filter((a) => a.kind === 'image'),
      }),
      this.ingestInboundMediaBucket({
        bucket: 'file',
        connectionId: args.connectionId,
        chatId: args.chatId,
        contextSessionId: args.contextSessionId,
        messenger: args.messenger,
        directRefs: args.messageAttachments.filter((a) => a.kind !== 'image'),
        quotedRefs: args.quotedAttachments.filter((a) => a.kind !== 'image'),
      }),
    ]);
    return {
      attachments: [...images.items, ...files.items],
      images,
      files,
    };
  }

  private ensureChannelContextSession(args: {
    connectionRow: StoredConnectionRow;
    primaryMeta: SessionMeta;
    botId: BotId | null;
    botName: string;
    identity?: StoredIdentityRow;
    resolvedGroupTitle?: string;
    message: ExternalConversationMessage;
  }): Promise<{ ctxRow: StoredChannelContextRow; contextMeta: SessionMeta }> {
    return withKeyedLock(
      this.conversationLocks,
      `${args.connectionRow.id}:${args.message.ref.conversationKey}`,
      () => this.ensureChannelContextSessionUnlocked(args)
    );
  }

  private async ensureChannelContextSessionUnlocked(args: {
    connectionRow: StoredConnectionRow;
    primaryMeta: SessionMeta;
    botId: BotId | null;
    botName: string;
    identity?: StoredIdentityRow;
    resolvedGroupTitle?: string;
    message: ExternalConversationMessage;
  }): Promise<{ ctxRow: StoredChannelContextRow; contextMeta: SessionMeta }> {
    const { connectionRow, primaryMeta, botId, botName, identity, resolvedGroupTitle, message } =
      args;
    const { ref } = message;
    const now = this.deps.now();

    const existing = this.deps.connection.raw
      .prepare(
        `SELECT * FROM bot_channel_contexts WHERE connection_id = ? AND conversation_key = ?`
      )
      .get(connectionRow.id, ref.conversationKey) as StoredChannelContextRow | undefined;

    if (existing) {
      const meta = await readAliveSessionMeta(
        this.deps.manager,
        existing.context_session_id as SessionId
      );
      if (meta) return { ctxRow: existing, contextMeta: meta };
    }

    const senderLabel = identity?.display_name?.trim() || maskExternalId(ref.senderId);
    const providerLabel = pluginDisplayName(this.deps.registry, ref.pluginId);
    const groupScopeId = ref.chatType === 'group' ? ref.groupScopeId?.trim() || ref.chatId : null;
    const refThreadId = ref.chatType === 'group' ? ref.threadId : undefined;
    const isThreadContext = Boolean(
      ref.chatType === 'group' && refThreadId && ref.conversationKey.startsWith('thread:')
    );
    const groupTitle =
      resolvedGroupTitle ??
      (ref.chatType === 'group' ? ref.groupScopeTitle : undefined) ??
      (ref.chatType === 'group'
        ? await this.activeHandles
            .get(connectionRow.id)
            ?.messenger.getChatTitle?.(ref.chatId)
            .catch(() => undefined)
        : undefined);
    const groupLabel = groupTitle?.trim() || maskExternalId(ref.chatId) || botName;
    const channelTitle =
      ref.chatType === 'p2p'
        ? `${providerLabel} DM · ${senderLabel}`.slice(0, 140)
        : isThreadContext
          ? `${providerLabel} Thread · ${groupLabel}`.slice(0, 140)
          : `${providerLabel} Group · ${groupLabel}`.slice(0, 140);

    const { sessionId: contextSessionId, meta: contextMeta } = await createHiddenBotContextSession({
      manager: this.deps.manager,
      machineId: this.deps.machineId,
      ownerUserId: connectionRow.owner_user_id,
      primaryMeta,
      botId,
      contextKind: 'channel',
      contextKey: `channel:${connectionRow.id}:${ref.conversationKey}`,
      title: channelTitle,
      now,
    });
    const workItemId = `ch_${connectionRow.id.slice(0, 16)}_${contextSessionId.slice(0, 8)}`;

    const ctxRow: StoredChannelContextRow = {
      connection_id: connectionRow.id,
      conversation_key: ref.conversationKey,
      context_session_id: contextSessionId,
      bot_id: botId,
      primary_session_id: primaryMeta.id,
      plugin_id: ref.pluginId,
      tenant_key: ref.tenantKey,
      chat_id: ref.chatId,
      group_scope_id: groupScopeId,
      chat_type: ref.chatType,
      thread_id: refThreadId ?? null,
      external_user_id: ref.senderId,
      title: channelTitle,
      last_inbound_message_id: ref.messageId,
      last_inbound_user_turn_id: null,
      work_item_id: workItemId,
      turn_count: 0,
      created_at: now,
      last_used_at: now,
    };

    this.deps.connection.withImmediate(() => {
      this.deps.connection.raw
        .prepare(
          `INSERT OR REPLACE INTO bot_channel_contexts (
            connection_id, conversation_key, context_session_id, bot_id, primary_session_id,
            plugin_id, tenant_key, chat_id, group_scope_id, chat_type, thread_id, external_user_id, title,
            last_inbound_message_id, last_inbound_user_turn_id, work_item_id,
            turn_count, created_at, last_used_at
          ) VALUES (
            @connection_id, @conversation_key, @context_session_id, @bot_id, @primary_session_id,
            @plugin_id, @tenant_key, @chat_id, @group_scope_id, @chat_type, @thread_id, @external_user_id, @title,
            @last_inbound_message_id, @last_inbound_user_turn_id, @work_item_id,
            @turn_count, @created_at, @last_used_at
          )`
        )
        .run(ctxRow);
    });

    return { ctxRow, contextMeta };
  }

  /**
   * Immediately delivers one `lody_bot_send_message` bubble to the originating external IM
   * chat mid-turn so the user gets instant acknowledgements without waiting for turn end.
   * Deduplicated by `msg:<messageId>` so `handleTurnOutcome` never double-sends it.
   */
  async deliverChannelBotMessage(args: {
    sessionId: SessionId;
    turnId?: string;
    messageId: string;
    body: string;
    attachments?: readonly ChannelAttachment[];
    card?: BotProactiveCardSpec;
  }): Promise<boolean> {
    if (this.lifecycle.isDisposingOrDisposed) return false;
    return await this.lifecycle.track(deliverChannelBotMessageImpl(this.runtimeCtx, args));
  }

  /**
   * Delivers remaining explicit Bot messages to their originating IM conversation once,
   * skipping bubbles already delivered mid-turn.
   */
  async handleTurnOutcome(input: BotTurnOutcomeInput): Promise<boolean> {
    if (this.lifecycle.isDisposingOrDisposed) return false;
    return await this.lifecycle.track(deliverChannelTurnOutcome(this.runtimeCtx, input));
  }

  /** Verifies that `connectionId` exists and belongs to the given Bot. */
  connectionBelongsToBot(
    connectionId: string,
    botSessionId: SessionId,
    botId: BotId | null
  ): boolean {
    const row = this.getRow(connectionId);
    return row ? rowBelongsToBot(row, botSessionId, botId) : false;
  }

  /** Best-effort discovery of joined group chats for all active connections on a Bot. */
  async refreshDiscoveredGroups(botSessionId: SessionId, botId: BotId | null): Promise<void> {
    if (this.lifecycle.isDisposingOrDisposed) return;
    await this.lifecycle.track(
      (async () => {
        const rows = listConnectionRowsForBot(this.deps.connection, botSessionId, botId);
        const now = this.deps.now();
        for (const row of rows) {
          if (this.lifecycle.isDisposingOrDisposed) return;
          if (!row.enabled) continue;
          const listChats = this.activeHandles.get(row.id)?.messenger?.listChats;
          if (!listChats) continue;
          const chats = await listChats().catch(() => []);
          if (this.lifecycle.isDisposingOrDisposed) return;
          if (chats.length === 0) continue;
          this.deps.connection.withImmediate(() => {
            const stmt = this.deps.connection.raw.prepare(
              `INSERT INTO bot_connector_groups (connection_id, chat_id, tenant_key, title, last_seen_at)
               VALUES (?, ?, '', ?, ?)
               ON CONFLICT(connection_id, chat_id) DO UPDATE SET
                 title = COALESCE(excluded.title, bot_connector_groups.title),
                 last_seen_at = MAX(bot_connector_groups.last_seen_at, excluded.last_seen_at)`
            );
            for (const chat of chats) {
              const cleanId = chat.chatId.trim();
              if (!cleanId) continue;
              stmt.run(row.id, cleanId, chat.title?.trim() || null, now);
            }
            pruneKnownGroups(this.deps.connection.raw, row.id);
          });
        }
      })()
    );
  }

  /**
   * Proactively pushes a formatted summary to a configured channel target belonging
   * to the same Bot, with per-key idempotency.
   */
  async deliverProactiveMessage(args: {
    botSessionId: SessionId;
    botId: BotId | null;
    target: BotTriggerDeliveryTarget;
    text: string;
    card?: ConnectorOutboundRichCard;
    attachments?: readonly ChannelAttachment[];
    sourceSessionId?: SessionId;
    idempotencyKey: string;
  }): Promise<{ ok: boolean; remoteMessageId?: string; error?: string }> {
    if (this.lifecycle.isDisposingOrDisposed)
      return { ok: false, error: 'Connection runtime disposed' };
    return await this.lifecycle.track(deliverProactiveChannelMessage(this.runtimeCtx, args));
  }
}
