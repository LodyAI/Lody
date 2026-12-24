import type { SessionFilePayload, SessionId } from '@lody/shared';
import type { DiffCommentFocusTarget } from '../session-conversation-diff-types';
import {
  isSplittableSidePanelKind,
  isSplittableSidePanelTabId,
  parseSidePanelTabId,
  type SidePanelInstance,
  type SidePanelKind,
  type SplittableSidePanelTabId,
} from './registry';

export type ViewerTab =
  | {
      readonly id: string;
      readonly type: 'file';
      readonly filePath: string;
      readonly fileId?: string;
      readonly label: string;
      readonly startLine?: number;
      readonly endLine?: number;
      readonly focusRequestSeq?: number;
      readonly htmlPreviewRequestSeq?: number;
      /**
       * Project mode: opened from a conversation hosted in the panel, read from
       * that conversation's own workspace. Never persisted.
       */
      readonly ownerSessionId?: SessionId;
    }
  | {
      readonly id: string;
      readonly type: 'diff';
      readonly turnId: string;
      readonly filePaths: string[];
      readonly focusFilePath: string | null;
      readonly focusComment?: DiffCommentFocusTarget | null;
      readonly focusRequestSeq: number;
      readonly mode?: 'conversation' | 'base';
      readonly label: string;
    }
  | {
      readonly id: string;
      readonly type: 'attachment';
      readonly file: SessionFilePayload;
      readonly sessionId: SessionId;
      readonly label: string;
    };

export type SidePanelTabSplit = readonly [SplittableSidePanelTabId, SplittableSidePanelTabId];

export type SidePanelTabSelection = {
  readonly activeSidebarTab: SidePanelInstance['id'] | null;
  readonly activeSideSessionId: SessionId | null;
  readonly activeViewerTabId: string | null;
};

export function getSidePanelTabSelection(tabId: string | null): SidePanelTabSelection {
  if (!tabId) {
    return { activeSidebarTab: null, activeSideSessionId: null, activeViewerTabId: null };
  }
  const parsed = parseSidePanelTabId(tabId);
  if (parsed?.category === 'viewer') {
    return { activeSidebarTab: null, activeSideSessionId: null, activeViewerTabId: tabId };
  }
  if (parsed?.category === 'side-session') {
    return {
      activeSidebarTab: null,
      activeSideSessionId: parsed.sessionId,
      activeViewerTabId: null,
    };
  }
  if (parsed?.category === 'singleton' || parsed?.category === 'multi') {
    return { activeSidebarTab: parsed.id, activeSideSessionId: null, activeViewerTabId: null };
  }
  return { activeSidebarTab: null, activeSideSessionId: null, activeViewerTabId: null };
}

export type SidePanelVisualSlot<T> =
  | { readonly kind: 'single'; readonly item: T }
  | { readonly kind: 'split'; readonly items: readonly [T, T]; readonly split: SidePanelTabSplit };

export function groupSidePanelVisualSlots<T>(
  items: readonly T[],
  getId: (item: T) => string,
  split: SidePanelTabSplit | null
): SidePanelVisualSlot<T>[] {
  const byId = new Map(items.map((item) => [getId(item), item]));
  const effectiveSplit = split ? getEffectiveSidePanelTabSplit(split, items.map(getId)) : null;
  const slots: SidePanelVisualSlot<T>[] = [];
  let emittedSplit = false;
  for (const item of items) {
    const id = getId(item);
    if (effectiveSplit && (id === effectiveSplit[0] || id === effectiveSplit[1])) {
      if (!emittedSplit) {
        emittedSplit = true;
        const first = byId.get(effectiveSplit[0]);
        const second = byId.get(effectiveSplit[1]);
        if (first && second) {
          slots.push({ kind: 'split', items: [first, second], split: effectiveSplit });
        }
      }
      continue;
    }
    slots.push({ kind: 'single', item });
  }
  return slots;
}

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

export function orderSidePanelTabs<T extends { readonly id: string }>(
  tabs: readonly T[],
  tabOrder: readonly string[]
): T[] {
  if (tabs.length <= 1 || tabOrder.length === 0) return [...tabs];
  const byId = new Map<string, T>();
  for (const tab of tabs) {
    if (!byId.has(tab.id)) byId.set(tab.id, tab);
  }
  return reconcileSidePanelTabOrder(
    tabOrder,
    tabs.map((tab) => tab.id)
  )
    .map((id) => byId.get(id))
    .filter((tab): tab is T => tab !== undefined);
}

export function renameSidePanelTabIdInOrder(
  tabOrder: readonly string[],
  fromTabId: string,
  toTabId: string
): string[] {
  if (fromTabId === toTabId || !tabOrder.includes(fromTabId)) return [...tabOrder];
  const next: string[] = [];
  const seen = new Set<string>();
  for (const id of tabOrder) {
    const mapped = id === fromTabId ? toTabId : id;
    if (!seen.has(mapped)) {
      seen.add(mapped);
      next.push(mapped);
    }
  }
  return next;
}

export function getEffectiveSidePanelTabSplit(
  split: readonly [string, string] | null,
  tabIds: readonly string[]
): SidePanelTabSplit | null {
  if (!split || split[0] === split[1]) return null;
  if (!tabIds.includes(split[0]) || !tabIds.includes(split[1])) return null;
  if (!isSplittableSidePanelTabId(split[0]) || !isSplittableSidePanelTabId(split[1])) {
    return null;
  }
  return [split[0], split[1]];
}

export function getSidePanelTabCloseFallback(
  tabIds: readonly string[],
  closingTabId: string
): string | null {
  const closingIndex = tabIds.indexOf(closingTabId);
  if (closingIndex === -1) return null;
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

export function reorderSidePanelTabIds(args: {
  tabIds: readonly string[];
  draggedTabId: string;
  targetSlotIndex: number;
  split: SidePanelTabSplit | null;
  unsplit?: boolean;
}): string[] {
  const { tabIds, draggedTabId, targetSlotIndex, split, unsplit = false } = args;
  if (!tabIds.includes(draggedTabId)) return [...tabIds];

  const effectiveSplit = getEffectiveSidePanelTabSplit(split, tabIds);
  const draggingSplitMember = Boolean(
    effectiveSplit && (effectiveSplit[0] === draggedTabId || effectiveSplit[1] === draggedTabId)
  );

  // When unsplitting a member, targetSlotIndex was measured against visual slots
  // where the split group occupied 1 slot. Remove the dragged member from its pair
  // (keeping its partner in place at the same slot count) before inserting at targetSlotIndex.
  if (unsplit && effectiveSplit && draggingSplitMember) {
    const partnerId = effectiveSplit[0] === draggedTabId ? effectiveSplit[1] : effectiveSplit[0];
    const units = groupSidePanelVisualSlots(tabIds, (id) => id, effectiveSplit).map((slot) =>
      slot.kind === 'split' ? [partnerId] : [slot.item]
    );
    const clampedSlot = Math.max(0, Math.min(targetSlotIndex, units.length));
    units.splice(clampedSlot, 0, [draggedTabId]);
    return units.flat();
  }

  const groupedSplit = draggingSplitMember ? null : effectiveSplit;
  const units = groupSidePanelVisualSlots(tabIds, (id) => id, groupedSplit).map((slot) =>
    slot.kind === 'split' ? [...slot.items] : [slot.item]
  );

  const fromUnitIndex = units.findIndex((unit) => unit.length === 1 && unit[0] === draggedTabId);
  if (fromUnitIndex === -1) return [...tabIds];

  const clampedSlot = Math.max(0, Math.min(targetSlotIndex, units.length));
  const [moved] = units.splice(fromUnitIndex, 1);
  const adjustedSlot = clampedSlot > fromUnitIndex ? clampedSlot - 1 : clampedSlot;
  units.splice(adjustedSlot, 0, moved!);

  return units.flat();
}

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

export type SidePanelTabSlotSpan =
  | {
      readonly slotKind: 'single';
      readonly id: string;
      readonly kind: SidePanelKind;
      readonly left: number;
      readonly right: number;
    }
  | {
      readonly slotKind: 'split-group';
      readonly id: SplittableSidePanelTabId;
      readonly split: SidePanelTabSplit;
      readonly left: number;
      readonly right: number;
    };

export type SidePanelTabDropIntent =
  | { readonly kind: 'split'; readonly split: SidePanelTabSplit }
  | { readonly kind: 'unsplit'; readonly tabId: string; readonly targetSlotIndex?: number }
  | { readonly kind: 'reorder'; readonly tabId: string; readonly targetSlotIndex: number }
  | { readonly kind: 'detach'; readonly tabId: string }
  | null;

const SPLIT_DETACH_MARGIN_PX = 16;
const TAB_DETACH_VERTICAL_THRESHOLD_PX = 56;
const SPLIT_TARGET_INNER_RATIO = 0.56;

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
  slots: readonly SidePanelTabSlotSpan[];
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

  if (detachable) {
    const outsideViewport =
      pointerX < 0 || pointerY < 0 || pointerX > viewport.width || pointerY > viewport.height;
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

  const isDraggedSplittable =
    splitEnabled &&
    isSplittableSidePanelKind(draggedKind) &&
    isSplittableSidePanelTabId(draggedTabId);

  if (split && (split[0] === draggedTabId || split[1] === draggedTabId)) {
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
    const draggedSplittableId = draggedTabId as SplittableSidePanelTabId;
    const middle = (group.left + group.right) / 2;
    const next: SidePanelTabSplit =
      pointerX < middle ? [draggedSplittableId, partnerId] : [partnerId, draggedSplittableId];
    return next[0] === split[0] ? null : { kind: 'split', split: next };
  }

  if (isDraggedSplittable) {
    const draggedSplittableId = draggedTabId as SplittableSidePanelTabId;
    for (const slot of slots) {
      if (slot.slotKind !== 'single' || slot.id === draggedTabId) continue;
      if (!isSplittableSidePanelKind(slot.kind) || !isSplittableSidePanelTabId(slot.id)) continue;
      const width = slot.right - slot.left;
      const margin = (width * (1 - SPLIT_TARGET_INNER_RATIO)) / 2;
      if (pointerX >= slot.left + margin && pointerX <= slot.right - margin) {
        const middle = (slot.left + slot.right) / 2;
        return {
          kind: 'split',
          split:
            pointerX < middle ? [draggedSplittableId, slot.id] : [slot.id, draggedSplittableId],
        };
      }
    }
  }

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
    if (pointerX < (slot.left + slot.right) / 2) return index;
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
      return b.kind === 'reorder' && a.tabId === b.tabId && a.targetSlotIndex === b.targetSlotIndex;
    case 'unsplit':
      return b.kind === 'unsplit' && a.tabId === b.tabId && a.targetSlotIndex === b.targetSlotIndex;
    case 'split':
      return b.kind === 'split' && a.split[0] === b.split[0] && a.split[1] === b.split[1];
  }
}

export function formatDetachedPanelWindowTitle(params: {
  panelTitle: string;
  detail?: string | null;
  sessionTitle?: string | null;
  repoName?: string | null;
}): string {
  const clean = (value?: string | null): string => value?.trim() ?? '';
  const panelTitle = clean(params.panelTitle) || 'Lody';
  const detail = clean(params.detail);
  const sessionTitle = clean(params.sessionTitle);
  const repoName = clean(params.repoName);

  const primaryParts: string[] = [];
  if (detail && detail !== panelTitle) {
    primaryParts.push(detail);
  }
  primaryParts.push(panelTitle);

  const contextParts: string[] = [];
  if (sessionTitle && !primaryParts.includes(sessionTitle)) {
    contextParts.push(sessionTitle);
  }
  if (
    repoName &&
    !primaryParts.some((part) => part.includes(repoName)) &&
    !contextParts.some((part) => part.includes(repoName))
  ) {
    contextParts.push(repoName);
  }

  const primary = primaryParts.join(' · ');
  if (contextParts.length === 0) return primary;
  return `${primary} — ${contextParts.join(' · ')}`;
}

export function formatPrTabDisplayTitle(
  prTab: { readonly provider?: 'github' | 'gitlab'; readonly prNumber: number },
  prTitle?: string | null
): string {
  const prefix = prTab.provider === 'gitlab' ? '!' : '#';
  const base = `${prefix}${prTab.prNumber}`;
  const trimmed = prTitle?.trim();
  return trimmed ? `${base} ${trimmed}` : base;
}
