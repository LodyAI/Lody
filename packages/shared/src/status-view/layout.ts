import {
  buildPinnedSectionLayout,
  isPinOrderKey,
  type PinSection,
  sortByManualOrder,
} from '../pinned-sections';
import { buildOpenedBySessionTree, type OpenedBySessionTreeNode } from './opened-by-tree';
import {
  statusViewIdle,
  statusViewWokenAt,
  statusViewActivityAt,
  statusViewTier,
  statusViewTierChangeAt,
  statusViewUnread,
  type StatusViewTier,
} from './tiers';

/**
 * The list layout of the Status view: the Pinned area, then Focus, Later and
 * Settled. Pure and JSON in, JSON out, so the desktop sidebar, the phone
 * WebView and the native clients' shared runtime compute the same rows.
 * Design: .agents/notes/implemented/architecture/2026-11-21-status-view-on-phones.md.
 */

/** One visible conversation: non-archived, scope applied, contained Tabs folded in. */
export type StatusViewSession = {
  id: string;
  /** Last tie-break in Settled, after activity. */
  title?: string;
  /** The conversation's own `SessionMeta.lastMessageAt`; drives activity and legacy unread. */
  lastMessageAt: number | null;
  /** Optional `SessionMeta.unreadMessageAt`; `null` suppresses unread, `undefined` falls back to `lastMessageAt`. */
  unreadMessageAt?: number | null;
  /**
   * Latest activity for tiering and ordering. The host may roll contained Tabs
   * up into it and fall back to the creation time. Defaults to `lastMessageAt`.
   */
  activityAt?: number | null;
  lastReadAt: number | null;
  isPinned: boolean;
  pinSectionId: string | null;
  orderKey: string | null;
  snoozedUntil: number | null;
  settledAt: number | null;
  focusRestoredAt: number | null;
  /** The logical parent row this one nests under (retains JSON field name `openedById` for native parity). */
  openedById: string | null;
  isWorking: boolean;
  isWaitingPermission: boolean;
  /** May Later, Settle, Move to Focus and reorder Focus. */
  canManage: boolean;
  /** May pin, unpin and place in a pin section. */
  canPrefer: boolean;
};

export type StatusViewLayoutInput = {
  sessions: StatusViewSession[];
  sections: PinSection[];
  /** False while the section rows have not been read yet. */
  sectionsLoaded: boolean;
  /** May create, rename, reorder and delete pin sections. */
  canManageSections: boolean;
  /**
   * Pinned rows the scope hid, by their own `pinSectionId`
   * (`""` for the default section). Unknown sections count under the default.
   */
  scopeHiddenCounts?: Record<string, number>;
  /** Synced server clock. */
  nowMs: number;
};

export type StatusViewRowTier = 'pinned' | StatusViewTier;

export type StatusViewRow = {
  id: string;
  tier: StatusViewRowTier;
  /** Logical child rows rendered under this row. */
  children: StatusViewRow[];
  /** `max(activityAt, expired snoozedUntil)`. */
  activityAt: number;
  unread: boolean;
  /** Set while the row is in Later. */
  snoozedUntil: number | null;
  /** An expired snooze floating at the top of Focus. */
  woken: boolean;
  /** Quiet for seven days in Focus or the Pinned area; a display mark only. */
  idle: boolean;
  canManage: boolean;
  canPrefer: boolean;
  /**
   * The parent places this row: it takes no Later, Pin, section or Focus order
   * of its own. Settle, and Move to Focus out of Settled, still apply.
   */
  followsParent: boolean;
  /**
   * On a top-level Settled row whose parent is not settled: the parent's id. The
   * surface shows that parent as a placeholder above the consecutive rows naming
   * it; the real row stays where it is.
   */
  placeholderParentId: string | null;
};

export type StatusViewPinnedSection = {
  /** `null` is the default section. */
  sectionId: string | null;
  name: string | null;
  rows: StatusViewRow[];
  hiddenCount: number;
};

export type StatusViewLayout = {
  pinned: StatusViewPinnedSection[];
  focus: StatusViewRow[];
  later: StatusViewRow[];
  settled: StatusViewRow[];
  canManageSections: boolean;
  /** Earliest future instant at which the layout can change by time alone. */
  nextChangeAt: number | null;
};

/** Key of the default section in {@link StatusViewLayoutInput.scopeHiddenCounts}. */
export const STATUS_VIEW_DEFAULT_SECTION_COUNT_KEY = '';

const rowActivity = (session: StatusViewSession, nowMs: number): number =>
  statusViewActivityAt(session.activityAt ?? session.lastMessageAt, session.snoozedUntil, nowMs);

const tierInput = (session: StatusViewSession, nowMs: number) => ({
  activityAt: rowActivity(session, nowMs),
  isWorking: session.isWorking,
  isWaitingPermission: session.isWaitingPermission,
  snoozedUntil: session.snoozedUntil,
  settledAt: session.settledAt,
  focusRestoredAt: session.focusRestoredAt,
});

/** A followed row ignores the Later its own fields still name, for its idle mark too. */
const placedTierInput = (session: StatusViewSession, placements: Placements, nowMs: number) => ({
  ...tierInput(session, nowMs),
  ...(placements.get(session.id)!.followsParent ? { snoozedUntil: null } : {}),
});

const TREE_ACCESSORS = {
  getId: (session: StatusViewSession) => session.id,
  getOpenedBySessionId: (session: StatusViewSession) => session.openedById,
} as const;

/**
 * Where each conversation is placed. `owner` is the conversation whose own
 * fields decide it: itself, or the ancestor it follows.
 */
type Placement = {
  owner: StatusViewSession;
  tier: StatusViewTier;
  followsParent: boolean;
  /** Its own `orderKey`, else the nearest ancestor's, so a row that leaves its tree sorts where the tree stood. */
  orderKey: string | null;
};

type Placements = ReadonlyMap<string, Placement>;

const sessionsById = (sessions: readonly StatusViewSession[]) =>
  new Map(sessions.map((session) => [session.id, session]));

/**
 * A sub-conversation is placed by its parent, whatever its own Later and pin
 * fields say, unless either of the two is settled. The one interruption is an
 * approval request under a parent in Later: that row stands in Focus until it
 * is answered. A parent missing from `sessions`, or a cycle, places nothing.
 */
function resolvePlacements(sessions: readonly StatusViewSession[], nowMs: number): Placements {
  const byId = sessionsById(sessions);
  const parentOf = (session: StatusViewSession) =>
    session.openedById === null ? undefined : byId.get(session.openedById);
  const inCycle = (session: StatusViewSession): boolean => {
    const seen = new Set<string>();
    let cursor = parentOf(session);
    while (cursor && !seen.has(cursor.id)) {
      if (cursor.id === session.id) return true;
      seen.add(cursor.id);
      cursor = parentOf(cursor);
    }
    return false;
  };

  const placements = new Map<string, Placement>();
  const resolve = (start: StatusViewSession): Placement => {
    // Iterative: a chain of opened conversations has no length limit.
    const chain: StatusViewSession[] = [];
    let cursor: StatusViewSession | undefined = start;
    while (cursor && !placements.has(cursor.id)) {
      chain.push(cursor);
      cursor = inCycle(cursor) ? undefined : parentOf(cursor);
    }
    let parent = cursor && placements.get(cursor.id);
    for (const session of chain.reverse()) {
      const tier = statusViewTier(tierInput(session, nowMs), nowMs);
      const followsParent = parent !== undefined && parent.tier !== 'settled';
      const orderKey = isPinOrderKey(session.orderKey)
        ? session.orderKey
        : (parent?.orderKey ?? null);
      const next: Placement =
        parent !== undefined &&
        followsParent &&
        tier !== 'settled' &&
        !(session.isWaitingPermission && parent.tier === 'later')
          ? { owner: parent.owner, tier: parent.tier, followsParent, orderKey }
          : { owner: session, tier, followsParent, orderKey };
      placements.set(session.id, next);
      parent = next;
    }
    return placements.get(start.id)!;
  };
  for (const session of sessions) resolve(session);
  return placements;
}

/**
 * The rows their parent places ({@link StatusViewRow.followsParent}), split by
 * whether they come along when it moves: a settled one stays in Settled.
 */
export function statusViewFollowers(
  sessions: readonly StatusViewSession[],
  nowMs: number
): { following: Set<string>; carried: Set<string> } {
  const following = new Set<string>();
  const carried = new Set<string>();
  for (const [id, placement] of resolvePlacements(sessions, nowMs)) {
    if (!placement.followsParent) continue;
    following.add(id);
    if (placement.tier !== 'settled') carried.add(id);
  }
  return { following, carried };
}

/** The key each row sorts by in Focus: its own, else its nearest ancestor's. */
export function statusViewFocusOrderKeys(
  sessions: readonly StatusViewSession[],
  nowMs: number
): Map<string, string | null> {
  return new Map(
    [...resolvePlacements(sessions, nowMs)].map(([id, placement]) => [id, placement.orderKey])
  );
}

type PinCatalog = Pick<StatusViewLayoutInput, 'sections' | 'sectionsLoaded' | 'nowMs'>;

// A named section shares the legacy wire format with Pin. Only an explicit
// placement belongs here. A deleted section releases its rows into Focus.
function pinnedIds(
  sessions: readonly StatusViewSession[],
  catalog: PinCatalog,
  placements: Placements
): Set<string> {
  const known = catalog.sectionsLoaded ? new Set(catalog.sections.map((s) => s.id)) : null;
  return new Set(
    sessions
      .filter((session) => {
        const { owner, tier, followsParent } = placements.get(session.id)!;
        // A row standing apart from its parent is there to be answered in Focus.
        if (owner === session && followsParent) return false;
        return (
          tier === 'focus' &&
          owner.isPinned &&
          (!known || !owner.pinSectionId || known.has(owner.pinSectionId))
        );
      })
      .map((session) => session.id)
  );
}

/** Every row of the Pinned area, including the sub-conversations that follow one there. */
export function statusViewPinnedIds(
  sessions: readonly StatusViewSession[],
  catalog: PinCatalog
): Set<string> {
  return pinnedIds(sessions, catalog, resolvePlacements(sessions, catalog.nowMs));
}

/** An expired snooze still floating; only a row that places itself has one. */
const isWoken = (session: StatusViewSession, placements: Placements, nowMs: number): boolean =>
  !placements.get(session.id)!.followsParent &&
  statusViewWokenAt(session.snoozedUntil, session.focusRestoredAt, nowMs) !== null;

/** Focus: expired snoozes first (latest wake-up first), then manual order. */
function orderFocus(
  members: StatusViewSession[],
  placements: Placements,
  nowMs: number
): StatusViewSession[] {
  const woken: StatusViewSession[] = [];
  const regular: StatusViewSession[] = [];
  for (const session of members) {
    if (isWoken(session, placements, nowMs)) woken.push(session);
    else regular.push(session);
  }
  woken.sort((a, b) => (b.snoozedUntil ?? 0) - (a.snoozedUntil ?? 0) || a.id.localeCompare(b.id));
  const ordered = sortByManualOrder(regular, (session) => ({
    id: session.id,
    orderKey: placements.get(session.id)!.orderKey,
  }));
  return [...woken, ...ordered];
}

function orderLater(members: StatusViewSession[], placements: Placements): StatusViewSession[] {
  const untilOf = (session: StatusViewSession) =>
    placements.get(session.id)!.owner.snoozedUntil ?? Number.MAX_SAFE_INTEGER;
  return [...members].sort((a, b) => {
    const aUntil = untilOf(a);
    const bUntil = untilOf(b);
    return aUntil - bUntil || a.id.localeCompare(b.id);
  });
}

/** Settled: newest settle first, then latest activity. */
function orderSettled(members: StatusViewSession[], nowMs: number): StatusViewSession[] {
  return [...members].sort(
    (a, b) =>
      (b.settledAt ?? 0) - (a.settledAt ?? 0) ||
      rowActivity(b, nowMs) - rowActivity(a, nowMs) ||
      (a.title ?? '').localeCompare(b.title ?? '') ||
      a.id.localeCompare(b.id)
  );
}

function toRows(
  nodes: OpenedBySessionTreeNode<StatusViewSession>[],
  tier: StatusViewRowTier,
  placements: Placements,
  nowMs: number
): StatusViewRow[] {
  const rows: StatusViewRow[] = [];
  for (const node of nodes) {
    const session = node.item;
    const { owner, followsParent } = placements.get(session.id)!;
    const row: StatusViewRow = {
      id: session.id,
      tier,
      children: [],
      activityAt: rowActivity(session, nowMs),
      unread: statusViewUnread(session, nowMs),
      snoozedUntil: tier === 'later' ? owner.snoozedUntil : null,
      woken: tier === 'focus' && isWoken(session, placements, nowMs),
      idle:
        (tier === 'focus' || tier === 'pinned') &&
        statusViewIdle(placedTierInput(session, placements, nowMs), nowMs),
      canManage: session.canManage,
      canPrefer: session.canPrefer,
      followsParent,
      placeholderParentId: null,
    };
    if (node.depth === 1) rows[rows.length - 1]?.children.push(row);
    else rows.push(row);
  }
  return rows;
}

function treeRows(
  ordered: StatusViewSession[],
  tier: StatusViewRowTier,
  placements: Placements,
  nowMs: number
): StatusViewRow[] {
  const nodes = buildOpenedBySessionTree(ordered, TREE_ACCESSORS);
  return toRows(nodes, tier, placements, nowMs);
}

/** The row an unsettled parent of a settled `session` is listed under, or is. */
function unsettledParentId(
  session: StatusViewSession,
  byId: ReadonlyMap<string, StatusViewSession>,
  placements: Placements
): string | null {
  let cursor = session;
  while (placements.get(cursor.id)!.followsParent) cursor = byId.get(cursor.openedById!)!;
  return cursor === session ? null : cursor.id;
}

/** Settled rows with the ones of one unsettled parent together, at the newest of them. */
function groupByPlaceholder(
  rows: StatusViewRow[],
  byId: ReadonlyMap<string, StatusViewSession>,
  placements: Placements
): StatusViewRow[] {
  const groups = new Map<string, StatusViewRow[]>();
  for (const row of rows) {
    row.placeholderParentId = unsettledParentId(byId.get(row.id)!, byId, placements);
    const key = row.placeholderParentId ?? row.id;
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return [...groups.values()].flat();
}

function buildTiers(
  sessions: readonly StatusViewSession[],
  byId: ReadonlyMap<string, StatusViewSession>,
  placements: Placements,
  nowMs: number
) {
  const byTier: Record<StatusViewTier, StatusViewSession[]> = {
    focus: [],
    later: [],
    settled: [],
  };
  for (const session of sessions) byTier[placements.get(session.id)!.tier].push(session);
  const { focus, later, settled } = byTier;
  return {
    focus: treeRows(orderFocus(focus, placements, nowMs), 'focus', placements, nowMs),
    later: treeRows(orderLater(later, placements), 'later', placements, nowMs),
    settled: groupByPlaceholder(
      treeRows(orderSettled(settled, nowMs), 'settled', placements, nowMs),
      byId,
      placements
    ),
  };
}

/** Split rows into the Status tiers in their display order, without the Pinned area. */
export function buildStatusViewTiers(
  sessions: readonly StatusViewSession[],
  nowMs: number
): Pick<StatusViewLayout, 'focus' | 'later' | 'settled'> {
  return buildTiers(sessions, sessionsById(sessions), resolvePlacements(sessions, nowMs), nowMs);
}

export function buildStatusViewLayout(input: StatusViewLayoutInput): StatusViewLayout {
  const { nowMs } = input;
  const placements = resolvePlacements(input.sessions, nowMs);
  const pinnedRows = pinnedIds(input.sessions, input, placements);

  // Only a row that places itself holds a slot; the rows that follow it nest there.
  const placed: StatusViewSession[] = [];
  const followersByOwner = new Map<string, StatusViewSession[]>();
  for (const session of input.sessions) {
    if (!pinnedRows.has(session.id)) continue;
    const { owner } = placements.get(session.id)!;
    if (owner === session) placed.push(session);
    else followersByOwner.set(owner.id, [...(followersByOwner.get(owner.id) ?? []), session]);
  }
  const withFollowers = (session: StatusViewSession): StatusViewSession[] => [
    session,
    ...sortByManualOrder(followersByOwner.get(session.id) ?? [], (follower) => follower),
  ];

  const sectionLayout = buildPinnedSectionLayout(
    placed,
    input.sections,
    (session) => ({
      id: session.id,
      pinSectionId: session.pinSectionId,
      orderKey: session.orderKey,
      recency: rowActivity(session, nowMs),
    }),
    { sectionsLoaded: input.sectionsLoaded }
  );

  const knownSectionIds = new Set(input.sections.map((section) => section.id));
  const hidden = new Map<string | null, number>();
  if (input.sectionsLoaded) {
    for (const [key, count] of Object.entries(input.scopeHiddenCounts ?? {})) {
      if (!Number.isFinite(count) || count <= 0) continue;
      if (key !== STATUS_VIEW_DEFAULT_SECTION_COUNT_KEY && !knownSectionIds.has(key)) continue;
      const sectionId = key || null;
      hidden.set(sectionId, (hidden.get(sectionId) ?? 0) + count);
    }
  }

  const pinned = sectionLayout.map<StatusViewPinnedSection>((entry) => ({
    sectionId: entry.sectionId,
    name: entry.section?.name ?? null,
    rows: treeRows(entry.items.flatMap(withFollowers), 'pinned', placements, nowMs),
    hiddenCount: hidden.get(entry.sectionId) ?? 0,
  }));

  const statusSessions = input.sessions.filter((session) => !pinnedRows.has(session.id));
  const tiers = buildTiers(statusSessions, sessionsById(input.sessions), placements, nowMs);

  let nextChangeAt: number | null = null;
  const consider = (at: number | null) => {
    if (at !== null && at > nowMs && (nextChangeAt === null || at < nextChangeAt)) {
      nextChangeAt = at;
    }
  };
  for (const session of input.sessions) {
    // An elapsed snooze marks its own row unread wherever the row stands.
    consider(session.snoozedUntil);
    if (!pinnedRows.has(session.id)) {
      consider(statusViewTierChangeAt(placedTierInput(session, placements, nowMs), nowMs));
    }
  }

  return {
    pinned,
    ...tiers,
    canManageSections: input.canManageSections,
    nextChangeAt,
  };
}

/** Rows of a tier list with their children, in render order. */
export function flattenStatusViewRows(rows: readonly StatusViewRow[]): StatusViewRow[] {
  return rows.flatMap((row) => [row, ...row.children]);
}

/**
 * Visible sub-conversation row ids rendered under `sessionId` in the same
 * Status view partition (the same Focus / Later / Settled tier, or the same
 * Pinned section). A nested row has none of its own.
 */
export function statusViewVisibleChildIds(
  layout: Pick<StatusViewLayout, 'pinned' | 'focus' | 'later' | 'settled'>,
  sessionId: string
): string[] {
  const lists: readonly (readonly StatusViewRow[])[] = [
    ...layout.pinned.map((section) => section.rows),
    layout.focus,
    layout.later,
    layout.settled,
  ];
  for (const rows of lists) {
    for (const row of rows) {
      if (row.id === sessionId) return row.children.map((child) => child.id);
      if (row.children.some((child) => child.id === sessionId)) return [];
    }
  }
  return [];
}
