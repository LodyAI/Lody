import {
  getCurrentPullRequestsByRepository,
  isBotSession,
  readSessionBotContextKind,
  resolveSessionPullRequests,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import {
  autoDeliverOptionsSchema,
  compactWhenIdleDetectionSchema,
  matchCompactWhenIdleSettings,
  type AutomationContinuation,
  type AutomationReceipt,
  type AutomationRuleDraft,
  type AutomationSettings,
  type CompactWhenIdleDetection,
} from '@lody/shared/automations';
import type { Delivery } from '../storage/ledger';
import { automationIdentity, type AutomationLedger } from '../storage/ledger';
import { pullRequestCheckpointId } from '../sources/pull-requests';
import { DELIVERY_EVENT_TYPE } from './delivery';
import { CompactIdleBoundarySchema } from '../compact-idle-boundary';

export const isQuotaRecoveryReceipt = (receipt: AutomationReceipt): boolean =>
  receipt.event.type === 'provider.quota.exhausted' &&
  receipt.rule.handler.kind === 'policy' &&
  receipt.rule.handler.policy === 'recover-capacity';

/**
 * Quota recovery without fresh availability waits either until the recorded reset
 * estimate (to trigger a single refresh query) or at the `Number.MAX_SAFE_INTEGER`
 * sentinel until an explicit capacity push bumps `capacityWakeRevision`.
 */
export const quotaRecoveryRetryAt = (receipt: AutomationReceipt, now: number): number => {
  const estimatedReset = receipt.event.data.retryAt;
  return typeof estimatedReset === 'number' && estimatedReset > now
    ? estimatedReset
    : Number.MAX_SAFE_INTEGER;
};

/** Product behavior lives here. User programs only report a condition result. */
export function internalPolicy({ rule, event }: Delivery): AutomationContinuation[] {
  const handler = rule.handler;
  const sessionId = rule.scope.sessionId;
  if (handler.kind !== 'policy' || !sessionId || event.scope.sessionId !== sessionId) return [];
  switch (handler.policy) {
    case 'archive-after-merge':
      if (typeof event.data.prUrl !== 'string') return [];
      return [
        {
          key: event.id,
          condition: { kind: 'session.group.settled', parameters: { rootId: sessionId } },
          guard: { kind: 'github.pr.is_merged', parameters: { prUrl: event.data.prUrl } },
          action: { kind: 'session.archive', parameters: { sessionId } },
        },
      ];
    case 'recover-capacity':
      if (typeof event.data.workId !== 'string') return [];
      return [
        {
          key: event.data.workId,
          ...(event.type === 'provider.model.overloaded' && typeof event.data.retryAt === 'number'
            ? { notBefore: event.data.retryAt }
            : {}),
          action: {
            kind: 'agent.invoke',
            parameters: {
              target: { kind: 'existing', sessionId, onUnavailable: 'blocked' },
              input: { kind: 'pending_work', ref: event.data.workId },
              ifBusy: 'enqueue',
            },
          },
        },
      ];
    case 'auto-deliver':
      if (event.type !== DELIVERY_EVENT_TYPE || typeof event.data.step !== 'string') return [];
      return [
        {
          key: event.id,
          condition: { kind: 'session.group.settled', parameters: { rootId: sessionId } },
          guard: {
            kind: 'session.delivery.current',
            parameters: { sessionId, eventId: event.id },
          },
          action: {
            kind: 'agent.invoke',
            parameters: {
              target: { kind: 'existing', sessionId, onUnavailable: 'blocked' },
              input: { kind: 'delivery', ref: event.data.step, values: event.data },
              ifBusy: 'enqueue',
            },
          },
        },
      ];
    case 'compact-idle': {
      const { contextTokens, cacheTtlMs, leadTimeMs } = handler.options;
      const context = event.data.context;
      const idleBoundary = CompactIdleBoundarySchema.safeParse(event.data.idleBoundary);
      if (
        typeof contextTokens !== 'number' ||
        typeof cacheTtlMs !== 'number' ||
        typeof leadTimeMs !== 'number' ||
        event.data.outcome !== 'completed' ||
        event.data.released !== true ||
        event.data.finalized !== true ||
        !context ||
        typeof context !== 'object' ||
        Array.isArray(context) ||
        typeof context.used !== 'number' ||
        context.used < contextTokens ||
        typeof event.data.turnId !== 'string' ||
        !idleBoundary.success
      )
        return [];
      // Prefer the agent-reported cache deadline (Sorbet usage metadata) over
      // the operator-estimated TTL: the estimate can be wrong about both the
      // provider TTL and when the cache last refreshed. The deadline anchors
      // both the schedule and the admission guard to the same clock, so the
      // compaction either lands before expiry or is dropped as expired.
      const promptCache = event.data.promptCache;
      const reportedExpiresAt =
        promptCache !== null &&
        typeof promptCache === 'object' &&
        !Array.isArray(promptCache) &&
        typeof (promptCache as { expiresAtUnixMs?: unknown }).expiresAtUnixMs === 'number' &&
        Number.isFinite((promptCache as { expiresAtUnixMs: number }).expiresAtUnixMs)
          ? (promptCache as { expiresAtUnixMs: number }).expiresAtUnixMs
          : undefined;
      const expiresAt = reportedExpiresAt ?? event.observedAt + cacheTtlMs;
      return [
        {
          key: event.id,
          notBefore: expiresAt - leadTimeMs,
          action: {
            kind: 'session.compact',
            parameters: {
              sessionId,
              idleTurnId: event.data.turnId,
              expiresAt,
              idleBoundary: idleBoundary.data,
            },
          },
        },
      ];
    }
  }
  return [];
}

const ARCHIVE_ENABLED_WITH_MERGED_PR = 'session.archive.enabled_with_merged_pr';

function admitCurrentMergedPrs(
  ledger: AutomationLedger,
  meta: SessionMeta,
  revision: number,
  now: number
): void {
  for (const pr of getCurrentPullRequestsByRepository(resolveSessionPullRequests(meta))) {
    if (pr.status !== 'merged') continue;
    const observation = ledger.checkpoint(pullRequestCheckpointId(meta.id, pr.url));
    if (observation?.data.status !== 'merged') continue;
    ledger.publish({
      id: automationIdentity(ARCHIVE_ENABLED_WITH_MERGED_PR, meta.id, revision, pr.url),
      source: 'lody/archive-after-merge',
      type: ARCHIVE_ENABLED_WITH_MERGED_PR,
      version: 1,
      subject: pr.url,
      observedAt: now,
      scope: { workspaceId: ledger.workspaceId, sessionId: meta.id },
      data: { prUrl: pr.url },
      provenance: 'command',
      completeness: 'observed',
      depth: 0,
    });
  }
}

const policies = {
  archiveAfterMerge: {
    policy: 'archive-after-merge',
    event: ['github.pr.merged', ARCHIVE_ENABLED_WITH_MERGED_PR],
    action: 'session.archive',
  },
  recoverCapacity: {
    policy: 'recover-capacity',
    event: ['provider.quota.exhausted', 'provider.model.overloaded'],
    action: 'agent.invoke',
  },
  compactWhenIdle: {
    policy: 'compact-idle',
    event: 'session.turn.finalized',
    action: 'session.compact',
  },
  autoDeliver: {
    policy: 'auto-deliver',
    event: DELIVERY_EVENT_TYPE,
    action: 'agent.invoke',
  },
} as const;

/** PR linkage lives on the owner meta; the scope stays the configuring Session. */
export function sessionPullRequestOwnerMeta(meta: SessionMeta, owner?: SessionMeta): SessionMeta {
  if (!meta.parentSessionId || resolveSessionPullRequests(meta).length > 0) return meta;
  if (!owner || owner.id !== meta.parentSessionId) return meta;
  return {
    ...meta,
    pullRequests: owner.pullRequests,
    pullRequestState: owner.pullRequestState,
  };
}

export function configureSessionPolicies(
  ledger: AutomationLedger,
  sessionId: string,
  userId: string,
  settings: AutomationSettings,
  now: number,
  meta?: SessionMeta
): void {
  for (const key of Object.keys(policies) as (keyof typeof policies)[]) {
    const value = settings[key];
    if (value === undefined) continue;
    const policy = policies[key];
    const id = automationIdentity('session-policy', sessionId, policy.policy);
    const draft: AutomationRuleDraft = {
      id,
      name: policy.policy,
      scope: { workspaceId: ledger.workspaceId, sessionId },
      selector: { types: typeof policy.event === 'string' ? [policy.event] : [...policy.event] },
      enabled: value !== false,
      handler: {
        kind: 'policy',
        policy: policy.policy,
        options: typeof value === 'object' ? value : {},
      },
      grants: {
        actions: [policy.action],
        sessionIds: [sessionId],
        bindingIds: [],
        agentRoleIds: [],
        allowLinkedSession: false,
        allowCapacityAttempt: policy.policy === 'recover-capacity',
      },
      budget: {
        maxActionsPerEvent: 1,
        // One Auto delivery enablement shares a correlation: one Create PR, bounded
        // repairs and one merge request per head.
        maxInvocationsPerCorrelation: policy.policy === 'auto-deliver' ? 64 : 8,
        maxPendingActions: 128,
        maxDepth: 8,
      },
    };
    const previous = ledger.rule(id);
    const rule = ledger.upsert(draft, userId, now, previous?.revision ?? 0);
    if (key === 'archiveAfterMerge' && rule.enabled && !previous?.enabled && meta?.id === sessionId)
      admitCurrentMergedPrs(ledger, meta, rule.revision, now);
  }
}

/** Preserve an enabled recovery setting created before overload observations existed. */
export function upgradeCapacityPolicies(ledger: AutomationLedger, now: number): void {
  for (const rule of ledger.rules()) {
    if (
      rule.ownerMachineId === ledger.machineId &&
      rule.handler.kind === 'policy' &&
      rule.handler.policy === 'recover-capacity' &&
      rule.scope.sessionId &&
      !rule.selector.types.includes('provider.model.overloaded')
    )
      configureSessionPolicies(
        ledger,
        rule.scope.sessionId,
        rule.ownerUserId,
        { recoverCapacity: rule.enabled },
        now
      );
  }
}

export function isEligibleForDefaultBotCompact(
  meta: Pick<SessionMeta, 'bot' | 'isArchived' | 'settledAt'>
): boolean {
  return (
    isBotSession(meta) &&
    !meta.isArchived &&
    meta.settledAt === undefined &&
    readSessionBotContextKind(meta) !== 'collab_request'
  );
}

export function hasCompactWhenIdlePolicyRule(ledger: AutomationLedger, sessionId: string): boolean {
  return Boolean(
    ledger.rule(automationIdentity('session-policy', sessionId, policies.compactWhenIdle.policy))
  );
}

/**
 * Seeds `compactWhenIdle` once for active Bot conversations (`chat`, `channel`,
 * `trigger`), preserving any explicit user toggle (including `enabled: false`).
 */
export function ensureBotCompactWhenIdleDefault(
  ledger: AutomationLedger,
  meta: SessionMeta,
  now: number,
  detection?: CompactWhenIdleDetection | null
): boolean {
  if (!isEligibleForDefaultBotCompact(meta) || !meta.userId) return false;
  if (hasCompactWhenIdlePolicyRule(ledger, meta.id)) return false;
  const parsedDetection = detection
    ? compactWhenIdleDetectionSchema.safeParse(detection)
    : undefined;
  configureSessionPolicies(
    ledger,
    meta.id,
    meta.userId,
    {
      compactWhenIdle: matchCompactWhenIdleSettings(
        parsedDetection?.success ? parsedDetection.data : undefined
      ),
    },
    now,
    meta
  );
  return true;
}

export function sessionPolicySettings(
  ledger: AutomationLedger,
  sessionId: string
): AutomationSettings {
  const result: AutomationSettings = {};
  for (const key of Object.keys(policies) as (keyof typeof policies)[]) {
    const rule = ledger.rule(automationIdentity('session-policy', sessionId, policies[key].policy));
    if (!rule?.enabled || rule.handler.kind !== 'policy') {
      result[key] = false;
      continue;
    }
    if (key === 'compactWhenIdle') {
      const { contextTokens, cacheTtlMs, leadTimeMs } = rule.handler.options;
      if (
        typeof contextTokens === 'number' &&
        typeof cacheTtlMs === 'number' &&
        typeof leadTimeMs === 'number'
      )
        result.compactWhenIdle = { contextTokens, cacheTtlMs, leadTimeMs };
    } else if (key === 'autoDeliver') {
      const parsed = autoDeliverOptionsSchema.safeParse(rule.handler.options);
      result.autoDeliver = parsed.success ? parsed.data : false;
    } else result[key] = true;
  }
  return result;
}
