import type {
  BotActionSpec,
  BotId,
  BotProactiveCardSpec,
  BotTriggerDeliveryTarget,
  ConnectorPluginId,
  SessionId,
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
import type { ConnectorMessenger, ConnectorOutboundRichCard } from './types';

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
  // In group chats, anchor every turn (including async worker completions) to the
  // originating message/thread so replies never float unanchored in a busy group.
  const shouldReplyToMessage =
    Boolean(anchorMessageId) &&
    (ctxRow.chat_type === 'group' || (isDirectReplyToInbound && replyToMessage));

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

export async function deliverChannelBotMessage(
  ctx: ChannelRuntimeContext,
  args: {
    readonly sessionId: SessionId;
    readonly turnId?: string;
    readonly messageId: string;
    readonly body: string;
    readonly card?: BotProactiveCardSpec;
    readonly actions?: readonly BotActionSpec[];
  }
): Promise<boolean> {
  const ctxRow = findChannelContextBySession(ctx.connection, args.sessionId);
  if (!ctxRow) return false;

  const replyText = formatBotMessageText(args.body, args.card);
  if (!replyText) return false;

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
    actions: args.actions,
  });

  const candidateTurnIds: string[] = [];
  if (args.turnId?.trim()) {
    candidateTurnIds.push(args.turnId.trim());
    if (args.turnId.startsWith('assistant:')) {
      candidateTurnIds.push(args.turnId.slice('assistant:'.length));
    }
  }

  const { remoteMessageId, deliveryError } = await deliverTextToChannel(ctx, {
    ctxRow,
    sessionId: args.sessionId,
    candidateTurnIds,
    text: replyText,
    ...(replyCard ? { card: replyCard } : {}),
    idempotencyKey: `out:${ctxRow.connection_id}:${deliveryKey}`,
  });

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
  if (isFailure) {
    replyText = formatOutboundReplyText(extracted, input.outcomeKind, input.errorMessage);
  } else if (botMessages.length > 0) {
    const unsentMessages = botMessages.filter((m) => !alreadyDeliveredIds.has(m.id));
    replyText = unsentMessages
      .map((m) => formatBotMessageText(m.body, m.card))
      .filter(Boolean)
      .join('\n\n')
      .trim();
    if (
      unsentMessages.length === 1 &&
      (unsentMessages[0]?.card || unsentMessages[0]?.actions?.length)
    ) {
      replyCard = registerInteractiveCardActions(ctx, {
        ctxRow,
        body: unsentMessages[0].body,
        card: unsentMessages[0].card,
        actions: unsentMessages[0].actions,
      });
    }
  } else {
    replyText = formatOutboundReplyText(extracted, input.outcomeKind, input.errorMessage);
    if (extracted.card || extracted.actions?.length) {
      replyCard = registerInteractiveCardActions(ctx, {
        ctxRow,
        body: extracted.body,
        card: extracted.card,
        actions: extracted.actions,
      });
    }
    if (!replyText && input.outcomeKind === 'succeeded' && extracted.dispatchedWork) {
      replyText = '已收到并派发后台任务处理，完成后会在这里同步结果。';
    }
  }

  const hadPriorLiveDelivery = alreadyDeliveredIds.size > 0;
  let remoteMessageId: string | undefined;
  let deliveryError: string | undefined;
  if (replyText) {
    const delivered = await deliverTextToChannel(ctx, {
      ctxRow,
      sessionId: input.sessionId,
      candidateTurnIds: [input.turnId, ...(input.originTurnIds ?? [])],
      text: replyText,
      ...(replyCard ? { card: replyCard } : {}),
      idempotencyKey: `out:${ctxRow.connection_id}:${assistantTurnId}`,
    });
    remoteMessageId = delivered.remoteMessageId;
    deliveryError = delivered.deliveryError;
  }

  updateChannelDelivery(ctx.connection, {
    contextSessionId: input.sessionId,
    deliveryKey: assistantTurnId,
    remoteMessageId,
    status: !replyText && !hadPriorLiveDelivery ? 'skipped' : deliveryError ? 'failed' : 'sent',
    error: deliveryError,
  });

  if (ctxRow.work_item_id) {
    const finalSummaryText =
      replyText || formatOutboundReplyText(extracted, input.outcomeKind, input.errorMessage);
    await upsertBotWorkItemBestEffort({
      manager: ctx.manager,
      workspaceId: ctx.workspaceId,
      botId: (ctxRow.bot_id as BotId | null) ?? null,
      primarySessionId: ctxRow.primary_session_id as SessionId,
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
    readonly idempotencyKey: string;
  }
): Promise<{ ok: boolean; remoteMessageId?: string; error?: string }> {
  const cleanText = args.text.trim();
  if (!cleanText) return { ok: false, error: 'Empty message text' };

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
    const sent = await messenger.sendMessage({
      chatId,
      text: cleanText,
      ...(args.card ? { card: args.card } : {}),
      idempotencyKey: args.idempotencyKey,
    });
    updateChannelDelivery(ctx.connection, {
      contextSessionId: deliveryScope,
      deliveryKey: args.idempotencyKey,
      remoteMessageId: sent.messageId ?? null,
      status: 'sent',
      error: null,
    });
    return { ok: true, ...(sent.messageId ? { remoteMessageId: sent.messageId } : {}) };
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
