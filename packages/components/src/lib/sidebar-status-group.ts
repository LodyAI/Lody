import {
  flattenStatusViewRows,
  isStatusTierCollapsedByDefault,
  statusViewActivityAt,
  statusViewIdle,
  type StatusViewLayout,
  type StatusViewSession,
} from '@lody/shared';

/**
 * Effective collapse state for a sidebar bucket given the person's stored
 * override map; Status tiers fall back to the shared defaults.
 */
export function isSidebarBucketCollapsed(
  key: string,
  collapsedBuckets?: Readonly<Record<string, boolean | undefined>>
): boolean {
  const override = collapsedBuckets?.[key];
  if (typeof override === 'boolean') return override;
  return isStatusTierCollapsedByDefault(key);
}

/**
 * Conversations that draw the display-only idle mark. The Status view reads it
 * from the layout's Pinned and Focus rows; the other organize modes apply the
 * shared `statusViewIdle` rule to the same rows, which can never mark a Later
 * or Settled conversation.
 */
export function sidebarIdleSessionIds(
  layout: StatusViewLayout,
  sessions: readonly StatusViewSession[],
  organizeMode: 'status' | 'workspace' | 'updated',
  nowMs: number
): Set<string> {
  if (organizeMode === 'status') {
    const rows = [
      ...layout.pinned.flatMap((section) => flattenStatusViewRows(section.rows)),
      ...flattenStatusViewRows(layout.focus),
    ];
    return new Set(rows.filter((row) => row.idle).map((row) => row.id));
  }
  const ids = new Set<string>();
  for (const session of sessions) {
    const idle = statusViewIdle(
      {
        activityAt: statusViewActivityAt(
          session.activityAt ?? session.lastMessageAt,
          session.snoozedUntil,
          nowMs
        ),
        isWorking: session.isWorking,
        isWaitingPermission: session.isWaitingPermission,
        snoozedUntil: session.snoozedUntil,
        settledAt: session.settledAt,
        focusRestoredAt: session.focusRestoredAt,
      },
      nowMs
    );
    if (idle) ids.add(session.id);
  }
  return ids;
}
