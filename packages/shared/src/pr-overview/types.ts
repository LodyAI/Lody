import type { RemoteRepoRef } from '../git-host';
import type { PullRequestProvider } from '../pull-request-url';
import type {
  PrDisplayStatus,
  PrStatus,
  SessionPullRequestCiState,
  SessionPullRequestMergeState,
  SessionPullRequestReadiness,
} from '../session-pull-request-meta';

/** Display status of a conversation linked to a pull request, aligned with Sidebar & Today. */
export type PrOverviewSessionState =
  | 'waiting'
  | 'working'
  | 'failed'
  | 'unread'
  | 'focus'
  | 'later'
  | 'settled'
  | 'archived';

export type PrOverviewLinkedSession = {
  sessionId: string;
  title: string;
  userId: string;
  machineId?: string;
  branchName?: string;
  state: PrOverviewSessionState;
  isArchived: boolean;
  isCurrentWorkPr: boolean;
  lastActivityAtMs: number;
  settledAtMs?: number;
  snoozedUntilMs?: number;
};

export type PrOverviewReviewDecision = 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED';

export type PrOverviewSource = 'session_only' | 'remote_only' | 'both';

/** Read-only remote PR/MR summary returned by hosted GitHub, public REST, or machine RPC. */
export type RemotePullRequestSummary = {
  /** Case-folded canonical PR URL (`parsePullRequestUrl(...).key`). */
  key: string;
  provider: PullRequestProvider;
  baseUrl: string;
  repoFullName: string;
  /** Canonical repository key (`remoteRepoKey`). */
  repoKey: string;
  number: number;
  url: string;
  title: string;
  status: PrStatus;
  displayStatus: PrDisplayStatus;
  authorLogin?: string;
  authorAvatarUrl?: string;
  headRefName?: string;
  baseRefName?: string;
  updatedAtMs: number;
  createdAtMs?: number;
  ci: SessionPullRequestCiState | null;
  merge: SessionPullRequestMergeState | null;
  reviewDecision?: PrOverviewReviewDecision | null;
  commentCount?: number;
  additions?: number;
  deletions?: number;
};

export type PrOverviewItem = {
  key: string;
  provider: PullRequestProvider;
  baseUrl: string;
  repoFullName: string;
  repoKey: string;
  remoteRepo: RemoteRepoRef;
  number: number;
  url: string;
  /** Remote PR title when known; null when derived solely from Session metadata. */
  remoteTitle: string | null;
  /** Best display title: remote title -> primary session title -> `repo#number`. */
  title: string;
  status: PrStatus;
  displayStatus: PrDisplayStatus;
  queued: boolean;
  ci: SessionPullRequestCiState | null;
  merge: SessionPullRequestMergeState | null;
  readiness: SessionPullRequestReadiness | null;
  reviewDecision: PrOverviewReviewDecision | null;
  authorLogin?: string;
  authorAvatarUrl?: string;
  headRefName?: string;
  baseRefName?: string;
  /** Latest known PR provider revision (epoch ms) used for freshness arbitration. */
  providerUpdatedAtMs: number;
  /** Latest timestamp across provider updates and linked session activity (epoch ms). */
  updatedAtMs: number;
  createdAtMs?: number;
  commentCount?: number;
  additions?: number;
  deletions?: number;
  source: PrOverviewSource;
  linkedSessions: PrOverviewLinkedSession[];
  primarySession: PrOverviewLinkedSession | null;
  /** Open/draft PR whose linked sessions are all settled or archived (none active). */
  settledButUnmerged: boolean;
  /** Open/draft/queued PR whose linked sessions are all archived. */
  allLinkedArchived: boolean;
  /** Merged/closed PR that still has at least one non-archived linked session. */
  mergedWithActiveSessions: boolean;
  /** Actionable PR: failing CI, conflicts/blocked, requested changes, or settledButUnmerged. */
  needsAttention: boolean;
  /** Lower rank sorts first in attention priority mode. */
  attentionRank: number;
};

export type PrOverviewRepoOption = {
  repoKey: string;
  provider: PullRequestProvider;
  baseUrl: string;
  repoFullName: string;
  remoteRepo: RemoteRepoRef;
  openCount: number;
  attentionCount: number;
  settledUnmergedCount: number;
  totalCount: number;
  latestUpdatedAtMs: number;
};

export type PrOverviewStateFilter = 'open' | 'merged' | 'closed' | 'all';
export type PrOverviewAttentionFilter = 'all' | 'settled_unmerged' | 'needs_action';
export type PrOverviewGroupMode = 'time' | 'repo' | 'flat';
export type PrOverviewSortMode = 'attention' | 'updated';
export type PrOverviewRecencyGroupId = 'today' | 'yesterday' | 'this_week' | 'earlier';

export type PrOverviewFilter = {
  repoKey?: string | null;
  state: PrOverviewStateFilter;
  linkedOnly: boolean;
  attention: PrOverviewAttentionFilter;
  query: string;
};

export type PrOverviewGroup = {
  repoKey: string;
  provider: PullRequestProvider;
  baseUrl: string;
  repoFullName: string;
  remoteRepo: RemoteRepoRef;
  openCount: number;
  attentionCount: number;
  items: PrOverviewItem[];
};

export type PrOverviewRecencyGroup = {
  id: PrOverviewRecencyGroupId;
  items: PrOverviewItem[];
};
