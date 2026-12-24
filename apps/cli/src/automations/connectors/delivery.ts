import {
  SESSION_IMAGE_MAX_COUNT,
  type BotId,
  type BotProactiveCardSpec,
  type BotTriggerDeliveryTarget,
  type ConnectorPluginId,
  type SessionId,
} from '@lody/shared';
import type { OrchestrationConnection } from '@/orchestration/platform/database';
import { formatErrorMessage } from '@/utils/format-error';
import { registerInteractiveCardActions } from './card-actions';
import {
  extractAssistantTurnOutcome,
  pruneRowsByLimit,
  rowBelongsToBot,
  summarizeSingleLine,
  upsertBotWorkItemBestEffort,
  type BotTurnOutcomeInput,
  type ExtractedAssistantReply,
} from './dispatch';
import {
  findChannelContextBySession,
  getConnectionRow,
  parseConnectionConfig,
  pluginDisplayName,
  type ChannelRuntimeContext,
} from './pairing';
import type { StoredChannelContextRow, StoredIdentityRow } from './schema';
import {
  ConnectorMediaError,
  type BotOutboundImageRef,
  type ConnectorMessenger,
  type ConnectorOutboundRichCard,
} from './types';

const DELIVERIES_RETENTION_PER_CONNECTION = 2_000;

function formatBotMessageText(body: string, card?: BotProactiveCardSpec): string {
  const parts: string[] = [];
  if (body.trim()) parts.push(body.trim());
  if (card) {
    const cardLines: string[] = [];
    if (card.title?.trim() && !body.includes(card.title.trim())) {
      cardLines.push(card.title.trim());
    }
    if (card.summary?.trim() && !body.includes(card.summary.trim())) {
      cardLines.push(card.summary.trim());
    }
    if (cardLines.length > 0) parts.push(cardLines.join('\n'));
  }
  return parts.join('\n\n').trim();
}

function formatOutboundReplyText(
  extracted: ExtractedAssistantReply,
  outcomeKind: BotTurnOutcomeInput['outcomeKind'],
  errorMessage?: string
): string {
  if (outcomeKind === 'failed' || outcomeKind === 'unknown') {
    const detail = errorMessage?.trim() || extracted.body.trim();
    return detail ? `处理消息时遇到错误：${detail}` : '处理消息时遇到错误，请在 Lody 中查看详情。';
  }
  return formatBotMessageText(extracted.body, extracted.card);
}

function pruneDeliveriesForConnection(
  db: OrchestrationConnection['raw'],
  connectionId: string
): void {
  pruneRowsByLimit(
    db,
    'bot_channel_deliveries',
    'rowid',
    'created_at DESC, rowid DESC',
    `connection_id = ? AND status != 'pending'`,
    [connectionId],
    DELIVERIES_RETENTION_PER_CONNECTION
  );
}

function claimChannelDelivery(
  connection: OrchestrationConnection,
  args: {
    readonly contextSessionId: string;
    readonly deliveryKey: string;
    readonly connectionId: string;
    readonly chatId: string;
    readonly now: number;
  }
): boolean {
  return connection.withImmediate(() => {
    const res = connection.raw
      .prepare(
        `INSERT OR IGNORE INTO bot_channel_deliveries (
          context_session_id, assistant_turn_id, connection_id, chat_id, status, created_at
        ) VALUES (?, ?, ?, ?, 'pending', ?)`
      )
      .run(args.contextSessionId, args.deliveryKey, args.connectionId, args.chatId, args.now);
    if (res.changes > 0) {
      pruneDeliveriesForConnection(connection.raw, args.connectionId);
    }
    return res.changes > 0;
  });
}

function updateChannelDelivery(
  connection: OrchestrationConnection,
  args: {
    readonly contextSessionId: string;
    readonly deliveryKey: string;
    readonly remoteMessageId?: string | null;
    readonly status: 'sent' | 'failed' | 'skipped';
    readonly error?: string | null;
  }
): void {
  connection.withImmediate(() => {
    connection.raw
      .prepare(
        `UPDATE bot_channel_deliveries
         SET remote_message_id = ?, status = ?, error = ?
         WHERE context_session_id = ? AND assistant_turn_id = ?`
      )
      .run(
        args.remoteMessageId ?? null,
        args.status,
        args.error ?? null,
        args.contextSessionId,
        args.deliveryKey
      );
  });
}

export async function sendDirectChannelReply(
  ctx: Pick<ChannelRuntimeContext, 'logger'>,
  messenger: ConnectorMessenger | undefined,
  args: {
    readonly connectionId: string;
    readonly chatId: string;
    readonly messageId?: string;
    readonly threadId?: string;
    readonly preferQuoteReply: boolean;
    readonly text: string;
    readonly idempotencySuffix: string;
  }
): Promise<void> {
  if (!messenger) return;
  const idempotencyKey = `${args.connectionId}:${args.messageId ?? ''}:${args.idempotencySuffix}`;
  try {
    if (args.preferQuoteReply && args.messageId) {
      await messenger.replyMessage({
        messageId: args.messageId,
        text: args.text,
        ...(args.threadId ? { replyInThread: true } : {}),
        idempotencyKey,
      });
      return;
    }
    await messenger.sendMessage({ chatId: args.chatId, text: args.text, idempotencyKey });
  } catch (error) {
    ctx.logger.debug(
      `[bot-connections] Failed to send direct reply on ${args.connectionId}: ${formatErrorMessage(error)}`
    );
  }
}

function resolveChannelAnchor(
  ctx: ChannelRuntimeContext,
  args: {
    readonly ctxRow: StoredChannelContextRow;
    readonly sessionId: SessionId;
    readonly candidateTurnIds: readonly string[];
  }
): {
  readonly shouldReplyToMessage: boolean;
  readonly anchorMessageId: string | null;
  readonly anchorThreadId: string | null;
} {
  const { ctxRow, sessionId, candidateTurnIds } = args;
  const connectionRow = getConnectionRow(ctx.connection, ctxRow.connection_id);
  const config = connectionRow
    ? parseConnectionConfig(connectionRow.config_json, ctxRow.connection_id, ctx.logger)
    : null;
  const replyToMessage = config ? config.channel.replyToMessage : true;

  const normalizedTurnIds = [...new Set(candidateTurnIds.map((id) => id.trim()).filter(Boolean))];
  let matchedInbound: { message_id: string; thread_id: string | null } | undefined;
  if (normalizedTurnIds.length > 0) {
    const placeholders = normalizedTurnIds.map(() => '?').join(', ');
    matchedInbound = ctx.connection.raw
      .prepare(
        `SELECT message_id, thread_id FROM bot_channel_inbound_turns
         WHERE context_session_id = ? AND user_turn_id IN (${placeholders})
         ORDER BY created_at DESC
         LIMIT 1`
      )
      .get(sessionId, ...normalizedTurnIds) as
      | { message_id: string; thread_id: string | null }
      | undefined;
  }
  const isDirectReplyToInbound = Boolean(
    matchedInbound ||
    (ctxRow.last_inbound_message_id &&
      ctxRow.last_inbound_user_turn_id &&
      normalizedTurnIds.includes(ctxRow.last_inbound_user_turn_id))
  );
  const anchorMessageId = matchedInbound?.message_id ?? ctxRow.last_inbound_message_id;
  const anchorThreadId = matchedInbound ? matchedInbound.thread_id : ctxRow.thread_id;
  const shouldReplyToMessage =
    Boolean(anchorMessageId) &&
    (ctxRow.chat_type === 'group' || (isDirectReplyToInbound && replyToMessage));

  return { shouldReplyToMessage, anchorMessageId, anchorThreadId };
}

async function deliverTextToChannel(
  ctx: ChannelRuntimeContext,
  args: {
    readonly ctxRow: StoredChannelContextRow;
    readonly sessionId: SessionId;
    readonly candidateTurnIds: readonly string[];
    readonly text: string;
    readonly card?: ConnectorOutboundRichCard;
    readonly idempotencyKey: string;
  }
): Promise<{ remoteMessageId?: string; deliveryError?: string }> {
  const { ctxRow, sessionId, candidateTurnIds, text, card, idempotencyKey } = args;
  const messenger = ctx.getHandle(ctxRow.connection_id)?.messenger;
  if (!messenger) {
    return { deliveryError: 'Connection messenger unavailable' };
  }

  const { shouldReplyToMessage, anchorMessageId, anchorThreadId } = resolveChannelAnchor(ctx, {
    ctxRow,
    sessionId,
    candidateTurnIds,
  });

  const sendDirect = () =>
    messenger.sendMessage({
      chatId: ctxRow.chat_id,
      text,
      ...(card ? { card } : {}),
      idempotencyKey,
    });

  try {
    if (shouldReplyToMessage && anchorMessageId) {
      const sent = await messenger
        .replyMessage({
          messageId: anchorMessageId,
          text,
          ...(card ? { card } : {}),
          ...(anchorThreadId ? { replyInThread: true } : {}),
          idempotencyKey,
        })
        .catch(sendDirect);
      return { ...(sent.messageId ? { remoteMessageId: sent.messageId } : {}) };
    }
    const sent = await sendDirect();
    return { ...(sent.messageId ? { remoteMessageId: sent.messageId } : {}) };
  } catch (error) {
    const deliveryError = formatErrorMessage(error).slice(0, 500);
    ctx.logger.warn(
      `[bot-connections] Outbound delivery failed on ${ctxRow.connection_id}: ${deliveryError}`
    );
    return { deliveryError };
  }
}

async function deliverImagesToChannel(
  ctx: ChannelRuntimeContext,
  args: {
    readonly ctxRow: StoredChannelContextRow;
    readonly sessionId: SessionId;
    readonly candidateTurnIds: readonly string[];
    readonly images: readonly BotOutboundImageRef[];
    readonly idempotencyKey: string;
  }
): Promise<{
  sentCount: number;
  remoteMessageId?: string;
  deliveryError?: string;
  permissionDenied: boolean;
}> {
  if (args.images.length === 0) {
    return { sentCount: 0, permissionDenied: false };
  }
  const messenger = ctx.getHandle(args.ctxRow.connection_id)?.messenger;
  if (!messenger) {
    return {
      sentCount: 0,
      deliveryError: 'Connection messenger unavailable',
      permissionDenied: false,
    };
  }
  if (!messenger.sendImage && !messenger.replyImage) {
    return {
      sentCount: 0,
      deliveryError: 'Channel does not support outbound images',
      permissionDenied: false,
    };
  }
  if (!ctx.imageStore) {
    return {
      sentCount: 0,
      deliveryError: 'Image storage is unavailable on this host',
      permissionDenied: false,
    };
  }

  const { shouldReplyToMessage, anchorMessageId, anchorThreadId } = resolveChannelAnchor(ctx, {
    ctxRow: args.ctxRow,
    sessionId: args.sessionId,
    candidateTurnIds: args.candidateTurnIds,
  });

  let sentCount = 0;
  let lastMessageId: string | undefined;
  let firstError: string | undefined;
  let permissionDenied = false;

  for (let i = 0; i < args.images.length && i < SESSION_IMAGE_MAX_COUNT; i += 1) {
    const imageRef = args.images[i]!;
    const imageKey = `${args.idempotencyKey}:img:${i}`;
    try {
      const loaded = await ctx.imageStore.readOutboundImage({
        sessionId: args.sessionId,
        image: imageRef,
      });
      const sendDirect = () => {
        if (!messenger.sendImage) {
          throw new Error('Channel does not support direct image send');
        }
        return messenger.sendImage({
          chatId: args.ctxRow.chat_id,
          bytes: loaded.bytes,
          mimeType: loaded.mimeType,
          fileName: loaded.fileName,
          idempotencyKey: imageKey,
        });
      };
      const sent =
        shouldReplyToMessage && anchorMessageId && messenger.replyImage
          ? await messenger
              .replyImage({
                messageId: anchorMessageId,
                bytes: loaded.bytes,
                mimeType: loaded.mimeType,
                fileName: loaded.fileName,
                ...(anchorThreadId ? { replyInThread: true } : {}),
                idempotencyKey: imageKey,
              })
              .catch((error) => {
                if (error instanceof ConnectorMediaError && error.code === 'permission_denied') {
                  throw error;
                }
                return sendDirect();
              })
          : await sendDirect();
      sentCount += 1;
      if (sent.messageId) lastMessageId = sent.messageId;
    } catch (error) {
      if (error instanceof ConnectorMediaError && error.code === 'permission_denied') {
        permissionDenied = true;
      }
      const errMsg = formatErrorMessage(error).slice(0, 500);
      if (!firstError) firstError = errMsg;
      ctx.logger.warn(
        `[bot-connections] Outbound image delivery failed on ${args.ctxRow.connection_id}: ${errMsg}`
      );
      if (permissionDenied) {
        break;
      }
    }
  }

  return {
    sentCount,
    ...(lastMessageId ? { remoteMessageId: lastMessageId } : {}),
    ...(firstError ? { deliveryError: firstError } : {}),
    permissionDenied,
  };
}

export async function deliverChannelBotMessage(
  ctx: ChannelRuntimeContext,
  args: {
    readonly sessionId: SessionId;
    readonly turnId?: string;
    readonly messageId: string;
    readonly body: string;
    readonly images?: readonly BotOutboundImageRef[];
    readonly card?: BotProactiveCardSpec;
  }
): Promise<boolean> {
  const ctxRow = findChannelContextBySession(ctx.connection, args.sessionId);
  if (!ctxRow) return false;

  const replyText = formatBotMessageText(args.body, args.card);
  const replyImages = (args.images ?? []).slice(0, SESSION_IMAGE_MAX_COUNT);
  if (!replyText && replyImages.length === 0) return false;

  const deliveryKey = `msg:${args.messageId}`;
  const claimed = claimChannelDelivery(ctx.connection, {
    contextSessionId: args.sessionId,
    deliveryKey,
    connectionId: ctxRow.connection_id,
    chatId: ctxRow.chat_id,
    now: ctx.now(),
  });
  if (!claimed) return false;

  const replyCard = registerInteractiveCardActions(ctx, {
    ctxRow,
    body: args.body,
    card: args.card,
  });

  const candidateTurnIds: string[] = [];
  if (args.turnId?.trim()) {
    candidateTurnIds.push(args.turnId.trim());
    if (args.turnId.startsWith('assistant:')) {
      candidateTurnIds.push(args.turnId.slice('assistant:'.length));
    }
  }

  const baseIdempotencyKey = `out:${ctxRow.connection_id}:${deliveryKey}`;
  let remoteMessageId: string | undefined;
  let deliveryError: string | undefined;

  if (replyText) {
    const textResult = await deliverTextToChannel(ctx, {
      ctxRow,
      sessionId: args.sessionId,
      candidateTurnIds,
      text: replyText,
      ...(replyCard ? { card: replyCard } : {}),
      idempotencyKey: baseIdempotencyKey,
    });
    remoteMessageId = textResult.remoteMessageId;
    deliveryError = textResult.deliveryError;
  }

  if (replyImages.length > 0 && !deliveryError) {
    const imgResult = await deliverImagesToChannel(ctx, {
      ctxRow,
      sessionId: args.sessionId,
      candidateTurnIds,
      images: replyImages,
      idempotencyKey: baseIdempotencyKey,
    });
    if (imgResult.remoteMessageId) {
      remoteMessageId = imgResult.remoteMessageId;
    }
    if (imgResult.permissionDenied) {
      const providerLabel = pluginDisplayName(ctx.registry, ctxRow.plugin_id);
      await deliverTextToChannel(ctx, {
        ctxRow,
        sessionId: args.sessionId,
        candidateTurnIds,
        text: `图片发送失败，请在${providerLabel}开放平台为应用开启 im:resource（获取与上传图片或文件资源）权限并重新发布应用版本后重试。`,
        idempotencyKey: `${baseIdempotencyKey}:img-perm-hint`,
      }).catch(() => {});
    }
    if (imgResult.sentCount === 0 && !replyText) {
      deliveryError = imgResult.deliveryError;
    }
  }

  updateChannelDelivery(ctx.connection, {
    contextSessionId: args.sessionId,
    deliveryKey,
    remoteMessageId,
    status: deliveryError ? 'failed' : 'sent',
    error: deliveryError,
  });

  return !deliveryError;
}

export async function deliverChannelTurnOutcome(
  ctx: ChannelRuntimeContext,
  input: BotTurnOutcomeInput
): Promise<boolean> {
  const ctxRow = findChannelContextBySession(ctx.connection, input.sessionId);
  if (!ctxRow) return false;

  const assistantTurnId = input.assistantTurnId ?? `assistant:${input.turnId}`;
  const now = ctx.now();
  const claimed = claimChannelDelivery(ctx.connection, {
    contextSessionId: input.sessionId,
    deliveryKey: assistantTurnId,
    connectionId: ctxRow.connection_id,
    chatId: ctxRow.chat_id,
    now,
  });
  if (!claimed) return false;

  const extracted = await extractAssistantTurnOutcome(
    ctx.manager,
    input.sessionId,
    assistantTurnId
  );
  const isFailure = input.outcomeKind === 'failed' || input.outcomeKind === 'unknown';
  const providerLabel = pluginDisplayName(ctx.registry, ctxRow.plugin_id);

  const botMessages = extracted.botMessages;
  const alreadyDeliveredIds = new Set<string>();
  if (botMessages.length > 0) {
    const msgKeys = botMessages.map((m) => `msg:${m.id}`);
    const placeholders = msgKeys.map(() => '?').join(', ');
    const sentRows = ctx.connection.raw
      .prepare(
        `SELECT assistant_turn_id FROM bot_channel_deliveries
         WHERE context_session_id = ? AND assistant_turn_id IN (${placeholders}) AND status = 'sent'`
      )
      .all(input.sessionId, ...msgKeys) as Array<{ assistant_turn_id: string }>;
    for (const row of sentRows) {
      alreadyDeliveredIds.add(row.assistant_turn_id.slice('msg:'.length));
    }
  }

  let replyText = '';
  let replyCard: ConnectorOutboundRichCard | undefined;
  const replyImages: BotOutboundImageRef[] = [];
  const replyImageKeys = new Set<string>();
  const addReplyImages = (list: readonly BotOutboundImageRef[] | undefined) => {
    for (const ref of list ?? []) {
      if (replyImages.length >= SESSION_IMAGE_MAX_COUNT) break;
      const key =
        ref.kind === 'image' ? `image:${ref.payload.imageId}` : `file:${ref.payload.fileId}`;
      if (replyImageKeys.has(key)) continue;
      replyImageKeys.add(key);
      replyImages.push(ref);
    }
  };

  if (isFailure) {
    replyText = formatOutboundReplyText(extracted, input.outcomeKind, input.errorMessage);
  } else if (botMessages.length > 0) {
    const unsentMessages = botMessages.filter((m) => !alreadyDeliveredIds.has(m.id));
    replyText = unsentMessages
      .map((m) => formatBotMessageText(m.body, m.card))
      .filter(Boolean)
      .join('\n\n')
      .trim();
    for (const message of unsentMessages) {
      addReplyImages(message.images);
    }
    if (unsentMessages.length === 1 && unsentMessages[0]?.card) {
      replyCard = registerInteractiveCardActions(ctx, {
        ctxRow,
        body: unsentMessages[0].body,
        card: unsentMessages[0].card,
      });
    }
  } else {
    replyText = formatOutboundReplyText(extracted, input.outcomeKind, input.errorMessage);
    addReplyImages(extracted.images);
    if (extracted.card) {
      replyCard = registerInteractiveCardActions(ctx, {
        ctxRow,
        body: extracted.body,
        card: extracted.card,
      });
    }
    if (
      !replyText &&
      replyImages.length === 0 &&
      input.outcomeKind === 'succeeded' &&
      extracted.dispatchedWork
    ) {
      replyText = '已收到并派发后台任务处理，完成后会在这里同步结果。';
    }
  }

  const hadPriorLiveDelivery = alreadyDeliveredIds.size > 0;
  const candidateTurnIds = [input.turnId, ...(input.originTurnIds ?? [])];
  const baseIdempotencyKey = `out:${ctxRow.connection_id}:${assistantTurnId}`;
  let remoteMessageId: string | undefined;
  let deliveryError: string | undefined;

  if (replyText) {
    const delivered = await deliverTextToChannel(ctx, {
      ctxRow,
      sessionId: input.sessionId,
      candidateTurnIds,
      text: replyText,
      ...(replyCard ? { card: replyCard } : {}),
      idempotencyKey: baseIdempotencyKey,
    });
    remoteMessageId = delivered.remoteMessageId;
    deliveryError = delivered.deliveryError;
  }

  if (replyImages.length > 0 && !deliveryError) {
    const imgResult = await deliverImagesToChannel(ctx, {
      ctxRow,
      sessionId: input.sessionId,
      candidateTurnIds,
      images: replyImages,
      idempotencyKey: baseIdempotencyKey,
    });
    if (imgResult.remoteMessageId) {
      remoteMessageId = imgResult.remoteMessageId;
    }
    if (imgResult.permissionDenied) {
      await deliverTextToChannel(ctx, {
        ctxRow,
        sessionId: input.sessionId,
        candidateTurnIds,
        text: `图片发送失败，请在${providerLabel}开放平台为应用开启 im:resource（获取与上传图片或文件资源）权限并重新发布应用版本后重试。`,
        idempotencyKey: `${baseIdempotencyKey}:img-perm-hint`,
      }).catch(() => {});
    }
    if (imgResult.sentCount === 0 && !replyText) {
      deliveryError = imgResult.deliveryError;
    }
  }

  const hasContent = Boolean(replyText || replyImages.length > 0);
  updateChannelDelivery(ctx.connection, {
    contextSessionId: input.sessionId,
    deliveryKey: assistantTurnId,
    remoteMessageId,
    status: !hasContent && !hadPriorLiveDelivery ? 'skipped' : deliveryError ? 'failed' : 'sent',
    error: deliveryError,
  });

  const botId = (ctxRow.bot_id as BotId | null) ?? null;
  if (ctxRow.work_item_id && botId) {
    const finalSummaryText =
      replyText ||
      (replyImages.length > 0 ? '[图片]' : '') ||
      formatOutboundReplyText(extracted, input.outcomeKind, input.errorMessage);
    await upsertBotWorkItemBestEffort({
      manager: ctx.manager,
      workspaceId: ctx.workspaceId,
      botId,
      workItemId: ctxRow.work_item_id,
      logger: ctx.logger,
      tag: 'bot-connections',
      updater: (existing) => ({
        id: ctxRow.work_item_id!,
        ...(existing?.taskNumber !== undefined ? { taskNumber: existing.taskNumber } : {}),
        title: existing?.title || ctxRow.title,
        stage: isFailure || deliveryError ? 'blocked' : 'review',
        origin: 'channel',
        pluginId: ctxRow.plugin_id as ConnectorPluginId,
        contextSessionId: input.sessionId,
        summary: finalSummaryText ? summarizeSingleLine(finalSummaryText, 240) : existing?.summary,
        progressNote: deliveryError
          ? `Failed to deliver reply to ${providerLabel}: ${deliveryError}`.slice(0, 260)
          : isFailure
            ? 'Channel turn failed'
            : `Replied in ${providerLabel}`,
        ...(deliveryError ? { pendingAction: `Check ${providerLabel} connection` } : {}),
        mode: existing?.mode ?? 'delegated',
        createdAt: existing?.createdAt ?? ctxRow.created_at,
        updatedAt: now,
      }),
    });
  }

  return true;
}

export async function deliverProactiveChannelMessage(
  ctx: ChannelRuntimeContext,
  args: {
    readonly botSessionId: SessionId;
    readonly botId: BotId | null;
    readonly target: BotTriggerDeliveryTarget;
    readonly text: string;
    readonly card?: ConnectorOutboundRichCard;
    readonly images?: readonly BotOutboundImageRef[];
    readonly sourceSessionId?: SessionId;
    readonly idempotencyKey: string;
  }
): Promise<{ ok: boolean; remoteMessageId?: string; error?: string }> {
  const cleanText = args.text.trim();
  const outboundImages = (args.images ?? []).slice(0, SESSION_IMAGE_MAX_COUNT);
  if (!cleanText && outboundImages.length === 0) return { ok: false, error: 'Empty message text' };

  const row = getConnectionRow(ctx.connection, args.target.connectionId);
  if (!row || !rowBelongsToBot(row, args.botSessionId, args.botId)) {
    return { ok: false, error: 'Connection not found for this Bot' };
  }
  if (!row.enabled) {
    return { ok: false, error: 'Connection is paused' };
  }
  const messenger = ctx.getHandle(row.id)?.messenger;
  if (!messenger) {
    return { ok: false, error: 'Connection messenger unavailable' };
  }

  let chatId: string | undefined;
  if (args.target.kind === 'connection_chat') {
    chatId = args.target.chatId.trim();
  } else {
    const ownerIdentity = ctx.connection.raw
      .prepare(
        `SELECT * FROM bot_connector_identities
         WHERE connection_id = ? AND lody_user_id = ?
         ORDER BY bound_at DESC
         LIMIT 1`
      )
      .get(row.id, row.owner_user_id || ctx.userId) as StoredIdentityRow | undefined;
    chatId = ownerIdentity?.dm_chat_id?.trim() || undefined;
    if (!chatId && ownerIdentity) {
      const ctxRow = ctx.connection.raw
        .prepare(
          `SELECT chat_id FROM bot_channel_contexts
           WHERE connection_id = ? AND chat_type = 'p2p' AND external_user_id = ?
           ORDER BY last_used_at DESC
           LIMIT 1`
        )
        .get(row.id, ownerIdentity.external_user_id) as { chat_id: string } | undefined;
      chatId = ctxRow?.chat_id?.trim() || undefined;
    }
    if (!chatId) {
      return { ok: false, error: 'Owner DM is not paired on this connection yet' };
    }
  }

  const deliveryScope = `trigger-delivery:${row.id}`;
  const now = ctx.now();
  const claim = ctx.connection.withImmediate(() => {
    const existingDelivery = ctx.connection.raw
      .prepare(
        `SELECT status FROM bot_channel_deliveries
         WHERE context_session_id = ? AND assistant_turn_id = ?`
      )
      .get(deliveryScope, args.idempotencyKey) as { status: string } | undefined;
    if (existingDelivery?.status === 'sent') return 'already_sent' as const;
    if (existingDelivery?.status === 'pending') return 'in_flight' as const;
    ctx.connection.raw
      .prepare(
        `INSERT INTO bot_channel_deliveries (
          context_session_id, assistant_turn_id, connection_id, chat_id, status, created_at
        ) VALUES (?, ?, ?, ?, 'pending', ?)
        ON CONFLICT(context_session_id, assistant_turn_id) DO UPDATE SET
          chat_id = excluded.chat_id,
          status = 'pending',
          error = NULL,
          created_at = excluded.created_at`
      )
      .run(deliveryScope, args.idempotencyKey, row.id, chatId, now);
    pruneDeliveriesForConnection(ctx.connection.raw, row.id);
    return 'claimed' as const;
  });
  if (claim === 'already_sent') return { ok: true };
  if (claim === 'in_flight') return { ok: false, error: 'Delivery already in progress' };

  try {
    let remoteMessageId: string | undefined;
    if (cleanText) {
      const sent = await messenger.sendMessage({
        chatId,
        text: cleanText,
        ...(args.card ? { card: args.card } : {}),
        idempotencyKey: args.idempotencyKey,
      });
      remoteMessageId = sent.messageId;
    }
    if (outboundImages.length > 0 && messenger.sendImage && ctx.imageStore) {
      const sourceSessionId = args.sourceSessionId ?? args.botSessionId;
      let imagesSent = 0;
      let firstImageError: string | undefined;
      for (let i = 0; i < outboundImages.length; i += 1) {
        const imageRef = outboundImages[i]!;
        try {
          const loaded = await ctx.imageStore.readOutboundImage({
            sessionId: sourceSessionId,
            image: imageRef,
          });
          const sentImg = await messenger.sendImage({
            chatId,
            bytes: loaded.bytes,
            mimeType: loaded.mimeType,
            fileName: loaded.fileName,
            idempotencyKey: `${args.idempotencyKey}:img:${i}`,
          });
          imagesSent += 1;
          if (sentImg.messageId) remoteMessageId = sentImg.messageId;
        } catch (error) {
          const errMsg = formatErrorMessage(error).slice(0, 500);
          if (!firstImageError) firstImageError = errMsg;
          ctx.logger.warn(
            `[bot-connections] Proactive image delivery failed on ${row.id} (${chatId}): ${errMsg}`
          );
          if (error instanceof ConnectorMediaError && error.code === 'permission_denied') {
            break;
          }
        }
      }
      if (!cleanText && imagesSent === 0) {
        throw new Error(firstImageError || 'Failed to deliver proactive images');
      }
    } else if (!cleanText) {
      throw new Error('Channel does not support outbound images');
    }
    updateChannelDelivery(ctx.connection, {
      contextSessionId: deliveryScope,
      deliveryKey: args.idempotencyKey,
      remoteMessageId: remoteMessageId ?? null,
      status: 'sent',
      error: null,
    });
    return { ok: true, ...(remoteMessageId ? { remoteMessageId } : {}) };
  } catch (error) {
    const errMsg = formatErrorMessage(error).slice(0, 500);
    updateChannelDelivery(ctx.connection, {
      contextSessionId: deliveryScope,
      deliveryKey: args.idempotencyKey,
      remoteMessageId: null,
      status: 'failed',
      error: errMsg,
    });
    ctx.logger.warn(
      `[bot-connections] Proactive trigger delivery failed on ${row.id} (${chatId}): ${errMsg}`
    );
    return { ok: false, error: errMsg };
  }
}
