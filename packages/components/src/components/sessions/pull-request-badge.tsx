import type { PrDisplayStatus, SessionPullRequestMeta } from '@lody/shared';

export {
  PullRequestBadge,
  type PullRequestBadgeProps,
  type PullRequestBadgeSize,
} from '@lody/views/pull-request-badge';

/** A session PR record whose status is the display status (`queued` included). */
export type PullRequestBadgeMeta = Omit<SessionPullRequestMeta, 'status'> & {
  status: PrDisplayStatus;
};
