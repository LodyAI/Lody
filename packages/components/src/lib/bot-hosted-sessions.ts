import {
  isBotBackgroundContextSession,
  isBotSession,
  readSessionBotId,
  type SessionMeta,
} from '@lody/shared';
import { isSessionInMyScope } from './session-visibility';

/** A Bot the current user can open, and how its page finds its own conversations. */
export type BotSessionHost = {
  readonly botId: string;
  /** The conversation this user has with the Bot. */
  readonly chatSessionId: string | null;
  /** A teammate's shared Bot shows this user only what their own chat started. */
  readonly owned: boolean;
};

type HostedSessionInput = Pick<
  SessionMeta,
  | 'id'
  | 'userId'
  | 'bot'
  | 'parentSessionId'
  | 'openedByBotId'
  | 'openedBySessionId'
  | 'openedByRootSessionId'
>;

/**
 * Which Bot's page a conversation belongs to, by session id. The Session list
 * leaves these out, so a conversation is listed here only when that page shows
 * it: one the Bot started, one opened by such a conversation in turn, or a
 * channel, trigger or request context of the Bot. Everything else, including
 * conversations of a Bot this user cannot open, stays in the Session list.
 *
 * `sessions` should include archived ones, so a chain of openers survives them.
 */
export function resolveBotHostedSessions(
  sessions: readonly HostedSessionInput[],
  hosts: readonly BotSessionHost[],
  currentUserId: string | null | undefined
): ReadonlyMap<string, string> {
  const hosted = new Map<string, string>();
  if (hosts.length === 0) return hosted;
  const ownedBotIds = new Set(hosts.filter((host) => host.owned).map((host) => host.botId));
  const botIdByChatId = new Map(
    hosts.flatMap((host) => (host.chatSessionId ? [[host.chatSessionId, host.botId] as const] : []))
  );
  const byId = new Map(sessions.map((session) => [session.id as string, session]));
  const resolved = new Map<string, string | null>();

  const resolveHost = (session: HostedSessionInput): string | null => {
    const known = resolved.get(session.id);
    if (known !== undefined) return known;
    // Also ends a cycle of openers.
    resolved.set(session.id, null);
    const host = findHost(session);
    resolved.set(session.id, host);
    return host;
  };

  const findHost = (session: HostedSessionInput): string | null => {
    const chatHost = botIdByChatId.get(session.id);
    if (chatHost) return chatHost;
    if (isBotSession(session)) {
      const botId = readSessionBotId(session);
      return botId && ownedBotIds.has(botId) ? botId : null;
    }
    if (session.parentSessionId) {
      const parent = byId.get(session.parentSessionId);
      return parent ? resolveHost(parent) : null;
    }
    if (!isSessionInMyScope(session, currentUserId)) return null;
    const opener =
      byId.get(session.openedBySessionId ?? '') ?? byId.get(session.openedByRootSessionId ?? '');
    const openerHost = opener ? resolveHost(opener) : null;
    if (session.openedByBotId && ownedBotIds.has(session.openedByBotId)) {
      // A Bot also stamps itself on a conversation it was handed. The opener, which
      // never changes, tells that apart from one the Bot started.
      const startedByUser = opener
        ? !openerHost && !isBotSession(opener)
        : !session.openedBySessionId;
      if (!startedByUser) return session.openedByBotId;
    }
    return openerHost;
  };

  for (const session of sessions) {
    if (session.parentSessionId) continue;
    if (isBotSession(session) && !isBotBackgroundContextSession(session)) continue;
    const botId = resolveHost(session);
    if (botId) hosted.set(session.id, botId);
  }
  return hosted;
}
