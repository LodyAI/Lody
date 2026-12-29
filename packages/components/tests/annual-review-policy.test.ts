// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  ANNUAL_REVIEW_DISMISSED_STORAGE_KEY,
  dismissAnnualReview,
  isAnnualReviewDismissed,
  isAnnualReviewSeason,
  readDismissedAnnualReviews,
  resolveFeaturedReviewYear,
  shouldShowAnnualReviewInvitation,
} from '../src/lib/annual-review';

describe('annual-review policy', () => {
  it('resolves December to current year and January–November to previous year', () => {
    expect(resolveFeaturedReviewYear(new Date(2026, 11, 18))).toBe(2026);
    expect(resolveFeaturedReviewYear(new Date(2027, 0, 5))).toBe(2026);
    expect(resolveFeaturedReviewYear(new Date(2026, 5, 12))).toBe(2025);
  });

  it('limits passive arrival prompts to December and January', () => {
    expect(isAnnualReviewSeason(new Date(2026, 11, 1))).toBe(true);
    expect(isAnnualReviewSeason(new Date(2027, 0, 31))).toBe(true);
    expect(isAnnualReviewSeason(new Date(2026, 1, 1))).toBe(false);
    expect(isAnnualReviewSeason(new Date(2026, 7, 15))).toBe(false);
    expect(isAnnualReviewSeason(new Date(2026, 10, 30))).toBe(false);
  });

  it('persists dismissals per workspace and year, tolerating malformed storage', () => {
    expect(isAnnualReviewDismissed('ws-alpha', 2026)).toBe(false);

    dismissAnnualReview('ws-alpha', 2026, 1_700_000_000_000);
    expect(isAnnualReviewDismissed('ws-alpha', 2026)).toBe(true);
    expect(isAnnualReviewDismissed('ws-beta', 2026)).toBe(false);
    expect(isAnnualReviewDismissed('ws-alpha', 2025)).toBe(false);
    expect(readDismissedAnnualReviews()).toEqual({ 'ws-alpha::2026': 1_700_000_000_000 });

    window.localStorage.setItem(ANNUAL_REVIEW_DISMISSED_STORAGE_KEY, '{broken-json');
    expect(readDismissedAnnualReviews()).toEqual({});
    expect(isAnnualReviewDismissed('ws-alpha', 2026)).toBe(false);
  });

  it('suppresses arrival invitation during E2E, embedded mode, hints, drafts, off-season, or after dismiss', () => {
    const inSeason = new Date(2026, 11, 18);

    expect(
      shouldShowAnnualReviewInvitation({
        now: inSeason,
        workspaceKey: 'ws-1',
        dayCount: 30,
        year: 2026,
      })
    ).toBe(true);

    expect(
      shouldShowAnnualReviewInvitation({ now: inSeason, workspaceKey: 'ws-1', dayCount: 1 })
    ).toBe(true);
    expect(
      shouldShowAnnualReviewInvitation({ now: inSeason, workspaceKey: 'ws-1', dayCount: 0 })
    ).toBe(false);

    expect(
      shouldShowAnnualReviewInvitation({
        now: inSeason,
        workspaceKey: 'ws-1',
        dayCount: 30,
        isE2e: true,
      })
    ).toBe(false);
    expect(
      shouldShowAnnualReviewInvitation({
        now: inSeason,
        workspaceKey: 'ws-1',
        dayCount: 30,
        isEmbedded: true,
      })
    ).toBe(false);
    expect(
      shouldShowAnnualReviewInvitation({
        now: inSeason,
        workspaceKey: 'ws-1',
        dayCount: 30,
        hasLandingHint: true,
      })
    ).toBe(false);
    expect(
      shouldShowAnnualReviewInvitation({
        now: inSeason,
        workspaceKey: 'ws-1',
        dayCount: 30,
        hasComposerNotice: true,
      })
    ).toBe(false);
    expect(
      shouldShowAnnualReviewInvitation({
        now: inSeason,
        workspaceKey: 'ws-1',
        dayCount: 30,
        hasActiveDraft: true,
      })
    ).toBe(false);
    expect(
      shouldShowAnnualReviewInvitation({
        now: new Date(2026, 4, 10),
        workspaceKey: 'ws-1',
        dayCount: 30,
      })
    ).toBe(false);

    dismissAnnualReview('ws-1', 2026, 1_700_000_000_000);
    expect(
      shouldShowAnnualReviewInvitation({
        now: inSeason,
        workspaceKey: 'ws-1',
        dayCount: 30,
        year: 2026,
      })
    ).toBe(false);
  });
});
