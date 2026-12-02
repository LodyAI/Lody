import {
  isSplittableSidePanelKind,
  parseSidePanelKindFromId,
  type PersistablePanelInstanceKind,
  type SidePanelKind,
} from './registry';

export type SidePanelInstance = {
  readonly id: string;
  readonly kind: PersistablePanelInstanceKind;
};

/** Two tab IDs drawn as one group and shown side by side, in display order. */
export type SidePanelTabSplit = readonly [string, string];

/**
 * Orders any set of side-panel tabs according to a unified user-controlled
 * `tabOrder`. Tabs present in `tabOrder` appear first in that exact order;
 * newly opened or previously unordered tabs follow in their input order.
 */
export function orderSidePanelTabs<T extends { readonly id: string }>(
  tabs: readonly T[],
  tabOrder: readonly string[]
): T[] {
  if (tabs.length <= 1 || tabOrder.length === 0) {
    return [...tabs];
  }
  const byId = new Map<string, T>();
  for (const tab of tabs) {
    if (!byId.has(tab.id)) {
      byId.set(tab.id, tab);
    }
  }
  const ordered: T[] = [];
  const seen = new Set<string>();
  for (const id of tabOrder) {
    const tab = byId.get(id);
    if (tab && !seen.has(id)) {
      ordered.push(tab);
      seen.add(id);
    }
  }
  for (const tab of tabs) {
    if (!seen.has(tab.id)) {
      ordered.push(tab);
      seen.add(tab.id);
    }
  }
  return ordered;
}

/**
 * Keeps a persisted `tabOrder` synchronized with currently visible tab IDs
 * while preserving the user's relative ordering and inserting any missing
 * IDs in their natural order.
 */
export function reconcileSidePanelTabOrder(
  currentOrder: readonly string[],
  visibleIds: readonly string[],
  preserveIds?: ReadonlySet<string>
): string[] {
  const visibleSet = new Set(visibleIds);
  const next: string[] = [];
  const seen = new Set<string>();
  for (const id of currentOrder) {
    if ((visibleSet.has(id) || preserveIds?.has(id)) && !seen.has(id)) {
      next.push(id);
      seen.add(id);
    }
  }
  for (const id of visibleIds) {
    if (!seen.has(id)) {
      next.push(id);
      seen.add(id);
    }
  }
  return next;
}

/** The split only stands while both of its tabs are present and distinct. */
export function getEffectiveSidePanelTabSplit(
  split: SidePanelTabSplit | null,
  tabIds: readonly string[]
): SidePanelTabSplit | null {
  if (!split || split[0] === split[1]) return null;
  if (!tabIds.includes(split[0]) || !tabIds.includes(split[1])) return null;
  const startKind = parseSidePanelKindFromId(split[0]);
  const endKind = parseSidePanelKindFromId(split[1]);
  if (
    !startKind ||
    !endKind ||
    !isSplittableSidePanelKind(startKind) ||
    !isSplittableSidePanelKind(endKind)
  ) {
    return null;
  }
  return split;
}

export function getSidePanelTabCloseFallback(
  tabIds: readonly string[],
  closingTabId: string
): string | null {
  const closingIndex = tabIds.indexOf(closingTabId);
  if (closingIndex === -1) {
    return null;
  }
  return tabIds[closingIndex - 1] ?? tabIds[closingIndex + 1] ?? null;
}

export function getSidePanelTabStateAfterClose(
  tabIds: readonly string[],
  closingTabId: string
): { fallbackTabId: string | null; sidebarOpen: boolean } {
  if (!tabIds.includes(closingTabId)) {
    return { fallbackTabId: null, sidebarOpen: true };
  }
  const fallbackTabId = getSidePanelTabCloseFallback(tabIds, closingTabId);
  return { fallbackTabId, sidebarOpen: fallbackTabId !== null };
}

/**
 * Reorders `tabIds` by moving `draggedTabId` to `targetSlotIndex` (an insertion
 * index in `[0, visualSlotCount]`, where a split group occupies a single visual slot).
 *
 * When a split group member is moved out to another slot, the caller also dissolves
 * the split. When a standalone tab moves past a split group, both members of the
 * split group remain adjacent in the resulting order.
 */
export function reorderSidePanelTabIds(args: {
  tabIds: readonly string[];
  draggedTabId: string;
  targetSlotIndex: number;
  split: SidePanelTabSplit | null;
}): string[] {
  const { tabIds, draggedTabId, targetSlotIndex, split } = args;
  if (!tabIds.includes(draggedTabId)) return [...tabIds];

  const effectiveSplit = getEffectiveSidePanelTabSplit(split, tabIds);
  const draggingSplitMember = Boolean(effectiveSplit?.includes(draggedTabId));

  // Build visual units in display order: a non-dissolved split group is one unit.
  const units: string[][] = [];
  const emittedSplit = { done: false };
  for (const id of tabIds) {
    if (effectiveSplit && !draggingSplitMember && effectiveSplit.includes(id)) {
      if (!emittedSplit.done) {
        emittedSplit.done = true;
        units.push([effectiveSplit[0], effectiveSplit[1]]);
      }
      continue;
    }
    units.push([id]);
  }

  const fromUnitIndex = units.findIndex((unit) => unit.length === 1 && unit[0] === draggedTabId);
  if (fromUnitIndex === -1) return [...tabIds];

  const clampedSlot = Math.max(0, Math.min(targetSlotIndex, units.length));
  const [moved] = units.splice(fromUnitIndex, 1);
  const adjustedSlot = clampedSlot > fromUnitIndex ? clampedSlot - 1 : clampedSlot;
  units.splice(adjustedSlot, 0, moved!);

  return units.flat();
}

/**
 * Moves a split pair so both members sit adjacently at the anchor slot of the
 * pair (whichever member appeared first in `tabIds`), in `[split[0], split[1]]` order.
 */
export function alignSplitPairInTabOrder(
  tabIds: readonly string[],
  split: SidePanelTabSplit
): string[] {
  const [leftId, rightId] = split;
  const firstIndex = tabIds.findIndex((id) => id === leftId || id === rightId);
  if (firstIndex === -1) return [...tabIds];
  const withoutPair = tabIds.filter((id) => id !== leftId && id !== rightId);
  const insertIndex = Math.min(firstIndex, withoutPair.length);
  return [...withoutPair.slice(0, insertIndex), leftId, rightId, ...withoutPair.slice(insertIndex)];
}

export type SidePanelTabSlotSpan = {
  /** Tab ID (for a standalone slot) or the primary member ID (for a split group). */
  readonly id: string;
  readonly kind: SidePanelKind;
  readonly left: number;
  readonly right: number;
  readonly isSplitGroup?: boolean;
};

export type SidePanelTabDropIntent =
  | { readonly kind: 'split'; readonly split: SidePanelTabSplit }
  | { readonly kind: 'unsplit'; readonly tabId: string; readonly targetSlotIndex?: number }
  | { readonly kind: 'reorder'; readonly tabId: string; readonly targetSlotIndex: number }
  | { readonly kind: 'detach'; readonly tabId: string }
  | null;

/** How far past its group a dragged split member must travel before it detaches. */
export const SPLIT_DETACH_MARGIN_PX = 16;

/** How far vertically from the tab strip a dragged tab must pull to tear off into a window. */
export const TAB_DETACH_VERTICAL_THRESHOLD_PX = 56;

/** Fraction of a splittable tab's width around its center that triggers split-pairing. */
const SPLIT_TARGET_INNER_RATIO = 0.56;

/**
 * Unified drop-intent solver for every drag gesture on the side-panel tab strip:
 * 1. Detach into a standalone window when dragged outside the viewport or pulled
 *    vertically clear of the tab strip.
 * 2. Split / swap when a splittable tab hovers the inner zone of another splittable
 *    tab or swaps within its own split group.
 * 3. Unsplit + reorder when a split group member drags clear of its group along the strip.
 * 4. Reorder when any tab drags horizontally along the strip.
 */
export function resolveSidePanelDropIntent(args: {
  draggedTabId: string;
  draggedKind: SidePanelKind;
  pointerX: number;
  pointerY: number;
  barRect: { readonly top: number; readonly bottom: number };
  viewport: { readonly width: number; readonly height: number };
  detachable: boolean;
  detachArmed: boolean;
  splitEnabled: boolean;
  reorderEnabled: boolean;
  split: SidePanelTabSplit | null;
  /** Visual slots in strip order (standalone tabs and any active split group). */
  slots: readonly SidePanelTabSlotSpan[];
  /** Bounding box of the active split group, when the dragged tab is a member. */
  group: { readonly left: number; readonly right: number } | null;
}): SidePanelTabDropIntent {
  const {
    draggedTabId,
    draggedKind,
    pointerX,
    pointerY,
    barRect,
    viewport,
    detachable,
    detachArmed,
    splitEnabled,
    reorderEnabled,
    split,
    slots,
    group,
  } = args;

  // 1. Check tear-off / detach into independent window.
  if (detachable) {
    const outsideViewport =
      pointerX < 0 ||
      pointerY < 0 ||
      pointerX > viewport.width ||
      pointerY > viewport.height;
    const verticalDistance =
      pointerY < barRect.top
        ? barRect.top - pointerY
        : pointerY > barRect.bottom
          ? pointerY - barRect.bottom
          : 0;
    const pulledClearOfBar = verticalDistance >= TAB_DETACH_VERTICAL_THRESHOLD_PX;
    if (outsideViewport || pulledClearOfBar || (detachArmed && verticalDistance >= 28)) {
      return { kind: 'detach', tabId: draggedTabId };
    }
  }

  const isDraggedSplittable = splitEnabled && isSplittableSidePanelKind(draggedKind);

  // 2. If dragging a member of an existing split group: swap inside group, or unsplit outside.
  if (split?.includes(draggedTabId)) {
    if (!group) return null;
    if (
      pointerX < group.left - SPLIT_DETACH_MARGIN_PX ||
      pointerX > group.right + SPLIT_DETACH_MARGIN_PX
    ) {
      const targetSlotIndex = reorderEnabled
        ? computeInsertionSlotIndex(slots, pointerX)
        : undefined;
      return { kind: 'unsplit', tabId: draggedTabId, targetSlotIndex };
    }
    const partnerId = split[0] === draggedTabId ? split[1] : split[0];
    const middle = (group.left + group.right) / 2;
    const next: SidePanelTabSplit =
      pointerX < middle ? [draggedTabId, partnerId] : [partnerId, draggedTabId];
    return next[0] === split[0] ? null : { kind: 'split', split: next };
  }

  // 3. Check split pairing onto another standalone splittable tab's inner hit zone.
  if (isDraggedSplittable) {
    for (const slot of slots) {
      if (slot.id === draggedTabId || slot.isSplitGroup) continue;
      if (!isSplittableSidePanelKind(slot.kind)) continue;
      const width = slot.right - slot.left;
      const margin = (width * (1 - SPLIT_TARGET_INNER_RATIO)) / 2;
      const innerLeft = slot.left + margin;
      const innerRight = slot.right - margin;
      if (pointerX >= innerLeft && pointerX <= innerRight) {
        const middle = (slot.left + slot.right) / 2;
        return {
          kind: 'split',
          split:
            pointerX < middle ? [draggedTabId, slot.id] : [slot.id, draggedTabId],
        };
      }
    }
  }

  // 4. Horizontal reorder along the tab strip.
  if (reorderEnabled && slots.length > 1) {
    const currentIndex = slots.findIndex((slot) => slot.id === draggedTabId);
    if (currentIndex === -1) return null;
    const targetSlotIndex = computeInsertionSlotIndex(slots, pointerX);
    if (targetSlotIndex === currentIndex || targetSlotIndex === currentIndex + 1) {
      return null;
    }
    return { kind: 'reorder', tabId: draggedTabId, targetSlotIndex };
  }

  return null;
}

function computeInsertionSlotIndex(
  slots: readonly SidePanelTabSlotSpan[],
  pointerX: number
): number {
  for (let index = 0; index < slots.length; index += 1) {
    const slot = slots[index]!;
    const midpoint = (slot.left + slot.right) / 2;
    if (pointerX < midpoint) {
      return index;
    }
  }
  return slots.length;
}

export function isSameDropIntent(a: SidePanelTabDropIntent, b: SidePanelTabDropIntent): boolean {
  if (a === null || b === null) return a === b;
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case 'detach':
      return b.kind === 'detach' && a.tabId === b.tabId;
    case 'reorder':
      return (
        b.kind === 'reorder' && a.tabId === b.tabId && a.targetSlotIndex === b.targetSlotIndex
      );
    case 'unsplit':
      return (
        b.kind === 'unsplit' && a.tabId === b.tabId && a.targetSlotIndex === b.targetSlotIndex
      );
    case 'split':
      return b.kind === 'split' && a.split[0] === b.split[0] && a.split[1] === b.split[1];
  }
}
