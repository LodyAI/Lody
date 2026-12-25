export const ANNUAL_REVIEW_DISMISSED_STORAGE_KEY = 'lody:annual-review:dismissed:v1';

type DismissedRecord = Record<string, number>;

/**
 * Resolves which calendar year the Annual Review experience features.
 * December highlights the concluding current year; January through November
 * reflect back on the completed previous year.
 */
export function resolveFeaturedReviewYear(now: Date = new Date()): number {
  const month = now.getMonth();
  return month === 11 ? now.getFullYear() : now.getFullYear() - 1;
}

/**
 * Annual Review arrival invitations surface passively during year-end / new-year
 * reflection season (December and January). Outside those months, users can still
 * open their review from the sidebar action or command palette at any time.
 */
export function isAnnualReviewSeason(now: Date = new Date()): boolean {
  const month = now.getMonth();
  return month === 11 || month === 0;
}

function makeDismissKey(workspaceKey: string, year: number): string {
  return `${workspaceKey || 'default'}::${year}`;
}

export function readDismissedAnnualReviews(): DismissedRecord {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(ANNUAL_REVIEW_DISMISSED_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: DismissedRecord = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'number' && Number.isFinite(v)) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function isAnnualReviewDismissed(workspaceKey: string, year: number): boolean {
  const record = readDismissedAnnualReviews();
  return Object.hasOwn(record, makeDismissKey(workspaceKey, year));
}

export function dismissAnnualReview(
  workspaceKey: string,
  year: number,
  nowMs: number = Date.now()
): void {
  if (typeof window === 'undefined') return;
  try {
    const current = readDismissedAnnualReviews();
    current[makeDismissKey(workspaceKey, year)] = nowMs;
    window.localStorage.setItem(ANNUAL_REVIEW_DISMISSED_STORAGE_KEY, JSON.stringify(current));
  } catch {
    // Storage unavailability is non-fatal.
  }
}

export function shouldShowAnnualReviewInvitation(args: {
  readonly now?: Date;
  readonly workspaceKey: string;
  readonly year?: number;
  readonly isE2e?: boolean;
  readonly isEmbedded?: boolean;
  readonly hasLandingHint?: boolean;
  readonly hasComposerNotice?: boolean;
  readonly hasActiveDraft?: boolean;
}): boolean {
  const now = args.now ?? new Date();
  const year = args.year ?? resolveFeaturedReviewYear(now);
  if (args.isE2e || args.isEmbedded) return false;
  if (args.hasLandingHint || args.hasComposerNotice || args.hasActiveDraft) return false;
  if (!isAnnualReviewSeason(now)) return false;
  return !isAnnualReviewDismissed(args.workspaceKey, year);
}
