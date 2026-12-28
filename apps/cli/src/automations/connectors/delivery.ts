import type {
  BotId,
  BotProactiveCardSpec,
  BotTriggerDeliveryTarget,
  ConnectorPluginId,
  SessionId,
} from '@lody/shared';
import type { OrchestrationConnection } from '@/orchestration/platform/database';
import { formatErrorMessage } from '@/utils/format-error';
import { registerInteractiveCardActions } from './card-actions';
import { getChannelPlugin } from './registry';
import {
  dedupeChannelAttachments,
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
  updateBoundIdentityDmChat,
  type ChannelRuntimeContext,
} from './pairing';
import type { StoredChannelContextRow, StoredIdentityRow } from './schema';
import {
  ConnectorMediaError,
  isNonFallbackableMediaError,
  type ChannelAttachment,
  type ConnectorDeliveryTarget,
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

function attachmentDisplayName(attachment: ChannelAttachment): string {
  return attachment.kind === 'file'
    ? attachment.payload.fileName
    : (attachment.payload.fileName ?? attachment.payload.imageId);
}

function formatOutboundTooLargeNotice(
  providerLabel: string,
  fileNames: readonly string[],
  maxBytes?: number
): string {
  const limitLabel =
    maxBytes && maxBytes > 0 ? `${Math.round(maxBytes / (1024 * 1024))} MB` : '30 MB';
  return `以下附件超过${providerLabel} ${limitLabel} 上传限制，未能发送：${fileNames.join('、')}`;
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

type ClaimChannelDeliveryOutcome = 'claimed' | 'already_sent' | 'in_flight';

function claimChannelDelivery(
  connection: OrchestrationConnection,
  args: {
    readonly contextSessionId: string;
    readonly deliveryKey: string;
    readonly connectionId: string;
    readonly chatId: string;
    readonly now: number;
    readonly allowRetryFailed?: boolean;
  }
): ClaimChannelDeliveryOutcome {
  return connection.withImmediate(() => {
    if (!args.allowRetryFailed) {
      const res = connection.raw
        .prepare(
          `INSERT OR IGNORE INTO bot_channel_deliveries (
            context_session_id, assistant_turn_id, connection_id, chat_id, status, created_at
          ) VALUES (?, ?, ?, ?, 'pending', ?)`
        )
        .run(args.contextSessionId, args.deliveryKey, args.connectionId, args.chatId, args.now);
      if (res.changes > 0) {
        pruneDeliveriesForConnection(connection.raw, args.connectionId);
        return 'claimed' as const;
      }
      return 'already_sent' as const;
    }
    const existing = connection.raw
      .prepare(
        `SELECT status FROM bot_channel_deliveries
         WHERE context_session_id = ? AND assistant_turn_id = ?`
      )
      .get(args.contextSessionId, args.deliveryKey) as { status: string } | undefined;
    if (existing?.status === 'sent') return 'already_sent' as const;
    if (existing?.status === 'pending') return 'in_flight' as const;
    connection.raw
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
      .run(args.contextSessionId, args.deliveryKey, args.connectionId, args.chatId, args.now);
    pruneDeliveriesForConnection(connection.raw, args.connectionId);
    return 'claimed' as const;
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
  const target: ConnectorDeliveryTarget =
    args.preferQuoteReply && args.messageId
      ? {
          kind: 'reply',
          chatId: args.chatId,
          messageId: args.messageId,
          ...(args.threadId ? { threadId: args.threadId, replyInThread: true } : {}),
        }
      : {
          kind: 'chat',
          chatId: args.chatId,
          ...(args.threadId ? { threadId: args.threadId } : {}),
        };
  try {
    await messenger.send({ target, text: args.text, idempotencyKey });
  } catch (error) {
    ctx.logger.debug(
      `[bot-connections] Failed to send direct reply on ${args.connectionId}: ${formatErrorMessage(error)}`
    );
  }
}

function resolveChannelDeliveryTarget(
  ctx: ChannelRuntimeContext,
  args: {
    readonly ctxRow: StoredChannelContextRow;
    readonly sessionId: SessionId;
    readonly candidateTurnIds: readonly string[];
  }
): ConnectorDeliveryTarget {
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

  if (shouldReplyToMessage && anchorMessageId) {
    return {
      kind: 'reply',
      chatId: ctxRow.chat_id,
      messageId: anchorMessageId,
      ...(anchorThreadId ? { threadId: anchorThreadId, replyInThread: true } : {}),
      fallbackToChat: true,
    };
  }
  return {
    kind: 'chat',
    chatId: ctxRow.chat_id,
    ...(anchorThreadId ? { threadId: anchorThreadId } : {}),
  };
}

async function deliverTextToTarget(
  ctx: Pick<ChannelRuntimeContext, 'logger'>,
  messenger: ConnectorMessenger,
  args: {
    readonly connectionId: string;
    readonly target: ConnectorDeliveryTarget;
    readonly text: string;
    readonly card?: ConnectorOutboundRichCard;
    readonly idempotencyKey: string;
  }
): Promise<{ remoteMessageId?: string; deliveryError?: string }> {
  const { target, text, card, idempotencyKey } = args;
  const sendWithTarget = (resolvedTarget: ConnectorDeliveryTarget) =>
    messenger.send({
      target: resolvedTarget,
      text,
      ...(card ? { card } : {}),
      idempotencyKey,
    });

  try {
    const attempt = sendWithTarget(target);
    const sent =
      target.kind === 'reply' && target.fallbackToChat
        ? await attempt.catch(() =>
            sendWithTarget({
              kind: 'chat',
              chatId: target.chatId,
              ...(target.threadId ? { threadId: target.threadId } : {}),
            })
          )
        : await attempt;
    return { ...(sent.messageId ? { remoteMessageId: sent.messageId } : {}) };
  } catch (error) {
    const deliveryError = formatErrorMessage(error).slice(0, 500);
    ctx.logger.warn(
      `[bot-connections] Outbound delivery failed on ${args.connectionId}: ${deliveryError}`
    );
    return { deliveryError };
  }
}

async function deliverAttachmentsToTarget(
  ctx: Pick<ChannelRuntimeContext, 'logger' | 'mediaStore'>,
  messenger: ConnectorMessenger,
  args: {
    readonly connectionId: string;
    readonly target: ConnectorDeliveryTarget;
    readonly sourceSessionId: SessionId;
    readonly attachments: readonly ChannelAttachment[];
    readonly idempotencyKey: string;
  }
): Promise<{
  sentCount: number;
  remoteMessageId?: string;
  deliveryError?: string;
  permissionDenied: boolean;
  permissionHint?: string;
  tooLargeFileNames: string[];
}> {
  if (args.attachments.length === 0) {
    return { sentCount: 0, permissionDenied: false, tooLargeFileNames: [] };
  }
  if (!messenger.sendMedia) {
    return {
      sentCount: 0,
      deliveryError: 'Channel does not support outbound attachments',
      permissionDenied: false,
      tooLargeFileNames: [],
    };
  }
  if (!ctx.mediaStore) {
    return {
      sentCount: 0,
      deliveryError: 'Media storage is unavailable on this host',
      permissionDenied: false,
      tooLargeFileNames: [],
    };
  }

  let sentCount = 0;
  let lastMessageId: string | undefined;
  let firstError: string | undefined;
  let permissionDenied = false;
  let permissionHint: string | undefined;
  const tooLargeFileNames: string[] = [];

  for (let i = 0; i < args.attachments.length; i += 1) {
    const attachment = args.attachments[i]!;
    const mediaKey = `${args.idempotencyKey}:media:${i}`;
    try {
      const loaded = await ctx.mediaStore.readOutbound({
        sessionId: args.sourceSessionId,
        attachment,
        ...(messenger.maxOutboundMediaBytes !== undefined
          ? { maxBytes: messenger.maxOutboundMediaBytes }
          : {}),
      });
      const canFallbackToChat = args.target.kind === 'reply' && Boolean(args.target.fallbackToChat);
      const sendAttempt = messenger.sendMedia({
        target: args.target,
        bytes: loaded.bytes,
        mimeType: loaded.mimeType,
        fileName: loaded.fileName,
        idempotencyKey: mediaKey,
      });
      // Non-fallbackable errors (permission_denied, too_large) never retry as direct chat send.
      const sent = canFallbackToChat
        ? await sendAttempt.catch((error) => {
            if (isNonFallbackableMediaError(error)) throw error;
            return messenger.sendMedia!({
              target: {
                kind: 'chat',
                chatId: args.target.chatId,
                ...(args.target.threadId ? { threadId: args.target.threadId } : {}),
              },
              bytes: loaded.bytes,
              mimeType: loaded.mimeType,
              fileName: loaded.fileName,
              idempotencyKey: mediaKey,
            });
          })
        : await sendAttempt;
      sentCount += 1;
      if (sent.messageId) lastMessageId = sent.messageId;
    } catch (error) {
      if (error instanceof ConnectorMediaError && error.code === 'permission_denied') {
        permissionDenied = true;
        if (!permissionHint && error.userHint) permissionHint = error.userHint;
      } else if (error instanceof ConnectorMediaError && error.code === 'too_large') {
        tooLargeFileNames.push(attachmentDisplayName(attachment));
      }
      const errMsg = formatErrorMessage(error).slice(0, 500);
      if (!firstError) firstError = errMsg;
      ctx.logger.warn(
        `[bot-connections] Outbound attachment delivery failed on ${args.connectionId}: ${errMsg}`
      );
      // Permission denial applies to the whole app; short-circuit remaining uploads in this batch.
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
    ...(permissionHint ? { permissionHint } : {}),
    tooLargeFileNames,
  };
}

/**
 * Shared outbound delivery routine for live bot bubbles, settled turns, and proactive messages.
 * Emits at most one permission guidance message and one size-limit notice per delivery when
 * `emitUserHints` is true.
 */
async function deliverPayloadToTarget(
  ctx: Pick<ChannelRuntimeContext, 'logger' | 'mediaStore' | 'registry'>,
  messenger: ConnectorMessenger | undefined,
  args: {
    readonly connectionId: string;
    readonly pluginId: ConnectorPluginId;
    readonly target: ConnectorDeliveryTarget;
    readonly sourceSessionId: SessionId;
    readonly text: string;
    readonly card?: ConnectorOutboundRichCard;
    readonly attachments: readonly ChannelAttachment[];
    readonly idempotencyKey: string;
    readonly emitUserHints: boolean;
  }
): Promise<{ remoteMessageId?: string; deliveryError?: string }> {
  if (!messenger) {
    return { deliveryError: 'Connection messenger unavailable' };
  }
  const providerLabel = pluginDisplayName(ctx.registry, args.pluginId);

  let remoteMessageId: string | undefined;
  let deliveryError: string | undefined;

  if (args.text) {
    const textResult = await deliverTextToTarget(ctx, messenger, {
      connectionId: args.connectionId,
      target: args.target,
      text: args.text,
      ...(args.card ? { card: args.card } : {}),
      idempotencyKey: args.idempotencyKey,
    });
    remoteMessageId = textResult.remoteMessageId;
    deliveryError = textResult.deliveryError;
  }

  if (args.attachments.length > 0 && !deliveryError) {
    const mediaResult = await deliverAttachmentsToTarget(ctx, messenger, {
      connectionId: args.connectionId,
      target: args.target,
      sourceSessionId: args.sourceSessionId,
      attachments: args.attachments,
      idempotencyKey: args.idempotencyKey,
    });
    if (mediaResult.remoteMessageId) {
      remoteMessageId = mediaResult.remoteMessageId;
    }
    if (args.emitUserHints && mediaResult.permissionDenied) {
      const pluginHint =
        mediaResult.permissionHint ??
        getChannelPlugin(ctx.registry, args.pluginId)?.formatMediaPermissionHint({
          direction: 'outbound',
          bucket: 'file',
        });
      await deliverTextToTarget(ctx, messenger, {
        connectionId: args.connectionId,
        target: args.target,
        text: pluginHint ?? `附件发送失败，请检查 ${providerLabel} 应用的附件上传权限配置后重试。`,
        idempotencyKey: `${args.idempotencyKey}:media-perm-hint`,
      }).catch(() => {});
    }
    if (args.emitUserHints && mediaResult.tooLargeFileNames.length > 0) {
      await deliverTextToTarget(ctx, messenger, {
        connectionId: args.connectionId,
        target: args.target,
        text: formatOutboundTooLargeNotice(
          providerLabel,
          mediaResult.tooLargeFileNames,
          messenger.maxOutboundMediaBytes
        ),
        idempotencyKey: `${args.idempotencyKey}:media-too-large-hint`,
      }).catch(() => {});
    }
    if (!args.text && mediaResult.sentCount === 0) {
      deliveryError = mediaResult.deliveryError;
    }
  }

  return {
    ...(remoteMessageId ? { remoteMessageId } : {}),
    ...(deliveryError ? { deliveryError } : {}),
  };
}

export async function deliverChannelBotMessage(
  ctx: ChannelRuntimeContext,
  args: {
    readonly sessionId: SessionId;
    readonly turnId?: string;
    readonly messageId: string;
    readonly body: string;
    readonly attachments?: readonly ChannelAttachment[];
    readonly card?: BotProactiveCardSpec;
  }
): Promise<boolean> {
  const ctxRow = findChannelContextBySession(ctx.connection, args.sessionId);
  if (!ctxRow) return false;

  const replyText = formatBotMessageText(args.body, args.card);
  const replyAttachments = dedupeChannelAttachments(args.attachments ?? []);
  if (!replyText && replyAttachments.length === 0) return false;

  const deliveryKey = `msg:${args.messageId}`;
  const claim = claimChannelDelivery(ctx.connection, {
    contextSessionId: args.sessionId,
    deliveryKey,
    connectionId: ctxRow.connection_id,
    chatId: ctxRow.chat_id,
    now: ctx.now(),
  });
  if (claim !== 'claimed') return false;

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

  const target = resolveChannelDeliveryTarget(ctx, {
    ctxRow,
    sessionId: args.sessionId,
    candidateTurnIds,
  });
  const result = await deliverPayloadToTarget(ctx, ctx.getHandle(ctxRow.connection_id)?.messenger, {
    connectionId: ctxRow.connection_id,
    pluginId: ctxRow.plugin_id,
    target,
    sourceSessionId: args.sessionId,
    text: replyText,
    ...(replyCard ? { card: replyCard } : {}),
    attachments: replyAttachments,
    idempotencyKey: `out:${ctxRow.connection_id}:${deliveryKey}`,
    emitUserHints: true,
  });

  updateChannelDelivery(ctx.connection, {
    contextSessionId: args.sessionId,
    deliveryKey,
    remoteMessageId: result.remoteMessageId,
    status: result.deliveryError ? 'failed' : 'sent',
    error: result.deliveryError,
  });

  return !result.deliveryError;
}

export async function deliverChannelTurnOutcome(
  ctx: ChannelRuntimeContext,
  input: BotTurnOutcomeInput
): Promise<boolean> {
  const ctxRow = findChannelContextBySession(ctx.connection, input.sessionId);
  if (!ctxRow) return false;

  const assistantTurnId = input.assistantTurnId ?? `assistant:${input.turnId}`;
  const now = ctx.now();
  const claim = claimChannelDelivery(ctx.connection, {
    contextSessionId: input.sessionId,
    deliveryKey: assistantTurnId,
    connectionId: ctxRow.connection_id,
    chatId: ctxRow.chat_id,
    now,
  });
  if (claim !== 'claimed') return false;

  const extracted = await extractAssistantTurnOutcome(
    ctx.manager,
    input.sessionId,
    assistantTurnId
  );
  const isFailure = input.outcomeKind === 'failed' || input.outcomeKind === 'unknown';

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
  let replyAttachments: ChannelAttachment[] = [];

  if (isFailure) {
    replyText = formatOutboundReplyText(extracted, input.outcomeKind, input.errorMessage);
  } else if (botMessages.length > 0) {
    const unsentMessages = botMessages.filter((m) => !alreadyDeliveredIds.has(m.id));
    replyText = unsentMessages
      .map((m) => formatBotMessageText(m.body, m.card))
      .filter(Boolean)
      .join('\n\n')
      .trim();
    replyAttachments = dedupeChannelAttachments(unsentMessages.flatMap((m) => m.attachments ?? []));
    if (unsentMessages.length === 1 && unsentMessages[0]?.card) {
      replyCard = registerInteractiveCardActions(ctx, {
        ctxRow,
        body: unsentMessages[0].body,
        card: unsentMessages[0].card,
      });
    }
  } else {
    replyText = formatOutboundReplyText(extracted, input.outcomeKind, input.errorMessage);
    replyAttachments = dedupeChannelAttachments(extracted.attachments);
    if (extracted.card) {
      replyCard = registerInteractiveCardActions(ctx, {
        ctxRow,
        body: extracted.body,
        card: extracted.card,
      });
    }
    if (
      !replyText &&
      replyAttachments.length === 0 &&
      input.outcomeKind === 'succeeded' &&
      extracted.dispatchedWork
    ) {
      replyText = '已收到并派发后台任务处理，完成后会在这里同步结果。';
    }
  }

  const hadPriorLiveDelivery = alreadyDeliveredIds.size > 0;
  const hasContent = Boolean(replyText || replyAttachments.length > 0);
  const target = resolveChannelDeliveryTarget(ctx, {
    ctxRow,
    sessionId: input.sessionId,
    candidateTurnIds: [input.turnId, ...(input.originTurnIds ?? [])],
  });

  const result = hasContent
    ? await deliverPayloadToTarget(ctx, ctx.getHandle(ctxRow.connection_id)?.messenger, {
        connectionId: ctxRow.connection_id,
        pluginId: ctxRow.plugin_id,
        target,
        sourceSessionId: input.sessionId,
        text: replyText,
        ...(replyCard ? { card: replyCard } : {}),
        attachments: replyAttachments,
        idempotencyKey: `out:${ctxRow.connection_id}:${assistantTurnId}`,
        emitUserHints: true,
      })
    : {};

  updateChannelDelivery(ctx.connection, {
    contextSessionId: input.sessionId,
    deliveryKey: assistantTurnId,
    remoteMessageId: result.remoteMessageId,
    status:
      !hasContent && !hadPriorLiveDelivery ? 'skipped' : result.deliveryError ? 'failed' : 'sent',
    error: result.deliveryError,
  });

  const botId = (ctxRow.bot_id as BotId | null) ?? null;
  if (ctxRow.work_item_id && botId) {
    const providerLabel = pluginDisplayName(ctx.registry, ctxRow.plugin_id);
    const firstAttachment = replyAttachments[0];
    const attachmentFallback = firstAttachment
      ? firstAttachment.kind === 'image'
        ? '[图片]'
        : `[文件: ${firstAttachment.payload.fileName}]`
      : '';
    const finalSummaryText =
      replyText ||
      attachmentFallback ||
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
        title: existing?.title || ctxRow.title,
        stage: isFailure || result.deliveryError ? 'blocked' : 'review',
        origin: 'channel',
        pluginId: ctxRow.plugin_id as ConnectorPluginId,
        contextSessionId: input.sessionId,
        summary: finalSummaryText ? summarizeSingleLine(finalSummaryText, 240) : existing?.summary,
        progressNote: result.deliveryError
          ? `Failed to deliver reply to ${providerLabel}: ${result.deliveryError}`.slice(0, 260)
          : isFailure
            ? 'Channel turn failed'
            : `Replied in ${providerLabel}`,
        ...(result.deliveryError ? { pendingAction: `Check ${providerLabel} connection` } : {}),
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
    readonly attachments?: readonly ChannelAttachment[];
    readonly sourceSessionId?: SessionId;
    readonly idempotencyKey: string;
  }
): Promise<{ ok: boolean; remoteMessageId?: string; error?: string }> {
  const cleanText = args.text.trim();
  const outboundAttachments = dedupeChannelAttachments(args.attachments ?? []);
  if (!cleanText && outboundAttachments.length === 0) {
    return { ok: false, error: 'Empty message text' };
  }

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
    if (!chatId && ownerIdentity && messenger.openDm) {
      const opened = await messenger.openDm(ownerIdentity.external_user_id).catch(() => undefined);
      if (opened?.trim()) {
        chatId = opened.trim();
        updateBoundIdentityDmChat(ctx.connection, ownerIdentity, chatId);
      }
    }
    if (!chatId) {
      return { ok: false, error: 'Owner DM is not paired on this connection yet' };
    }
  }

  const deliveryScope = `trigger-delivery:${row.id}`;
  const now = ctx.now();
  const claim = claimChannelDelivery(ctx.connection, {
    contextSessionId: deliveryScope,
    deliveryKey: args.idempotencyKey,
    connectionId: row.id,
    chatId,
    now,
    allowRetryFailed: true,
  });
  if (claim === 'already_sent') return { ok: true };
  if (claim === 'in_flight') return { ok: false, error: 'Delivery already in progress' };

  const result = await deliverPayloadToTarget(ctx, messenger, {
    connectionId: row.id,
    pluginId: row.plugin_id,
    target: { kind: 'chat', chatId },
    sourceSessionId: args.sourceSessionId ?? args.botSessionId,
    text: cleanText,
    ...(args.card ? { card: args.card } : {}),
    attachments: outboundAttachments,
    idempotencyKey: args.idempotencyKey,
    emitUserHints: false,
  });

  if (result.deliveryError) {
    updateChannelDelivery(ctx.connection, {
      contextSessionId: deliveryScope,
      deliveryKey: args.idempotencyKey,
      remoteMessageId: null,
      status: 'failed',
      error: result.deliveryError,
    });
    ctx.logger.warn(
      `[bot-connections] Proactive trigger delivery failed on ${row.id} (${chatId}): ${result.deliveryError}`
    );
    return { ok: false, error: result.deliveryError };
  }

  updateChannelDelivery(ctx.connection, {
    contextSessionId: deliveryScope,
    deliveryKey: args.idempotencyKey,
    remoteMessageId: result.remoteMessageId ?? null,
    status: 'sent',
    error: null,
  });
  return {
    ok: true,
    ...(result.remoteMessageId ? { remoteMessageId: result.remoteMessageId } : {}),
  };
}
