import {
  buildLiveActivitySemanticKey,
  resolveLiveActivityLifecycle,
  type LiveActivityConversationItem,
  type LiveActivityLifecycle,
  type LiveActivityStatusCounts,
} from '@lody/shared';
import type { LiveActivitySummarySyncResult } from './notification-service';

export type LiveActivityBuiltSummary = {
  activityId: string;
  totalCount: number;
  statusCounts: LiveActivityStatusCounts;
  items: LiveActivityConversationItem[];
  updatedAt: number;
};

export type LiveActivitySyncRequestOptions = {
  /**
   * Critical transitions (permission/question alerts, explicit urgent syncs)
   * bypass the burst cooldown while still deduplicating unchanged semantics
   * and collapsing concurrent in-flight requests.
   */
  urgent?: boolean;
};

export type LiveActivitySyncCoordinatorOptions = {
  buildSummary: (
    userId: string,
    previousItems: readonly LiveActivityConversationItem[]
  ) => Promise<LiveActivityBuiltSummary>;
  sendSummary: (
    userId: string,
    summary: LiveActivityBuiltSummary
  ) => Promise<LiveActivitySummarySyncResult>;
  onError?: (userId: string, error: unknown) => void;
  burstWindowMs?: number;
  now?: () => number;
};

type UserSyncState = {
  lastSentSemanticKey: string | null;
  lastSentLifecycle: LiveActivityLifecycle | null;
  lastSentAttentionCount: number;
  lastSentAt: number | null;
  lastItems: LiveActivityConversationItem[];
  inFlight: Promise<LiveActivitySummarySyncResult> | null;
  dirtyWhileInFlight: boolean;
  urgentWhileInFlight: boolean;
  pendingTimer: ReturnType<typeof setTimeout> | null;
  pendingResolvers: Array<(result: LiveActivitySummarySyncResult) => void>;
};

export const DEFAULT_LIVE_ACTIVITY_BURST_WINDOW_MS = 1_000;

export class LiveActivitySyncCoordinator {
  private readonly states = new Map<string, UserSyncState>();
  private readonly burstWindowMs: number;
  private readonly now: () => number;
  private disposed = false;

  constructor(private readonly options: LiveActivitySyncCoordinatorOptions) {
    this.burstWindowMs = Math.max(
      0,
      options.burstWindowMs ?? DEFAULT_LIVE_ACTIVITY_BURST_WINDOW_MS
    );
    this.now = options.now ?? (() => Date.now());
  }

  private getOrCreateState(userId: string): UserSyncState {
    const existing = this.states.get(userId);
    if (existing) return existing;
    const created: UserSyncState = {
      lastSentSemanticKey: null,
      lastSentLifecycle: null,
      lastSentAttentionCount: 0,
      lastSentAt: null,
      lastItems: [],
      inFlight: null,
      dirtyWhileInFlight: false,
      urgentWhileInFlight: false,
      pendingTimer: null,
      pendingResolvers: [],
    };
    this.states.set(userId, created);
    return created;
  }

  async sync(
    userId: string,
    requestOptions: LiveActivitySyncRequestOptions = {}
  ): Promise<LiveActivitySummarySyncResult> {
    if (this.disposed) {
      return { sent: false, reason: 'disposed' };
    }
    const state = this.getOrCreateState(userId);
    const urgent = requestOptions.urgent === true;

    if (state.inFlight) {
      state.dirtyWhileInFlight = true;
      state.urgentWhileInFlight = state.urgentWhileInFlight || urgent;
      return new Promise<LiveActivitySummarySyncResult>((resolve) => {
        state.pendingResolvers.push(resolve);
      });
    }

    const elapsedMs = state.lastSentAt === null ? Infinity : this.now() - state.lastSentAt;
    if (urgent || this.burstWindowMs === 0 || elapsedMs >= this.burstWindowMs) {
      this.clearPendingTimer(state);
      return this.executeSync(userId, state);
    }

    // Inside the short burst cooldown window: peek the latest semantic summary so
    // unchanged states short-circuit immediately and lifecycle/attention changes
    // (active <-> ended, permission/question) escalate without waiting.
    let preview: LiveActivityBuiltSummary;
    try {
      preview = await this.options.buildSummary(userId, state.lastItems);
    } catch (error) {
      this.options.onError?.(userId, error);
      return { sent: false, reason: 'summary_build_failed' };
    }
    if (this.disposed) {
      return { sent: false, reason: 'disposed' };
    }
    // Re-check in case another call became in-flight while `buildSummary` awaited.
    if (state.inFlight) {
      state.dirtyWhileInFlight = true;
      return new Promise<LiveActivitySummarySyncResult>((resolve) => {
        state.pendingResolvers.push(resolve);
      });
    }

    const semanticKey = buildLiveActivitySemanticKey(preview);
    if (semanticKey === state.lastSentSemanticKey) {
      return { sent: false, reason: 'unchanged' };
    }
    const { lifecycle } = resolveLiveActivityLifecycle(preview);
    const attentionCount = preview.statusCounts.permission + preview.statusCounts.question;
    if (lifecycle !== state.lastSentLifecycle || attentionCount !== state.lastSentAttentionCount) {
      this.clearPendingTimer(state);
      return this.executeSync(userId, state, preview);
    }

    return this.scheduleTrailingFlush(userId, state);
  }

  private scheduleTrailingFlush(
    userId: string,
    state: UserSyncState
  ): Promise<LiveActivitySummarySyncResult> {
    const promise = new Promise<LiveActivitySummarySyncResult>((resolve) => {
      state.pendingResolvers.push(resolve);
    });
    if (!state.pendingTimer) {
      const remainingMs =
        state.lastSentAt === null
          ? 0
          : Math.max(0, this.burstWindowMs - (this.now() - state.lastSentAt));
      state.pendingTimer = setTimeout(() => {
        state.pendingTimer = null;
        void this.executeSync(userId, state);
      }, remainingMs);
      state.pendingTimer.unref?.();
    }
    return promise;
  }

  private clearPendingTimer(state: UserSyncState): void {
    if (state.pendingTimer) {
      clearTimeout(state.pendingTimer);
      state.pendingTimer = null;
    }
  }

  private resolveWaiters(
    waiters: Array<(result: LiveActivitySummarySyncResult) => void>,
    result: LiveActivitySummarySyncResult
  ): void {
    for (const resolve of waiters) {
      resolve(result);
    }
  }

  private executeSync(
    userId: string,
    state: UserSyncState,
    prebuiltSummary?: LiveActivityBuiltSummary
  ): Promise<LiveActivitySummarySyncResult> {
    const waiters = state.pendingResolvers.splice(0);
    const run = (async (): Promise<LiveActivitySummarySyncResult> => {
      try {
        if (this.disposed) {
          return { sent: false, reason: 'disposed' };
        }
        const summary =
          prebuiltSummary ?? (await this.options.buildSummary(userId, state.lastItems));
        if (this.disposed) {
          return { sent: false, reason: 'disposed' };
        }
        const semanticKey = buildLiveActivitySemanticKey(summary);
        if (semanticKey === state.lastSentSemanticKey) {
          return { sent: false, reason: 'unchanged' };
        }

        const result = await this.options.sendSummary(userId, summary);
        if (result.sent || result.reason === 'unchanged') {
          const { lifecycle } = resolveLiveActivityLifecycle(summary);
          state.lastSentSemanticKey = semanticKey;
          state.lastSentLifecycle = lifecycle;
          state.lastSentAttentionCount =
            summary.statusCounts.permission + summary.statusCounts.question;
          state.lastItems = summary.items;
          if (result.sent) {
            state.lastSentAt = this.now();
          }
        }
        return result;
      } catch (error) {
        this.options.onError?.(userId, error);
        return { sent: false, reason: 'summary_build_failed' };
      }
    })();

    state.inFlight = run;
    void run.then((result) => {
      if (state.inFlight === run) {
        state.inFlight = null;
      }
      this.resolveWaiters(waiters, result);

      if (this.disposed) {
        const remaining = state.pendingResolvers.splice(0);
        this.resolveWaiters(remaining, { sent: false, reason: 'disposed' });
        return;
      }
      if (state.dirtyWhileInFlight) {
        const followUpUrgent = state.urgentWhileInFlight;
        state.dirtyWhileInFlight = false;
        state.urgentWhileInFlight = false;
        void this.handleDirtyFollowUp(userId, state, followUpUrgent);
      }
    });

    return run;
  }

  private async handleDirtyFollowUp(
    userId: string,
    state: UserSyncState,
    urgent: boolean
  ): Promise<void> {
    if (this.disposed || state.inFlight) return;
    const elapsedMs = state.lastSentAt === null ? Infinity : this.now() - state.lastSentAt;
    if (urgent || this.burstWindowMs === 0 || elapsedMs >= this.burstWindowMs) {
      this.clearPendingTimer(state);
      await this.executeSync(userId, state);
      return;
    }

    let preview: LiveActivityBuiltSummary;
    try {
      preview = await this.options.buildSummary(userId, state.lastItems);
    } catch (error) {
      this.options.onError?.(userId, error);
      this.resolveWaiters(state.pendingResolvers.splice(0), {
        sent: false,
        reason: 'summary_build_failed',
      });
      return;
    }
    if (this.disposed || state.inFlight) return;

    const semanticKey = buildLiveActivitySemanticKey(preview);
    if (semanticKey === state.lastSentSemanticKey) {
      this.resolveWaiters(state.pendingResolvers.splice(0), {
        sent: false,
        reason: 'unchanged',
      });
      return;
    }

    const { lifecycle } = resolveLiveActivityLifecycle(preview);
    const attentionCount = preview.statusCounts.permission + preview.statusCounts.question;
    if (lifecycle !== state.lastSentLifecycle || attentionCount !== state.lastSentAttentionCount) {
      this.clearPendingTimer(state);
      await this.executeSync(userId, state, preview);
      return;
    }

    void this.scheduleTrailingFlush(userId, state);
  }

  dispose(): void {
    this.disposed = true;
    for (const state of this.states.values()) {
      this.clearPendingTimer(state);
      const waiters = state.pendingResolvers.splice(0);
      this.resolveWaiters(waiters, { sent: false, reason: 'disposed' });
    }
    this.states.clear();
  }
}
