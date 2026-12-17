/**
 * Device-local eligibility and passive-ignore auto-retreat policy for the
 * open-source GitHub Star card on the desktop Chat Landing page.
 *
 * Everything here is pure and reads only local signals the client already holds:
 * no product-cloud query, no cold-start nag, and no eternal banner that stays
 * on screen until the user hunts down a close button.
 */

const HOUR_MS = 60 * 60 * 1_000;
const DAY_MS = 24 * HOUR_MS;

export const GITHUB_STAR_MIN_ACTIVE_DAYS_HABIT = 3;
export const GITHUB_STAR_MIN_SESSIONS_HABIT = 5;

export const GITHUB_STAR_MIN_ACTIVE_DAYS_SHIPPED = 2;
export const GITHUB_STAR_MIN_LINES_SHIPPED = 500;

export const GITHUB_STAR_PASSIVE_IMPRESSION_LIMIT = 3;
export const GITHUB_STAR_IMPRESSION_DEDUPE_WINDOW_MS = 12 * HOUR_MS;
export const GITHUB_STAR_IMPRESSION_DWELL_MS = 2_000;

export const GITHUB_STAR_PASSIVE_SNOOZE_MS = 45 * DAY_MS;
export const GITHUB_STAR_DISMISS_COOLDOWN_MS = 60 * DAY_MS;
export const GITHUB_STAR_MAX_SNOOZE_CYCLES = 2;

export const GITHUB_STAR_MAX_NEEDS_YOU_SESSIONS = 2;

export type GitHubStarCardState = {
  schemaVersion: 1;
  starredAtMs: number | null;
  permanentlyDismissed: boolean;
  snoozedUntilMs: number | null;
  /** Completed snooze cycles (either explicit dismiss or passive-ignore threshold). */
  snoozeCycleCount: number;
  /** Impressions recorded in the current active cycle. */
  windowImpressionCount: number;
  lastImpressionAtMs: number | null;
};

export type GitHubStarEngagementSignals = {
  /** Distinct local calendar days with session activity. */
  activeDays: number;
  /** Root sessions belonging to the current user in this workspace. */
  totalSessions: number;
  /** Lines added + removed across recent sessions. */
  linesChanged: number;
  /** Merged pull requests linked to recent sessions. */
  mergedPrs: number;
};

export type GitHubStarCardBlockReason =
  | 'already_starred'
  | 'permanently_dismissed'
  | 'snoozed'
  | 'setup_or_notice_active'
  | 'draft_in_progress'
  | 'workspace_busy'
  | 'insufficient_value_delivered';

export type GitHubStarCardEligibilityInput = {
  state: GitHubStarCardState;
  nowMs: number;
  engagement: GitHubStarEngagementSignals;
  hasLandingHint: boolean;
  hasComposerNotice: boolean;
  hasSidebarPromo: boolean;
  hasActiveDraft: boolean;
  needsYouCount: number;
};

export function createGitHubStarCardState(): GitHubStarCardState {
  return {
    schemaVersion: 1,
    starredAtMs: null,
    permanentlyDismissed: false,
    snoozedUntilMs: null,
    snoozeCycleCount: 0,
    windowImpressionCount: 0,
    lastImpressionAtMs: null,
  };
}

function isPositiveTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function toNonNegativeInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

export function normalizeGitHubStarCardState(raw: unknown): GitHubStarCardState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return createGitHubStarCardState();
  }
  const record = raw as Record<string, unknown>;
  const snoozeCycleCount = toNonNegativeInt(record.snoozeCycleCount);
  return {
    schemaVersion: 1,
    starredAtMs: isPositiveTimestamp(record.starredAtMs) ? record.starredAtMs : null,
    permanentlyDismissed:
      record.permanentlyDismissed === true || snoozeCycleCount >= GITHUB_STAR_MAX_SNOOZE_CYCLES,
    snoozedUntilMs: isPositiveTimestamp(record.snoozedUntilMs) ? record.snoozedUntilMs : null,
    snoozeCycleCount,
    windowImpressionCount: Math.min(
      GITHUB_STAR_PASSIVE_IMPRESSION_LIMIT,
      toNonNegativeInt(record.windowImpressionCount)
    ),
    lastImpressionAtMs: isPositiveTimestamp(record.lastImpressionAtMs)
      ? record.lastImpressionAtMs
      : null,
  };
}

export function hasEarnedGitHubStarAsk(signals: GitHubStarEngagementSignals): boolean {
  const habitEarned =
    signals.activeDays >= GITHUB_STAR_MIN_ACTIVE_DAYS_HABIT &&
    signals.totalSessions >= GITHUB_STAR_MIN_SESSIONS_HABIT;
  if (habitEarned) return true;

  const shippedEarned =
    signals.activeDays >= GITHUB_STAR_MIN_ACTIVE_DAYS_SHIPPED &&
    (signals.mergedPrs >= 1 || signals.linesChanged >= GITHUB_STAR_MIN_LINES_SHIPPED);
  return shippedEarned;
}

export function resolveGitHubStarCardBlockReason(
  input: GitHubStarCardEligibilityInput
): GitHubStarCardBlockReason | null {
  const { state, nowMs, engagement } = input;
  if (state.starredAtMs != null) return 'already_starred';
  if (state.permanentlyDismissed || state.snoozeCycleCount >= GITHUB_STAR_MAX_SNOOZE_CYCLES) {
    return 'permanently_dismissed';
  }
  if (state.snoozedUntilMs != null && nowMs < state.snoozedUntilMs) {
    return 'snoozed';
  }
  if (input.hasLandingHint || input.hasComposerNotice || input.hasSidebarPromo) {
    return 'setup_or_notice_active';
  }
  if (input.hasActiveDraft) return 'draft_in_progress';
  if (input.needsYouCount > GITHUB_STAR_MAX_NEEDS_YOU_SESSIONS) return 'workspace_busy';
  if (!hasEarnedGitHubStarAsk(engagement)) return 'insufficient_value_delivered';
  return null;
}

export function isGitHubStarCardEligible(input: GitHubStarCardEligibilityInput): boolean {
  return resolveGitHubStarCardBlockReason(input) === null;
}

/**
 * Records a meaningful visit impression (deduplicated per 12h window). Reaching
 * `GITHUB_STAR_PASSIVE_IMPRESSION_LIMIT` auto-snoozes without requiring a close click.
 */
export function recordGitHubStarCardImpression(
  state: GitHubStarCardState,
  nowMs: number
): GitHubStarCardState {
  if (!isPositiveTimestamp(nowMs)) return state;
  if (state.starredAtMs != null || state.permanentlyDismissed) return state;
  if (
    state.lastImpressionAtMs != null &&
    nowMs >= state.lastImpressionAtMs &&
    nowMs - state.lastImpressionAtMs < GITHUB_STAR_IMPRESSION_DEDUPE_WINDOW_MS
  ) {
    return state;
  }

  const nextImpressions = state.windowImpressionCount + 1;
  if (nextImpressions < GITHUB_STAR_PASSIVE_IMPRESSION_LIMIT) {
    return {
      ...state,
      snoozedUntilMs: null,
      windowImpressionCount: nextImpressions,
      lastImpressionAtMs: nowMs,
    };
  }

  const nextCycles = state.snoozeCycleCount + 1;
  const retire = nextCycles >= GITHUB_STAR_MAX_SNOOZE_CYCLES;
  return {
    ...state,
    permanentlyDismissed: retire,
    snoozedUntilMs: retire ? null : nowMs + GITHUB_STAR_PASSIVE_SNOOZE_MS,
    snoozeCycleCount: nextCycles,
    windowImpressionCount: 0,
    lastImpressionAtMs: nowMs,
  };
}

/**
 * First explicit dismiss snoozes for 60 days; the second explicit dismiss (or
 * second total snooze cycle) retires the card permanently.
 */
export function markGitHubStarCardDismissed(
  state: GitHubStarCardState,
  nowMs: number
): GitHubStarCardState {
  const nextCycles = state.snoozeCycleCount + 1;
  const retire = nextCycles >= GITHUB_STAR_MAX_SNOOZE_CYCLES;
  return {
    ...state,
    permanentlyDismissed: retire,
    snoozedUntilMs: retire ? null : nowMs + GITHUB_STAR_DISMISS_COOLDOWN_MS,
    snoozeCycleCount: nextCycles,
    windowImpressionCount: 0,
  };
}

export function markGitHubStarCardClicked(
  state: GitHubStarCardState,
  nowMs: number
): GitHubStarCardState {
  return {
    ...state,
    starredAtMs: nowMs,
    permanentlyDismissed: false,
    snoozedUntilMs: null,
    windowImpressionCount: 0,
  };
}
