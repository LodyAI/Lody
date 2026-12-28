import {
  sanitizeMessageTextSpans,
  type SessionHistoryInput,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import { capturePostHogEvent, type PostHogAnalyticsClient } from '@/lib/posthog-analytics';

export type SessionChatType = 'regular' | 'side_chat';

export function resolveSessionChatType(
  session: Pick<SessionMeta, 'childSessionPlacement'> | null | undefined
): SessionChatType {
  return session?.childSessionPlacement === 'side-panel' ? 'side_chat' : 'regular';
}

const TRACKED_MENTION_KINDS = [
  'file',
  'dir',
  'issue',
  'pr',
  'skill',
  'session',
  'command',
  'agent_role',
  'bot',
] as const;

export type SessionMentionCounts = {
  mention_count: number;
  mention_types: (typeof TRACKED_MENTION_KINDS)[number][];
  mention_file_count: number;
  mention_dir_count: number;
  mention_issue_count: number;
  mention_pr_count: number;
  mention_skill_count: number;
  mention_session_count: number;
  mention_command_count: number;
  mention_agent_role_count: number;
  mention_bot_count: number;
};

export function countSessionMentions(items: SessionHistoryInput['items']): SessionMentionCounts {
  const counts = Object.fromEntries(TRACKED_MENTION_KINDS.map((kind) => [kind, 0])) as Record<
    (typeof TRACKED_MENTION_KINDS)[number],
    number
  >;

  for (const item of items ?? []) {
    if (item.type !== 'text' || typeof item.text !== 'string') continue;
    for (const span of sanitizeMessageTextSpans(item.text, item.spans) ?? []) {
      if (
        span.kind === 'pasted_text' ||
        span.kind === 'message_quote' ||
        span.kind === 'attachment'
      )
        continue;
      counts[span.kind] += 1;
    }
  }

  const mentionTypes = TRACKED_MENTION_KINDS.filter((kind) => counts[kind] > 0);
  return {
    mention_count: mentionTypes.reduce((total, kind) => total + counts[kind], 0),
    mention_types: mentionTypes,
    mention_file_count: counts.file,
    mention_dir_count: counts.dir,
    mention_issue_count: counts.issue,
    mention_pr_count: counts.pr,
    mention_skill_count: counts.skill,
    mention_session_count: counts.session,
    mention_command_count: counts.command,
    mention_agent_role_count: counts.agent_role,
    mention_bot_count: counts.bot,
  };
}

export function captureSessionChatEvent(
  postHog: PostHogAnalyticsClient | null | undefined,
  args: {
    meta: SessionMeta | null | undefined;
    workspaceId: string | undefined;
    sessionId: SessionId;
    isFirstMessage: boolean;
    items: SessionHistoryInput['items'];
    fallbackUserId?: string;
  }
): void {
  const { meta, workspaceId, sessionId, isFirstMessage, items, fallbackUserId } = args;
  capturePostHogEvent(postHog, 'session/chat', {
    user_id: fallbackUserId ?? meta?.userId,
    workspace_id: workspaceId,
    session_id: sessionId,
    machine_id: meta?.machineId,
    agent_config_id: meta?.agentConfigId,
    cli_type: meta?.cliType,
    agent_type: meta?.agentType,
    project_kind: meta?.project?.kind ?? null,
    is_first_message: isFirstMessage,
    session_type: resolveSessionChatType(meta),
    ...countSessionMentions(items),
  });
}
