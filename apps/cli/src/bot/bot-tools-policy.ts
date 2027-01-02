import {
  readSessionBotContextKind,
  readSessionBotId,
  readSessionBotKind,
  type SessionMeta,
  type VerifiedWorkspaceBot,
} from '@lody/shared';
import type { BotToolsExposure } from '@/mcp/lody-mcp-http-protocol';

export const BOT_SEND_MESSAGE_TOOL_NAME = 'lody_bot_send_message';
export const BOT_STOP_TOOL_NAME = 'lody_bot_stop';
export const BOT_SET_STATUS_TOOL_NAME = 'lody_bot_set_status';
export const BOT_REACT_TOOL_NAME = 'lody_bot_react';
export const BOT_INBOX_TOOL_NAME = 'lody_bot_inbox';
export const BOT_QUESTION_TOOL_NAME = 'lody_bot_question';
export const BOT_PROMISE_TOOL_NAME = 'lody_bot_promise';
export const BOT_BOARD_TOOL_NAME = 'lody_bot_board';
export const BOT_TICKET_TOOL_NAME = 'lody_bot_ticket';
export const BOT_PR_TOOL_NAME = 'lody_bot_pr';
export const BOT_TRIGGER_TOOL_NAME = 'lody_bot_trigger';
export const BOT_CONNECTOR_TOOL_NAME = 'lody_bot_connector';
export const BOT_MANAGE_TOOL_NAME = 'lody_bot_manage';
export const BOT_REQUEST_TOOL_NAME = 'lody_bot_request';
export const BOT_FORWARD_MESSAGES_TOOL_NAME = 'lody_bot_forward_messages';
export const BOT_REQUEST_SECRET_TOOL_NAME = 'lody_bot_request_secret';
export const BOT_RECORDING_TOOL_NAME = 'lody_bot_recording';
export const BOT_METRIC_TOOL_NAME = 'lody_bot_metric';
export const BOT_REPORT_BLOCKER_TOOL_NAME = 'lody_bot_report_blocker';
export const BOT_SKILLS_TOOL_NAME = 'lody_bot_skills';

const BOT_TOOL_PREFIX = 'lody_bot_';

export const MEMORY_LIST_TOOL_NAME = 'lody_memory_list';
export const MEMORY_READ_TOOL_NAME = 'lody_memory_read';
export const MEMORY_SEARCH_TOOL_NAME = 'lody_memory_search';
export const MEMORY_WRITE_TOOL_NAME = 'lody_memory_write';
export const MEMORY_MOVE_TOOL_NAME = 'lody_memory_move';
export const MEMORY_DELETE_TOOL_NAME = 'lody_memory_delete';
export const MEMORY_TOOL_PREFIX = 'lody_memory_';

export const isMemoryToolName = (toolName: string): boolean =>
  toolName.startsWith(MEMORY_TOOL_PREFIX);

/**
 * Strict read-only MCP tool allowlist for isolated cross-member collaboration
 * contexts (`contextKind: 'collab_request'`). Enforced at both MCP tool
 * registration and daemon IPC execution (`daemon-session-tools.ts`) so an
 * external colleague's request can never spawn workers, send messages, mutate
 * schedules/triggers, or chain further cross-member requests.
 */
export const COLLAB_REQUEST_ALLOWED_MCP_TOOLS: ReadonlySet<string> = new Set([
  'lody_catalog',
  'lody_session_list',
  'lody_session_status_many',
  'lody_session_history',
  'lody_today',
  MEMORY_LIST_TOOL_NAME,
  MEMORY_READ_TOOL_NAME,
  MEMORY_SEARCH_TOOL_NAME,
]);

const BACKGROUND_BOT_TOOLS: ReadonlySet<string> = new Set([
  BOT_SEND_MESSAGE_TOOL_NAME,
  BOT_STOP_TOOL_NAME,
  BOT_INBOX_TOOL_NAME,
  BOT_PROMISE_TOOL_NAME,
  BOT_REPORT_BLOCKER_TOOL_NAME,
  BOT_SKILLS_TOOL_NAME,
]);

/**
 * Child execution sessions started by a Bot act on the Bot's Inbox, send
 * direct progress/help updates back to their parent Bot, request missing
 * credentials safely via Needs you, record chaptered verification videos,
 * report operational blockers, and search/invoke skills on demand.
 */
const BOT_CHILD_TOOLS: ReadonlySet<string> = new Set([
  BOT_INBOX_TOOL_NAME,
  BOT_SEND_MESSAGE_TOOL_NAME,
  BOT_REQUEST_SECRET_TOOL_NAME,
  BOT_RECORDING_TOOL_NAME,
  BOT_REPORT_BLOCKER_TOOL_NAME,
  BOT_SKILLS_TOOL_NAME,
]);

const MEMBER_BOT_TOOLS: ReadonlySet<string> = new Set([
  BOT_SEND_MESSAGE_TOOL_NAME,
  BOT_STOP_TOOL_NAME,
  BOT_SET_STATUS_TOOL_NAME,
  BOT_REACT_TOOL_NAME,
]);

const OWNER_SPECIALIST_BOT_TOOLS: ReadonlySet<string> = new Set([
  BOT_SEND_MESSAGE_TOOL_NAME,
  BOT_STOP_TOOL_NAME,
  BOT_SET_STATUS_TOOL_NAME,
  BOT_REACT_TOOL_NAME,
  BOT_INBOX_TOOL_NAME,
  BOT_QUESTION_TOOL_NAME,
  BOT_PROMISE_TOOL_NAME,
  BOT_BOARD_TOOL_NAME,
  BOT_TICKET_TOOL_NAME,
  BOT_PR_TOOL_NAME,
  BOT_TRIGGER_TOOL_NAME,
  BOT_CONNECTOR_TOOL_NAME,
  BOT_MANAGE_TOOL_NAME,
  BOT_FORWARD_MESSAGES_TOOL_NAME,
  BOT_REQUEST_SECRET_TOOL_NAME,
  BOT_RECORDING_TOOL_NAME,
  BOT_METRIC_TOOL_NAME,
  BOT_REPORT_BLOCKER_TOOL_NAME,
  BOT_SKILLS_TOOL_NAME,
]);

const OWNER_PRIMARY_BOT_TOOLS: ReadonlySet<string> = new Set([
  BOT_SEND_MESSAGE_TOOL_NAME,
  BOT_STOP_TOOL_NAME,
  BOT_SET_STATUS_TOOL_NAME,
  BOT_REACT_TOOL_NAME,
  BOT_INBOX_TOOL_NAME,
  BOT_QUESTION_TOOL_NAME,
  BOT_PROMISE_TOOL_NAME,
  BOT_BOARD_TOOL_NAME,
  BOT_TICKET_TOOL_NAME,
  BOT_PR_TOOL_NAME,
  BOT_TRIGGER_TOOL_NAME,
  BOT_CONNECTOR_TOOL_NAME,
  BOT_MANAGE_TOOL_NAME,
  BOT_REQUEST_TOOL_NAME,
  BOT_FORWARD_MESSAGES_TOOL_NAME,
  BOT_REQUEST_SECRET_TOOL_NAME,
  BOT_RECORDING_TOOL_NAME,
  BOT_METRIC_TOOL_NAME,
  BOT_REPORT_BLOCKER_TOOL_NAME,
  BOT_SKILLS_TOOL_NAME,
]);

/**
 * Single source of truth determining whether a given MCP tool is permitted for
 * a session's authoritative `BotToolsExposure`.
 */
export function isToolAllowedForBotExposure(exposure: BotToolsExposure, toolName: string): boolean {
  if (exposure === 'collab_request') {
    return COLLAB_REQUEST_ALLOWED_MCP_TOOLS.has(toolName);
  }
  if (isMemoryToolName(toolName)) {
    return exposure !== 'none' && exposure !== 'bot_child';
  }
  if (!toolName.startsWith(BOT_TOOL_PREFIX)) {
    return true;
  }
  switch (exposure) {
    case 'none':
      return false;
    case 'bot_child':
      return BOT_CHILD_TOOLS.has(toolName);
    case 'trigger':
    case 'channel':
      return BACKGROUND_BOT_TOOLS.has(toolName);
    case 'member':
      return MEMBER_BOT_TOOLS.has(toolName);
    case 'owner_specialist':
      return OWNER_SPECIALIST_BOT_TOOLS.has(toolName);
    case 'owner_primary':
      return OWNER_PRIMARY_BOT_TOOLS.has(toolName);
  }
}

/**
 * Derives the authoritative `BotToolsExposure` for a session from its persisted
 * `SessionMeta`, verified `WorkspaceBot` row (if any), and active requester user.
 *
 * Callers must pass only ownership-verified `bot` rows (`verifyWorkspaceBotOwnership`).
 * When `meta.bot.botId` is set and `bot` is absent/unverified (or archived), this
 * fails closed to `'none'` — except `'collab_request'`, which is evaluated first
 * because it is strictly narrower than `'none'`.
 */
export function resolveBotToolsExposureForSession(
  meta: Pick<SessionMeta, 'id' | 'userId' | 'bot' | 'openedByBotId'> | null | undefined,
  bot: VerifiedWorkspaceBot | null | undefined,
  userId?: string | null
): BotToolsExposure {
  if (!meta) return 'none';
  if (readSessionBotKind(meta) !== 'v1') {
    const openedByBotId = meta.openedByBotId?.trim();
    if (!openedByBotId || !bot || bot.isArchived || bot.id !== openedByBotId) {
      return 'none';
    }
    const effectiveUserId = userId?.trim() || meta.userId?.trim() || undefined;
    if (!effectiveUserId || bot.ownerUserId !== effectiveUserId) {
      return 'none';
    }
    const metaUserId = meta.userId?.trim();
    if (metaUserId && metaUserId !== bot.ownerUserId) {
      return 'none';
    }
    return 'bot_child';
  }
  const contextKind = readSessionBotContextKind(meta);
  if (contextKind === 'collab_request') return 'collab_request';

  const explicitBotId = readSessionBotId(meta);
  if (explicitBotId && !bot) return 'none';
  if (bot?.isArchived) return 'none';

  if (contextKind === 'trigger') return 'trigger';
  if (contextKind === 'channel') return 'channel';

  const effectiveUserId = userId?.trim() || meta.userId?.trim() || undefined;
  if (bot) {
    if (effectiveUserId && bot.ownerUserId !== effectiveUserId) {
      return 'member';
    }
    return bot.kind === 'primary' ? 'owner_primary' : 'owner_specialist';
  }

  const normalizedUserId = userId?.trim();
  const metaUserId = meta.userId?.trim();
  if (normalizedUserId && metaUserId && metaUserId !== normalizedUserId) {
    return 'none';
  }
  return 'owner_specialist';
}
