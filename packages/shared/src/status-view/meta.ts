import type { SessionMeta } from '../schema';
import type { StatusViewSession } from './layout';
import type { StatusViewSessionPatch } from './command';
import { resolveLogicalParentRowId } from './opened-by-tree';
import { normalizeUnreadMessageAt } from './tiers';
/**
 * Adapters between Session metadata and the shared Status view planner
 * (`@lody/shared` `planStatusViewCommand`). Presence and permissions are not
 * metadata: callers that know them override `isWorking`, `canManage` and the rest.
 */

const finite = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

export type ActivityWatermarkMeta = Pick<
  SessionMeta,
  'lastMessageAt' | 'unreadMessageAt' | 'settledAt' | 'snoozedUntil' | 'focusRestoredAt'
>;

export type ComputeActivityWatermarkPatchOptions = {
  /** Default true. When false, preserves prior human unread watermark while advancing `lastMessageAt`. */
  alertUser?: boolean;
  /**
   * When true, atomically re-stamps `settledAt = max(currentSettledAt, next)` and clears
   * non-future `snoozedUntil` unless newer activity (`lastMessageAt > next`), a future
   * snooze (`snoozedUntil > next`), or a newer user Move-to-Focus (`focusRestoredAt`) has
   * already superseded this completion.
   */
  settleIfLatest?: boolean;
};

/**
 * Pure monotonic activity/unread/settle patch calculator shared by CLI turn completion
 * (`SessionDocument.setLastMessageAt`) and command-side activity updates.
 */
export function computeActivityWatermarkPatch(
  meta: ActivityWatermarkMeta | undefined,
  next: number,
  options?: ComputeActivityWatermarkPatchOptions
): Partial<SessionMeta> {
  const alertUser = options?.alertUser !== false;
  const currentLastMessageAt = finite(meta?.lastMessageAt);
  const patch: Partial<SessionMeta> = {};
  if (currentLastMessageAt === null || currentLastMessageAt < next) {
    patch.lastMessageAt = next;
  }
  if (alertUser) {
    if (meta?.unreadMessageAt !== undefined) {
      const currentUnreadAt = finite(meta.unreadMessageAt);
      if (currentUnreadAt === null || currentUnreadAt < next) {
        patch.unreadMessageAt = next;
      }
    }
  } else if (patch.lastMessageAt !== undefined && meta?.unreadMessageAt === undefined) {
    // Snapshot the prior human-unread watermark before advancing lastMessageAt
    // so legacy read/unread state survives while Agent-consumed turns stay quiet.
    patch.unreadMessageAt = currentLastMessageAt;
  }
  if (options?.settleIfLatest === true) {
    const supersededByNewerActivity = currentLastMessageAt !== null && currentLastMessageAt > next;
    const currentSnoozedUntil = finite(meta?.snoozedUntil);
    const hasFutureSnooze = currentSnoozedUntil !== null && currentSnoozedUntil > next;
    const currentSettledAt = finite(meta?.settledAt);
    const currentFocusRestoredAt = finite(meta?.focusRestoredAt);
    const restoredToFocus =
      currentFocusRestoredAt !== null &&
      (currentSettledAt === null || currentFocusRestoredAt > currentSettledAt);
    if (!supersededByNewerActivity && !hasFutureSnooze && !restoredToFocus) {
      const nextSettledAt = currentSettledAt !== null ? Math.max(currentSettledAt, next) : next;
      if (currentSettledAt === null || currentSettledAt < nextSettledAt) {
        patch.settledAt = nextSettledAt;
      }
      if (meta?.snoozedUntil !== undefined) {
        patch.snoozedUntil = undefined;
      }
    }
  }
  return patch;
}

export function statusViewSessionFromMeta(
  meta: SessionMeta,
  openedById: string | null
): StatusViewSession {
  const lastMessageAt = finite(meta.lastMessageAt);
  const unreadMessageAt = normalizeUnreadMessageAt(meta.unreadMessageAt);
  return {
    id: meta.id,
    title: meta.title ?? '',
    lastMessageAt,
    ...(unreadMessageAt !== undefined ? { unreadMessageAt } : {}),
    activityAt: lastMessageAt ?? (Date.parse(meta.createdAt ?? '') || 0),
    lastReadAt: finite(meta.lastReadAt),
    isPinned: meta.isPinned === true,
    pinSectionId: meta.pinSectionId ?? null,
    orderKey: meta.orderKey ?? null,
    snoozedUntil: finite(meta.snoozedUntil),
    settledAt: finite(meta.settledAt),
    focusRestoredAt: finite(meta.focusRestoredAt),
    openedById,
    isWorking: false,
    isWaitingPermission: false,
    canManage: true,
    canPrefer: true,
  };
}

/**
 * Status rows for a metadata set. Contained Tabs are dropped (they follow their
 * owner) and so are archived conversations, other than `keepArchivedId` (the
 * one acted on): status actions never reach an archived sub-conversation. A
 * conversation nests under its effective logical parent (`parentConversationId`,
 * falling back to `openedBySessionId`, or a Tab opener's owner), passing over
 * archived ancestors; `openedByRootSessionId` is a navigation route and never
 * selects operation targets (specs/session-relations.md).
 */
export function statusViewSessionsFromMetas(
  metas: readonly SessionMeta[],
  options: { keepArchivedId?: string } = {}
): StatusViewSession[] {
  const byId = new Map<string, SessionMeta>(metas.map((meta) => [meta.id, meta]));
  const kept = (meta: SessionMeta) =>
    !meta.parentSessionId && (meta.isArchived !== true || meta.id === options.keepArchivedId);
  const rowOf = (id: string | undefined): string | null => {
    const seen = new Set<string>();
    let cursor = id;
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const meta = byId.get(cursor);
      if (!meta) return cursor;
      if (meta.parentSessionId) cursor = meta.parentSessionId;
      else if (kept(meta)) return cursor;
      else cursor = resolveLogicalParentRowId(meta);
    }
    return null;
  };
  return metas
    .filter(kept)
    .map((meta) => statusViewSessionFromMeta(meta, rowOf(resolveLogicalParentRowId(meta))));
}

/** A planned patch as a metadata upsert: `null` clears the field. */
export function statusViewPatchToMeta(patch: StatusViewSessionPatch): Partial<SessionMeta> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch))
    result[key] = value === null ? undefined : value;
  return result as Partial<SessionMeta>;
}
