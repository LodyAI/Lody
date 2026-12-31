import {
  isBotBackgroundContextSession,
  isBotSession,
  readSessionBotId,
  type SessionMeta,
} from '@lody/shared';
import { isSessionInMyScope } from './session-visibility';

/** Access tier governing which conversations a Bot hosts for the current viewer. */
export type BotSessionHostAccess = 'own-private' | 'own-team' | 'shared-team';

/** A Bot the current user can open, and how its page finds its own conversations. */
export type BotSessionHost = {
  readonly botId: string;
  /** The conversation this user has with the Bot. */
  readonly chatSessionId: string | null;
  readonly access: BotSessionHostAccess;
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
  const hostByBotId = new Map(hosts.map((host) => [host.botId, host] as const));
  const botIdByChatId = new Map(
    hosts.flatMap((host) => (host.chatSessionId ? [[host.chatSessionId, host.botId] as const] : []))
  );
  const byId = new Map(sessions.map((session) => [session.id as string, session]));
  const resolved = new Map<string, string | null>();

  const hostsBackground = (botId: string): boolean => {
    const access = hostByBotId.get(botId)?.access;
    return access === 'own-private' || access === 'own-team';
  };

  const hostsConversation = (botId: string, inMyScope: boolean): boolean => {
    const access = hostByBotId.get(botId)?.access;
    return access === 'own-team' || access === 'shared-team' || (access === 'own-private' && inMyScope);
  };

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
      return botId && hostsBackground(botId) ? botId : null;
    }
    if (session.parentSessionId) {
      const parent = byId.get(session.parentSessionId);
      return parent ? resolveHost(parent) : null;
    }
    const inMyScope = isSessionInMyScope(session, currentUserId);
    const opener =
      byId.get(session.openedBySessionId ?? '') ?? byId.get(session.openedByRootSessionId ?? '');
    const openerHost = opener ? resolveHost(opener) : null;
    const stampedBotId = session.openedByBotId;
    if (stampedBotId && hostsConversation(stampedBotId, inMyScope)) {
      // A Bot also stamps itself on a conversation it was handed. The opener, which
      // never changes, tells that apart from one the Bot started. Keep children of
      // owner-only background contexts (channels/triggers) hidden from non-owners.
      const openedByHiddenBackground =
        opener != null && isBotBackgroundContextSession(opener) && !hostsBackground(stampedBotId);
      const startedByUser = opener
        ? !openerHost && !isBotSession(opener)
        : !session.openedBySessionId;
      if (!openedByHiddenBackground && !startedByUser) return stampedBotId;
    }
    return openerHost && hostsConversation(openerHost, inMyScope) ? openerHost : null;
  };

  for (const session of sessions) {
    if (session.parentSessionId) continue;
    if (isBotSession(session) && !isBotBackgroundContextSession(session)) continue;
    const botId = resolveHost(session);
    if (botId) hosted.set(session.id, botId);
  }
  return hosted;
}
