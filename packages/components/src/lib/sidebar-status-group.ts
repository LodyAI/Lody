import {
  buildSnoozePresets,
  flattenStatusViewRows,
  getServerNow,
  isStatusTierCollapsedByDefault,
  statusViewActivityAt,
  statusViewIdle,
  statusViewTier,
  type SessionMeta,
  type SnoozePreset,
  type SnoozePresetId,
  type StatusViewLayout,
  type StatusViewSession,
  type StatusViewTier,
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

type SimpleTranslator = (key: string, defaultValue: string) => string;

export function formatSnoozePresetLabel(id: SnoozePresetId, t: SimpleTranslator): string {
  switch (id) {
    case 'oneHour':
      return t('sessions.contextMenu.snoozeOneHour', 'In 1 hour');
    case 'laterToday':
      return t('sessions.contextMenu.snoozeLaterToday', 'In 3 hours');
    case 'tomorrowMorning':
      return t('sessions.contextMenu.snoozeTomorrowMorning', 'Tomorrow morning');
    case 'nextWeek':
      return t('sessions.contextMenu.snoozeNextWeek', 'Next week');
  }
}

export function buildLocalizedSnoozePresets(
  now: Date | number,
  t: SimpleTranslator
): Array<SnoozePreset & { label: string }> {
  return buildSnoozePresets(now).map((preset) => ({
    ...preset,
    label: formatSnoozePresetLabel(preset.id, t),
  }));
}

export function isDefaultSessionPin(session: Pick<SessionMeta, 'isPinned' | 'pinSectionId'>) {
  return session.isPinned === true && !session.pinSectionId;
}

export function resolveSessionStatusGroup(
  session: Pick<
    SessionMeta,
    | 'lastMessageAt'
    | 'createdAt'
    | 'status'
    | 'snoozedUntil'
    | 'settledAt'
    | 'focusRestoredAt'
    | 'isPinned'
    | 'pinSectionId'
  >,
  nowMs: number = getServerNow()
): StatusViewTier | 'named' {
  const tier = statusViewTier(
    {
      activityAt: session.lastMessageAt ?? (Date.parse(session.createdAt ?? '') || 0),
      isWorking: session.status?.type === 'running' || session.status?.type === 'initializing',
      isWaitingPermission: session.status?.type === 'requestPermission',
      snoozedUntil: session.snoozedUntil,
      settledAt: session.settledAt,
      focusRestoredAt: session.focusRestoredAt,
    },
    nowMs
  );
  return tier === 'focus' && session.isPinned && session.pinSectionId ? 'named' : tier;
}

export function formatStatusGroupLabel(group: StatusViewTier, t: SimpleTranslator): string {
  switch (group) {
    case 'focus':
      return t('sidebar.status.focus', 'Focus');
    case 'later':
      return t('sidebar.status.later', 'Later');
    case 'settled':
      return t('sidebar.status.settled', 'Settled');
  }
}
