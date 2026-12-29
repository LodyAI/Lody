import {
  hasBotBubbleBody,
  isRecord,
  readMessageAuthor,
  type SessionId,
  type SessionTurnInputConfig,
} from '@lody/shared';
import type { TurnResultAudience } from '@lody/shared/notifications';
import type { SessionTurnRead } from '@lody/shared/session-data';

/** A card, attachment or notice can be visible in Bot chat without any preview text. */
export function isQuietBotWatchdogReply(reply: SessionTurnRead): boolean {
  if (reply.state !== 'ready') return false;
  const { role, finished, items } = reply.turn;
  if (role !== 'assistant' || !finished || !items?.length) return false;
  return !items.some(
    (item) =>
      isRecord(item) &&
      (item.type === 'system_notice' ||
        (item.type === 'bot_message' && (item.card || hasBotBubbleBody(item))))
  );
}

export function isStandaloneCreateInputConfig(inputConfig: unknown): boolean {
  return (
    typeof inputConfig === 'object' &&
    inputConfig !== null &&
    (inputConfig as Pick<SessionTurnInputConfig, '_lodyStandaloneCreate'>)._lodyStandaloneCreate ===
      true
  );
}

/**
 * Interprets the immutable causal sender of an exact persisted input.
 * Never alters causal sender based on `_lodyStandaloneCreate` so host capability
 * gates (`capturePluginToolTurn`) and reverse-chat guards stay author-authoritative.
 * An absent RPC input is `{ kind: 'unknown' }`.
 */
export function turnNotificationAudience(authorInput: unknown): TurnResultAudience {
  if (authorInput === undefined) return { kind: 'user' };
  const author = readMessageAuthor(authorInput);
  if (!author) return { kind: 'unknown' };
  switch (author.kind) {
    case 'agent':
      return { kind: 'agent', sessionId: author.sessionId as SessionId, turnId: author.turnId };
    case 'system':
      return { kind: 'unknown' };
    case 'human':
    case 'external':
      return { kind: 'user' };
  }
}

/**
 * Resolves the effective terminal-notification & unread audience for a turn:
 * inherited human origins and `_lodyStandaloneCreate: true` fire-and-forget creates
 * alert the human user without changing the immutable causal sender.
 */
export function resolveEffectiveTurnAudience(args: {
  senderAudience: TurnResultAudience | undefined;
  inputConfig?: unknown;
  standaloneCreate?: boolean;
  notificationOrigins?: readonly string[];
}): TurnResultAudience {
  if (args.notificationOrigins && args.notificationOrigins.length > 0) {
    return { kind: 'user' };
  }
  if (args.standaloneCreate || isStandaloneCreateInputConfig(args.inputConfig)) {
    return { kind: 'user' };
  }
  return args.senderAudience ?? { kind: 'unknown' };
}
