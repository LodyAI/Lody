import { randomUUID } from 'node:crypto';
import {
  BotActionIntentSchema,
  formatBotChannelMessagePrompt,
  getSessionRoomId,
  isLoroRepoDocDeleted,
  type BotActionSpec,
  type BotId,
  type BotProactiveCardSpec,
  type ConnectorPluginId,
  type ExternalConversationMessage,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import { readWorkspaceBotByIdFromRepo } from '@/bot/bot-catalog';
import { enqueueBotSessionTurn } from '@/bot/bot-turn-enqueue';
import { formatErrorMessage } from '@/utils/format-error';
import {
  parseJsonSafely,
  pruneRowsByLimit,
  resolveActivePrimaryBotSession,
  resolveBotIdForSession,
  summarizeSingleLine,
  upsertBotWorkItemBestEffort,
} from './dispatch';
import {
  findBoundIdentity,
  findChannelContextBySession,
  getConnectionRow,
  parseConnectionConfig,
  pluginDisplayName,
  stageChannelInboundTurn,
  type ChannelRuntimeContext,
} from './pairing';
import type { StoredCardActionRow, StoredChannelContextRow } from './schema';
import type {
  ConnectorOutboundCallbackButton,
  ConnectorOutboundCardTone,
  ConnectorOutboundRichCard,
  ExternalCardActionEvent,
  ExternalCardActionResponse,
} from './types';

const CARD_ACTIONS_RETENTION_PER_CONNECTION = 500;

function buildOutboundBaseCardFromBotSpec(
  body: string,
  card?: BotProactiveCardSpec,
  actions?: readonly BotActionSpec[]
): { baseCard: ConnectorOutboundRichCard; actions: readonly BotActionSpec[] } | undefined {
  const effectiveActions = card?.actions?.length ? card.actions : (actions ?? []);
  if (!card && effectiveActions.length === 0) return undefined;
  const parts: string[] = [];
  if (body.trim()) parts.push(body.trim());
  if (card?.summary?.trim() && !body.includes(card.summary.trim())) {
    parts.push(card.summary.trim());
  }
  const markdown = parts.join('\n\n').trim() || card?.title?.trim() || '';
  if (!markdown) return undefined;
  const tone: ConnectorOutboundCardTone =
    card?.kind === 'decision' ? 'warning' : card?.kind === 'review_ready' ? 'success' : 'info';
  return {
    baseCard: {
      ...(card?.title?.trim() ? { title: card.title.trim() } : {}),
      tone,
      markdown,
    },
    actions: effectiveActions,
  };
}

export function registerInteractiveCardActions(
  ctx: Pick<ChannelRuntimeContext, 'connection' | 'now'>,
  args: {
    readonly ctxRow: StoredChannelContextRow;
    readonly body: string;
    readonly card?: BotProactiveCardSpec;
    readonly actions?: readonly BotActionSpec[];
  }
): ConnectorOutboundRichCard | undefined {
  const built = buildOutboundBaseCardFromBotSpec(args.body, args.card, args.actions);
  if (!built) return undefined;
  if (built.actions.length === 0) return built.baseCard;

  const now = ctx.now();
  const cardGroupId = `cg_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const cardSnapshotJson = JSON.stringify(built.baseCard);
  const buttons: ConnectorOutboundCallbackButton[] = [];

  ctx.connection.withImmediate(() => {
    const insertStmt = ctx.connection.raw.prepare(
      `INSERT INTO bot_channel_card_actions (
        token, card_group_id, connection_id, context_session_id, chat_id, chat_type,
        anchor_message_id, action_id, label, intent_json, card_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const action of built.actions.slice(0, 6)) {
      const label = action.label.trim();
      if (!label) continue;
      const token = `act_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
      insertStmt.run(
        token,
        cardGroupId,
        args.ctxRow.connection_id,
        args.ctxRow.context_session_id,
        args.ctxRow.chat_id,
        args.ctxRow.chat_type || 'p2p',
        args.ctxRow.last_inbound_message_id ?? null,
        action.id,
        label,
        JSON.stringify(action.intent),
        cardSnapshotJson,
        now
      );
      buttons.push({
        token,
        label,
        ...(action.tone ? { tone: action.tone } : {}),
      });
    }
    pruneRowsByLimit(
      ctx.connection.raw,
      'bot_channel_card_actions',
      'token',
      'created_at DESC',
      'connection_id = ?',
      [args.ctxRow.connection_id],
      CARD_ACTIONS_RETENTION_PER_CONNECTION,
      CARD_ACTIONS_RETENTION_PER_CONNECTION + 100
    );
  });

  return buttons.length === 0 ? built.baseCard : { ...built.baseCard, buttons };
}

export async function handleChannelCardAction(
  ctx: ChannelRuntimeContext,
  connectionId: string,
  action: ExternalCardActionEvent
): Promise<ExternalCardActionResponse> {
  const connRow = getConnectionRow(ctx.connection, connectionId);
  if (!connRow || !connRow.enabled) {
    return { toast: { type: 'warning', content: '当前连接已暂停，无法执行该操作。' } };
  }
  const config = parseConnectionConfig(connRow.config_json, connectionId, ctx.logger);
  if (!config) {
    return { toast: { type: 'error', content: '连接配置无效。' } };
  }

  const actionRow = ctx.connection.raw
    .prepare(`SELECT * FROM bot_channel_card_actions WHERE connection_id = ? AND token = ? LIMIT 1`)
    .get(connectionId, action.actionToken) as StoredCardActionRow | undefined;
  if (!actionRow) {
    return { toast: { type: 'warning', content: '该卡片按钮已失效，请重新发消息。' } };
  }

  const identity = findBoundIdentity(
    ctx.connection,
    connectionId,
    action.operatorId,
    action.tenantKey
  );
  const ownerUserId = connRow.owner_user_id || ctx.userId;
  const isOwner = Boolean(identity && identity.lody_user_id === ownerUserId);
  const isAuthorizedGroup =
    actionRow.chat_type === 'group' && config.channel.allowedGroupIds.includes(actionRow.chat_id);
  if (!isOwner && !isAuthorizedGroup) {
    return { toast: { type: 'warning', content: '当前没有操作该卡片的权限。' } };
  }

  const resolvedRow = ctx.connection.raw
    .prepare(
      `SELECT resolved_action_label FROM bot_channel_card_actions
       WHERE card_group_id = ? AND resolved_at IS NOT NULL
       LIMIT 1`
    )
    .get(actionRow.card_group_id) as { resolved_action_label: string | null } | undefined;
  if (resolvedRow) {
    return {
      toast: {
        type: 'info',
        content: resolvedRow.resolved_action_label
          ? `已完成操作：${resolvedRow.resolved_action_label}`
          : '该卡片已完成操作。',
      },
    };
  }

  let parseFailed = false;
  const rawIntent = parseJsonSafely<unknown>(actionRow.intent_json, () => {
    parseFailed = true;
  });
  if (parseFailed || rawIntent === null) {
    return { toast: { type: 'error', content: '卡片操作数据异常。' } };
  }
  const intentParsed = BotActionIntentSchema.safeParse(rawIntent);
  if (!intentParsed.success) {
    return { toast: { type: 'error', content: '卡片操作格式不支持。' } };
  }
  const intent = intentParsed.data;
  if (intent.kind === 'client_command') {
    return {
      toast: {
        type: 'info',
        content: '该操作需要桌面端确认，请在 Lody 中打开卡片完成。',
      },
    };
  }

  const ctxRow = findChannelContextBySession(ctx.connection, actionRow.context_session_id);
  if (!ctxRow) {
    return { toast: { type: 'warning', content: '关联的 Bot 对话已不存在。' } };
  }

  const botId = (connRow.bot_id as BotId | null) ?? (ctxRow.bot_id as BotId | null) ?? null;
  const botDoc = botId
    ? await readWorkspaceBotByIdFromRepo(ctx.manager.repo, ctx.workspaceId, botId)
    : null;
  if (botDoc?.isArchived) {
    return { toast: { type: 'warning', content: '当前 Bot 已归档，无法执行该操作。' } };
  }
  const primarySessionId =
    botDoc?.activeSessionId ??
    (ctxRow.primary_session_id as SessionId) ??
    (connRow.bot_session_id as SessionId);
  const primary = await resolveActivePrimaryBotSession(ctx.manager, primarySessionId);
  if (!primary.ok) {
    const content =
      primary.reason === 'archived'
        ? '当前 Bot 主对话已归档，请先在 Lody 中开启对话。'
        : primary.reason === 'stopped'
          ? '当前 Bot 已暂停执行，请在 Lody 中恢复后再试。'
          : 'Bot 尚未配置可用的 Agent 运行时。';
    return { toast: { type: 'warning', content } };
  }

  const contextSessionId = ctxRow.context_session_id as SessionId;
  const contextRecord = await ctx.manager.repo
    .getDocMeta(getSessionRoomId(contextSessionId))
    .catch(() => undefined);
  const contextMeta = contextRecord?.meta as SessionMeta | undefined;
  if (!contextRecord || !contextMeta || isLoroRepoDocDeleted(contextRecord)) {
    return { toast: { type: 'warning', content: '关联的渠道对话上下文已不存在。' } };
  }

  const now = ctx.now();
  const claimed = ctx.connection.withImmediate(() => {
    const res = ctx.connection.raw
      .prepare(
        `UPDATE bot_channel_card_actions
         SET resolved_at = ?, resolved_by_external_user_id = ?, resolved_action_label = ?
         WHERE card_group_id = ? AND resolved_at IS NULL`
      )
      .run(now, action.operatorId, actionRow.label, actionRow.card_group_id);
    return res.changes > 0;
  });
  if (!claimed) {
    return { toast: { type: 'info', content: '该卡片已处理。' } };
  }

  let stagedInboundTurnId: string | null = null;
  let enqueued = false;
  try {
    const actionPromptText =
      intent.kind === 'bot_prompt'
        ? `[用户点击了卡片按钮「${actionRow.label}」]\n${intent.prompt}`
        : `[用户点击了卡片按钮「${actionRow.label}」，请向会话 ${intent.sessionId} 发送以下指令]\n${intent.prompt}`;
    const anchorMessageId =
      action.messageId?.trim() ||
      actionRow.anchor_message_id?.trim() ||
      ctxRow.last_inbound_message_id?.trim() ||
      `card_${actionRow.token}`;

    const syntheticMessage: ExternalConversationMessage = {
      ref: {
        pluginId: ctxRow.plugin_id as ConnectorPluginId,
        connectionId,
        conversationKey: ctxRow.conversation_key,
        tenantKey: action.tenantKey || ctxRow.tenant_key,
        chatId: ctxRow.chat_id,
        chatType: ctxRow.chat_type === 'group' ? 'group' : 'p2p',
        ...(ctxRow.thread_id ? { threadId: ctxRow.thread_id } : {}),
        senderId: action.operatorId,
        messageId: anchorMessageId,
      },
      ...(action.eventId ? { eventId: action.eventId } : {}),
      occurredAt: action.occurredAt || now,
      text: actionPromptText,
      messageType: 'card_action',
    };

    const prompt = formatBotChannelMessagePrompt({
      message: syntheticMessage,
      verifiedOwner: isOwner,
    });
    const userTurnId = randomUUID();
    const workItemId =
      ctxRow.work_item_id || `ch_${connectionId.slice(0, 16)}_${contextSessionId.slice(0, 8)}`;
    const effectiveBotId =
      botId ?? (await resolveBotIdForSession(ctx.manager, ctx.workspaceId, primarySessionId));
    const providerLabel = pluginDisplayName(ctx.registry, ctxRow.plugin_id);

    await upsertBotWorkItemBestEffort({
      manager: ctx.manager,
      workspaceId: ctx.workspaceId,
      botId: effectiveBotId,
      primarySessionId,
      workItemId,
      logger: ctx.logger,
      tag: 'bot-connections',
      updater: (existing) => ({
        id: workItemId,
        ...(existing?.taskNumber !== undefined ? { taskNumber: existing.taskNumber } : {}),
        title: ctxRow.title,
        stage: 'working',
        origin: 'channel',
        pluginId: ctxRow.plugin_id as ConnectorPluginId,
        contextSessionId,
        summary: summarizeSingleLine(`卡片操作：${actionRow.label}`, 240),
        progressNote: `Processing ${providerLabel} card action…`,
        mode: existing?.mode ?? 'delegated',
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      }),
    });

    stageChannelInboundTurn(ctx.connection, {
      connectionId,
      conversationKey: ctxRow.conversation_key,
      contextSessionId,
      primarySessionId,
      messageId: anchorMessageId,
      threadId: ctxRow.thread_id ?? null,
      updateContextThreadId: false,
      userTurnId,
      workItemId,
      now,
    });
    stagedInboundTurnId = userTurnId;

    await enqueueBotSessionTurn({
      manager: ctx.manager,
      sessionId: contextSessionId,
      machineId: ctx.machineId,
      meta: { ...contextMeta, cliType: primary.cliType, agentType: primary.agentType },
      userId: ownerUserId,
      prompt,
      operationId: `channel-card:${connectionId}:${actionRow.token}`,
      userTurnId,
      now,
      historySource: { sessionId: primarySessionId, meta: primary.meta },
      onEnqueued: () => {
        enqueued = true;
      },
      enqueueSessionCheck: ctx.enqueueSessionCheck,
    });
  } catch (error) {
    if (!enqueued && ctx.connection.raw.open) {
      try {
        ctx.connection.withImmediate(() => {
          ctx.connection.raw
            .prepare(
              `UPDATE bot_channel_card_actions
               SET resolved_at = NULL,
                   resolved_by_external_user_id = NULL,
                   resolved_action_label = NULL
               WHERE card_group_id = ? AND resolved_at = ? AND resolved_by_external_user_id = ?`
            )
            .run(actionRow.card_group_id, now, action.operatorId);
          if (stagedInboundTurnId) {
            ctx.connection.raw
              .prepare(
                `DELETE FROM bot_channel_inbound_turns
                 WHERE context_session_id = ? AND user_turn_id = ?`
              )
              .run(contextSessionId, stagedInboundTurnId);
          }
        });
      } catch (revertError) {
        ctx.logger.debug(
          `[bot-connections] Failed to revert card action ${actionRow.card_group_id}: ${formatErrorMessage(revertError)}`
        );
      }
    }
    throw error;
  }

  const storedCard = parseJsonSafely<ConnectorOutboundRichCard>(actionRow.card_json);
  const updatedCard: ConnectorOutboundRichCard | undefined = storedCard
    ? { ...storedCard, buttons: undefined, footer: `✅ 已选择：${actionRow.label}` }
    : undefined;

  return {
    toast: { type: 'success', content: `已选择：${actionRow.label}` },
    ...(updatedCard ? { updatedCard } : {}),
  };
}
