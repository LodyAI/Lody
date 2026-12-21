import type { TelemetryBillingEntrySource, TelemetryPaywallKind } from '@lody/shared';
import { capturePostHogEvent, type PostHogAnalyticsClient } from './posthog-analytics';

const PAYWALL_NAVIGATION_TTL_MS = 30_000;
let lastPaywallNavigationAtMs: number | null = null;

export function markPaywallBillingNavigation(nowMs = Date.now()): void {
  lastPaywallNavigationAtMs = nowMs;
}

export function consumeBillingEntrySource(
  hasReferral: boolean,
  nowMs = Date.now()
): TelemetryBillingEntrySource {
  const fromPaywall =
    lastPaywallNavigationAtMs !== null &&
    nowMs - lastPaywallNavigationAtMs <= PAYWALL_NAVIGATION_TTL_MS;
  lastPaywallNavigationAtMs = null;
  if (fromPaywall) return 'paywall';
  if (hasReferral) return 'referral';
  return 'settings';
}

export function capturePaywallShown(
  postHog: PostHogAnalyticsClient | null | undefined,
  wallKind: TelemetryPaywallKind,
  upgradeCtaVisible: boolean
): void {
  capturePostHogEvent(postHog, 'billing/paywall_shown', {
    wall_kind: wallKind,
    upgrade_cta_visible: upgradeCtaVisible,
  });
}

export function capturePaywallUpgradeClicked(
  postHog: PostHogAnalyticsClient | null | undefined,
  wallKind: TelemetryPaywallKind
): void {
  markPaywallBillingNavigation();
  capturePostHogEvent(postHog, 'billing/paywall_upgrade_clicked', {
    wall_kind: wallKind,
  });
}
