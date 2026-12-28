export const BILLING_PLAN_TIERS = ['free', 'plus', 'enterprise'] as const;
export type BillingPlanTier = (typeof BILLING_PLAN_TIERS)[number];
export type PaidBillingPlanTier = Exclude<BillingPlanTier, 'free'>;

export const FREE_WORKSPACE_LIMIT = 2;
export const FREE_WORKSPACE_MEMBER_LIMIT = 3;
export const FREE_SESSION_LIMIT_PER_WORKSPACE = 200;

export type SessionQuotaKind = 'session_create' | 'session_turn';

export type BillingQuotaEntitlement = {
  effectivePlanTier: BillingPlanTier | null | undefined;
  checkoutPending?: boolean;
};

export type BillingQuotaAdmission =
  | { allowed: true }
  | {
      allowed: false;
      reason: 'checkout_pending' | 'limit_reached';
      current: number;
      limit: number;
    };

export type BillingQuotaRejection = Extract<BillingQuotaAdmission, { allowed: false }>;

export function formatSessionQuotaRejection(
  kind: SessionQuotaKind,
  rejection: BillingQuotaRejection
): string {
  if (rejection.reason === 'checkout_pending' || kind === 'session_turn') {
    return kind === 'session_create'
      ? 'Complete checkout before creating sessions in this workspace.'
      : 'Complete checkout before sending messages in this workspace.';
  }
  return `Free workspaces can create up to ${rejection.limit} sessions (currently ${rejection.current}).`;
}

/**
 * A paid workspace with no pending checkout can never be blocked, so a caller
 * that has to pay for the current count (a Flock scan, a cache read) may skip
 * it. Same rule `evaluateBillingQuota` applies, so the two cannot drift.
 */
export function isBillingQuotaExempt(entitlement: BillingQuotaEntitlement): boolean {
  return !entitlement.checkoutPending && entitlement.effectivePlanTier !== 'free';
}

export function evaluateBillingQuota(
  args: BillingQuotaEntitlement & { current: number; limit: number }
): BillingQuotaAdmission {
  if (isBillingQuotaExempt(args)) {
    return { allowed: true };
  }

  if (args.checkoutPending) {
    return {
      allowed: false,
      reason: 'checkout_pending',
      current: args.current,
      limit: args.limit,
    };
  }

  if (args.current < args.limit) {
    return { allowed: true };
  }

  return {
    allowed: false,
    reason: 'limit_reached',
    current: args.current,
    limit: args.limit,
  };
}

/**
 * Session-create admission derived from the local Flock session index.
 * `sessionCount` is `null` while that index has not hydrated: the count-based
 * limit then fails open, but a pending checkout still blocks because deciding
 * it needs no count.
 */
export function evaluateSessionCreateQuota(
  args: BillingQuotaEntitlement & { sessionCount: number | null }
): BillingQuotaAdmission {
  return evaluateBillingQuota({
    effectivePlanTier: args.effectivePlanTier,
    checkoutPending: args.checkoutPending,
    current: args.sessionCount ?? 0,
    limit: FREE_SESSION_LIMIT_PER_WORKSPACE,
  });
}

/**
 * Per-turn send admission. Free workspaces have no per-session turn cap;
 * only workspaces with an incomplete checkout are blocked from sending.
 */
export function evaluateSessionTurnQuota(
  entitlement: BillingQuotaEntitlement
): BillingQuotaAdmission {
  if (entitlement.checkoutPending) {
    return {
      allowed: false,
      reason: 'checkout_pending',
      current: 0,
      limit: 0,
    };
  }
  return { allowed: true };
}
