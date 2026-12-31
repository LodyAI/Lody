import {
  resolveBotCollabRequestKind,
  toRequesterVisibleCollabStatus,
  type BotCollabRequestDoc,
} from '@lody/shared';

type ColleagueTimelineEntry = {
  readonly key: string;
  readonly at: number;
  readonly request: BotCollabRequestDoc;
  /** Who the entry belongs to: the reader, or the colleague. */
  readonly own: boolean;
  /** Set when other messages came in between, so the reader can tell what this answers. */
  readonly answers?: string;
} & (
  | { readonly kind: 'message' }
  | { readonly kind: 'working' }
  | { readonly kind: 'reply'; readonly text: string }
  | { readonly kind: 'outcome' }
);

export type { ColleagueTimelineEntry };

/**
 * Orders both directions of a conversation the way a chat reads: a message where it was
 * sent, its reply where it arrived. Outgoing work shows as working once it was allowed,
 * and never while it still waits for the colleague.
 */
export function buildColleagueTimeline(
  requests: readonly BotCollabRequestDoc[],
  currentUserId: string
): ColleagueTimelineEntry[] {
  const entries: ColleagueTimelineEntry[] = [];
  for (const request of requests) {
    const own = request.fromUserId === currentUserId;
    entries.push({
      key: `${request.id}:message`,
      kind: 'message',
      at: request.createdAt,
      request,
      own,
    });
    const status = toRequesterVisibleCollabStatus(request.status);
    if (status === 'running' && own) {
      const at =
        'decidedAt' in request ? (request.decidedAt ?? request.updatedAt) : request.updatedAt;
      entries.push({ key: `${request.id}:working`, kind: 'working', at, request, own: false });
    } else if (request.status === 'completed' && request.replyText) {
      entries.push({
        key: `${request.id}:reply`,
        kind: 'reply',
        at: request.completedAt,
        request,
        own: !own,
        text: request.replyText,
      });
    } else if (status === 'rejected' || status === 'failed') {
      const at = 'completedAt' in request ? request.completedAt : undefined;
      entries.push({
        key: `${request.id}:outcome`,
        kind: 'outcome',
        at: at ?? request.updatedAt,
        request,
        own: !own,
      });
    }
  }
  entries.sort(
    (a, b) =>
      a.at - b.at ||
      a.request.createdAt - b.request.createdAt ||
      Number(b.kind === 'message') - Number(a.kind === 'message')
  );
  return entries.map((entry, index) =>
    entry.kind === 'message' || entries[index - 1]?.request.id === entry.request.id
      ? entry
      : { ...entry, answers: entry.request.prompt }
  );
}

/** An assistant wrote the message when its Bot asked to be told the outcome. */
export const isAssistantAuthoredRequest = (request: BotCollabRequestDoc): boolean =>
  request.wakeOnSettle === true;

/** A person answers a notification by hand; an assistant answers a request. */
export const isAssistantAuthoredReply = (request: BotCollabRequestDoc): boolean =>
  resolveBotCollabRequestKind(request) === 'request';
