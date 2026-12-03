import { readMessageAuthor, type SessionId } from '@lody/shared';
import type { TurnResultAudience } from '@lody/shared/notifications';

/** Only call with the exact persisted input; an absent RPC input is unknown. */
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
